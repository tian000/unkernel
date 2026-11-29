// SPDX-License-Identifier: GPL-2.0-or-later
// Copyright (C) 2026 unkernel contributors
package dev.unkernel.bridge;

import android.graphics.PixelFormat;
import android.graphics.Rect;
import android.media.Image;
import android.media.ImageReader;
import android.os.Handler;
import android.os.IBinder;
import android.os.Looper;
import android.os.SystemClock;
import android.view.InputDevice;
import android.view.InputEvent;
import android.view.KeyCharacterMap;
import android.view.KeyEvent;
import android.view.MotionEvent;
import android.view.Surface;
import java.io.BufferedReader;
import java.io.FileDescriptor;
import java.io.FileInputStream;
import java.io.FileOutputStream;
import java.io.PrintStream;
import java.io.InputStreamReader;
import java.lang.reflect.Method;
import java.nio.ByteBuffer;
import java.nio.file.Files;
import java.nio.file.Path;
import java.nio.file.Paths;
import java.nio.file.StandardCopyOption;

public final class Bridge {
    private static native int openFramebuffer();
    private static native void closeFramebuffer();
    private static native void publish(ByteBuffer pixels, int stride, int width, int height);
    private static native Surface openGpuDisplay(int width, int height);
    private static native long acquireGpuFrame(int timeout);
    private static native void releaseGpuFrame();
    private static native void closeGpuDisplay();
    private static final PrintStream frames = new PrintStream(new FileOutputStream(FileDescriptor.out), true);
    private static final Object gpuAckLock = new Object();
    private static long gpuAck;
    private static ImageReader framebufferReader;
    private static final PrintStream log = new PrintStream(new FileOutputStream(FileDescriptor.err), true);
    private static long down;
    private static float lastX, lastY;

    private static void input() {
        try {
            Class<?> type = Class.forName("android.hardware.input.InputManager");
            Object manager = type.getMethod("getInstance").invoke(null);
            Method inject = type.getMethod("injectInputEvent", InputEvent.class, int.class);
            BufferedReader in = new BufferedReader(new InputStreamReader(new FileInputStream(FileDescriptor.in), "UTF-8"));
            log.println("Android input ready");
            for (String line; (line = in.readLine()) != null;) {
                try {
                    String[] fields = line.split(" ", 4);
                    long now = SystemClock.uptimeMillis();
                    if (fields[0].equals("frame") && fields.length == 3) {
                        long seq = Long.parseLong(fields[1]);
                        synchronized (gpuAckLock) {
                            gpuAck = fields[2].equals("ok") ? seq : -seq;
                            gpuAckLock.notifyAll();
                        }
                    } else if (fields[0].equals("key")) {
                        int key = Integer.parseInt(fields[1]);
                        inject.invoke(manager, new KeyEvent(now, now, KeyEvent.ACTION_DOWN, key, 0), 0);
                        inject.invoke(manager, new KeyEvent(now, now, KeyEvent.ACTION_UP, key, 0), 0);
                    } else if (fields[0].equals("text")) {
                        KeyEvent[] keys = KeyCharacterMap.load(KeyCharacterMap.VIRTUAL_KEYBOARD)
                                .getEvents(line.substring(5).toCharArray());
                        if (keys != null) for (KeyEvent key : keys) inject.invoke(manager, key, 0);
                    } else if (fields[0].equals("touch") && fields.length == 4) {
                        int action = Integer.parseInt(fields[1]);
                        if (action < MotionEvent.ACTION_DOWN || action > MotionEvent.ACTION_CANCEL) continue;
                        if (action == MotionEvent.ACTION_DOWN) down = now;
                        if (down == 0) continue;
                        lastX = Float.parseFloat(fields[2]);
                        lastY = Float.parseFloat(fields[3]);
                        MotionEvent event = MotionEvent.obtain(down, now, action, lastX, lastY, 0);
                        event.setSource(InputDevice.SOURCE_TOUCHSCREEN);
                        try { inject.invoke(manager, event, 0); } finally { event.recycle(); }
                        if (action == MotionEvent.ACTION_UP || action == MotionEvent.ACTION_CANCEL) down = 0;
                    }
                } catch (Exception error) { log.println("Android input: " + error); }
            }
            if (down != 0) {
                MotionEvent event = MotionEvent.obtain(down, SystemClock.uptimeMillis(),
                        MotionEvent.ACTION_CANCEL, lastX, lastY, 0);
                event.setSource(InputDevice.SOURCE_TOUCHSCREEN);
                try { inject.invoke(manager, event, 0); } finally { event.recycle(); }
            }
            log.println("Android input channel closed");
            System.exit(0);
        } catch (Throwable error) { error.printStackTrace(log); }
    }

