// Thin Objective-C / C helper for Loom iOS & macOS (`loom_ios`):
// 1. Streaming zlib gzip decompression with 32 MiB zip-bomb protection (`loom_zlib_gunzip`)
// 2. Binary-safe NSURLSession HTTP GET fallback for `/api/artifacts/*` (`loom_ios_http_get_binary`)
// 3. Lightweight file mtime touch for disk LRU cache (`loom_ios_touch_file`)

#import <Foundation/Foundation.h>
#include <stdint.h>
#include <stdlib.h>
#include <string.h>
#include <sys/time.h>
#include <zlib.h>

int32_t loom_zlib_gunzip(
    const uint8_t *in_buf,
    int32_t in_len,
    int32_t max_out_len,
    uint8_t **out_buf,
    int32_t *out_len
) {
    if (!in_buf || in_len <= 0 || max_out_len <= 0 || !out_buf || !out_len) {
        return -1;
    }
    *out_buf = NULL;
    *out_len = 0;

    z_stream zs;
    memset(&zs, 0, sizeof(zs));
    zs.next_in = (Bytef *)in_buf;
    zs.avail_in = (uInt)in_len;

    if (inflateInit2(&zs, 16 + MAX_WBITS) != Z_OK) {
        return -2;
    }

    size_t limit_cap = (size_t)max_out_len + 1u;
    size_t cap = (size_t)in_len * 4u;
    if (cap < 4096u) cap = 4096u;
    if (cap > limit_cap) cap = limit_cap;

    uint8_t *buf = (uint8_t *)malloc(cap);
    if (!buf) {
        inflateEnd(&zs);
        return -5;
    }

    size_t total = 0;
    for (;;) {
        if (total == cap) {
            if (cap >= limit_cap) {
                inflateEnd(&zs);
                free(buf);
                return -3;
            }
            size_t next_cap = cap * 2u;
            if (next_cap > limit_cap) next_cap = limit_cap;
            uint8_t *grown = (uint8_t *)realloc(buf, next_cap);
            if (!grown) {
                inflateEnd(&zs);
                free(buf);
                return -5;
            }
            buf = grown;
            cap = next_cap;
        }

        zs.next_out = (Bytef *)(buf + total);
        zs.avail_out = (uInt)(cap - total);

        int ret = inflate(&zs, Z_NO_FLUSH);
        total = cap - (size_t)zs.avail_out;
        if (total > (size_t)max_out_len) {
            inflateEnd(&zs);
            free(buf);
            return -3;
        }

        if (ret == Z_STREAM_END) {
            if (zs.avail_in > 0) {
                if (zs.avail_in >= 2 && zs.next_in[0] == 0x1f && zs.next_in[1] == 0x8b) {
                    if (inflateReset(&zs) != Z_OK) {
                        inflateEnd(&zs);
                        free(buf);
                        return -4;
                    }
                    continue;
                }
                inflateEnd(&zs);
                free(buf);
                return -4;
            }
            break;
        }
        if (ret == Z_BUF_ERROR && zs.avail_in == 0) {
            inflateEnd(&zs);
            free(buf);
            return -4;
        }
        if (ret != Z_OK) {
            inflateEnd(&zs);
            free(buf);
            return -4;
        }
    }

    inflateEnd(&zs);
    *out_buf = buf;
    *out_len = (int32_t)total;
    return 0;
}

void loom_zlib_free(void *p) {
    if (p) {
        free(p);
    }
}

int32_t loom_ios_touch_file(const char *path) {
    if (!path || path[0] == '\0') {
        return -1;
    }
    return utimes(path, NULL) == 0 ? 0 : -1;
}

int32_t loom_ios_http_get_binary(
    const char *url_c,
    const char *headers_json_c,
    int32_t timeout_ms,
    uint8_t **out_buf,
    int32_t *out_len
) {
    if (!out_buf || !out_len) {
        return 0;
    }
    *out_buf = NULL;
    *out_len = 0;
    if (!url_c || url_c[0] == '\0') {
        return 0;
    }

    @autoreleasepool {
        NSString *uStr = [NSString stringWithUTF8String:url_c];
        NSURL *nsUrl = uStr ? [NSURL URLWithString:uStr] : nil;
        if (!nsUrl) {
            return 0;
        }
        double timeoutSec = (double)timeout_ms / 1000.0;
        if (timeoutSec < 0.5) timeoutSec = 0.5;
        NSMutableURLRequest *req = [NSMutableURLRequest requestWithURL:nsUrl
                                                           cachePolicy:NSURLRequestReloadIgnoringLocalCacheData
                                                       timeoutInterval:timeoutSec];
        req.HTTPMethod = @"GET";
        if (headers_json_c && headers_json_c[0] != '\0') {
            NSData *hd = [NSData dataWithBytes:headers_json_c length:strlen(headers_json_c)];
            id obj = [NSJSONSerialization JSONObjectWithData:hd options:0 error:nil];
            if ([obj isKindOfClass:[NSDictionary class]]) {
                [(NSDictionary *)obj enumerateKeysAndObjectsUsingBlock:^(id k, id v, BOOL *stop) {
                    (void)stop;
                    if ([k isKindOfClass:[NSString class]] && [v isKindOfClass:[NSString class]]) {
                        [req setValue:(NSString *)v forHTTPHeaderField:(NSString *)k];
                    }
                }];
            }
        }

        __block int32_t status = 0;
        __block NSData *respData = nil;
        dispatch_semaphore_t sem = dispatch_semaphore_create(0);
        NSURLSessionDataTask *task = [[NSURLSession sharedSession] dataTaskWithRequest:req
            completionHandler:^(NSData *data, NSURLResponse *resp, NSError *err) {
                if (!err && [resp isKindOfClass:[NSHTTPURLResponse class]]) {
                    status = (int32_t)[(NSHTTPURLResponse *)resp statusCode];
                    respData = data;
                }
                dispatch_semaphore_signal(sem);
            }];
        [task resume];
        dispatch_time_t dl = dispatch_time(DISPATCH_TIME_NOW, (int64_t)((timeoutSec + 1.0) * (double)NSEC_PER_SEC));
        if (dispatch_semaphore_wait(sem, dl) != 0) {
            [task cancel];
            return 0;
        }
        if (status > 0 && respData && respData.length > 0 && respData.length <= (NSUInteger)INT32_MAX) {
            size_t len = (size_t)respData.length;
            uint8_t *copy = (uint8_t *)malloc(len);
            if (!copy) {
                return 0;
            }
            memcpy(copy, respData.bytes, len);
            *out_buf = copy;
            *out_len = (int32_t)len;
        }
        return status;
    }
}
