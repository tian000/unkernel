// SPDX-License-Identifier: GPL-2.0-or-later
// Copyright (C) 2026 unkernel contributors
package dev.unkernel.probe;

import android.app.Activity;
import android.content.BroadcastReceiver;
import android.content.Context;
import android.content.Intent;
import android.content.IntentFilter;
import android.graphics.Bitmap;
import android.graphics.Canvas;
import android.os.Bundle;
import android.graphics.Rect;
import android.util.AtomicFile;
import android.util.Log;
import android.view.View;
import android.view.ViewGroup;
import android.view.WindowManager;
import android.widget.Button;
import java.io.File;
import java.io.FileOutputStream;
import java.io.IOException;

public final class MainActivity extends Activity {
    private static final String TAP_WINDOW = "dev.unkernel.probe.TAP_WINDOW";
    static {
        System.loadLibrary("probe");
    }

    private static native int nextCount(int count);
    private int count;
    private Button button;
    private final BroadcastReceiver tapWindow = new BroadcastReceiver() {
        @Override
        public void onReceive(Context context, Intent intent) {
            ViewGroup decor = (ViewGroup) getWindow().getDecorView();
            Rect bounds = new Rect();
            button.getDrawingRect(bounds);
            decor.offsetDescendantRectToMyCoords(button, bounds);
            int x = intent.getIntExtra("x", -1);
            int y = intent.getIntExtra("y", -1);
            // The window is rendered off-screen, so hit-test against that
            // view and invoke its Android click listener without window focus.
            setResultCode(bounds.contains(x, y) && button.performClick() ? 200 : 404);
        }
    };

    @Override
    public void onCreate(Bundle state) {
        super.onCreate(state);
        if (state != null) {
            count = state.getInt("count");
        }
        setShowWhenLocked(true);
        setTurnScreenOn(true);
        getWindow().addFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON
            | WindowManager.LayoutParams.FLAG_FULLSCREEN);
        getWindow().getDecorView().setSystemUiVisibility(
            View.SYSTEM_UI_FLAG_HIDE_NAVIGATION | View.SYSTEM_UI_FLAG_IMMERSIVE_STICKY);
        button = new Button(this);
        button.setText(label());
        button.setOnClickListener(view -> {
            count = nextCount(count);
            button.setText(label());
            saveFrame();
        });
        setContentView(button);
        View decor = getWindow().getDecorView();
        decor.addOnLayoutChangeListener((view, l, t, r, b, ol, ot, or, ob) -> {
            if (l != ol || t != ot || r != or || b != ob) view.post(this::saveFrame);
        });
        // Only a caller with DUMP (the guest command service runs as root)
        // can address this probe's off-screen window.
        registerReceiver(tapWindow, new IntentFilter(TAP_WINDOW), android.Manifest.permission.DUMP, null);
    }

    @Override
    protected void onDestroy() {
        unregisterReceiver(tapWindow);
        super.onDestroy();
    }

    @Override
    protected void onSaveInstanceState(Bundle state) {
        state.putInt("count", count);
        super.onSaveInstanceState(state);
    }

    private String label() {
        return "ARM64 JNI taps: " + count;
    }

    private void saveFrame() {
        View decor = getWindow().getDecorView();
        if (decor.getWidth() <= 0 || decor.getHeight() <= 0) return;
        Bitmap bitmap = Bitmap.createBitmap(decor.getWidth(), decor.getHeight(), Bitmap.Config.ARGB_8888);
        Canvas canvas = new Canvas(bitmap);
        canvas.drawColor(0xfffafafa);
        decor.draw(canvas);
        AtomicFile file = new AtomicFile(new File(getFilesDir(), "window.png"));
        FileOutputStream out = null;
        try {
            out = file.startWrite();
            if (!bitmap.compress(Bitmap.CompressFormat.PNG, 100, out)) throw new IOException("PNG encoding failed");
            file.finishWrite(out);
        } catch (IOException error) {
            if (out != null) file.failWrite(out);
            Log.e("UnkernelProbe", "Could not render the app window", error);
        } finally {
            bitmap.recycle();
        }
    }
}
