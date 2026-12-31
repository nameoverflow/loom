// Loom Native Android Platform Helper (`android/native/loom_android_helper.c`)
//
// Thin C/JNI + POSIX + zlib + OpenSSL SHA-256 adapter implementing the exact
// `loom_*` platform C ABI shared with iOS/macOS (`ios/native/loom_ios_helper.m`)
// and Windows (`windows/native/loom_win_helper.c`). Zero business/UI/layout logic.

#include <jni.h>
#include <openssl/evp.h>
#include <zlib.h>

#include <errno.h>
#include <fcntl.h>
#include <pthread.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/stat.h>
#include <time.h>
#include <unistd.h>

#define LOOM_ANDROID_API __attribute__((visibility("default"), used))

// Thin accessors exported by `carafe/host/android/carafe_android.c`.
extern JavaVM *carafe_android_jvm(void);
extern jobject carafe_android_activity(void);
extern const char *carafe_android_files_dir(void);
extern const char *carafe_android_cache_dir(void);

// ============================================================================
// JNI Thread Attachment (Auto-Detach on Thread Exit) & Bridge Class Cache
// ============================================================================

static pthread_key_t  g_loom_jni_key;
static pthread_once_t g_loom_jni_once = PTHREAD_ONCE_INIT;
static pthread_mutex_t g_loom_init_mu = PTHREAD_MUTEX_INITIALIZER;

static jclass    g_bridge_cls = NULL;
static jmethodID g_m_prefSet = NULL;
static jmethodID g_m_prefGet = NULL;
static jmethodID g_m_systemLang = NULL;
static jmethodID g_m_tzOffsetMin = NULL;
static jmethodID g_m_openOAuthUrl = NULL;
static jmethodID g_m_secretSave = NULL;
static jmethodID g_m_secretRead = NULL;
static jmethodID g_m_secretDelete = NULL;
static jmethodID g_m_httpRequest = NULL;
static jmethodID g_m_httpAbort = NULL;
static jmethodID g_m_httpResetPool = NULL;
static jmethodID g_m_sseOpen = NULL;
static jmethodID g_m_sseRead = NULL;
static jmethodID g_m_sseClose = NULL;
static jmethodID g_m_wsOpen = NULL;
static jmethodID g_m_wsSend = NULL;
static jmethodID g_m_wsRecv = NULL;
static jmethodID g_m_wsClose = NULL;
static jmethodID g_m_netStart = NULL;
static jmethodID g_m_netRefresh = NULL;
static jmethodID g_m_netStop = NULL;
static jmethodID g_m_netSnapshot = NULL;
static jmethodID g_m_netWait = NULL;
static jmethodID g_m_downloadToFile = NULL;
static jmethodID g_m_intValue = NULL;
static jmethodID g_m_longValue = NULL;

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

static void loom_sync_dir_envs(void) {
    const char *fdir = carafe_android_files_dir();
    if (fdir && fdir[0]) {
        char sup[1100];
        snprintf(sup, sizeof(sup), "%s/loom", fdir);
        setenv("LOOM_SUPPORT_DIR", sup, 0);
    }
    const char *cdir = carafe_android_cache_dir();
    if (cdir && cdir[0]) {
        char cac[1100];
        snprintf(cac, sizeof(cac), "%s/loom", cdir);
        setenv("LOOM_CACHE_DIR", cac, 0);
    }
}

