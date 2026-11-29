"""Verify receiver-owned offsets across two independent TCP connections."""

from concurrent.futures import ThreadPoolExecutor
from hashlib import sha256
from multiprocessing import get_context
from pathlib import Path
import socket
from struct import Struct
import tempfile
import time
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
        if receiver.manifest.size == 0:
            receiver.append(0, b"")


class ConnectionResumeTest(unittest.TestCase):
    def test_empty_transfer_publishes_only_for_the_empty_content_digest(self):
        for digest in (sha256(b"").hexdigest(), sha256(b"x").hexdigest()):
            with self.subTest(digest=digest), tempfile.TemporaryDirectory() as directory:
                receiver = Receiver(Path(directory), Manifest(0, digest))
                with socket.create_server(("127.0.0.1", 0)) as listener, ThreadPoolExecutor(1) as pool:
                    listener.settimeout(5)
                    transfer = pool.submit(download, listener.getsockname(), receiver)
                    conn, _ = listener.accept()
                    with conn, conn.makefile("rb") as request:
                        conn.settimeout(5)
                        self.assertEqual(OFFSET.unpack(request.read(OFFSET.size)), (0,))
                        self.assertFalse(receiver.complete.exists())
                    transfer.result(timeout=5)
                if digest == sha256(b"").hexdigest():
                    self.assertEqual(receiver.publish().read_bytes(), b"")
                else:
                    with self.assertRaisesRegex(ValueError, "digest mismatch"):
                        receiver.publish()
                    self.assertFalse(receiver.complete.exists())
                self.assertFalse(receiver.partial.exists())

    def test_receiver_process_dies_with_connection_open(self):
        content = bytes(range(256)) * 16384
        manifest = Manifest(len(content), sha256(content).hexdigest())
        cut = 70001
        with tempfile.TemporaryDirectory() as directory, socket.create_server(("127.0.0.1", 0)) as listener:
            listener.settimeout(10)
            address = listener.getsockname()
            receiver = Receiver(Path(directory), manifest)
            process = get_context("spawn").Process(target=download, args=(address, receiver))
            process.start()
            try:
                conn, _ = listener.accept()
                with conn, conn.makefile("rb") as request:
                    conn.settimeout(10)
                    self.assertEqual(OFFSET.unpack(request.read(OFFSET.size)), (0,))
                    conn.sendall(content[:cut])
                    deadline = time.monotonic() + 10
                    while not receiver.partial.exists() or receiver.partial.stat().st_size < cut:
                        if time.monotonic() >= deadline or not process.is_alive():
                            self.fail("receiver did not persist the prefix while connected")
                        time.sleep(0.01)
                    self.assertTrue(process.is_alive())
                    process.kill()
                    process.join(10)
                    self.assertIsNotNone(process.exitcode)
                    self.assertNotEqual(process.exitcode, 0)
            finally:
                if process.is_alive():
                    process.kill()
                    process.join()
                process.close()

            self.assertFalse(receiver.complete.exists())
            reopened = Receiver(Path(directory), manifest)
            with ThreadPoolExecutor(1) as pool:
                transfer = pool.submit(download, address, reopened)
                conn, _ = listener.accept()
                with conn, conn.makefile("rb") as request:
                    conn.settimeout(10)
                    offset, = OFFSET.unpack(request.read(OFFSET.size))
                    self.assertEqual(offset, cut)
                    conn.sendall(content[offset:])
                transfer.result(timeout=10)
            self.assertEqual(reopened.publish().read_bytes(), content)
            self.assertFalse(reopened.partial.exists())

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
