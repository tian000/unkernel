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
    private static native void publish(ByteBuffer pixels, int stride, int width, int height);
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
                    if (fields[0].equals("key")) {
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

    public static void main(String[] args) throws Exception {
        log.println("Starting Android bridge");
        if (Looper.myLooper() == null) Looper.prepareMainLooper();
        new Thread(Bridge::input, "host-input").start();
        if (args.length != 0) {
            try {
                // ART isolates native class loaders from arbitrary system paths.
                // Load our helper from app data, then unlink the already mapped ELF.
                Path library = Files.createTempFile(Paths.get("/data/local/tmp"), "unkernel-bridge-", ".so");
                try {
                    Files.copy(Paths.get("/unkernel/libandroid-bridge.so"), library, StandardCopyOption.REPLACE_EXISTING);
                    System.load(library.toString());
                } finally {
                    Files.deleteIfExists(library);
                }
                // Keep the Android phone at 720×1600 while fitting kwfb's
                // contiguous allocation limit at the same aspect ratio.
                final int width = 450, height = 1000;
                ImageReader reader = ImageReader.newInstance(width, height, PixelFormat.RGBA_8888, 3);
                reader.setOnImageAvailableListener(source -> {
                    try (Image image = source.acquireLatestImage()) {
                        if (image == null) return;
                        Image.Plane plane = image.getPlanes()[0];
                        publish(plane.getBuffer(), plane.getRowStride(), width, height);
                    } catch (RuntimeException error) { log.println("Android frame: " + error); }
                }, new Handler(Looper.myLooper()));
                Class<?> surface = Class.forName("android.view.SurfaceControl");
                IBinder token = (IBinder) surface.getMethod("createDisplay", String.class, boolean.class)
                        .invoke(null, "Unkernel mirror", false);
                Class<?> transaction = Class.forName("android.view.SurfaceControl$Transaction");
                Object t = transaction.getConstructor().newInstance();
                transaction.getMethod("setDisplaySurface", IBinder.class, Surface.class).invoke(t, token, reader.getSurface());
                transaction.getMethod("setDisplayProjection", IBinder.class, int.class, Rect.class, Rect.class)
                        .invoke(t, token, 0, new Rect(0, 0, 720, 1600), new Rect(0, 0, width, height));
                transaction.getMethod("setDisplayLayerStack", IBinder.class, int.class).invoke(t, token, 0);
                transaction.getMethod("apply").invoke(t);
                log.println("Android display mirror ready");
                Looper.loop();
                reader.close();
                surface.getMethod("destroyDisplay", IBinder.class).invoke(null, token);
                return;
            } catch (Throwable error) { error.printStackTrace(log); }
        }
        Looper.loop();
    }
}
