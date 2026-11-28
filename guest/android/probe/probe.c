// SPDX-License-Identifier: GPL-2.0-or-later
// Copyright (C) 2026 unkernel contributors
#include <jni.h>

JNIEXPORT jint JNICALL Java_dev_unkernel_probe_MainActivity_nextCount(
    JNIEnv *env, jclass type, jint count)
{
    (void)env;
    (void)type;
    return count == 2147483647 ? 0 : count + 1;
}
