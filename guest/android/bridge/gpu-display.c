// SPDX-License-Identifier: GPL-2.0-or-later
// Copyright (C) 2026 unkernel contributors
#include <android/hardware_buffer.h>
#include <android/native_window_jni.h>
#include <drm/drm.h>
#include <drm/virtgpu_drm.h>
#include <errno.h>
#include <fcntl.h>
#include <jni.h>
#include <media/NdkImageReader.h>
#include <poll.h>
#include <stdio.h>
#include <string.h>
#include <sys/eventfd.h>
#include <sys/ioctl.h>
#include <sys/socket.h>
#include <unistd.h>

static AImageReader *reader;
static AImage *frame;
static int fence = -1, render = -1, ready = -1;
static int handles[2] = { -1, -1 };
static uint32_t handle;

static int drm_ioctl(unsigned long request, void *arg)
{
    int result;
    do result = ioctl(render, request, arg); while (result < 0 && errno == EINTR);
    return result;
}

static void release_frame(void)
{
    if (handle) {
        struct drm_gem_close arg = { .handle = handle };
        drm_ioctl(DRM_IOCTL_GEM_CLOSE, &arg);
        handle = 0;
    }
    if (frame) AImage_deleteAsync(frame, fence);
    else if (fence >= 0) close(fence);
    frame = NULL;
    fence = -1;
}

static void close_reader(void)
{
    release_frame();
    if (reader) AImageReader_delete(reader);
    reader = NULL;
    if (render >= 0) close(render);
    render = -1;
    if (ready >= 0) close(ready);
    ready = -1;
    if (handles[0] >= 0) {
        close(handles[0]);
        close(handles[1]);
        handles[0] = handles[1] = -1;
    }
}

static void image_available(void *context, AImageReader *source)
{
    (void)source;
    int fd = (int)(intptr_t)context;
    const uint64_t one = 1;
    ssize_t result;
    do result = write(fd, &one, sizeof(one)); while (result < 0 && errno == EINTR);
}

static int wait_readable(int fd, int timeout)
{
    struct pollfd p = { .fd = fd, .events = POLLIN };
    int result;
    do result = poll(&p, 1, timeout); while (result < 0 && errno == EINTR);
    return result > 0 && (p.revents & POLLIN) && !(p.revents & (POLLERR | POLLNVAL));
}

JNIEXPORT jobject JNICALL Java_dev_unkernel_bridge_Bridge_openGpuDisplay(
    JNIEnv *env, jclass clazz, jint width, jint height)
{
    (void)clazz;
    ANativeWindow *window;
    render = open("/dev/dri/renderD128", O_RDWR | O_CLOEXEC);
    if (render < 0) {
        fprintf(stderr, "Android GPU display: render node: %s\n", strerror(errno));
        return NULL;
    }
    ready = eventfd(0, EFD_CLOEXEC | EFD_NONBLOCK);
    if (ready < 0 || socketpair(AF_UNIX, SOCK_DGRAM | SOCK_CLOEXEC, 0, handles) < 0) {
        fprintf(stderr, "Android GPU display: opening frame channels: %s\n", strerror(errno));
        close_reader();
        return NULL;
    }
    AImageReader_ImageListener listener = {
        .context = (void *)(intptr_t)ready, .onImageAvailable = image_available,
    };
    media_status_t result = AImageReader_newWithUsage(width, height, AIMAGE_FORMAT_RGBA_8888,
        AHARDWAREBUFFER_USAGE_GPU_SAMPLED_IMAGE, 3, &reader);
    if (result == AMEDIA_OK) result = AImageReader_setImageListener(reader, &listener);
    if (result == AMEDIA_OK) result = AImageReader_getWindow(reader, &window);
    if (result == AMEDIA_OK) {
        jobject surface = ANativeWindow_toSurface(env, window);
        if (surface) return surface;
    }
    fprintf(stderr, "Android GPU display: creating image reader surface: %d\n", result);
    close_reader();
    return NULL;
}

