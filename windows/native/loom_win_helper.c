// Loom Native Windows Platform Helper (`windows/native/loom_win_helper.c`)
//
// Thin Win32 / WinHTTP / Credential Manager / DPAPI / IP Helper / mDNS / RFC 1952 Gunzip
// implementation matching the exact `loom_*` C ABI shared with macOS/iOS (`ios/src/`).

#ifndef _CRT_SECURE_NO_WARNINGS
#define _CRT_SECURE_NO_WARNINGS
#endif
#ifndef WIN32_LEAN_AND_MEAN
#define WIN32_LEAN_AND_MEAN
#endif
#ifndef UNICODE
#define UNICODE
#endif
#ifndef _UNICODE
#define _UNICODE
#endif

#include <winsock2.h>
#include <ws2tcpip.h>
#include <windows.h>
#include <winhttp.h>
#include <wincred.h>
#include <wincrypt.h>
#include <bcrypt.h>
#include <iphlpapi.h>
#include <shellapi.h>
#include <shlobj.h>

#include <ctype.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#ifdef _WIN32
#define LOOM_WIN_API __declspec(dllexport)
#else
#define LOOM_WIN_API
#endif

// ============================================================================
// Common UTF-8 / UTF-16 & Owned Buffer Helpers
// ============================================================================

LOOM_WIN_API void loom_zlib_free(void *ptr) {
    free(ptr);
}

static void win_set_out_bytes(const void *data, size_t len, uint8_t **out_buf, int32_t *out_len) {
    if (!out_buf || !out_len) return;
    if (!data || len == 0) { *out_buf = NULL; *out_len = 0; return; }
    uint8_t *p = (uint8_t *)malloc(len + 1);
    if (!p) { *out_buf = NULL; *out_len = 0; return; }
    memcpy(p, data, len);
    p[len] = 0;
    *out_buf = p;
    *out_len = (int32_t)len;
}

static void win_set_out_str(const char *s, uint8_t **out_buf, int32_t *out_len) {
    if (!s) { win_set_out_bytes(NULL, 0, out_buf, out_len); return; }
    win_set_out_bytes(s, strlen(s), out_buf, out_len);
}

static wchar_t *win_u8_to_w(const char *s) {
    if (!s) return NULL;
    int need = MultiByteToWideChar(CP_UTF8, 0, s, -1, NULL, 0);
    if (need <= 0) return NULL;
    wchar_t *w = (wchar_t *)malloc((size_t)need * sizeof(wchar_t));
    if (!w) return NULL;
    MultiByteToWideChar(CP_UTF8, 0, s, -1, w, need);
    return w;
}

static char *win_w_to_u8(const wchar_t *w) {
    if (!w) return NULL;
    int need = WideCharToMultiByte(CP_UTF8, 0, w, -1, NULL, 0, NULL, NULL);
    if (need <= 0) return NULL;
    char *s = (char *)malloc((size_t)need);
    if (!s) return NULL;
    WideCharToMultiByte(CP_UTF8, 0, w, -1, s, need, NULL, NULL);
    return s;
}

static INIT_ONCE g_win_wsa_once = INIT_ONCE_STATIC_INIT;
static BOOL CALLBACK win_wsa_cb(PINIT_ONCE o, PVOID p, PVOID *c) {
    (void)o; (void)p; (void)c;
    WSADATA wsa;
    return WSAStartup(MAKEWORD(2, 2), &wsa) == 0 ? TRUE : FALSE;
}
static int win_ensure_wsa(void) {
    return InitOnceExecuteOnce(&g_win_wsa_once, win_wsa_cb, NULL, NULL) ? 1 : 0;
}

static int win_sha256_bytes(const uint8_t *data, size_t len, uint8_t out32[32]) {
    BCRYPT_ALG_HANDLE hAlg = NULL;
    BCRYPT_HASH_HANDLE hHash = NULL;
    int ok = 0;
    if (BCryptOpenAlgorithmProvider(&hAlg, BCRYPT_SHA256_ALGORITHM, NULL, 0) == 0) {
        if (BCryptCreateHash(hAlg, &hHash, NULL, 0, NULL, 0, 0) == 0) {
            if ((len == 0 || BCryptHashData(hHash, (PUCHAR)data, (ULONG)len, 0) == 0) &&
                BCryptFinishHash(hHash, out32, 32, 0) == 0) {
                ok = 1;
            }
            BCryptDestroyHash(hHash);
        }
        BCryptCloseAlgorithmProvider(hAlg, 0);
    }
    return ok;
}

static void win_hex_lower(const uint8_t *src, size_t n, char *dst) {
    static const char hx[] = "0123456789abcdef";
    for (size_t i = 0; i < n; i++) {
        dst[i * 2]     = hx[(src[i] >> 4) & 0xF];
        dst[i * 2 + 1] = hx[src[i] & 0xF];
    }
    dst[n * 2] = '\0';
}

static int win_local_loom_dir(wchar_t *out, size_t cap, const wchar_t *sub) {
    wchar_t base[MAX_PATH] = {0};
    DWORD n = GetEnvironmentVariableW(L"LOCALAPPDATA", base, MAX_PATH);
    if (n == 0 || n >= MAX_PATH) {
        n = GetEnvironmentVariableW(L"USERPROFILE", base, MAX_PATH);
        if (n == 0 || n >= MAX_PATH) return 0;
        wcscat_s(base, MAX_PATH, L"\\AppData\\Local");
    }
    _snwprintf(out, cap, L"%ls\\Loom", base);
    CreateDirectoryW(out, NULL);
    if (sub && sub[0]) {
        _snwprintf(out, cap, L"%ls\\Loom\\%ls", base, sub);
        CreateDirectoryW(out, NULL);
    }
    return 1;
}

// ============================================================================
// Self-Contained RFC 1952 (Gzip) + RFC 1951 (Deflate) Decompressor
// ============================================================================

typedef struct {
    const uint8_t *src;
    size_t len, pos;
    uint32_t bitbuf;
    int bitcnt;
} GunzipBitReader;

static inline int gz_fill(GunzipBitReader *br, int need) {
    while (br->bitcnt < need) {
        if (br->pos >= br->len) return 0;
        br->bitbuf |= ((uint32_t)br->src[br->pos++]) << br->bitcnt;
        br->bitcnt += 8;
    }
    return 1;
}

static inline uint32_t gz_bits(GunzipBitReader *br, int n, int *ok) {
    if (!gz_fill(br, n)) { *ok = 0; return 0; }
    uint32_t v = br->bitbuf & ((1u << n) - 1u);
    br->bitbuf >>= n;
    br->bitcnt -= n;
    return v;
}

typedef struct {
    int16_t count[16];
    int16_t symbol[288];
} GzHuff;

static int gz_build_huff(GzHuff *h, const uint8_t *lens, int n) {
    int16_t offs[16];
    memset(h->count, 0, sizeof(h->count));
    for (int i = 0; i < n; i++) {
        if (lens[i] > 15) return 0;
        h->count[lens[i]]++;
    }
    if (h->count[0] == n) return 1;
    int left = 1;
    for (int l = 1; l <= 15; l++) {
        left <<= 1;
        left -= h->count[l];
        if (left < 0) return 0;
    }
    offs[1] = 0;
    for (int l = 1; l < 15; l++) offs[l + 1] = (int16_t)(offs[l] + h->count[l]);
    for (int i = 0; i < n; i++) {
        if (lens[i] != 0) h->symbol[offs[lens[i]]++] = (int16_t)i;
    }
    return 1;
}

static int gz_decode_sym(GunzipBitReader *br, const GzHuff *h, int *ok) {
    int code = 0, first = 0, index = 0;
    for (int l = 1; l <= 15; l++) {
        if (!gz_fill(br, 1)) { *ok = 0; return -1; }
        code |= (int)(br->bitbuf & 1u);
        br->bitbuf >>= 1;
        br->bitcnt--;
        int cnt = h->count[l];
        if (code - cnt < first) return h->symbol[index + (code - first)];
        index += cnt;
        first += cnt;
        first <<= 1;
        code <<= 1;
    }
    *ok = 0;
    return -1;
}

static uint32_t gz_crc32(const uint8_t *buf, size_t len) {
    uint32_t crc = 0xFFFFFFFFu;
    for (size_t i = 0; i < len; i++) {
        crc ^= buf[i];
        for (int b = 0; b < 8; b++) {
            crc = (crc >> 1) ^ (0xEDB88320u & (uint32_t)(-(int32_t)(crc & 1u)));
        }
    }
    return ~crc;
}

