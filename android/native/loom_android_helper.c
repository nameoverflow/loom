// Minimal Android OS-SDK-only JNI Bridge (`android/native/loom_android_helper.c`)
//
// Implements ONLY the `loom_android_*` OS SDK surface consumed by `ios/src/host_android.sdr`:
// - SharedPreferences, Locale, TimeZone
// - AndroidKeyStore AES-256-GCM secret storage (`dev` + `cf`)
// - Custom Tabs OAuth
// - LoomVideoActivity, ShareSheet (`CarafeFileProvider`), MediaStore, Image Clipboard
// - ConnectivityManager network path monitor
//
// Zero HTTP, zero WebSocket, zero SSE, zero SHA-256, zero zlib, zero mDNS stubs,
// and zero `loom_ios_*` / `loom_apple_*` / `loom_win_*` weak-symbol shims.

#include <android/log.h>
#include <jni.h>

#include <pthread.h>
#include <stdatomic.h>
#include <stdbool.h>
#include <stdint.h>
#include <stdlib.h>
#include <string.h>

#define LOOM_ANDROID_API __attribute__((visibility("default"), used))
#define LOOM_LOG_TAG "LoomAndroid"
#define LOOM_LOGE(...) __android_log_print(ANDROID_LOG_ERROR, LOOM_LOG_TAG, __VA_ARGS__)

// Thread-safe accessors exported by `carafe/host/android/carafe_android.c`.
extern JavaVM *carafe_android_jvm(void);
extern jobject carafe_android_app_context_ref(JNIEnv *env);
extern jobject carafe_android_activity_ref(JNIEnv *env);

// ============================================================================
// JNI Thread Attachment, Exception Guard & Standard UTF-8 <-> UTF-16 Helpers
// ============================================================================

static pthread_key_t   g_loom_jni_key;
static pthread_once_t  g_loom_jni_once = PTHREAD_ONCE_INIT;
static pthread_mutex_t g_loom_init_mu  = PTHREAD_MUTEX_INITIALIZER;
static _Atomic int     g_bridge_ready  = 0;

static jclass    g_bridge_cls = NULL;
static jmethodID g_m_prefSet = NULL;
static jmethodID g_m_prefGet = NULL;
static jmethodID g_m_systemLang = NULL;
static jmethodID g_m_tzOffsetMin = NULL;
static jmethodID g_m_openOAuthUrl = NULL;
static jmethodID g_m_playVideo = NULL;
static jmethodID g_m_shareFile = NULL;
static jmethodID g_m_saveImageToPhotos = NULL;
static jmethodID g_m_copyImageToPasteboard = NULL;
static jmethodID g_m_secretSave = NULL;
static jmethodID g_m_secretRead = NULL;
static jmethodID g_m_secretDelete = NULL;
static jmethodID g_m_netStart = NULL;
static jmethodID g_m_netRefresh = NULL;
static jmethodID g_m_netStop = NULL;
static jmethodID g_m_netSnapshot = NULL;
static jmethodID g_m_netWait = NULL;

static void loom_jni_detach(void *arg) {
    (void)arg;
    JavaVM *vm = carafe_android_jvm();
    if (vm) (*vm)->DetachCurrentThread(vm);
}

static void loom_jni_key_init(void) {
    pthread_key_create(&g_loom_jni_key, loom_jni_detach);
}

static JNIEnv *loom_jni_env(void) {
    JavaVM *vm = carafe_android_jvm();
    if (!vm) return NULL;
    JNIEnv *env = NULL;
    if ((*vm)->GetEnv(vm, (void **)&env, JNI_VERSION_1_6) == JNI_OK) return env;
    if ((*vm)->AttachCurrentThread(vm, &env, NULL) == JNI_OK) {
        pthread_once(&g_loom_jni_once, loom_jni_key_init);
        pthread_setspecific(g_loom_jni_key, (void *)1);
        return env;
    }
    return NULL;
}