// The hardware buffer socket API sends dma-bufs via SCM_RIGHTS. Only the
// fd is needed; the serialized gralloc metadata is opaque.
static int import_buffer(AHardwareBuffer *buffer)
{
    if (AHardwareBuffer_sendHandleToUnixSocket(buffer, handles[0]) == 0) {
        char byte;
        union {
            struct cmsghdr align;
            char bytes[CMSG_SPACE(16 * sizeof(int))];
        } ancillary;
        struct iovec iov = { .iov_base = &byte, .iov_len = sizeof(byte) };
        struct msghdr msg = { .msg_iov = &iov, .msg_iovlen = 1,
            .msg_control = ancillary.bytes, .msg_controllen = sizeof(ancillary.bytes) };
        if (recvmsg(handles[1], &msg, MSG_DONTWAIT | MSG_CMSG_CLOEXEC) >= 0) {
            for (struct cmsghdr *c = CMSG_FIRSTHDR(&msg); c; c = CMSG_NXTHDR(&msg, c)) {
                if (c->cmsg_level != SOL_SOCKET || c->cmsg_type != SCM_RIGHTS) continue;
                size_t count = (c->cmsg_len - CMSG_LEN(0)) / sizeof(int);
                int *fds = (int *)CMSG_DATA(c);
                for (size_t i = 0; i < count; i++) {
                    if (count == 1 && !(msg.msg_flags & MSG_CTRUNC)) {
                        struct drm_prime_handle prime = { .fd = fds[i] };
                        if (drm_ioctl(DRM_IOCTL_PRIME_FD_TO_HANDLE, &prime) == 0) handle = prime.handle;
                        else fprintf(stderr, "Android GPU display: importing dma-buf: %s\n", strerror(errno));
                    }
                    close(fds[i]);
                }
            }
        }
    }
    return handle ? 0 : -1;
}

JNIEXPORT jlong JNICALL Java_dev_unkernel_bridge_Bridge_acquireGpuFrame(
    JNIEnv *env, jclass clazz, jint timeout)
{
    (void)env;
    (void)clazz;
    if (!reader) return -1;
    for (;;) {
        if (!wait_readable(ready, timeout)) return -1;
        uint64_t events;
        if (read(ready, &events, sizeof(events)) != sizeof(events)) return -1;
        media_status_t result = AImageReader_acquireLatestImageAsync(reader, &frame, &fence);
        if (result == AMEDIA_OK) break;
        if (result == AMEDIA_IMGREADER_NO_BUFFER_AVAILABLE) continue;
        fprintf(stderr, "Android GPU display: acquiring frame: %d\n", result);
        return -1;
    }
    if (fence >= 0) {
        if (!wait_readable(fence, 2000)) {
            fprintf(stderr, "Android GPU display: compositor fence did not signal\n");
            return -1;
        }
        close(fence);
        fence = -1;
    }
    AHardwareBuffer *buffer;
    if (AImage_getHardwareBuffer(frame, &buffer) != AMEDIA_OK || import_buffer(buffer) < 0) {
        fprintf(stderr, "Android GPU display: no importable single-plane image buffer\n");
        return -1;
    }
    struct drm_virtgpu_resource_info info = { .bo_handle = handle };
    if (drm_ioctl(DRM_IOCTL_VIRTGPU_RESOURCE_INFO, &info) < 0 || !info.res_handle) {
        fprintf(stderr, "Android GPU display: no Virgl resource ID\n");
        return -1;
    }
    return info.res_handle;
}

JNIEXPORT void JNICALL Java_dev_unkernel_bridge_Bridge_releaseGpuFrame(
    JNIEnv *env, jclass clazz)
{
    (void)env;
    (void)clazz;
    release_frame();
}

JNIEXPORT void JNICALL Java_dev_unkernel_bridge_Bridge_closeGpuDisplay(
    JNIEnv *env, jclass clazz)
{
    (void)env;
    (void)clazz;
    close_reader();
}
