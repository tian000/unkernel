#!/usr/bin/env bash
# SPDX-License-Identifier: GPL-2.0-or-later
# Copyright (C) 2026 unkernel contributors
set -euo pipefail

src="$(cd "$(dirname "$0")" && pwd)"
root="$(cd "$src/../../.." && pwd)"
sdk="${ANDROID_SDK_ROOT:-${ANDROID_HOME:?Set ANDROID_HOME or ANDROID_SDK_ROOT}}"
tools="$sdk/build-tools/${ANDROID_BUILD_TOOLS_VERSION:-35.0.0}"
jar="$sdk/platforms/android-35/android.jar"
ndk="${ANDROID_NDK_HOME:-$sdk/ndk/28.2.13676358}"
case "$(uname -s):$(uname -m)" in
    Darwin:*) host=darwin-x86_64 ;;
    Linux:x86_64) host=linux-x86_64 ;;
    *) echo "Unsupported NDK host" >&2; exit 1 ;;
esac
out="${1:-$root/vendor/build/android/probe}"
mkdir -p "$out"
out="$(cd "$out" && pwd)"
stage="$(mktemp -d)"
trap 'rm -rf "$stage"' EXIT
mkdir -p "$stage/classes" "$stage/dex" "$stage/lib/arm64-v8a"

javac --release 8 -classpath "$jar" -d "$stage/classes" "$src/"*.java
"$tools/d8" --min-api 23 --lib "$jar" --output "$stage/dex" \
    "$stage/classes/dev/unkernel/probe/"*.class
"$ndk/toolchains/llvm/prebuilt/$host/bin/aarch64-linux-android23-clang" \
    -shared -fPIC -Wall -Wextra -Werror -o "$stage/lib/arm64-v8a/libprobe.so" "$src/probe.c"
"$ndk/toolchains/llvm/prebuilt/$host/bin/aarch64-linux-android31-clang" \
    -Wall -Wextra -Werror -o "$out/audio-hal" "$src/audio-hal.c" -ldl -llog
"$tools/aapt2" link -o "$stage/unsigned.apk" -I "$jar" --manifest "$src/AndroidManifest.xml"
(
    cd "$stage/dex"
    zip -q "$stage/unsigned.apk" classes.dex
    cd "$stage"
    zip -q "$stage/unsigned.apk" lib/arm64-v8a/libprobe.so
)
"$tools/zipalign" -f -P 16 4 "$stage/unsigned.apk" "$stage/aligned.apk"
key="$out/probe-dev.p12"
if [[ ! -f "$key" ]]; then
    keytool -genkeypair -keystore "$key" -storetype PKCS12 -storepass android \
        -alias probe -keyalg RSA -keysize 2048 -validity 3650 -dname "CN=Unkernel APK Probe"
fi
"$tools/apksigner" sign --ks "$key" --ks-pass pass:android \
    --out "$out/probe.apk" "$stage/aligned.apk"
"$tools/apksigner" verify "$out/probe.apk"
printf '%s\n' "$out/probe.apk"