static int loom_ensure_bridge(JNIEnv *env) {
    if (!env) return 0;
    if (g_bridge_cls) return 1;
    pthread_mutex_lock(&g_loom_init_mu);
    if (!g_bridge_cls) {
        loom_sync_dir_envs();
        jclass localCls = (*env)->FindClass(env, "dev/loomd/app/LoomAndroidBridge");
        if (!localCls) {
            (*env)->ExceptionClear(env);
            jobject act = carafe_android_activity();
            if (act) {
                jclass actCls = (*env)->GetObjectClass(env, act);
                jmethodID getCL = (*env)->GetMethodID(env, actCls, "getClassLoader", "()Ljava/lang/ClassLoader;");
                jobject cl = getCL ? (*env)->CallObjectMethod(env, act, getCL) : NULL;
                if (cl) {
                    jclass clCls = (*env)->GetObjectClass(env, cl);
                    jmethodID loadCls = (*env)->GetMethodID(env, clCls, "loadClass", "(Ljava/lang/String;)Ljava/lang/Class;");
                    jstring cname = (*env)->NewStringUTF(env, "dev.loomd.app.LoomAndroidBridge");
                    localCls = loadCls ? (jclass)(*env)->CallObjectMethod(env, cl, loadCls, cname) : NULL;
                    if ((*env)->ExceptionCheck(env)) { (*env)->ExceptionClear(env); localCls = NULL; }
                    (*env)->DeleteLocalRef(env, cname);
                    (*env)->DeleteLocalRef(env, clCls);
                    (*env)->DeleteLocalRef(env, cl);
                }
                (*env)->DeleteLocalRef(env, actCls);
            }
        }
        if (localCls) {
            g_bridge_cls = (jclass)(*env)->NewGlobalRef(env, localCls);
            (*env)->DeleteLocalRef(env, localCls);

            g_m_prefSet        = (*env)->GetStaticMethodID(env, g_bridge_cls, "prefSet", "(Landroid/content/Context;Ljava/lang/String;Ljava/lang/String;)V");
            g_m_prefGet        = (*env)->GetStaticMethodID(env, g_bridge_cls, "prefGet", "(Landroid/content/Context;Ljava/lang/String;)Ljava/lang/String;");
            g_m_systemLang     = (*env)->GetStaticMethodID(env, g_bridge_cls, "systemLang", "()Ljava/lang/String;");
            g_m_tzOffsetMin    = (*env)->GetStaticMethodID(env, g_bridge_cls, "tzOffsetMin", "()I");
            g_m_openOAuthUrl   = (*env)->GetStaticMethodID(env, g_bridge_cls, "openOAuthUrl", "(Landroid/app/Activity;Ljava/lang/String;)I");
            g_m_secretSave     = (*env)->GetStaticMethodID(env, g_bridge_cls, "secretSave", "(Landroid/content/Context;Ljava/lang/String;Ljava/lang/String;Ljava/lang/String;)I");
            g_m_secretRead     = (*env)->GetStaticMethodID(env, g_bridge_cls, "secretRead", "(Landroid/content/Context;Ljava/lang/String;Ljava/lang/String;)Ljava/lang/String;");
            g_m_secretDelete   = (*env)->GetStaticMethodID(env, g_bridge_cls, "secretDelete", "(Landroid/content/Context;Ljava/lang/String;Ljava/lang/String;)I");
            g_m_httpRequest    = (*env)->GetStaticMethodID(env, g_bridge_cls, "httpRequest", "(ILjava/lang/String;Ljava/lang/String;Ljava/lang/String;[BLjava/lang/String;JII)[Ljava/lang/Object;");
            g_m_httpAbort      = (*env)->GetStaticMethodID(env, g_bridge_cls, "httpAbort", "(I)V");
            g_m_httpResetPool  = (*env)->GetStaticMethodID(env, g_bridge_cls, "httpResetPool", "(Z)V");
            g_m_sseOpen        = (*env)->GetStaticMethodID(env, g_bridge_cls, "sseOpen", "(Ljava/lang/String;Ljava/lang/String;)J");
            g_m_sseRead        = (*env)->GetStaticMethodID(env, g_bridge_cls, "sseRead", "(JI)[Ljava/lang/Object;");
            g_m_sseClose       = (*env)->GetStaticMethodID(env, g_bridge_cls, "sseClose", "(J)V");
            g_m_wsOpen         = (*env)->GetStaticMethodID(env, g_bridge_cls, "wsOpen", "(Ljava/lang/String;I)[Ljava/lang/Object;");
            g_m_wsSend         = (*env)->GetStaticMethodID(env, g_bridge_cls, "wsSend", "(JZ[B)I");
            g_m_wsRecv         = (*env)->GetStaticMethodID(env, g_bridge_cls, "wsRecv", "(JI)[Ljava/lang/Object;");
            g_m_wsClose        = (*env)->GetStaticMethodID(env, g_bridge_cls, "wsClose", "(J)V");
            g_m_netStart       = (*env)->GetStaticMethodID(env, g_bridge_cls, "netStart", "(Landroid/content/Context;)I");
            g_m_netRefresh     = (*env)->GetStaticMethodID(env, g_bridge_cls, "netRefresh", "(Landroid/content/Context;)I");
            g_m_netStop        = (*env)->GetStaticMethodID(env, g_bridge_cls, "netStop", "()V");
            g_m_netSnapshot    = (*env)->GetStaticMethodID(env, g_bridge_cls, "netSnapshot", "()Ljava/lang/String;");
            g_m_netWait        = (*env)->GetStaticMethodID(env, g_bridge_cls, "netWait", "(JI)I");
            g_m_downloadToFile = (*env)->GetStaticMethodID(env, g_bridge_cls, "downloadToFile", "(Ljava/lang/String;Ljava/lang/String;)I");

            jclass intCls = (*env)->FindClass(env, "java/lang/Integer");
            if (intCls) {
                g_m_intValue = (*env)->GetMethodID(env, intCls, "intValue", "()I");
                (*env)->DeleteLocalRef(env, intCls);
            }
            jclass longCls = (*env)->FindClass(env, "java/lang/Long");
            if (longCls) {
                g_m_longValue = (*env)->GetMethodID(env, longCls, "longValue", "()J");
                (*env)->DeleteLocalRef(env, longCls);
            }
        }
    }
    pthread_mutex_unlock(&g_loom_init_mu);
    return g_bridge_cls != NULL;
}

// ============================================================================
// Owned Buffer Helpers & NDK System Zlib Gunzip
// ============================================================================

LOOM_ANDROID_API void loom_zlib_free(void *ptr) {
    free(ptr);
}

static void and_set_out_bytes(const void *data, size_t len, uint8_t **out_buf, int32_t *out_len) {
    if (!out_buf || !out_len) return;
    if (!data || len == 0) { *out_buf = NULL; *out_len = 0; return; }
    uint8_t *p = (uint8_t *)malloc(len + 1);
    if (!p) { *out_buf = NULL; *out_len = 0; return; }
    memcpy(p, data, len);
    p[len] = 0;
    *out_buf = p;
    *out_len = (int32_t)len;
}

static void and_set_out_str(const char *s, uint8_t **out_buf, int32_t *out_len) {
    if (!s) { and_set_out_bytes(NULL, 0, out_buf, out_len); return; }
    and_set_out_bytes(s, strlen(s), out_buf, out_len);
}

static void and_copy_jstring(JNIEnv *env, jstring js, uint8_t **out_buf, int32_t *out_len) {
    if (!js) { and_set_out_bytes(NULL, 0, out_buf, out_len); return; }
    const char *u = (*env)->GetStringUTFChars(env, js, NULL);
    if (u) {
        and_set_out_str(u, out_buf, out_len);
        (*env)->ReleaseStringUTFChars(env, js, u);
    } else {
        and_set_out_bytes(NULL, 0, out_buf, out_len);
    }
}

static void and_copy_jbytes(JNIEnv *env, jbyteArray jb, uint8_t **out_buf, int32_t *out_len) {
    if (!jb) { and_set_out_bytes(NULL, 0, out_buf, out_len); return; }
    jsize n = (*env)->GetArrayLength(env, jb);
    if (n <= 0) { and_set_out_bytes(NULL, 0, out_buf, out_len); return; }
    jbyte *p = (*env)->GetByteArrayElements(env, jb, NULL);
    if (p) {
        and_set_out_bytes(p, (size_t)n, out_buf, out_len);
        (*env)->ReleaseByteArrayElements(env, jb, p, JNI_ABORT);
    } else {
        and_set_out_bytes(NULL, 0, out_buf, out_len);
    }
}

static jstring and_jstr(JNIEnv *env, const char *s) {
    return (*env)->NewStringUTF(env, s ? s : "");
}