static bool loom_jni_clear_exc(JNIEnv *env, const char *where) {
    if (env && (*env)->ExceptionCheck(env)) {
        LOOM_LOGE("JNI exception in %s", where ? where : "unknown");
        (*env)->ExceptionDescribe(env);
        (*env)->ExceptionClear(env);
        return true;
    }
    return false;
}

// Standard RFC 3629 UTF-8 -> JNI UTF-16 (`NewString`), safe for Emoji & CJK Extension B.
static jstring and_jstr(JNIEnv *env, const char *utf8) {
    if (!env) return NULL;
    size_t len = utf8 ? strlen(utf8) : 0;
    if (len == 0) {
        jchar empty = 0;
        jstring s = (*env)->NewString(env, &empty, 0);
        loom_jni_clear_exc(env, "NewString(empty)");
        return s;
    }
    jchar stackBuf[256];
    jchar *buf = (len <= 256) ? stackBuf : (jchar *)malloc(len * sizeof(jchar));
    if (!buf) return NULL;

    size_t i = 0;
    jsize outLen = 0;
    const uint8_t *p = (const uint8_t *)utf8;
    while (i < len) {
        uint8_t c = p[i];
        if (c < 0x80) {
            buf[outLen++] = (jchar)c;
            i += 1;
        } else if ((c & 0xE0) == 0xC0 && i + 1 < len && (p[i + 1] & 0xC0) == 0x80) {
            uint32_t cp = ((uint32_t)(c & 0x1F) << 6) | (uint32_t)(p[i + 1] & 0x3F);
            buf[outLen++] = (cp >= 0x80) ? (jchar)cp : (jchar)0xFFFD;
            i += (cp >= 0x80) ? 2 : 1;
        } else if ((c & 0xF0) == 0xE0 && i + 2 < len
                   && (p[i + 1] & 0xC0) == 0x80 && (p[i + 2] & 0xC0) == 0x80) {
            uint32_t cp = ((uint32_t)(c & 0x0F) << 12)
                | ((uint32_t)(p[i + 1] & 0x3F) << 6) | (uint32_t)(p[i + 2] & 0x3F);
            if (cp >= 0x800 && !(cp >= 0xD800 && cp <= 0xDFFF)) {
                buf[outLen++] = (jchar)cp;
                i += 3;
            } else {
                buf[outLen++] = 0xFFFD;
                i += 1;
            }
        } else if ((c & 0xF8) == 0xF0 && i + 3 < len
                   && (p[i + 1] & 0xC0) == 0x80 && (p[i + 2] & 0xC0) == 0x80 && (p[i + 3] & 0xC0) == 0x80) {
            uint32_t cp = ((uint32_t)(c & 0x07) << 18) | ((uint32_t)(p[i + 1] & 0x3F) << 12)
                | ((uint32_t)(p[i + 2] & 0x3F) << 6) | (uint32_t)(p[i + 3] & 0x3F);
            if (cp >= 0x10000 && cp <= 0x10FFFF) {
                cp -= 0x10000;
                buf[outLen++] = (jchar)(0xD800u | (cp >> 10));
                buf[outLen++] = (jchar)(0xDC00u | (cp & 0x3FFu));
                i += 4;
            } else {
                buf[outLen++] = 0xFFFD;
                i += 1;
            }
        } else {
            buf[outLen++] = 0xFFFD;
            i += 1;
        }
    }

    jstring s = (*env)->NewString(env, buf, outLen);
    loom_jni_clear_exc(env, "NewString");
    if (buf != stackBuf) free(buf);
    return s;
}

static void and_set_out_str(const char *s, uint8_t **out_buf, int32_t *out_len) {
    if (!out_buf || !out_len) return;
    if (!s || !*s) { *out_buf = NULL; *out_len = 0; return; }
    size_t n = strlen(s);
    uint8_t *p = (uint8_t *)malloc(n + 1);
    if (!p) { *out_buf = NULL; *out_len = 0; return; }
    memcpy(p, s, n + 1);
    *out_buf = p;
    *out_len = (int32_t)n;
}

