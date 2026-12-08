import base64
import hmac
import io
import json
from pathlib import Path
import tempfile
import time
import unittest
import uuid
from receiver import InvalidTicket, ProtectedTree, remove_directory, claim_deletion, store_file, unlink_single_file, verify_ticket


class UploadTests(unittest.TestCase):
    def test_ticket(self):
        key = bytes(range(32))
        def token(path):
            value = dict(id=str(uuid.uuid4()), size=3, exp=int(time.time())+90, path=path)
            encoded = base64.urlsafe_b64encode(json.dumps(value).encode()).rstrip(b"=")
            signature = base64.urlsafe_b64encode(hmac.digest(key, encoded, "sha256")).rstrip(b"=")
            return (encoded + b"." + signature).decode()
        ticket = token("work/item.zip")
        self.assertEqual(verify_ticket(ticket, key, 3)[1], ["work", "item.zip"])
        for raw, size in [(token("../item"), 3), (token("/item"), 3), (ticket, 5), (ticket+"x", 3)]:
            with self.assertRaises(InvalidTicket):
                verify_ticket(raw, key, size)

    def test_create_only_and_clean_abort(self):
        with tempfile.TemporaryDirectory() as root:
            parts = ["sample.zip"]
            store_file(root, parts, 3, io.BytesIO(b"abc"))
            with self.assertRaises(FileExistsError):
                store_file(root, parts, 3, io.BytesIO(b"zzz"))
            self.assertEqual((Path(root)/parts[0]).read_bytes(), b"abc")
            with self.assertRaises(EOFError):
                store_file(root, ["partial"], 4, io.BytesIO(b"a"))
            self.assertFalse((Path(root)/"partial").exists())
            (Path(root)/"alias").symlink_to(root, target_is_directory=True)
            with self.assertRaises(OSError):
                store_file(root, ["alias","other"], 1, io.BytesIO(b"a"))
            self.assertFalse((Path(root)/"other").exists())
            store_file(root, ["empty"], 0, io.BytesIO())
            self.assertEqual((Path(root)/"empty").stat().st_size, 0)


class PermanentDeletionTests(unittest.TestCase):
    def test_exact_entry_only(self):
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            (root/"work").mkdir()
            original = root/"a.zip"
            keep = root/"work"/"a.zip"
            original.write_bytes(b"test")
            keep.write_bytes(b"test")
            unlink_single_file(root, ["a.zip"])
            self.assertFalse(original.exists())
            self.assertEqual(keep.read_bytes(), b"test")
            link = root/"link"
            link.symlink_to(keep)
            unlink_single_file(root, ["link"])
            self.assertFalse(link.is_symlink())
            self.assertEqual(keep.read_bytes(), b"test")
            with self.assertRaises(IsADirectoryError):
                unlink_single_file(root, ["work"])
            (root/"redirect").symlink_to(root/"work", target_is_directory=True)
            with self.assertRaises(OSError):
                unlink_single_file(root, ["redirect", "a.zip"])
            self.assertTrue(keep.is_file())

    def test_signatures_are_method_bound_and_deletes_are_single_use(self):
        key = bytes(range(32))
        claims = {"id":str(uuid.uuid4()), "exp":int(time.time())+60, "path":"folder/one"}
        def ticket(value, signature_prefix):
            payload = base64.urlsafe_b64encode(json.dumps(value).encode()).rstrip(b"=")
            tag = base64.urlsafe_b64encode(hmac.digest(key,signature_prefix+payload,"sha256")).rstrip(b"=")
            return (payload+b"."+tag).decode()
        delete = ticket(claims,b"DELETE:")
        uploaded = ticket({**claims,"size":0},b"")
        self.assertEqual(verify_ticket(delete,key,0,deletion=True)[1], ["folder","one"])
        for token, deletion in [(delete, False),(uploaded, True),(ticket({**claims,"path":"../x"},b"DELETE:"),True)]:
            with self.assertRaises(InvalidTicket): verify_ticket(token,key,0,deletion=deletion)
        with tempfile.TemporaryDirectory() as d:
            db = Path(d)/"claims.sqlite"
            self.assertTrue(claim_deletion(db, claims))
            self.assertFalse(claim_deletion(db, claims))

    def test_recursive_folder_and_links(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            keep = root/"keep"
            keep.mkdir()
            (keep/"sentinel").write_bytes(b"keep")
            folder = root/"selected"
            (folder/"level"/"deeper").mkdir(parents=True)
            (folder/"level"/"deeper"/"nested").write_bytes(b"remove")
            (folder/"link").symlink_to(keep, target_is_directory=True)
            (folder/"dangling").symlink_to(root/"not-present")
            with self.assertRaises(IsADirectoryError):
                unlink_single_file(root, ["selected"])
            self.assertTrue(folder.exists())
            remove_directory(root, ["selected"])
            self.assertFalse(folder.exists())
            self.assertEqual((keep/"sentinel").read_bytes(), b"keep")
            (root/"link-to-directory").symlink_to(keep, target_is_directory=True)
            remove_directory(root, ["link-to-directory"])
            self.assertFalse((root/"link-to-directory").is_symlink())
            self.assertTrue(keep.is_dir())
            with self.assertRaises(ProtectedTree):
                remove_directory(root, ["keep","sentinel"])
            self.assertEqual((keep/"sentinel").read_bytes(),b"keep")
