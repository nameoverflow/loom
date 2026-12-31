// Cross-platform exclusive directory locking, no-clobber atomic file publication,
// and exclusive streaming file sinks for Loom `private_store`.

#include <errno.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

int32_t sdr_ps_last_errno(void) {
    return (int32_t)errno;
}

#if defined(_WIN32)
int32_t sdr_ps_set_cloexec(int32_t fd) {
    (void)fd;
    return 0;
}

int32_t sdr_ps_get_cloexec(int32_t fd) {
    (void)fd;
    return 1;
}
#endif

#if defined(_WIN32)
#ifndef WIN32_LEAN_AND_MEAN
#define WIN32_LEAN_AND_MEAN
#endif
#include <windows.h>

static wchar_t *ps_utf8_to_wide(const char *s) {
    if (!s) return NULL;
    int need = MultiByteToWideChar(CP_UTF8, 0, s, -1, NULL, 0);
    if (need <= 0) return NULL;
    wchar_t *w = (wchar_t *)malloc((size_t)need * sizeof(wchar_t));
    if (!w) return NULL;
    if (MultiByteToWideChar(CP_UTF8, 0, s, -1, w, need) <= 0) {
        free(w);
        return NULL;
    }
    return w;
}

int64_t sdr_ps_lock_dir(const char *dir) {
    if (!dir || !*dir) return 0;
    size_t n = strlen(dir);
    char *lock_path = (char *)malloc(n + 16);
    if (!lock_path) return 0;
    snprintf(lock_path, n + 16, "%s\\.lock", dir);
    wchar_t *wpath = ps_utf8_to_wide(lock_path);
    free(lock_path);
    if (!wpath) return 0;

    HANDLE h = CreateFileW(
        wpath,
        GENERIC_READ | GENERIC_WRITE,
        FILE_SHARE_READ | FILE_SHARE_WRITE,
        NULL,
        OPEN_ALWAYS,
        FILE_ATTRIBUTE_HIDDEN,
        NULL
    );
    free(wpath);
    if (h == INVALID_HANDLE_VALUE) return 0;

    OVERLAPPED ov;
    memset(&ov, 0, sizeof(ov));
    if (!LockFileEx(h, LOCKFILE_EXCLUSIVE_LOCK | LOCKFILE_FAIL_IMMEDIATELY, 0, 1, 0, &ov)) {
        CloseHandle(h);
        return -1; // already in use
    }
    return (int64_t)(uintptr_t)h;
}

void sdr_ps_unlock_dir(int64_t handle) {
    if (handle <= 0) return;
    HANDLE h = (HANDLE)(uintptr_t)handle;
    OVERLAPPED ov;
    memset(&ov, 0, sizeof(ov));
    (void)UnlockFileEx(h, 0, 1, 0, &ov);
    (void)CloseHandle(h);
}

int32_t sdr_ps_publish_no_clobber(const char *tmp_path, const char *dest_path, const char *dir_path) {
    (void)dir_path;
    wchar_t *wtmp = ps_utf8_to_wide(tmp_path);
    wchar_t *wdest = ps_utf8_to_wide(dest_path);
    if (!wtmp || !wdest) {
        free(wtmp);
        free(wdest);
        return -1;
    }
    // Flush temp file contents to disk before publishing.
    HANDLE hf = CreateFileW(wtmp, GENERIC_WRITE, FILE_SHARE_READ | FILE_SHARE_WRITE, NULL, OPEN_EXISTING, FILE_ATTRIBUTE_NORMAL, NULL);
    if (hf != INVALID_HANDLE_VALUE) {
        (void)FlushFileBuffers(hf);
        (void)CloseHandle(hf);
    }
    // Without MOVEFILE_REPLACE_EXISTING, MoveFileExW fails if destination already exists (no-clobber).
    BOOL ok = MoveFileExW(wtmp, wdest, MOVEFILE_WRITE_THROUGH);
    if (!ok) {
        (void)DeleteFileW(wtmp);
    }
    free(wtmp);
    free(wdest);
    return ok ? 0 : -1;
}