// JNI UTF-16 (`GetStringChars`) -> Standard RFC 3629 UTF-8 owned buffer.
static void and_copy_jstring(JNIEnv *env, jstring js, uint8_t **out_buf, int32_t *out_len) {
    if (!env || !js) { and_set_out_str(NULL, out_buf, out_len); return; }
    jsize u16Len = (*env)->GetStringLength(env, js);
    if (loom_jni_clear_exc(env, "copy_jstring.len") || u16Len <= 0) {
        and_set_out_str(NULL, out_buf, out_len);
        return;
    }
    const jchar *u16 = (*env)->GetStringChars(env, js, NULL);
    if (loom_jni_clear_exc(env, "copy_jstring.chars") || !u16) {
        and_set_out_str(NULL, out_buf, out_len);
        return;
    }
    uint8_t *out = (uint8_t *)malloc((size_t)u16Len * 3 + 1);
    if (!out) {
        (*env)->ReleaseStringChars(env, js, u16);
        and_set_out_str(NULL, out_buf, out_len);
        return;
    }
    size_t pos = 0;
    for (jsize i = 0; i < u16Len; ) {
        uint32_t c = u16[i], cp;
        if (c >= 0xD800u && c <= 0xDBFFu && i + 1 < u16Len
            && u16[i + 1] >= 0xDC00u && u16[i + 1] <= 0xDFFFu) {
            cp = 0x10000u + (((c - 0xD800u) << 10) | (u16[i + 1] - 0xDC00u));
            i += 2;
        } else if (c >= 0xD800u && c <= 0xDFFFu) {
            cp = 0xFFFDu;
            i += 1;
        } else {
            cp = c;
            i += 1;
        }
        if (cp < 0x80u) {
            out[pos++] = (uint8_t)cp;
        } else if (cp < 0x800u) {
            out[pos++] = (uint8_t)(0xC0u | (cp >> 6));
            out[pos++] = (uint8_t)(0x80u | (cp & 0x3Fu));
        } else if (cp < 0x10000u) {
            out[pos++] = (uint8_t)(0xE0u | (cp >> 12));
            out[pos++] = (uint8_t)(0x80u | ((cp >> 6) & 0x3Fu));
            out[pos++] = (uint8_t)(0x80u | (cp & 0x3Fu));
        } else {
            out[pos++] = (uint8_t)(0xF0u | (cp >> 18));
            out[pos++] = (uint8_t)(0x80u | ((cp >> 12) & 0x3Fu));
            out[pos++] = (uint8_t)(0x80u | ((cp >> 6) & 0x3Fu));
            out[pos++] = (uint8_t)(0x80u | (cp & 0x3Fu));
        }
    }
    out[pos] = 0;
    (*env)->ReleaseStringChars(env, js, u16);
    if (out_buf && out_len) { *out_buf = out; *out_len = (int32_t)pos; } else free(out);
}