LOOM_WIN_API int32_t loom_zlib_gunzip(
    const uint8_t *in_buf, int32_t in_len, int32_t max_out_len,
    uint8_t **out_buf, int32_t *out_len
) {
    if (out_buf) *out_buf = NULL;
    if (out_len) *out_len = 0;
    if (!in_buf || in_len < 18 || max_out_len <= 0) return -1;
    if (in_buf[0] != 0x1F || in_buf[1] != 0x8B || in_buf[2] != 8) return -2;

    uint8_t flg = in_buf[3];
    size_t pos = 10;
    if (flg & 4) {
        if (pos + 2 > (size_t)in_len) return -2;
        uint16_t xlen = (uint16_t)(in_buf[pos] | ((uint16_t)in_buf[pos + 1] << 8));
        pos += 2 + xlen;
    }
    if (flg & 8) { while (pos < (size_t)in_len && in_buf[pos] != 0) pos++; pos++; }
    if (flg & 16) { while (pos < (size_t)in_len && in_buf[pos] != 0) pos++; pos++; }
    if (flg & 2) pos += 2;
    if (pos + 8 > (size_t)in_len) return -2;

    GunzipBitReader br = { in_buf, (size_t)in_len - 8, pos, 0, 0 };
    size_t cap = (size_t)in_len * 4;
    if (cap < 4096) cap = 4096;
    if (cap > (size_t)max_out_len) cap = (size_t)max_out_len;
    uint8_t *out = (uint8_t *)malloc(cap + 1);
    if (!out) return -3;
    size_t olen = 0;

    static const uint16_t len_base[29] = {
        3,4,5,6,7,8,9,10,11,13,15,17,19,23,27,31,35,43,51,59,67,83,99,115,131,163,195,227,258
    };
    static const uint8_t len_ext[29] = {
        0,0,0,0,0,0,0,0,1,1,1,1,2,2,2,2,3,3,3,3,4,4,4,4,5,5,5,5,0
    };
    static const uint16_t dist_base[30] = {
        1,2,3,4,5,7,9,13,17,25,33,49,65,97,129,193,257,385,513,769,
        1025,1537,2049,3073,4097,6145,8193,12289,16385,24577
    };
    static const uint8_t dist_ext[30] = {
        0,0,0,0,1,1,2,2,3,3,4,4,5,5,6,6,7,7,8,8,9,9,10,10,11,11,12,12,13,13
    };
    static const uint8_t cl_order[19] = {
        16,17,18,0,8,7,9,6,10,5,11,4,12,3,13,2,14,1,15
    };

    int ok = 1;
    int bfinal = 0;
    while (!bfinal && ok) {
        bfinal = (int)gz_bits(&br, 1, &ok);
        int btype = (int)gz_bits(&br, 2, &ok);
        if (!ok) break;
        if (btype == 0) {
            br.bitbuf = 0; br.bitcnt = 0;
            if (br.pos + 4 > br.len) { ok = 0; break; }
            uint16_t blen = (uint16_t)(br.src[br.pos] | ((uint16_t)br.src[br.pos + 1] << 8));
            uint16_t nlen = (uint16_t)(br.src[br.pos + 2] | ((uint16_t)br.src[br.pos + 3] << 8));
            br.pos += 4;
            if ((uint16_t)(~blen) != nlen || br.pos + blen > br.len) { ok = 0; break; }
            if (olen + blen > (size_t)max_out_len) { free(out); return -4; }
            if (olen + blen > cap) {
                while (cap < olen + blen) cap = cap * 2;
                if (cap > (size_t)max_out_len) cap = (size_t)max_out_len;
                uint8_t *nb = (uint8_t *)realloc(out, cap + 1);
                if (!nb) { free(out); return -3; }
                out = nb;
            }
            memcpy(out + olen, br.src + br.pos, blen);
            olen += blen;
            br.pos += blen;
        } else if (btype == 1 || btype == 2) {
            GzHuff litH, distH;
            uint8_t lens[320];
            if (btype == 1) {
                int i = 0;
                for (; i < 144; i++) lens[i] = 8;
                for (; i < 256; i++) lens[i] = 9;
                for (; i < 280; i++) lens[i] = 7;
                for (; i < 288; i++) lens[i] = 8;
                gz_build_huff(&litH, lens, 288);
                for (i = 0; i < 32; i++) lens[i] = 5;
                gz_build_huff(&distH, lens, 32);
            } else {
                int hlit = (int)gz_bits(&br, 5, &ok) + 257;
                int hdist = (int)gz_bits(&br, 5, &ok) + 1;
                int hclen = (int)gz_bits(&br, 4, &ok) + 4;
                if (!ok || hlit > 286 || hdist > 30) { ok = 0; break; }
                uint8_t cl[19] = {0};
                for (int i = 0; i < hclen; i++) cl[cl_order[i]] = (uint8_t)gz_bits(&br, 3, &ok);
                GzHuff clH;
                if (!ok || !gz_build_huff(&clH, cl, 19)) { ok = 0; break; }
                int idx = 0, total = hlit + hdist;
                while (idx < total && ok) {
                    int sym = gz_decode_sym(&br, &clH, &ok);
                    if (!ok) break;
                    if (sym < 16) {
                        lens[idx++] = (uint8_t)sym;
                    } else if (sym == 16) {
                        if (idx == 0) { ok = 0; break; }
                        int rep = (int)gz_bits(&br, 2, &ok) + 3;
                        uint8_t v = lens[idx - 1];
                        while (rep-- > 0 && idx < total) lens[idx++] = v;
                    } else if (sym == 17) {
                        int rep = (int)gz_bits(&br, 3, &ok) + 3;
                        while (rep-- > 0 && idx < total) lens[idx++] = 0;
                    } else if (sym == 18) {
                        int rep = (int)gz_bits(&br, 7, &ok) + 11;
                        while (rep-- > 0 && idx < total) lens[idx++] = 0;
                    } else { ok = 0; break; }
                }
                if (!ok || !gz_build_huff(&litH, lens, hlit) || !gz_build_huff(&distH, lens + hlit, hdist)) {
                    ok = 0; break;
                }
            }
            for (;;) {
                int sym = gz_decode_sym(&br, &litH, &ok);
                if (!ok || sym < 0) { ok = 0; break; }
                if (sym < 256) {
                    if (olen + 1 > (size_t)max_out_len) { free(out); return -4; }
                    if (olen + 1 > cap) {
                        cap = cap * 2;
                        if (cap > (size_t)max_out_len) cap = (size_t)max_out_len;
                        uint8_t *nb = (uint8_t *)realloc(out, cap + 1);
                        if (!nb) { free(out); return -3; }
                        out = nb;
                    }
                    out[olen++] = (uint8_t)sym;
                } else if (sym == 256) {
                    break;
                } else {
                    int li = sym - 257;
                    if (li < 0 || li >= 29) { ok = 0; break; }
                    size_t mlen = len_base[li] + (size_t)gz_bits(&br, len_ext[li], &ok);
                    int dsym = gz_decode_sym(&br, &distH, &ok);
                    if (!ok || dsym < 0 || dsym >= 30) { ok = 0; break; }
                    size_t dist = dist_base[dsym] + (size_t)gz_bits(&br, dist_ext[dsym], &ok);
                    if (!ok || dist == 0 || dist > olen) { ok = 0; break; }
                    if (olen + mlen > (size_t)max_out_len) { free(out); return -4; }
                    if (olen + mlen > cap) {
                        while (cap < olen + mlen) cap = cap * 2;
                        if (cap > (size_t)max_out_len) cap = (size_t)max_out_len;
                        uint8_t *nb = (uint8_t *)realloc(out, cap + 1);
                        if (!nb) { free(out); return -3; }
                        out = nb;
                    }
                    for (size_t k = 0; k < mlen; k++) {
                        out[olen] = out[olen - dist];
                        olen++;
                    }
                }
            }
        } else {
            ok = 0;
        }
    }

    if (!ok) { free(out); return -2; }
    const uint8_t *tr = in_buf + (in_len - 8);
    uint32_t expCrc = (uint32_t)tr[0] | ((uint32_t)tr[1] << 8) | ((uint32_t)tr[2] << 16) | ((uint32_t)tr[3] << 24);
    uint32_t expSz  = (uint32_t)tr[4] | ((uint32_t)tr[5] << 8) | ((uint32_t)tr[6] << 16) | ((uint32_t)tr[7] << 24);
    if (gz_crc32(out, olen) != expCrc || (uint32_t)(olen & 0xFFFFFFFFu) != expSz) {
        free(out); return -2;
    }
    out[olen] = 0;
    if (out_buf) *out_buf = out; else free(out);
    if (out_len) *out_len = (int32_t)olen;
    return 0;
}

// ============================================================================
// Secure Credential Storage (Windows Credential Manager + DPAPI Vault Fallback)
// ============================================================================

static int win_dpapi_vault_path(const char *kind, const char *key, wchar_t *out, size_t cap) {
    wchar_t dir[MAX_PATH];
    if (!win_local_loom_dir(dir, MAX_PATH, L"Vault")) return 0;
    size_t kl = strlen(kind) + strlen(key) + 2;
    char *comb = (char *)malloc(kl);
    if (!comb) return 0;
    snprintf(comb, kl, "%s:%s", kind, key);
    uint8_t dig[32];
    int ok = win_sha256_bytes((const uint8_t *)comb, strlen(comb), dig);
    free(comb);
    if (!ok) return 0;
    char hx[65];
    win_hex_lower(dig, 32, hx);
    wchar_t *whx = win_u8_to_w(hx);
    if (!whx) return 0;
    _snwprintf(out, cap, L"%ls\\%ls.dpapi", dir, whx);
    free(whx);
    return 1;
}

static int win_secret_save(const char *kind, const char *key, const char *val) {
    if (!key || !*key || !val) return -1;
    size_t vlen = strlen(val);
    if (vlen <= 2048) {
        size_t tlen = strlen(kind) + strlen(key) + 8;
        char *tname = (char *)malloc(tlen);
        if (tname) {
            snprintf(tname, tlen, "Loom:%s:%s", kind, key);
            wchar_t *wt = win_u8_to_w(tname);
            free(tname);
            if (wt) {
                CREDENTIALW cred;
                memset(&cred, 0, sizeof(cred));
                cred.Type = CRED_TYPE_GENERIC;
                cred.TargetName = wt;
                cred.CredentialBlobSize = (DWORD)vlen;
                cred.CredentialBlob = (LPBYTE)val;
                cred.Persist = CRED_PERSIST_LOCAL_MACHINE;
                cred.UserName = (LPWSTR)L"Loom";
                BOOL ok = CredWriteW(&cred, 0);
                free(wt);
                if (ok) return 0;
            }
        }
    }
    // DPAPI file fallback (handles >2 KiB CF cookies / large secrets safely per-user)
    wchar_t vpath[MAX_PATH];
    if (!win_dpapi_vault_path(kind, key, vpath, MAX_PATH)) return -1;
    DATA_BLOB inB = { (DWORD)vlen, (BYTE *)val };
    DATA_BLOB outB = { 0, NULL };
    if (!CryptProtectData(&inB, L"LoomSecret", NULL, NULL, NULL, CRYPTPROTECT_UI_FORBIDDEN, &outB)) return -1;
    HANDLE hf = CreateFileW(vpath, GENERIC_WRITE, 0, NULL, CREATE_ALWAYS, FILE_ATTRIBUTE_HIDDEN, NULL);
    int rc = -1;
    if (hf != INVALID_HANDLE_VALUE) {
        DWORD wr = 0;
        if (WriteFile(hf, outB.pbData, outB.cbData, &wr, NULL) && wr == outB.cbData) rc = 0;
        CloseHandle(hf);
    }
    LocalFree(outB.pbData);
    return rc;
}