LOOM_ANDROID_API int32_t loom_zlib_gunzip(
    const uint8_t *in_buf, int32_t in_len, int32_t max_out_len,
    uint8_t **out_buf, int32_t *out_len
) {
    if (out_buf) *out_buf = NULL;
    if (out_len) *out_len = 0;
    if (!in_buf || in_len <= 0 || max_out_len <= 0) return -1;

    z_stream zs;
    memset(&zs, 0, sizeof(zs));
    zs.next_in = (Bytef *)in_buf;
    zs.avail_in = (uInt)in_len;
    if (inflateInit2(&zs, 16 + MAX_WBITS) != Z_OK) return -2;

    size_t cap = (size_t)in_len * 4;
    if (cap < 4096) cap = 4096;
    if (cap > (size_t)max_out_len) cap = (size_t)max_out_len;
    uint8_t *out = (uint8_t *)malloc(cap + 1);
    if (!out) { inflateEnd(&zs); return -5; }

    size_t total = 0;
    int rc = Z_OK;
    while (rc != Z_STREAM_END) {
        if (total >= (size_t)max_out_len) {
            uint8_t probe[16];
            zs.next_out = probe;
            zs.avail_out = sizeof(probe);
            rc = inflate(&zs, Z_NO_FLUSH);
            if (rc == Z_STREAM_END && zs.avail_out == sizeof(probe)) break;
            free(out); inflateEnd(&zs); return -3;
        }
        if (total == cap) {
            size_t ncap = cap * 2;
            if (ncap > (size_t)max_out_len) ncap = (size_t)max_out_len;
            uint8_t *nb = (uint8_t *)realloc(out, ncap + 1);
            if (!nb) { free(out); inflateEnd(&zs); return -5; }
            out = nb;
            cap = ncap;
        }
        zs.next_out = out + total;
        zs.avail_out = (uInt)(cap - total);
        rc = inflate(&zs, Z_NO_FLUSH);
        total = cap - (size_t)zs.avail_out;
        if (rc != Z_OK && rc != Z_STREAM_END) {
            free(out); inflateEnd(&zs); return -4;
        }
    }
    inflateEnd(&zs);
    out[total] = 0;
    if (out_buf) *out_buf = out; else free(out);
    if (out_len) *out_len = (int32_t)total;
    return 0;
}

// ============================================================================
// Secure Credential Storage (AndroidKeyStore AES-256-GCM)
// ============================================================================

static int32_t and_secret_save(const char *kind, const char *key, const char *val) {
    JNIEnv *env = loom_jni_env();
    if (!loom_ensure_bridge(env) || !g_m_secretSave) return -1;
    jstring jk = and_jstr(env, kind);
    jstring jacc = and_jstr(env, key);
    jstring jv = and_jstr(env, val);
    jint rc = (*env)->CallStaticIntMethod(env, g_bridge_cls, g_m_secretSave, carafe_android_activity(), jk, jacc, jv);
    (*env)->DeleteLocalRef(env, jk);
    (*env)->DeleteLocalRef(env, jacc);
    (*env)->DeleteLocalRef(env, jv);
    return (int32_t)rc;
}

static int32_t and_secret_read(const char *kind, const char *key, uint8_t **out, int32_t *len) {
    if (out) *out = NULL;
    if (len) *len = 0;
    JNIEnv *env = loom_jni_env();
    if (!loom_ensure_bridge(env) || !g_m_secretRead) return -1;
    jstring jk = and_jstr(env, kind);
    jstring jacc = and_jstr(env, key);
    jstring res = (jstring)(*env)->CallStaticObjectMethod(env, g_bridge_cls, g_m_secretRead, carafe_android_activity(), jk, jacc);
    (*env)->DeleteLocalRef(env, jk);
    (*env)->DeleteLocalRef(env, jacc);
    if (!res) return -1;
    and_copy_jstring(env, res, out, len);
    (*env)->DeleteLocalRef(env, res);
    return 0;
}

static int32_t and_secret_delete(const char *kind, const char *key) {
    JNIEnv *env = loom_jni_env();
    if (!loom_ensure_bridge(env) || !g_m_secretDelete) return 0;
    jstring jk = and_jstr(env, kind);
    jstring jacc = and_jstr(env, key);
    jint rc = (*env)->CallStaticIntMethod(env, g_bridge_cls, g_m_secretDelete, carafe_android_activity(), jk, jacc);
    (*env)->DeleteLocalRef(env, jk);
    (*env)->DeleteLocalRef(env, jacc);
    return (int32_t)rc;
}

LOOM_ANDROID_API int32_t loom_device_save(const char *account, const char *record) {
    return and_secret_save("dev", account, record);
}
LOOM_ANDROID_API int32_t loom_device_read(const char *account, uint8_t **out, int32_t *len) {
    return and_secret_read("dev", account, out, len);
}
LOOM_ANDROID_API int32_t loom_device_delete(const char *account) {
    return and_secret_delete("dev", account);
}
LOOM_ANDROID_API int32_t loom_scan_invite(uint8_t **out, int32_t *len) {
    if (out) *out = NULL;
    if (len) *len = 0;
    return -1;
}
LOOM_ANDROID_API int32_t loom_protect_directory(const char *path) {
    if (!path || !*path) return -1;
    (void)mkdir(path, 0700);
    (void)chmod(path, 0700);
    return 0;
}

// ============================================================================
// Preferences, Locale, Timezone, Lifecycle, OAuth & Capabilities
// ============================================================================

LOOM_ANDROID_API void loom_apple_pref_set(const char *key, const char *val) {
    JNIEnv *env = loom_jni_env();
    if (!loom_ensure_bridge(env) || !g_m_prefSet) return;
    jstring jk = and_jstr(env, key);
    jstring jv = and_jstr(env, val);
    (*env)->CallStaticVoidMethod(env, g_bridge_cls, g_m_prefSet, carafe_android_activity(), jk, jv);
    (*env)->DeleteLocalRef(env, jk);
    (*env)->DeleteLocalRef(env, jv);
}