static int loom_ensure_bridge(JNIEnv *env) {
    if (!env) return 0;
    if (atomic_load_explicit(&g_bridge_ready, memory_order_acquire) != 0) return 1;

    pthread_mutex_lock(&g_loom_init_mu);
    if (atomic_load_explicit(&g_bridge_ready, memory_order_relaxed) != 0) {
        pthread_mutex_unlock(&g_loom_init_mu);
        return 1;
    }

    jclass localCls = (*env)->FindClass(env, "dev/loomd/app/LoomAndroidBridge");
    if (!localCls) {
        (*env)->ExceptionClear(env);
        jobject ctx = carafe_android_app_context_ref(env);
        if (ctx) {
            jclass ctxCls = (*env)->GetObjectClass(env, ctx);
            if (!loom_jni_clear_exc(env, "bridge.ctxCls") && ctxCls) {
                jmethodID getCL = (*env)->GetMethodID(env, ctxCls, "getClassLoader", "()Ljava/lang/ClassLoader;");
                if (!loom_jni_clear_exc(env, "bridge.getCL") && getCL) {
                    jobject cl = (*env)->CallObjectMethod(env, ctx, getCL);
                    if (!loom_jni_clear_exc(env, "bridge.cl") && cl) {
                        jclass clCls = (*env)->GetObjectClass(env, cl);
                        if (!loom_jni_clear_exc(env, "bridge.clCls") && clCls) {
                            jmethodID loadCls = (*env)->GetMethodID(env, clCls, "loadClass", "(Ljava/lang/String;)Ljava/lang/Class;");
                            jstring cname = and_jstr(env, "dev.loomd.app.LoomAndroidBridge");
                            if (!loom_jni_clear_exc(env, "bridge.loadCls") && loadCls && cname) {
                                localCls = (jclass)(*env)->CallObjectMethod(env, cl, loadCls, cname);
                                if (loom_jni_clear_exc(env, "bridge.callLoadClass")) {
                                    if (localCls) (*env)->DeleteLocalRef(env, localCls);
                                    localCls = NULL;
                                }
                            }
                            if (cname) (*env)->DeleteLocalRef(env, cname);
                            (*env)->DeleteLocalRef(env, clCls);
                        }
                        (*env)->DeleteLocalRef(env, cl);
                    }
                }
                (*env)->DeleteLocalRef(env, ctxCls);
            }
            (*env)->DeleteLocalRef(env, ctx);
        }
    }

    if (localCls) {
        jclass globalCls = (jclass)(*env)->NewGlobalRef(env, localCls);
        (*env)->DeleteLocalRef(env, localCls);
        if (!loom_jni_clear_exc(env, "bridge.NewGlobalRef") && globalCls) {
            g_bridge_cls              = globalCls;
            g_m_prefSet               = (*env)->GetStaticMethodID(env, g_bridge_cls, "prefSet", "(Landroid/content/Context;Ljava/lang/String;Ljava/lang/String;)V");
            g_m_prefGet               = (*env)->GetStaticMethodID(env, g_bridge_cls, "prefGet", "(Landroid/content/Context;Ljava/lang/String;)Ljava/lang/String;");
            g_m_systemLang            = (*env)->GetStaticMethodID(env, g_bridge_cls, "systemLang", "()Ljava/lang/String;");
            g_m_tzOffsetMin           = (*env)->GetStaticMethodID(env, g_bridge_cls, "tzOffsetMin", "()I");
            g_m_openOAuthUrl          = (*env)->GetStaticMethodID(env, g_bridge_cls, "openOAuthUrl", "(Landroid/app/Activity;Ljava/lang/String;)I");
            g_m_playVideo             = (*env)->GetStaticMethodID(env, g_bridge_cls, "playVideo", "(Landroid/app/Activity;Landroid/content/Context;Ljava/lang/String;Ljava/lang/String;Ljava/lang/String;)Ljava/lang/String;");
            g_m_shareFile             = (*env)->GetStaticMethodID(env, g_bridge_cls, "shareFile", "(Landroid/app/Activity;Landroid/content/Context;Ljava/lang/String;Ljava/lang/String;Ljava/lang/String;)Ljava/lang/String;");
            g_m_saveImageToPhotos     = (*env)->GetStaticMethodID(env, g_bridge_cls, "saveImageToPhotos", "(Landroid/content/Context;Ljava/lang/String;)Ljava/lang/String;");
            g_m_copyImageToPasteboard = (*env)->GetStaticMethodID(env, g_bridge_cls, "copyImageToPasteboard", "(Landroid/content/Context;Ljava/lang/String;)Ljava/lang/String;");
            g_m_secretSave            = (*env)->GetStaticMethodID(env, g_bridge_cls, "secretSave", "(Landroid/content/Context;Ljava/lang/String;Ljava/lang/String;Ljava/lang/String;)I");
            g_m_secretRead            = (*env)->GetStaticMethodID(env, g_bridge_cls, "secretRead", "(Landroid/content/Context;Ljava/lang/String;Ljava/lang/String;)Ljava/lang/String;");
            g_m_secretDelete          = (*env)->GetStaticMethodID(env, g_bridge_cls, "secretDelete", "(Landroid/content/Context;Ljava/lang/String;Ljava/lang/String;)I");
            g_m_netStart              = (*env)->GetStaticMethodID(env, g_bridge_cls, "netStart", "(Landroid/content/Context;)I");
            g_m_netRefresh            = (*env)->GetStaticMethodID(env, g_bridge_cls, "netRefresh", "(Landroid/content/Context;)I");
            g_m_netStop               = (*env)->GetStaticMethodID(env, g_bridge_cls, "netStop", "()V");
            g_m_netSnapshot           = (*env)->GetStaticMethodID(env, g_bridge_cls, "netSnapshot", "()Ljava/lang/String;");
            g_m_netWait               = (*env)->GetStaticMethodID(env, g_bridge_cls, "netWait", "(JI)I");
            loom_jni_clear_exc(env, "bridge.methods");
            atomic_store_explicit(&g_bridge_ready, 1, memory_order_release);
        }
    }

    int ready = atomic_load_explicit(&g_bridge_ready, memory_order_relaxed);
    pthread_mutex_unlock(&g_loom_init_mu);
    return ready != 0;
}

