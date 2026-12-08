"""Receive a signed upload over TLS into the mounted device workspace (Linux)."""
import base64
import hmac
import json
import os
import re
import ssl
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


def verify_ticket(raw, key, size):
    if not raw or len(raw) > 16384:
        raise InvalidTicket()
    try:
        payload, tag = raw.split(".")
        expected = base64.urlsafe_b64encode(hmac.digest(key, payload.encode("ascii"), "sha256")).rstrip(b"=")
        if not hmac.compare_digest(expected, tag.encode("ascii")):
            raise InvalidTicket()
        claims = json.loads(base64.b64decode(payload + "=" * (-len(payload) % 4), altchars=b"-_", validate=True))
        parts = claims["path"].split("/")
        if (claims["size"] != size or not 0 <= size <= MAX_BYTES or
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


class UploadHandler(BaseHTTPRequestHandler):
    def log_message(self, *_):
        pass  # The proxy and client do not need filenames or capabilities in logs.

    def respond(self, status):
        self.send_response(status)
        self.send_header("Content-Length", "0")
        self.send_header("Cache-Control", "no-store")
        self.end_headers()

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
        self.tls = tls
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