int64_t sdr_ps_sink_open(const char *path) {
    wchar_t *wpath = ps_utf8_to_wide(path);
    if (!wpath) return 0;
    HANDLE h = CreateFileW(
        wpath,
        GENERIC_WRITE,
        FILE_SHARE_READ,
        NULL,
        CREATE_NEW,
        FILE_ATTRIBUTE_NORMAL,
        NULL
    );
    free(wpath);
    if (h == INVALID_HANDLE_VALUE) return 0;
    return (int64_t)(uintptr_t)h;
}

int64_t sdr_ps_sink_write(int64_t handle, const char *buf, int64_t len) {
    if (handle <= 0 || (!buf && len > 0) || len < 0) return -1;
    HANDLE h = (HANDLE)(uintptr_t)handle;
    int64_t total = 0;
    while (total < len) {
        DWORD chunk = (len - total) > 0x7FFFFFFF ? 0x7FFFFFFF : (DWORD)(len - total);
        DWORD written = 0;
        if (!WriteFile(h, buf + total, chunk, &written, NULL)) return -1;
        if (written == 0) return -1;
        total += (int64_t)written;
    }
    return total;
}

int32_t sdr_ps_sink_close(int64_t handle) {
    if (handle <= 0) return -1;
    HANDLE h = (HANDLE)(uintptr_t)handle;
    BOOL fl = FlushFileBuffers(h);
    BOOL cl = CloseHandle(h);
    return (fl && cl) ? 0 : -1;
}

#else

#include <dirent.h>
#include <errno.h>
#include <fcntl.h>
#include <sys/file.h>
#include <unistd.h>

int32_t sdr_ps_set_cloexec(int32_t fd) {
    if (fd < 0) return -1;
    int flags = fcntl((int)fd, F_GETFD);
    if (flags < 0) return -1;
    return fcntl((int)fd, F_SETFD, flags | FD_CLOEXEC) == 0 ? 0 : -1;
}

int32_t sdr_ps_get_cloexec(int32_t fd) {
    if (fd < 0) return -1;
    int flags = fcntl((int)fd, F_GETFD);
    if (flags < 0) return -1;
    return (flags & FD_CLOEXEC) ? 1 : 0;
}

int64_t sdr_ps_lock_dir(const char *dir) {
    if (!dir || !*dir) return 0;
    DIR *d = opendir(dir);
    if (!d) return 0;
    int fd = dirfd(d);
    if (fd < 0 || flock(fd, LOCK_EX | LOCK_NB) != 0) {
        closedir(d);
        return -1;
    }
    return (int64_t)(intptr_t)d;
}

void sdr_ps_unlock_dir(int64_t handle) {
    if (handle <= 0) return;
    DIR *d = (DIR *)(intptr_t)handle;
    (void)closedir(d);
}

int32_t sdr_ps_publish_no_clobber(const char *tmp_path, const char *dest_path, const char *dir_path) {
    if (!tmp_path || !dest_path || !dir_path) return -1;
    int rc = link(tmp_path, dest_path);
    (void)unlink(tmp_path);
    if (rc != 0) return -1;
    DIR *d = opendir(dir_path);
    if (!d) return -2;
    int s = fsync(dirfd(d));
    (void)closedir(d);
    return s == 0 ? 0 : -2;
}

int64_t sdr_ps_sink_open(const char *path) {
    if (!path || !*path) return 0;
    FILE *f = fopen(path, "wbx");
    if (f) setvbuf(f, NULL, _IONBF, 0);
    return (int64_t)(intptr_t)f;
}

int64_t sdr_ps_sink_write(int64_t handle, const char *buf, int64_t len) {
    if (handle <= 0 || (!buf && len > 0) || len < 0) return -1;
    if (len == 0) return 0;
    FILE *f = (FILE *)(intptr_t)handle;
    size_t n = fwrite(buf, 1, (size_t)len, f);
    return (int64_t)n;
}

int32_t sdr_ps_sink_close(int64_t handle) {
    if (handle <= 0) return -1;
    FILE *f = (FILE *)(intptr_t)handle;
    return fclose(f) == 0 ? 0 : -1;
}

#endif