// ============================================================================
// Owned Buffer Free
// ============================================================================

LOOM_ANDROID_API void loom_android_free(void *ptr) {
    free(ptr);
}

// ============================================================================
// SharedPreferences, Locale & Timezone
// ============================================================================

LOOM_ANDROID_API void loom_android_pref_set(const char *key, const char *val) {
    JNIEnv *env = loom_jni_env();
    if (!loom_ensure_bridge(env) || !g_m_prefSet) return;
    jobject ctx = carafe_android_app_context_ref(env);
    jstring jk = and_jstr(env, key);
    jstring jv = and_jstr(env, val);
    if (ctx && jk && jv) {
        (*env)->CallStaticVoidMethod(env, g_bridge_cls, g_m_prefSet, ctx, jk, jv);
        loom_jni_clear_exc(env, "prefSet");
    }
    if (ctx) (*env)->DeleteLocalRef(env, ctx);
    if (jk) (*env)->DeleteLocalRef(env, jk);
    if (jv) (*env)->DeleteLocalRef(env, jv);
}

LOOM_ANDROID_API int32_t loom_android_pref_get(const char *key, uint8_t **out, int32_t *len) {
    if (out) *out = NULL;
    if (len) *len = 0;
    JNIEnv *env = loom_jni_env();
    if (!loom_ensure_bridge(env) || !g_m_prefGet) return -1;
    jobject ctx = carafe_android_app_context_ref(env);
    jstring jk = and_jstr(env, key);
    jstring res = NULL;
    if (ctx && jk) {
        res = (jstring)(*env)->CallStaticObjectMethod(env, g_bridge_cls, g_m_prefGet, ctx, jk);
        if (loom_jni_clear_exc(env, "prefGet")) {
            if (res) (*env)->DeleteLocalRef(env, res);
            res = NULL;
        }
    }
    if (ctx) (*env)->DeleteLocalRef(env, ctx);
    if (jk) (*env)->DeleteLocalRef(env, jk);
    if (!res) return -1;
    and_copy_jstring(env, res, out, len);
    (*env)->DeleteLocalRef(env, res);
    return 0;
}

LOOM_ANDROID_API int32_t loom_android_system_lang(uint8_t **out, int32_t *len) {
    JNIEnv *env = loom_jni_env();
    if (!loom_ensure_bridge(env) || !g_m_systemLang) {
        and_set_out_str("en-US", out, len);
        return 0;
    }
    jstring res = (jstring)(*env)->CallStaticObjectMethod(env, g_bridge_cls, g_m_systemLang);
    if (loom_jni_clear_exc(env, "systemLang")) {
        if (res) (*env)->DeleteLocalRef(env, res);
        res = NULL;
    }
    if (res) {
        and_copy_jstring(env, res, out, len);
        (*env)->DeleteLocalRef(env, res);
    } else {
        and_set_out_str("en-US", out, len);
    }
    return 0;
}

