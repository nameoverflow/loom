// Loom Native Android Platform Helper (`android/native/loom_android_helper.c`)
//
// Thin C/JNI + POSIX + zlib + OpenSSL SHA-256 adapter implementing the exact
// `loom_*` platform C ABI shared with iOS/macOS (`ios/src/native_apple/`)
// and Windows (`windows/native/loom_win_helper.c`). Zero business/UI/layout logic.

#include <android/log.h>
#include <jni.h>
#include <openssl/evp.h>
#include <zlib.h>

#include <errno.h>
#include <fcntl.h>
#include <pthread.h>
#include <stdatomic.h>
#include <stdbool.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/stat.h>
#include <time.h>
#include <unistd.h>

#define LOOM_ANDROID_API __attribute__((visibility("default"), used))
#define LOOM_LOG_TAG "LoomAndroid"
#define LOOM_LOGE(...) __android_log_print(ANDROID_LOG_ERROR, LOOM_LOG_TAG, __VA_ARGS__)

// Thin thread-safe accessors exported by `carafe/host/android/carafe_android.c`.
extern JavaVM *carafe_android_jvm(void);
extern jobject carafe_android_app_context_ref(JNIEnv *env);
extern jobject carafe_android_activity_ref(JNIEnv *env);
extern const char *carafe_android_files_dir(void);
extern const char *carafe_android_cache_dir(void);
extern int32_t carafe_android_register_font_file(const char *path);
extern int32_t carafe_android_unregister_font_file(const char *path);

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
static jmethodID g_m_httpRequest = NULL;
static jmethodID g_m_httpAbort = NULL;
static jmethodID g_m_httpResetPool = NULL;
static jmethodID g_m_sseOpen = NULL;
static jmethodID g_m_streamOpen = NULL;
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
static jstring and_utf8_to_jstring_n(JNIEnv *env, const char *utf8, size_t len) {
    if (!env) return NULL;
    if (!utf8 || len == 0) {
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
        } else if ((c & 0xE0) == 0xC0 && i + 1 < len) {
            uint8_t c1 = p[i + 1];
            if ((c1 & 0xC0) == 0x80) {
                uint32_t cp = ((uint32_t)(c & 0x1F) << 6) | (uint32_t)(c1 & 0x3F);
                if (cp >= 0x80) {
                    buf[outLen++] = (jchar)cp;
                    i += 2;
                    continue;
                }
            }
            buf[outLen++] = 0xFFFD;
            i += 1;
        } else if ((c & 0xF0) == 0xE0 && i + 2 < len) {
            uint8_t c1 = p[i + 1], c2 = p[i + 2];
            if ((c1 & 0xC0) == 0x80 && (c2 & 0xC0) == 0x80) {
                uint32_t cp = ((uint32_t)(c & 0x0F) << 12)
                    | ((uint32_t)(c1 & 0x3F) << 6)
                    | (uint32_t)(c2 & 0x3F);
                if (cp >= 0x800 && !(cp >= 0xD800 && cp <= 0xDFFF)) {
                    buf[outLen++] = (jchar)cp;
                    i += 3;
                    continue;
                }
            }
            buf[outLen++] = 0xFFFD;
            i += 1;
        } else if ((c & 0xF8) == 0xF0 && i + 3 < len) {
            uint8_t c1 = p[i + 1], c2 = p[i + 2], c3 = p[i + 3];
            if ((c1 & 0xC0) == 0x80 && (c2 & 0xC0) == 0x80 && (c3 & 0xC0) == 0x80) {
                uint32_t cp = ((uint32_t)(c & 0x07) << 18)
                    | ((uint32_t)(c1 & 0x3F) << 12)
                    | ((uint32_t)(c2 & 0x3F) << 6)
                    | (uint32_t)(c3 & 0x3F);
                if (cp >= 0x10000 && cp <= 0x10FFFF) {
                    cp -= 0x10000;
                    buf[outLen++] = (jchar)(0xD800u | (cp >> 10));
                    buf[outLen++] = (jchar)(0xDC00u | (cp & 0x3FFu));
                    i += 4;
                    continue;
                }
            }
            buf[outLen++] = 0xFFFD;
            i += 1;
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

static jstring and_jstr(JNIEnv *env, const char *s) {
    return and_utf8_to_jstring_n(env, s, s ? strlen(s) : 0);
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
    if (atomic_load_explicit(&g_bridge_ready, memory_order_acquire) != 0) return 1;

    pthread_mutex_lock(&g_loom_init_mu);
    if (atomic_load_explicit(&g_bridge_ready, memory_order_relaxed) != 0) {
        pthread_mutex_unlock(&g_loom_init_mu);
        return 1;
    }

    loom_sync_dir_envs();
    jclass localCls = (*env)->FindClass(env, "dev/loomd/app/LoomAndroidBridge");
    if (!localCls) {
        (*env)->ExceptionClear(env);
        jobject ctx = carafe_android_app_context_ref(env);
        if (ctx) {
            jclass ctxCls = (*env)->GetObjectClass(env, ctx);
            if (!loom_jni_clear_exc(env, "ensure_bridge.GetObjectClass") && ctxCls) {
                jmethodID getCL = (*env)->GetMethodID(env, ctxCls, "getClassLoader", "()Ljava/lang/ClassLoader;");
                if (!loom_jni_clear_exc(env, "ensure_bridge.getCL") && getCL) {
                    jobject cl = (*env)->CallObjectMethod(env, ctx, getCL);
                    if (!loom_jni_clear_exc(env, "ensure_bridge.CallGetCL") && cl) {
                        jclass clCls = (*env)->GetObjectClass(env, cl);
                        if (!loom_jni_clear_exc(env, "ensure_bridge.clCls") && clCls) {
                            jmethodID loadCls = (*env)->GetMethodID(env, clCls, "loadClass", "(Ljava/lang/String;)Ljava/lang/Class;");
                            jstring cname = and_jstr(env, "dev.loomd.app.LoomAndroidBridge");
                            if (!loom_jni_clear_exc(env, "ensure_bridge.loadCls") && loadCls && cname) {
                                localCls = (jclass)(*env)->CallObjectMethod(env, cl, loadCls, cname);
                                if (loom_jni_clear_exc(env, "ensure_bridge.CallLoadClass")) {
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
        if (!loom_jni_clear_exc(env, "ensure_bridge.NewGlobalRef") && globalCls) {
            g_bridge_cls       = globalCls;
            g_m_prefSet        = (*env)->GetStaticMethodID(env, g_bridge_cls, "prefSet", "(Landroid/content/Context;Ljava/lang/String;Ljava/lang/String;)V");
            g_m_prefGet        = (*env)->GetStaticMethodID(env, g_bridge_cls, "prefGet", "(Landroid/content/Context;Ljava/lang/String;)Ljava/lang/String;");
            g_m_systemLang     = (*env)->GetStaticMethodID(env, g_bridge_cls, "systemLang", "()Ljava/lang/String;");
            g_m_tzOffsetMin    = (*env)->GetStaticMethodID(env, g_bridge_cls, "tzOffsetMin", "()I");
            g_m_openOAuthUrl          = (*env)->GetStaticMethodID(env, g_bridge_cls, "openOAuthUrl", "(Landroid/app/Activity;Ljava/lang/String;)I");
            g_m_playVideo             = (*env)->GetStaticMethodID(env, g_bridge_cls, "playVideo", "(Landroid/app/Activity;Landroid/content/Context;Ljava/lang/String;Ljava/lang/String;Ljava/lang/String;)Ljava/lang/String;");
            g_m_shareFile             = (*env)->GetStaticMethodID(env, g_bridge_cls, "shareFile", "(Landroid/app/Activity;Landroid/content/Context;Ljava/lang/String;Ljava/lang/String;Ljava/lang/String;)Ljava/lang/String;");
            g_m_saveImageToPhotos     = (*env)->GetStaticMethodID(env, g_bridge_cls, "saveImageToPhotos", "(Landroid/content/Context;Ljava/lang/String;)Ljava/lang/String;");
            g_m_copyImageToPasteboard = (*env)->GetStaticMethodID(env, g_bridge_cls, "copyImageToPasteboard", "(Landroid/content/Context;Ljava/lang/String;)Ljava/lang/String;");
            g_m_secretSave            = (*env)->GetStaticMethodID(env, g_bridge_cls, "secretSave", "(Landroid/content/Context;Ljava/lang/String;Ljava/lang/String;Ljava/lang/String;)I");
            g_m_secretRead     = (*env)->GetStaticMethodID(env, g_bridge_cls, "secretRead", "(Landroid/content/Context;Ljava/lang/String;Ljava/lang/String;)Ljava/lang/String;");
            g_m_secretDelete   = (*env)->GetStaticMethodID(env, g_bridge_cls, "secretDelete", "(Landroid/content/Context;Ljava/lang/String;Ljava/lang/String;)I");
            g_m_httpRequest    = (*env)->GetStaticMethodID(env, g_bridge_cls, "httpRequest", "(ILjava/lang/String;Ljava/lang/String;Ljava/lang/String;[BLjava/lang/String;JII)[Ljava/lang/Object;");
            g_m_httpAbort      = (*env)->GetStaticMethodID(env, g_bridge_cls, "httpAbort", "(I)V");
            g_m_httpResetPool  = (*env)->GetStaticMethodID(env, g_bridge_cls, "httpResetPool", "(Z)V");
            g_m_sseOpen        = (*env)->GetStaticMethodID(env, g_bridge_cls, "sseOpen", "(Ljava/lang/String;Ljava/lang/String;)J");
            g_m_streamOpen     = (*env)->GetStaticMethodID(env, g_bridge_cls, "streamOpen", "(Ljava/lang/String;Ljava/lang/String;Ljava/lang/String;[B)J");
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
            loom_jni_clear_exc(env, "ensure_bridge.methods");

            jclass intCls = (*env)->FindClass(env, "java/lang/Integer");
            if (!loom_jni_clear_exc(env, "ensure_bridge.Integer") && intCls) {
                g_m_intValue = (*env)->GetMethodID(env, intCls, "intValue", "()I");
                loom_jni_clear_exc(env, "ensure_bridge.intValue");
                (*env)->DeleteLocalRef(env, intCls);
            }
            jclass longCls = (*env)->FindClass(env, "java/lang/Long");
            if (!loom_jni_clear_exc(env, "ensure_bridge.Long") && longCls) {
                g_m_longValue = (*env)->GetMethodID(env, longCls, "longValue", "()J");
                loom_jni_clear_exc(env, "ensure_bridge.longValue");
                (*env)->DeleteLocalRef(env, longCls);
            }

            // Publish with release semantics strictly AFTER all MethodIDs are populated.
            atomic_store_explicit(&g_bridge_ready, 1, memory_order_release);
        }
    }

    int ready = atomic_load_explicit(&g_bridge_ready, memory_order_relaxed);
    pthread_mutex_unlock(&g_loom_init_mu);
    return ready != 0;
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

// JNI UTF-16 (`GetStringChars`) -> Standard RFC 3629 UTF-8 owned buffer.
static void and_copy_jstring(JNIEnv *env, jstring js, uint8_t **out_buf, int32_t *out_len) {
    if (!env || !js) { and_set_out_bytes(NULL, 0, out_buf, out_len); return; }
    jsize u16Len = (*env)->GetStringLength(env, js);
    if (loom_jni_clear_exc(env, "and_copy_jstring.len") || u16Len <= 0) {
        and_set_out_bytes(NULL, 0, out_buf, out_len);
        return;
    }
    const jchar *u16 = (*env)->GetStringChars(env, js, NULL);
    if (loom_jni_clear_exc(env, "and_copy_jstring.chars") || !u16) {
        and_set_out_bytes(NULL, 0, out_buf, out_len);
        return;
    }
    size_t maxBytes = (size_t)u16Len * 3 + 1;
    uint8_t *out = (uint8_t *)malloc(maxBytes);
    if (!out) {
        (*env)->ReleaseStringChars(env, js, u16);
        and_set_out_bytes(NULL, 0, out_buf, out_len);
        return;
    }
    size_t pos = 0;
    for (jsize i = 0; i < u16Len; ) {
        uint32_t c = u16[i];
        uint32_t cp;
        if (c >= 0xD800u && c <= 0xDBFFu && i + 1 < u16Len) {
            uint32_t c2 = u16[i + 1];
            if (c2 >= 0xDC00u && c2 <= 0xDFFFu) {
                cp = 0x10000u + (((c - 0xD800u) << 10) | (c2 - 0xDC00u));
                i += 2;
            } else {
                cp = 0xFFFDu;
                i += 1;
            }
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
    if (out_buf && out_len) {
        *out_buf = out;
        *out_len = (int32_t)pos;
    } else {
        free(out);
    }
}

static void and_copy_jbytes(JNIEnv *env, jbyteArray jb, uint8_t **out_buf, int32_t *out_len) {
    if (!env || !jb) { and_set_out_bytes(NULL, 0, out_buf, out_len); return; }
    jsize n = (*env)->GetArrayLength(env, jb);
    if (loom_jni_clear_exc(env, "and_copy_jbytes.len") || n <= 0) {
        and_set_out_bytes(NULL, 0, out_buf, out_len);
        return;
    }
    jbyte *p = (*env)->GetByteArrayElements(env, jb, NULL);
    if (!loom_jni_clear_exc(env, "and_copy_jbytes.elems") && p) {
        and_set_out_bytes(p, (size_t)n, out_buf, out_len);
        (*env)->ReleaseByteArrayElements(env, jb, p, JNI_ABORT);
    } else {
        and_set_out_bytes(NULL, 0, out_buf, out_len);
    }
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

static int32_t and_secret_read(const char *kind, const char *key, uint8_t **out, int32_t *len) {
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

static int32_t and_secret_delete(const char *kind, const char *key) {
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

LOOM_ANDROID_API int32_t loom_apple_pref_get(const char *key, uint8_t **out, int32_t *len) {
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

LOOM_ANDROID_API int32_t loom_apple_system_lang(uint8_t **out, int32_t *len) {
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

LOOM_ANDROID_API int32_t loom_apple_tz_offset_min(void) {
    JNIEnv *env = loom_jni_env();
    if (!loom_ensure_bridge(env) || !g_m_tzOffsetMin) return 0;
    jint v = (*env)->CallStaticIntMethod(env, g_bridge_cls, g_m_tzOffsetMin);
    if (loom_jni_clear_exc(env, "tzOffsetMin")) return 0;
    return (int32_t)v;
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
LOOM_ANDROID_API int32_t loom_ios_supports_media_actions(void) { return 1; }
LOOM_ANDROID_API int32_t loom_ios_supports_video_player(void) { return 1; }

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

LOOM_ANDROID_API int32_t loom_ios_play_video(const char *path, const char *title, const char *cleanup, uint8_t **out, int32_t *len) {
    return and_media_call3(g_m_playVideo, "playVideo", path, title, cleanup, out, len);
}
LOOM_ANDROID_API int32_t loom_ios_save_image_to_photos(const char *path, uint8_t **out, int32_t *len) {
    return and_media_call1(g_m_saveImageToPhotos, "saveImageToPhotos", path, out, len);
}
LOOM_ANDROID_API int32_t loom_ios_share_file(const char *path, const char *title, const char *cleanup, uint8_t **out, int32_t *len) {
    return and_media_call3(g_m_shareFile, "shareFile", path, title, cleanup, out, len);
}
LOOM_ANDROID_API int32_t loom_ios_copy_image_to_pasteboard(const char *path, uint8_t **out, int32_t *len) {
    return and_media_call1(g_m_copyImageToPasteboard, "copyImageToPasteboard", path, out, len);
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
// Font Cache, Dynamic Registration (`CarafeTextRasterizer`) & OpenSSL SHA-256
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
    return carafe_android_register_font_file(path);
}

LOOM_ANDROID_API int32_t loom_apple_unregister_font_file(const char *path) {
    return carafe_android_unregister_font_file(path);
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
    jint dl = -1;
    if (ju && jt) {
        dl = (*env)->CallStaticIntMethod(env, g_bridge_cls, g_m_downloadToFile, ju, jt);
        if (loom_jni_clear_exc(env, "downloadToFile")) dl = -1;
    }
    if (ju) (*env)->DeleteLocalRef(env, ju);
    if (jt) (*env)->DeleteLocalRef(env, jt);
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
// Redirect-Safe HTTP & Streaming SSE / NDJSON (`cf_auth.sdr`)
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
    if (!loom_ensure_bridge(env) || !g_m_httpRequest) {
        and_set_out_str("android http bridge unavailable", outBuf, outLen);
        return 0;
    }

    jstring jm = and_jstr(env, method);
    jstring ju = and_jstr(env, url);
    jstring jh = and_jstr(env, headersJson);
    jstring jfp = and_jstr(env, filePath);
    jbyteArray jb = NULL;
    if (bodyBuf && bodyLen > 0) {
        jb = (*env)->NewByteArray(env, (jsize)bodyLen);
        if (!loom_jni_clear_exc(env, "httpRequest.NewByteArray") && jb) {
            (*env)->SetByteArrayRegion(env, jb, 0, (jsize)bodyLen, (const jbyte *)bodyBuf);
            loom_jni_clear_exc(env, "httpRequest.SetByteArrayRegion");
        }
    }

    jobjectArray arr = NULL;
    if (jm && ju && jh && jfp) {
        arr = (jobjectArray)(*env)->CallStaticObjectMethod(
            env, g_bridge_cls, g_m_httpRequest,
            (jint)reqId, jm, ju, jh, jb, jfp, (jlong)fileOffset, (jint)fileLen, (jint)timeoutMs
        );
        if (loom_jni_clear_exc(env, "httpRequest")) {
            if (arr) (*env)->DeleteLocalRef(env, arr);
            arr = NULL;
        }
    }
    if (jm) (*env)->DeleteLocalRef(env, jm);
    if (ju) (*env)->DeleteLocalRef(env, ju);
    if (jh) (*env)->DeleteLocalRef(env, jh);
    if (jfp) (*env)->DeleteLocalRef(env, jfp);
    if (jb) (*env)->DeleteLocalRef(env, jb);

    if (!arr) {
        and_set_out_str("android http request failed", outBuf, outLen);
        return 0;
    }
    jobject stObj = (*env)->GetObjectArrayElement(env, arr, 0);
    jbyteArray bObj = (jbyteArray)(*env)->GetObjectArrayElement(env, arr, 1);
    if (loom_jni_clear_exc(env, "httpRequest.elements")) {
        if (stObj) (*env)->DeleteLocalRef(env, stObj);
        if (bObj) (*env)->DeleteLocalRef(env, bObj);
        (*env)->DeleteLocalRef(env, arr);
        return 0;
    }
    int32_t status = 0;
    if (stObj && g_m_intValue) {
        status = (int32_t)(*env)->CallIntMethod(env, stObj, g_m_intValue);
        if (loom_jni_clear_exc(env, "httpRequest.intValue")) status = 0;
    }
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
    loom_jni_clear_exc(env, "httpAbort");
}

LOOM_ANDROID_API void loom_ios_http_reset_pool(int32_t cancelInFlight) {
    JNIEnv *env = loom_jni_env();
    if (!loom_ensure_bridge(env) || !g_m_httpResetPool) return;
    (*env)->CallStaticVoidMethod(env, g_bridge_cls, g_m_httpResetPool, (jboolean)(cancelInFlight ? JNI_TRUE : JNI_FALSE));
    loom_jni_clear_exc(env, "httpResetPool");
}

LOOM_ANDROID_API int64_t loom_ios_sse_open(const char *url, const char *headersJson) {
    JNIEnv *env = loom_jni_env();
    if (!loom_ensure_bridge(env) || !g_m_sseOpen) return 0;
    jstring ju = and_jstr(env, url);
    jstring jh = and_jstr(env, headersJson);
    jlong h = 0;
    if (ju && jh) {
        h = (*env)->CallStaticLongMethod(env, g_bridge_cls, g_m_sseOpen, ju, jh);
        if (loom_jni_clear_exc(env, "sseOpen")) h = 0;
    }
    if (ju) (*env)->DeleteLocalRef(env, ju);
    if (jh) (*env)->DeleteLocalRef(env, jh);
    return (int64_t)h;
}

LOOM_ANDROID_API int64_t loom_ios_stream_open(
    const char *method, const char *url, const char *headersJson,
    const uint8_t *bodyBuf, int32_t bodyLen
) {
    JNIEnv *env = loom_jni_env();
    if (!loom_ensure_bridge(env) || !g_m_streamOpen) return 0;
    jstring jm = and_jstr(env, method);
    jstring ju = and_jstr(env, url);
    jstring jh = and_jstr(env, headersJson);
    jbyteArray jb = NULL;
    if (bodyBuf && bodyLen > 0) {
        jb = (*env)->NewByteArray(env, (jsize)bodyLen);
        if (!loom_jni_clear_exc(env, "streamOpen.NewByteArray") && jb) {
            (*env)->SetByteArrayRegion(env, jb, 0, (jsize)bodyLen, (const jbyte *)bodyBuf);
            loom_jni_clear_exc(env, "streamOpen.SetByteArrayRegion");
        }
    }
    jlong h = 0;
    if (jm && ju && jh) {
        h = (*env)->CallStaticLongMethod(env, g_bridge_cls, g_m_streamOpen, jm, ju, jh, jb);
        if (loom_jni_clear_exc(env, "streamOpen")) h = 0;
    }
    if (jm) (*env)->DeleteLocalRef(env, jm);
    if (ju) (*env)->DeleteLocalRef(env, ju);
    if (jh) (*env)->DeleteLocalRef(env, jh);
    if (jb) (*env)->DeleteLocalRef(env, jb);
    return (int64_t)h;
}

LOOM_ANDROID_API int32_t loom_ios_sse_read(int64_t handle, int32_t timeoutMs, uint8_t **outBuf, int32_t *outLen) {
    if (outBuf) *outBuf = NULL;
    if (outLen) *outLen = 0;
    JNIEnv *env = loom_jni_env();
    if (!loom_ensure_bridge(env) || !g_m_sseRead) return -1;
    jobjectArray arr = (jobjectArray)(*env)->CallStaticObjectMethod(env, g_bridge_cls, g_m_sseRead, (jlong)handle, (jint)timeoutMs);
    if (loom_jni_clear_exc(env, "sseRead") || !arr) {
        if (arr) (*env)->DeleteLocalRef(env, arr);
        return -1;
    }
    jobject rcObj = (*env)->GetObjectArrayElement(env, arr, 0);
    jbyteArray bObj = (jbyteArray)(*env)->GetObjectArrayElement(env, arr, 1);
    if (loom_jni_clear_exc(env, "sseRead.elements")) {
        if (rcObj) (*env)->DeleteLocalRef(env, rcObj);
        if (bObj) (*env)->DeleteLocalRef(env, bObj);
        (*env)->DeleteLocalRef(env, arr);
        return -1;
    }
    int32_t rc = -1;
    if (rcObj && g_m_intValue) {
        rc = (int32_t)(*env)->CallIntMethod(env, rcObj, g_m_intValue);
        if (loom_jni_clear_exc(env, "sseRead.intValue")) rc = -1;
    }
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
    loom_jni_clear_exc(env, "sseClose");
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
    jobjectArray arr = NULL;
    if (ju) {
        arr = (jobjectArray)(*env)->CallStaticObjectMethod(env, g_bridge_cls, g_m_wsOpen, ju, (jint)(timeoutMs > 0 ? timeoutMs : 6000));
        if (loom_jni_clear_exc(env, "wsOpen")) {
            if (arr) (*env)->DeleteLocalRef(env, arr);
            arr = NULL;
        }
        (*env)->DeleteLocalRef(env, ju);
    }
    if (!arr) {
        and_set_out_str("ws open failed", outErr, outErrLen);
        return 0;
    }
    jobject hObj = (*env)->GetObjectArrayElement(env, arr, 0);
    jbyteArray eObj = (jbyteArray)(*env)->GetObjectArrayElement(env, arr, 1);
    if (loom_jni_clear_exc(env, "wsOpen.elements")) {
        if (hObj) (*env)->DeleteLocalRef(env, hObj);
        if (eObj) (*env)->DeleteLocalRef(env, eObj);
        (*env)->DeleteLocalRef(env, arr);
        return 0;
    }
    int64_t h = 0;
    if (hObj && g_m_longValue) {
        h = (int64_t)(*env)->CallLongMethod(env, hObj, g_m_longValue);
        if (loom_jni_clear_exc(env, "wsOpen.longValue")) h = 0;
    }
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
    if (loom_jni_clear_exc(env, "wsSend.NewByteArray") || !jb) {
        if (jb) (*env)->DeleteLocalRef(env, jb);
        return -1;
    }
    if (buf && len > 0) {
        (*env)->SetByteArrayRegion(env, jb, 0, (jsize)len, (const jbyte *)buf);
        if (loom_jni_clear_exc(env, "wsSend.SetByteArrayRegion")) {
            (*env)->DeleteLocalRef(env, jb);
            return -1;
        }
    }
    jint rc = (*env)->CallStaticIntMethod(env, g_bridge_cls, g_m_wsSend, (jlong)handle, (jboolean)(isBinary ? JNI_TRUE : JNI_FALSE), jb);
    if (loom_jni_clear_exc(env, "wsSend")) rc = -1;
    (*env)->DeleteLocalRef(env, jb);
    return (int32_t)rc;
}

LOOM_ANDROID_API int32_t loom_relay_ws_recv(int64_t handle, int32_t timeoutMs, int32_t *outKind, uint8_t **outBuf, int32_t *outLen) {
    if (outKind) *outKind = 0;
    if (outBuf) *outBuf = NULL;
    if (outLen) *outLen = 0;
    JNIEnv *env = loom_jni_env();
    if (!loom_ensure_bridge(env) || !g_m_wsRecv) return -1;
    jobjectArray arr = (jobjectArray)(*env)->CallStaticObjectMethod(env, g_bridge_cls, g_m_wsRecv, (jlong)handle, (jint)timeoutMs);
    if (loom_jni_clear_exc(env, "wsRecv") || !arr) {
        if (arr) (*env)->DeleteLocalRef(env, arr);
        return -1;
    }
    jobject rcObj = (*env)->GetObjectArrayElement(env, arr, 0);
    jobject kObj  = (*env)->GetObjectArrayElement(env, arr, 1);
    jbyteArray bObj = (jbyteArray)(*env)->GetObjectArrayElement(env, arr, 2);
    if (loom_jni_clear_exc(env, "wsRecv.elements")) {
        if (rcObj) (*env)->DeleteLocalRef(env, rcObj);
        if (kObj) (*env)->DeleteLocalRef(env, kObj);
        if (bObj) (*env)->DeleteLocalRef(env, bObj);
        (*env)->DeleteLocalRef(env, arr);
        return -1;
    }
    int32_t rc = -1;
    int32_t kind = 0;
    if (rcObj && g_m_intValue) {
        rc = (int32_t)(*env)->CallIntMethod(env, rcObj, g_m_intValue);
        if (loom_jni_clear_exc(env, "wsRecv.rc")) rc = -1;
    }
    if (kObj && g_m_intValue) {
        kind = (int32_t)(*env)->CallIntMethod(env, kObj, g_m_intValue);
        if (loom_jni_clear_exc(env, "wsRecv.kind")) kind = 0;
    }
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
    loom_jni_clear_exc(env, "wsClose");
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
    jobject ctx = carafe_android_app_context_ref(env);
    jint rc = 0;
    if (ctx) {
        rc = (*env)->CallStaticIntMethod(env, g_bridge_cls, g_m_netStart, ctx);
        if (loom_jni_clear_exc(env, "netStart")) rc = 0;
        (*env)->DeleteLocalRef(env, ctx);
    }
    return (int32_t)rc;
}

LOOM_ANDROID_API int32_t loom_net_monitor_refresh(void) {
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

LOOM_ANDROID_API void loom_net_monitor_stop(void) {
    JNIEnv *env = loom_jni_env();
    if (!loom_ensure_bridge(env) || !g_m_netStop) return;
    (*env)->CallStaticVoidMethod(env, g_bridge_cls, g_m_netStop);
    loom_jni_clear_exc(env, "netStop");
}

LOOM_ANDROID_API int32_t loom_net_monitor_snapshot(uint8_t **outBuf, int32_t *outLen) {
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

LOOM_ANDROID_API int32_t loom_net_monitor_wait(int64_t lastGen, int32_t timeoutMs) {
    JNIEnv *env = loom_jni_env();
    if (!loom_ensure_bridge(env) || !g_m_netWait) return 0;
    jint rc = (*env)->CallStaticIntMethod(env, g_bridge_cls, g_m_netWait, (jlong)lastGen, (jint)timeoutMs);
    if (loom_jni_clear_exc(env, "netWait")) return 0;
    return (int32_t)rc;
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
