"""Receive a signed upload over TLS into the mounted device workspace (Linux)."""
import base64
import hmac
import json
import os
import re
import sqlite3
import ssl
import stat
import threading
import time
from contextlib import contextmanager
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

MAX_BYTES = 200 * 1024 * 1024
DIRECTORY = os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW
CHUNK = 128 * 1024


class InvalidTicket(ValueError):
    pass


def verify_ticket(raw, key, size, *, deletion=False):
    if not raw or len(raw) > 16384:
        raise InvalidTicket()
    try:
        payload, tag = raw.split(".")
        signed = (b"DELETE:" if deletion else b"") + payload.encode("ascii")
        expected = base64.urlsafe_b64encode(hmac.digest(key, signed, "sha256")).rstrip(b"=")
        if not hmac.compare_digest(expected, tag.encode("ascii")):
            raise InvalidTicket()
        claims = json.loads(base64.b64decode(payload + "=" * (-len(payload) % 4), altchars=b"-_", validate=True))
        parts = claims["path"].split("/")
        invalid_size = ("size" in claims) if deletion else (claims.get("size") != size or not 0 <= size <= MAX_BYTES)
        if (invalid_size or
                not time.time() <= claims["exp"] <= time.time() + 125 or
                not re.fullmatch(r"[a-f0-9-]{36}", claims["id"]) or
                any(p in ("", ".", "..") or re.search(r"[\\\x00-\x1f\x7f]", p) for p in parts)):
            raise InvalidTicket()
        return claims, parts
    except (KeyError, TypeError, ValueError, UnicodeError) as exc:
        raise InvalidTicket() from exc


@contextmanager
def parent_directory(root, parts):
    fd = os.open(root, DIRECTORY)
    try:
        for part in parts:
            child = os.open(part, DIRECTORY, dir_fd=fd)
            os.close(fd)
            fd = child
        yield fd
    finally:
        os.close(fd)


def store_file(root, parts, size, stream):
    with parent_directory(root, parts[:-1]) as parent:
        # An unnamed inode both prevents partial files and avoids temp-name races.
        with os.fdopen(os.open(".", os.O_TMPFILE | os.O_WRONLY, 0o600, dir_fd=parent), "wb") as output:
            remaining = size
            while remaining:
                block = stream.read(min(CHUNK, remaining))
                if not block:
                    raise EOFError()
                output.write(block)
                remaining -= len(block)
            output.flush()
            os.fsync(output.fileno())
            # linkat via procfs works as a non-root user and refuses to replace an existing entry.
            os.link(f"/proc/self/fd/{output.fileno()}", parts[-1], dst_dir_fd=parent, follow_symlinks=True)
            os.fsync(parent)


def unlink_single_file(root, parts):
    with parent_directory(root, parts[:-1]) as parent:
        mode = os.stat(parts[-1], dir_fd=parent, follow_symlinks=False).st_mode
        if not (stat.S_ISREG(mode) or stat.S_ISLNK(mode)):
            raise IsADirectoryError("Only a single file or link can be removed")
        # unlinkat with no AT_REMOVEDIR cannot recurse or follow the final symlink.
        os.unlink(parts[-1], dir_fd=parent)
        os.fsync(parent)


class ProtectedTree(ValueError):
    """A protected mount or a changed entry blocks recursive removal."""


@contextmanager
def open_entry(name, flags, parent):
    fd = os.open(name, flags, dir_fd=parent)
    try:
        yield fd
    finally:
        os.close(fd)


def mount_id(fd):
    # Unlike st_dev, Linux mount IDs distinguish two bind mounts of one filesystem.
    with open(f"/proc/self/fdinfo/{fd}", encoding="ascii") as info:
        for line in info:
            if line.startswith("mnt_id:"):
                return int(line.split()[1])
    raise ProtectedTree("Mount identity unavailable")


def check_entry(parent, name, pinned):
    current = os.stat(name, dir_fd=parent, follow_symlinks=False)
    if not os.path.samestat(current, os.fstat(pinned)):
        raise ProtectedTree("Directory contents changed")