LOOM_ANDROID_API int32_t loom_android_tz_offset_min(void) {
    JNIEnv *env = loom_jni_env();
    if (!loom_ensure_bridge(env) || !g_m_tzOffsetMin) return 0;
    jint v = (*env)->CallStaticIntMethod(env, g_bridge_cls, g_m_tzOffsetMin);
    if (loom_jni_clear_exc(env, "tzOffsetMin")) return 0;
    return (int32_t)v;
}

// ============================================================================
// AndroidKeyStore AES-256-GCM Secret Storage (`kind` = "dev" | "cf")
// ============================================================================

LOOM_ANDROID_API int32_t loom_android_secret_save(const char *kind, const char *key, const char *val) {
    JNIEnv *env = loom_jni_env();
    if (!loom_ensure_bridge(env) || !g_m_secretSave) return -1;
    jobject ctx = carafe_android_app_context_ref(env);
    jstring jk = and_jstr(env, kind);
    jstring jacc = and_jstr(env, key);
    jstring jv = and_jstr(env, val);
    jint rc = -1;
    if (ctx && jk && jacc && jv) {
        rc = (*env)->CallStaticIntMethod(env, g_bridge_cls, g_m_secretSave, ctx, jk, jacc, jv);
        if (loom_jni_clear_exc(env, "secretSave")) rc = -1;
    }
    if (ctx) (*env)->DeleteLocalRef(env, ctx);
    if (jk) (*env)->DeleteLocalRef(env, jk);
    if (jacc) (*env)->DeleteLocalRef(env, jacc);
    if (jv) (*env)->DeleteLocalRef(env, jv);
    return (int32_t)rc;
}

LOOM_ANDROID_API int32_t loom_android_secret_read(const char *kind, const char *key, uint8_t **out, int32_t *len) {
    if (out) *out = NULL;
    if (len) *len = 0;
    JNIEnv *env = loom_jni_env();
    if (!loom_ensure_bridge(env) || !g_m_secretRead) return -1;
    jobject ctx = carafe_android_app_context_ref(env);
    jstring jk = and_jstr(env, kind);
    jstring jacc = and_jstr(env, key);
    jstring res = NULL;
    if (ctx && jk && jacc) {
        res = (jstring)(*env)->CallStaticObjectMethod(env, g_bridge_cls, g_m_secretRead, ctx, jk, jacc);
        if (loom_jni_clear_exc(env, "secretRead")) {
            if (res) (*env)->DeleteLocalRef(env, res);
            res = NULL;
        }
    }
    if (ctx) (*env)->DeleteLocalRef(env, ctx);
    if (jk) (*env)->DeleteLocalRef(env, jk);
    if (jacc) (*env)->DeleteLocalRef(env, jacc);
    if (!res) return -1;
    and_copy_jstring(env, res, out, len);
    (*env)->DeleteLocalRef(env, res);
    return 0;
}

LOOM_ANDROID_API int32_t loom_android_secret_delete(const char *kind, const char *key) {
    JNIEnv *env = loom_jni_env();
    if (!loom_ensure_bridge(env) || !g_m_secretDelete) return 0;
    jobject ctx = carafe_android_app_context_ref(env);
    jstring jk = and_jstr(env, kind);
    jstring jacc = and_jstr(env, key);
    jint rc = 0;
    if (ctx && jk && jacc) {
        rc = (*env)->CallStaticIntMethod(env, g_bridge_cls, g_m_secretDelete, ctx, jk, jacc);
        if (loom_jni_clear_exc(env, "secretDelete")) rc = 0;
    }
    if (ctx) (*env)->DeleteLocalRef(env, ctx);
    if (jk) (*env)->DeleteLocalRef(env, jk);
    if (jacc) (*env)->DeleteLocalRef(env, jacc);
    return (int32_t)rc;
}

// ============================================================================
// Custom Tabs OAuth & Native Media Actions
// ============================================================================