LOOM_ANDROID_API int32_t loom_apple_pref_get(const char *key, uint8_t **out, int32_t *len) {
    if (out) *out = NULL;
    if (len) *len = 0;
    JNIEnv *env = loom_jni_env();
    if (!loom_ensure_bridge(env) || !g_m_prefGet) return -1;
    jstring jk = and_jstr(env, key);
    jstring res = (jstring)(*env)->CallStaticObjectMethod(env, g_bridge_cls, g_m_prefGet, carafe_android_activity(), jk);
    (*env)->DeleteLocalRef(env, jk);
    if (!res) return -1;
    and_copy_jstring(env, res, out, len);
    (*env)->DeleteLocalRef(env, res);
    return 0;
}

LOOM_ANDROID_API int32_t loom_apple_system_lang(uint8_t **out, int32_t *len) {
    JNIEnv *env = loom_jni_env();
    if (!loom_ensure_bridge(env) || !g_m_systemLang) {
        and_set_out_str("en-US", out, len);
        return 0;
    }
    jstring res = (jstring)(*env)->CallStaticObjectMethod(env, g_bridge_cls, g_m_systemLang);
    if (res) {
        and_copy_jstring(env, res, out, len);
        (*env)->DeleteLocalRef(env, res);
    } else {
        and_set_out_str("en-US", out, len);
    }
    return 0;
}

LOOM_ANDROID_API int32_t loom_apple_tz_offset_min(void) {
    JNIEnv *env = loom_jni_env();
    if (!loom_ensure_bridge(env) || !g_m_tzOffsetMin) return 0;
    return (int32_t)(*env)->CallStaticIntMethod(env, g_bridge_cls, g_m_tzOffsetMin);
}

LOOM_ANDROID_API void loom_ios_install_lifecycle_observers(void) {
    JNIEnv *env = loom_jni_env();
    (void)loom_ensure_bridge(env);
}
LOOM_ANDROID_API void loom_ios_begin_background_flush(int32_t maxMs) { (void)maxMs; }
LOOM_ANDROID_API void loom_ios_end_background_flush(void) {}

LOOM_ANDROID_API int32_t loom_ios_oauth_start(const char *url_c, const char *scheme_c) {
    (void)scheme_c;
    JNIEnv *env = loom_jni_env();
    if (!loom_ensure_bridge(env) || !g_m_openOAuthUrl) return -1;
    jstring ju = and_jstr(env, url_c);
    jint rc = (*env)->CallStaticIntMethod(env, g_bridge_cls, g_m_openOAuthUrl, carafe_android_activity(), ju);
    (*env)->DeleteLocalRef(env, ju);
    return (int32_t)rc;
}

LOOM_ANDROID_API int32_t loom_ios_apple_signin_available(void) { return 0; }
LOOM_ANDROID_API int32_t loom_ios_apple_signin_start(void) { return -1; }
LOOM_ANDROID_API int32_t loom_apple_biometric_available(void) { return 0; }
LOOM_ANDROID_API int32_t loom_apple_biometric_auth(int32_t req_id, const char *reason_c) {
    (void)req_id; (void)reason_c; return -1;
}
LOOM_ANDROID_API void loom_desktop_activate_app(void) {}

LOOM_ANDROID_API int32_t loom_ios_touch_file(const char *path) {
    if (!path || !*path) return -1;
    return utimensat(AT_FDCWD, path, NULL, 0) == 0 ? 0 : -1;
}

LOOM_ANDROID_API int32_t loom_is_desktop(void) { return 0; }
LOOM_ANDROID_API int32_t loom_ios_supports_media_actions(void) { return 0; }
LOOM_ANDROID_API int32_t loom_ios_supports_video_player(void) { return 0; }
LOOM_ANDROID_API int32_t loom_ios_play_video(const char *path, const char *title, const char *cleanup, uint8_t **out, int32_t *len) {
    (void)path; (void)title; (void)cleanup; and_set_out_str("unavailable", out, len); return -1;
}
LOOM_ANDROID_API int32_t loom_ios_save_image_to_photos(const char *path, uint8_t **out, int32_t *len) {
    (void)path; and_set_out_str("unavailable", out, len); return -1;
}
LOOM_ANDROID_API int32_t loom_ios_share_file(const char *path, const char *title, const char *cleanup, uint8_t **out, int32_t *len) {
    (void)path; (void)title; (void)cleanup; and_set_out_str("unavailable", out, len); return -1;
}
LOOM_ANDROID_API int32_t loom_ios_copy_image_to_pasteboard(const char *path, uint8_t **out, int32_t *len) {
    (void)path; and_set_out_str("unavailable", out, len); return -1;
}
LOOM_ANDROID_API int32_t loom_ios_render_quote_card_png(
    const char *docJson, const char *brandLabel, const char *sloganLabel,
    const char *domainLabel, const char *dateLabel,
    int32_t cardWidth, int32_t padX, int32_t padTop, int32_t padBot,
    int32_t footerGap, int32_t footerH, int32_t radius,
    int32_t fontSize, int32_t lineHeight, int32_t tableFontSize, int32_t tableLineHeight, int32_t scale,
    int32_t cardBgRgba, int32_t borderRgba, int32_t selFgRgba, int32_t selBgRgba,
    int32_t mutedFgRgba, int32_t farMutedFgRgba,
    int32_t fade0, int32_t fade1, int32_t fade2, int32_t fade3, int32_t fade4,
    int32_t dividerRgba, int32_t codeBgRgba, int32_t codeFgRgba,
    int32_t mutedCodeBgRgba, int32_t mutedCodeFgRgba,
    int32_t tableHeaderBgRgba, int32_t tableBorderRgba, int32_t quoteBarRgba,
    int32_t brandBgRgba, int32_t brandInnerRgba, int32_t brandFgRgba, int32_t shuttleAccentRgba,
    int32_t metaFgRgba, int32_t dateFgRgba,
    int32_t hlPadX, int32_t hlRadius, int32_t hlInsetY, int32_t selWeight,
    const char *proseFontStack, int32_t proseScalePct,
    const char *codeFontStack, int32_t codeScalePct,
    const char *outPath, uint8_t **outErrBuf, int32_t *outErrLen
) {
    (void)docJson; (void)brandLabel; (void)sloganLabel; (void)domainLabel; (void)dateLabel;
    (void)cardWidth; (void)padX; (void)padTop; (void)padBot; (void)footerGap; (void)footerH; (void)radius;
    (void)fontSize; (void)lineHeight; (void)tableFontSize; (void)tableLineHeight; (void)scale;
    (void)cardBgRgba; (void)borderRgba; (void)selFgRgba; (void)selBgRgba;
    (void)mutedFgRgba; (void)farMutedFgRgba;
    (void)fade0; (void)fade1; (void)fade2; (void)fade3; (void)fade4;
    (void)dividerRgba; (void)codeBgRgba; (void)codeFgRgba;
    (void)mutedCodeBgRgba; (void)mutedCodeFgRgba;
    (void)tableHeaderBgRgba; (void)tableBorderRgba; (void)quoteBarRgba;
    (void)brandBgRgba; (void)brandInnerRgba; (void)brandFgRgba; (void)shuttleAccentRgba;
    (void)metaFgRgba; (void)dateFgRgba;
    (void)hlPadX; (void)hlRadius; (void)hlInsetY; (void)selWeight;
    (void)proseFontStack; (void)proseScalePct; (void)codeFontStack; (void)codeScalePct; (void)outPath;
    and_set_out_str("unavailable", outErrBuf, outErrLen);
    return -1;
}

