// SPDX-License-Identifier: GPL-2.0-or-later
// Copyright (C) 2026 unkernel contributors
package dev.unkernel.probe;

import android.app.Activity;
import android.opengl.GLES20;
import android.opengl.GLSurfaceView;
import android.os.Bundle;
import android.util.Log;
import javax.microedition.khronos.egl.EGLConfig;
import javax.microedition.khronos.opengles.GL10;

public final class GlesActivity extends Activity implements GLSurfaceView.Renderer {
    private static final String TAG = "UnkernelGles";
    private GLSurfaceView surface;
    private boolean alternate;

    @Override
    public void onCreate(Bundle state) {
        super.onCreate(state);
        surface = new GLSurfaceView(this);
        surface.setEGLContextClientVersion(2);
        surface.setRenderer(this);
        surface.setRenderMode(GLSurfaceView.RENDERMODE_WHEN_DIRTY);
        surface.setOnClickListener(view -> {
            surface.queueEvent(() -> alternate = !alternate);
            surface.requestRender();
        });
        setContentView(surface);
    }

    @Override public void onPause() { super.onPause(); surface.onPause(); }
    @Override public void onResume() { super.onResume(); surface.onResume(); }

    @Override
    public void onSurfaceCreated(GL10 gl, EGLConfig config) {
        Log.i(TAG, "vendor=" + GLES20.glGetString(GLES20.GL_VENDOR)
            + " renderer=" + GLES20.glGetString(GLES20.GL_RENDERER)
            + " version=" + GLES20.glGetString(GLES20.GL_VERSION));
    }

    @Override
    public void onSurfaceChanged(GL10 gl, int width, int height) {
        GLES20.glViewport(0, 0, width, height);
    }

    @Override
    public void onDrawFrame(GL10 gl) {
        GLES20.glClearColor(alternate ? 1.0f : 0.0f, alternate ? 0.25f : 0.75f, 0.5f, 1.0f);
        GLES20.glClear(GLES20.GL_COLOR_BUFFER_BIT);
        Log.i(TAG, "draw alternate=" + alternate + " error=" + GLES20.glGetError());
    }
}
