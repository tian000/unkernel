# Android APK probe

This local demo boots Android 12 in an Unkernel Web Worker and installs
`dev.unkernel.probe`. Click **Boot Android** on
`http://127.0.0.1:4178/android-probe.html`, wait for the activity to appear,
then click the Android button. Its count increments in `libprobe.so`, an
ARM64 JNI library inside the APK. Reloading starts a fresh guest.

Vite serves files over loopback, including byte ranges from a read-only
Android disk image of about 2 GB. The Android guest executes in the tab and
keeps writes in RAM. Its configuration is intended for this local demo.

From the repository root, build the signed test APK with
`guest/android/probe/build.sh`. Set `ANDROID_SDK_ROOT` to a local Android SDK
with platform 35, Build Tools 35.0.0 and NDK 28.2.13676358. A JDK is also
required. The default output is `vendor/build/android/probe/probe.apk`.

Build Unkernel from this checkout using the [kernel build instructions](../../kernel/README.md).
Copy the lowered `vmlinux32.wasm` to `web/public/android-probe/kernel.wasm`.
On Linux, as root, pipe a Docker export of the ARM64 Redroid Android 12
container into the packer (which requires `cpio` and `mke2fs`):

```sh
docker export unkernel-android-root | guest/android/pack.sh \
    vendor/build/initramfs/base.cpio vendor/build/android/probe/probe.apk \
    web/public/android-probe
```

The image used for this probe was
`redroid/redroid@sha256:d3fb6daeaed9a7c98b05d649ed925ad9c6f45f578d1fd8c386951595d53778b2`.
Once the kernel, initramfs, and ext4 image are in place, start Vite:

```sh
npm install --prefix vendor/build/android/web-tools vite
npm ci --prefix guest/android --ignore-scripts
node vendor/build/android/web-tools/node_modules/vite/bin/vite.js \
    --config guest/android/vite.config.mjs --port 4178 --strictPort
```

When Android's display capture yields a black frame, the probe draws its own
Android view to a bitmap. In this mode it also receives the browser tap
coordinates and invokes the Android button if the tap lands on it. These
fallbacks are specific to the probe; arbitrary APK graphics and input
compatibility have yet to be established.

For another APK, open `http://127.0.0.1:4178/android-apk.html`, choose a local
standalone APK, and click **Boot and launch APK**. The page streams the file
directly into Android's package installer over the guest connection. If
needed, pass `?activity=package.name%2F.MainActivity` to select the APK's
entry activity. The guest uses the APK's ARM64 libraries and starts offline
unless you enable networking. By default, writes are kept in RAM; use a checkpoint or
a saved browser snapshot to keep the APK across reloads.
The APK runner boots a 720 × 1600 portrait display at 288 DPI, which gives
Android apps a 400 × 889 dp layout.

The experimental APK runner accepts these URL options:

- `probe=gles` installs the bundled GLES probe. Tap the color field to
  redraw it. Guest diagnostics report the vendor, renderer, and GLES error.
- `gpu=virgl` lets Redroid select Mesa/GBM on Unkernel's virtio-gpu.
  The runner draws a direct 3D scanout if the guest provides one; otherwise
  it captures Android's composition as before. Use without this flag for
  the software-rendered comparison.
- `cpus=2` or `cpus=4` selects the matching Android SMP kernel. The
  local dev server supplies the headers required for shared memory.
- `dex64=1` selects ARM64 dex2oat before app installation, so its success
  and cost can be evaluated separately from boot and the GPU.

- `gpu=virgl&display=gpu` shows the Android compositor's 450 × 1000 GPU
  texture in the browser without copying it through `/dev/fb0`. When
  sharing or displaying the texture fails, the bridge switches to the
  framebuffer mirror. Rebuild the bridge and runner initrd to try it.
- `display=capture` forces screenshot polling for comparison. Otherwise the
  runner mirrors Android's composed display into `/dev/fb0`. It requests
  450 × 1000 and uses a smaller portrait framebuffer if that is all the
  guest can allocate. Android still lays out at 720 × 1600. If the mirror
  produces no frame, the runner falls back to screenshots. The same
  persistent guest process injects touch and basic keyboard input.
- `perf=1` reports the display path and the time from pointer release to
  the next changed canvas frame under **Guest diagnostics**. The browser
  performance timeline also records intervals between changed frames less
  than two seconds apart. These are canvas measurements; they do not
  count frames that an app rendered but the browser did not show.
- `checkpoint=1` keeps Android's installed APK and app data on a local
  browser disk. After the first install, **Launch installed APK** skips
  installation and boots a new Android guest. Each configuration has its
  own checkpoint and only one tab can use it at a time. If the runner
  reports that the APK is missing, select the original APK and retry to
  repair the installation on that disk.
- With software graphics and no checkpoint disk, **Save browser snapshot**
  stores compressed guest memory in the browser and **Resume saved APK** restores
  it on the next page load.
- `gpu=virgl&snapshot=1` enables an experimental snapshot without a checkpoint
  disk. Saving stops the app and the Android framework so they release their
  graphics resources. Restoring restarts Android services and opens the APK
  with its saved app data. It does not preserve the running app or GPU state.
  Snapshots are stored without encryption and may contain app secrets; use
  disposable test accounts.
- `autorun=1` starts a previously saved session or checkpoint automatically.
- `net=1` enables guest Ethernet. The Android Vite server relays TCP to
  public IPv4 hosts on ports 80 and 443; the guest handles HTTPS itself.
  The relay runs on this Mac and does not accept other origins, private
  destinations, or UDP. Adding the option reboots Android and reuses an
  existing disk checkpoint on the same origin.
- `probe=network` enables the same network and reports Android's internet
  validation and the HTTPS status of a public connectivity check.

Build the probe as above, then build and pack the display and input bridge:

```sh
guest/android/bridge/build.sh vendor/build/android/bridge
python3 guest/android/repack-initrd.py web/public/android-probe/initrd.cpio.gz \
    vendor/build/android/probe/probe.apk web/public/android-probe/initrd-runner.cpio.gz \
    --bridge vendor/build/android/bridge
cp web/public/android-probe/initrd-runner.cpio.gz web/public/android-probe/initrd-network-probe.cpio.gz
```

For `checkpoint=1`, create a blank ext4 data template with e2fsprogs:

```sh
truncate -s 2G vendor/build/android/android-data.ext4
mke2fs -q -F -t ext4 -b 4096 -m 0 \
    -E lazy_itable_init=1,lazy_journal_init=1,root_owner=1000:1000 vendor/build/android/android-data.ext4
node kernel/tools/kwsparse.mjs encode vendor/build/android/android-data.ext4 \
    -o web/public/android-probe/android-data.kwsparse.gz
```

Put matching builds of `virgl.mjs` and `virgl.wasm` in
`web/public/android-probe/`. For SMP, build the SMP variant from the same
Android-capable kernel source and copy its lowered `vmlinux32.wasm` to
that folder as `kernel-smp.wasm`.

`node guest/android/measure.mjs --apk /path/to/app.apk --activity package.name/.MainActivity` runs the same
guest and records boot/package/launch stages, Android frame counters, and
sampled AArch64 instructions by guest library. Add `--cpus 2` or
`--dex64` to isolate those changes. This Node harness diagnoses the guest;
the browser runner is needed to test WebGL rendering and presentation.