static int win_secret_read(const char *kind, const char *key, uint8_t **out_buf, int32_t *out_len) {
    if (out_buf) *out_buf = NULL;
    if (out_len) *out_len = 0;
    if (!key || !*key) return -1;

    size_t tlen = strlen(kind) + strlen(key) + 8;
    char *tname = (char *)malloc(tlen);
    if (tname) {
        snprintf(tname, tlen, "Loom:%s:%s", kind, key);
        wchar_t *wt = win_u8_to_w(tname);
        free(tname);
        if (wt) {
            PCREDENTIALW cred = NULL;
            if (CredReadW(wt, CRED_TYPE_GENERIC, 0, &cred) && cred) {
                win_set_out_bytes(cred->CredentialBlob, cred->CredentialBlobSize, out_buf, out_len);
                CredFree(cred);
                free(wt);
                return 0;
            }
            free(wt);
        }
    }

    wchar_t vpath[MAX_PATH];
    if (!win_dpapi_vault_path(kind, key, vpath, MAX_PATH)) return -1;
    HANDLE hf = CreateFileW(vpath, GENERIC_READ, FILE_SHARE_READ, NULL, OPEN_EXISTING, FILE_ATTRIBUTE_NORMAL, NULL);
    if (hf == INVALID_HANDLE_VALUE) return -1;
    LARGE_INTEGER sz;
    int rc = -1;
    if (GetFileSizeEx(hf, &sz) && sz.QuadPart > 0 && sz.QuadPart < 262144) {
        uint8_t *enc = (uint8_t *)malloc((size_t)sz.QuadPart);
        DWORD rd = 0;
        if (enc && ReadFile(hf, enc, (DWORD)sz.QuadPart, &rd, NULL) && rd == (DWORD)sz.QuadPart) {
            DATA_BLOB inB = { rd, enc };
            DATA_BLOB outB = { 0, NULL };
            if (CryptUnprotectData(&inB, NULL, NULL, NULL, NULL, CRYPTPROTECT_UI_FORBIDDEN, &outB)) {
                win_set_out_bytes(outB.pbData, outB.cbData, out_buf, out_len);
                LocalFree(outB.pbData);
                rc = 0;
            }
        }
        free(enc);
    }
    CloseHandle(hf);
    return rc;
}

static int win_secret_delete(const char *kind, const char *key) {
    if (!key || !*key) return 0;
    size_t tlen = strlen(kind) + strlen(key) + 8;
    char *tname = (char *)malloc(tlen);
    if (tname) {
        snprintf(tname, tlen, "Loom:%s:%s", kind, key);
        wchar_t *wt = win_u8_to_w(tname);
        free(tname);
        if (wt) { (void)CredDeleteW(wt, CRED_TYPE_GENERIC, 0); free(wt); }
    }
    wchar_t vpath[MAX_PATH];
    if (win_dpapi_vault_path(kind, key, vpath, MAX_PATH)) (void)DeleteFileW(vpath);
    return 0;
}

LOOM_WIN_API int32_t loom_device_save(const char *account, const char *record) {
    return win_secret_save("dev", account, record);
}
LOOM_WIN_API int32_t loom_device_read(const char *account, uint8_t **out, int32_t *len) {
    return win_secret_read("dev", account, out, len);
}
LOOM_WIN_API int32_t loom_device_delete(const char *account) {
    return win_secret_delete("dev", account);
}
LOOM_WIN_API int32_t loom_scan_invite(uint8_t **out, int32_t *len) {
    if (out) *out = NULL;
    if (len) *len = 0;
    return -1;
}
LOOM_WIN_API int32_t loom_protect_directory(const char *path) {
    if (!path || !*path) return -1;
    wchar_t *wp = win_u8_to_w(path);
    if (!wp) return -1;
    DWORD attr = GetFileAttributesW(wp);
    if (attr == INVALID_FILE_ATTRIBUTES) CreateDirectoryW(wp, NULL);
    free(wp);
    return 0;
}

// ============================================================================
// Preferences, System Locale, Timezone, Lifecycle & Files
// ============================================================================

LOOM_WIN_API void loom_apple_pref_set(const char *key, const char *val) {
    if (!key || !*key) return;
    HKEY hKey = NULL;
    if (RegCreateKeyExW(HKEY_CURRENT_USER, L"Software\\Loom\\Prefs", 0, NULL, 0, KEY_WRITE, NULL, &hKey, NULL) != ERROR_SUCCESS) return;
    wchar_t *wk = win_u8_to_w(key);
    wchar_t *wv = win_u8_to_w(val ? val : "");
    if (wk && wv) {
        RegSetValueExW(hKey, wk, 0, REG_SZ, (const BYTE *)wv, (DWORD)((wcslen(wv) + 1) * sizeof(wchar_t)));
    }
    free(wk); free(wv);
    RegCloseKey(hKey);
}

LOOM_WIN_API int32_t loom_apple_pref_get(const char *key, uint8_t **out, int32_t *len) {
    if (out) *out = NULL;
    if (len) *len = 0;
    if (!key || !*key) return -1;
    wchar_t *wk = win_u8_to_w(key);
    if (!wk) return -1;
    wchar_t buf[2048];
    DWORD sz = sizeof(buf);
    LSTATUS st = RegGetValueW(HKEY_CURRENT_USER, L"Software\\Loom\\Prefs", wk, RRF_RT_REG_SZ, NULL, buf, &sz);
    free(wk);
    if (st != ERROR_SUCCESS) return -1;
    char *u8 = win_w_to_u8(buf);
    if (!u8) return -1;
    win_set_out_str(u8, out, len);
    free(u8);
    return 0;
}

LOOM_WIN_API int32_t loom_apple_system_lang(uint8_t **out, int32_t *len) {
    wchar_t wloc[LOCALE_NAME_MAX_LENGTH] = {0};
    if (GetUserDefaultLocaleName(wloc, LOCALE_NAME_MAX_LENGTH) > 0) {
        char *u8 = win_w_to_u8(wloc);
        if (u8) { win_set_out_str(u8, out, len); free(u8); return 0; }
    }
    win_set_out_str("en-US", out, len);
    return 0;
}

LOOM_WIN_API int32_t loom_apple_tz_offset_min(void) {
    TIME_ZONE_INFORMATION tzi;
    DWORD mode = GetTimeZoneInformation(&tzi);
    LONG bias = tzi.Bias;
    if (mode == TIME_ZONE_ID_DAYLIGHT) bias += tzi.DaylightBias;
    else if (mode == TIME_ZONE_ID_STANDARD) bias += tzi.StandardBias;
    return (int32_t)(-bias);
}

LOOM_WIN_API int32_t loom_apple_exclude_from_backup_path(const char *path) { (void)path; return 0; }
LOOM_WIN_API int32_t loom_apple_is_excluded_from_backup_path(const char *path) { (void)path; return 0; }

LOOM_WIN_API void loom_ios_install_lifecycle_observers(void) {}
LOOM_WIN_API void loom_ios_begin_background_flush(int32_t maxMs) { (void)maxMs; }
LOOM_WIN_API void loom_ios_end_background_flush(void) {}
LOOM_WIN_API int32_t loom_ios_oauth_start(const char *url_c, const char *scheme_c) { (void)url_c; (void)scheme_c; return -1; }
LOOM_WIN_API int32_t loom_ios_apple_signin_available(void) { return 0; }
LOOM_WIN_API int32_t loom_ios_apple_signin_start(void) { return -1; }
static BOOL CALLBACK loom_win_activate_cb(HWND hwnd, LPARAM lparam) {
    DWORD pid = 0;
    GetWindowThreadProcessId(hwnd, &pid);
    if (pid == (DWORD)lparam && IsWindowVisible(hwnd) && GetWindow(hwnd, GW_OWNER) == NULL) {
        if (IsIconic(hwnd)) ShowWindow(hwnd, SW_RESTORE);
        SetForegroundWindow(hwnd);
        return FALSE;
    }
    return TRUE;
}
LOOM_WIN_API void loom_desktop_activate_app(void) {
    EnumWindows(loom_win_activate_cb, (LPARAM)GetCurrentProcessId());
}

LOOM_WIN_API int32_t loom_ios_touch_file(const char *path) {
    if (!path || !*path) return -1;
    wchar_t *wp = win_u8_to_w(path);
    if (!wp) return -1;
    HANDLE hf = CreateFileW(wp, FILE_WRITE_ATTRIBUTES, FILE_SHARE_READ | FILE_SHARE_WRITE, NULL, OPEN_EXISTING, FILE_ATTRIBUTE_NORMAL, NULL);
    free(wp);
    if (hf == INVALID_HANDLE_VALUE) return -1;
    FILETIME ft;
    GetSystemTimeAsFileTime(&ft);
    BOOL ok = SetFileTime(hf, NULL, &ft, &ft);
    CloseHandle(hf);
    return ok ? 0 : -1;
}

