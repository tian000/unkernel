#!/usr/bin/env bash
# SPDX-License-Identifier: GPL-2.0-or-later
# Copyright (C) 2026 unkernel contributors
# Run as root on Linux. stdin is a docker export of the ARM64 redroid image.
set -euo pipefail

if [[ $# != 3 ]]; then
    echo "usage: $0 BASE.cpio[.gz] PROBE.apk OUTPUT_DIRECTORY < REDROID_ROOT.tar" >&2
    exit 2
fi
here="$(cd "$(dirname "$0")" && pwd)"
base="$(realpath "$1")"
apk="$(realpath "$2")"
audio="$(dirname "$apk")/audio-hal"
mkdir -p "$3"
out="$(realpath "$3")"
stage="$(mktemp -d)"
trap 'rm -rf "$stage"' EXIT
mkdir -p "$stage/android" "$stage/initrd/bin"
tar -xpf - --numeric-owner -C "$stage/android"
if [[ ! -L "$stage/android/init" || ! -x "$stage/android/system/bin/init" ]]; then
    echo "Expected an exported Redroid root with /init -> /system/bin/init" >&2
    exit 1
fi
rm -f "$stage/android/.dockerenv"
mkdir -p "$stage/android/unkernel/bin"
install -m 0644 "$here/probe.rc" "$stage/android/vendor/etc/init/unkernel-probe.rc"

if gzip -t "$base" 2>/dev/null; then
    archive=(gzip -dc "$base")
else
    archive=(cat "$base")
fi
"${archive[@]}" | (
    cd "$stage"
    cpio -id --quiet bin/busybox kw/layer/usr/bin/kwbox
)
install -m 0755 "$stage/kw/layer/usr/bin/kwbox" "$stage/android/unkernel/bin/kwbox"
install -m 0755 "$stage/bin/busybox" "$stage/initrd/bin/busybox"
install -m 0755 "$here/init" "$stage/initrd/init"
install -m 0755 "$audio" "$stage/initrd/bin/audio-hal"
install -m 0644 "$apk" "$stage/initrd/probe.apk"
for cmd in mkdir mount pivot_root; do
    ln -s busybox "$stage/initrd/bin/$cmd"
done
(
    cd "$stage/initrd"
    find . -print | cpio --quiet -o --format=newc | gzip -n > "$out/initrd.cpio.gz.tmp"
)
mv "$out/initrd.cpio.gz.tmp" "$out/initrd.cpio.gz"

# Allow room for ext4 metadata; file data is served by range from localhost.
size="$(du -s -B 1048576 "$stage/android" | cut -f 1)"
truncate -s 0 "$out/android.ext4.tmp"
truncate -s "$((size + size / 5 + 64))M" "$out/android.ext4.tmp"
mke2fs -q -F -t ext4 -m 0 -O ^orphan_file -d "$stage/android" "$out/android.ext4.tmp"
mv "$out/android.ext4.tmp" "$out/android.ext4"
