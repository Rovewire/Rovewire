"""Package the DSH host fixture with an Android x86_64 peer probe."""

import argparse
from pathlib import Path
import tarfile

SOURCE = Path(__file__).resolve().parent


def pack(probe, output):
    with probe.open("rb") as binary:
        header = binary.read(20)
    if header[:6] != b"\x7fELF\x02\x01" or header[18:20] != b"\x3e\x00":
        raise ValueError("expected a little-endian x86_64 ELF probe")

    with tarfile.open(output, "x:gz") as archive:
        for name in ("package.json", "cordis.patch.yml", "index.js"):
            archive.add(SOURCE / name, arcname=f"package/{name}")
        info = archive.gettarinfo(str(probe), arcname="package/bin/peer-connectivity")
        info.mode = 0o755
        with probe.open("rb") as binary:
            archive.addfile(info, binary)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("probe", type=Path)
    parser.add_argument("output", type=Path)
    args = parser.parse_args()
    pack(args.probe, args.output)