LOOM_ANDROID_API int32_t loom_win_autostart_set(const char *name_c, const char *cmd_c) {
    (void)name_c; (void)cmd_c; return -1;
}
LOOM_ANDROID_API int32_t loom_win_spawn_detached(const char *exe_c, const char *args_c, const char *wd_c, const char *log_c) {
    (void)exe_c; (void)args_c; (void)wd_c; (void)log_c; return -1;
}

// ============================================================================
// Font Cache & OpenSSL SHA-256
// ============================================================================

LOOM_ANDROID_API int32_t loom_apple_register_bundled_fonts(void) {
    JNIEnv *env = loom_jni_env();
    (void)loom_ensure_bridge(env);
    return 0;
}

LOOM_ANDROID_API int32_t loom_apple_font_cache_dir(uint8_t **out, int32_t *len) {
    const char *fdir = carafe_android_files_dir();
    if (!fdir || !fdir[0]) { and_set_out_str("", out, len); return -1; }
    char dir[1120];
    snprintf(dir, sizeof(dir), "%s/loom", fdir);
    (void)mkdir(dir, 0700);
    snprintf(dir, sizeof(dir), "%s/loom/fonts", fdir);
    (void)mkdir(dir, 0700);
    and_set_out_str(dir, out, len);
    return 0;
}

LOOM_ANDROID_API int32_t loom_apple_register_font_file(const char *path) {
    (void)path;
    return 0;
}

LOOM_ANDROID_API int32_t loom_apple_unregister_font_file(const char *path) {
    (void)path;
    return 0;
}

LOOM_ANDROID_API int64_t loom_apple_file_size(const char *path) {
    if (!path || !*path) return -1;
    struct stat st;
    if (stat(path, &st) != 0 || !S_ISREG(st.st_mode)) return -1;
    return (int64_t)st.st_size;
}

LOOM_ANDROID_API int32_t loom_apple_remove_file(const char *path) {
    if (!path || !*path) return -1;
    return unlink(path) == 0 ? 0 : -1;
}

LOOM_ANDROID_API int32_t loom_apple_sha256_file(const char *path, uint8_t **out, int32_t *len) {
    if (out) *out = NULL;
    if (len) *len = 0;
    if (!path || !*path) return -1;
    FILE *fp = fopen(path, "rb");
    if (!fp) return -1;
    EVP_MD_CTX *ctx = EVP_MD_CTX_new();
    if (!ctx) { fclose(fp); return -1; }
    int rc = -1;
    if (EVP_DigestInit_ex(ctx, EVP_sha256(), NULL) == 1) {
        uint8_t buf[32768];
        size_t n;
        int ok = 1;
        while ((n = fread(buf, 1, sizeof(buf), fp)) > 0) {
            if (EVP_DigestUpdate(ctx, buf, n) != 1) { ok = 0; break; }
        }
        uint8_t dig[32];
        unsigned int dlen = 0;
        if (ok && EVP_DigestFinal_ex(ctx, dig, &dlen) == 1 && dlen == 32) {
            static const char hx[] = "0123456789abcdef";
            char hex[65];
            for (int i = 0; i < 32; i++) {
                hex[i * 2]     = hx[(dig[i] >> 4) & 0xF];
                hex[i * 2 + 1] = hx[dig[i] & 0xF];
            }
            hex[64] = '\0';
            and_set_out_str(hex, out, len);
            rc = 0;
        }
    }
    EVP_MD_CTX_free(ctx);
    fclose(fp);
    return rc;
}

LOOM_ANDROID_API int32_t loom_apple_download_font_file(const char *url, const char *dest, const char *sha) {
    if (!url || !dest) return -1;
    JNIEnv *env = loom_jni_env();
    if (!loom_ensure_bridge(env) || !g_m_downloadToFile) return -1;
    char tmp[1200];
    snprintf(tmp, sizeof(tmp), "%s.tmp", dest);
    jstring ju = and_jstr(env, url);
    jstring jt = and_jstr(env, tmp);
    jint dl = (*env)->CallStaticIntMethod(env, g_bridge_cls, g_m_downloadToFile, ju, jt);
    (*env)->DeleteLocalRef(env, ju);
    (*env)->DeleteLocalRef(env, jt);
    if (dl != 0) { unlink(tmp); return -1; }
    if (sha && sha[0]) {
        uint8_t *got = NULL;
        int32_t gotLen = 0;
        int ok = (loom_apple_sha256_file(tmp, &got, &gotLen) == 0 && got && strcasecmp((const char *)got, sha) == 0);
        free(got);
        if (!ok) { unlink(tmp); return -1; }
    }
    if (rename(tmp, dest) != 0) { unlink(tmp); return -1; }
    return 0;
}

