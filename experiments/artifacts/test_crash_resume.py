"""Recover a private artifact staging file after abrupt receiver termination."""

from hashlib import sha256
from multiprocessing import get_context
from pathlib import Path
import tempfile
import unittest

from test_resume import Manifest, Receiver


def stage_prefix(directory, manifest, prefix, ready, hold):
    receiver = Receiver(directory, manifest)
    receiver.append(0, prefix)
    ready.set()
    hold.wait()


def finish_download(directory, manifest, content, offsets):
    receiver = Receiver(directory, manifest)
    offset = receiver.partial.stat().st_size
    offsets.send(offset)
    offsets.close()
    receiver.append(offset, content[offset:])
    receiver.publish()


class CrashResumeTest(unittest.TestCase):
    def test_new_process_resumes_after_writer_is_killed(self):
        context = get_context("spawn")
        content = bytes(range(256)) * 16384
        manifest = Manifest(len(content), sha256(content).hexdigest())
        cut = 70001
        with tempfile.TemporaryDirectory() as temporary:
            directory = Path(temporary)
            ready = context.Event()
            hold = context.Event()
            writer = context.Process(target=stage_prefix,
                                     args=(directory, manifest, content[:cut], ready, hold))
            writer.start()
            try:
                self.assertTrue(ready.wait(15), "writer did not stage prefix")
            finally:
                writer.kill()
                writer.join(10)
            self.assertIsNotNone(writer.exitcode)
            self.assertNotEqual(writer.exitcode, 0)
            writer.close()
            self.assertFalse((directory / manifest.digest).exists())

            reader, sender = context.Pipe(duplex=False)
            resumed = context.Process(target=finish_download, args=(directory, manifest, content, sender))
            resumed.start()
            sender.close()
            try:
                self.assertTrue(reader.poll(15), "replacement did not report an offset")
                self.assertEqual(reader.recv(), cut)
                resumed.join(15)
                self.assertEqual(resumed.exitcode, 0)
            finally:
                reader.close()
                if resumed.is_alive():
                    resumed.kill()
                    resumed.join()
                resumed.close()
            self.assertEqual((directory / manifest.digest).read_bytes(), content)
            self.assertEqual(list(directory.glob("*.partial")), [])