def visit_tree(parent, name, mount, *, remove, original=None):
    # O_PATH pins even dangling links and special files without opening their contents.
    with open_entry(name, os.O_PATH | os.O_NOFOLLOW, parent) as entry:
        pinned = os.fstat(entry)
        if original is not None and not os.path.samestat(pinned, os.fstat(original)):
            raise ProtectedTree("Selected folder changed")
        parent_stat = os.fstat(parent)
        if parent_stat.st_mode & stat.S_ISVTX and os.geteuid() not in (0, parent_stat.st_uid, pinned.st_uid):
            raise PermissionError("Entry is protected by its parent directory")
        mode = pinned.st_mode
        if mount_id(entry) != mount:
            raise ProtectedTree("Refusing to cross a mount point")
        if not stat.S_ISDIR(mode):
            if original is not None and not stat.S_ISLNK(mode):
                raise ProtectedTree("The selected folder is now a file")
            if remove:
                check_entry(parent, name, entry)
                os.unlink(name, dir_fd=parent)
            return

        with open_entry(".", DIRECTORY, entry) as directory:
            if not os.access(".", os.W_OK | os.X_OK, dir_fd=directory) or os.fstatvfs(directory).f_flag & os.ST_RDONLY:
                raise PermissionError("Directory is read-only")
            # scandir uses the pinned directory, never a concatenated path or symlink target.
            with os.scandir(directory) as children:
                for child in children:
                    visit_tree(directory, child.name, mount, remove=remove)
        if remove:
            check_entry(parent, name, entry)
            os.rmdir(name, dir_fd=parent)


def remove_directory(root, parts):
    with parent_directory(root, parts[:-1]) as parent:
        if not os.access(".", os.W_OK | os.X_OK, dir_fd=parent) or os.fstatvfs(parent).f_flag & os.ST_RDONLY:
            raise PermissionError("Parent directory is read-only")
        mount = mount_id(parent)
        with open_entry(parts[-1], os.O_PATH | os.O_NOFOLLOW, parent) as original:
            # Preflight the entire tree before the first unlink. Recheck mount and
            # entry identities during removal as well. On concurrent changes, leave
            # the remaining tree at its visible path for a refresh and a new decision.
            visit_tree(parent, parts[-1], mount, remove=False, original=original)
            check_entry(parent, parts[-1], original)
            visit_tree(parent, parts[-1], mount, remove=True, original=original)
            os.fsync(parent)


def claim_deletion(db_path, claims):
    # Persist the one-use receipt before unlinking. A retry after a restart
    # must never remove a newly created file that has taken the same name.
    con = sqlite3.connect(db_path, timeout=5)
    try:
        with con:
            con.execute("CREATE TABLE IF NOT EXISTS spent (id TEXT PRIMARY KEY, expires INTEGER NOT NULL)")
            con.execute("DELETE FROM spent WHERE expires < ?", (int(time.time()),))
            inserted = con.execute("INSERT OR IGNORE INTO spent VALUES (?, ?)", (claims["id"], claims["exp"]))
            return inserted.rowcount == 1
    finally:
        con.close()