LOOM_WIN_API int32_t loom_ios_supports_media_actions(void) { return 0; }
LOOM_WIN_API int32_t loom_ios_supports_video_player(void) { return 0; }
LOOM_WIN_API int32_t loom_is_desktop(void) { return 1; }
LOOM_WIN_API int32_t loom_ios_play_video(const char *path, const char *title, const char *cleanup, uint8_t **out, int32_t *len) {
    (void)path; (void)title; (void)cleanup; win_set_out_str("desktop", out, len); return -1;
}
LOOM_WIN_API int32_t loom_ios_save_image_to_photos(const char *path, uint8_t **out, int32_t *len) {
    (void)path; win_set_out_str("desktop", out, len); return -1;
}
LOOM_WIN_API int32_t loom_ios_share_file(const char *path, const char *title, const char *cleanup, uint8_t **out, int32_t *len) {
    (void)path; (void)title; (void)cleanup; win_set_out_str("desktop", out, len); return -1;
}
LOOM_WIN_API int32_t loom_apple_supports_quote_card(void) { return 0; }
LOOM_WIN_API int32_t loom_apple_save_file_dialog(const char *path, const char *suggested_name, uint8_t **out, int32_t *len) {
    (void)path; (void)suggested_name; win_set_out_str("unavailable", out, len); return -1;
}
LOOM_WIN_API int32_t loom_ios_copy_image_to_pasteboard(const char *path, uint8_t **out, int32_t *len) {
    (void)path; win_set_out_str("unavailable", out, len); return -1;
}
LOOM_WIN_API int32_t loom_ios_render_quote_card_png(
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
    win_set_out_str("unavailable", outErrBuf, outErrLen);
    return -1;
}

// ============================================================================
// Font Cache, Registration, SHA-256 & WinHTTP Download
// ============================================================================

LOOM_WIN_API int32_t loom_apple_register_bundled_fonts(void) { return 0; }

LOOM_WIN_API int32_t loom_apple_font_cache_dir(uint8_t **out, int32_t *len) {
    wchar_t dir[MAX_PATH];
    if (!win_local_loom_dir(dir, MAX_PATH, L"Fonts")) { win_set_out_str("", out, len); return -1; }
    char *u8 = win_w_to_u8(dir);
    if (!u8) return -1;
    win_set_out_str(u8, out, len);
    free(u8);
    return 0;
}

LOOM_WIN_API int32_t loom_apple_register_font_file(const char *path) {
    if (!path || !*path) return -1;
    wchar_t *wp = win_u8_to_w(path);
    if (!wp) return -1;
    int added = AddFontResourceExW(wp, FR_PRIVATE, 0);
    free(wp);
    return added > 0 ? 0 : -1;
}

LOOM_WIN_API int32_t loom_apple_unregister_font_file(const char *path) {
    if (!path || !*path) return 0;
    wchar_t *wp = win_u8_to_w(path);
    if (!wp) return -1;
    RemoveFontResourceExW(wp, FR_PRIVATE, 0);
    free(wp);
    return 0;
}

LOOM_WIN_API int64_t loom_apple_file_size(const char *path) {
    if (!path || !*path) return -1;
    wchar_t *wp = win_u8_to_w(path);
    if (!wp) return -1;
    WIN32_FILE_ATTRIBUTE_DATA fad;
    int64_t sz = -1;
    if (GetFileAttributesExW(wp, GetFileExInfoStandard, &fad) && !(fad.dwFileAttributes & FILE_ATTRIBUTE_DIRECTORY)) {
        sz = (int64_t)(((uint64_t)fad.nFileSizeHigh << 32) | fad.nFileSizeLow);
    }
    free(wp);
    return sz;
}

LOOM_WIN_API int32_t loom_apple_remove_file(const char *path) {
    if (!path || !*path) return -1;
    wchar_t *wp = win_u8_to_w(path);
    if (!wp) return -1;
    BOOL ok = DeleteFileW(wp);
    free(wp);
    return ok ? 0 : -1;
}

LOOM_WIN_API int32_t loom_apple_sha256_file(const char *path, uint8_t **out, int32_t *len) {
    if (out) *out = NULL;
    if (len) *len = 0;
    if (!path || !*path) return -1;
    wchar_t *wp = win_u8_to_w(path);
    if (!wp) return -1;
    HANDLE hf = CreateFileW(wp, GENERIC_READ, FILE_SHARE_READ, NULL, OPEN_EXISTING, FILE_ATTRIBUTE_NORMAL, NULL);
    free(wp);
    if (hf == INVALID_HANDLE_VALUE) return -1;

    BCRYPT_ALG_HANDLE hAlg = NULL;
    BCRYPT_HASH_HANDLE hHash = NULL;
    int rc = -1;
    if (BCryptOpenAlgorithmProvider(&hAlg, BCRYPT_SHA256_ALGORITHM, NULL, 0) == 0) {
        if (BCryptCreateHash(hAlg, &hHash, NULL, 0, NULL, 0, 0) == 0) {
            uint8_t buf[32768];
            DWORD rd = 0;
            int ok = 1;
            while (ReadFile(hf, buf, sizeof(buf), &rd, NULL) && rd > 0) {
                if (BCryptHashData(hHash, buf, rd, 0) != 0) { ok = 0; break; }
            }
            uint8_t dig[32];
            if (ok && BCryptFinishHash(hHash, dig, 32, 0) == 0) {
                char hx[65];
                win_hex_lower(dig, 32, hx);
                win_set_out_str(hx, out, len);
                rc = 0;
            }
            BCryptDestroyHash(hHash);
        }
        BCryptCloseAlgorithmProvider(hAlg, 0);
    }
    CloseHandle(hf);
    return rc;
}

LOOM_WIN_API int32_t loom_apple_download_font_file(const char *url, const char *dest, const char *sha) {
    if (!url || !dest) return -1;
    wchar_t *wurl = win_u8_to_w(url);
    wchar_t *wdest = win_u8_to_w(dest);
    if (!wurl || !wdest) { free(wurl); free(wdest); return -1; }

    size_t tlen = wcslen(wdest) + 8;
    wchar_t *wtmp = (wchar_t *)malloc(tlen * sizeof(wchar_t));
    _snwprintf(wtmp, tlen, L"%ls.tmp", wdest);

    URL_COMPONENTS uc;
    memset(&uc, 0, sizeof(uc));
    uc.dwStructSize = sizeof(uc);
    wchar_t host[256] = {0}, path[2048] = {0};
    uc.lpszHostName = host; uc.dwHostNameLength = 256;
    uc.lpszUrlPath = path; uc.dwUrlPathLength = 2048;

    int ok = 0;
    if (WinHttpCrackUrl(wurl, 0, 0, &uc)) {
        HINTERNET hSess = WinHttpOpen(L"Loom/1.0", WINHTTP_ACCESS_TYPE_AUTOMATIC_PROXY, NULL, NULL, 0);
        if (hSess) {
            HINTERNET hConn = WinHttpConnect(hSess, host, uc.nPort, 0);
            if (hConn) {
                DWORD flags = (uc.nScheme == INTERNET_SCHEME_HTTPS) ? WINHTTP_FLAG_SECURE : 0;
                HINTERNET hReq = WinHttpOpenRequest(hConn, L"GET", path[0] ? path : L"/", NULL, NULL, NULL, flags);
                if (hReq) {
                    if (WinHttpSendRequest(hReq, NULL, 0, NULL, 0, 0, 0) && WinHttpReceiveResponse(hReq, NULL)) {
                        DWORD sc = 0, scSz = sizeof(sc);
                        if (WinHttpQueryHeaders(hReq, WINHTTP_QUERY_STATUS_CODE | WINHTTP_QUERY_FLAG_NUMBER, NULL, &sc, &scSz, NULL) && sc == 200) {
                            HANDLE hf = CreateFileW(wtmp, GENERIC_WRITE, 0, NULL, CREATE_ALWAYS, FILE_ATTRIBUTE_NORMAL, NULL);
                            if (hf != INVALID_HANDLE_VALUE) {
                                uint8_t buf[32768];
                                DWORD rd = 0;
                                ok = 1;
                                while (WinHttpReadData(hReq, buf, sizeof(buf), &rd) && rd > 0) {
                                    DWORD wr = 0;
                                    if (!WriteFile(hf, buf, rd, &wr, NULL) || wr != rd) { ok = 0; break; }
                                }
                                CloseHandle(hf);
                            }
                        }
                    }
                    WinHttpCloseHandle(hReq);
                }
                WinHttpCloseHandle(hConn);
            }
            WinHttpCloseHandle(hSess);
        }
    }

    if (ok && sha && sha[0]) {
        char *tmpU8 = win_w_to_u8(wtmp);
        uint8_t *got = NULL; int32_t gotLen = 0;
        if (!tmpU8 || loom_apple_sha256_file(tmpU8, &got, &gotLen) != 0 || !got || _stricmp((const char *)got, sha) != 0) {
            ok = 0;
        }
        free(got); free(tmpU8);
    }
    if (ok) {
        if (!MoveFileExW(wtmp, wdest, MOVEFILE_REPLACE_EXISTING)) ok = 0;
    }
    if (!ok) DeleteFileW(wtmp);
    free(wtmp); free(wurl); free(wdest);
    return ok ? 0 : -1;
}

// ============================================================================
// Redirect-Safe WinHTTP Requests & Streaming SSE (`cf_auth.sdr`)
// ============================================================================

#define MAX_LOOM_HTTP 64
typedef struct { int used; int32_t reqId; HINTERNET hReq; int aborted; } LoomHttpSlot;
static SRWLOCK g_lh_mu = SRWLOCK_INIT;
static LoomHttpSlot g_lh_slots[MAX_LOOM_HTTP];