// ============================================================================
// Redirect-Safe HTTP & Streaming SSE (`cf_auth.sdr`)
// ============================================================================

LOOM_ANDROID_API int32_t loom_ios_http_request(
    int32_t reqId, const char *method, const char *url, const char *headersJson,
    const uint8_t *bodyBuf, int32_t bodyLen,
    const char *filePath, int64_t fileOffset, int32_t fileLen,
    int32_t timeoutMs, uint8_t **outBuf, int32_t *outLen
) {
    if (outBuf) *outBuf = NULL;
    if (outLen) *outLen = 0;
    JNIEnv *env = loom_jni_env();
    if (!loom_ensure_bridge(env) || !g_m_httpRequest) return -1;

    jstring jm = and_jstr(env, method);
    jstring ju = and_jstr(env, url);
    jstring jh = and_jstr(env, headersJson);
    jstring jfp = and_jstr(env, filePath);
    jbyteArray jb = NULL;
    if (bodyBuf && bodyLen > 0) {
        jb = (*env)->NewByteArray(env, (jsize)bodyLen);
        if (jb) (*env)->SetByteArrayRegion(env, jb, 0, (jsize)bodyLen, (const jbyte *)bodyBuf);
    }

    jobjectArray arr = (jobjectArray)(*env)->CallStaticObjectMethod(
        env, g_bridge_cls, g_m_httpRequest,
        (jint)reqId, jm, ju, jh, jb, jfp, (jlong)fileOffset, (jint)fileLen, (jint)timeoutMs
    );
    (*env)->DeleteLocalRef(env, jm);
    (*env)->DeleteLocalRef(env, ju);
    (*env)->DeleteLocalRef(env, jh);
    (*env)->DeleteLocalRef(env, jfp);
    if (jb) (*env)->DeleteLocalRef(env, jb);

    if (!arr) return -1;
    jobject stObj = (*env)->GetObjectArrayElement(env, arr, 0);
    jbyteArray bObj = (jbyteArray)(*env)->GetObjectArrayElement(env, arr, 1);
    int32_t status = (stObj && g_m_intValue) ? (int32_t)(*env)->CallIntMethod(env, stObj, g_m_intValue) : -1;
    and_copy_jbytes(env, bObj, outBuf, outLen);
    if (stObj) (*env)->DeleteLocalRef(env, stObj);
    if (bObj) (*env)->DeleteLocalRef(env, bObj);
    (*env)->DeleteLocalRef(env, arr);
    return status;
}

LOOM_ANDROID_API void loom_ios_http_abort(int32_t reqId) {
    JNIEnv *env = loom_jni_env();
    if (!loom_ensure_bridge(env) || !g_m_httpAbort) return;
    (*env)->CallStaticVoidMethod(env, g_bridge_cls, g_m_httpAbort, (jint)reqId);
}

LOOM_ANDROID_API void loom_ios_http_reset_pool(int32_t cancelInFlight) {
    JNIEnv *env = loom_jni_env();
    if (!loom_ensure_bridge(env) || !g_m_httpResetPool) return;
    (*env)->CallStaticVoidMethod(env, g_bridge_cls, g_m_httpResetPool, (jboolean)(cancelInFlight ? JNI_TRUE : JNI_FALSE));
}

LOOM_ANDROID_API int64_t loom_ios_sse_open(const char *url, const char *headersJson) {
    JNIEnv *env = loom_jni_env();
    if (!loom_ensure_bridge(env) || !g_m_sseOpen) return 0;
    jstring ju = and_jstr(env, url);
    jstring jh = and_jstr(env, headersJson);
    jlong h = (*env)->CallStaticLongMethod(env, g_bridge_cls, g_m_sseOpen, ju, jh);
    (*env)->DeleteLocalRef(env, ju);
    (*env)->DeleteLocalRef(env, jh);
    return (int64_t)h;
}

LOOM_ANDROID_API int32_t loom_ios_sse_read(int64_t handle, int32_t timeoutMs, uint8_t **outBuf, int32_t *outLen) {
    if (outBuf) *outBuf = NULL;
    if (outLen) *outLen = 0;
    JNIEnv *env = loom_jni_env();
    if (!loom_ensure_bridge(env) || !g_m_sseRead) return -1;
    jobjectArray arr = (jobjectArray)(*env)->CallStaticObjectMethod(env, g_bridge_cls, g_m_sseRead, (jlong)handle, (jint)timeoutMs);
    if (!arr) return -1;
    jobject rcObj = (*env)->GetObjectArrayElement(env, arr, 0);
    jbyteArray bObj = (jbyteArray)(*env)->GetObjectArrayElement(env, arr, 1);
    int32_t rc = (rcObj && g_m_intValue) ? (int32_t)(*env)->CallIntMethod(env, rcObj, g_m_intValue) : -1;
    and_copy_jbytes(env, bObj, outBuf, outLen);
    if (rcObj) (*env)->DeleteLocalRef(env, rcObj);
    if (bObj) (*env)->DeleteLocalRef(env, bObj);
    (*env)->DeleteLocalRef(env, arr);
    return rc;
}

LOOM_ANDROID_API void loom_ios_sse_close(int64_t handle) {
    JNIEnv *env = loom_jni_env();
    if (!loom_ensure_bridge(env) || !g_m_sseClose) return;
    (*env)->CallStaticVoidMethod(env, g_bridge_cls, g_m_sseClose, (jlong)handle);
}

// ============================================================================
// Cloudflare Access Cookie Persistence & Navigation Helpers
// ============================================================================

