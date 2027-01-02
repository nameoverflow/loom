// Loom Native Windows Platform Helper (`windows/native/loom_win_helper.c`)
//
// Minimal Win32 / Credential Manager / DPAPI / IP Helper / Font / Process glue only.
// Zero HTTP, zero SSE, zero WebSocket, zero gunzip — all networking and decompression
// run in pure Sidra (`net.sdr`, `transport/pure_http.sdr`, `compress.sdr`).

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
#include <wincred.h>
#include <wincrypt.h>
#include <bcrypt.h>
#include <iphlpapi.h>
#include <shellapi.h>
#include <commdlg.h>
#include <objbase.h>
#include <wincodec.h>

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

LOOM_WIN_API void loom_win_free(void *ptr) {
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
// Preferences, System Locale, Timezone, Window Activation & File Ops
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

// ============================================================================
// Font Cache, Registration & File Helpers
// ============================================================================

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

// ============================================================================
// Image Pasteboard (PNG + CF_DIB via WIC) & Save File Dialog (`GetSaveFileNameW`)
// ============================================================================

LOOM_WIN_API int32_t loom_win_copy_image_to_pasteboard(const char *path_c) {
    if (!path_c || !*path_c) return -1;
    wchar_t *wp = win_u8_to_w(path_c);
    if (!wp) return -1;

    HANDLE hf = CreateFileW(wp, GENERIC_READ, FILE_SHARE_READ, NULL, OPEN_EXISTING, FILE_ATTRIBUTE_NORMAL, NULL);
    if (hf == INVALID_HANDLE_VALUE) { free(wp); return -1; }
    LARGE_INTEGER fsz;
    if (!GetFileSizeEx(hf, &fsz) || fsz.QuadPart <= 8 || fsz.QuadPart > 64 * 1024 * 1024) {
        CloseHandle(hf);
        free(wp);
        return -1;
    }
    DWORD sz = (DWORD)fsz.QuadPart;
    uint8_t *png = (uint8_t *)malloc(sz);
    DWORD rd = 0;
    BOOL okRead = png && ReadFile(hf, png, sz, &rd, NULL) && rd == sz;
    CloseHandle(hf);
    if (!okRead) { free(png); free(wp); return -1; }

    // Decode to bottom-up 32bpp BGRA CF_DIB via WIC for universal legacy Win32 app compatibility.
    HGLOBAL hDib = NULL;
    HRESULT hrCom = CoInitializeEx(NULL, COINIT_APARTMENTTHREADED);
    IWICImagingFactory *wic = NULL;
    if (SUCCEEDED(CoCreateInstance(&CLSID_WICImagingFactory, NULL, CLSCTX_INPROC_SERVER, &IID_IWICImagingFactory, (void **)&wic)) && wic) {
        IWICBitmapDecoder *dec = NULL;
        if (SUCCEEDED(wic->lpVtbl->CreateDecoderFromFilename(wic, wp, NULL, GENERIC_READ, WICDecodeMetadataCacheOnLoad, &dec)) && dec) {
            IWICBitmapFrameDecode *frame = NULL;
            if (SUCCEEDED(dec->lpVtbl->GetFrame(dec, 0, &frame)) && frame) {
                IWICFormatConverter *conv = NULL;
                if (SUCCEEDED(wic->lpVtbl->CreateFormatConverter(wic, &conv)) && conv) {
                    if (SUCCEEDED(conv->lpVtbl->Initialize(conv, (IWICBitmapSource *)frame, &GUID_WICPixelFormat32bppBGRA, WICBitmapDitherTypeNone, NULL, 0.0, WICBitmapPaletteTypeCustom))) {
                        UINT w = 0, h = 0;
                        if (SUCCEEDED(conv->lpVtbl->GetSize(conv, &w, &h)) && w > 0 && h > 0 && w <= 16384 && h <= 16384) {
                            UINT stride = w * 4;
                            SIZE_T pxBytes = (SIZE_T)stride * (SIZE_T)h;
                            uint8_t *topDown = (uint8_t *)malloc(pxBytes);
                            if (topDown) {
                                if (SUCCEEDED(conv->lpVtbl->CopyPixels(conv, NULL, stride, (UINT)pxBytes, topDown))) {
                                    SIZE_T total = sizeof(BITMAPINFOHEADER) + pxBytes;
                                    hDib = GlobalAlloc(GMEM_MOVEABLE, total);
                                    if (hDib) {
                                        uint8_t *dst = (uint8_t *)GlobalLock(hDib);
                                        if (dst) {
                                            BITMAPINFOHEADER *bi = (BITMAPINFOHEADER *)dst;
                                            memset(bi, 0, sizeof(*bi));
                                            bi->biSize = sizeof(BITMAPINFOHEADER);
                                            bi->biWidth = (LONG)w;
                                            bi->biHeight = (LONG)h; // positive = bottom-up DIB
                                            bi->biPlanes = 1;
                                            bi->biBitCount = 32;
                                            bi->biCompression = BI_RGB;
                                            bi->biSizeImage = (DWORD)pxBytes;
                                            uint8_t *dibPx = dst + sizeof(BITMAPINFOHEADER);
                                            for (UINT y = 0; y < h; y++) {
                                                memcpy(dibPx + (SIZE_T)y * stride, topDown + (SIZE_T)(h - 1 - y) * stride, stride);
                                            }
                                            GlobalUnlock(hDib);
                                        } else {
                                            GlobalFree(hDib);
                                            hDib = NULL;
                                        }
                                    }
                                }
                                free(topDown);
                            }
                        }
                    }
                    conv->lpVtbl->Release(conv);
                }
                frame->lpVtbl->Release(frame);
            }
            dec->lpVtbl->Release(dec);
        }
        wic->lpVtbl->Release(wic);
    }
    if (SUCCEEDED(hrCom)) CoUninitialize();
    free(wp);

    HGLOBAL hPng = GlobalAlloc(GMEM_MOVEABLE, sz);
    if (hPng) {
        void *dst = GlobalLock(hPng);
        if (dst) { memcpy(dst, png, sz); GlobalUnlock(hPng); }
        else { GlobalFree(hPng); hPng = NULL; }
    }
    free(png);

    int32_t rc = -1;
    if (OpenClipboard(NULL)) {
        EmptyClipboard();
        UINT pngFmt = RegisterClipboardFormatW(L"PNG");
        int placed = 0;
        if (pngFmt && hPng && SetClipboardData(pngFmt, hPng)) { hPng = NULL; placed = 1; }
        if (hDib && SetClipboardData(CF_DIB, hDib)) { hDib = NULL; placed = 1; }
        CloseClipboard();
        if (placed) rc = 0;
    }
    if (hPng) GlobalFree(hPng);
    if (hDib) GlobalFree(hDib);
    return rc;
}

LOOM_WIN_API int32_t loom_win_save_file_dialog(const char *src_path_c, const char *suggested_name_c) {
    if (!src_path_c || !*src_path_c) return -1;
    wchar_t *wsrc = win_u8_to_w(src_path_c);
    if (!wsrc) return -1;

    wchar_t fileBuf[MAX_PATH];
    memset(fileBuf, 0, sizeof(fileBuf));
    if (suggested_name_c && *suggested_name_c) {
        wchar_t *wsug = win_u8_to_w(suggested_name_c);
        if (wsug) {
            wcsncpy(fileBuf, wsug, MAX_PATH - 1);
            fileBuf[MAX_PATH - 1] = L'\0';
            free(wsug);
        }
    }
    if (fileBuf[0] == L'\0') wcscpy(fileBuf, L"loom-quote.png");

    OPENFILENAMEW ofn;
    memset(&ofn, 0, sizeof(ofn));
    ofn.lStructSize = sizeof(ofn);
    ofn.lpstrFilter = L"PNG Image (*.png)\0*.png\0All Files (*.*)\0*.*\0";
    ofn.lpstrFile = fileBuf;
    ofn.nMaxFile = MAX_PATH;
    ofn.lpstrDefExt = L"png";
    ofn.Flags = OFN_OVERWRITEPROMPT | OFN_PATHMUSTEXIST | OFN_NOCHANGEDIR;

    int32_t rc = -1;
    if (GetSaveFileNameW(&ofn)) {
        rc = CopyFileW(wsrc, fileBuf, FALSE) ? 0 : -1;
    } else {
        rc = (CommDlgExtendedError() == 0) ? 1 : -1; // 1 == user cancelled
    }
    free(wsrc);
    return rc;
}