LOOM_ANDROID_API int32_t loom_android_open_oauth_url(const char *url_c) {
    JNIEnv *env = loom_jni_env();
    if (!loom_ensure_bridge(env) || !g_m_openOAuthUrl) return -1;
    jobject act = carafe_android_activity_ref(env);
    jstring ju = and_jstr(env, url_c);
    jint rc = -1;
    if (act && ju) {
        rc = (*env)->CallStaticIntMethod(env, g_bridge_cls, g_m_openOAuthUrl, act, ju);
        if (loom_jni_clear_exc(env, "openOAuthUrl")) rc = -1;
    }
    if (act) (*env)->DeleteLocalRef(env, act);
    if (ju) (*env)->DeleteLocalRef(env, ju);
    return (int32_t)rc;
}

static int32_t and_media_call3(
    jmethodID mid, const char *where,
    const char *a0, const char *a1, const char *a2,
    uint8_t **out, int32_t *len
) {
    if (out) *out = NULL;
    if (len) *len = 0;
    JNIEnv *env = loom_jni_env();
    if (!loom_ensure_bridge(env) || !mid) {
        and_set_out_str("android media bridge unavailable", out, len);
        return -1;
    }
    jobject act = carafe_android_activity_ref(env);
    jobject ctx = carafe_android_app_context_ref(env);
    jstring j0 = and_jstr(env, a0);
    jstring j1 = and_jstr(env, a1);
    jstring j2 = and_jstr(env, a2);
    jstring err = NULL;
    int32_t rc = -1;
    if (ctx && j0 && j1 && j2) {
        err = (jstring)(*env)->CallStaticObjectMethod(env, g_bridge_cls, mid, act, ctx, j0, j1, j2);
        if (loom_jni_clear_exc(env, where)) {
            if (err) (*env)->DeleteLocalRef(env, err);
            err = NULL;
            and_set_out_str("jni_exception", out, len);
        } else if (!err) {
            rc = 0;
        } else {
            and_copy_jstring(env, err, out, len);
            (*env)->DeleteLocalRef(env, err);
        }
    } else {
        and_set_out_str("android_context_unavailable", out, len);
    }
    if (act) (*env)->DeleteLocalRef(env, act);
    if (ctx) (*env)->DeleteLocalRef(env, ctx);
    if (j0) (*env)->DeleteLocalRef(env, j0);
    if (j1) (*env)->DeleteLocalRef(env, j1);
    if (j2) (*env)->DeleteLocalRef(env, j2);
    return rc;
}

static int32_t and_media_call1(
    jmethodID mid, const char *where, const char *a0, uint8_t **out, int32_t *len
) {
    if (out) *out = NULL;
    if (len) *len = 0;
    JNIEnv *env = loom_jni_env();
    if (!loom_ensure_bridge(env) || !mid) {
        and_set_out_str("android media bridge unavailable", out, len);
        return -1;
    }
    jobject ctx = carafe_android_app_context_ref(env);
    jstring j0 = and_jstr(env, a0);
    jstring err = NULL;
    int32_t rc = -1;
    if (ctx && j0) {
        err = (jstring)(*env)->CallStaticObjectMethod(env, g_bridge_cls, mid, ctx, j0);
        if (loom_jni_clear_exc(env, where)) {
            if (err) (*env)->DeleteLocalRef(env, err);
            err = NULL;
            and_set_out_str("jni_exception", out, len);
        } else if (!err) {
            rc = 0;
        } else {
            and_copy_jstring(env, err, out, len);
            (*env)->DeleteLocalRef(env, err);
        }
    } else {
        and_set_out_str("android_context_unavailable", out, len);
    }
    if (ctx) (*env)->DeleteLocalRef(env, ctx);
    if (j0) (*env)->DeleteLocalRef(env, j0);
    return rc;
}