    private static void project(IBinder token, Surface target, int width, int height) throws Exception {
        Class<?> transaction = Class.forName("android.view.SurfaceControl$Transaction");
        Object t = transaction.getConstructor().newInstance();
        try {
            transaction.getMethod("setDisplaySurface", IBinder.class, Surface.class).invoke(t, token, target);
            transaction.getMethod("setDisplayProjection", IBinder.class, int.class, Rect.class, Rect.class)
                    .invoke(t, token, 0, new Rect(0, 0, 720, 1600), new Rect(0, 0, width, height));
            transaction.getMethod("setDisplayLayerStack", IBinder.class, int.class).invoke(t, token, 0);
            transaction.getMethod("apply").invoke(t);
        } finally {
            ((AutoCloseable) t).close();
        }
    }

    private static void startFramebuffer(IBinder token, Handler handler) throws Exception {
        final int mode = openFramebuffer();
        if (mode == 0) throw new IllegalStateException("No usable Android framebuffer");
        final int width = mode >>> 16, height = mode & 0xffff;
        ImageReader reader = ImageReader.newInstance(width, height, PixelFormat.RGBA_8888, 3);
        reader.setOnImageAvailableListener(source -> {
            try (Image image = source.acquireLatestImage()) {
                if (image == null) return;
                Image.Plane plane = image.getPlanes()[0];
                publish(plane.getBuffer(), plane.getRowStride(), width, height);
            } catch (RuntimeException error) { log.println("Android frame: " + error); }
        }, handler);
        try {
            project(token, reader.getSurface(), width, height);
            framebufferReader = reader;
        } catch (Exception error) {
            reader.close();
            closeFramebuffer();
            throw error;
        }
        log.println("Android display mirror ready");
    }

    private static boolean startGpu(IBinder token, Handler handler) throws Exception {
        final int width = 450, height = 1000;
        Surface surface = openGpuDisplay(width, height);
        if (surface == null) return false;
        try {
            project(token, surface, width, height);
        } catch (Exception error) {
            closeGpuDisplay();
            throw error;
        } finally {
            surface.release();
        }
        // Wait off the main looper. Keep ownership of exactly one frame
        // until the browser has submitted its blit to the Virgl renderer.
        new Thread(() -> {
            String reason = "no shareable compositor texture";
            try {
                for (long seq = 1; ; seq++) {
                    long resource = acquireGpuFrame(seq == 1 ? 8000 : -1);
                    if (resource < 0) break;
                    frames.println("gpu " + seq + " " + resource + " " + width + " " + height);
                    long deadline = SystemClock.uptimeMillis() + 8000;
                    synchronized (gpuAckLock) {
                        while (gpuAck != seq && gpuAck != -seq) {
                            long remaining = deadline - SystemClock.uptimeMillis();
                            if (remaining <= 0) break;
                            gpuAckLock.wait(remaining);
                        }
                        if (gpuAck != seq) {
                            reason = "browser did not present the texture";
                            break;
                        }
                    }
                    releaseGpuFrame();
                }
            } catch (InterruptedException error) {
                Thread.currentThread().interrupt();
            }
            final String fallbackReason = reason;
            handler.post(() -> {
                log.println("Android GPU display: " + fallbackReason + "; using framebuffer");
                frames.println("fallback");
                try { startFramebuffer(token, handler); }
                catch (Exception error) { error.printStackTrace(log); }
                finally { closeGpuDisplay(); }
            });
        }, "host-gpu-display").start();
        return true;
    }

    public static void main(String[] args) throws Exception {
        log.println("Starting Android bridge");
        if (Looper.myLooper() == null) Looper.prepareMainLooper();
        new Thread(Bridge::input, "host-input").start();
        if (args.length != 0) {
            boolean loaded = false;
            try {
                // ART isolates native class loaders from arbitrary system paths.
                // Load our helper from app data, then unlink the already mapped ELF.
                Path library = Files.createTempFile(Paths.get("/data/local/tmp"), "unkernel-bridge-", ".so");
                try {
                    Files.copy(Paths.get("/unkernel/libandroid-bridge.so"), library, StandardCopyOption.REPLACE_EXISTING);
                    System.load(library.toString());
                    loaded = true;
                } finally {
                    Files.deleteIfExists(library);
                }
                Class<?> surface = Class.forName("android.view.SurfaceControl");
                IBinder token = (IBinder) surface.getMethod("createDisplay", String.class, boolean.class)
                        .invoke(null, "Unkernel mirror", false);
                Handler handler = new Handler(Looper.myLooper());
                boolean gpu = false;
                if (args[0].equals("gpu")) {
                    try { gpu = startGpu(token, handler); }
                    catch (Exception error) { error.printStackTrace(log); }
                }
                if (!gpu) startFramebuffer(token, handler);
                Looper.loop();
                surface.getMethod("destroyDisplay", IBinder.class).invoke(null, token);
                return;
            } catch (Throwable error) {
                error.printStackTrace(log);
            } finally {
                if (loaded) {
                    if (framebufferReader != null) framebufferReader.close();
                    closeFramebuffer();
                }
            }
        }
        Looper.loop();
    }
}