LOOM_ANDROID_API int32_t loom_ios_cf_cookie_load(const char *apiBase, uint8_t **outBuf, int32_t *outLen) {
    return and_secret_read("cf", apiBase, outBuf, outLen) == 0 ? 1 : 0;
}
LOOM_ANDROID_API int32_t loom_ios_cf_cookie_save(const char *apiBase, const char *cookieValue) {
    return and_secret_save("cf", apiBase, cookieValue);
}
LOOM_ANDROID_API void loom_ios_cf_cookie_clear(const char *apiBase) {
    (void)and_secret_delete("cf", apiBase);
}
LOOM_ANDROID_API int32_t loom_ios_cf_auth_present_v2(
    const char *apiBase, const char *loginUrl, const char *safariHandoffUrl, const char *callbackScheme,
    uint8_t **outBuf, int32_t *outLen
) {
    (void)apiBase; (void)callbackScheme;
    const char *target = (safariHandoffUrl && safariHandoffUrl[0]) ? safariHandoffUrl : loginUrl;
    if (target && target[0]) (void)loom_ios_oauth_start(target, callbackScheme);
    and_set_out_str("cf_auth_browser_opened", outBuf, outLen);
    return -1;
}
LOOM_ANDROID_API int32_t loom_ios_cf_classify_nav_url(const char *url) {
    if (!url) return 0;
    if (strncmp(url, "https://", 8) == 0 || strncmp(url, "http://", 7) == 0) return 1;
    return 0;
}
LOOM_ANDROID_API int32_t loom_ios_cf_build_safari_ua_suffix(const char *sysVer, uint8_t **outBuf, int32_t *outLen) {
    (void)sysVer;
    and_set_out_str("LoomAndroid/1.0", outBuf, outLen);
    return 0;
}

// ============================================================================
// Native TLS WebSocket (Signaling Rendezvous + Encrypted Relay)
// ============================================================================

LOOM_ANDROID_API int64_t loom_relay_ws_open_ex(const char *url, int32_t timeoutMs, uint8_t **outErr, int32_t *outErrLen) {
    if (outErr) *outErr = NULL;
    if (outErrLen) *outErrLen = 0;
    JNIEnv *env = loom_jni_env();
    if (!loom_ensure_bridge(env) || !g_m_wsOpen) {
        and_set_out_str("jni unavailable", outErr, outErrLen);
        return 0;
    }
    jstring ju = and_jstr(env, url);
    jobjectArray arr = (jobjectArray)(*env)->CallStaticObjectMethod(env, g_bridge_cls, g_m_wsOpen, ju, (jint)(timeoutMs > 0 ? timeoutMs : 6000));
    (*env)->DeleteLocalRef(env, ju);
    if (!arr) return 0;
    jobject hObj = (*env)->GetObjectArrayElement(env, arr, 0);
    jbyteArray eObj = (jbyteArray)(*env)->GetObjectArrayElement(env, arr, 1);
    int64_t h = (hObj && g_m_longValue) ? (int64_t)(*env)->CallLongMethod(env, hObj, g_m_longValue) : 0;
    if (h == 0) and_copy_jbytes(env, eObj, outErr, outErrLen);
    if (hObj) (*env)->DeleteLocalRef(env, hObj);
    if (eObj) (*env)->DeleteLocalRef(env, eObj);
    (*env)->DeleteLocalRef(env, arr);
    return h;
}

LOOM_ANDROID_API int32_t loom_relay_ws_send(int64_t handle, int32_t isBinary, const uint8_t *buf, int32_t len) {
    JNIEnv *env = loom_jni_env();
    if (!loom_ensure_bridge(env) || !g_m_wsSend) return -1;
    jbyteArray jb = (*env)->NewByteArray(env, len > 0 ? (jsize)len : 0);
    if (jb && buf && len > 0) {
        (*env)->SetByteArrayRegion(env, jb, 0, (jsize)len, (const jbyte *)buf);
    }
    jint rc = (*env)->CallStaticIntMethod(env, g_bridge_cls, g_m_wsSend, (jlong)handle, (jboolean)(isBinary ? JNI_TRUE : JNI_FALSE), jb);
    if (jb) (*env)->DeleteLocalRef(env, jb);
    return (int32_t)rc;
}

LOOM_ANDROID_API int32_t loom_relay_ws_recv(int64_t handle, int32_t timeoutMs, int32_t *outKind, uint8_t **outBuf, int32_t *outLen) {
    if (outKind) *outKind = 0;
    if (outBuf) *outBuf = NULL;
    if (outLen) *outLen = 0;
    JNIEnv *env = loom_jni_env();
    if (!loom_ensure_bridge(env) || !g_m_wsRecv) return -1;
    jobjectArray arr = (jobjectArray)(*env)->CallStaticObjectMethod(env, g_bridge_cls, g_m_wsRecv, (jlong)handle, (jint)timeoutMs);
    if (!arr) return -1;
    jobject rcObj = (*env)->GetObjectArrayElement(env, arr, 0);
    jobject kObj  = (*env)->GetObjectArrayElement(env, arr, 1);
    jbyteArray bObj = (jbyteArray)(*env)->GetObjectArrayElement(env, arr, 2);
    int32_t rc = (rcObj && g_m_intValue) ? (int32_t)(*env)->CallIntMethod(env, rcObj, g_m_intValue) : -1;
    int32_t kind = (kObj && g_m_intValue) ? (int32_t)(*env)->CallIntMethod(env, kObj, g_m_intValue) : 0;
    if (outKind) *outKind = kind;
    and_copy_jbytes(env, bObj, outBuf, outLen);
    if (rcObj) (*env)->DeleteLocalRef(env, rcObj);
    if (kObj) (*env)->DeleteLocalRef(env, kObj);
    if (bObj) (*env)->DeleteLocalRef(env, bObj);
    (*env)->DeleteLocalRef(env, arr);
    return rc;
}

LOOM_ANDROID_API void loom_relay_ws_close(int64_t handle) {
    JNIEnv *env = loom_jni_env();
    if (!loom_ensure_bridge(env) || !g_m_wsClose) return;
    (*env)->CallStaticVoidMethod(env, g_bridge_cls, g_m_wsClose, (jlong)handle);
}

LOOM_ANDROID_API int64_t loom_rendezvous_open(const char *url) {
    return loom_relay_ws_open_ex(url, 8000, NULL, NULL);
}

