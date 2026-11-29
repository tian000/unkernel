#!/usr/bin/env bash
# SPDX-License-Identifier: GPL-2.0-or-later
# Copyright (C) 2026 unkernel contributors
set -euo pipefail
src="$(cd "$(dirname "$0")" && pwd)"
sdk="${ANDROID_SDK_ROOT:-${ANDROID_HOME:?Set ANDROID_HOME or ANDROID_SDK_ROOT}}"
tools="$sdk/build-tools/${ANDROID_BUILD_TOOLS_VERSION:-35.0.0}"
ndk="${ANDROID_NDK_HOME:-$sdk/ndk/28.2.13676358}"
case "$(uname -s):$(uname -m)" in
    Darwin:*) host=darwin-x86_64 ;;
    Linux:x86_64) host=linux-x86_64 ;;
    *) echo "Unsupported NDK host" >&2; exit 1 ;;
esac
out="${1:?Pass the output directory}"
mkdir -p "$out"
stage="$(mktemp -d)"
trap 'rm -rf "$stage"' EXIT
jar="$sdk/platforms/android-35/android.jar"
javac --release 8 -cp "$jar" -d "$stage" "$src/Bridge.java"
"$tools/d8" --min-api 31 --lib "$jar" --output "$out/android-bridge.jar" "$stage/dev/unkernel/bridge/Bridge.class"
"$ndk/toolchains/llvm/prebuilt/$host/bin/aarch64-linux-android31-clang" \
    -O2 -shared -fPIC -Wall -Wextra -Werror -o "$out/libandroid-bridge.so" "$src/framebuffer.c" "$src/gpu-display.c" \
    -landroid -lmediandk -lnativewindow