static void win_http_add_headers_json(HINTERNET hReq, const char *json) {
    if (!json || !*json) return;
    const char *p = json;
    while (*p) {
        const char *k1 = strchr(p, '"'); if (!k1) break;
        const char *k2 = strchr(k1 + 1, '"'); if (!k2) break;
        const char *colon = strchr(k2 + 1, ':'); if (!colon) break;
        const char *v1 = strchr(colon + 1, '"'); if (!v1) break;
        const char *v2 = v1 + 1;
        while (*v2 && !(*v2 == '"' && v2[-1] != '\\')) v2++;
        if (*v2 != '"') break;
        size_t kl = (size_t)(k2 - (k1 + 1)), vl = (size_t)(v2 - (v1 + 1));
        char *line = (char *)malloc(kl + vl + 8);
        if (line) {
            memcpy(line, k1 + 1, kl);
            line[kl] = ':'; line[kl + 1] = ' ';
            memcpy(line + kl + 2, v1 + 1, vl);
            line[kl + 2 + vl] = '\r'; line[kl + 3 + vl] = '\n'; line[kl + 4 + vl] = '\0';
            wchar_t *wl = win_u8_to_w(line);
            if (wl) {
                WinHttpAddRequestHeaders(hReq, wl, (DWORD)-1, WINHTTP_ADDREQ_FLAG_ADD | WINHTTP_ADDREQ_FLAG_REPLACE);
                free(wl);
            }
            free(line);
        }
        p = v2 + 1;
    }
}

LOOM_WIN_API int32_t loom_ios_http_request(
    int32_t reqId, const char *method, const char *url, const char *headersJson,
    const uint8_t *bodyBuf, int32_t bodyLen,
    const char *filePath, int64_t fileOffset, int32_t fileLen,
    int32_t timeoutMs, uint8_t **outBuf, int32_t *outLen
) {
    if (outBuf) *outBuf = NULL;
    if (outLen) *outLen = 0;
    if (!url || !*url) return -1;

    uint8_t *sliceBuf = NULL;
    const uint8_t *sendPtr = bodyBuf;
    DWORD sendLen = bodyLen > 0 ? (DWORD)bodyLen : 0;
    if (filePath && filePath[0] && fileLen > 0) {
        wchar_t *wp = win_u8_to_w(filePath);
        if (wp) {
            HANDLE hf = CreateFileW(wp, GENERIC_READ, FILE_SHARE_READ, NULL, OPEN_EXISTING, FILE_ATTRIBUTE_NORMAL, NULL);
            free(wp);
            if (hf != INVALID_HANDLE_VALUE) {
                LARGE_INTEGER li; li.QuadPart = fileOffset > 0 ? fileOffset : 0;
                SetFilePointerEx(hf, li, NULL, FILE_BEGIN);
                sliceBuf = (uint8_t *)malloc((size_t)fileLen);
                DWORD rd = 0;
                if (sliceBuf && ReadFile(hf, sliceBuf, (DWORD)fileLen, &rd, NULL)) {
                    sendPtr = sliceBuf; sendLen = rd;
                }
                CloseHandle(hf);
            }
        }
    }

    int slot = -1;
    AcquireSRWLockExclusive(&g_lh_mu);
    for (int i = 0; i < MAX_LOOM_HTTP; i++) {
        if (!g_lh_slots[i].used) {
            g_lh_slots[i].used = 1; g_lh_slots[i].reqId = reqId;
            g_lh_slots[i].hReq = NULL; g_lh_slots[i].aborted = 0;
            slot = i; break;
        }
    }
    ReleaseSRWLockExclusive(&g_lh_mu);

    wchar_t *wurl = win_u8_to_w(url);
    wchar_t *wmeth = win_u8_to_w(method && method[0] ? method : "GET");
    URL_COMPONENTS uc; memset(&uc, 0, sizeof(uc)); uc.dwStructSize = sizeof(uc);
    wchar_t host[256] = {0}, path[2048] = {0};
    uc.lpszHostName = host; uc.dwHostNameLength = 256;
    uc.lpszUrlPath = path; uc.dwUrlPathLength = 2048;

    int32_t ret = -1;
    HINTERNET hSess = NULL, hConn = NULL, hReq = NULL;
    if (wurl && WinHttpCrackUrl(wurl, 0, 0, &uc)) {
        hSess = WinHttpOpen(L"Loom/1.0", WINHTTP_ACCESS_TYPE_AUTOMATIC_PROXY, NULL, NULL, 0);
        if (hSess) {
            int to = timeoutMs > 0 ? timeoutMs : 30000;
            WinHttpSetTimeouts(hSess, to, to, to, to);
            hConn = WinHttpConnect(hSess, host, uc.nPort, 0);
            if (hConn) {
                DWORD flags = (uc.nScheme == INTERNET_SCHEME_HTTPS) ? WINHTTP_FLAG_SECURE : 0;
                hReq = WinHttpOpenRequest(hConn, wmeth ? wmeth : L"GET", path[0] ? path : L"/", NULL, NULL, NULL, flags);
                if (hReq) {
                    DWORD noRedir = WINHTTP_OPTION_REDIRECT_POLICY_NEVER;
                    WinHttpSetOption(hReq, WINHTTP_OPTION_REDIRECT_POLICY, &noRedir, sizeof(noRedir));
                    if (slot >= 0) {
                        AcquireSRWLockExclusive(&g_lh_mu);
                        if (g_lh_slots[slot].aborted) { WinHttpCloseHandle(hReq); hReq = NULL; }
                        else g_lh_slots[slot].hReq = hReq;
                        ReleaseSRWLockExclusive(&g_lh_mu);
                    }
                    if (hReq) {
                        win_http_add_headers_json(hReq, headersJson);
                        if (WinHttpSendRequest(hReq, NULL, 0, (LPVOID)(sendLen ? sendPtr : NULL), sendLen, sendLen, 0) &&
                            WinHttpReceiveResponse(hReq, NULL)) {
                            DWORD sc = 0, scSz = sizeof(sc);
                            WinHttpQueryHeaders(hReq, WINHTTP_QUERY_STATUS_CODE | WINHTTP_QUERY_FLAG_NUMBER, NULL, &sc, &scSz, NULL);
                            if (sc == 301 || sc == 302 || sc == 303 || sc == 307 || sc == 308) {
                                ret = -401;
                            } else {
                                ret = (int32_t)sc;
                                uint8_t *buf = NULL; size_t blen = 0, bcap = 0;
                                for (;;) {
                                    DWORD avail = 0;
                                    if (!WinHttpQueryDataAvailable(hReq, &avail) || avail == 0) break;
                                    if (blen + avail + 1 > bcap) {
                                        bcap = (blen + avail + 1) * 2 + 4096;
                                        buf = (uint8_t *)realloc(buf, bcap);
                                        if (!buf) break;
                                    }
                                    DWORD rd = 0;
                                    if (!WinHttpReadData(hReq, buf + blen, avail, &rd) || rd == 0) break;
                                    blen += (size_t)rd;
                                }
                                if (buf) { buf[blen] = 0; if (outBuf) *outBuf = buf; else free(buf); if (outLen) *outLen = (int32_t)blen; }
                            }
                        }
                    }
                }
            }
        }
    }

    int closeReq = (hReq != NULL);
    if (slot >= 0) {
        AcquireSRWLockExclusive(&g_lh_mu);
        if (g_lh_slots[slot].hReq != hReq) closeReq = 0;
        g_lh_slots[slot].used = 0; g_lh_slots[slot].hReq = NULL;
        ReleaseSRWLockExclusive(&g_lh_mu);
    }
    if (closeReq && hReq) WinHttpCloseHandle(hReq);
    if (hConn) WinHttpCloseHandle(hConn);
    if (hSess) WinHttpCloseHandle(hSess);
    free(wurl); free(wmeth); free(sliceBuf);
    return ret;
}

LOOM_WIN_API void loom_ios_http_abort(int32_t reqId) {
    HINTERNET h = NULL;
    AcquireSRWLockExclusive(&g_lh_mu);
    for (int i = 0; i < MAX_LOOM_HTTP; i++) {
        if (g_lh_slots[i].used && g_lh_slots[i].reqId == reqId) {
            g_lh_slots[i].aborted = 1; h = g_lh_slots[i].hReq; g_lh_slots[i].hReq = NULL; break;
        }
    }
    ReleaseSRWLockExclusive(&g_lh_mu);
    if (h) WinHttpCloseHandle(h);
}

LOOM_WIN_API void loom_ios_http_reset_pool(int32_t cancelInFlight) {
    if (!cancelInFlight) return;
    HINTERNET hs[MAX_LOOM_HTTP]; int n = 0;
    AcquireSRWLockExclusive(&g_lh_mu);
    for (int i = 0; i < MAX_LOOM_HTTP; i++) {
        if (g_lh_slots[i].used) {
            g_lh_slots[i].aborted = 1;
            if (g_lh_slots[i].hReq) { hs[n++] = g_lh_slots[i].hReq; g_lh_slots[i].hReq = NULL; }
        }
    }
    ReleaseSRWLockExclusive(&g_lh_mu);
    for (int i = 0; i < n; i++) WinHttpCloseHandle(hs[i]);
}

typedef struct {
    HINTERNET hSess, hConn, hReq;
    int status;
    volatile LONG closed;
} LoomWinSse;

