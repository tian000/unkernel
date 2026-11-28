// SPDX-License-Identifier: GPL-2.0-or-later
// Copyright (C) 2026 unkernel contributors
#include <errno.h>
#include <fcntl.h>
#include <jni.h>
#include <linux/fb.h>
#include <stdint.h>
#include <stdio.h>
#include <string.h>
#include <sys/ioctl.h>
#include <sys/mman.h>
#include <unistd.h>

static int fb = -1;
static uint8_t *pixels;
static unsigned int pitch;
static int failed;

static int open_framebuffer(int w, int h)
{
    struct fb_var_screeninfo var;
    struct fb_fix_screeninfo fix;
    const char *stage = "open";
    fb = open("/dev/fb0", O_RDWR | O_CLOEXEC);
    if (fb < 0) goto fail;
    stage = "get geometry";
    if (ioctl(fb, FBIOGET_VSCREENINFO, &var) < 0) goto fail;
    if (var.xres != (unsigned)w || var.yres != (unsigned)h || var.bits_per_pixel != 32) {
        var.xres = var.xres_virtual = w;
        var.yres = var.yres_virtual = h;
        var.xoffset = var.yoffset = 0;
        var.bits_per_pixel = 32;
        stage = "set geometry";
        if (ioctl(fb, FBIOPUT_VSCREENINFO, &var) < 0 ||
            ioctl(fb, FBIOGET_VSCREENINFO, &var) < 0) goto fail;
    }
    stage = "validate geometry";
    errno = EINVAL;
    if (var.xres != (unsigned)w || var.yres != (unsigned)h || var.bits_per_pixel != 32 ||
        ioctl(fb, FBIOGET_FSCREENINFO, &fix) < 0 || fix.line_length < (unsigned)w * 4 ||
        fix.smem_len < fix.line_length * (unsigned)h) goto fail;
    stage = "mmap";
    void *mapped = mmap(NULL, fix.smem_len, PROT_READ | PROT_WRITE, MAP_SHARED, fb, 0);
    if (mapped == MAP_FAILED) goto fail;
    pixels = mapped;
    pitch = fix.line_length;
    fprintf(stderr, "Android framebuffer mapped: %dx%d\n", w, h);
    return 1;
fail:
    fprintf(stderr, "Android framebuffer %s: %s\n", stage, strerror(errno));
    if (fb >= 0) close(fb);
    failed = 1;
    return 0;
}

JNIEXPORT void JNICALL Java_dev_unkernel_bridge_Bridge_publish(
    JNIEnv *env, jclass clazz, jobject buffer, jint stride, jint w, jint h)
{
    (void)clazz;
    if (failed || w != 450 || h != 1000 || stride < w * 4 ||
        (*env)->GetDirectBufferCapacity(env, buffer) < (int64_t)stride * (h - 1) + w * 4) return;
    const uint8_t *raw = (*env)->GetDirectBufferAddress(env, buffer);
    if (!raw || (!pixels && !open_framebuffer(w, h))) return;
    for (int y = 0; y < h; y++) {
        const uint8_t *src = raw + (size_t)y * stride;
        uint8_t *dst = pixels + (size_t)y * pitch;
        for (int x = 0; x < w; x++, src += 4, dst += 4) {
            dst[0] = src[2];
            dst[1] = src[1];
            dst[2] = src[0];
            dst[3] = 255;
        }
    }
}
