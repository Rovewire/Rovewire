"""Package the DSH host fixture with an Android arm64 or x86_64 peer probe."""

import argparse
import os
from pathlib import Path
import struct
import tarfile

SOURCE = Path(__file__).resolve().parent


def validate_probe(binary):
    header = binary.read(64)
    if len(header) != 64 or header[:6] != b"\x7fELF\x02\x01":
        raise ValueError("expected a 64-bit little-endian ELF probe")
    kind, machine = struct.unpack_from("<HH", header, 16)
    if kind != 3 or machine not in (62, 183):
        raise ValueError("expected an x86_64 or AArch64 position-independent executable")
    table_offset, = struct.unpack_from("<Q", header, 32)
    stride, count = struct.unpack_from("<HH", header, 54)
    file_size = os.fstat(binary.fileno()).st_size
    if stride != 56 or table_offset + stride * count > file_size:
        raise ValueError("invalid ELF program header table")
    interpreter = b"/system/bin/linker64\0"
    for index in range(count):
        binary.seek(table_offset + index * stride)
        segment, _, offset, _, _, size, _, _ = struct.unpack("<IIQQQQQQ", binary.read(stride))
        if segment == 3:  # PT_INTERP
            if size == len(interpreter) and offset + size <= file_size:
                binary.seek(offset)
                if binary.read(size) == interpreter:
                    return
            break
    raise ValueError("expected the Android 64-bit dynamic linker")


def pack(probe, output):
    with probe.open("rb") as binary:
        validate_probe(binary)

        binary.seek(0)
        with tarfile.open(output, "x:gz") as archive:
            for name in ("package.json", "cordis.patch.yml", "index.js", "lookup-receipt.js", "approved-test.js", "project-report.js", "request-storage.js"):
                archive.add(SOURCE / name, arcname=f"package/{name}")
            info = tarfile.TarInfo("package/bin/peer-connectivity")
            info.size = os.fstat(binary.fileno()).st_size
            info.mode = 0o755
            archive.addfile(info, binary)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("probe", type=Path)
    parser.add_argument("output", type=Path)
    args = parser.parse_args()
    pack(args.probe, args.output)