LOOM_WIN_API int64_t loom_ios_sse_open(const char *url, const char *headersJson) {
    if (!url || !*url) return 0;
    wchar_t *wurl = win_u8_to_w(url);
    if (!wurl) return 0;
    URL_COMPONENTS uc; memset(&uc, 0, sizeof(uc)); uc.dwStructSize = sizeof(uc);
    wchar_t host[256] = {0}, path[2048] = {0};
    uc.lpszHostName = host; uc.dwHostNameLength = 256;
    uc.lpszUrlPath = path; uc.dwUrlPathLength = 2048;
    if (!WinHttpCrackUrl(wurl, 0, 0, &uc)) { free(wurl); return 0; }
    free(wurl);

    LoomWinSse *s = (LoomWinSse *)calloc(1, sizeof(LoomWinSse));
    if (!s) return 0;
    s->hSess = WinHttpOpen(L"Loom/1.0", WINHTTP_ACCESS_TYPE_AUTOMATIC_PROXY, NULL, NULL, 0);
    if (!s->hSess) { free(s); return 0; }
    WinHttpSetTimeouts(s->hSess, 10000, 10000, 30000, 15000);
    s->hConn = WinHttpConnect(s->hSess, host, uc.nPort, 0);
    if (!s->hConn) { WinHttpCloseHandle(s->hSess); free(s); return 0; }
    DWORD flags = (uc.nScheme == INTERNET_SCHEME_HTTPS) ? WINHTTP_FLAG_SECURE : 0;
    s->hReq = WinHttpOpenRequest(s->hConn, L"GET", path[0] ? path : L"/", NULL, NULL, NULL, flags);
    if (!s->hReq) { WinHttpCloseHandle(s->hConn); WinHttpCloseHandle(s->hSess); free(s); return 0; }
    DWORD noRedir = WINHTTP_OPTION_REDIRECT_POLICY_NEVER;
    WinHttpSetOption(s->hReq, WINHTTP_OPTION_REDIRECT_POLICY, &noRedir, sizeof(noRedir));
    WinHttpAddRequestHeaders(s->hReq, L"Accept: text/event-stream\r\n", (DWORD)-1, WINHTTP_ADDREQ_FLAG_ADD);
    win_http_add_headers_json(s->hReq, headersJson);
    if (!WinHttpSendRequest(s->hReq, NULL, 0, NULL, 0, 0, 0) || !WinHttpReceiveResponse(s->hReq, NULL)) {
        WinHttpCloseHandle(s->hReq); WinHttpCloseHandle(s->hConn); WinHttpCloseHandle(s->hSess); free(s); return 0;
    }
    DWORD sc = 0, scSz = sizeof(sc);
    WinHttpQueryHeaders(s->hReq, WINHTTP_QUERY_STATUS_CODE | WINHTTP_QUERY_FLAG_NUMBER, NULL, &sc, &scSz, NULL);
    s->status = (int)sc;
    return (int64_t)(uintptr_t)s;
}

LOOM_WIN_API int32_t loom_ios_sse_read(int64_t handle, int32_t timeoutMs, uint8_t **outBuf, int32_t *outLen) {
    if (outBuf) *outBuf = NULL;
    if (outLen) *outLen = 0;
    LoomWinSse *s = (LoomWinSse *)(uintptr_t)handle;
    if (!s || InterlockedCompareExchange(&s->closed, 0, 0) != 0) return -1;
    if (s->status == 301 || s->status == 302 || s->status == 303 || s->status == 307 || s->status == 308) return -401;
    if (s->status < 200 || s->status >= 300) {
        char msg[64]; snprintf(msg, sizeof(msg), "SSE HTTP %d", s->status);
        win_set_out_str(msg, outBuf, outLen);
        return -2;
    }
    if (timeoutMs > 0) WinHttpSetTimeouts(s->hReq, 10000, 10000, 30000, timeoutMs);
    uint8_t buf[4096];
    DWORD rd = 0;
    if (!WinHttpReadData(s->hReq, buf, sizeof(buf), &rd)) {
        DWORD err = GetLastError();
        if (err == ERROR_WINHTTP_TIMEOUT) return 0;
        return -1;
    }
    if (rd == 0) return -1;
    win_set_out_bytes(buf, rd, outBuf, outLen);
    return 1;
}

LOOM_WIN_API void loom_ios_sse_close(int64_t handle) {
    LoomWinSse *s = (LoomWinSse *)(uintptr_t)handle;
    if (!s) return;
    InterlockedExchange(&s->closed, 1);
    if (s->hReq) WinHttpCloseHandle(s->hReq);
    if (s->hConn) WinHttpCloseHandle(s->hConn);
    if (s->hSess) WinHttpCloseHandle(s->hSess);
    free(s);
}

LOOM_WIN_API int64_t loom_ios_stream_open(
    const char *method_c,
    const char *url_c,
    const char *headers_json_c,
    const uint8_t *body_buf,
    int32_t body_len
) {
    (void)method_c; (void)url_c; (void)headers_json_c; (void)body_buf; (void)body_len;
    return 0;
}

LOOM_WIN_API int32_t loom_apple_preview_available(void) { return 0; }
LOOM_WIN_API int32_t loom_apple_preview_mount(
    int32_t gen, int32_t tunnel_port, int32_t target_port,
    const char *path_c, const char *secret_c,
    double x, double y, double w, double h
) {
    (void)gen; (void)tunnel_port; (void)target_port; (void)path_c; (void)secret_c;
    (void)x; (void)y; (void)w; (void)h;
    return -1;
}
LOOM_WIN_API void loom_apple_preview_update_rect(int32_t gen, double x, double y, double w, double h) {
    (void)gen; (void)x; (void)y; (void)w; (void)h;
}
LOOM_WIN_API void loom_apple_preview_navigate(int32_t gen, const char *path_c) { (void)gen; (void)path_c; }
LOOM_WIN_API void loom_apple_preview_nav_action(int32_t gen, const char *action_c) { (void)gen; (void)action_c; }
LOOM_WIN_API void loom_apple_preview_unmount(int32_t gen) { (void)gen; }

// ============================================================================
// Cloudflare Access Cookie Persistence & Navigation Helpers
// ============================================================================

LOOM_WIN_API int32_t loom_ios_cf_cookie_load(const char *apiBase, uint8_t **outBuf, int32_t *outLen) {
    return win_secret_read("cf", apiBase, outBuf, outLen) == 0 ? 1 : 0;
}
LOOM_WIN_API int32_t loom_ios_cf_cookie_save(const char *apiBase, const char *cookieValue) {
    return win_secret_save("cf", apiBase, cookieValue);
}
LOOM_WIN_API void loom_ios_cf_cookie_clear(const char *apiBase) {
    (void)win_secret_delete("cf", apiBase);
}
LOOM_WIN_API int32_t loom_ios_cf_auth_present_v2(
    const char *apiBase, const char *loginUrl, const char *safariHandoffUrl, const char *callbackScheme,
    uint8_t **outBuf, int32_t *outLen
) {
    (void)apiBase; (void)callbackScheme;
    const char *target = (safariHandoffUrl && safariHandoffUrl[0]) ? safariHandoffUrl : loginUrl;
    if (target && target[0]) {
        wchar_t *wu = win_u8_to_w(target);
        if (wu) { ShellExecuteW(NULL, L"open", wu, NULL, NULL, SW_SHOWNORMAL); free(wu); }
    }
    win_set_out_str("cf_auth_browser_opened", outBuf, outLen);
    return -1;
}
LOOM_WIN_API int32_t loom_ios_cf_classify_nav_url(const char *url) {
    if (!url) return 0;
    if (strncmp(url, "https://", 8) == 0 || strncmp(url, "http://", 7) == 0) return 1;
    return 0;
}
LOOM_WIN_API int32_t loom_ios_cf_build_safari_ua_suffix(const char *sysVer, uint8_t **outBuf, int32_t *outLen) {
    (void)sysVer;
    win_set_out_str("LoomDesktop/1.0", outBuf, outLen);
    return 0;
}

// ============================================================================
// Native WinHTTP WebSocket (Signaling Rendezvous + Encrypted Relay)
// ============================================================================

typedef struct {
    HINTERNET hSess, hConn, hWs;
    volatile LONG closed;
} LoomWinWs;

static LoomWinWs *win_ws_connect(const char *url, int32_t timeoutMs, uint8_t **outErr, int32_t *outErrLen) {
    if (!url || !*url) { win_set_out_str("empty ws url", outErr, outErrLen); return NULL; }
    // WinHttpCrackUrl expects http/https schemes; normalize ws:// -> http://, wss:// -> https://
    int secure = 0;
    const char *rest = url;
    if (strncmp(url, "wss://", 6) == 0) { secure = 1; rest = url + 6; }
    else if (strncmp(url, "ws://", 5) == 0) { secure = 0; rest = url + 5; }
    else if (strncmp(url, "https://", 8) == 0) { secure = 1; rest = url + 8; }
    else if (strncmp(url, "http://", 7) == 0) { secure = 0; rest = url + 7; }

    size_t nlen = strlen(rest) + 16;
    char *norm = (char *)malloc(nlen);
    if (!norm) return NULL;
    snprintf(norm, nlen, "%s://%s", secure ? "https" : "http", rest);
    wchar_t *wurl = win_u8_to_w(norm);
    free(norm);
    if (!wurl) return NULL;

    URL_COMPONENTS uc; memset(&uc, 0, sizeof(uc)); uc.dwStructSize = sizeof(uc);
    wchar_t host[256] = {0}, path[2048] = {0};
    uc.lpszHostName = host; uc.dwHostNameLength = 256;
    uc.lpszUrlPath = path; uc.dwUrlPathLength = 2048;
    if (!WinHttpCrackUrl(wurl, 0, 0, &uc)) {
        free(wurl); win_set_out_str("invalid ws url", outErr, outErrLen); return NULL;
    }
    free(wurl);

    HINTERNET hSess = WinHttpOpen(L"Loom/1.0", WINHTTP_ACCESS_TYPE_AUTOMATIC_PROXY, NULL, NULL, 0);
    if (!hSess) { win_set_out_str("WinHttpOpen failed", outErr, outErrLen); return NULL; }
    int to = timeoutMs > 0 ? timeoutMs : 8000;
    WinHttpSetTimeouts(hSess, to, to, to, to);
    HINTERNET hConn = WinHttpConnect(hSess, host, uc.nPort, 0);
    if (!hConn) { WinHttpCloseHandle(hSess); win_set_out_str("WinHttpConnect failed", outErr, outErrLen); return NULL; }
    DWORD flags = secure ? WINHTTP_FLAG_SECURE : 0;
    HINTERNET hReq = WinHttpOpenRequest(hConn, L"GET", path[0] ? path : L"/", NULL, NULL, NULL, flags);
    if (!hReq) { WinHttpCloseHandle(hConn); WinHttpCloseHandle(hSess); win_set_out_str("WinHttpOpenRequest failed", outErr, outErrLen); return NULL; }

    WinHttpSetOption(hReq, WINHTTP_OPTION_UPGRADE_TO_WEB_SOCKET, NULL, 0);
    if (!WinHttpSendRequest(hReq, NULL, 0, NULL, 0, 0, 0) || !WinHttpReceiveResponse(hReq, NULL)) {
        DWORD e = GetLastError();
        char msg[64]; snprintf(msg, sizeof(msg), "ws handshake failed (err=%lu)", (unsigned long)e);
        win_set_out_str(msg, outErr, outErrLen);
        WinHttpCloseHandle(hReq); WinHttpCloseHandle(hConn); WinHttpCloseHandle(hSess);
        return NULL;
    }
    HINTERNET hWs = WinHttpWebSocketCompleteUpgrade(hReq, 0);
    WinHttpCloseHandle(hReq);
    if (!hWs) {
        DWORD e = GetLastError();
        char msg[64]; snprintf(msg, sizeof(msg), "ws upgrade failed (err=%lu)", (unsigned long)e);
        win_set_out_str(msg, outErr, outErrLen);
        WinHttpCloseHandle(hConn); WinHttpCloseHandle(hSess);
        return NULL;
    }

    LoomWinWs *ws = (LoomWinWs *)calloc(1, sizeof(LoomWinWs));
    ws->hSess = hSess; ws->hConn = hConn; ws->hWs = hWs;
    return ws;
}