LOOM_ANDROID_API int32_t loom_rendezvous_step(int64_t handle, const char *raw, uint8_t **outBuf, int32_t *outLen) {
    if (outBuf) *outBuf = NULL;
    if (outLen) *outLen = 0;
    if (handle <= 0) return -3;
    if (raw && raw[0]) {
        if (loom_relay_ws_send(handle, 0, (const uint8_t *)raw, (int32_t)strlen(raw)) != 0) {
            and_set_out_str("ws send failed", outBuf, outLen);
            return -4;
        }
    }
    int32_t kind = 0;
    int32_t rc = loom_relay_ws_recv(handle, 8000, &kind, outBuf, outLen);
    if (rc == 0) {
        and_set_out_str("timeout", outBuf, outLen);
        return -2;
    }
    if (rc != 1 || kind == 3) {
        if (!outBuf || !*outBuf) and_set_out_str("ws closed", outBuf, outLen);
        return -4;
    }
    return 0;
}

LOOM_ANDROID_API void loom_rendezvous_close(int64_t handle) {
    loom_relay_ws_close(handle);
}

// ============================================================================
// Network Path Monitor (`ConnectivityManager`)
// ============================================================================

LOOM_ANDROID_API int32_t loom_net_monitor_start(void) {
    JNIEnv *env = loom_jni_env();
    if (!loom_ensure_bridge(env) || !g_m_netStart) return 0;
    return (int32_t)(*env)->CallStaticIntMethod(env, g_bridge_cls, g_m_netStart, carafe_android_activity());
}

LOOM_ANDROID_API int32_t loom_net_monitor_refresh(void) {
    JNIEnv *env = loom_jni_env();
    if (!loom_ensure_bridge(env) || !g_m_netRefresh) return 0;
    return (int32_t)(*env)->CallStaticIntMethod(env, g_bridge_cls, g_m_netRefresh, carafe_android_activity());
}

LOOM_ANDROID_API void loom_net_monitor_stop(void) {
    JNIEnv *env = loom_jni_env();
    if (!loom_ensure_bridge(env) || !g_m_netStop) return;
    (*env)->CallStaticVoidMethod(env, g_bridge_cls, g_m_netStop);
}

LOOM_ANDROID_API int32_t loom_net_monitor_snapshot(uint8_t **outBuf, int32_t *outLen) {
    JNIEnv *env = loom_jni_env();
    if (!loom_ensure_bridge(env) || !g_m_netSnapshot) {
        and_set_out_str("{\"generation\":1,\"satisfied\":true,\"interfaceKind\":\"wifi\",\"interfaceSig\":\"android\",\"isExpensive\":false,\"isConstrained\":false}", outBuf, outLen);
        return 0;
    }
    jstring js = (jstring)(*env)->CallStaticObjectMethod(env, g_bridge_cls, g_m_netSnapshot);
    and_copy_jstring(env, js, outBuf, outLen);
    if (js) (*env)->DeleteLocalRef(env, js);
    return 0;
}

LOOM_ANDROID_API int32_t loom_net_monitor_wait(int64_t lastGen, int32_t timeoutMs) {
    JNIEnv *env = loom_jni_env();
    if (!loom_ensure_bridge(env) || !g_m_netWait) return 0;
    return (int32_t)(*env)->CallStaticIntMethod(env, g_bridge_cls, g_m_netWait, (jlong)lastGen, (jint)timeoutMs);
}

// ============================================================================
// LAN mDNS Browser Lifecycle (`_loom._tcp.local.`)
// ============================================================================

static pthread_mutex_t g_mdns_mu = PTHREAD_MUTEX_INITIALIZER;
static pthread_cond_t  g_mdns_cv = PTHREAD_COND_INITIALIZER;
static int64_t g_mdns_gen = 1;
static int32_t g_mdns_running = 0;

LOOM_ANDROID_API int32_t loom_mdns_browser_start(void) {
    pthread_mutex_lock(&g_mdns_mu);
    g_mdns_running = 1;
    pthread_mutex_unlock(&g_mdns_mu);
    return 0;
}

LOOM_ANDROID_API int32_t loom_mdns_browser_refresh(int32_t clearCache) {
    (void)clearCache;
    pthread_mutex_lock(&g_mdns_mu);
    g_mdns_gen++;
    pthread_cond_broadcast(&g_mdns_cv);
    pthread_mutex_unlock(&g_mdns_mu);
    return 0;
}

LOOM_ANDROID_API void loom_mdns_browser_pause(void) {
    pthread_mutex_lock(&g_mdns_mu);
    g_mdns_running = 0;
    pthread_cond_broadcast(&g_mdns_cv);
    pthread_mutex_unlock(&g_mdns_mu);
}

LOOM_ANDROID_API void loom_mdns_browser_stop(void) {
    loom_mdns_browser_pause();
}

LOOM_ANDROID_API int32_t loom_mdns_browser_snapshot(uint8_t **outBuf, int32_t *outLen) {
    char buf[128];
    pthread_mutex_lock(&g_mdns_mu);
    snprintf(buf, sizeof(buf), "{\"generation\":%lld,\"peers\":[]}", (long long)g_mdns_gen);
    pthread_mutex_unlock(&g_mdns_mu);
    and_set_out_str(buf, outBuf, outLen);
    return 0;
}

LOOM_ANDROID_API int32_t loom_mdns_browser_wait(int64_t lastGen, int32_t timeoutMs) {
    pthread_mutex_lock(&g_mdns_mu);
    if (!g_mdns_running) { pthread_mutex_unlock(&g_mdns_mu); return -1; }
    if (g_mdns_gen > lastGen) { pthread_mutex_unlock(&g_mdns_mu); return 1; }
    if (timeoutMs > 0) {
        struct timespec ts;
        clock_gettime(CLOCK_REALTIME, &ts);
        ts.tv_sec += timeoutMs / 1000;
        ts.tv_nsec += (long)(timeoutMs % 1000) * 1000000L;
        if (ts.tv_nsec >= 1000000000L) { ts.tv_sec++; ts.tv_nsec -= 1000000000L; }
        pthread_cond_timedwait(&g_mdns_cv, &g_mdns_mu, &ts);
    }
    int32_t rc = !g_mdns_running ? -1 : ((g_mdns_gen > lastGen) ? 1 : 0);
    pthread_mutex_unlock(&g_mdns_mu);
    return rc;
}
