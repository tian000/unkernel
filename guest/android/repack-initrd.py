#!/usr/bin/env python3
# SPDX-License-Identifier: GPL-2.0-or-later
# Copyright (C) 2026 unkernel contributors
"""Update the local Android probe and init script without repacking ext4."""

import argparse
import gzip
from pathlib import Path
import shutil
import subprocess
import tempfile


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("base", type=Path, help="existing local Android initrd.cpio.gz")
    parser.add_argument("apk", type=Path, help="newly built probe.apk")
    parser.add_argument("output", type=Path, help="destination for the experimental initrd")
    parser.add_argument("--bridge", type=Path, help="directory containing the built Android bridge")
    args = parser.parse_args()
    if args.base.resolve() == args.output.resolve():
        parser.error("write the experimental image to a different file")

    here = Path(__file__).resolve().parent
    with tempfile.TemporaryDirectory() as directory:
        stage = Path(directory)
        subprocess.run(["cpio", "-id"], input=gzip.decompress(args.base.read_bytes()), cwd=stage, check=True)
        shutil.copy2(here / "init", stage / "init")
        shutil.copy2(args.apk, stage / "probe.apk")
        if args.bridge:
            for name in ("android-bridge.jar", "libandroid-bridge.so"):
                shutil.copy2(args.bridge / name, stage / name)
        names = subprocess.check_output(["find", ".", "-print"], cwd=stage)
        archive = subprocess.check_output(["cpio", "-o", "-H", "newc"], input=names, cwd=stage)
        args.output.write_bytes(gzip.compress(archive, mtime=0))


if __name__ == "__main__":
    main()