class UploadHandler(BaseHTTPRequestHandler):
    def log_message(self, *_):
        pass  # The proxy and client do not need filenames or capabilities in logs.

    def respond(self, status):
        self.send_response(status)
        self.send_header("Content-Length", "0")
        self.send_header("Cache-Control", "no-store")
        self.end_headers()

    def do_DELETE(self):
        if self.path != "/api/device-workspace-upload" or not self.server.deletion_receipts:
            return self.respond(404)
        if self.headers.get("Origin") != self.server.origin:
            return self.respond(403)
        if self.headers.get_all("Content-Length") not in (None, ["0"]) or self.headers.get("Transfer-Encoding"):
            return self.respond(400)
        try:
            claims, parts = verify_ticket(self.headers.get("X-Lobe-Upload-Ticket"), self.server.key, 0, deletion=True)
        except InvalidTicket:
            return self.respond(403)
        if not self.server.delete_lock.acquire(blocking=False):
            return self.respond(409)
        try:
            if not claim_deletion(self.server.deletion_receipts, claims):
                return self.respond(409)
            kind = claims.get("kind", "file")
            if kind == "directory":
                remove_directory(self.server.root, parts)
            elif kind == "file":
                unlink_single_file(self.server.root, parts)
            else:
                return self.respond(403)
            print(f"workspace {kind} deleted tls={self.connection.version()}", flush=True)
            return self.respond(204)
        except (InvalidTicket, PermissionError, NotADirectoryError):
            return self.respond(403)
        except FileNotFoundError:
            return self.respond(404)
        except (IsADirectoryError, ProtectedTree, RecursionError):
            return self.respond(409)
        except (OSError, sqlite3.Error):
            return self.respond(500)
        finally:
            self.server.delete_lock.release()

    def do_PUT(self):
        if self.path != "/api/device-workspace-upload":
            return self.respond(404)
        if self.headers.get("Origin") != self.server.origin:
            return self.respond(403)
        lengths = self.headers.get_all("Content-Length") or []
        if len(lengths) != 1 or not re.fullmatch(r"[0-9]{1,10}", lengths[0]) or self.headers.get("Transfer-Encoding"):
            return self.respond(411)
        size = int(lengths[0])
        if size > MAX_BYTES:
            return self.respond(413)
        try:
            claims, parts = verify_ticket(self.headers.get("X-Lobe-Upload-Ticket"), self.server.key, size)
        except InvalidTicket:
            return self.respond(403)
        if not self.server.slots.acquire(blocking=False):
            return self.respond(429)
        try:
            if not self.server.claim(claims):
                return self.respond(409)
            store_file(self.server.root, parts, size, self.rfile)
            print(f"workspace upload committed bytes={size} tls={self.connection.version()}", flush=True)
            return self.respond(201)
        except FileExistsError:
            return self.respond(409)
        except (PermissionError, NotADirectoryError, FileNotFoundError):
            return self.respond(403)
        except (EOFError, TimeoutError):
            return self.respond(400)
        except OSError:
            return self.respond(500)
        finally:
            self.server.slots.release()


class UploadServer(ThreadingHTTPServer):
    daemon_threads = True

    def __init__(self, address, root, origin, key, tls):
        super().__init__(address, UploadHandler)
        self.root, self.origin, self.key = root, origin, key
        self.deletion_receipts = os.environ.get("DEVICE_FILE_DELETE_RECEIPTS")
        self.tls = tls
        self.delete_lock = threading.Lock()
        self.slots = threading.BoundedSemaphore(4)
        self.seen = {}
        self.lock = threading.Lock()

    def claim(self, ticket):
        with self.lock:
            now = time.time()
            self.seen = {k: v for k, v in self.seen.items() if v >= now}
            if ticket["id"] in self.seen:
                return False
            self.seen[ticket["id"]] = ticket["exp"]
            return True

    def get_request(self):
        conn, addr = super().get_request()
        try:
            conn.settimeout(5)
            conn = self.tls.wrap_socket(conn, server_side=True)
            conn.settimeout(60)
            return conn, addr
        except OSError:
            conn.close()
            raise


if __name__ == "__main__":
    tls = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
    tls.minimum_version = ssl.TLSVersion.TLSv1_2
    tls.load_cert_chain(os.environ["UPLOAD_TLS_CERT"], os.environ["UPLOAD_TLS_KEY"])
    key = bytes.fromhex(Path(os.environ["DEVICE_FILE_UPLOAD_KEY_FILE"]).read_text().strip())
    if len(key) != 32:
        raise ValueError("Invalid upload signing key")
    origin = os.environ["UPLOAD_ORIGIN"].rstrip("/")
    if not origin.startswith("https://"):
        raise ValueError("An HTTPS origin is required")
    with UploadServer(("0.0.0.0", 9443), os.environ["DEVICE_FILE_UPLOAD_ROOT"], origin, key, tls) as server:
        server.serve_forever()
