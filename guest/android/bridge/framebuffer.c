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
static size_t mapped_size;
static unsigned int pitch;
static unsigned int width, height;

JNIEXPORT jint JNICALL Java_dev_unkernel_bridge_Bridge_openFramebuffer(
    JNIEnv *env, jclass clazz)
{
    (void)env;
    (void)clazz;
    if (pixels) return (width << 16) | height;
    struct fb_var_screeninfo var;
    struct fb_fix_screeninfo fix;
    const char *stage = "open";
    fb = open("/dev/fb0", O_RDWR | O_CLOEXEC);
    if (fb < 0) goto fail;
    stage = "get geometry";
    if (ioctl(fb, FBIOGET_VSCREENINFO, &var) < 0) goto fail;
    // kwfb requests 450x1000 from the host; under memory pressure it may
    // allocate a smaller mode. Mirror into that allocation instead of
    // retrying the failed size or falling back to screenshot polling.
    stage = "validate geometry";
    errno = EINVAL;
    if (!var.xres || var.xres > 450 || !var.yres || var.yres > 1000 ||
        var.xres * 20 > var.yres * 9 + 19 || var.yres * 9 > var.xres * 20 + 19 ||
        var.bits_per_pixel != 32 || var.red.offset != 16 ||
        var.green.offset != 8 || var.blue.offset != 0 ||
        ioctl(fb, FBIOGET_FSCREENINFO, &fix) < 0 || fix.line_length < var.xres * 4 ||
        fix.smem_len < fix.line_length * var.yres) goto fail;
    stage = "mmap";
    void *mapped = mmap(NULL, fix.smem_len, PROT_READ | PROT_WRITE, MAP_SHARED, fb, 0);
    if (mapped == MAP_FAILED) goto fail;
    pixels = mapped;
    mapped_size = fix.smem_len;
    pitch = fix.line_length;
    width = var.xres;
    height = var.yres;
    fprintf(stderr, "Android framebuffer mapped: %ux%u\n", width, height);
    return (width << 16) | height;
fail:
    fprintf(stderr, "Android framebuffer %s: %s\n", stage, strerror(errno));
    if (fb >= 0) close(fb);
    fb = -1;
    return 0;
}

JNIEXPORT void JNICALL Java_dev_unkernel_bridge_Bridge_closeFramebuffer(
    JNIEnv *env, jclass clazz)
{
    (void)env;
    (void)clazz;
    if (pixels) munmap(pixels, mapped_size);
    if (fb >= 0) close(fb);
    pixels = NULL;
    fb = -1;
}

JNIEXPORT void JNICALL Java_dev_unkernel_bridge_Bridge_publish(
    JNIEnv *env, jclass clazz, jobject buffer, jint stride, jint w, jint h)
{
    (void)clazz;
    if (!pixels || (unsigned)w != width || (unsigned)h != height || stride < w * 4 ||
        (*env)->GetDirectBufferCapacity(env, buffer) < (int64_t)stride * (h - 1) + w * 4) return;
    const uint8_t *raw = (*env)->GetDirectBufferAddress(env, buffer);
    if (!raw) return;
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