static void win_ws_destroy(LoomWinWs *ws) {
    if (!ws) return;
    InterlockedExchange(&ws->closed, 1);
    if (ws->hWs) { WinHttpWebSocketClose(ws->hWs, WINHTTP_WEB_SOCKET_SUCCESS_CLOSE_STATUS, NULL, 0); WinHttpCloseHandle(ws->hWs); }
    if (ws->hConn) WinHttpCloseHandle(ws->hConn);
    if (ws->hSess) WinHttpCloseHandle(ws->hSess);
    free(ws);
}

LOOM_WIN_API int64_t loom_rendezvous_open(const char *url) {
    LoomWinWs *ws = win_ws_connect(url, 8000, NULL, NULL);
    return (int64_t)(uintptr_t)ws;
}

LOOM_WIN_API int32_t loom_rendezvous_step(int64_t handle, const char *raw, uint8_t **outBuf, int32_t *outLen) {
    if (outBuf) *outBuf = NULL;
    if (outLen) *outLen = 0;
    LoomWinWs *ws = (LoomWinWs *)(uintptr_t)handle;
    if (!ws || !ws->hWs || InterlockedCompareExchange(&ws->closed, 0, 0) != 0) return -3;
    if (raw && raw[0]) {
        DWORD rc = WinHttpWebSocketSend(ws->hWs, WINHTTP_WEB_SOCKET_UTF8_MESSAGE_BUFFER_TYPE, (PVOID)raw, (DWORD)strlen(raw));
        if (rc != NO_ERROR) {
            char msg[64]; snprintf(msg, sizeof(msg), "send err=%lu", (unsigned long)rc);
            win_set_out_str(msg, outBuf, outLen);
            return -4;
        }
    }
    uint8_t *acc = NULL; size_t len = 0, cap = 0;
    for (;;) {
        uint8_t chunk[8192];
        DWORD rd = 0;
        WINHTTP_WEB_SOCKET_BUFFER_TYPE btype;
        DWORD rc = WinHttpWebSocketReceive(ws->hWs, chunk, sizeof(chunk), &rd, &btype);
        if (rc != NO_ERROR) {
            free(acc);
            if (rc == ERROR_WINHTTP_TIMEOUT) { win_set_out_str("timeout", outBuf, outLen); return -2; }
            char msg[64]; snprintf(msg, sizeof(msg), "recv err=%lu", (unsigned long)rc);
            win_set_out_str(msg, outBuf, outLen);
            return -4;
        }
        if (btype == WINHTTP_WEB_SOCKET_CLOSE_BUFFER_TYPE) { free(acc); return -4; }
        if (len + rd + 1 > cap) {
            cap = (len + rd + 1) * 2 + 1024;
            acc = (uint8_t *)realloc(acc, cap);
            if (!acc) return -4;
        }
        if (rd > 0) { memcpy(acc + len, chunk, rd); len += rd; }
        if (btype == WINHTTP_WEB_SOCKET_UTF8_MESSAGE_BUFFER_TYPE || btype == WINHTTP_WEB_SOCKET_BINARY_MESSAGE_BUFFER_TYPE) break;
    }
    if (acc) { acc[len] = 0; if (outBuf) *outBuf = acc; else free(acc); if (outLen) *outLen = (int32_t)len; }
    return 0;
}

LOOM_WIN_API void loom_rendezvous_close(int64_t handle) {
    win_ws_destroy((LoomWinWs *)(uintptr_t)handle);
}

LOOM_WIN_API int64_t loom_relay_ws_open_ex(const char *url, int32_t timeoutMs, uint8_t **outErr, int32_t *outErrLen) {
    LoomWinWs *ws = win_ws_connect(url, timeoutMs > 0 ? timeoutMs : 6000, outErr, outErrLen);
    return (int64_t)(uintptr_t)ws;
}

LOOM_WIN_API int32_t loom_relay_ws_send(int64_t handle, int32_t isBinary, const uint8_t *buf, int32_t len) {
    LoomWinWs *ws = (LoomWinWs *)(uintptr_t)handle;
    if (!ws || !ws->hWs || InterlockedCompareExchange(&ws->closed, 0, 0) != 0) return -1;
    WINHTTP_WEB_SOCKET_BUFFER_TYPE bt = isBinary ? WINHTTP_WEB_SOCKET_BINARY_MESSAGE_BUFFER_TYPE : WINHTTP_WEB_SOCKET_UTF8_MESSAGE_BUFFER_TYPE;
    DWORD rc = WinHttpWebSocketSend(ws->hWs, bt, (PVOID)buf, len > 0 ? (DWORD)len : 0);
    return rc == NO_ERROR ? 0 : -1;
}

LOOM_WIN_API int32_t loom_relay_ws_recv(int64_t handle, int32_t timeoutMs, int32_t *outKind, uint8_t **outBuf, int32_t *outLen) {
    if (outKind) *outKind = 0;
    if (outBuf) *outBuf = NULL;
    if (outLen) *outLen = 0;
    LoomWinWs *ws = (LoomWinWs *)(uintptr_t)handle;
    if (!ws || !ws->hWs || InterlockedCompareExchange(&ws->closed, 0, 0) != 0) return -1;
    if (timeoutMs > 0) WinHttpSetTimeouts(ws->hWs, 8000, 8000, 8000, timeoutMs);

    uint8_t *acc = NULL; size_t len = 0, cap = 0;
    int kind = 0;
    for (;;) {
        uint8_t chunk[8192];
        DWORD rd = 0;
        WINHTTP_WEB_SOCKET_BUFFER_TYPE btype;
        DWORD rc = WinHttpWebSocketReceive(ws->hWs, chunk, sizeof(chunk), &rd, &btype);
        if (rc != NO_ERROR) {
            free(acc);
            if (rc == ERROR_WINHTTP_TIMEOUT) return 0;
            return -1;
        }
        if (btype == WINHTTP_WEB_SOCKET_CLOSE_BUFFER_TYPE) {
            free(acc);
            if (outKind) *outKind = 3;
            return 1;
        }
        if (len + rd + 1 > cap) {
            cap = (len + rd + 1) * 2 + 1024;
            acc = (uint8_t *)realloc(acc, cap);
            if (!acc) return -1;
        }
        if (rd > 0) { memcpy(acc + len, chunk, rd); len += rd; }
        if (btype == WINHTTP_WEB_SOCKET_UTF8_MESSAGE_BUFFER_TYPE) { kind = 1; break; }
        if (btype == WINHTTP_WEB_SOCKET_BINARY_MESSAGE_BUFFER_TYPE) { kind = 2; break; }
    }
    if (outKind) *outKind = kind;
    if (acc) { acc[len] = 0; if (outBuf) *outBuf = acc; else free(acc); if (outLen) *outLen = (int32_t)len; }
    return 1;
}

LOOM_WIN_API void loom_relay_ws_close(int64_t handle) {
    win_ws_destroy((LoomWinWs *)(uintptr_t)handle);
}

// ============================================================================
// Network Path Monitor (IP Helper `GetAdaptersAddresses`)
// ============================================================================

static SRWLOCK g_net_mu = SRWLOCK_INIT;
static CONDITION_VARIABLE g_net_cv = CONDITION_VARIABLE_INIT;
static int64_t g_net_gen = 0;
static char g_net_snap[512] = "{\"generation\":1,\"satisfied\":true,\"interfaceKind\":\"wifi\",\"interfaceSig\":\"win\",\"isExpensive\":false,\"isConstrained\":false}";

