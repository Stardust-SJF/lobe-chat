import base64
import hmac
import io
import json
from pathlib import Path
import tempfile
import time
import unittest
import uuid
from receiver import InvalidTicket, store_file, verify_ticket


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
