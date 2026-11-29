"""Verify receiver-owned offsets across two independent TCP connections."""

from concurrent.futures import ThreadPoolExecutor
from hashlib import sha256
from pathlib import Path
import socket
from struct import Struct
import tempfile
import unittest

from test_resume import Manifest, Receiver


OFFSET = Struct("!Q")


def serve_ranges(listener, content, cut, corrupt):
    offsets = []
    for limit in (cut, len(content)):
        conn, _ = listener.accept()
        with conn, conn.makefile("rb") as request:
            conn.settimeout(5)
            offset, = OFFSET.unpack(request.read(OFFSET.size))
            offsets.append(offset)
            data = content[offset:limit]
            if corrupt and len(offsets) == 2:
                data = data[:-1] + bytes([data[-1] ^ 1])
            conn.sendall(data)
    return offsets


def download(address, receiver):
    offset = receiver.partial.stat().st_size if receiver.partial.exists() else 0
    with socket.create_connection(address, timeout=5) as conn:
        conn.sendall(OFFSET.pack(offset))
        while block := conn.recv(65536):
            receiver.append(offset, block)
            offset += len(block)


class ConnectionResumeTest(unittest.TestCase):
    def test_resume_after_peer_disconnect(self):
        content = bytes(range(256)) * 16384
        manifest = Manifest(len(content), sha256(content).hexdigest())
        cut = 70001
        for corrupt in (False, True):
            with self.subTest(corrupt=corrupt), tempfile.TemporaryDirectory() as directory:
                with socket.create_server(("127.0.0.1", 0)) as listener, ThreadPoolExecutor(1) as pool:
                    listener.settimeout(5)
                    sender = pool.submit(serve_ranges, listener, content, cut, corrupt)
                    receiver = Receiver(Path(directory), manifest)
                    download(listener.getsockname(), receiver)
                    with self.assertRaisesRegex(ValueError, "incomplete"):
                        receiver.publish()
                    self.assertFalse(receiver.complete.exists())
                    reopened = Receiver(Path(directory), manifest)
                    download(listener.getsockname(), reopened)
                    self.assertEqual(sender.result(timeout=5), [0, cut])
                if corrupt:
                    with self.assertRaisesRegex(ValueError, "digest mismatch"):
                        reopened.publish()
                    self.assertFalse(reopened.complete.exists())
                else:
                    self.assertEqual(reopened.publish().read_bytes(), content)
                self.assertFalse(reopened.partial.exists())