LOOM_ANDROID_API int32_t loom_android_play_video(const char *path, const char *title, const char *cleanup, uint8_t **out, int32_t *len) {
    return and_media_call3(g_m_playVideo, "playVideo", path, title, cleanup, out, len);
}
LOOM_ANDROID_API int32_t loom_android_share_file(const char *path, const char *title, const char *cleanup, uint8_t **out, int32_t *len) {
    return and_media_call3(g_m_shareFile, "shareFile", path, title, cleanup, out, len);
}
LOOM_ANDROID_API int32_t loom_android_save_image_to_photos(const char *path, uint8_t **out, int32_t *len) {
    return and_media_call1(g_m_saveImageToPhotos, "saveImageToPhotos", path, out, len);
}
LOOM_ANDROID_API int32_t loom_android_copy_image_to_pasteboard(const char *path, uint8_t **out, int32_t *len) {
    return and_media_call1(g_m_copyImageToPasteboard, "copyImageToPasteboard", path, out, len);
}

// ============================================================================
// Network Path Monitor (`ConnectivityManager`)
// ============================================================================

LOOM_ANDROID_API int32_t loom_android_net_start(void) {
    JNIEnv *env = loom_jni_env();
    if (!loom_ensure_bridge(env) || !g_m_netStart) return 0;
    jobject ctx = carafe_android_app_context_ref(env);
    jint rc = 0;
    if (ctx) {
        rc = (*env)->CallStaticIntMethod(env, g_bridge_cls, g_m_netStart, ctx);
        if (loom_jni_clear_exc(env, "netStart")) rc = 0;
        (*env)->DeleteLocalRef(env, ctx);
    }
    return (int32_t)rc;
}

LOOM_ANDROID_API int32_t loom_android_net_refresh(void) {
    JNIEnv *env = loom_jni_env();
    if (!loom_ensure_bridge(env) || !g_m_netRefresh) return 0;
    jobject ctx = carafe_android_app_context_ref(env);
    jint rc = 0;
    if (ctx) {
        rc = (*env)->CallStaticIntMethod(env, g_bridge_cls, g_m_netRefresh, ctx);
        if (loom_jni_clear_exc(env, "netRefresh")) rc = 0;
        (*env)->DeleteLocalRef(env, ctx);
    }
    return (int32_t)rc;
}

LOOM_ANDROID_API void loom_android_net_stop(void) {
    JNIEnv *env = loom_jni_env();
    if (!loom_ensure_bridge(env) || !g_m_netStop) return;
    (*env)->CallStaticVoidMethod(env, g_bridge_cls, g_m_netStop);
    loom_jni_clear_exc(env, "netStop");
}

LOOM_ANDROID_API int32_t loom_android_net_snapshot(uint8_t **outBuf, int32_t *outLen) {
    JNIEnv *env = loom_jni_env();
    if (!loom_ensure_bridge(env) || !g_m_netSnapshot) {
        and_set_out_str("{\"generation\":1,\"satisfied\":true,\"interfaceKind\":\"wifi\",\"interfaceSig\":\"android\",\"isExpensive\":false,\"isConstrained\":false}", outBuf, outLen);
        return 0;
    }
    jstring js = (jstring)(*env)->CallStaticObjectMethod(env, g_bridge_cls, g_m_netSnapshot);
    if (loom_jni_clear_exc(env, "netSnapshot")) {
        if (js) (*env)->DeleteLocalRef(env, js);
        js = NULL;
    }
    if (js) {
        and_copy_jstring(env, js, outBuf, outLen);
        (*env)->DeleteLocalRef(env, js);
    } else {
        and_set_out_str("{\"generation\":1,\"satisfied\":true,\"interfaceKind\":\"wifi\",\"interfaceSig\":\"android\",\"isExpensive\":false,\"isConstrained\":false}", outBuf, outLen);
    }
    return 0;
}

LOOM_ANDROID_API int32_t loom_android_net_wait(int64_t lastGen, int32_t timeoutMs) {
    JNIEnv *env = loom_jni_env();
    if (!loom_ensure_bridge(env) || !g_m_netWait) return 0;
    jint rc = (*env)->CallStaticIntMethod(env, g_bridge_cls, g_m_netWait, (jlong)lastGen, (jint)timeoutMs);
    if (loom_jni_clear_exc(env, "netWait")) return 0;
    return (int32_t)rc;
}
