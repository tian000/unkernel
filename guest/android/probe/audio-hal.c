// SPDX-License-Identifier: GPL-2.0-or-later
// Copyright (C) 2026 unkernel contributors
// Start the 64-bit audio factory libraries from the pinned Android 12 image.
#include <dlfcn.h>
#include <android/log.h>
#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>
#include <string.h>

#define AOSP_STRING "_ZNSt3__112basic_stringIcNS_11char_traitsIcEENS_9allocatorIcEEE"
#define HIDL "_ZN7android8hardware"
#define LOG(...) __android_log_print(ANDROID_LOG_ERROR, "UnkernelAudio", __VA_ARGS__)

// AArch64 Android 12 libc++ std::__1::string. Let the guest's own libc++
// initialize and destroy it, including its small-string representation.
typedef struct { uintptr_t storage[3]; } aosp_string;

int main(void)
{
    void *libcxx = dlopen("libc++.so", RTLD_NOW);
    void *hidl = dlopen("libhidlbase.so", RTLD_NOW);
    if (!libcxx) {
        LOG("libc++: %s", dlerror());
        return 1;
    }
    if (!hidl) {
        LOG("libhidlbase: %s", dlerror());
        return 1;
    }

    void (*init)(aosp_string *, const char *, size_t) =
        dlsym(libcxx, AOSP_STRING "6__initEPKcm");
    void (*destroy)(aosp_string *) = dlsym(libcxx, AOSP_STRING "D1Ev");
    void (*configure)(size_t, bool) = dlsym(hidl, HIDL "22configureRpcThreadpoolEmb");
    void (*join)(void) = dlsym(hidl, HIDL "17joinRpcThreadpoolEv");
    int (*publish)(const aosp_string *, const aosp_string *, const aosp_string *) =
        dlsym(hidl, HIDL "40registerPassthroughServiceImplementation"
                    "ERKNSt3__112basic_stringIcNS1_11char_traitsIcEENS1_9allocatorIcEEEES9_S9_");
    if (!init || !destroy || !configure || !join || !publish) {
        LOG("Incompatible guest HIDL or libc++");
        return 1;
    }
    configure(4, true);

    static const char instance[] = "default";
    static const char *const factories[] = {
        "android.hardware.audio@7.0::IDevicesFactory",
        "android.hardware.audio.effect@7.0::IEffectsFactory",
    };
    aosp_string name = {0};
    init(&name, instance, sizeof(instance) - 1);
    for (size_t i = 0; i < sizeof(factories) / sizeof(*factories); i++) {
        aosp_string descriptor = {0};
        init(&descriptor, factories[i], strlen(factories[i]));
        int result = publish(&descriptor, &descriptor, &name);
        destroy(&descriptor);
        if (result) {
            LOG("Registering %s failed (%d)", factories[i], result);
            destroy(&name);
            return 1;
        }
    }
    destroy(&name);
    join();
    return 1;
}