static void win_net_probe_locked(void) {
    win_ensure_wsa();
    int sat = 0;
    const char *kind = "other";
    char sig[128] = "none";
    ULONG bufLen = 16384;
    PIP_ADAPTER_ADDRESSES addrs = (PIP_ADAPTER_ADDRESSES)malloc(bufLen);
    if (addrs && GetAdaptersAddresses(AF_UNSPEC, GAA_FLAG_SKIP_ANYCAST | GAA_FLAG_SKIP_MULTICAST, NULL, addrs, &bufLen) == NO_ERROR) {
        for (PIP_ADAPTER_ADDRESSES aa = addrs; aa; aa = aa->Next) {
            if (aa->OperStatus != IfOperStatusUp || aa->IfType == IF_TYPE_SOFTWARE_LOOPBACK) continue;
            if (!aa->FirstUnicastAddress) continue;
            sat = 1;
            if (aa->IfType == IF_TYPE_IEEE80211) kind = "wifi";
            else if (aa->IfType == IF_TYPE_ETHERNET_CSMACD) kind = "wired";
            else if (aa->IfType == IF_TYPE_WWANPP || aa->IfType == IF_TYPE_WWANPP2) kind = "cellular";
            else kind = "other";
            snprintf(sig, sizeof(sig), "if%lu-%lu", (unsigned long)aa->IfIndex, (unsigned long)aa->IfType);
            if (strcmp(kind, "wired") == 0 || strcmp(kind, "wifi") == 0) break;
        }
    }
    free(addrs);
    g_net_gen++;
    snprintf(g_net_snap, sizeof(g_net_snap),
             "{\"generation\":%lld,\"satisfied\":%s,\"interfaceKind\":\"%s\",\"interfaceSig\":\"%s\",\"isExpensive\":false,\"isConstrained\":false}",
             (long long)g_net_gen, sat ? "true" : "false", kind, sig);
    WakeAllConditionVariable(&g_net_cv);
}

LOOM_WIN_API int32_t loom_net_monitor_start(void) {
    AcquireSRWLockExclusive(&g_net_mu);
    if (g_net_gen == 0) win_net_probe_locked();
    ReleaseSRWLockExclusive(&g_net_mu);
    return 0;
}

LOOM_WIN_API int32_t loom_net_monitor_refresh(void) {
    AcquireSRWLockExclusive(&g_net_mu);
    win_net_probe_locked();
    ReleaseSRWLockExclusive(&g_net_mu);
    return 0;
}

LOOM_WIN_API void loom_net_monitor_stop(void) {
    WakeAllConditionVariable(&g_net_cv);
}

LOOM_WIN_API int32_t loom_net_monitor_snapshot(uint8_t **outBuf, int32_t *outLen) {
    AcquireSRWLockShared(&g_net_mu);
    win_set_out_str(g_net_snap, outBuf, outLen);
    ReleaseSRWLockShared(&g_net_mu);
    return 0;
}

LOOM_WIN_API int32_t loom_net_monitor_wait(int64_t lastGen, int32_t timeoutMs) {
    AcquireSRWLockExclusive(&g_net_mu);
    if (g_net_gen > lastGen) { ReleaseSRWLockExclusive(&g_net_mu); return 1; }
    DWORD ms = timeoutMs > 0 ? (DWORD)timeoutMs : 0;
    SleepConditionVariableSRW(&g_net_cv, &g_net_mu, ms, 0);
    int updated = (g_net_gen > lastGen) ? 1 : 0;
    ReleaseSRWLockExclusive(&g_net_mu);
    return updated;
}

// ============================================================================
// LAN mDNS Browser Stub/Lifecycle (`_loom._tcp.local.`)
// ============================================================================

static SRWLOCK g_mdns_mu = SRWLOCK_INIT;
static CONDITION_VARIABLE g_mdns_cv = CONDITION_VARIABLE_INIT;
static int64_t g_mdns_gen = 1;
static volatile LONG g_mdns_running = 0;

LOOM_WIN_API int32_t loom_mdns_browser_start(void) {
    InterlockedExchange(&g_mdns_running, 1);
    return 0;
}
LOOM_WIN_API int32_t loom_mdns_browser_refresh(int32_t clearCache) {
    (void)clearCache;
    AcquireSRWLockExclusive(&g_mdns_mu);
    g_mdns_gen++;
    WakeAllConditionVariable(&g_mdns_cv);
    ReleaseSRWLockExclusive(&g_mdns_mu);
    return 0;
}
LOOM_WIN_API void loom_mdns_browser_pause(void) {
    InterlockedExchange(&g_mdns_running, 0);
    WakeAllConditionVariable(&g_mdns_cv);
}
LOOM_WIN_API void loom_mdns_browser_stop(void) {
    InterlockedExchange(&g_mdns_running, 0);
    WakeAllConditionVariable(&g_mdns_cv);
}
LOOM_WIN_API int32_t loom_mdns_browser_snapshot(uint8_t **outBuf, int32_t *outLen) {
    char buf[128];
    AcquireSRWLockShared(&g_mdns_mu);
    snprintf(buf, sizeof(buf), "{\"generation\":%lld,\"peers\":[]}", (long long)g_mdns_gen);
    ReleaseSRWLockShared(&g_mdns_mu);
    win_set_out_str(buf, outBuf, outLen);
    return 0;
}
LOOM_WIN_API int32_t loom_mdns_browser_wait(int64_t lastGen, int32_t timeoutMs) {
    if (InterlockedCompareExchange(&g_mdns_running, 0, 0) == 0) return -1;
    AcquireSRWLockExclusive(&g_mdns_mu);
    if (g_mdns_gen > lastGen) { ReleaseSRWLockExclusive(&g_mdns_mu); return 1; }
    DWORD ms = timeoutMs > 0 ? (DWORD)timeoutMs : 0;
    SleepConditionVariableSRW(&g_mdns_cv, &g_mdns_mu, ms, 0);
    int rc = (InterlockedCompareExchange(&g_mdns_running, 0, 0) == 0) ? -1 : ((g_mdns_gen > lastGen) ? 1 : 0);
    ReleaseSRWLockExclusive(&g_mdns_mu);
    return rc;
}

LOOM_WIN_API int32_t loom_apple_biometric_available(void) {
    return 0;
}

LOOM_WIN_API int32_t loom_apple_biometric_auth(int32_t req_id, const char *reason_c) {
    (void)req_id;
    (void)reason_c;
    return -1;
}

// ============================================================================
// Desktop Local Server Autostart & Detached Launch Glue (Windows)
// ============================================================================

LOOM_WIN_API int32_t loom_win_autostart_set(const char *name_c, const char *cmd_c) {
    if (!name_c || !*name_c || !cmd_c || !*cmd_c) return -1;
    HKEY hKey = NULL;
    LSTATUS st = RegCreateKeyExW(
        HKEY_CURRENT_USER,
        L"Software\\Microsoft\\Windows\\CurrentVersion\\Run",
        0, NULL, 0, KEY_WRITE, NULL, &hKey, NULL
    );
    if (st != ERROR_SUCCESS) return (int32_t)st;
    wchar_t *wname = win_u8_to_w(name_c);
    wchar_t *wcmd = win_u8_to_w(cmd_c);
    int32_t rc = -1;
    if (wname && wcmd) {
        DWORD bytes = (DWORD)((wcslen(wcmd) + 1) * sizeof(wchar_t));
        st = RegSetValueExW(hKey, wname, 0, REG_SZ, (const BYTE *)wcmd, bytes);
        rc = (st == ERROR_SUCCESS) ? 0 : (int32_t)st;
    }
    free(wname);
    free(wcmd);
    RegCloseKey(hKey);
    return rc;
}

LOOM_WIN_API int32_t loom_win_spawn_detached(
    const char *exe_c, const char *args_c, const char *workdir_c, const char *log_c
) {
    if (!exe_c || !*exe_c) return -1;
    wchar_t *wexe = win_u8_to_w(exe_c);
    if (!wexe) return -1;
    size_t clen = strlen(exe_c) + (args_c ? strlen(args_c) : 0) + 8;
    char *cmd_u8 = (char *)malloc(clen);
    if (!cmd_u8) { free(wexe); return -1; }
    if (args_c && *args_c) snprintf(cmd_u8, clen, "\"%s\" %s", exe_c, args_c);
    else snprintf(cmd_u8, clen, "\"%s\"", exe_c);
    wchar_t *wcmd = win_u8_to_w(cmd_u8);
    free(cmd_u8);
    wchar_t *wwd = (workdir_c && *workdir_c) ? win_u8_to_w(workdir_c) : NULL;
    wchar_t *wlog = (log_c && *log_c) ? win_u8_to_w(log_c) : NULL;
    if (!wcmd) { free(wexe); free(wwd); free(wlog); return -1; }

    SECURITY_ATTRIBUTES sa;
    memset(&sa, 0, sizeof(sa));
    sa.nLength = sizeof(sa);
    sa.bInheritHandle = TRUE;
    HANDLE hLog = INVALID_HANDLE_VALUE;
    if (wlog) {
        hLog = CreateFileW(
            wlog, FILE_APPEND_DATA, FILE_SHARE_READ | FILE_SHARE_WRITE,
            &sa, OPEN_ALWAYS, FILE_ATTRIBUTE_NORMAL, NULL
        );
    }

    STARTUPINFOW si;
    PROCESS_INFORMATION pi;
    memset(&si, 0, sizeof(si));
    memset(&pi, 0, sizeof(pi));
    si.cb = sizeof(si);
    if (hLog != INVALID_HANDLE_VALUE) {
        si.dwFlags = STARTF_USESTDHANDLES;
        si.hStdInput = GetStdHandle(STD_INPUT_HANDLE);
        si.hStdOutput = hLog;
        si.hStdError = hLog;
    }

    DWORD flags = DETACHED_PROCESS | CREATE_NEW_PROCESS_GROUP | CREATE_NO_WINDOW;
    BOOL ok = CreateProcessW(wexe, wcmd, NULL, NULL, hLog != INVALID_HANDLE_VALUE, flags, NULL, wwd, &si, &pi);
    int32_t rc = ok ? 0 : (int32_t)GetLastError();
    if (ok) {
        CloseHandle(pi.hThread);
        CloseHandle(pi.hProcess);
    }
    if (hLog != INVALID_HANDLE_VALUE) CloseHandle(hLog);
    free(wexe);
    free(wcmd);
    free(wwd);
    free(wlog);
    return rc;
}
