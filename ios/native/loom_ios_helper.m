// Thin Objective-C / C helper for Loom iOS & macOS (`loom_ios`):
// 1. Streaming zlib gzip decompression with 32 MiB zip-bomb protection (`loom_zlib_gunzip`)
// 2. Redirect-safe NSURLSession HTTP + Binary + SSE engine with Cloudflare Access interception
//    (`loom_ios_http_request`, `loom_ios_http_abort`, `loom_ios_http_get_binary`, `loom_ios_sse_*`)
// 3. Cloudflare Access `CF_Authorization` cookie persistence (Keychain + NSHTTPCookieStorage)
//    and native iOS `WKWebView` sign-in modal (`loom_ios_cf_auth_present`, `loom_ios_cf_cookie_*`)
// 4. Lightweight file mtime touch for disk LRU cache (`loom_ios_touch_file`)
// 5. Thread-safe Network.framework path monitor (`loom_net_monitor_*`)
// 6. Thread-safe Network.framework Bonjour/mDNS LAN browser + resolver (`loom_mdns_browser_*`)

#import <TargetConditionals.h>
#import <Foundation/Foundation.h>
#import <CoreText/CoreText.h>
#import <CommonCrypto/CommonDigest.h>
#import <Network/Network.h>
#import <LocalAuthentication/LocalAuthentication.h>
#import <WebKit/WebKit.h>
#import <QuartzCore/QuartzCore.h>
#if TARGET_OS_IPHONE
#import <UIKit/UIKit.h>
#import <AuthenticationServices/AuthenticationServices.h>
#import <Security/Security.h>
#import <Photos/Photos.h>
#import <ImageIO/ImageIO.h>
#import <LinkPresentation/LinkPresentation.h>
#import <UniformTypeIdentifiers/UniformTypeIdentifiers.h>
#endif
#include <arpa/inet.h>
#include <dlfcn.h>
#include <dns_sd.h>
#include <netinet/in.h>
#include <pthread.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/time.h>
#include <time.h>
#include <zlib.h>

static const int32_t LOOM_HTTP_CF_CHALLENGE = -401;
static const int32_t LOOM_HTTP_ABORTED = -2;

static BOOL loom_apple_is_zh(void) {
    NSUserDefaults *ud = [NSUserDefaults standardUserDefaults];
    id prefObj = [ud objectForKey:@"loom.langPref"];
    if ([prefObj isKindOfClass:[NSString class]]) {
        NSString *pref = [(NSString *)prefObj lowercaseString];
        if ([pref isEqualToString:@"en"] || [pref hasPrefix:@"en-"] || [pref hasPrefix:@"en_"]) {
            return NO;
        }
        if ([pref isEqualToString:@"zh"] || [pref hasPrefix:@"zh-"] || [pref hasPrefix:@"zh_"]) {
            return YES;
        }
    }
    NSString *sys = [NSLocale preferredLanguages].firstObject;
    if (!sys) return NO;
    NSString *low = [sys lowercaseString];
    return [low isEqualToString:@"zh"] || [low hasPrefix:@"zh-"] || [low hasPrefix:@"zh_"];
}

// ---------------------------------------------------------------------------
// Buffer Copy Helper
// ---------------------------------------------------------------------------

static int32_t loom_copy_bytes_out(const void *bytes, size_t len, uint8_t **out_buf, int32_t *out_len) {
    if (!out_buf || !out_len) {
        return -1;
    }
    *out_buf = NULL;
    *out_len = 0;
    if (!bytes || len == 0) {
        return 0;
    }
    if (len > (size_t)INT32_MAX) {
        return -1;
    }
    uint8_t *copy = (uint8_t *)malloc(len);
    if (!copy) {
        return -1;
    }
    memcpy(copy, bytes, len);
    *out_buf = copy;
    *out_len = (int32_t)len;
    return 0;
}

static void loom_copy_nsstring_out(NSString *str, uint8_t **out_buf, int32_t *out_len) {
    if (!str || str.length == 0) {
        if (out_buf) *out_buf = NULL;
        if (out_len) *out_len = 0;
        return;
    }
    NSData *d = [str dataUsingEncoding:NSUTF8StringEncoding];
    if (d && d.length > 0) {
        (void)loom_copy_bytes_out(d.bytes, (size_t)d.length, out_buf, out_len);
    }
}

// ---------------------------------------------------------------------------
// 1. Streaming Zlib Gzip Decompression & File Touch
// ---------------------------------------------------------------------------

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

// ---------------------------------------------------------------------------
// 2. Cloudflare Access Challenge Detection (URL, Headers, HTML Body)
// ---------------------------------------------------------------------------

static BOOL loom_url_is_cf_access_login(NSURL *url) {
    if (!url) {
        return NO;
    }
    NSString *host = url.host.lowercaseString ?: @"";
    if ([host isEqualToString:@"cloudflareaccess.com"] || [host hasSuffix:@".cloudflareaccess.com"]) {
        return YES;
    }
    NSString *path = url.path.lowercaseString ?: @"";
    if ([path containsString:@"/cdn-cgi/access/login"]
        || [path containsString:@"/cdn-cgi/access/verify-code"]
        || [path containsString:@"/cdn-cgi/access/session-expired"]) {
        return YES;
    }
    return NO;
}

static BOOL loom_body_is_cf_access_html(NSData *data) {
    if (!data || data.length < 16) {
        return NO;
    }
    const uint8_t *bytes = (const uint8_t *)data.bytes;
    size_t n = (size_t)data.length;
    size_t cap = n < 4096u ? n : 4096u;
    size_t i = 0;
    if (cap >= 3 && bytes[0] == 0xEF && bytes[1] == 0xBB && bytes[2] == 0xBF) {
        i = 3;
    }
    while (i < cap && (bytes[i] == ' ' || bytes[i] == '\t' || bytes[i] == '\r' || bytes[i] == '\n')) {
        i++;
    }
    if (i >= cap || bytes[i] != '<') {
        return NO;
    }
    NSData *slice = [NSData dataWithBytes:(bytes + i) length:(cap - i)];
    NSString *s = [[NSString alloc] initWithData:slice encoding:NSUTF8StringEncoding];
    if (!s) {
        s = [[NSString alloc] initWithData:slice encoding:NSISOLatin1StringEncoding];
    }
    if (!s) {
        return NO;
    }
    NSString *low = s.lowercaseString;
    return [low containsString:@"cloudflare access"]
        || [low containsString:@".cloudflareaccess.com"]
        || [low containsString:@"/cdn-cgi/access/login"]
        || [low containsString:@"/cdn-cgi/access/verify-code"]
        || [low containsString:@"/cdn-cgi/access/session-expired"];
}

static NSString *loom_response_cf_challenge_url(NSHTTPURLResponse *resp, NSData *data, NSURL *blockedRedirect) {
    if (blockedRedirect && loom_url_is_cf_access_login(blockedRedirect)) {
        return blockedRedirect.absoluteString ?: @"";
    }
    if (!resp) {
        return nil;
    }
    NSString *loc = [resp valueForHTTPHeaderField:@"Location"];
    if (loc && loc.length > 0) {
        NSURL *locUrl = [NSURL URLWithString:loc relativeToURL:resp.URL].absoluteURL ?: [NSURL URLWithString:loc];
        if (loom_url_is_cf_access_login(locUrl)) {
            return locUrl.absoluteString ?: loc;
        }
    }
    NSString *wwwAuth = [resp valueForHTTPHeaderField:@"WWW-Authenticate"];
    if (wwwAuth && [wwwAuth.lowercaseString containsString:@"cloudflare-access"]) {
        return resp.URL.absoluteString ?: @"";
    }
    if (loom_url_is_cf_access_login(resp.URL)) {
        return resp.URL.absoluteString ?: @"";
    }
    NSInteger code = resp.statusCode;
    if ((code == 200 || code == 401 || code == 403) && loom_body_is_cf_access_html(data)) {
        return resp.URL.absoluteString ?: @"";
    }
    return nil;
}

static void loom_apply_headers_json(NSMutableURLRequest *req, const char *headers_json_c) {
    if (!req) {
        return;
    }
    __block NSString *explicitCookie = nil;
    if (headers_json_c && headers_json_c[0] != '\0') {
        NSData *hd = [NSData dataWithBytes:headers_json_c length:strlen(headers_json_c)];
        id obj = [NSJSONSerialization JSONObjectWithData:hd options:0 error:nil];
        if ([obj isKindOfClass:[NSDictionary class]]) {
            [(NSDictionary *)obj enumerateKeysAndObjectsUsingBlock:^(id k, id v, BOOL *stop) {
                (void)stop;
                if ([k isKindOfClass:[NSString class]] && [v isKindOfClass:[NSString class]]) {
                    NSString *ks = (NSString *)k;
                    NSString *vs = (NSString *)v;
                    if ([ks caseInsensitiveCompare:@"Cookie"] == NSOrderedSame) {
                        explicitCookie = vs;
                    } else {
                        [req setValue:vs forHTTPHeaderField:ks];
                    }
                }
            }];
        }
    }
    req.HTTPShouldHandleCookies = NO;
    if (explicitCookie.length) [req setValue:explicitCookie forHTTPHeaderField:@"Cookie"];
}

static NSURLSessionConfiguration *loom_ephemeral_config(void) {
    NSURLSessionConfiguration *cfg = [NSURLSessionConfiguration ephemeralSessionConfiguration];
    cfg.requestCachePolicy = NSURLRequestReloadIgnoringLocalCacheData;
    cfg.HTTPShouldSetCookies = NO;
    cfg.HTTPCookieStorage = nil;
    cfg.URLCache = nil;
    cfg.URLCredentialStorage = nil;
    cfg.HTTPMaximumConnectionsPerHost = 6;
    return cfg;
}

// ---------------------------------------------------------------------------
// 3. Redirect-Safe NSURLSession HTTP Engine (`willPerformHTTPRedirection`)
// ---------------------------------------------------------------------------

@interface LoomCfRedirectDelegate : NSObject <NSURLSessionTaskDelegate>
@property (nonatomic, strong) NSMutableDictionary<NSNumber *, NSURL *> *blockedRedirects;
- (NSURL *)takeBlockedRedirectForTaskId:(NSUInteger)taskId;
@end

@implementation LoomCfRedirectDelegate

- (instancetype)init {
    self = [super init];
    if (self) {
        _blockedRedirects = [[NSMutableDictionary alloc] init];
    }
    return self;
}

- (NSURL *)takeBlockedRedirectForTaskId:(NSUInteger)taskId {
    NSURL *found = nil;
    @synchronized(self.blockedRedirects) {
        found = self.blockedRedirects[@(taskId)];
        [self.blockedRedirects removeObjectForKey:@(taskId)];
    }
    return found;
}

- (void)URLSession:(NSURLSession *)session
              task:(NSURLSessionTask *)task
willPerformHTTPRedirection:(NSHTTPURLResponse *)response
        newRequest:(NSURLRequest *)request
 completionHandler:(void (^)(NSURLRequest * _Nullable))completionHandler {
    (void)session;
    (void)response;
    NSURL *target = request.URL;
    if (loom_url_is_cf_access_login(target)) {
        @synchronized(self.blockedRedirects) {
            self.blockedRedirects[@(task.taskIdentifier)] = target;
        }
        completionHandler(nil);
        return;
    }
    completionHandler(nil);
}

@end

static NSMutableDictionary<NSNumber *, NSURLSessionDataTask *> *g_loom_active_http_tasks = nil;
static NSMutableSet<NSNumber *> *g_loom_aborted_http_ids = nil;
static NSURLSession *g_loom_http_session = nil;
static LoomCfRedirectDelegate *g_loom_http_redirects = nil;
static pthread_mutex_t g_loom_http_mu = PTHREAD_MUTEX_INITIALIZER;

static void loom_ensure_http_session(void) {
    static dispatch_once_t onceToken;
    dispatch_once(&onceToken, ^{
        g_loom_active_http_tasks = [[NSMutableDictionary alloc] init];
        g_loom_aborted_http_ids = [[NSMutableSet alloc] init];
    });
}

/// Reset the pooled ephemeral HTTP session so foreground wake, interface switch,
/// or profile change immediately drops stale/half-open TCP/HTTP2 connections
/// and never shares connection state across profiles.
void loom_ios_http_reset_pool(int32_t cancel_inflight) {
    @autoreleasepool {
        loom_ensure_http_session();
        NSURLSession *oldSession = nil;
        pthread_mutex_lock(&g_loom_http_mu);
        oldSession = g_loom_http_session;
        g_loom_http_session = nil;
        g_loom_http_redirects = nil;
        if (cancel_inflight) {
            [g_loom_active_http_tasks removeAllObjects];
        }
        if (g_loom_aborted_http_ids.count > 1024) {
            [g_loom_aborted_http_ids removeAllObjects];
        }
        pthread_mutex_unlock(&g_loom_http_mu);
        if (oldSession) {
            if (cancel_inflight) {
                [oldSession invalidateAndCancel];
            } else {
                [oldSession finishTasksAndInvalidate];
            }
        }
    }
}

static void loom_acquire_http_session(NSURLSession **outSession, LoomCfRedirectDelegate **outRedirects) {
    pthread_mutex_lock(&g_loom_http_mu);
    if (!g_loom_http_session || !g_loom_http_redirects) {
        g_loom_http_redirects = [[LoomCfRedirectDelegate alloc] init];
        g_loom_http_session = [NSURLSession sessionWithConfiguration:loom_ephemeral_config()
                                                            delegate:g_loom_http_redirects
                                                       delegateQueue:nil];
    }
    *outSession = g_loom_http_session;
    *outRedirects = g_loom_http_redirects;
    pthread_mutex_unlock(&g_loom_http_mu);
}

void loom_ios_http_abort(int32_t req_id) {
    if (req_id <= 0) {
        return;
    }
    @autoreleasepool {
        loom_ensure_http_session();
        NSURLSessionDataTask *task = nil;
        pthread_mutex_lock(&g_loom_http_mu);
        if (g_loom_aborted_http_ids.count > 1024) {
            [g_loom_aborted_http_ids removeAllObjects];
        }
        [g_loom_aborted_http_ids addObject:@(req_id)];
        task = g_loom_active_http_tasks[@(req_id)];
        [g_loom_active_http_tasks removeObjectForKey:@(req_id)];
        pthread_mutex_unlock(&g_loom_http_mu);
        if (task) {
            [task cancel];
        }
    }
}

int32_t loom_ios_http_request(
    int32_t req_id,
    const char *method_c,
    const char *url_c,
    const char *headers_json_c,
    const uint8_t *body_buf,
    int32_t body_len,
    const char *file_path_c,
    int64_t file_offset,
    int32_t file_len,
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
        loom_copy_nsstring_out(@"invalid url", out_buf, out_len);
        return 0;
    }

    @autoreleasepool {
        loom_ensure_http_session();
        NSString *uStr = [NSString stringWithUTF8String:url_c];
        NSURL *nsUrl = uStr ? [NSURL URLWithString:uStr] : nil;
        if (!nsUrl) {
            loom_copy_nsstring_out(@"invalid url", out_buf, out_len);
            return 0;
        }

        double timeoutSec = (timeout_ms > 0) ? ((double)timeout_ms / 1000.0) : 30.0;
        if (timeoutSec < 0.5) timeoutSec = 0.5;

        NSMutableURLRequest *req = [NSMutableURLRequest requestWithURL:nsUrl
                                                           cachePolicy:NSURLRequestReloadIgnoringLocalCacheData
                                                       timeoutInterval:timeoutSec];
        req.HTTPMethod = (method_c && method_c[0] != '\0') ? [NSString stringWithUTF8String:method_c] : @"GET";
        req.HTTPShouldHandleCookies = NO;
        loom_apply_headers_json(req, headers_json_c);

        if (![req.HTTPMethod isEqualToString:@"GET"] && ![req.HTTPMethod isEqualToString:@"HEAD"]) {
            if (file_path_c && file_path_c[0] != '\0') {
                NSString *fPath = [NSString stringWithUTF8String:file_path_c];
                NSFileHandle *fh = fPath ? [NSFileHandle fileHandleForReadingAtPath:fPath] : nil;
                if (!fh) {
                    loom_copy_nsstring_out(@"failed to open file handle", out_buf, out_len);
                    return -1;
                }
                unsigned long long offU = file_offset > 0 ? (unsigned long long)file_offset : 0ULL;
                NSUInteger lenU = file_len > 0 ? (NSUInteger)file_len : 0U;
                [fh seekToFileOffset:offU];
                NSData *slice = [fh readDataOfLength:lenU];
                [fh closeFile];
                if (slice.length != lenU) {
                    loom_copy_nsstring_out(@"short file read", out_buf, out_len);
                    return -1;
                }
                req.HTTPBody = slice;
            } else if (body_buf && body_len > 0) {
                req.HTTPBody = [NSData dataWithBytes:body_buf length:(NSUInteger)body_len];
            }
        }

        if (req_id > 0) {
            pthread_mutex_lock(&g_loom_http_mu);
            BOOL alreadyAborted = [g_loom_aborted_http_ids containsObject:@(req_id)];
            if (alreadyAborted) {
                [g_loom_aborted_http_ids removeObject:@(req_id)];
            }
            pthread_mutex_unlock(&g_loom_http_mu);
            if (alreadyAborted) {
                return LOOM_HTTP_ABORTED;
            }
        }

        __block int32_t outStatus = 0;
        __block NSData *outData = nil;
        __block NSString *outMsg = nil;
        __block BOOL didCancel = NO;
        dispatch_semaphore_t sem = dispatch_semaphore_create(0);

        __block NSUInteger taskIdent = 0;
        // Reuse an ephemeral URLSession (zero cookies/cache/credentials, per-task redirect map)
        // for HTTP/2 multiplexing & TLS 1.3 session resumption within the active mount;
        // `loom_ios_http_reset_pool` flushes it on foreground resume, interface switch, and unmount.
        NSURLSession *session = nil;
        LoomCfRedirectDelegate *redirects = nil;
        loom_acquire_http_session(&session, &redirects);
        NSURLSessionDataTask *task = [session dataTaskWithRequest:req
            completionHandler:^(NSData *data, NSURLResponse *resp, NSError *err) {
                NSURL *blocked = [redirects takeBlockedRedirectForTaskId:taskIdent];
                BOOL wasAborted = NO;
                if (req_id > 0) {
                    pthread_mutex_lock(&g_loom_http_mu);
                    [g_loom_active_http_tasks removeObjectForKey:@(req_id)];
                    if ([g_loom_aborted_http_ids containsObject:@(req_id)]) {
                        [g_loom_aborted_http_ids removeObject:@(req_id)];
                        wasAborted = YES;
                    }
                    pthread_mutex_unlock(&g_loom_http_mu);
                }
                if (wasAborted || (err && err.code == NSURLErrorCancelled && !blocked)) {
                    didCancel = YES;
                    dispatch_semaphore_signal(sem);
                    return;
                }
                NSHTTPURLResponse *httpResp = [resp isKindOfClass:[NSHTTPURLResponse class]] ? (NSHTTPURLResponse *)resp : nil;
                NSString *cfUrl = loom_response_cf_challenge_url(httpResp, data, blocked);
                if (cfUrl != nil) {
                    outStatus = LOOM_HTTP_CF_CHALLENGE;
                    outMsg = cfUrl;
                } else if (err) {
                    outStatus = 0;
                    NSString *desc = err.localizedDescription ?: @"network error";
                    outMsg = err.domain.length > 0
                        ? [NSString stringWithFormat:@"%@ %ld · %@", err.domain, (long)err.code, desc]
                        : [NSString stringWithFormat:@"%ld · %@", (long)err.code, desc];
                } else if (httpResp) {
                    outStatus = (int32_t)httpResp.statusCode;
                    outData = data;
                } else {
                    outStatus = 0;
                    outMsg = @"invalid response";
                }
                dispatch_semaphore_signal(sem);
            }];
        taskIdent = task.taskIdentifier;

        if (req_id > 0) {
            pthread_mutex_lock(&g_loom_http_mu);
            if ([g_loom_aborted_http_ids containsObject:@(req_id)]) {
                [g_loom_aborted_http_ids removeObject:@(req_id)];
                pthread_mutex_unlock(&g_loom_http_mu);
                [task cancel];
                return LOOM_HTTP_ABORTED;
            }
            g_loom_active_http_tasks[@(req_id)] = task;
            pthread_mutex_unlock(&g_loom_http_mu);
        }

        [task resume];
        dispatch_time_t dl = dispatch_time(DISPATCH_TIME_NOW, (int64_t)((timeoutSec + 2.0) * (double)NSEC_PER_SEC));
        if (dispatch_semaphore_wait(sem, dl) != 0) {
            [task cancel];
            (void)[redirects takeBlockedRedirectForTaskId:taskIdent];
            if (req_id > 0) {
                pthread_mutex_lock(&g_loom_http_mu);
                [g_loom_active_http_tasks removeObjectForKey:@(req_id)];
                [g_loom_aborted_http_ids removeObject:@(req_id)];
                pthread_mutex_unlock(&g_loom_http_mu);
            }
            loom_copy_nsstring_out(@"request timed out", out_buf, out_len);
            return 0;
        }

        if (didCancel) {
            return LOOM_HTTP_ABORTED;
        }
        if (outStatus == LOOM_HTTP_CF_CHALLENGE || outStatus == 0) {
            loom_copy_nsstring_out(outMsg, out_buf, out_len);
            return outStatus;
        }
        if (outData && outData.length > 0) {
            if (loom_copy_bytes_out(outData.bytes, (size_t)outData.length, out_buf, out_len) != 0) {
                return 0;
            }
        }
        return outStatus;
    }
}

// ---------------------------------------------------------------------------
// 4. Redirect-Safe Streaming SSE Engine (`loom_ios_sse_*`)
// ---------------------------------------------------------------------------

@interface LoomNativeSseStream : NSObject <NSURLSessionDataDelegate> {
    pthread_mutex_t _mu;
    pthread_cond_t _cond;
    NSURLSession *_session;
    NSURLSessionDataTask *_task;
    NSMutableArray<NSData *> *_chunks;
    NSMutableData *_errBody;
    BOOL _isSse;
    BOOL _closed;
    BOOL _finished;
    BOOL _cleanEof;
    BOOL _cfChallenge;
    BOOL _sawValidChunk;
    int32_t _httpStatus;
    NSString *_cfLoginUrl;
    NSString *_errorMsg;
}
- (instancetype)initWithUrl:(NSURL *)url headersJson:(const char *)headersJson;
- (instancetype)initWithMethod:(NSString *)method
                           url:(NSURL *)url
                   headersJson:(const char *)headersJson
                      bodyData:(NSData * _Nullable)bodyData
                         isSse:(BOOL)isSse;
- (int32_t)readChunkWithTimeoutMs:(int32_t)timeoutMs outBuf:(uint8_t **)outBuf outLen:(int32_t *)outLen;
- (void)close;
@end

@implementation LoomNativeSseStream

- (instancetype)initWithUrl:(NSURL *)url headersJson:(const char *)headersJson {
    return [self initWithMethod:@"GET" url:url headersJson:headersJson bodyData:nil isSse:YES];
}

- (instancetype)initWithMethod:(NSString *)method
                           url:(NSURL *)url
                   headersJson:(const char *)headersJson
                      bodyData:(NSData * _Nullable)bodyData
                         isSse:(BOOL)isSse {
    self = [super init];
    if (!self) return nil;
    pthread_mutex_init(&_mu, NULL);
    pthread_cond_init(&_cond, NULL);
    _chunks = [[NSMutableArray alloc] init];
    _errBody = [[NSMutableData alloc] init];
    _isSse = isSse;

    NSURLSessionConfiguration *cfg = loom_ephemeral_config();
    // Backend sends SSE heartbeats every 18s and preview NDJSON keepalives every 15s;
    // a 45s per-chunk idle timeout detects silently half-open sockets while
    // `timeoutIntervalForResource = 0` allows healthy streams to stay open indefinitely.
    cfg.timeoutIntervalForRequest = 45.0;
    cfg.timeoutIntervalForResource = 0;
    NSOperationQueue *q = [[NSOperationQueue alloc] init];
    q.name = isSse ? @"dev.loomd.sse" : @"dev.loomd.stream";
    q.maxConcurrentOperationCount = 1;
    _session = [NSURLSession sessionWithConfiguration:cfg delegate:self delegateQueue:q];

    NSMutableURLRequest *req = [NSMutableURLRequest requestWithURL:url
                                                       cachePolicy:NSURLRequestReloadIgnoringLocalCacheData
                                                   timeoutInterval:45.0];
    req.HTTPMethod = (method && method.length > 0) ? method : @"GET";
    req.HTTPShouldHandleCookies = NO;
    loom_apply_headers_json(req, headersJson);
    if (bodyData && bodyData.length > 0) {
        req.HTTPBody = bodyData;
    }
    if (isSse && ![req valueForHTTPHeaderField:@"Accept"]) {
        [req setValue:@"text/event-stream" forHTTPHeaderField:@"Accept"];
    }
    if (![req valueForHTTPHeaderField:@"Cache-Control"]) {
        [req setValue:@"no-cache" forHTTPHeaderField:@"Cache-Control"];
    }
    if (![req valueForHTTPHeaderField:@"Accept-Encoding"]) {
        [req setValue:@"identity" forHTTPHeaderField:@"Accept-Encoding"];
    }
    _task = [_session dataTaskWithRequest:req];
    [_task resume];
    return self;
}

- (void)dealloc {
    pthread_cond_destroy(&_cond);
    pthread_mutex_destroy(&_mu);
}

- (void)close {
    NSURLSessionDataTask *t = nil;
    NSURLSession *s = nil;
    pthread_mutex_lock(&_mu);
    _closed = YES;
    _finished = YES;
    t = _task;
    s = _session;
    _task = nil;
    _session = nil;
    pthread_cond_broadcast(&_cond);
    pthread_mutex_unlock(&_mu);
    if (t) [t cancel];
    if (s) [s invalidateAndCancel];
}

- (void)URLSession:(NSURLSession *)session
              task:(NSURLSessionTask *)task
willPerformHTTPRedirection:(NSHTTPURLResponse *)response
        newRequest:(NSURLRequest *)request
 completionHandler:(void (^)(NSURLRequest * _Nullable))completionHandler {
    (void)session;
    (void)response;
    NSURL *target = request.URL;
    if (loom_url_is_cf_access_login(target)) {
        pthread_mutex_lock(&_mu);
        if (!_closed) {
            _cfChallenge = YES;
            _cfLoginUrl = target.absoluteString ?: @"";
            _finished = YES;
            pthread_cond_broadcast(&_cond);
        }
        pthread_mutex_unlock(&_mu);
        completionHandler(nil);
        [task cancel];
        return;
    }
    completionHandler(nil);
}

- (void)URLSession:(NSURLSession *)session
          dataTask:(NSURLSessionDataTask *)dataTask
didReceiveResponse:(NSURLResponse *)response
 completionHandler:(void (^)(NSURLSessionResponseDisposition))completionHandler {
    (void)session;
    (void)dataTask;
    if (![response isKindOfClass:[NSHTTPURLResponse class]]) {
        completionHandler(NSURLSessionResponseAllow);
        return;
    }
    NSHTTPURLResponse *httpResp = (NSHTTPURLResponse *)response;
    NSString *cfUrl = loom_response_cf_challenge_url(httpResp, nil, nil);
    NSString *ct = [[httpResp valueForHTTPHeaderField:@"Content-Type"] lowercaseString] ?: @"";
    if (cfUrl != nil || ((httpResp.statusCode == 200 || httpResp.statusCode == 401 || httpResp.statusCode == 403)
                         && [ct containsString:@"text/html"])) {
        pthread_mutex_lock(&_mu);
        if (!_closed) {
            _cfChallenge = YES;
            _cfLoginUrl = cfUrl ?: (httpResp.URL.absoluteString ?: @"");
            _finished = YES;
            pthread_cond_broadcast(&_cond);
        }
        pthread_mutex_unlock(&_mu);
        completionHandler(NSURLSessionResponseCancel);
        return;
    }
    if (httpResp.statusCode < 200 || httpResp.statusCode >= 300) {
        pthread_mutex_lock(&_mu);
        if (!_closed) {
            _httpStatus = (int32_t)httpResp.statusCode;
            if (_isSse) {
                _errorMsg = [NSString stringWithFormat:@"SSE HTTP %ld", (long)httpResp.statusCode];
                _finished = YES;
                pthread_cond_broadcast(&_cond);
            }
        }
        BOOL cancelNow = _isSse;
        pthread_mutex_unlock(&_mu);
        completionHandler(cancelNow ? NSURLSessionResponseCancel : NSURLSessionResponseAllow);
        return;
    }
    completionHandler(NSURLSessionResponseAllow);
}

- (void)URLSession:(NSURLSession *)session dataTask:(NSURLSessionDataTask *)dataTask didReceiveData:(NSData *)data {
    (void)session;
    if (!data || data.length == 0) {
        return;
    }
    BOOL cancelForCf = NO;
    pthread_mutex_lock(&_mu);
    if (!_closed && !_finished) {
        if (!_isSse && _httpStatus >= 400) {
            if (_errBody.length < 32768) {
                [_errBody appendData:data];
            }
        } else if (!_sawValidChunk && loom_body_is_cf_access_html(data)) {
            _cfChallenge = YES;
            _cfLoginUrl = dataTask.currentRequest.URL.absoluteString ?: @"";
            _finished = YES;
            cancelForCf = YES;
        } else {
            _sawValidChunk = YES;
            [_chunks addObject:[data copy]];
        }
        pthread_cond_broadcast(&_cond);
    }
    pthread_mutex_unlock(&_mu);
    if (cancelForCf) {
        [dataTask cancel];
    }
}

- (void)URLSession:(NSURLSession *)session task:(NSURLSessionTask *)task didCompleteWithError:(NSError *)error {
    (void)task;
    NSURLSession *toInvalidate = nil;
    pthread_mutex_lock(&_mu);
    if (!_closed && !_cfChallenge) {
        if (error && error.code != NSURLErrorCancelled) {
            _errorMsg = error.localizedDescription ?: @"sse closed";
        } else if (!_isSse && _httpStatus == 0) {
            _cleanEof = YES;
        } else if (!_errorMsg) {
            _errorMsg = @"sse closed";
        }
    }
    _finished = YES;
    if (_session == session) {
        toInvalidate = _session;
        _session = nil;
        _task = nil;
    }
    pthread_cond_broadcast(&_cond);
    pthread_mutex_unlock(&_mu);
    if (toInvalidate) {
        [toInvalidate finishTasksAndInvalidate];
    }
}

- (int32_t)readChunkWithTimeoutMs:(int32_t)timeoutMs outBuf:(uint8_t **)outBuf outLen:(int32_t *)outLen {
    if (!outBuf || !outLen) {
        return -1;
    }
    *outBuf = NULL;
    *outLen = 0;

    uint64_t deadlineNs = (timeoutMs > 0)
        ? (clock_gettime_nsec_np(CLOCK_UPTIME_RAW) + (uint64_t)timeoutMs * 1000000ULL)
        : 0ULL;

    pthread_mutex_lock(&_mu);
    while (_chunks.count == 0 && !_finished && !_closed && timeoutMs > 0) {
        uint64_t nowNs = clock_gettime_nsec_np(CLOCK_UPTIME_RAW);
        if (nowNs >= deadlineNs) {
            break;
        }
        uint64_t remNs = deadlineNs - nowNs;
        struct timespec ts;
        ts.tv_sec = (time_t)(remNs / 1000000000ULL);
        ts.tv_nsec = (long)(remNs % 1000000000ULL);
        pthread_cond_timedwait_relative_np(&_cond, &_mu, &ts);
    }

    if (_closed) {
        NSString *err = _errorMsg ?: @"sse closed";
        pthread_mutex_unlock(&_mu);
        loom_copy_nsstring_out(err, outBuf, outLen);
        return -1;
    }

    if (_chunks.count > 0) {
        NSData *first = _chunks.firstObject;
        [_chunks removeObjectAtIndex:0];
        pthread_mutex_unlock(&_mu);
        if (loom_copy_bytes_out(first.bytes, (size_t)first.length, outBuf, outLen) != 0) {
            return -1;
        }
        return 1;
    }

    if (_cfChallenge) {
        NSString *u = _cfLoginUrl ?: @"";
        pthread_mutex_unlock(&_mu);
        loom_copy_nsstring_out(u, outBuf, outLen);
        return LOOM_HTTP_CF_CHALLENGE;
    }

    if (_finished) {
        if (!_isSse && _httpStatus >= 100) {
            int32_t stCode = _httpStatus;
            NSData *eb = [_errBody copy];
            pthread_mutex_unlock(&_mu);
            if (eb && eb.length > 0) {
                loom_copy_bytes_out(eb.bytes, (size_t)eb.length, outBuf, outLen);
            }
            return -stCode;
        }
        if (!_isSse && _cleanEof) {
            pthread_mutex_unlock(&_mu);
            return -3;
        }
        NSString *err = _errorMsg ?: @"sse closed";
        pthread_mutex_unlock(&_mu);
        loom_copy_nsstring_out(err, outBuf, outLen);
        return -1;
    }

    pthread_mutex_unlock(&_mu);
    return 0;
}

@end

static pthread_mutex_t g_sse_mu = PTHREAD_MUTEX_INITIALIZER;
static NSMutableDictionary<NSNumber *, LoomNativeSseStream *> *g_sse_streams = nil;
static int64_t g_next_sse_handle = 1;

static int64_t loom_register_sse_stream(LoomNativeSseStream *st) {
    if (!st) return 0;
    pthread_mutex_lock(&g_sse_mu);
    if (!g_sse_streams) {
        g_sse_streams = [[NSMutableDictionary alloc] init];
    }
    int64_t h = g_next_sse_handle++;
    if (g_next_sse_handle <= 0) g_next_sse_handle = 1;
    g_sse_streams[@(h)] = st;
    pthread_mutex_unlock(&g_sse_mu);
    return h;
}

static NSURL *loom_parse_utf8_url(const char *url_c) {
    if (!url_c || url_c[0] == '\0') return nil;
    NSString *uStr = [NSString stringWithUTF8String:url_c];
    return uStr ? [NSURL URLWithString:uStr] : nil;
}

int64_t loom_ios_sse_open(const char *url_c, const char *headers_json_c) {
    @autoreleasepool {
        NSURL *u = loom_parse_utf8_url(url_c);
        if (!u) return 0;
        return loom_register_sse_stream([[LoomNativeSseStream alloc] initWithUrl:u headersJson:headers_json_c]);
    }
}

int64_t loom_ios_stream_open(
    const char *method_c,
    const char *url_c,
    const char *headers_json_c,
    const uint8_t *body_buf,
    int32_t body_len
) {
    @autoreleasepool {
        NSURL *u = loom_parse_utf8_url(url_c);
        if (!u) return 0;
        NSString *mStr = (method_c && method_c[0] != '\0')
            ? [NSString stringWithUTF8String:method_c]
            : @"POST";
        NSData *bodyData = (body_buf && body_len > 0)
            ? [NSData dataWithBytes:body_buf length:(NSUInteger)body_len]
            : nil;
        return loom_register_sse_stream([[LoomNativeSseStream alloc] initWithMethod:mStr
                                                                              url:u
                                                                      headersJson:headers_json_c
                                                                         bodyData:bodyData
                                                                            isSse:NO]);
    }
}

int32_t loom_ios_sse_read(int64_t handle, int32_t timeout_ms, uint8_t **out_buf, int32_t *out_len) {
    if (handle <= 0 || !out_buf || !out_len) {
        return -1;
    }
    @autoreleasepool {
        LoomNativeSseStream *st = nil;
        pthread_mutex_lock(&g_sse_mu);
        st = g_sse_streams[@(handle)];
        pthread_mutex_unlock(&g_sse_mu);
        if (!st) {
            return -1;
        }
        return [st readChunkWithTimeoutMs:timeout_ms outBuf:out_buf outLen:out_len];
    }
}

void loom_ios_sse_close(int64_t handle) {
    if (handle <= 0) {
        return;
    }
    @autoreleasepool {
        LoomNativeSseStream *st = nil;
        pthread_mutex_lock(&g_sse_mu);
        st = g_sse_streams[@(handle)];
        [g_sse_streams removeObjectForKey:@(handle)];
        pthread_mutex_unlock(&g_sse_mu);
        if (st) {
            [st close];
        }
    }
}

static NSString *loom_api_base_host(const char *api_base_c) {
    if (!api_base_c || api_base_c[0] == '\0') {
        return nil;
    }
    NSString *s = [NSString stringWithUTF8String:api_base_c];
    NSURL *u = s ? [NSURL URLWithString:s] : nil;
    NSString *h = u.host.lowercaseString;
    return (h && h.length > 0) ? h : nil;
}

static NSDate *loom_jwt_exp_date_or_nil(NSString *jwt) {
    if (!jwt || jwt.length == 0) {
        return nil;
    }
    NSArray<NSString *> *parts = [jwt componentsSeparatedByString:@"."];
    if (parts.count < 2) {
        return nil;
    }
    NSString *b64 = [[parts[1] stringByReplacingOccurrencesOfString:@"-" withString:@"+"]
                               stringByReplacingOccurrencesOfString:@"_" withString:@"/"];
    NSUInteger rem = b64.length % 4;
    if (rem == 2) b64 = [b64 stringByAppendingString:@"=="];
    else if (rem == 3) b64 = [b64 stringByAppendingString:@"="];
    NSData *payload = [[NSData alloc] initWithBase64EncodedString:b64 options:0];
    if (!payload) {
        return nil;
    }
    id obj = [NSJSONSerialization JSONObjectWithData:payload options:0 error:nil];
    if (![obj isKindOfClass:[NSDictionary class]]) {
        return nil;
    }
    id expVal = ((NSDictionary *)obj)[@"exp"];
    if ([expVal isKindOfClass:[NSNumber class]]) {
        double sec = [(NSNumber *)expVal doubleValue];
        if (sec > 1000000000.0) {
            return [NSDate dateWithTimeIntervalSince1970:sec];
        }
    }
    return nil;
}

static BOOL loom_cookie_matches_host(NSHTTPCookie *cookie, NSString *host) {
    if (!cookie || !host || host.length == 0) {
        return NO;
    }
    NSString *dom = cookie.domain.lowercaseString ?: @"";
    if ([dom hasPrefix:@"."]) {
        NSString *bare = [dom substringFromIndex:1];
        return [host isEqualToString:bare] || [host hasSuffix:dom];
    }
    return [host isEqualToString:dom];
}

// Classify a WKWebView navigation URL scheme:
//   0 = allow inside WKWebView (http, https, about, blob, data)
//   1 = delegate to external OS handler via UIApplication.openURL (custom IdP/SSO/authenticator schemes)
//   2 = block (empty, file, javascript, etc.)
int32_t loom_ios_cf_classify_nav_url(const char *url_c) {
    if (!url_c || url_c[0] == '\0') {
        return 2;
    }
    @autoreleasepool {
        NSString *raw = [NSString stringWithUTF8String:url_c];
        NSURL *url = raw ? [NSURL URLWithString:raw] : nil;
        NSString *scheme = url.scheme.lowercaseString ?: @"";
        if (scheme.length == 0) {
            return 2;
        }
        if ([scheme isEqualToString:@"http"]
            || [scheme isEqualToString:@"https"]
            || [scheme isEqualToString:@"about"]
            || [scheme isEqualToString:@"blob"]
            || [scheme isEqualToString:@"data"]) {
            return 0;
        }
        if ([scheme isEqualToString:@"file"] || [scheme isEqualToString:@"javascript"]) {
            return 2;
        }
        return 1;
    }
}

int32_t loom_ios_cf_build_safari_ua_suffix(const char *sys_ver_c, uint8_t **out_buf, int32_t *out_len) {
    if (!out_buf || !out_len) {
        return -1;
    }
    *out_buf = NULL;
    *out_len = 0;
    @autoreleasepool {
        NSString *ver = (sys_ver_c && sys_ver_c[0] != '\0') ? [NSString stringWithUTF8String:sys_ver_c] : @"18.0";
        NSArray<NSString *> *parts = [ver componentsSeparatedByString:@"."];
        NSString *maj = (parts.count > 0 && parts[0].length > 0) ? parts[0] : @"18";
        NSString *min = (parts.count > 1 && parts[1].length > 0) ? parts[1] : @"0";
        NSString *ua = [NSString stringWithFormat:@"Version/%@.%@ Mobile/15E148 Safari/604.1", maj, min];
        loom_copy_nsstring_out(ua, out_buf, out_len);
        return 0;
    }
}

#if TARGET_OS_IPHONE

static NSString *const kLoomCfKeychainService = @"dev.loomd.cf-access.v1";

static NSString *loom_keychain_load_cf_cookie(NSString *host) {
    if (!host || host.length == 0) {
        return nil;
    }
    NSDictionary *query = @{
        (__bridge id)kSecClass: (__bridge id)kSecClassGenericPassword,
        (__bridge id)kSecAttrService: kLoomCfKeychainService,
        (__bridge id)kSecAttrAccount: host,
        (__bridge id)kSecAttrSynchronizable: @NO,
        (__bridge id)kSecReturnData: @YES,
        (__bridge id)kSecMatchLimit: (__bridge id)kSecMatchLimitOne,
    };
    CFTypeRef result = NULL;
    OSStatus st = SecItemCopyMatching((__bridge CFDictionaryRef)query, &result);
    if (st != errSecSuccess || !result) {
        return nil;
    }
    NSData *data = (__bridge_transfer NSData *)result;
    return [[NSString alloc] initWithData:data encoding:NSUTF8StringEncoding];
}

static void loom_keychain_save_cf_cookie(NSString *host, NSString *cookieVal) {
    if (!host || host.length == 0 || !cookieVal || cookieVal.length == 0) {
        return;
    }
    NSData *valData = [cookieVal dataUsingEncoding:NSUTF8StringEncoding];
    if (!valData) return;
    NSDictionary *query = @{
        (__bridge id)kSecClass: (__bridge id)kSecClassGenericPassword,
        (__bridge id)kSecAttrService: kLoomCfKeychainService,
        (__bridge id)kSecAttrAccount: host,
        (__bridge id)kSecAttrSynchronizable: @NO,
    };
    NSDictionary *update = @{ (__bridge id)kSecValueData: valData };
    OSStatus st = SecItemUpdate((__bridge CFDictionaryRef)query, (__bridge CFDictionaryRef)update);
    if (st == errSecItemNotFound) {
        NSMutableDictionary *add = [query mutableCopy];
        add[(__bridge id)kSecValueData] = valData;
        add[(__bridge id)kSecAttrAccessible] = (__bridge id)kSecAttrAccessibleWhenUnlockedThisDeviceOnly;
        (void)SecItemAdd((__bridge CFDictionaryRef)add, NULL);
    }
}

static void loom_keychain_delete_cf_cookie(NSString *host) {
    if (!host || host.length == 0) {
        return;
    }
    NSDictionary *query = @{
        (__bridge id)kSecClass: (__bridge id)kSecClassGenericPassword,
        (__bridge id)kSecAttrService: kLoomCfKeychainService,
        (__bridge id)kSecAttrAccount: host,
        (__bridge id)kSecAttrSynchronizable: @NO,
    };
    (void)SecItemDelete((__bridge CFDictionaryRef)query);
}

static UIViewController *loom_top_presenting_vc(void) {
    UIWindow *win = nil;
    for (UIScene *scene in [UIApplication sharedApplication].connectedScenes) {
        if (scene.activationState != UISceneActivationStateForegroundActive &&
            scene.activationState != UISceneActivationStateForegroundInactive) {
            continue;
        }
        if (![scene isKindOfClass:[UIWindowScene class]]) {
            continue;
        }
        UIWindowScene *ws = (UIWindowScene *)scene;
        for (UIWindow *w in ws.windows) {
            if (w.isKeyWindow && !w.hidden && w.rootViewController) {
                win = w;
                break;
            }
            if (!win && !w.hidden && w.rootViewController) {
                win = w;
            }
        }
        if (win) break;
    }
    if (!win) {
        return nil;
    }
    UIViewController *vc = win.rootViewController;
    while (vc.presentedViewController && !vc.presentedViewController.isBeingDismissed) {
        vc = vc.presentedViewController;
    }
    return vc;
}

static NSString *loom_ios_current_safari_ua_suffix(void) {
    NSString *ver = [UIDevice currentDevice].systemVersion ?: @"18.0";
    NSArray<NSString *> *parts = [ver componentsSeparatedByString:@"."];
    NSString *maj = (parts.count > 0 && parts[0].length > 0) ? parts[0] : @"18";
    NSString *min = (parts.count > 1 && parts[1].length > 0) ? parts[1] : @"0";
    return [NSString stringWithFormat:@"Version/%@.%@ Mobile/15E148 Safari/604.1", maj, min];
}

static BOOL loom_cf_is_benign_nav_error(NSError *error) {
    if (!error) return YES;
    if ([error.domain isEqualToString:NSURLErrorDomain] && error.code == NSURLErrorCancelled) {
        return YES;
    }
    if ([error.domain isEqualToString:@"WebKitErrorDomain"] && (error.code == 102 || error.code == 204)) {
        return YES;
    }
    return NO;
}

@interface LoomCfAuthViewController : UIViewController
    <WKNavigationDelegate, WKUIDelegate, WKHTTPCookieStoreObserver,
     UIAdaptivePresentationControllerDelegate, ASWebAuthenticationPresentationContextProviding>
@property (nonatomic, copy) NSString *targetHost;
@property (nonatomic, strong) NSURL *entryUrl;
@property (nonatomic, strong) NSURL *safariHandoffUrl;
@property (nonatomic, copy) NSString *callbackScheme;
@property (nonatomic, strong) UIStackView *topStack;
@property (nonatomic, strong) UIView *safariBar;
@property (nonatomic, strong) UIView *errorBanner;
@property (nonatomic, strong) UILabel *errorLabel;
@property (nonatomic, strong) UIView *webContainer;
@property (nonatomic, strong) WKWebView *webView;
@property (nonatomic, strong) WKWebView *popupWebView;
@property (nonatomic, strong) UIProgressView *progressView;
@property (nonatomic, strong) UIActivityIndicatorView *spinner;
@property (nonatomic, strong) UIBarButtonItem *backButton;
@property (nonatomic, strong) ASWebAuthenticationSession *safariSession;
@property (nonatomic, copy) void (^completion)(int32_t code, NSString *value);
@property (nonatomic) BOOL isZh;
@property (nonatomic) BOOL observingProgress;
@property (nonatomic) BOOL finished;
@property (nonatomic) BOOL startedLoad;
@end

@implementation LoomCfAuthViewController

- (void)viewDidLoad {
    [super viewDidLoad];
    self.isZh = loom_apple_is_zh();
    self.title = self.isZh ? @"Cloudflare Access 登录" : @"Cloudflare Access";
    self.view.backgroundColor = [UIColor systemBackgroundColor];

    UIBarButtonItem *cancelBtn = [[UIBarButtonItem alloc]
        initWithTitle:(self.isZh ? @"取消" : @"Cancel")
                style:UIBarButtonItemStylePlain
               target:self
               action:@selector(onCancelTap)];
    self.backButton = [[UIBarButtonItem alloc]
        initWithImage:[UIImage systemImageNamed:@"chevron.backward"]
                style:UIBarButtonItemStylePlain
               target:self
               action:@selector(onBackTap)];
    self.backButton.enabled = NO;
    self.navigationItem.leftBarButtonItems = @[cancelBtn, self.backButton];

    UIBarButtonItem *reloadBtn = [[UIBarButtonItem alloc]
        initWithBarButtonSystemItem:UIBarButtonSystemItemRefresh
                             target:self
                             action:@selector(onReloadTap)];
    if (self.safariHandoffUrl && self.callbackScheme.length > 0) {
        UIBarButtonItem *safariBtn = [[UIBarButtonItem alloc]
            initWithImage:[UIImage systemImageNamed:@"safari"]
                    style:UIBarButtonItemStylePlain
                   target:self
                   action:@selector(onSafariSignInTap)];
        safariBtn.accessibilityLabel = self.isZh ? @"使用 Safari 登录" : @"Sign in with Safari";
        self.navigationItem.rightBarButtonItems = @[reloadBtn, safariBtn];
    } else {
        self.navigationItem.rightBarButtonItem = reloadBtn;
    }

    self.topStack = [[UIStackView alloc] init];
    self.topStack.axis = UILayoutConstraintAxisVertical;
    self.topStack.spacing = 0.0;
    self.topStack.translatesAutoresizingMaskIntoConstraints = NO;
    [self.view addSubview:self.topStack];

    if (self.safariHandoffUrl && self.callbackScheme.length > 0) {
        self.safariBar = [self buildSafariBar];
        [self.topStack addArrangedSubview:self.safariBar];
    }

    self.errorBanner = [self buildErrorBanner];
    self.errorBanner.hidden = YES;
    [self.topStack addArrangedSubview:self.errorBanner];

    self.webContainer = [[UIView alloc] init];
    self.webContainer.translatesAutoresizingMaskIntoConstraints = NO;
    [self.view addSubview:self.webContainer];

    WKWebViewConfiguration *cfg = [[WKWebViewConfiguration alloc] init];
    cfg.websiteDataStore = [WKWebsiteDataStore defaultDataStore];
    cfg.applicationNameForUserAgent = loom_ios_current_safari_ua_suffix();
    cfg.defaultWebpagePreferences.allowsContentJavaScript = YES;
    cfg.preferences.javaScriptCanOpenWindowsAutomatically = YES;
    cfg.allowsInlineMediaPlayback = YES;

    self.webView = [[WKWebView alloc] initWithFrame:CGRectZero configuration:cfg];
    self.webView.translatesAutoresizingMaskIntoConstraints = NO;
    self.webView.allowsBackForwardNavigationGestures = YES;
    self.webView.navigationDelegate = self;
    self.webView.UIDelegate = self;
    [self.webContainer addSubview:self.webView];

    self.progressView = [[UIProgressView alloc] initWithProgressViewStyle:UIProgressViewStyleBar];
    self.progressView.translatesAutoresizingMaskIntoConstraints = NO;
    self.progressView.progress = 0.0f;
    self.progressView.hidden = YES;
    [self.view addSubview:self.progressView];

    self.spinner = [[UIActivityIndicatorView alloc] initWithActivityIndicatorStyle:UIActivityIndicatorViewStyleMedium];
    self.spinner.hidesWhenStopped = YES;
    self.spinner.translatesAutoresizingMaskIntoConstraints = NO;
    [self.webContainer addSubview:self.spinner];

    [NSLayoutConstraint activateConstraints:@[
        [self.topStack.topAnchor constraintEqualToAnchor:self.view.safeAreaLayoutGuide.topAnchor],
        [self.topStack.leadingAnchor constraintEqualToAnchor:self.view.leadingAnchor],
        [self.topStack.trailingAnchor constraintEqualToAnchor:self.view.trailingAnchor],

        [self.webContainer.topAnchor constraintEqualToAnchor:self.topStack.bottomAnchor],
        [self.webContainer.leadingAnchor constraintEqualToAnchor:self.view.leadingAnchor],
        [self.webContainer.trailingAnchor constraintEqualToAnchor:self.view.trailingAnchor],
        [self.webContainer.bottomAnchor constraintEqualToAnchor:self.view.bottomAnchor],

        [self.webView.topAnchor constraintEqualToAnchor:self.webContainer.topAnchor],
        [self.webView.leadingAnchor constraintEqualToAnchor:self.webContainer.leadingAnchor],
        [self.webView.trailingAnchor constraintEqualToAnchor:self.webContainer.trailingAnchor],
        [self.webView.bottomAnchor constraintEqualToAnchor:self.webContainer.bottomAnchor],

        [self.progressView.topAnchor constraintEqualToAnchor:self.view.safeAreaLayoutGuide.topAnchor],
        [self.progressView.leadingAnchor constraintEqualToAnchor:self.view.leadingAnchor],
        [self.progressView.trailingAnchor constraintEqualToAnchor:self.view.trailingAnchor],
        [self.progressView.heightAnchor constraintEqualToConstant:2.0],

        [self.spinner.centerXAnchor constraintEqualToAnchor:self.webContainer.centerXAnchor],
        [self.spinner.centerYAnchor constraintEqualToAnchor:self.webContainer.centerYAnchor],
    ]];

    [self.webView addObserver:self forKeyPath:@"estimatedProgress" options:NSKeyValueObservingOptionNew context:NULL];
    self.observingProgress = YES;
    [self.spinner startAnimating];

    WKHTTPCookieStore *store = cfg.websiteDataStore.httpCookieStore;
    [store addObserver:self];
    __weak typeof(self) weakSelf = self;
    [store getAllCookies:^(NSArray<NSHTTPCookie *> *cookies) {
        dispatch_group_t grp = dispatch_group_create();
        for (NSHTTPCookie *c in cookies) {
            if ([c.name isEqualToString:@"CF_Authorization"] && loom_cookie_matches_host(c, weakSelf.targetHost)) {
                dispatch_group_enter(grp);
                [store deleteCookie:c completionHandler:^{
                    dispatch_group_leave(grp);
                }];
            }
        }
        dispatch_group_notify(grp, dispatch_get_main_queue(), ^{
            __strong typeof(weakSelf) s = weakSelf;
            if (!s || s.finished) return;
            s.startedLoad = YES;
            NSMutableURLRequest *req = [NSMutableURLRequest requestWithURL:s.entryUrl
                                                               cachePolicy:NSURLRequestReloadIgnoringLocalCacheData
                                                           timeoutInterval:30.0];
            [s.webView loadRequest:req];
        });
    }];
}

- (UIView *)buildSafariBar {
    UIView *bar = [[UIView alloc] init];
    bar.backgroundColor = [UIColor secondarySystemBackgroundColor];

    UILabel *lbl = [[UILabel alloc] init];
    lbl.translatesAutoresizingMaskIntoConstraints = NO;
    lbl.font = [UIFont systemFontOfSize:13.0 weight:UIFontWeightRegular];
    lbl.textColor = [UIColor secondaryLabelColor];
    lbl.numberOfLines = 1;
    lbl.lineBreakMode = NSLineBreakByTruncatingTail;
    lbl.text = self.isZh ? @"支持 Cloudflare / Google / Apple / Passkey" : @"Use Safari for Cloudflare, Google, Apple & Passkey";
    [bar addSubview:lbl];

    UIButton *btn = [UIButton buttonWithType:UIButtonTypeSystem];
    btn.translatesAutoresizingMaskIntoConstraints = NO;
    [btn setTitle:(self.isZh ? @"Safari 登录" : @"Safari") forState:UIControlStateNormal];
    btn.titleLabel.font = [UIFont systemFontOfSize:13.0 weight:UIFontWeightSemibold];
    [btn setContentHuggingPriority:UILayoutPriorityRequired forAxis:UILayoutConstraintAxisHorizontal];
    [btn setContentCompressionResistancePriority:UILayoutPriorityRequired forAxis:UILayoutConstraintAxisHorizontal];
    [btn addTarget:self action:@selector(onSafariSignInTap) forControlEvents:UIControlEventTouchUpInside];
    [bar addSubview:btn];

    UIView *sep = [[UIView alloc] init];
    sep.translatesAutoresizingMaskIntoConstraints = NO;
    sep.backgroundColor = [UIColor separatorColor];
    [bar addSubview:sep];

    [NSLayoutConstraint activateConstraints:@[
        [lbl.leadingAnchor constraintEqualToAnchor:bar.leadingAnchor constant:16.0],
        [lbl.centerYAnchor constraintEqualToAnchor:bar.centerYAnchor],
        [lbl.trailingAnchor constraintLessThanOrEqualToAnchor:btn.leadingAnchor constant:-12.0],

        [btn.trailingAnchor constraintEqualToAnchor:bar.trailingAnchor constant:-16.0],
        [btn.topAnchor constraintEqualToAnchor:bar.topAnchor constant:8.0],
        [btn.bottomAnchor constraintEqualToAnchor:bar.bottomAnchor constant:-8.0],

        [sep.leadingAnchor constraintEqualToAnchor:bar.leadingAnchor],
        [sep.trailingAnchor constraintEqualToAnchor:bar.trailingAnchor],
        [sep.bottomAnchor constraintEqualToAnchor:bar.bottomAnchor],
        [sep.heightAnchor constraintEqualToConstant:(1.0 / [UIScreen mainScreen].scale)],
    ]];
    return bar;
}

- (UIView *)buildErrorBanner {
    UIView *banner = [[UIView alloc] init];
    banner.backgroundColor = [UIColor secondarySystemBackgroundColor];

    UILabel *lbl = [[UILabel alloc] init];
    lbl.translatesAutoresizingMaskIntoConstraints = NO;
    lbl.font = [UIFont systemFontOfSize:13.0 weight:UIFontWeightRegular];
    lbl.textColor = [UIColor systemRedColor];
    lbl.numberOfLines = 2;
    self.errorLabel = lbl;
    [banner addSubview:lbl];

    UIButton *retry = [UIButton buttonWithType:UIButtonTypeSystem];
    retry.translatesAutoresizingMaskIntoConstraints = NO;
    [retry setTitle:(self.isZh ? @"重试" : @"Retry") forState:UIControlStateNormal];
    retry.titleLabel.font = [UIFont systemFontOfSize:13.0 weight:UIFontWeightSemibold];
    [retry setContentHuggingPriority:UILayoutPriorityRequired forAxis:UILayoutConstraintAxisHorizontal];
    [retry setContentCompressionResistancePriority:UILayoutPriorityRequired forAxis:UILayoutConstraintAxisHorizontal];
    [retry addTarget:self action:@selector(onReloadTap) forControlEvents:UIControlEventTouchUpInside];
    [banner addSubview:retry];

    UIView *sep = [[UIView alloc] init];
    sep.translatesAutoresizingMaskIntoConstraints = NO;
    sep.backgroundColor = [UIColor separatorColor];
    [banner addSubview:sep];

    [NSLayoutConstraint activateConstraints:@[
        [lbl.leadingAnchor constraintEqualToAnchor:banner.leadingAnchor constant:16.0],
        [lbl.topAnchor constraintEqualToAnchor:banner.topAnchor constant:8.0],
        [lbl.bottomAnchor constraintEqualToAnchor:banner.bottomAnchor constant:-8.0],
        [lbl.trailingAnchor constraintLessThanOrEqualToAnchor:retry.leadingAnchor constant:-12.0],

        [retry.trailingAnchor constraintEqualToAnchor:banner.trailingAnchor constant:-16.0],
        [retry.centerYAnchor constraintEqualToAnchor:banner.centerYAnchor],

        [sep.leadingAnchor constraintEqualToAnchor:banner.leadingAnchor],
        [sep.trailingAnchor constraintEqualToAnchor:banner.trailingAnchor],
        [sep.bottomAnchor constraintEqualToAnchor:banner.bottomAnchor],
        [sep.heightAnchor constraintEqualToConstant:(1.0 / [UIScreen mainScreen].scale)],
    ]];
    return banner;
}

- (void)showErrorMessage:(NSString *)msg {
    NSString *prefix = self.isZh ? @"加载失败：" : @"Load failed: ";
    self.errorLabel.text = [prefix stringByAppendingString:(msg.length > 0 ? msg : @"network error")];
    self.errorBanner.hidden = NO;
}

- (void)hideErrorBanner {
    self.errorBanner.hidden = YES;
}

- (void)closePopupWebView {
    if (!self.popupWebView) return;
    WKWebView *p = self.popupWebView;
    self.popupWebView = nil;
    [p stopLoading];
    p.navigationDelegate = nil;
    p.UIDelegate = nil;
    [p removeFromSuperview];
    [self updateNavControls];
}

- (void)updateNavControls {
    WKWebView *active = self.popupWebView ?: self.webView;
    self.backButton.enabled = (self.popupWebView != nil) || active.canGoBack;
}

- (void)observeValueForKeyPath:(NSString *)keyPath
                      ofObject:(id)object
                        change:(NSDictionary<NSKeyValueChangeKey, id> *)change
                       context:(void *)context {
    (void)change;
    (void)context;
    if ([keyPath isEqualToString:@"estimatedProgress"] && object == self.webView) {
        double p = self.webView.estimatedProgress;
        if (p >= 0.995) {
            [self.progressView setProgress:1.0f animated:YES];
            dispatch_after(dispatch_time(DISPATCH_TIME_NOW, (int64_t)(0.18 * NSEC_PER_SEC)), dispatch_get_main_queue(), ^{
                if (self.webView.estimatedProgress >= 0.995) {
                    self.progressView.hidden = YES;
                    self.progressView.progress = 0.0f;
                }
            });
        } else {
            self.progressView.hidden = NO;
            [self.progressView setProgress:(float)(p < 0.08 ? 0.08 : p) animated:YES];
        }
        return;
    }
    [super observeValueForKeyPath:keyPath ofObject:object change:change context:context];
}

- (void)dealloc {
    if (_observingProgress && _webView) {
        _observingProgress = NO;
        [_webView removeObserver:self forKeyPath:@"estimatedProgress"];
    }
    [_safariSession cancel];
    _safariSession = nil;
    [_webView.configuration.websiteDataStore.httpCookieStore removeObserver:self];
    if (!_finished) {
        _finished = YES;
        void (^cb)(int32_t, NSString *) = _completion;
        _completion = nil;
        if (cb) cb(1, @"");
    }
}

- (void)completeOnceWithCode:(int32_t)code value:(NSString *)val {
    if (self.finished) {
        return;
    }
    self.finished = YES;
    if (self.safariSession) {
        [self.safariSession cancel];
        self.safariSession = nil;
    }
    if (self.observingProgress && self.webView) {
        self.observingProgress = NO;
        [self.webView removeObserver:self forKeyPath:@"estimatedProgress"];
    }
    [self closePopupWebView];
    [self.webView.configuration.websiteDataStore.httpCookieStore removeObserver:self];
    [self.webView stopLoading];
    self.webView.navigationDelegate = nil;
    self.webView.UIDelegate = nil;
    void (^cb)(int32_t, NSString *) = self.completion;
    self.completion = nil;
    NSString *outVal = val ?: @"";
    if (self.presentingViewController) {
        [self dismissViewControllerAnimated:YES completion:^{
            if (cb) cb(code, outVal);
        }];
    } else if (cb) {
        cb(code, outVal);
    }
}

- (void)onCancelTap {
    [self completeOnceWithCode:1 value:@""];
}

- (void)onBackTap {
    if (self.popupWebView) {
        if (self.popupWebView.canGoBack) {
            [self.popupWebView goBack];
        } else {
            [self closePopupWebView];
        }
        [self updateNavControls];
        return;
    }
    if (self.webView.canGoBack) {
        [self.webView goBack];
        [self updateNavControls];
    }
}

- (void)onReloadTap {
    [self hideErrorBanner];
    WKWebView *active = self.popupWebView ?: self.webView;
    if (active.URL) {
        [active reload];
    } else if (self.entryUrl) {
        [self.webView loadRequest:[NSURLRequest requestWithURL:self.entryUrl]];
    }
}

- (ASPresentationAnchor)presentationAnchorForWebAuthenticationSession:(ASWebAuthenticationSession *)session {
    (void)session;
    if (self.view.window) {
        return self.view.window;
    }
    UIViewController *top = loom_top_presenting_vc();
    return top.view.window ?: [[UIWindow alloc] init];
}

- (void)onSafariSignInTap {
    if (self.finished || !self.safariHandoffUrl || self.callbackScheme.length == 0) {
        return;
    }
    [self hideErrorBanner];
    if (self.safariSession) {
        [self.safariSession cancel];
        self.safariSession = nil;
    }
    __weak typeof(self) weakSelf = self;
    ASWebAuthenticationSession *sess = [[ASWebAuthenticationSession alloc]
        initWithURL:self.safariHandoffUrl
        callbackURLScheme:self.callbackScheme
        completionHandler:^(NSURL * _Nullable callbackURL, NSError * _Nullable error) {
            dispatch_async(dispatch_get_main_queue(), ^{
                __strong typeof(weakSelf) s = weakSelf;
                if (!s || s.finished) return;
                s.safariSession = nil;
                if (callbackURL && callbackURL.absoluteString.length > 0) {
                    [s completeOnceWithCode:3 value:callbackURL.absoluteString];
                    return;
                }
                if (error && !([error.domain isEqualToString:ASWebAuthenticationSessionErrorDomain]
                               && error.code == ASWebAuthenticationSessionErrorCodeCanceledLogin)) {
                    [s showErrorMessage:error.localizedDescription ?: @"Safari sign-in failed"];
                }
            });
        }];
    sess.presentationContextProvider = self;
    sess.prefersEphemeralWebBrowserSession = NO;
    self.safariSession = sess;
    if (![sess start]) {
        self.safariSession = nil;
        [self showErrorMessage:(self.isZh ? @"无法启动 Safari 登录" : @"Unable to start Safari sign-in")];
    }
}

- (void)presentationControllerDidDismiss:(UIPresentationController *)presentationController {
    (void)presentationController;
    [self completeOnceWithCode:1 value:@""];
}

- (BOOL)tryAcceptCookie:(NSHTTPCookie *)cookie {
    if (!cookie || !self.startedLoad || self.finished) {
        return NO;
    }
    if (![cookie.name isEqualToString:@"CF_Authorization"] || cookie.value.length == 0) {
        return NO;
    }
    if (!loom_cookie_matches_host(cookie, self.targetHost)) {
        return NO;
    }
    if (cookie.expiresDate && [cookie.expiresDate timeIntervalSinceNow] <= 5.0) {
        return NO;
    }
    NSDate *jwtExp = loom_jwt_exp_date_or_nil(cookie.value);
    if (jwtExp && [jwtExp timeIntervalSinceNow] <= 5.0) {
        return NO;
    }
    [self completeOnceWithCode:0 value:cookie.value];
    return YES;
}

- (void)inspectCookieStore {
    if (!self.startedLoad || self.finished) {
        return;
    }
    __weak typeof(self) weakSelf = self;
    [self.webView.configuration.websiteDataStore.httpCookieStore getAllCookies:^(NSArray<NSHTTPCookie *> *cookies) {
        __strong typeof(weakSelf) s = weakSelf;
        if (!s || s.finished || !s.startedLoad) return;
        for (NSHTTPCookie *c in cookies) {
            if ([s tryAcceptCookie:c]) {
                return;
            }
        }
    }];
}

- (void)cookiesDidChangeInCookieStore:(WKHTTPCookieStore *)cookieStore {
    (void)cookieStore;
    [self inspectCookieStore];
}

- (void)webView:(WKWebView *)webView
decidePolicyForNavigationAction:(WKNavigationAction *)navigationAction
    preferences:(WKWebpagePreferences *)preferences
decisionHandler:(void (^)(WKNavigationActionPolicy, WKWebpagePreferences *))decisionHandler {
    (void)webView;
    preferences.allowsContentJavaScript = YES;
    NSURL *url = navigationAction.request.URL;
    if (!url || url.absoluteString.length == 0) {
        decisionHandler(WKNavigationActionPolicyAllow, preferences);
        return;
    }
    int32_t kind = loom_ios_cf_classify_nav_url(url.absoluteString.UTF8String);
    if (kind == 0) {
        decisionHandler(WKNavigationActionPolicyAllow, preferences);
        return;
    }
    if (kind == 1) {
        [[UIApplication sharedApplication] openURL:url options:@{} completionHandler:nil];
        decisionHandler(WKNavigationActionPolicyCancel, preferences);
        return;
    }
    decisionHandler(WKNavigationActionPolicyCancel, preferences);
}

- (void)webView:(WKWebView *)webView didStartProvisionalNavigation:(WKNavigation *)navigation {
    (void)webView;
    (void)navigation;
    [self hideErrorBanner];
    self.progressView.hidden = NO;
    if (self.progressView.progress < 0.08f) {
        [self.progressView setProgress:0.08f animated:YES];
    }
    [self.spinner startAnimating];
    [self updateNavControls];
}

- (void)webView:(WKWebView *)webView didCommitNavigation:(WKNavigation *)navigation {
    (void)webView;
    (void)navigation;
    [self updateNavControls];
}

- (void)webView:(WKWebView *)webView
decidePolicyForNavigationResponse:(WKNavigationResponse *)navigationResponse
decisionHandler:(void (^)(WKNavigationResponsePolicy))decisionHandler {
    (void)webView;
    if (self.startedLoad && !self.finished && [navigationResponse.response isKindOfClass:[NSHTTPURLResponse class]]) {
        NSHTTPURLResponse *httpResp = (NSHTTPURLResponse *)navigationResponse.response;
        if (httpResp.URL) {
            NSArray<NSHTTPCookie *> *respCookies =
                [NSHTTPCookie cookiesWithResponseHeaderFields:httpResp.allHeaderFields forURL:httpResp.URL];
            for (NSHTTPCookie *c in respCookies) {
                if ([self tryAcceptCookie:c]) {
                    decisionHandler(WKNavigationResponsePolicyCancel);
                    return;
                }
            }
        }
    }
    decisionHandler(WKNavigationResponsePolicyAllow);
}

- (void)webView:(WKWebView *)webView didFinishNavigation:(WKNavigation *)navigation {
    (void)navigation;
    [self.spinner stopAnimating];
    [self updateNavControls];
    if (webView.URL) {
        [self inspectCookieStore];
    }
}

- (void)webView:(WKWebView *)webView didFailProvisionalNavigation:(WKNavigation *)navigation withError:(NSError *)error {
    (void)webView;
    (void)navigation;
    [self.spinner stopAnimating];
    self.progressView.hidden = YES;
    [self updateNavControls];
    if (!loom_cf_is_benign_nav_error(error)) {
        [self showErrorMessage:error.localizedDescription];
    }
}

- (void)webView:(WKWebView *)webView didFailNavigation:(WKNavigation *)navigation withError:(NSError *)error {
    (void)webView;
    (void)navigation;
    [self.spinner stopAnimating];
    self.progressView.hidden = YES;
    [self updateNavControls];
    if (!loom_cf_is_benign_nav_error(error)) {
        [self showErrorMessage:error.localizedDescription];
    }
}

- (void)webViewWebContentProcessDidTerminate:(WKWebView *)webView {
    [self.spinner stopAnimating];
    self.progressView.hidden = YES;
    if (!self.finished) {
        [webView reload];
    }
}

- (WKWebView *)webView:(WKWebView *)webView
createWebViewWithConfiguration:(WKWebViewConfiguration *)configuration
   forNavigationAction:(WKNavigationAction *)navigationAction
        windowFeatures:(WKWindowFeatures *)windowFeatures {
    (void)webView;
    (void)windowFeatures;
    (void)navigationAction;
    if (self.finished) {
        return nil;
    }
    // Preserve `window.opener`, `postMessage`, `window.open("", ...)` and shared
    // cookies by mounting a genuine child WKWebView with WebKit's configuration.
    [self closePopupWebView];
    WKWebView *popup = [[WKWebView alloc] initWithFrame:CGRectZero configuration:configuration];
    popup.translatesAutoresizingMaskIntoConstraints = NO;
    popup.allowsBackForwardNavigationGestures = YES;
    popup.navigationDelegate = self;
    popup.UIDelegate = self;
    [self.webContainer addSubview:popup];
    [NSLayoutConstraint activateConstraints:@[
        [popup.topAnchor constraintEqualToAnchor:self.webContainer.topAnchor],
        [popup.leadingAnchor constraintEqualToAnchor:self.webContainer.leadingAnchor],
        [popup.trailingAnchor constraintEqualToAnchor:self.webContainer.trailingAnchor],
        [popup.bottomAnchor constraintEqualToAnchor:self.webContainer.bottomAnchor],
    ]];
    self.popupWebView = popup;
    [self updateNavControls];
    return popup;
}

- (void)webViewDidClose:(WKWebView *)webView {
    if (webView == self.popupWebView) {
        [self closePopupWebView];
        [self inspectCookieStore];
    }
}

- (void)webView:(WKWebView *)webView
runJavaScriptAlertPanelWithMessage:(NSString *)message
initiatedByFrame:(WKFrameInfo *)frame
completionHandler:(void (^)(void))completionHandler {
    (void)webView;
    (void)frame;
    if (self.finished || !self.view.window) {
        completionHandler();
        return;
    }
    UIAlertController *ac = [UIAlertController alertControllerWithTitle:nil
                                                                message:message
                                                         preferredStyle:UIAlertControllerStyleAlert];
    [ac addAction:[UIAlertAction actionWithTitle:(self.isZh ? @"确定" : @"OK")
                                           style:UIAlertActionStyleDefault
                                         handler:^(__unused UIAlertAction *a) {
        completionHandler();
    }]];
    [self presentViewController:ac animated:YES completion:nil];
}

- (void)webView:(WKWebView *)webView
runJavaScriptConfirmPanelWithMessage:(NSString *)message
initiatedByFrame:(WKFrameInfo *)frame
completionHandler:(void (^)(BOOL))completionHandler {
    (void)webView;
    (void)frame;
    if (self.finished || !self.view.window) {
        completionHandler(NO);
        return;
    }
    UIAlertController *ac = [UIAlertController alertControllerWithTitle:nil
                                                                message:message
                                                         preferredStyle:UIAlertControllerStyleAlert];
    [ac addAction:[UIAlertAction actionWithTitle:(self.isZh ? @"取消" : @"Cancel")
                                           style:UIAlertActionStyleCancel
                                         handler:^(__unused UIAlertAction *a) {
        completionHandler(NO);
    }]];
    [ac addAction:[UIAlertAction actionWithTitle:(self.isZh ? @"确定" : @"OK")
                                           style:UIAlertActionStyleDefault
                                         handler:^(__unused UIAlertAction *a) {
        completionHandler(YES);
    }]];
    [self presentViewController:ac animated:YES completion:nil];
}

- (void)webView:(WKWebView *)webView
runJavaScriptTextInputPanelWithPrompt:(NSString *)prompt
    defaultText:(NSString *)defaultText
initiatedByFrame:(WKFrameInfo *)frame
completionHandler:(void (^)(NSString * _Nullable))completionHandler {
    (void)webView;
    (void)frame;
    if (self.finished || !self.view.window) {
        completionHandler(nil);
        return;
    }
    UIAlertController *ac = [UIAlertController alertControllerWithTitle:nil
                                                                message:prompt
                                                         preferredStyle:UIAlertControllerStyleAlert];
    [ac addTextFieldWithConfigurationHandler:^(UITextField *tf) {
        tf.text = defaultText;
    }];
    [ac addAction:[UIAlertAction actionWithTitle:(self.isZh ? @"取消" : @"Cancel")
                                           style:UIAlertActionStyleCancel
                                         handler:^(__unused UIAlertAction *a) {
        completionHandler(nil);
    }]];
    [ac addAction:[UIAlertAction actionWithTitle:(self.isZh ? @"确定" : @"OK")
                                           style:UIAlertActionStyleDefault
                                         handler:^(__unused UIAlertAction *a) {
        completionHandler(ac.textFields.firstObject.text ?: @"");
    }]];
    [self presentViewController:ac animated:YES completion:nil];
}

@end

#endif

int32_t loom_ios_cf_cookie_load(
    const char *api_base_c,
    uint8_t **out_buf,
    int32_t *out_len
) {
    if (!out_buf || !out_len) {
        return 0;
    }
    *out_buf = NULL;
    *out_len = 0;
    @autoreleasepool {
        NSString *host = loom_api_base_host(api_base_c);
        if (!host) {
            return 0;
        }
        NSString *val = nil;
#if TARGET_OS_IPHONE
        val = loom_keychain_load_cf_cookie(host);
#endif
        if (!val || val.length == 0) {
            return 0;
        }
        NSDate *jwtExp = loom_jwt_exp_date_or_nil(val);
        if (jwtExp && [jwtExp timeIntervalSinceNow] <= 10.0) {
#if TARGET_OS_IPHONE
            loom_keychain_delete_cf_cookie(host);
#endif
            return 0;
        }
        loom_copy_nsstring_out(val, out_buf, out_len);
        return 1;
    }
}

int32_t loom_ios_cf_cookie_save(const char *api_base_c, const char *cookie_value_c) {
    if (!api_base_c || !cookie_value_c || cookie_value_c[0] == '\0') {
        return -1;
    }
    @autoreleasepool {
        NSString *host = loom_api_base_host(api_base_c);
        NSString *val = [NSString stringWithUTF8String:cookie_value_c];
        if (!host || !val || val.length == 0) {
            return -1;
        }
#if TARGET_OS_IPHONE
        loom_keychain_save_cf_cookie(host, val);
#endif
        return 0;
    }
}

void loom_ios_cf_cookie_clear(const char *api_base_c) {
    @autoreleasepool {
        NSString *host = loom_api_base_host(api_base_c);
        if (!host) {
            return;
        }
#if TARGET_OS_IPHONE
        loom_keychain_delete_cf_cookie(host);
#endif
    }
}

int32_t loom_ios_cf_auth_present_v2(
    const char *api_base_c,
    const char *login_url_c,
    const char *safari_handoff_url_c,
    const char *callback_scheme_c,
    uint8_t **out_buf,
    int32_t *out_len
) {
    (void)login_url_c;
    if (!out_buf || !out_len) {
        return -1;
    }
    *out_buf = NULL;
    *out_len = 0;
#if TARGET_OS_IPHONE
    @autoreleasepool {
        NSString *baseStr = api_base_c ? [NSString stringWithUTF8String:api_base_c] : @"";
        while ([baseStr hasSuffix:@"/"]) {
            baseStr = [baseStr substringToIndex:baseStr.length - 1];
        }
        NSString *host = loom_api_base_host(api_base_c);
        NSURL *entryUrl = [NSURL URLWithString:[baseStr stringByAppendingString:@"/api/health"]];
        if (!host || !entryUrl) {
            loom_copy_nsstring_out(@"invalid origin for Cloudflare Access", out_buf, out_len);
            return -1;
        }
        NSURL *handoffUrl = nil;
        if (safari_handoff_url_c && safari_handoff_url_c[0] != '\0') {
            NSString *hs = [NSString stringWithUTF8String:safari_handoff_url_c];
            handoffUrl = hs ? [NSURL URLWithString:hs] : nil;
        }
        NSString *cbScheme = nil;
        if (callback_scheme_c && callback_scheme_c[0] != '\0') {
            cbScheme = [NSString stringWithUTF8String:callback_scheme_c];
        }

        __block int32_t resultCode = 2;
        __block NSString *resultVal = @"";
        dispatch_semaphore_t sem = dispatch_semaphore_create(0);

        dispatch_async(dispatch_get_main_queue(), ^{
            if ([UIApplication sharedApplication].applicationState == UIApplicationStateBackground) {
                resultCode = 2;
                dispatch_semaphore_signal(sem);
                return;
            }
            UIViewController *presenter = loom_top_presenting_vc();
            if (!presenter) {
                resultCode = 2;
                dispatch_semaphore_signal(sem);
                return;
            }
            [presenter.view endEditing:YES];

            LoomCfAuthViewController *authVc = [[LoomCfAuthViewController alloc] init];
            authVc.targetHost = host;
            authVc.entryUrl = entryUrl;
            authVc.safariHandoffUrl = handoffUrl;
            authVc.callbackScheme = cbScheme;
            authVc.completion = ^(int32_t code, NSString *val) {
                resultCode = code;
                resultVal = val ?: @"";
                dispatch_semaphore_signal(sem);
            };
            UINavigationController *nav = [[UINavigationController alloc] initWithRootViewController:authVc];
            nav.modalPresentationStyle = UIModalPresentationPageSheet;
            nav.presentationController.delegate = authVc;
            [presenter presentViewController:nav animated:YES completion:nil];
        });

        dispatch_semaphore_wait(sem, DISPATCH_TIME_FOREVER);
        if (resultCode == 0 && resultVal.length > 0) {
            (void)loom_ios_cf_cookie_save(api_base_c, resultVal.UTF8String);
            loom_copy_nsstring_out(resultVal, out_buf, out_len);
            return 0;
        }
        if (resultVal.length > 0) {
            loom_copy_nsstring_out(resultVal, out_buf, out_len);
        }
        return resultCode;
    }
#else
    (void)api_base_c;
    (void)safari_handoff_url_c;
    (void)callback_scheme_c;
    return 2;
#endif
}

// ---------------------------------------------------------------------------
// 6. Thread-Safe Network.framework Path Monitor (`loom_net_monitor_*`)
// ---------------------------------------------------------------------------

static pthread_mutex_t g_net_mu = PTHREAD_MUTEX_INITIALIZER;
static pthread_cond_t g_net_cond = PTHREAD_COND_INITIALIZER;
static nw_path_monitor_t g_net_monitor = nil;
static dispatch_queue_t g_net_queue = nil;
static int32_t g_net_started = 0;
static int64_t g_net_generation = 0;
static int32_t g_net_satisfied = 1;
static char g_net_kind[16] = "other";
static char g_net_sig[128] = "";
static int32_t g_net_expensive = 0;
static int32_t g_net_constrained = 0;

static void loom_net_monitor_attach_locked(nw_path_monitor_t mon, dispatch_queue_t q) {
    nw_path_monitor_set_update_handler(mon, ^(nw_path_t path) {
        nw_path_status_t st = nw_path_get_status(path);
        int32_t sat = (st == nw_path_status_satisfied) ? 1 : 0;
        const char *kind = "none";
        if (sat) {
            if (nw_path_uses_interface_type(path, nw_interface_type_wifi)) {
                kind = "wifi";
            } else if (nw_path_uses_interface_type(path, nw_interface_type_cellular)) {
                kind = "cellular";
            } else if (nw_path_uses_interface_type(path, nw_interface_type_wired)) {
                kind = "wired";
            } else {
                kind = "other";
            }
        }
        // Build a lightweight interface signature (active interface names/indices + v4/v6 flags)
        // so Wi-Fi A -> Wi-Fi B, hotspot, and VPN (`utun*`) transitions trigger a path switch
        // even when `interfaceKind` stays `"wifi"` or `"cellular"`.
        char sigBuf[128];
        char *sig = sigBuf;
        const size_t sigCap = sizeof(sigBuf);
        __block size_t pos = 0;
        sig[0] = '\0';
        int hasV4 = nw_path_has_ipv4(path) ? 1 : 0;
        int hasV6 = nw_path_has_ipv6(path) ? 1 : 0;
        pos += (size_t)snprintf(sig + pos, sigCap - pos, "v4=%d;v6=%d;", hasV4, hasV6);
        nw_path_enumerate_interfaces(path, ^bool(nw_interface_t iface) {
            const char *name = nw_interface_get_name(iface);
            uint32_t idx = nw_interface_get_index(iface);
            if (name && pos + 20 < sigCap) {
                int w = snprintf(sig + pos, sigCap - pos, "%s:%u,", name, idx);
                if (w > 0 && (size_t)w < sigCap - pos) pos += (size_t)w;
            }
            return true;
        });
        int32_t exp = nw_path_is_expensive(path) ? 1 : 0;
        int32_t con = nw_path_is_constrained(path) ? 1 : 0;

        pthread_mutex_lock(&g_net_mu);
        if (g_net_started && g_net_monitor == mon) {
            g_net_generation += 1;
            g_net_satisfied = sat;
            snprintf(g_net_kind, sizeof(g_net_kind), "%s", kind);
            snprintf(g_net_sig, sizeof(g_net_sig), "%s", sig);
            g_net_expensive = exp;
            g_net_constrained = con;
            pthread_cond_broadcast(&g_net_cond);
        }
        pthread_mutex_unlock(&g_net_mu);
    });
    nw_path_monitor_set_queue(mon, q);
    nw_path_monitor_start(mon);
}

int32_t loom_net_monitor_start(void) {
    pthread_mutex_lock(&g_net_mu);
    if (g_net_started) {
        pthread_mutex_unlock(&g_net_mu);
        return 0;
    }
    nw_path_monitor_t mon = nw_path_monitor_create();
    dispatch_queue_t q = dispatch_queue_create("dev.loomd.netmon", DISPATCH_QUEUE_SERIAL);
    if (!mon || !q) {
        if (mon) {
            nw_path_monitor_cancel(mon);
        }
        pthread_mutex_unlock(&g_net_mu);
        return -1;
    }
    g_net_monitor = mon;
    g_net_queue = q;
    g_net_started = 1;
    loom_net_monitor_attach_locked(mon, q);
    pthread_mutex_unlock(&g_net_mu);
    return 0;
}

/// Force Network.framework to re-evaluate the active path (e.g. immediately on foreground wake)
/// without resetting `g_net_generation` so active observers continue monotonically.
int32_t loom_net_monitor_refresh(void) {
    pthread_mutex_lock(&g_net_mu);
    if (!g_net_started) {
        pthread_mutex_unlock(&g_net_mu);
        return loom_net_monitor_start();
    }
    nw_path_monitor_t fresh = nw_path_monitor_create();
    if (!fresh) {
        pthread_mutex_unlock(&g_net_mu);
        return -1;
    }
    nw_path_monitor_t prev = g_net_monitor;
    dispatch_queue_t q = g_net_queue;
    if (!q) {
        q = dispatch_queue_create("dev.loomd.netmon", DISPATCH_QUEUE_SERIAL);
        g_net_queue = q;
    }
    g_net_monitor = fresh;
    loom_net_monitor_attach_locked(fresh, q);
    pthread_mutex_unlock(&g_net_mu);
    if (prev) {
        nw_path_monitor_cancel(prev);
    }
    return 0;
}

void loom_net_monitor_stop(void) {
    pthread_mutex_lock(&g_net_mu);
    nw_path_monitor_t mon = g_net_monitor;
    g_net_started = 0;
    g_net_monitor = nil;
    g_net_queue = nil;
    g_net_generation = 0;
    g_net_satisfied = 1;
    snprintf(g_net_kind, sizeof(g_net_kind), "other");
    g_net_sig[0] = '\0';
    g_net_expensive = 0;
    g_net_constrained = 0;
    pthread_cond_broadcast(&g_net_cond);
    pthread_mutex_unlock(&g_net_mu);

    if (mon) {
        nw_path_monitor_cancel(mon);
    }
}

int32_t loom_net_monitor_snapshot(uint8_t **out_buf, int32_t *out_len) {
    if (!out_buf || !out_len) {
        return -1;
    }
    *out_buf = NULL;
    *out_len = 0;

    pthread_mutex_lock(&g_net_mu);
    int64_t gen = g_net_generation;
    int32_t sat = g_net_satisfied;
    char kind[16];
    snprintf(kind, sizeof(kind), "%s", g_net_kind);
    char sig[128];
    snprintf(sig, sizeof(sig), "%s", g_net_sig);
    int32_t exp = g_net_expensive;
    int32_t con = g_net_constrained;
    pthread_mutex_unlock(&g_net_mu);

    char tmp[384];
    int n = snprintf(
        tmp,
        sizeof(tmp),
        "{\"generation\":%lld,\"satisfied\":%s,\"interfaceKind\":\"%s\",\"interfaceSig\":\"%s\",\"isExpensive\":%s,\"isConstrained\":%s}",
        (long long)gen,
        sat ? "true" : "false",
        kind,
        sig,
        exp ? "true" : "false",
        con ? "true" : "false"
    );
    if (n <= 0 || (size_t)n >= sizeof(tmp)) {
        return -1;
    }
    return loom_copy_bytes_out(tmp, (size_t)n, out_buf, out_len);
}

int32_t loom_net_monitor_wait(int64_t last_gen, int32_t timeout_ms) {
    pthread_mutex_lock(&g_net_mu);
    if (!g_net_started) {
        pthread_mutex_unlock(&g_net_mu);
        return -1;
    }
    if (g_net_generation != last_gen) {
        pthread_mutex_unlock(&g_net_mu);
        return 1;
    }
    if (timeout_ms > 0) {
        struct timespec ts;
        ts.tv_sec = (time_t)(timeout_ms / 1000);
        ts.tv_nsec = (long)((timeout_ms % 1000) * 1000000LL);
        pthread_cond_timedwait_relative_np(&g_net_cond, &g_net_mu, &ts);
    }
    int32_t changed = (!g_net_started) ? -1 : ((g_net_generation != last_gen) ? 1 : 0);
    pthread_mutex_unlock(&g_net_mu);
    return changed;
}

// ---------------------------------------------------------------------------
// 7. Thread-Safe Network.framework Bonjour/mDNS Browser (`loom_mdns_browser_*`)
// ---------------------------------------------------------------------------

@interface LoomMdnsPeer : NSObject
@property(nonatomic, copy) NSString *name;
@property(nonatomic, copy) NSString *regtype;
@property(nonatomic, copy) NSString *domain;
@property(nonatomic, assign) uint16_t port;
@property(nonatomic, copy) NSString *hostTarget;
@property(nonatomic, strong) NSMutableOrderedSet<NSString *> *addrs;
@property(nonatomic, strong) NSMutableDictionary<NSString *, NSString *> *txt;
@property(nonatomic, assign) DNSServiceRef resolveRef;
@property(nonatomic, assign) DNSServiceRef addrRef;
@property(nonatomic, assign) uint64_t sessionId;
@property(nonatomic, assign) uint64_t resolveSeq;
- (void)cancelResolveRef;
- (void)cancelAddrRef;
- (void)cancelRefs;
@end

@implementation LoomMdnsPeer
- (instancetype)initWithName:(NSString *)name regtype:(NSString *)regtype domain:(NSString *)domain sessionId:(uint64_t)sessionId {
    self = [super init];
    if (!self) return nil;
    _name = [name copy];
    _regtype = [regtype copy];
    _domain = [domain copy];
    _port = 0;
    _hostTarget = @"";
    _addrs = [NSMutableOrderedSet orderedSet];
    _txt = [NSMutableDictionary dictionary];
    _resolveRef = NULL;
    _addrRef = NULL;
    _sessionId = sessionId;
    _resolveSeq = 0;
    return self;
}
- (void)cancelResolveRef {
    if (_resolveRef != NULL) {
        DNSServiceRefDeallocate(_resolveRef);
        _resolveRef = NULL;
    }
}
- (void)cancelAddrRef {
    if (_addrRef != NULL) {
        DNSServiceRefDeallocate(_addrRef);
        _addrRef = NULL;
    }
}
- (void)cancelRefs {
    [self cancelResolveRef];
    [self cancelAddrRef];
}
- (void)dealloc {
    [self cancelRefs];
}
@end

static pthread_mutex_t g_mdns_mu = PTHREAD_MUTEX_INITIALIZER;
static pthread_cond_t g_mdns_cond = PTHREAD_COND_INITIALIZER;
static dispatch_queue_t g_mdns_queue = nil;
static nw_browser_t g_mdns_browser = nil;
static NSMutableDictionary<NSString *, LoomMdnsPeer *> *g_mdns_peers = nil;
static NSString *g_mdns_snapshot_json = nil;
static int32_t g_mdns_started = 0;
static int64_t g_mdns_generation = 0;
static uint64_t g_mdns_session_id = 0;

static dispatch_queue_t loom_mdns_queue(void) {
    static dispatch_once_t onceToken;
    dispatch_once(&onceToken, ^{
        g_mdns_queue = dispatch_queue_create("dev.loomd.mdns", DISPATCH_QUEUE_SERIAL);
    });
    return g_mdns_queue;
}

static void loom_mdns_publish_snapshot_on_queue(void) {
    NSMutableArray *peerArray = [NSMutableArray array];
    for (NSString *key in g_mdns_peers) {
        LoomMdnsPeer *p = g_mdns_peers[key];
        if (!p) continue;
        [peerArray addObject:@{
            @"name": p.name ?: @"",
            @"port": @((NSInteger)p.port),
            @"addrs": p.addrs.array ?: @[],
            @"txt": [p.txt copy] ?: @{},
        }];
    }
    pthread_mutex_lock(&g_mdns_mu);
    g_mdns_generation += 1;
    int64_t gen = g_mdns_generation;
    NSDictionary *root = @{
        @"generation": @(gen),
        @"peers": peerArray,
    };
    NSError *jsonErr = nil;
    NSData *data = [NSJSONSerialization dataWithJSONObject:root options:0 error:&jsonErr];
    if (data && !jsonErr) {
        g_mdns_snapshot_json = [[NSString alloc] initWithData:data encoding:NSUTF8StringEncoding];
    } else {
        g_mdns_snapshot_json = [NSString stringWithFormat:@"{\"generation\":%lld,\"peers\":[]}", (long long)gen];
    }
    pthread_cond_broadcast(&g_mdns_cond);
    pthread_mutex_unlock(&g_mdns_mu);
}

static void loom_mdns_parse_raw_txt(const unsigned char *txtRecord, uint16_t txtLen, NSMutableDictionary<NSString *, NSString *> *dst) {
    if (!txtRecord || txtLen == 0 || !dst) return;
    uint16_t count = TXTRecordGetCount(txtLen, txtRecord);
    for (uint16_t i = 0; i < count; i++) {
        char keyBuf[256];
        uint8_t valLen = 0;
        const void *valPtr = NULL;
        if (TXTRecordGetItemAtIndex(txtLen, txtRecord, i, sizeof(keyBuf), keyBuf, &valLen, &valPtr) == kDNSServiceErr_NoError) {
            NSString *k = [NSString stringWithUTF8String:keyBuf];
            if (!k || k.length == 0) continue;
            NSString *v = @"";
            if (valPtr && valLen > 0) {
                NSString *decoded = [[NSString alloc] initWithBytes:valPtr length:valLen encoding:NSUTF8StringEncoding];
                if (decoded) v = decoded;
            }
            dst[k] = v;
        }
    }
}

static void DNSSD_API loom_mdns_addr_cb(
    DNSServiceRef sdRef,
    DNSServiceFlags flags,
    uint32_t interfaceIndex,
    DNSServiceErrorType errorCode,
    const char *hostname,
    const struct sockaddr *address,
    uint32_t ttl,
    void *context
) {
    (void)sdRef;
    (void)interfaceIndex;
    (void)hostname;
    (void)ttl;
    LoomMdnsPeer *peer = (__bridge LoomMdnsPeer *)context;
    if (!peer || peer.sessionId != g_mdns_session_id) return;
    if (g_mdns_peers[peer.name] != peer) return;

    BOOL changed = NO;
    if (errorCode == kDNSServiceErr_NoError && address != NULL) {
        char buf[INET6_ADDRSTRLEN];
        buf[0] = '\0';
        if (address->sa_family == AF_INET) {
            const struct sockaddr_in *sin = (const struct sockaddr_in *)address;
            inet_ntop(AF_INET, &sin->sin_addr, buf, sizeof(buf));
        } else if (address->sa_family == AF_INET6) {
            const struct sockaddr_in6 *sin6 = (const struct sockaddr_in6 *)address;
            inet_ntop(AF_INET6, &sin6->sin6_addr, buf, sizeof(buf));
        }
        if (buf[0] != '\0') {
            NSString *ip = [NSString stringWithUTF8String:buf];
            if (ip.length > 0) {
                if ((flags & kDNSServiceFlagsAdd) != 0) {
                    if (![peer.addrs containsObject:ip]) {
                        [peer.addrs addObject:ip];
                        changed = YES;
                    }
                } else {
                    if ([peer.addrs containsObject:ip]) {
                        [peer.addrs removeObject:ip];
                        changed = YES;
                    }
                }
            }
        }
    }
    if (changed) {
        loom_mdns_publish_snapshot_on_queue();
    }
}

static void DNSSD_API loom_mdns_resolve_cb(
    DNSServiceRef sdRef,
    DNSServiceFlags flags,
    uint32_t interfaceIndex,
    DNSServiceErrorType errorCode,
    const char *fullname,
    const char *hosttarget,
    uint16_t port_net,
    uint16_t txtLen,
    const unsigned char *txtRecord,
    void *context
) {
    (void)sdRef;
    (void)flags;
    (void)interfaceIndex;
    (void)fullname;
    LoomMdnsPeer *peer = (__bridge LoomMdnsPeer *)context;
    if (!peer || peer.sessionId != g_mdns_session_id) return;
    if (g_mdns_peers[peer.name] != peer) return;

    [peer cancelResolveRef];
    if (errorCode != kDNSServiceErr_NoError || !hosttarget || hosttarget[0] == '\0') {
        return;
    }

    uint16_t hostPort = ntohs(port_net);
    peer.port = hostPort;
    peer.hostTarget = [NSString stringWithUTF8String:hosttarget] ?: @"";
    if (txtRecord && txtLen > 0) {
        NSMutableDictionary<NSString *, NSString *> *parsed = [NSMutableDictionary dictionary];
        loom_mdns_parse_raw_txt(txtRecord, txtLen, parsed);
        if (parsed.count > 0) {
            peer.txt = parsed;
        }
    }

    [peer cancelAddrRef];
    DNSServiceRef addrRef = NULL;
    DNSServiceErrorType err = DNSServiceGetAddrInfo(
        &addrRef,
        0,
        kDNSServiceInterfaceIndexAny,
        kDNSServiceProtocol_IPv4 | kDNSServiceProtocol_IPv6,
        hosttarget,
        loom_mdns_addr_cb,
        (__bridge void *)peer
    );
    if (err == kDNSServiceErr_NoError && addrRef != NULL) {
        if (DNSServiceSetDispatchQueue(addrRef, loom_mdns_queue()) == kDNSServiceErr_NoError) {
            peer.addrRef = addrRef;
            uint64_t expectedSession = peer.sessionId;
            uint64_t expectedSeq = peer.resolveSeq;
            NSString *peerName = [peer.name copy];
            dispatch_after(
                dispatch_time(DISPATCH_TIME_NOW, (int64_t)(450 * NSEC_PER_MSEC)),
                loom_mdns_queue(),
                ^{
                    if (g_mdns_session_id != expectedSession) return;
                    LoomMdnsPeer *cur = g_mdns_peers[peerName];
                    if (cur == peer && cur.resolveSeq == expectedSeq) {
                        [cur cancelAddrRef];
                    }
                }
            );
        } else {
            DNSServiceRefDeallocate(addrRef);
        }
    }
    loom_mdns_publish_snapshot_on_queue();
}

static void loom_mdns_trigger_resolve_on_queue(LoomMdnsPeer *peer) {
    if (!peer || peer.name.length == 0) return;
    [peer cancelRefs];
    peer.resolveSeq += 1;
    uint64_t expectedSession = peer.sessionId;
    uint64_t expectedSeq = peer.resolveSeq;
    NSString *peerName = [peer.name copy];

    DNSServiceRef resolveRef = NULL;
    DNSServiceErrorType err = DNSServiceResolve(
        &resolveRef,
        0,
        kDNSServiceInterfaceIndexAny,
        peer.name.UTF8String,
        peer.regtype.UTF8String,
        peer.domain.UTF8String,
        loom_mdns_resolve_cb,
        (__bridge void *)peer
    );
    if (err == kDNSServiceErr_NoError && resolveRef != NULL) {
        if (DNSServiceSetDispatchQueue(resolveRef, loom_mdns_queue()) == kDNSServiceErr_NoError) {
            peer.resolveRef = resolveRef;
            dispatch_after(
                dispatch_time(DISPATCH_TIME_NOW, (int64_t)(800 * NSEC_PER_MSEC)),
                loom_mdns_queue(),
                ^{
                    if (g_mdns_session_id != expectedSession) return;
                    LoomMdnsPeer *cur = g_mdns_peers[peerName];
                    if (cur == peer && cur.resolveSeq == expectedSeq) {
                        [cur cancelResolveRef];
                    }
                }
            );
        } else {
            DNSServiceRefDeallocate(resolveRef);
        }
    }
}

static void loom_mdns_apply_nw_txt(nw_browse_result_t result, NSMutableDictionary<NSString *, NSString *> *dst) {
    if (!result || !dst) return;
    nw_txt_record_t txtObj = nw_browse_result_copy_txt_record_object(result);
    if (!txtObj) return;
    nw_txt_record_apply(txtObj, ^bool(const char *key, nw_txt_record_find_key_t found, const uint8_t *value, size_t value_len) {
        if (!key || key[0] == '\0') return true;
        if (found == nw_txt_record_find_key_non_empty_value && value && value_len > 0) {
            NSString *k = [NSString stringWithUTF8String:key];
            NSString *v = [[NSString alloc] initWithBytes:value length:value_len encoding:NSUTF8StringEncoding];
            if (k && v) {
                dst[k] = v;
            }
        } else if (found == nw_txt_record_find_key_empty_value || found == nw_txt_record_find_key_no_value) {
            NSString *k = [NSString stringWithUTF8String:key];
            if (k) dst[k] = @"";
        }
        return true;
    });
}

static void loom_mdns_cancel_all_peers_refs_on_queue(BOOL removePeers) {
    for (NSString *key in g_mdns_peers) {
        LoomMdnsPeer *p = g_mdns_peers[key];
        [p cancelRefs];
    }
    if (removePeers) {
        [g_mdns_peers removeAllObjects];
    }
}

static void loom_mdns_start_browser_on_queue(uint64_t sessionId) {
    nw_browse_descriptor_t desc = nw_browse_descriptor_create_bonjour_service("_loom._tcp", "local.");
    if (!desc) return;
    nw_browse_descriptor_set_include_txt_record(desc, true);
    nw_parameters_t params = nw_parameters_create();
    nw_parameters_set_include_peer_to_peer(params, false);
    nw_browser_t browser = nw_browser_create(desc, params);
    if (!browser) return;

    g_mdns_browser = browser;
    nw_browser_set_queue(browser, loom_mdns_queue());
    nw_browser_set_state_changed_handler(browser, ^(nw_browser_state_t state, nw_error_t error) {
        (void)state;
        (void)error;
        // Policy denial or offline LAN degrades gracefully to cf-signal / fallback HTTPS.
    });
    nw_browser_set_browse_results_changed_handler(browser, ^(nw_browse_result_t old_result, nw_browse_result_t new_result, bool batch_complete) {
        (void)batch_complete;
        if (g_mdns_session_id != sessionId) return;
        nw_browse_result_change_t changes = nw_browse_result_get_changes(old_result, new_result);

        if ((changes & nw_browse_result_change_result_removed) != 0 && old_result != nil) {
            nw_endpoint_t ep = nw_browse_result_copy_endpoint(old_result);
            if (ep && nw_endpoint_get_type(ep) == nw_endpoint_type_bonjour_service) {
                const char *nameC = nw_endpoint_get_bonjour_service_name(ep);
                if (nameC && nameC[0] != '\0') {
                    NSString *name = [NSString stringWithUTF8String:nameC];
                    LoomMdnsPeer *existing = g_mdns_peers[name];
                    if (existing) {
                        [existing cancelRefs];
                        [g_mdns_peers removeObjectForKey:name];
                        loom_mdns_publish_snapshot_on_queue();
                    }
                }
            }
            return;
        }

        if (new_result == nil) return;
        nw_endpoint_t ep = nw_browse_result_copy_endpoint(new_result);
        if (!ep || nw_endpoint_get_type(ep) != nw_endpoint_type_bonjour_service) return;
        const char *nameC = nw_endpoint_get_bonjour_service_name(ep);
        const char *typeC = nw_endpoint_get_bonjour_service_type(ep);
        const char *domC = nw_endpoint_get_bonjour_service_domain(ep);
        if (!nameC || nameC[0] == '\0') return;

        NSString *name = [NSString stringWithUTF8String:nameC];
        NSString *regtype = (typeC && typeC[0] != '\0') ? [NSString stringWithUTF8String:typeC] : @"_loom._tcp";
        NSString *domain = (domC && domC[0] != '\0') ? [NSString stringWithUTF8String:domC] : @"local.";

        LoomMdnsPeer *peer = g_mdns_peers[name];
        BOOL needResolve = NO;
        if (!peer || peer.sessionId != sessionId) {
            if (peer) [peer cancelRefs];
            peer = [[LoomMdnsPeer alloc] initWithName:name regtype:regtype domain:domain sessionId:sessionId];
            g_mdns_peers[name] = peer;
            needResolve = YES;
        } else if ((changes & (nw_browse_result_change_result_added |
                               nw_browse_result_change_txt_record_changed |
                               nw_browse_result_change_interface_added)) != 0) {
            needResolve = YES;
        }

        NSMutableDictionary<NSString *, NSString *> *freshTxt = [NSMutableDictionary dictionary];
        loom_mdns_apply_nw_txt(new_result, freshTxt);
        if (freshTxt.count > 0) {
            peer.txt = freshTxt;
        }
        if (needResolve) {
            loom_mdns_trigger_resolve_on_queue(peer);
        }
        loom_mdns_publish_snapshot_on_queue();
    });
    nw_browser_start(browser);
}

int32_t loom_mdns_browser_start(void) {
    pthread_mutex_lock(&g_mdns_mu);
    if (g_mdns_started) {
        pthread_mutex_unlock(&g_mdns_mu);
        return 0;
    }
    g_mdns_started = 1;
    pthread_mutex_unlock(&g_mdns_mu);

    dispatch_async(loom_mdns_queue(), ^{
        if (!g_mdns_peers) {
            g_mdns_peers = [NSMutableDictionary dictionary];
        }
        if (g_mdns_browser) {
            nw_browser_cancel(g_mdns_browser);
            g_mdns_browser = nil;
        }
        g_mdns_session_id += 1;
        loom_mdns_start_browser_on_queue(g_mdns_session_id);
    });
    return 0;
}

int32_t loom_mdns_browser_refresh(int32_t clear_cache) {
    pthread_mutex_lock(&g_mdns_mu);
    g_mdns_started = 1;
    pthread_mutex_unlock(&g_mdns_mu);

    dispatch_async(loom_mdns_queue(), ^{
        if (!g_mdns_peers) {
            g_mdns_peers = [NSMutableDictionary dictionary];
        }
        if (g_mdns_browser) {
            nw_browser_cancel(g_mdns_browser);
            g_mdns_browser = nil;
        }
        g_mdns_session_id += 1;
        loom_mdns_cancel_all_peers_refs_on_queue(clear_cache != 0);
        if (clear_cache != 0) {
            loom_mdns_publish_snapshot_on_queue();
        }
        loom_mdns_start_browser_on_queue(g_mdns_session_id);
    });
    return 0;
}

void loom_mdns_browser_pause(void) {
    pthread_mutex_lock(&g_mdns_mu);
    g_mdns_started = 0;
    pthread_cond_broadcast(&g_mdns_cond);
    pthread_mutex_unlock(&g_mdns_mu);

    dispatch_async(loom_mdns_queue(), ^{
        if (g_mdns_browser) {
            nw_browser_cancel(g_mdns_browser);
            g_mdns_browser = nil;
        }
        g_mdns_session_id += 1;
        loom_mdns_cancel_all_peers_refs_on_queue(NO);
    });
}

void loom_mdns_browser_stop(void) {
    pthread_mutex_lock(&g_mdns_mu);
    g_mdns_started = 0;
    g_mdns_generation += 1;
    g_mdns_snapshot_json = [NSString stringWithFormat:@"{\"generation\":%lld,\"peers\":[]}", (long long)g_mdns_generation];
    pthread_cond_broadcast(&g_mdns_cond);
    pthread_mutex_unlock(&g_mdns_mu);

    dispatch_sync(loom_mdns_queue(), ^{
        if (g_mdns_browser) {
            nw_browser_cancel(g_mdns_browser);
            g_mdns_browser = nil;
        }
        g_mdns_session_id += 1;
        if (g_mdns_peers) {
            loom_mdns_cancel_all_peers_refs_on_queue(YES);
        }
    });
}

int32_t loom_mdns_browser_snapshot(uint8_t **out_buf, int32_t *out_len) {
    if (!out_buf || !out_len) return -1;
    *out_buf = NULL;
    *out_len = 0;

    @autoreleasepool {
        pthread_mutex_lock(&g_mdns_mu);
        NSString *snap = g_mdns_snapshot_json;
        int64_t gen = g_mdns_generation;
        pthread_mutex_unlock(&g_mdns_mu);

        if (!snap) {
            char tmp[64];
            int n = snprintf(tmp, sizeof(tmp), "{\"generation\":%lld,\"peers\":[]}", (long long)gen);
            if (n <= 0 || (size_t)n >= sizeof(tmp)) return -1;
            return loom_copy_bytes_out(tmp, (size_t)n, out_buf, out_len);
        }
        NSData *utf8 = [snap dataUsingEncoding:NSUTF8StringEncoding];
        if (!utf8) return -1;
        return loom_copy_bytes_out(utf8.bytes, utf8.length, out_buf, out_len);
    }
}

int32_t loom_mdns_browser_wait(int64_t last_gen, int32_t timeout_ms) {
    pthread_mutex_lock(&g_mdns_mu);
    if (!g_mdns_started) {
        pthread_mutex_unlock(&g_mdns_mu);
        return -1;
    }
    if (g_mdns_generation != last_gen) {
        pthread_mutex_unlock(&g_mdns_mu);
        return 1;
    }
    if (timeout_ms > 0) {
        struct timespec ts;
        ts.tv_sec = (time_t)(timeout_ms / 1000);
        ts.tv_nsec = (long)((timeout_ms % 1000) * 1000000LL);
        pthread_cond_timedwait_relative_np(&g_mdns_cond, &g_mdns_mu, &ts);
    }
    int32_t changed = (!g_mdns_started) ? -1 : ((g_mdns_generation != last_gen) ? 1 : 0);
    pthread_mutex_unlock(&g_mdns_mu);
    return changed;
}

// Paired profiles use an independent, device-only keychain service. No CF
// credentials, shared session storage, or app-group access.
#import <Security/Security.h>
static NSMutableDictionary *loom_device_query(const char *account) {
    return [@{(__bridge id)kSecClass:(__bridge id)kSecClassGenericPassword,
              (__bridge id)kSecAttrService:@"dev.loomd.device.v1",
              (__bridge id)kSecAttrAccount:[NSString stringWithUTF8String:account],
              (__bridge id)kSecAttrSynchronizable:@NO} mutableCopy];
}
int32_t loom_device_save(const char *account, const char *record) {
    @autoreleasepool {
        if (!account || !record) return errSecParam;
        NSData *val = [NSData dataWithBytes:record length:strlen(record)];
        NSMutableDictionary *q = loom_device_query(account);
        // Atomic upsert (never delete-then-add) with AfterFirstUnlockThisDeviceOnly so iOS
        // App Prewarming and locked-screen wakes never fail with errSecInteractionNotAllowed.
        NSDictionary *upd = @{
            (__bridge id)kSecValueData: val,
            (__bridge id)kSecAttrAccessible: (__bridge id)kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly,
        };
        OSStatus rc = SecItemUpdate((__bridge CFDictionaryRef)q, (__bridge CFDictionaryRef)upd);
        if (rc == errSecItemNotFound) {
            q[(__bridge id)kSecAttrAccessible] = (__bridge id)kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly;
            q[(__bridge id)kSecValueData] = val;
            rc = SecItemAdd((__bridge CFDictionaryRef)q, NULL);
        }
        return rc;
    }
}
int32_t loom_device_read(const char *account, uint8_t **out, int32_t *len) {
    @autoreleasepool {
        if (!account) return errSecParam;
        NSMutableDictionary *q = loom_device_query(account);
        q[(__bridge id)kSecReturnData] = @YES;
        CFTypeRef value = NULL;
        OSStatus rc = SecItemCopyMatching((__bridge CFDictionaryRef)q, &value);
        if (rc != errSecSuccess) return rc;
        NSData *data = CFBridgingRelease(value);
        // Silently migrate existing WhenUnlocked items in place to AfterFirstUnlockThisDeviceOnly
        // on successful read so already-signed-in devices become prewarm-safe immediately.
        NSDictionary *migUpd = @{
            (__bridge id)kSecAttrAccessible: (__bridge id)kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly,
        };
        (void)SecItemUpdate((__bridge CFDictionaryRef)loom_device_query(account), (__bridge CFDictionaryRef)migUpd);
        return loom_copy_bytes_out(data.bytes, data.length, out, len);
    }
}
int32_t loom_device_delete(const char *account) {
    @autoreleasepool {
        OSStatus rc = SecItemDelete((__bridge CFDictionaryRef)loom_device_query(account));
        return rc == errSecItemNotFound ? 0 : rc;
    }
}

// URLSession owns platform TLS trust and the system resolver on iOS.
// Thread-safe handle table + condition-variable cancellation so epoch bumps or
// background transitions can immediately abort an in-flight WebSocket step
// without waiting for an 8s timeout or risking use-after-free.
@interface LoomRendezvous : NSObject <NSURLSessionTaskDelegate> {
    pthread_mutex_t _mu;
    pthread_cond_t _cond;
    BOOL _aborted;
    BOOL _stepDone;
    uint64_t _stepGen;
    NSString *_stepReply;
    NSError *_stepError;
}
@property(nonatomic,strong) NSURLSession *session;
@property(nonatomic,strong) NSURLSessionWebSocketTask *socket;
- (instancetype)initWithUrl:(NSURL *)url;
- (int32_t)stepWithPayload:(const char *)raw outBuf:(uint8_t **)out outLen:(int32_t *)len;
- (void)abortAndClose;
@end

static NSURLSession *loom_ephemeral_ws_session(
    id<NSURLSessionDelegate> delegate,
    NSTimeInterval reqTimeout,
    NSTimeInterval resTimeout
) {
    NSURLSessionConfiguration *cfg = NSURLSessionConfiguration.ephemeralSessionConfiguration;
    cfg.HTTPCookieStorage = nil;
    cfg.HTTPShouldSetCookies = NO;
    cfg.URLCredentialStorage = nil;
    cfg.URLCache = nil;
    cfg.timeoutIntervalForRequest = reqTimeout;
    cfg.timeoutIntervalForResource = resTimeout;
    return [NSURLSession sessionWithConfiguration:cfg delegate:delegate delegateQueue:nil];
}

@implementation LoomRendezvous

- (instancetype)initWithUrl:(NSURL *)url {
    self = [super init];
    if (!self) return nil;
    pthread_mutex_init(&_mu, NULL);
    pthread_cond_init(&_cond, NULL);
    _session = loom_ephemeral_ws_session(self, 6, 10);
    _socket = [_session webSocketTaskWithURL:url];
    _socket.maximumMessageSize = 32768;
    [_socket resume];
    return self;
}

- (void)dealloc {
    pthread_cond_destroy(&_cond);
    pthread_mutex_destroy(&_mu);
}

- (void)URLSession:(NSURLSession *)session task:(NSURLSessionTask *)task
 willPerformHTTPRedirection:(NSHTTPURLResponse *)response newRequest:(NSURLRequest *)request
 completionHandler:(void (^)(NSURLRequest *))completionHandler {
    (void)session; (void)task; (void)response; (void)request;
    completionHandler(nil);
}

- (void)abortAndClose {
    NSURLSessionWebSocketTask *sock = nil;
    NSURLSession *sess = nil;
    pthread_mutex_lock(&_mu);
    _aborted = YES;
    _stepDone = YES;
    sock = _socket;
    sess = _session;
    _socket = nil;
    _session = nil;
    pthread_cond_broadcast(&_cond);
    pthread_mutex_unlock(&_mu);
    if (sock) [sock cancel];
    if (sess) [sess invalidateAndCancel];
}

- (int32_t)stepWithPayload:(const char *)raw outBuf:(uint8_t **)out outLen:(int32_t *)len {
    if (!out || !len) return -1;
    *out = NULL;
    *len = 0;

    NSURLSessionWebSocketTask *sock = nil;
    uint64_t curGen = 0;
    pthread_mutex_lock(&_mu);
    if (_aborted || !_socket) {
        pthread_mutex_unlock(&_mu);
        return -1;
    }
    _stepGen += 1;
    curGen = _stepGen;
    _stepDone = NO;
    _stepReply = nil;
    _stepError = nil;
    sock = _socket;
    pthread_mutex_unlock(&_mu);

    __weak LoomRendezvous *weakSelf = self;
    void (^finishStep)(NSString *, NSError *) = ^(NSString *reply, NSError *error) {
        LoomRendezvous *strong = weakSelf;
        if (!strong) return;
        pthread_mutex_lock(&strong->_mu);
        if (strong->_stepGen == curGen && !strong->_stepDone) {
            if (!strong->_aborted) {
                strong->_stepReply = reply;
                strong->_stepError = error;
            }
            strong->_stepDone = YES;
            pthread_cond_broadcast(&strong->_cond);
        }
        pthread_mutex_unlock(&strong->_mu);
    };

    void (^receive)(NSError *) = ^(NSError *error) {
        if (error) { finishStep(nil, error); return; }
        [sock receiveMessageWithCompletionHandler:^(NSURLSessionWebSocketMessage *message, NSError *err) {
            if (!err && message.type == NSURLSessionWebSocketMessageTypeString) {
                finishStep(message.string, nil);
            } else {
                finishStep(nil, err);
            }
        }];
    };

    if (raw && *raw) {
        NSString *msgStr = [NSString stringWithUTF8String:raw];
        if (!msgStr) return -1;
        [sock sendMessage:[[NSURLSessionWebSocketMessage alloc] initWithString:msgStr] completionHandler:receive];
    } else {
        receive(nil);
    }

    NSString *reply = nil;
    BOOL wasAborted = NO;
    BOOL wasTimeout = NO;
    uint64_t deadlineNs = clock_gettime_nsec_np(CLOCK_UPTIME_RAW) + 5000000000ULL;
    pthread_mutex_lock(&_mu);
    while (!_stepDone && !_aborted) {
        uint64_t nowNs = clock_gettime_nsec_np(CLOCK_UPTIME_RAW);
        if (nowNs >= deadlineNs) {
            break;
        }
        uint64_t remNs = deadlineNs - nowNs;
        struct timespec ts;
        ts.tv_sec = (time_t)(remNs / 1000000000ULL);
        ts.tv_nsec = (long)(remNs % 1000000000ULL);
        pthread_cond_timedwait_relative_np(&_cond, &_mu, &ts);
    }
    wasAborted = _aborted;
    if (!_aborted) {
        if (!_stepDone) {
            wasTimeout = YES;
            _stepDone = YES;
        } else if (_stepReply) {
            reply = _stepReply;
        }
    }
    NSError *error = _stepError;
    _stepError = nil;
    _stepReply = nil;
    pthread_mutex_unlock(&_mu);

    if (wasAborted) return -3;
    if (wasTimeout) {
        [self abortAndClose];
        loom_copy_nsstring_out(sock.originalRequest.URL.host, out, len);
        return -2;
    }
    if (!reply) {
        // Never surface a URL path, room identifier, server payload or userInfo.
        NSString *host = sock.originalRequest.URL.host ?: @"WSS";
        NSHTTPURLResponse *http = [sock.response isKindOfClass:NSHTTPURLResponse.class]
            ? (NSHTTPURLResponse *)sock.response : nil;
        NSString *detail = host;
        if (http && http.statusCode >= 300) {
            detail = [NSString stringWithFormat:@"%@ · HTTP %ld", host, (long)http.statusCode];
        } else if (sock.closeCode != NSURLSessionWebSocketCloseCodeInvalid) {
            detail = [NSString stringWithFormat:@"%@ · WS %ld", host, (long)sock.closeCode];
        } else if (error) {
            detail = [NSString stringWithFormat:@"%@ · %@ %ld", host, error.domain, (long)error.code];
        }
        loom_copy_nsstring_out(detail, out, len);
        return -4;
    }
    NSData *data = [reply dataUsingEncoding:NSUTF8StringEncoding];
    return loom_copy_bytes_out(data.bytes, data.length, out, len);
}

@end

static pthread_mutex_t g_rendezvous_mu = PTHREAD_MUTEX_INITIALIZER;
static NSMutableDictionary<NSNumber *, LoomRendezvous *> *g_rendezvous_map = nil;
static int64_t g_next_rendezvous_handle = 1;

static void loom_ensure_rendezvous_map(void) {
    if (!g_rendezvous_map) {
        g_rendezvous_map = [[NSMutableDictionary alloc] init];
    }
}

int64_t loom_rendezvous_open(const char *raw) {
    if (!raw || raw[0] == '\0') return 0;
    @autoreleasepool {
        NSString *uStr = [NSString stringWithUTF8String:raw];
        NSURL *url = uStr ? [NSURL URLWithString:uStr] : nil;
        if (![url.scheme isEqual:@"wss"] || !url.host.length || url.user || url.password) return 0;
        LoomRendezvous *ws = [[LoomRendezvous alloc] initWithUrl:url];
        if (!ws) return 0;
        pthread_mutex_lock(&g_rendezvous_mu);
        loom_ensure_rendezvous_map();
        int64_t h = g_next_rendezvous_handle++;
        g_rendezvous_map[@(h)] = ws;
        pthread_mutex_unlock(&g_rendezvous_mu);
        return h;
    }
}

int32_t loom_rendezvous_step(int64_t handle, const char *raw, uint8_t **out, int32_t *len) {
    if (handle <= 0) return -1;
    @autoreleasepool {
        LoomRendezvous *ws = nil;
        pthread_mutex_lock(&g_rendezvous_mu);
        ws = g_rendezvous_map[@(handle)];
        pthread_mutex_unlock(&g_rendezvous_mu);
        if (!ws) return -1;
        return [ws stepWithPayload:raw outBuf:out outLen:len];
    }
}

void loom_rendezvous_close(int64_t handle) {
    if (handle <= 0) return;
    @autoreleasepool {
        LoomRendezvous *ws = nil;
        pthread_mutex_lock(&g_rendezvous_mu);
        ws = g_rendezvous_map[@(handle)];
        if (ws) [g_rendezvous_map removeObjectForKey:@(handle)];
        pthread_mutex_unlock(&g_rendezvous_mu);
        if (ws) [ws abortAndClose];
    }
}

// ---------------------------------------------------------------------------
// Native Apple NSURLSessionWebSocketTask client for Encrypted Relay (`wss://`)
// Uses system SecTrust TLS validation, cellular NAT64, VPN, and proxy routing
// instead of OpenSSL's desktop-only CA file path (which does not exist on iOS).
// ---------------------------------------------------------------------------

@interface LoomRelayFrame : NSObject
@property(nonatomic,assign) int32_t kind; // 1 = text, 2 = binary, 3 = close
@property(nonatomic,strong) NSData *payload;
@end
@implementation LoomRelayFrame
@end

@interface LoomRelaySocket : NSObject <NSURLSessionWebSocketDelegate, NSURLSessionTaskDelegate> {
    pthread_mutex_t _mu;
    pthread_cond_t _cond;
    BOOL _opened;
    BOOL _closed;
    NSURL *_url;
    NSError *_lastError;
    NSURLResponse *_lastResponse;
    NSURLSessionWebSocketCloseCode _lastCloseCode;
    NSMutableArray<LoomRelayFrame *> *_rxQueue;
    dispatch_source_t _pingTimer;
}
@property(nonatomic,strong) NSURLSession *session;
@property(nonatomic,strong) NSURLSessionWebSocketTask *socket;
- (instancetype)initWithUrl:(NSURL *)url;
- (BOOL)waitUntilOpenTimeoutMs:(int32_t)timeoutMs outErr:(uint8_t **)outErr outErrLen:(int32_t *)outErrLen;
- (int32_t)sendBinary:(BOOL)isBinary bytes:(const uint8_t *)bytes len:(int32_t)len;
- (int32_t)recvTimeoutMs:(int32_t)timeoutMs outKind:(int32_t *)outKind outBuf:(uint8_t **)outBuf outLen:(int32_t *)outLen;
- (void)close;
@end

@implementation LoomRelaySocket

- (instancetype)initWithUrl:(NSURL *)url {
    self = [super init];
    if (!self) return nil;
    pthread_mutex_init(&_mu, NULL);
    pthread_cond_init(&_cond, NULL);
    _url = url;
    _lastCloseCode = NSURLSessionWebSocketCloseCodeInvalid;
    _rxQueue = [[NSMutableArray alloc] init];
    _session = loom_ephemeral_ws_session(self, 15, 0);
    _socket = [_session webSocketTaskWithURL:url];
    _socket.maximumMessageSize = 131072;
    [_socket resume];
    return self;
}

- (void)dealloc {
    pthread_cond_destroy(&_cond);
    pthread_mutex_destroy(&_mu);
}

- (void)URLSession:(NSURLSession *)session task:(NSURLSessionTask *)task
 willPerformHTTPRedirection:(NSHTTPURLResponse *)response newRequest:(NSURLRequest *)request
 completionHandler:(void (^)(NSURLRequest *))completionHandler {
    (void)session; (void)task; (void)response; (void)request;
    completionHandler(nil);
}

- (void)URLSession:(NSURLSession *)session
     webSocketTask:(NSURLSessionWebSocketTask *)webSocketTask
didOpenWithProtocol:(NSString *)protocol {
    (void)session; (void)webSocketTask; (void)protocol;
    pthread_mutex_lock(&_mu);
    if (!_closed) {
        _opened = YES;
        pthread_cond_broadcast(&_cond);
    }
    pthread_mutex_unlock(&_mu);
}

- (void)URLSession:(NSURLSession *)session
     webSocketTask:(NSURLSessionWebSocketTask *)webSocketTask
  didCloseWithCode:(NSURLSessionWebSocketCloseCode)closeCode
            reason:(NSData *)reason {
    (void)session;
    pthread_mutex_lock(&_mu);
    if (!_closed) {
        _lastCloseCode = closeCode;
        if (webSocketTask.response) _lastResponse = webSocketTask.response;
        LoomRelayFrame *f = [[LoomRelayFrame alloc] init];
        f.kind = 3;
        f.payload = reason ?: [NSData data];
        [_rxQueue addObject:f];
        _closed = YES;
        pthread_cond_broadcast(&_cond);
    }
    pthread_mutex_unlock(&_mu);
}

- (void)URLSession:(NSURLSession *)session
              task:(NSURLSessionTask *)task
didCompleteWithError:(NSError *)error {
    (void)session;
    pthread_mutex_lock(&_mu);
    if (error && !_lastError) _lastError = error;
    if (task.response && !_lastResponse) _lastResponse = task.response;
    _closed = YES;
    pthread_cond_broadcast(&_cond);
    pthread_mutex_unlock(&_mu);
}

- (void)pumpReceive {
    NSURLSessionWebSocketTask *sock = nil;
    pthread_mutex_lock(&_mu);
    if (!_closed) sock = _socket;
    pthread_mutex_unlock(&_mu);
    if (!sock) return;

    __weak LoomRelaySocket *weakSelf = self;
    [sock receiveMessageWithCompletionHandler:^(NSURLSessionWebSocketMessage *message, NSError *err) {
        LoomRelaySocket *strong = weakSelf;
        if (!strong) return;
        if (err || !message) {
            pthread_mutex_lock(&strong->_mu);
            strong->_closed = YES;
            pthread_cond_broadcast(&strong->_cond);
            pthread_mutex_unlock(&strong->_mu);
            return;
        }
        LoomRelayFrame *frame = [[LoomRelayFrame alloc] init];
        if (message.type == NSURLSessionWebSocketMessageTypeString) {
            frame.kind = 1;
            frame.payload = [message.string dataUsingEncoding:NSUTF8StringEncoding] ?: [NSData data];
        } else {
            frame.kind = 2;
            frame.payload = message.data ?: [NSData data];
        }
        BOOL keepPumping = NO;
        pthread_mutex_lock(&strong->_mu);
        if (!strong->_closed) {
            [strong->_rxQueue addObject:frame];
            pthread_cond_signal(&strong->_cond);
            keepPumping = YES;
        }
        pthread_mutex_unlock(&strong->_mu);
        if (keepPumping) {
            [strong pumpReceive];
        }
    }];
}

- (NSString *)formatFailureDetailTimedOut:(BOOL)timedOut
                                    error:(NSError *)error
                                 response:(NSURLResponse *)resp
                                closeCode:(NSURLSessionWebSocketCloseCode)closeCode {
    NSString *host = _url.host ?: @"relay";
    NSHTTPURLResponse *http = [resp isKindOfClass:NSHTTPURLResponse.class]
        ? (NSHTTPURLResponse *)resp : nil;
    if (http && http.statusCode >= 300) {
        return [NSString stringWithFormat:@"%@ · HTTP %ld", host, (long)http.statusCode];
    }
    if (closeCode != NSURLSessionWebSocketCloseCodeInvalid) {
        return [NSString stringWithFormat:@"%@ · WS %ld", host, (long)closeCode];
    }
    if (error) {
        return [NSString stringWithFormat:@"%@ · %@ %ld", host, error.domain, (long)error.code];
    }
    if (timedOut) {
        return [NSString stringWithFormat:@"%@ · timeout", host];
    }
    return host;
}

- (BOOL)waitUntilOpenTimeoutMs:(int32_t)timeoutMs outErr:(uint8_t **)outErr outErrLen:(int32_t *)outErrLen {
    int64_t effMs = timeoutMs > 0 ? (int64_t)timeoutMs : 6000;
    uint64_t deadlineNs = clock_gettime_nsec_np(CLOCK_UPTIME_RAW) + (uint64_t)effMs * 1000000ULL;
    BOOL ok = NO;
    BOOL timedOut = NO;
    NSError *err = nil;
    NSURLResponse *resp = nil;
    NSURLSessionWebSocketCloseCode closeCode = NSURLSessionWebSocketCloseCodeInvalid;
    pthread_mutex_lock(&_mu);
    while (!_opened && !_closed) {
        uint64_t nowNs = clock_gettime_nsec_np(CLOCK_UPTIME_RAW);
        if (nowNs >= deadlineNs) {
            timedOut = YES;
            break;
        }
        uint64_t remNs = deadlineNs - nowNs;
        struct timespec ts;
        ts.tv_sec = (time_t)(remNs / 1000000000ULL);
        ts.tv_nsec = (long)(remNs % 1000000000ULL);
        pthread_cond_timedwait_relative_np(&_cond, &_mu, &ts);
    }
    ok = _opened && !_closed;
    if (!ok) {
        err = _lastError;
        resp = _lastResponse ?: _socket.response;
        closeCode = (_lastCloseCode != NSURLSessionWebSocketCloseCodeInvalid)
            ? _lastCloseCode : _socket.closeCode;
    }
    pthread_mutex_unlock(&_mu);
    if (!ok) {
        if (outErr && outErrLen) {
            NSString *detail = [self formatFailureDetailTimedOut:timedOut error:err response:resp closeCode:closeCode];
            loom_copy_nsstring_out(detail, outErr, outErrLen);
        }
        [self close];
        return NO;
    }
    [self startPingTimer];
    [self pumpReceive];
    return YES;
}

- (void)startPingTimer {
    dispatch_queue_t q = dispatch_get_global_queue(QOS_CLASS_UTILITY, 0);
    dispatch_source_t timer = dispatch_source_create(DISPATCH_SOURCE_TYPE_TIMER, 0, 0, q);
    if (!timer) return;
    // Send lightweight RFC 6455 Ping every 35s to keep cellular NAT mappings alive
    // and fail fast when a half-open socket stops returning Pong.
    dispatch_source_set_timer(
        timer,
        dispatch_time(DISPATCH_TIME_NOW, 35LL * NSEC_PER_SEC),
        35ULL * NSEC_PER_SEC,
        2ULL * NSEC_PER_SEC
    );
    __weak LoomRelaySocket *weakSelf = self;
    dispatch_source_set_event_handler(timer, ^{
        LoomRelaySocket *strong = weakSelf;
        if (!strong) return;
        NSURLSessionWebSocketTask *sock = nil;
        pthread_mutex_lock(&strong->_mu);
        if (!strong->_closed) sock = strong->_socket;
        pthread_mutex_unlock(&strong->_mu);
        if (!sock) return;
        [sock sendPingWithPongReceiveHandler:^(NSError *error) {
            if (!error) return;
            LoomRelaySocket *s2 = weakSelf;
            if (!s2) return;
            [s2 close];
        }];
    });
    pthread_mutex_lock(&_mu);
    if (_closed) {
        pthread_mutex_unlock(&_mu);
        dispatch_source_cancel(timer);
        return;
    }
    _pingTimer = timer;
    pthread_mutex_unlock(&_mu);
    dispatch_resume(timer);
}

- (int32_t)sendBinary:(BOOL)isBinary bytes:(const uint8_t *)bytes len:(int32_t)len {
    if (len < 0) return -1;
    NSURLSessionWebSocketTask *sock = nil;
    pthread_mutex_lock(&_mu);
    if (!_closed) sock = _socket;
    pthread_mutex_unlock(&_mu);
    if (!sock) return -1;

    NSURLSessionWebSocketMessage *msg = nil;
    if (isBinary) {
        NSData *data = (bytes && len > 0) ? [NSData dataWithBytes:bytes length:(NSUInteger)len] : [NSData data];
        msg = [[NSURLSessionWebSocketMessage alloc] initWithData:data];
    } else {
        NSString *str = (bytes && len > 0)
            ? [[NSString alloc] initWithBytes:bytes length:(NSUInteger)len encoding:NSUTF8StringEncoding]
            : @"";
        if (!str) return -1;
        msg = [[NSURLSessionWebSocketMessage alloc] initWithString:str];
    }

    dispatch_semaphore_t sem = dispatch_semaphore_create(0);
    __block BOOL sendOk = NO;
    [sock sendMessage:msg completionHandler:^(NSError *error) {
        sendOk = (error == nil);
        dispatch_semaphore_signal(sem);
    }];
    long waited = dispatch_semaphore_wait(sem, dispatch_time(DISPATCH_TIME_NOW, 10LL * NSEC_PER_SEC));
    if (waited != 0 || !sendOk) {
        [self close];
        return -1;
    }
    return 0;
}

- (int32_t)recvTimeoutMs:(int32_t)timeoutMs outKind:(int32_t *)outKind outBuf:(uint8_t **)outBuf outLen:(int32_t *)outLen {
    if (!outKind || !outBuf || !outLen) return -1;
    *outKind = 0;
    *outBuf = NULL;
    *outLen = 0;

    int64_t effMs = timeoutMs >= 0 ? (int64_t)timeoutMs : 0;
    uint64_t deadlineNs = clock_gettime_nsec_np(CLOCK_UPTIME_RAW) + (uint64_t)effMs * 1000000ULL;
    LoomRelayFrame *frame = nil;
    BOOL isClosed = NO;

    pthread_mutex_lock(&_mu);
    while (_rxQueue.count == 0 && !_closed) {
        if (effMs <= 0) break;
        uint64_t nowNs = clock_gettime_nsec_np(CLOCK_UPTIME_RAW);
        if (nowNs >= deadlineNs) break;
        uint64_t remNs = deadlineNs - nowNs;
        struct timespec ts;
        ts.tv_sec = (time_t)(remNs / 1000000000ULL);
        ts.tv_nsec = (long)(remNs % 1000000000ULL);
        pthread_cond_timedwait_relative_np(&_cond, &_mu, &ts);
    }
    if (_rxQueue.count > 0) {
        frame = _rxQueue[0];
        [_rxQueue removeObjectAtIndex:0];
    } else {
        isClosed = _closed;
    }
    pthread_mutex_unlock(&_mu);

    if (frame) {
        *outKind = frame.kind;
        NSData *d = frame.payload;
        if (d && d.length > 0) {
            if (loom_copy_bytes_out(d.bytes, d.length, outBuf, outLen) != 0) return -1;
        }
        return 1;
    }
    return isClosed ? -1 : 0;
}

- (void)close {
    NSURLSessionWebSocketTask *sock = nil;
    NSURLSession *sess = nil;
    dispatch_source_t timer = nil;
    pthread_mutex_lock(&_mu);
    _closed = YES;
    sock = _socket;
    sess = _session;
    timer = _pingTimer;
    _socket = nil;
    _session = nil;
    _pingTimer = nil;
    pthread_cond_broadcast(&_cond);
    pthread_mutex_unlock(&_mu);
    if (timer) dispatch_source_cancel(timer);
    if (sock) [sock cancelWithCloseCode:NSURLSessionWebSocketCloseCodeNormalClosure reason:nil];
    if (sess) [sess invalidateAndCancel];
}

@end

static pthread_mutex_t g_relay_ws_mu = PTHREAD_MUTEX_INITIALIZER;
static NSMutableDictionary<NSNumber *, LoomRelaySocket *> *g_relay_ws_map = nil;
static int64_t g_next_relay_ws_handle = 1;

int64_t loom_relay_ws_open_ex(const char *raw_url, int32_t timeout_ms, uint8_t **out_err, int32_t *out_err_len) {
    if (out_err) *out_err = NULL;
    if (out_err_len) *out_err_len = 0;
    if (!raw_url || raw_url[0] == '\0') return 0;
    @autoreleasepool {
        NSString *uStr = [NSString stringWithUTF8String:raw_url];
        NSURL *url = uStr ? [NSURL URLWithString:uStr] : nil;
        if (!url || !url.host.length || url.user || url.password) {
            if (out_err && out_err_len) loom_copy_nsstring_out(@"invalid relay URL", out_err, out_err_len);
            return 0;
        }
        BOOL isWss = [url.scheme isEqualToString:@"wss"];
        BOOL isLoopbackWs = [url.scheme isEqualToString:@"ws"]
            && ([url.host isEqualToString:@"127.0.0.1"] || [url.host isEqualToString:@"localhost"]);
        if (!isWss && !isLoopbackWs) {
            if (out_err && out_err_len) loom_copy_nsstring_out(@"unsupported relay scheme", out_err, out_err_len);
            return 0;
        }

        LoomRelaySocket *ws = [[LoomRelaySocket alloc] initWithUrl:url];
        if (!ws) return 0;
        if (![ws waitUntilOpenTimeoutMs:timeout_ms outErr:out_err outErrLen:out_err_len]) return 0;

        pthread_mutex_lock(&g_relay_ws_mu);
        if (!g_relay_ws_map) g_relay_ws_map = [[NSMutableDictionary alloc] init];
        int64_t h = g_next_relay_ws_handle++;
        g_relay_ws_map[@(h)] = ws;
        pthread_mutex_unlock(&g_relay_ws_mu);
        return h;
    }
}

int32_t loom_relay_ws_send(int64_t handle, int32_t is_binary, const uint8_t *buf, int32_t len) {
    if (handle <= 0) return -1;
    @autoreleasepool {
        LoomRelaySocket *ws = nil;
        pthread_mutex_lock(&g_relay_ws_mu);
        ws = g_relay_ws_map[@(handle)];
        pthread_mutex_unlock(&g_relay_ws_mu);
        if (!ws) return -1;
        return [ws sendBinary:(is_binary != 0) bytes:buf len:len];
    }
}

int32_t loom_relay_ws_recv(int64_t handle, int32_t timeout_ms, int32_t *out_kind, uint8_t **out_buf, int32_t *out_len) {
    if (handle <= 0) return -1;
    @autoreleasepool {
        LoomRelaySocket *ws = nil;
        pthread_mutex_lock(&g_relay_ws_mu);
        ws = g_relay_ws_map[@(handle)];
        pthread_mutex_unlock(&g_relay_ws_mu);
        if (!ws) return -1;
        return [ws recvTimeoutMs:timeout_ms outKind:out_kind outBuf:out_buf outLen:out_len];
    }
}

void loom_relay_ws_close(int64_t handle) {
    if (handle <= 0) return;
    @autoreleasepool {
        LoomRelaySocket *ws = nil;
        pthread_mutex_lock(&g_relay_ws_mu);
        ws = g_relay_ws_map[@(handle)];
        if (ws) [g_relay_ws_map removeObjectForKey:@(handle)];
        pthread_mutex_unlock(&g_relay_ws_mu);
        if (ws) [ws close];
    }
}

#import <AVFoundation/AVFoundation.h>
#import <AVKit/AVKit.h>
#if TARGET_OS_IPHONE
@interface LoomQR : UIViewController <AVCaptureMetadataOutputObjectsDelegate>
#else
#import <Cocoa/Cocoa.h>
#import <UniformTypeIdentifiers/UniformTypeIdentifiers.h>
@interface LoomQR : NSWindowController <AVCaptureMetadataOutputObjectsDelegate, NSWindowDelegate>
#endif
@property(nonatomic,strong) AVCaptureSession *capture;
@property(nonatomic,strong) AVCaptureVideoPreviewLayer *preview;
@property(nonatomic,copy) void (^finish)(NSString *);
@end
@implementation LoomQR
#if TARGET_OS_IPHONE
- (void)viewDidLoad {
    [super viewDidLoad];
    self.view.backgroundColor = UIColor.blackColor;
    [self beginCapture];
}
#else
- (void)present {
    NSWindow *window = [[NSWindow alloc] initWithContentRect:NSMakeRect(0, 0, 560, 420)
        styleMask:NSWindowStyleMaskTitled | NSWindowStyleMaskClosable backing:NSBackingStoreBuffered defer:NO];
    self.window = window;
    window.delegate = self;
    window.title = loom_apple_is_zh() ? @"Loom · 扫码配对" : @"Loom · Scan QR";
    window.contentView.wantsLayer = YES;
    [window center];
    [self showWindow:nil];
    [self beginCapture];
}
- (void)windowWillClose:(NSNotification *)notification { [self complete:nil]; }
#endif
- (void)beginCapture {
    AVCaptureSession *session = [AVCaptureSession new];
    self.capture = session;
    AVCaptureDevice *camera = [AVCaptureDevice defaultDeviceWithMediaType:AVMediaTypeVideo];
    AVCaptureDeviceInput *input = camera ? [AVCaptureDeviceInput deviceInputWithDevice:camera error:nil] : nil;
    AVCaptureMetadataOutput *output = [AVCaptureMetadataOutput new];
    if (!input || ![session canAddInput:input]) { dispatch_async(dispatch_get_main_queue(), ^{ [self cancel]; }); return; }
    [session addInput:input];
    if (![session canAddOutput:output]) { dispatch_async(dispatch_get_main_queue(), ^{ [self cancel]; }); return; }
    [session addOutput:output];
    [output setMetadataObjectsDelegate:self queue:dispatch_get_main_queue()];
    output.metadataObjectTypes = @[AVMetadataObjectTypeQRCode];
    self.preview = [AVCaptureVideoPreviewLayer layerWithSession:session];
    self.preview.videoGravity = AVLayerVideoGravityResizeAspectFill;
#if TARGET_OS_IPHONE
    [self.view.layer addSublayer:self.preview];
    UIButton *cancel = [UIButton buttonWithType:UIButtonTypeSystem];
    [cancel setTitle:(loom_apple_is_zh() ? @"取消扫码" : @"Cancel") forState:UIControlStateNormal];
    [cancel setTitleColor:UIColor.whiteColor forState:UIControlStateNormal];
    cancel.backgroundColor = UIColor.blackColor;
    [cancel addTarget:self action:@selector(cancel) forControlEvents:UIControlEventTouchUpInside];
    cancel.translatesAutoresizingMaskIntoConstraints = NO;
    [self.view addSubview:cancel];
    [NSLayoutConstraint activateConstraints:@[
        [cancel.centerXAnchor constraintEqualToAnchor:self.view.centerXAnchor],
        [cancel.bottomAnchor constraintEqualToAnchor:self.view.safeAreaLayoutGuide.bottomAnchor constant:-20],
        [cancel.widthAnchor constraintEqualToConstant:132], [cancel.heightAnchor constraintEqualToConstant:48]]];
#else
    self.preview.frame = self.window.contentView.bounds;
    [self.window.contentView.layer addSublayer:self.preview];
#endif
    dispatch_async(dispatch_get_global_queue(QOS_CLASS_USER_INITIATED,0), ^{ [session startRunning]; });
}
#if TARGET_OS_IPHONE
- (void)viewDidLayoutSubviews {
    [super viewDidLayoutSubviews];
    self.preview.frame = self.view.bounds;
}
#endif
- (void)cancel { [self complete:nil]; }
- (void)complete:(NSString *)value {
    if (!self.finish) return;
    void (^callback)(NSString *) = self.finish;
    self.finish = nil;
    AVCaptureSession *session = self.capture;
    dispatch_async(dispatch_get_global_queue(QOS_CLASS_USER_INITIATED,0), ^{ [session stopRunning]; });
#if TARGET_OS_IPHONE
    [self dismissViewControllerAnimated:YES completion:^{ callback(value); }];
#else
    self.window.delegate = nil;
    [self.window orderOut:nil];
    callback(value);
#endif
}
- (void)captureOutput:(AVCaptureOutput *)out didOutputMetadataObjects:(NSArray *)objects fromConnection:(AVCaptureConnection *)c {
    for (AVMetadataMachineReadableCodeObject *code in objects) {
        if ([code.stringValue hasPrefix:@"loom://pair/v1#"] && code.stringValue.length <= 2048) {
            [self complete:code.stringValue];
            break;
        }
    }
}
@end
int32_t loom_scan_invite(uint8_t **out, int32_t *len) {
    @autoreleasepool {
        if (NSThread.isMainThread) return -1;
        dispatch_semaphore_t done = dispatch_semaphore_create(0);
        __block NSString *result;
        __block BOOL expired = NO;
        __block LoomQR *scanner;
        [AVCaptureDevice requestAccessForMediaType:AVMediaTypeVideo completionHandler:^(BOOL allowed) {
            dispatch_async(dispatch_get_main_queue(), ^{
                if (expired || !allowed) { dispatch_semaphore_signal(done); return; }
#if TARGET_OS_IPHONE
                UIViewController *vc = loom_top_presenting_vc();
                if (!vc) { dispatch_semaphore_signal(done); return; }
#endif
                scanner = [LoomQR new];
                scanner.finish = ^(NSString *value) { result = value; dispatch_semaphore_signal(done); };
#if TARGET_OS_IPHONE
                scanner.modalPresentationStyle = UIModalPresentationFullScreen;
                [vc presentViewController:scanner animated:YES completion:nil];
#else
                [scanner present];
#endif
            });
        }];
        if (dispatch_semaphore_wait(done,dispatch_time(DISPATCH_TIME_NOW,90*NSEC_PER_SEC))) {
            dispatch_async(dispatch_get_main_queue(), ^{ expired = YES; [scanner cancel]; });
            return -1;
        }
        if (!result.length) return -1;
        loom_copy_nsstring_out(result,out,len);
        return 0;
    }
}

// Apply the platform's data-protection class to each new node directory.
int32_t loom_protect_directory(const char *path) {
#if TARGET_OS_IPHONE
    @autoreleasepool {
        NSString *dir = [NSString stringWithUTF8String:path];
        NSDictionary *attributes = @{NSFileProtectionKey:NSFileProtectionCompleteUntilFirstUserAuthentication};
        return [[NSFileManager defaultManager] setAttributes:attributes ofItemAtPath:dir error:NULL] ? 0 : -1;
    }
#else
    (void)path;
    return 0;
#endif
}

// Register all bundled TrueType/OpenType fonts inside `<Bundle>/Fonts` (or root bundle fallback)
// with CoreText for the current process so offline CJK emphasis faces hit 100% deterministically.
int32_t loom_apple_register_bundled_fonts(void) {
    @autoreleasepool {
        static int32_t s_registered = -1;
        if (s_registered >= 0) return s_registered;
        NSBundle *bundle = [NSBundle mainBundle];
        NSMutableArray<NSURL *> *urls = [NSMutableArray array];
        for (NSString *ext in @[@"ttf", @"otf"]) {
            NSArray<NSURL *> *sub = [bundle URLsForResourcesWithExtension:ext subdirectory:@"Fonts"];
            if (sub.count > 0) [urls addObjectsFromArray:sub];
            NSArray<NSURL *> *top = [bundle URLsForResourcesWithExtension:ext subdirectory:nil];
            if (top.count > 0) [urls addObjectsFromArray:top];
        }
        int32_t count = 0;
        NSMutableSet<NSString *> *seen = [NSMutableSet set];
        for (NSURL *u in urls) {
            NSString *p = u.path ?: @"";
            if (p.length == 0 || [seen containsObject:p]) continue;
            [seen addObject:p];
            CFErrorRef err = NULL;
            BOOL ok = CTFontManagerRegisterFontsForURL((__bridge CFURLRef)u, kCTFontManagerScopeProcess, &err);
            if (ok) {
                count++;
            } else if (err) {
                if (CFErrorGetCode(err) == kCTFontManagerErrorAlreadyRegistered) {
                    count++;
                }
                CFRelease(err);
            }
        }
        s_registered = count;
        return count;
    }
}

void loom_apple_pref_set(const char *key, const char *val) {
    if (!key || key[0] == '\0') return;
    @autoreleasepool {
        NSString *k = [NSString stringWithUTF8String:key];
        if (!k || k.length == 0) return;
        NSUserDefaults *ud = [NSUserDefaults standardUserDefaults];
        if (!val || val[0] == '\0') {
            [ud removeObjectForKey:k];
        } else {
            NSString *v = [NSString stringWithUTF8String:val];
            if (v) [ud setObject:v forKey:k];
        }
    }
}

int32_t loom_apple_pref_get(const char *key, uint8_t **out_buf, int32_t *out_len) {
    if (out_buf) *out_buf = NULL;
    if (out_len) *out_len = 0;
    if (!key || key[0] == '\0' || !out_buf || !out_len) return -1;
    @autoreleasepool {
        NSString *k = [NSString stringWithUTF8String:key];
        if (!k || k.length == 0) return -1;
        id raw = [[NSUserDefaults standardUserDefaults] objectForKey:k];
        if (![raw isKindOfClass:[NSString class]]) return -1;
        NSString *v = (NSString *)raw;
        if (v.length == 0) return 0;
        loom_copy_nsstring_out(v, out_buf, out_len);
        return 0;
    }
}

int32_t loom_apple_system_lang(uint8_t **out_buf, int32_t *out_len) {
    if (out_buf) *out_buf = NULL;
    if (out_len) *out_len = 0;
    if (!out_buf || !out_len) return -1;
    @autoreleasepool {
        NSString *lang = [NSLocale preferredLanguages].firstObject;
        if (!lang || lang.length == 0) lang = @"en";
        loom_copy_nsstring_out(lang, out_buf, out_len);
        return 0;
    }
}

int32_t loom_apple_tz_offset_min(void) {
    @autoreleasepool {
        return (int32_t)([[NSTimeZone localTimeZone] secondsFromGMT] / 60);
    }
}

// ---------------------------------------------------------------------------
// 5b. Apple On-Demand CJK Font Cache Primitives (iOS & macOS)
// ---------------------------------------------------------------------------

static void loom_apple_mark_excluded_from_backup(NSURL *url) {
    if (!url) return;
    [url setResourceValue:@YES forKey:NSURLIsExcludedFromBackupKey error:NULL];
}

int32_t loom_apple_exclude_from_backup_path(const char *path) {
    if (!path || path[0] == '\0') return -1;
    @autoreleasepool {
        NSString *ns = [NSString stringWithUTF8String:path];
        if (!ns || ns.length == 0) return -1;
        NSURL *url = [NSURL fileURLWithPath:ns];
        if (!url) return -1;
        NSError *err = nil;
        BOOL ok = [url setResourceValue:@YES forKey:NSURLIsExcludedFromBackupKey error:&err];
        return ok ? 0 : -1;
    }
}

int32_t loom_apple_is_excluded_from_backup_path(const char *path) {
    if (!path || path[0] == '\0') return 0;
    @autoreleasepool {
        NSString *ns = [NSString stringWithUTF8String:path];
        if (!ns || ns.length == 0) return 0;
        NSURL *url = [NSURL fileURLWithPath:ns];
        if (!url) return 0;
        NSNumber *val = nil;
        NSError *err = nil;
        if (![url getResourceValue:&val forKey:NSURLIsExcludedFromBackupKey error:&err]) {
            return 0;
        }
        return [val boolValue] ? 1 : 0;
    }
}

int32_t loom_apple_font_cache_dir(uint8_t **out_buf, int32_t *out_len) {
    if (out_buf) *out_buf = NULL;
    if (out_len) *out_len = 0;
    if (!out_buf || !out_len) return -1;
    @autoreleasepool {
        NSArray<NSURL *> *dirs = [[NSFileManager defaultManager]
            URLsForDirectory:NSApplicationSupportDirectory
                   inDomains:NSUserDomainMask];
        NSURL *base = dirs.firstObject;
        if (!base) return -1;
        NSURL *fontDir = [[base URLByAppendingPathComponent:@"Loom" isDirectory:YES]
            URLByAppendingPathComponent:@"Fonts" isDirectory:YES];
        NSError *err = nil;
        if (![[NSFileManager defaultManager] createDirectoryAtURL:fontDir
                                      withIntermediateDirectories:YES
                                                       attributes:nil
                                                            error:&err]) {
            return -1;
        }
        loom_apple_mark_excluded_from_backup(fontDir);
        loom_copy_nsstring_out(fontDir.path ?: @"", out_buf, out_len);
        return 0;
    }
}

int32_t loom_apple_register_font_file(const char *path) {
    if (!path || path[0] == '\0') return -1;
    @autoreleasepool {
        NSString *p = [NSString stringWithUTF8String:path];
        if (!p || p.length == 0) return -1;
        if (![[NSFileManager defaultManager] fileExistsAtPath:p]) return -1;
        NSURL *u = [NSURL fileURLWithPath:p];
        CFErrorRef err = NULL;
        BOOL ok = CTFontManagerRegisterFontsForURL((__bridge CFURLRef)u, kCTFontManagerScopeProcess, &err);
        if (ok) return 0;
        if (err) {
            CFIndex code = CFErrorGetCode(err);
            CFRelease(err);
            if (code == kCTFontManagerErrorAlreadyRegistered) return 0;
        }
        return -1;
    }
}

int32_t loom_apple_unregister_font_file(const char *path) {
    if (!path || path[0] == '\0') return -1;
    @autoreleasepool {
        NSString *p = [NSString stringWithUTF8String:path];
        if (!p || p.length == 0) return -1;
        NSURL *u = [NSURL fileURLWithPath:p];
        CFErrorRef err = NULL;
        BOOL ok = CTFontManagerUnregisterFontsForURL((__bridge CFURLRef)u, kCTFontManagerScopeProcess, &err);
        if (ok) return 0;
        if (err) {
            CFIndex code = CFErrorGetCode(err);
            CFRelease(err);
            if (code == kCTFontManagerErrorNotRegistered) return 0;
        }
        return -1;
    }
}

static NSString *loom_apple_compute_file_sha256(NSString *path) {
    if (!path || path.length == 0) return nil;
    FILE *fp = fopen(path.fileSystemRepresentation, "rb");
    if (!fp) return nil;
    CC_SHA256_CTX ctx;
    CC_SHA256_Init(&ctx);
    uint8_t buf[65536];
    size_t n = 0;
    while ((n = fread(buf, 1, sizeof(buf), fp)) > 0) {
        CC_SHA256_Update(&ctx, buf, (CC_LONG)n);
    }
    int ferr = ferror(fp);
    fclose(fp);
    if (ferr) return nil;
    unsigned char digest[CC_SHA256_DIGEST_LENGTH];
    CC_SHA256_Final(digest, &ctx);
    char hex[CC_SHA256_DIGEST_LENGTH * 2 + 1];
    static const char kHex[] = "0123456789abcdef";
    for (int i = 0; i < CC_SHA256_DIGEST_LENGTH; i++) {
        hex[i * 2] = kHex[(digest[i] >> 4) & 0xF];
        hex[i * 2 + 1] = kHex[digest[i] & 0xF];
    }
    hex[CC_SHA256_DIGEST_LENGTH * 2] = '\0';
    return [NSString stringWithUTF8String:hex];
}

int32_t loom_apple_sha256_file(const char *path, uint8_t **out_buf, int32_t *out_len) {
    if (out_buf) *out_buf = NULL;
    if (out_len) *out_len = 0;
    if (!path || path[0] == '\0' || !out_buf || !out_len) return -1;
    @autoreleasepool {
        NSString *p = [NSString stringWithUTF8String:path];
        NSString *hex = loom_apple_compute_file_sha256(p);
        if (!hex || hex.length != 64) return -1;
        loom_copy_nsstring_out(hex, out_buf, out_len);
        return 0;
    }
}

int64_t loom_apple_file_size(const char *path) {
    if (!path || path[0] == '\0') return -1;
    @autoreleasepool {
        NSString *p = [NSString stringWithUTF8String:path];
        NSDictionary *attrs = [[NSFileManager defaultManager] attributesOfItemAtPath:p error:NULL];
        if (!attrs) return -1;
        NSNumber *sz = attrs[NSFileSize];
        return sz ? (int64_t)sz.longLongValue : -1;
    }
}

int32_t loom_apple_remove_file(const char *path) {
    if (!path || path[0] == '\0') return -1;
    @autoreleasepool {
        NSString *p = [NSString stringWithUTF8String:path];
        if (![[NSFileManager defaultManager] fileExistsAtPath:p]) return 0;
        return [[NSFileManager defaultManager] removeItemAtPath:p error:NULL] ? 0 : -1;
    }
}

// Stream-download a font URL directly to a disk temp file, verify HTTP 200 and exact SHA-256,
// atomically move to `dest_path_c`, and mark the cached file excluded from iCloud/iTunes backup.
int32_t loom_apple_download_font_file(const char *url_c, const char *dest_path_c, const char *expected_sha_c) {
    if (!url_c || url_c[0] == '\0' || !dest_path_c || dest_path_c[0] == '\0'
        || !expected_sha_c || expected_sha_c[0] == '\0') {
        return -1;
    }
    @autoreleasepool {
        NSString *urlStr = [NSString stringWithUTF8String:url_c];
        NSString *destPath = [NSString stringWithUTF8String:dest_path_c];
        NSString *expectedSha = [[NSString stringWithUTF8String:expected_sha_c] lowercaseString];
        NSURL *url = [NSURL URLWithString:urlStr];
        if (!url || destPath.length == 0 || expectedSha.length != 64) return -1;

        NSString *tmpPath = [destPath stringByAppendingString:@".tmp"];
        NSFileManager *fm = [NSFileManager defaultManager];
        [fm removeItemAtPath:tmpPath error:NULL];

        NSURLSessionConfiguration *cfg = [NSURLSessionConfiguration ephemeralSessionConfiguration];
        cfg.timeoutIntervalForRequest = 30.0;
        cfg.timeoutIntervalForResource = 180.0;
        cfg.requestCachePolicy = NSURLRequestReloadIgnoringLocalCacheData;
        NSURLSession *session = [NSURLSession sessionWithConfiguration:cfg];

        dispatch_semaphore_t sem = dispatch_semaphore_create(0);
        __block int32_t rc = -1;
        NSURLSessionDownloadTask *task = [session downloadTaskWithURL:url
            completionHandler:^(NSURL * _Nullable location, NSURLResponse * _Nullable response, NSError * _Nullable error) {
                @autoreleasepool {
                    if (!error && location && [response isKindOfClass:[NSHTTPURLResponse class]]) {
                        NSInteger code = ((NSHTTPURLResponse *)response).statusCode;
                        if (code == 200) {
                            NSError *mvErr = nil;
                            [fm removeItemAtPath:tmpPath error:NULL];
                            if ([fm moveItemAtURL:location toURL:[NSURL fileURLWithPath:tmpPath] error:&mvErr]) {
                                NSString *gotSha = loom_apple_compute_file_sha256(tmpPath);
                                if (gotSha && [gotSha isEqualToString:expectedSha]) {
                                    NSURL *destURL = [NSURL fileURLWithPath:destPath];
                                    NSURL *tmpURL = [NSURL fileURLWithPath:tmpPath];
                                    [fm removeItemAtURL:destURL error:NULL];
                                    if ([fm moveItemAtURL:tmpURL toURL:destURL error:&mvErr]) {
                                        loom_apple_mark_excluded_from_backup(destURL);
                                        rc = 0;
                                    }
                                }
                            }
                        }
                    }
                    if (rc != 0) {
                        [fm removeItemAtPath:tmpPath error:NULL];
                    }
                    dispatch_semaphore_signal(sem);
                }
            }];
        [task resume];
        dispatch_semaphore_wait(sem, DISPATCH_TIME_FOREVER);
        [session finishTasksAndInvalidate];
        return rc;
    }
}

// ---------------------------------------------------------------------------
// 6. Native iOS Media Actions: Save to Photos (PHPhotoLibrary) & Share Sheet
// ---------------------------------------------------------------------------

int32_t loom_ios_supports_media_actions(void) {
#if TARGET_OS_IPHONE
    return 1;
#else
    return 0;
#endif
}

int32_t loom_apple_supports_quote_card(void) {
    return 1;
}

int32_t loom_ios_supports_video_player(void) {
    return 1;
}

static void loom_notify_loopback_proxy_close(NSURL *mediaURL) {
    if (!mediaURL || mediaURL.isFileURL) return;
    if (![mediaURL.scheme isEqualToString:@"http"] || ![mediaURL.host isEqualToString:@"127.0.0.1"]) return;
    NSURL *baseDir = [mediaURL URLByDeletingLastPathComponent];
    NSURL *closeURL = [baseDir URLByAppendingPathComponent:@"close"];
    if (!closeURL) return;
    NSMutableURLRequest *req = [NSMutableURLRequest requestWithURL:closeURL];
    req.HTTPMethod = @"DELETE";
    req.timeoutInterval = 3.0;
    NSURLSessionDataTask *task = [[NSURLSession sharedSession] dataTaskWithRequest:req completionHandler:^(NSData *d, NSURLResponse *r, NSError *e) {
        (void)d; (void)r; (void)e;
    }];
    [task resume];
}

#if TARGET_OS_IPHONE
@interface LoomShareFileItem : NSObject <UIActivityItemSource>
@property(nonatomic, strong) NSURL *fileURL;
@property(nonatomic, copy) NSString *displayTitle;
- (instancetype)initWithFileURL:(NSURL *)url title:(NSString *)title;
@end

@interface LoomVideoPlayerContainerViewController : UIViewController
@property(nonatomic, strong) AVPlayerViewController *playerVC;
@property(nonatomic, strong) NSURL *fileURL;
@property(nonatomic, copy) NSString *displayTitle;
@property(nonatomic, copy) NSString *cleanupDir;
@property(nonatomic, strong) UIButton *shareButton;
@property(nonatomic, assign) BOOL playerDismissed;
@property(nonatomic, assign) NSInteger activeShareCount;
@property(nonatomic, assign) BOOL didStartPlayback;
@end

@implementation LoomVideoPlayerContainerViewController

- (UIStatusBarStyle)preferredStatusBarStyle {
    return UIStatusBarStyleLightContent;
}

- (void)viewDidLoad {
    [super viewDidLoad];
    UIColor *bg = [UIColor colorWithRed:9.0/255.0 green:9.0/255.0 blue:11.0/255.0 alpha:1.0];
    self.view.backgroundColor = bg;

    // Minimal dark header bar pinned below safe area so Share never overlaps system AVKit controls.
    UIView *header = [[UIView alloc] init];
    header.translatesAutoresizingMaskIntoConstraints = NO;
    header.backgroundColor = bg;
    [self.view addSubview:header];

    UIButton *closeBtn = [self makeHeaderIconButtonWithSymbol:@"xmark"
                                           accessibilityLabel:(loom_apple_is_zh() ? @"关闭" : @"Close")
                                                       action:@selector(onCloseTapped)];
    [header addSubview:closeBtn];

    UILabel *titleLbl = [[UILabel alloc] init];
    titleLbl.translatesAutoresizingMaskIntoConstraints = NO;
    titleLbl.text = self.displayTitle.length > 0 ? self.displayTitle : @"Video";
    titleLbl.font = [UIFont systemFontOfSize:14.0 weight:UIFontWeightMedium];
    titleLbl.textColor = [UIColor colorWithWhite:0.96 alpha:0.90];
    titleLbl.textAlignment = NSTextAlignmentCenter;
    titleLbl.lineBreakMode = NSLineBreakByTruncatingMiddle;
    titleLbl.numberOfLines = 1;
    [header addSubview:titleLbl];

    UIButton *shareBtn = [self makeHeaderIconButtonWithSymbol:@"square.and.arrow.up"
                                           accessibilityLabel:(loom_apple_is_zh() ? @"分享" : @"Share")
                                                       action:@selector(onShareTapped)];
    self.shareButton = shareBtn;
    [header addSubview:shareBtn];

    UIView *sep = [[UIView alloc] init];
    sep.translatesAutoresizingMaskIntoConstraints = NO;
    sep.backgroundColor = [UIColor colorWithWhite:1.0 alpha:0.08];
    [header addSubview:sep];

    AVPlayerViewController *pvc = self.playerVC;
    [self addChildViewController:pvc];
    pvc.view.translatesAutoresizingMaskIntoConstraints = NO;
    pvc.view.backgroundColor = bg;
    [self.view addSubview:pvc.view];
    [pvc didMoveToParentViewController:self];

    UILayoutGuide *safe = self.view.safeAreaLayoutGuide;
    [NSLayoutConstraint activateConstraints:@[
        [header.topAnchor constraintEqualToAnchor:safe.topAnchor],
        [header.leadingAnchor constraintEqualToAnchor:self.view.leadingAnchor],
        [header.trailingAnchor constraintEqualToAnchor:self.view.trailingAnchor],
        [header.heightAnchor constraintEqualToConstant:52.0],

        [closeBtn.leadingAnchor constraintEqualToAnchor:safe.leadingAnchor constant:12.0],
        [closeBtn.centerYAnchor constraintEqualToAnchor:header.centerYAnchor],
        [closeBtn.widthAnchor constraintEqualToConstant:36.0],
        [closeBtn.heightAnchor constraintEqualToConstant:36.0],

        [shareBtn.trailingAnchor constraintEqualToAnchor:safe.trailingAnchor constant:-12.0],
        [shareBtn.centerYAnchor constraintEqualToAnchor:header.centerYAnchor],
        [shareBtn.widthAnchor constraintEqualToConstant:36.0],
        [shareBtn.heightAnchor constraintEqualToConstant:36.0],

        [titleLbl.leadingAnchor constraintEqualToAnchor:closeBtn.trailingAnchor constant:10.0],
        [titleLbl.trailingAnchor constraintEqualToAnchor:shareBtn.leadingAnchor constant:-10.0],
        [titleLbl.centerYAnchor constraintEqualToAnchor:header.centerYAnchor],

        [sep.leadingAnchor constraintEqualToAnchor:header.leadingAnchor],
        [sep.trailingAnchor constraintEqualToAnchor:header.trailingAnchor],
        [sep.bottomAnchor constraintEqualToAnchor:header.bottomAnchor],
        [sep.heightAnchor constraintEqualToConstant:0.5],

        [pvc.view.topAnchor constraintEqualToAnchor:header.bottomAnchor],
        [pvc.view.leadingAnchor constraintEqualToAnchor:self.view.leadingAnchor],
        [pvc.view.trailingAnchor constraintEqualToAnchor:self.view.trailingAnchor],
        [pvc.view.bottomAnchor constraintEqualToAnchor:self.view.bottomAnchor],
    ]];
}

- (UIButton *)makeHeaderIconButtonWithSymbol:(NSString *)symbolName
                          accessibilityLabel:(NSString *)label
                                      action:(SEL)action {
    UIButton *btn = [UIButton buttonWithType:UIButtonTypeSystem];
    btn.translatesAutoresizingMaskIntoConstraints = NO;
    UIImageSymbolConfiguration *cfg = [UIImageSymbolConfiguration configurationWithPointSize:14.5 weight:UIImageSymbolWeightSemibold];
    UIImage *img = [UIImage systemImageNamed:symbolName withConfiguration:cfg];
    [btn setImage:img forState:UIControlStateNormal];
    btn.tintColor = [UIColor colorWithWhite:0.96 alpha:0.94];
    btn.backgroundColor = [UIColor colorWithWhite:1.0 alpha:0.10];
    btn.layer.cornerRadius = 18.0;
    btn.layer.borderWidth = 0.5;
    btn.layer.borderColor = [UIColor colorWithWhite:1.0 alpha:0.16].CGColor;
    btn.clipsToBounds = YES;
    btn.accessibilityLabel = label;
    [btn addTarget:self action:action forControlEvents:UIControlEventTouchUpInside];
    return btn;
}

- (void)viewDidAppear:(BOOL)animated {
    [super viewDidAppear:animated];
    if (!self.didStartPlayback) {
        self.didStartPlayback = YES;
        [self.playerVC.player play];
    }
}

- (void)onCloseTapped {
    [self dismissViewControllerAnimated:YES completion:nil];
}

- (void)presentShareForLocalURL:(NSURL *)localURL tempDir:(NSString *)tempDir {
    if (!localURL || ![[NSFileManager defaultManager] fileExistsAtPath:localURL.path]) {
        if (tempDir.length > 0) [[NSFileManager defaultManager] removeItemAtPath:tempDir error:nil];
        return;
    }
    self.activeShareCount += 1;
    LoomShareFileItem *item = [[LoomShareFileItem alloc] initWithFileURL:localURL title:self.displayTitle];
    UIActivityViewController *avc = [[UIActivityViewController alloc] initWithActivityItems:@[item]
                                                                      applicationActivities:nil];
    UIPopoverPresentationController *pop = avc.popoverPresentationController;
    if (pop) {
        pop.sourceView = self.shareButton ?: self.view;
        pop.sourceRect = self.shareButton ? self.shareButton.bounds : CGRectMake(CGRectGetMidX(self.view.bounds), 60.0, 1.0, 1.0);
        pop.permittedArrowDirections = UIPopoverArrowDirectionUp;
    }
    __weak typeof(self) weakSelf = self;
    avc.completionWithItemsHandler = ^(UIActivityType activityType, BOOL completed, NSArray *returnedItems, NSError *activityError) {
        (void)activityType;
        (void)completed;
        (void)returnedItems;
        (void)activityError;
        dispatch_async(dispatch_get_main_queue(), ^{
            if (tempDir.length > 0) {
                [[NSFileManager defaultManager] removeItemAtPath:tempDir error:nil];
            }
            __strong typeof(weakSelf) strongSelf = weakSelf;
            if (!strongSelf) return;
            if (strongSelf.activeShareCount > 0) strongSelf.activeShareCount -= 1;
            [strongSelf maybeCleanupDir];
        });
    };
    [self presentViewController:avc animated:YES completion:nil];
}

- (void)onShareTapped {
    if (!self.fileURL) return;
    if (self.fileURL.isFileURL) {
        [self presentShareForLocalURL:self.fileURL tempDir:nil];
        return;
    }
    // Loopback streaming URL: materialize cleanly via loopback proxy (zero duplicate upstream fetch!)
    self.shareButton.enabled = NO;
    __weak typeof(self) weakSelf = self;
    NSURL *srcURL = self.fileURL;
    NSString *title = self.displayTitle.length > 0 ? self.displayTitle : @"video.mp4";
    NSURLSessionDownloadTask *task = [[NSURLSession sharedSession] downloadTaskWithURL:srcURL completionHandler:^(NSURL *loc, NSURLResponse *resp, NSError *err) {
        (void)resp;
        NSString *tmpDir = nil;
        NSURL *staged = nil;
        if (!err && loc) {
            NSString *base = [NSTemporaryDirectory() stringByAppendingPathComponent:[[NSUUID UUID] UUIDString]];
            if ([[NSFileManager defaultManager] createDirectoryAtPath:base withIntermediateDirectories:YES attributes:nil error:nil]) {
                NSString *leaf = title.lastPathComponent;
                if (leaf.length == 0) leaf = @"video.mp4";
                if (leaf.pathExtension.length == 0 && srcURL.pathExtension.length > 0) {
                    leaf = [leaf stringByAppendingPathExtension:srcURL.pathExtension];
                }
                NSURL *dst = [NSURL fileURLWithPath:[base stringByAppendingPathComponent:leaf]];
                if ([[NSFileManager defaultManager] moveItemAtURL:loc toURL:dst error:nil]) {
                    tmpDir = base;
                    staged = dst;
                } else {
                    [[NSFileManager defaultManager] removeItemAtPath:base error:nil];
                }
            }
        }
        dispatch_async(dispatch_get_main_queue(), ^{
            __strong typeof(weakSelf) strongSelf = weakSelf;
            if (!strongSelf) {
                if (tmpDir.length > 0) [[NSFileManager defaultManager] removeItemAtPath:tmpDir error:nil];
                return;
            }
            strongSelf.shareButton.enabled = YES;
            if (staged && !strongSelf.playerDismissed) {
                [strongSelf presentShareForLocalURL:staged tempDir:tmpDir];
            } else if (tmpDir.length > 0) {
                [[NSFileManager defaultManager] removeItemAtPath:tmpDir error:nil];
            }
        });
    }];
    [task resume];
}

- (void)maybeCleanupDir {
    if (!self.playerDismissed || self.activeShareCount > 0) return;
    loom_notify_loopback_proxy_close(self.fileURL);
    NSString *dir = self.cleanupDir;
    self.cleanupDir = nil;
    if (dir.length > 0) {
        dispatch_after(
            dispatch_time(DISPATCH_TIME_NOW, (int64_t)(2 * NSEC_PER_SEC)),
            dispatch_get_global_queue(QOS_CLASS_UTILITY, 0),
            ^{ [[NSFileManager defaultManager] removeItemAtPath:dir error:nil]; }
        );
    }
}

- (void)viewDidDisappear:(BOOL)animated {
    [super viewDidDisappear:animated];
    if (self.isBeingDismissed || self.movingFromParentViewController) {
        [self.playerVC.player pause];
        self.playerVC.player = nil;
        self.playerDismissed = YES;
        [self maybeCleanupDir];
    }
}

@end
#else
@interface LoomMacVideoWindowController : NSWindowController <NSWindowDelegate>
@property(nonatomic, strong) AVPlayerView *playerView;
@property(nonatomic, strong) NSURL *mediaURL;
@property(nonatomic, copy) NSString *cleanupDir;
@end

static NSMutableArray<LoomMacVideoWindowController *> *g_mac_video_controllers = nil;

@implementation LoomMacVideoWindowController
- (void)cancelOperation:(id)sender {
    (void)sender;
    [self.window close];
}
- (void)windowWillClose:(NSNotification *)notification {
    (void)notification;
    if (self.playerView.player) {
        [self.playerView.player pause];
        self.playerView.player = nil;
    }
    loom_notify_loopback_proxy_close(self.mediaURL);
    self.mediaURL = nil;
    NSString *dir = self.cleanupDir;
    self.cleanupDir = nil;
    if (dir.length > 0) {
        dispatch_after(
            dispatch_time(DISPATCH_TIME_NOW, (int64_t)(1 * NSEC_PER_SEC)),
            dispatch_get_global_queue(QOS_CLASS_UTILITY, 0),
            ^{ [[NSFileManager defaultManager] removeItemAtPath:dir error:nil]; }
        );
    }
    [g_mac_video_controllers removeObject:self];
}
@end
#endif

static void loom_run_on_main_sync(void (^block)(void)) {
    if (NSThread.isMainThread) {
        block();
    } else {
        dispatch_semaphore_t sem = dispatch_semaphore_create(0);
        dispatch_async(dispatch_get_main_queue(), ^{
            block();
            dispatch_semaphore_signal(sem);
        });
        (void)dispatch_semaphore_wait(sem, dispatch_time(DISPATCH_TIME_NOW, 10LL * NSEC_PER_SEC));
    }
}

static NSURL *loom_prepare_local_file_url(
    const char *file_path_c,
    const char *cleanup_dir_c,
    NSString **outCleanupDir
) {
    NSString *cleanupDir = (cleanup_dir_c && cleanup_dir_c[0] != '\0')
        ? [NSString stringWithUTF8String:cleanup_dir_c]
        : @"";
    if (outCleanupDir) *outCleanupDir = cleanupDir;
    if (!file_path_c || file_path_c[0] == '\0') {
        if (cleanupDir.length > 0) [[NSFileManager defaultManager] removeItemAtPath:cleanupDir error:nil];
        return nil;
    }
    NSString *path = [NSString stringWithUTF8String:file_path_c];
    BOOL isDir = NO;
    if (!path || ![[NSFileManager defaultManager] fileExistsAtPath:path isDirectory:&isDir] || isDir) {
        if (cleanupDir.length > 0) [[NSFileManager defaultManager] removeItemAtPath:cleanupDir error:nil];
        return nil;
    }
    return [NSURL fileURLWithPath:path isDirectory:NO];
}

int32_t loom_ios_play_video(
    const char *file_path_c,
    const char *title_c,
    const char *cleanup_dir_c,
    uint8_t **out_err,
    int32_t *out_err_len
) {
    if (out_err) *out_err = NULL;
    if (out_err_len) *out_err_len = 0;
    @autoreleasepool {
        NSString *cleanupDir = (cleanup_dir_c && cleanup_dir_c[0] != '\0')
            ? [NSString stringWithUTF8String:cleanup_dir_c]
            : @"";
        NSURL *fileURL = nil;
        if (file_path_c && strncmp(file_path_c, "http://127.0.0.1:", 17) == 0) {
            NSString *uStr = [NSString stringWithUTF8String:file_path_c];
            fileURL = uStr ? [NSURL URLWithString:uStr] : nil;
        } else {
            fileURL = loom_prepare_local_file_url(file_path_c, cleanup_dir_c, &cleanupDir);
        }
        if (!fileURL) {
            loom_copy_nsstring_out(@"unavailable", out_err, out_err_len);
            return -1;
        }
        NSString *title = (title_c && title_c[0] != '\0') ? [NSString stringWithUTF8String:title_c] : @"Video";
        __block BOOL presented = NO;

        void (^presentBlock)(void) = ^{
#if TARGET_OS_IPHONE
            UIViewController *vc = loom_top_presenting_vc();
            if (!vc) {
                if (cleanupDir.length > 0) {
                    [[NSFileManager defaultManager] removeItemAtPath:cleanupDir error:nil];
                }
                return;
            }
            AVAudioSession *audio = [AVAudioSession sharedInstance];
            [audio setCategory:AVAudioSessionCategoryPlayback error:nil];
            [audio setActive:YES error:nil];
            AVPlayer *player = [AVPlayer playerWithURL:fileURL];
            AVPlayerViewController *pvc = [[AVPlayerViewController alloc] init];
            pvc.player = player;
            pvc.title = title;
            pvc.showsPlaybackControls = YES;
            pvc.allowsPictureInPicturePlayback = YES;
            pvc.entersFullScreenWhenPlaybackBegins = NO;

            LoomVideoPlayerContainerViewController *container = [[LoomVideoPlayerContainerViewController alloc] init];
            container.playerVC = pvc;
            container.fileURL = fileURL;
            container.displayTitle = title;
            container.cleanupDir = cleanupDir;
            container.modalPresentationStyle = UIModalPresentationFullScreen;
            [vc presentViewController:container animated:YES completion:nil];
            presented = YES;
#else
            if (!g_mac_video_controllers) {
                g_mac_video_controllers = [NSMutableArray array];
            }
            NSScreen *scr = NSScreen.mainScreen ?: NSScreen.screens.firstObject;
            NSRect vis = scr ? scr.visibleFrame : NSMakeRect(0, 0, 1440, 900);
            CGFloat winW = MIN(960.0, vis.size.width * 0.85);
            CGFloat winH = MIN(560.0, vis.size.height * 0.85);
            NSRect frame = NSMakeRect(
                vis.origin.x + (vis.size.width - winW) * 0.5,
                vis.origin.y + (vis.size.height - winH) * 0.5,
                winW, winH
            );
            NSWindowStyleMask mask = NSWindowStyleMaskTitled
                | NSWindowStyleMaskClosable
                | NSWindowStyleMaskResizable
                | NSWindowStyleMaskMiniaturizable
                | NSWindowStyleMaskFullSizeContentView;
            NSWindow *win = [[NSWindow alloc] initWithContentRect:frame
                                                        styleMask:mask
                                                          backing:NSBackingStoreBuffered
                                                            defer:NO];
            win.title = title;
            win.titlebarAppearsTransparent = YES;
            win.appearance = [NSAppearance appearanceNamed:NSAppearanceNameDarkAqua];
            win.backgroundColor = [NSColor colorWithSRGBRed:9.0/255.0 green:9.0/255.0 blue:11.0/255.0 alpha:1.0];
            win.releasedWhenClosed = NO;

            AVPlayerView *pv = [[AVPlayerView alloc] initWithFrame:win.contentView.bounds];
            pv.autoresizingMask = NSViewWidthSizable | NSViewHeightSizable;
            pv.controlsStyle = AVPlayerViewControlsStyleFloating;
            pv.showsFullScreenToggleButton = YES;
            pv.showsSharingServiceButton = YES;
            pv.videoGravity = AVLayerVideoGravityResizeAspect;
            AVPlayer *player = [AVPlayer playerWithURL:fileURL];
            pv.player = player;
            win.contentView = pv;

            LoomMacVideoWindowController *wc = [[LoomMacVideoWindowController alloc] initWithWindow:win];
            wc.playerView = pv;
            wc.mediaURL = fileURL;
            wc.cleanupDir = cleanupDir;
            win.delegate = wc;
            [g_mac_video_controllers addObject:wc];
            [wc showWindow:nil];
            [win makeKeyAndOrderFront:nil];
            [player play];
            presented = YES;
#endif
        };

        loom_run_on_main_sync(presentBlock);

        if (!presented) {
            loom_copy_nsstring_out(@"unavailable", out_err, out_err_len);
            return -1;
        }
        return 0;
    }
}

int32_t loom_is_desktop(void) {
#if TARGET_OS_IPHONE
    return 0;
#else
    return 1;
#endif
}

#if TARGET_OS_IPHONE

static BOOL loom_file_looks_like_svg(NSURL *fileURL) {
    if (!fileURL) return NO;
    NSString *ext = fileURL.pathExtension.lowercaseString ?: @"";
    if ([ext isEqualToString:@"svg"] || [ext isEqualToString:@"svgz"]) {
        return YES;
    }
    NSFileHandle *fh = [NSFileHandle fileHandleForReadingFromURL:fileURL error:nil];
    if (!fh) return NO;
    NSData *head = [fh readDataOfLength:4096];
    [fh closeFile];
    if (!head || head.length < 4) return NO;
    const uint8_t *b = (const uint8_t *)head.bytes;
    size_t n = (size_t)head.length;
    size_t i = 0;
    if (n >= 3 && b[0] == 0xEF && b[1] == 0xBB && b[2] == 0xBF) i = 3;
    while (i < n && (b[i] == ' ' || b[i] == '\t' || b[i] == '\r' || b[i] == '\n')) i++;
    if (i >= n || b[i] != '<') return NO;
    NSData *slice = [NSData dataWithBytes:(b + i) length:(n - i)];
    NSString *s = [[NSString alloc] initWithData:slice encoding:NSUTF8StringEncoding];
    if (!s) s = [[NSString alloc] initWithData:slice encoding:NSISOLatin1StringEncoding];
    if (!s) return NO;
    NSString *low = s.lowercaseString;
    return [low hasPrefix:@"<svg"] || [low containsString:@"<svg "] || [low containsString:@"<svg>"] || [low containsString:@"<svg\n"] || [low containsString:@"<svg\t"];
}

static NSData *loom_transcode_image_file_to_lossless_png(NSURL *fileURL) {
    if (!fileURL) return nil;
    CGImageSourceRef src = CGImageSourceCreateWithURL((__bridge CFURLRef)fileURL, NULL);
    if (!src) return nil;
    CGImageRef cgImg = CGImageSourceCreateImageAtIndex(src, 0, NULL);
    CFRelease(src);
    if (!cgImg) return nil;
    NSMutableData *pngData = [NSMutableData data];
    CGImageDestinationRef dst = CGImageDestinationCreateWithData(
        (__bridge CFMutableDataRef)pngData,
        (__bridge CFStringRef)UTTypePNG.identifier,
        1,
        NULL
    );
    BOOL ok = NO;
    if (dst) {
        CGImageDestinationAddImage(dst, cgImg, NULL);
        ok = CGImageDestinationFinalize(dst);
        CFRelease(dst);
    }
    CGImageRelease(cgImg);
    return (ok && pngData.length > 0) ? pngData : nil;
}

static UIImage *loom_make_share_thumbnail(NSURL *fileURL) {
    if (!fileURL) return nil;
    CGImageSourceRef src = CGImageSourceCreateWithURL((__bridge CFURLRef)fileURL, NULL);
    if (!src) return nil;
    NSDictionary *opts = @{
        (id)kCGImageSourceCreateThumbnailFromImageAlways: @YES,
        (id)kCGImageSourceCreateThumbnailWithTransform: @YES,
        (id)kCGImageSourceThumbnailMaxPixelSize: @512,
    };
    CGImageRef thumb = CGImageSourceCreateThumbnailAtIndex(src, 0, (__bridge CFDictionaryRef)opts);
    CFRelease(src);
    if (!thumb) return nil;
    UIImage *img = [UIImage imageWithCGImage:thumb];
    CGImageRelease(thumb);
    return img;
}

@implementation LoomShareFileItem

- (instancetype)initWithFileURL:(NSURL *)url title:(NSString *)title {
    self = [super init];
    if (!self) return nil;
    _fileURL = url;
    _displayTitle = (title.length > 0) ? [title copy] : (url.lastPathComponent ?: @"");
    return self;
}

- (id)activityViewControllerPlaceholderItem:(UIActivityViewController *)activityViewController {
    (void)activityViewController;
    return self.fileURL;
}

- (id)activityViewController:(UIActivityViewController *)activityViewController itemForActivityType:(UIActivityType)activityType {
    (void)activityViewController;
    (void)activityType;
    return self.fileURL;
}

- (NSString *)activityViewController:(UIActivityViewController *)activityViewController subjectForActivityType:(UIActivityType)activityType {
    (void)activityViewController;
    (void)activityType;
    return self.displayTitle;
}

- (LPLinkMetadata *)activityViewControllerLinkMetadata:(UIActivityViewController *)activityViewController {
    (void)activityViewController;
    LPLinkMetadata *meta = [[LPLinkMetadata alloc] init];
    meta.originalURL = self.fileURL;
    meta.URL = self.fileURL;
    meta.title = self.displayTitle;
    UIImage *thumb = loom_make_share_thumbnail(self.fileURL);
    if (thumb) {
        NSItemProvider *provider = [[NSItemProvider alloc] initWithObject:thumb];
        meta.imageProvider = provider;
        meta.iconProvider = provider;
    }
    return meta;
}

@end

#endif

int32_t loom_ios_save_image_to_photos(
    const char *file_path_c,
    uint8_t **out_err,
    int32_t *out_err_len
) {
    if (out_err) *out_err = NULL;
    if (out_err_len) *out_err_len = 0;
#if TARGET_OS_IPHONE
    @autoreleasepool {
        if (NSThread.isMainThread) {
            loom_copy_nsstring_out(@"unavailable", out_err, out_err_len);
            return -1;
        }
        if (!file_path_c || file_path_c[0] == '\0') {
            loom_copy_nsstring_out(@"unavailable", out_err, out_err_len);
            return -1;
        }
        NSString *path = [NSString stringWithUTF8String:file_path_c];
        BOOL isDir = NO;
        if (!path || ![[NSFileManager defaultManager] fileExistsAtPath:path isDirectory:&isDir] || isDir) {
            loom_copy_nsstring_out(@"unavailable", out_err, out_err_len);
            return -1;
        }
        NSURL *fileURL = [NSURL fileURLWithPath:path isDirectory:NO];
        if (loom_file_looks_like_svg(fileURL)) {
            loom_copy_nsstring_out(@"unsupported_format", out_err, out_err_len);
            return -3;
        }

        PHAuthorizationStatus status = [PHPhotoLibrary authorizationStatusForAccessLevel:PHAccessLevelAddOnly];
        if (status == PHAuthorizationStatusNotDetermined) {
            dispatch_semaphore_t authSem = dispatch_semaphore_create(0);
            __block PHAuthorizationStatus granted = PHAuthorizationStatusDenied;
            [PHPhotoLibrary requestAuthorizationForAccessLevel:PHAccessLevelAddOnly handler:^(PHAuthorizationStatus st) {
                granted = st;
                dispatch_semaphore_signal(authSem);
            }];
            if (dispatch_semaphore_wait(authSem, dispatch_time(DISPATCH_TIME_NOW, 120LL * NSEC_PER_SEC)) != 0) {
                loom_copy_nsstring_out(@"permission_denied", out_err, out_err_len);
                return -2;
            }
            status = granted;
        }
        if (status != PHAuthorizationStatusAuthorized && status != PHAuthorizationStatusLimited) {
            loom_copy_nsstring_out(@"permission_denied", out_err, out_err_len);
            return -2;
        }

        PHAssetResourceCreationOptions *opts = [[PHAssetResourceCreationOptions alloc] init];
        opts.shouldMoveFile = NO;
        NSString *origName = fileURL.lastPathComponent;
        if (origName.length > 0) {
            opts.originalFilename = origName;
        }

        dispatch_semaphore_t saveSem = dispatch_semaphore_create(0);
        __block BOOL saved = NO;
        __block NSError *saveErr = nil;
        [[PHPhotoLibrary sharedPhotoLibrary] performChanges:^{
            PHAssetCreationRequest *req = [PHAssetCreationRequest creationRequestForAsset];
            [req addResourceWithType:PHAssetResourceTypePhoto fileURL:fileURL options:opts];
        } completionHandler:^(BOOL success, NSError * _Nullable error) {
            saved = success;
            saveErr = error;
            dispatch_semaphore_signal(saveSem);
        }];
        if (dispatch_semaphore_wait(saveSem, dispatch_time(DISPATCH_TIME_NOW, 60LL * NSEC_PER_SEC)) != 0) {
            loom_copy_nsstring_out(@"unavailable", out_err, out_err_len);
            return -1;
        }
        if (saved) {
            return 0;
        }

        // Lossless PNG fallback for raster formats Photos rejects directly (e.g. WebP / BMP / ICO).
        NSData *pngData = loom_transcode_image_file_to_lossless_png(fileURL);
        if (pngData && pngData.length > 0) {
            PHAssetResourceCreationOptions *pngOpts = [[PHAssetResourceCreationOptions alloc] init];
            NSString *base = origName.stringByDeletingPathExtension;
            pngOpts.originalFilename = (base.length > 0) ? [base stringByAppendingPathExtension:@"png"] : @"image.png";
            pngOpts.uniformTypeIdentifier = UTTypePNG.identifier;
            dispatch_semaphore_t retrySem = dispatch_semaphore_create(0);
            __block BOOL retrySaved = NO;
            __block NSError *retryErr = nil;
            [[PHPhotoLibrary sharedPhotoLibrary] performChanges:^{
                PHAssetCreationRequest *req = [PHAssetCreationRequest creationRequestForAsset];
                [req addResourceWithType:PHAssetResourceTypePhoto data:pngData options:pngOpts];
            } completionHandler:^(BOOL success, NSError * _Nullable error) {
                retrySaved = success;
                retryErr = error;
                dispatch_semaphore_signal(retrySem);
            }];
            if (dispatch_semaphore_wait(retrySem, dispatch_time(DISPATCH_TIME_NOW, 60LL * NSEC_PER_SEC)) == 0 && retrySaved) {
                return 0;
            }
            if (retryErr) saveErr = retryErr;
        }

        NSString *msg = saveErr.localizedDescription;
        loom_copy_nsstring_out((msg.length > 0) ? msg : @"unavailable", out_err, out_err_len);
        return -1;
    }
#else
    (void)file_path_c;
    loom_copy_nsstring_out(@"unavailable", out_err, out_err_len);
    return -1;
#endif
}

int32_t loom_ios_share_file(
    const char *file_path_c,
    const char *title_c,
    const char *cleanup_dir_c,
    uint8_t **out_err,
    int32_t *out_err_len
) {
    if (out_err) *out_err = NULL;
    if (out_err_len) *out_err_len = 0;
    @autoreleasepool {
        NSString *cleanupDir = @"";
#if !TARGET_OS_IPHONE
        if (!NSApp) {
            (void)loom_prepare_local_file_url(NULL, cleanup_dir_c, &cleanupDir);
            loom_copy_nsstring_out(@"unavailable", out_err, out_err_len);
            return -1;
        }
#endif
        NSURL *fileURL = loom_prepare_local_file_url(file_path_c, cleanup_dir_c, &cleanupDir);
        if (!fileURL) {
            loom_copy_nsstring_out(@"unavailable", out_err, out_err_len);
            return -1;
        }
        __block BOOL presented = NO;
#if TARGET_OS_IPHONE
        NSString *title = (title_c && title_c[0] != '\0') ? [NSString stringWithUTF8String:title_c] : @"";
        LoomShareFileItem *item = [[LoomShareFileItem alloc] initWithFileURL:fileURL title:title];
        void (^presentBlock)(void) = ^{
            UIViewController *vc = loom_top_presenting_vc();
            if (!vc) {
                if (cleanupDir.length > 0) [[NSFileManager defaultManager] removeItemAtPath:cleanupDir error:nil];
                return;
            }
            UIActivityViewController *avc = [[UIActivityViewController alloc] initWithActivityItems:@[item]
                                                                              applicationActivities:nil];
            UIPopoverPresentationController *pop = avc.popoverPresentationController;
            if (pop) {
                pop.sourceView = vc.view;
                CGRect b = vc.view.bounds;
                pop.sourceRect = CGRectMake(CGRectGetMidX(b), CGRectGetMidY(b), 1.0, 1.0);
                pop.permittedArrowDirections = 0;
            }
            NSString *cleanupCopy = (cleanupDir.length > 0) ? [cleanupDir copy] : nil;
            avc.completionWithItemsHandler = ^(UIActivityType activityType, BOOL completed, NSArray *returnedItems, NSError *activityError) {
                (void)activityType; (void)completed; (void)returnedItems; (void)activityError;
                if (cleanupCopy.length > 0) {
                    dispatch_after(
                        dispatch_time(DISPATCH_TIME_NOW, (int64_t)(2 * NSEC_PER_SEC)),
                        dispatch_get_global_queue(QOS_CLASS_UTILITY, 0),
                        ^{ [[NSFileManager defaultManager] removeItemAtPath:cleanupCopy error:nil]; }
                    );
                }
            };
            [vc presentViewController:avc animated:YES completion:nil];
            presented = YES;
        };
#else
        (void)title_c;
        void (^presentBlock)(void) = ^{
            NSWindow *win = NSApp.keyWindow ?: NSApp.mainWindow ?: NSApp.windows.firstObject;
            NSView *anchorView = win.contentView;
            if (!anchorView) {
                if (cleanupDir.length > 0) [[NSFileManager defaultManager] removeItemAtPath:cleanupDir error:nil];
                return;
            }
            NSSharingServicePicker *picker = [[NSSharingServicePicker alloc] initWithItems:@[fileURL]];
            NSRect b = anchorView.bounds;
            NSRect anchor = NSMakeRect(NSMidX(b) - 1.0, NSMidY(b) - 1.0, 2.0, 2.0);
            [picker showRelativeToRect:anchor ofView:anchorView preferredEdge:NSRectEdgeMinY];
            presented = YES;
            if (cleanupDir.length > 0) {
                NSString *cleanupCopy = [cleanupDir copy];
                dispatch_after(
                    dispatch_time(DISPATCH_TIME_NOW, (int64_t)(120 * NSEC_PER_SEC)),
                    dispatch_get_global_queue(QOS_CLASS_UTILITY, 0),
                    ^{ [[NSFileManager defaultManager] removeItemAtPath:cleanupCopy error:nil]; }
                );
            }
        };
#endif
        loom_run_on_main_sync(presentBlock);
        if (!presented) {
            loom_copy_nsstring_out(@"unavailable", out_err, out_err_len);
            return -1;
        }
        return 0;
    }
}

#if TARGET_OS_IPHONE
typedef UIColor LoomQcColor;
typedef UIFont LoomQcFont;
typedef UIFontWeight LoomQcFontWeight;
static LoomQcColor *loom_uicolor_from_rgba(uint32_t rgba) {
    CGFloat r = ((rgba >> 24) & 0xFF) / 255.0;
    CGFloat g = ((rgba >> 16) & 0xFF) / 255.0;
    CGFloat b = ((rgba >> 8) & 0xFF) / 255.0;
    CGFloat a = (rgba & 0xFF) / 255.0;
    return [UIColor colorWithRed:r green:g blue:b alpha:a];
}
static inline void loom_qc_color_get_rgba(LoomQcColor *col, CGFloat *r, CGFloat *g, CGFloat *b, CGFloat *a) {
    [col getRed:r green:g blue:b alpha:a];
}
static inline LoomQcColor *loom_qc_color_rgba(CGFloat r, CGFloat g, CGFloat b, CGFloat a) {
    return [UIColor colorWithRed:r green:g blue:b alpha:a];
}
static inline LoomQcFontWeight loom_qc_font_weight(int32_t w) {
    if (w >= 700) return UIFontWeightBold;
    if (w >= 600) return UIFontWeightSemibold;
    if (w >= 500) return UIFontWeightMedium;
    return UIFontWeightRegular;
}
static inline LoomQcFont *loom_qc_system_font(CGFloat size, int32_t weight, BOOL italic, BOOL mono) {
    if (mono) return [UIFont monospacedSystemFontOfSize:size weight:loom_qc_font_weight(weight)];
    if (italic) return [UIFont italicSystemFontOfSize:size];
    return [UIFont systemFontOfSize:size weight:loom_qc_font_weight(weight)];
}
#else
typedef NSColor LoomQcColor;
typedef NSFont LoomQcFont;
typedef NSFontWeight LoomQcFontWeight;
static LoomQcColor *loom_uicolor_from_rgba(uint32_t rgba) {
    CGFloat r = ((rgba >> 24) & 0xFF) / 255.0;
    CGFloat g = ((rgba >> 16) & 0xFF) / 255.0;
    CGFloat b = ((rgba >> 8) & 0xFF) / 255.0;
    CGFloat a = (rgba & 0xFF) / 255.0;
    return [NSColor colorWithSRGBRed:r green:g blue:b alpha:a];
}
static inline void loom_qc_color_get_rgba(LoomQcColor *col, CGFloat *r, CGFloat *g, CGFloat *b, CGFloat *a) {
    NSColor *srgb = [col colorUsingColorSpace:[NSColorSpace sRGBColorSpace]] ?: col;
    [srgb getRed:r green:g blue:b alpha:a];
}
static inline LoomQcColor *loom_qc_color_rgba(CGFloat r, CGFloat g, CGFloat b, CGFloat a) {
    return [NSColor colorWithSRGBRed:r green:g blue:b alpha:a];
}
static inline LoomQcFontWeight loom_qc_font_weight(int32_t w) {
    if (w >= 700) return NSFontWeightBold;
    if (w >= 600) return NSFontWeightSemibold;
    if (w >= 500) return NSFontWeightMedium;
    return NSFontWeightRegular;
}
static inline LoomQcFont *loom_qc_system_font(CGFloat size, int32_t weight, BOOL italic, BOOL mono) {
    if (mono) return [NSFont monospacedSystemFontOfSize:size weight:loom_qc_font_weight(weight)];
    NSFont *base = [NSFont systemFontOfSize:size weight:loom_qc_font_weight(weight)];
    if (italic) {
        NSFont *it = [[NSFontManager sharedFontManager] convertFont:base toHaveTrait:NSItalicFontMask];
        if (it) return it;
    }
    return base;
}
#endif

static inline void loom_qc_fill_rounded_rect(CGContextRef ctx, CGRect rect, CGFloat radius, LoomQcColor *color) {
    if (!ctx || rect.size.width <= 0.0 || rect.size.height <= 0.0) return;
    CGFloat r = MAX(0.0, MIN(radius, MIN(rect.size.width, rect.size.height) * 0.5));
    CGContextSetFillColorWithColor(ctx, color.CGColor);
    if (r <= 0.01) {
        CGContextFillRect(ctx, rect);
        return;
    }
    CGPathRef path = CGPathCreateWithRoundedRect(rect, r, r, NULL);
    CGContextAddPath(ctx, path);
    CGContextFillPath(ctx);
    CGPathRelease(path);
}

static inline void loom_qc_stroke_rounded_rect(CGContextRef ctx, CGRect rect, CGFloat radius, CGFloat lineWidth, LoomQcColor *color) {
    if (!ctx || rect.size.width <= 0.0 || rect.size.height <= 0.0) return;
    CGFloat r = MAX(0.0, MIN(radius, MIN(rect.size.width, rect.size.height) * 0.5));
    CGContextSetStrokeColorWithColor(ctx, color.CGColor);
    CGContextSetLineWidth(ctx, lineWidth);
    if (r <= 0.01) {
        CGContextStrokeRect(ctx, rect);
        return;
    }
    CGPathRef path = CGPathCreateWithRoundedRect(rect, r, r, NULL);
    CGContextAddPath(ctx, path);
    CGContextStrokePath(ctx);
    CGPathRelease(path);
}

static inline void loom_qc_clip_rounded_rect(CGContextRef ctx, CGRect rect, CGFloat radius) {
    if (!ctx || rect.size.width <= 0.0 || rect.size.height <= 0.0) return;
    CGFloat r = MAX(0.0, MIN(radius, MIN(rect.size.width, rect.size.height) * 0.5));
    if (r <= 0.01) {
        CGContextClipToRect(ctx, rect);
        return;
    }
    CGPathRef path = CGPathCreateWithRoundedRect(rect, r, r, NULL);
    CGContextAddPath(ctx, path);
    CGContextClip(ctx);
    CGPathRelease(path);
}

int32_t loom_ios_copy_image_to_pasteboard(
    const char *file_path_c,
    uint8_t **out_err,
    int32_t *out_err_len
) {
    if (out_err) *out_err = NULL;
    if (out_err_len) *out_err_len = 0;
#if TARGET_OS_IPHONE
    @autoreleasepool {
        if (!file_path_c || file_path_c[0] == '\0') {
            loom_copy_nsstring_out(@"unavailable", out_err, out_err_len);
            return -1;
        }
        NSString *path = [NSString stringWithUTF8String:file_path_c];
        NSData *data = path ? [NSData dataWithContentsOfFile:path] : nil;
        UIImage *img = data ? [UIImage imageWithData:data] : nil;
        if (!img) {
            loom_copy_nsstring_out(@"invalid_image", out_err, out_err_len);
            return -1;
        }
        dispatch_block_t writeBlock = ^{
            [UIPasteboard generalPasteboard].image = img;
        };
        if (NSThread.isMainThread) {
            writeBlock();
        } else {
            dispatch_sync(dispatch_get_main_queue(), writeBlock);
        }
        return 0;
    }
#else
    @autoreleasepool {
        if (!file_path_c || file_path_c[0] == '\0') {
            loom_copy_nsstring_out(@"unavailable", out_err, out_err_len);
            return -1;
        }
        NSString *path = [NSString stringWithUTF8String:file_path_c];
        NSData *data = path ? [NSData dataWithContentsOfFile:path] : nil;
        if (!data || data.length == 0) {
            loom_copy_nsstring_out(@"invalid_image", out_err, out_err_len);
            return -1;
        }
        NSImage *img = [[NSImage alloc] initWithData:data];
        if (!img) {
            loom_copy_nsstring_out(@"invalid_image", out_err, out_err_len);
            return -1;
        }
        NSData *tiffData = [img TIFFRepresentation];
        __block BOOL wrote = NO;
        void (^writeBlock)(void) = ^{
            NSPasteboard *pb = [NSPasteboard generalPasteboard];
            [pb clearContents];
            NSPasteboardItem *item = [[NSPasteboardItem alloc] init];
            [item setData:data forType:NSPasteboardTypePNG];
            if (tiffData && tiffData.length > 0) {
                [item setData:tiffData forType:NSPasteboardTypeTIFF];
            }
            wrote = [pb writeObjects:@[item]];
        };
        if (NSThread.isMainThread) {
            writeBlock();
        } else {
            dispatch_sync(dispatch_get_main_queue(), writeBlock);
        }
        if (!wrote) {
            loom_copy_nsstring_out(@"pasteboard_failed", out_err, out_err_len);
            return -1;
        }
        return 0;
    }
#endif
}

int32_t loom_apple_save_file_dialog(
    const char *file_path_c,
    const char *suggested_name_c,
    uint8_t **out_err,
    int32_t *out_err_len
) {
    if (out_err) *out_err = NULL;
    if (out_err_len) *out_err_len = 0;
#if TARGET_OS_IPHONE
    (void)file_path_c;
    (void)suggested_name_c;
    loom_copy_nsstring_out(@"unavailable", out_err, out_err_len);
    return -1;
#else
    @autoreleasepool {
        if (NSThread.isMainThread) {
            loom_copy_nsstring_out(@"unavailable", out_err, out_err_len);
            return -1;
        }
        if (!NSApp || !file_path_c || file_path_c[0] == '\0') {
            loom_copy_nsstring_out(@"unavailable", out_err, out_err_len);
            return -1;
        }
        NSString *srcPath = [NSString stringWithUTF8String:file_path_c];
        NSData *data = srcPath ? [NSData dataWithContentsOfFile:srcPath] : nil;
        if (!data || data.length == 0) {
            loom_copy_nsstring_out(@"unavailable", out_err, out_err_len);
            return -1;
        }
        NSString *suggested = (suggested_name_c && suggested_name_c[0] != '\0')
            ? [NSString stringWithUTF8String:suggested_name_c]
            : srcPath.lastPathComponent;
        if (!suggested || suggested.length == 0) suggested = @"loom-quote.png";

        dispatch_semaphore_t sem = dispatch_semaphore_create(0);
        __block NSModalResponse resp = NSModalResponseCancel;
        __block NSURL *destURL = nil;
        dispatch_async(dispatch_get_main_queue(), ^{
            NSSavePanel *panel = [NSSavePanel savePanel];
            panel.canCreateDirectories = YES;
            panel.nameFieldStringValue = suggested;
            panel.allowedContentTypes = @[UTTypePNG];
            NSWindow *win = NSApp.keyWindow ?: NSApp.mainWindow ?: NSApp.windows.firstObject;
            if (win) {
                [panel beginSheetModalForWindow:win completionHandler:^(NSModalResponse r) {
                    resp = r;
                    destURL = panel.URL;
                    dispatch_semaphore_signal(sem);
                }];
            } else {
                [panel beginWithCompletionHandler:^(NSModalResponse r) {
                    resp = r;
                    destURL = panel.URL;
                    dispatch_semaphore_signal(sem);
                }];
            }
        });
        (void)dispatch_semaphore_wait(sem, DISPATCH_TIME_FOREVER);
        if (resp != NSModalResponseOK || !destURL) {
            loom_copy_nsstring_out(@"cancelled", out_err, out_err_len);
            return -2;
        }
        NSError *writeErr = nil;
        if (![data writeToURL:destURL options:NSDataWritingAtomic error:&writeErr]) {
            NSString *msg = writeErr.localizedDescription;
            loom_copy_nsstring_out(msg.length > 0 ? msg : @"write_failed", out_err, out_err_len);
            return -1;
        }
        return 0;
    }
#endif
}

// Thin stateless Apple CoreText/CoreGraphics rasterizer for Quote Share Cards (iOS & macOS).
// Consumes the structured `doc_json_c` emitted by pure Sidra `quote_card_kernel.qcSerializeDocJson`.
// All Markdown parsing, selection slicing, UTF-8 safety, context windowing, and palette tokens
// are computed in pure Sidra before calling this rasterizer.
static CGFloat loom_qc_ct_weight_val(int32_t w) {
    if (w >= 700) return 0.40;
    if (w >= 600) return 0.30;
    if (w >= 500) return 0.23;
    return 0.0;
}

/// Resolve a CSV font stack (matching Carafe `carafe_apple_core.h` cascade semantics)
/// to a `UIFont` / `NSFont` with local CJK fallback descriptors (`kCTFontCascadeListAttribute`).
static LoomQcFont *loom_qc_resolve_font_stack(
    NSString *stackCsv,
    CGFloat size,
    int32_t weight,
    BOOL italic,
    BOOL monoFallback
) {
    LoomQcFont *fallback = loom_qc_system_font(size, weight, italic, monoFallback);
    if (!stackCsv || stackCsv.length == 0) return fallback;

    NSArray<NSString *> *parts = [stackCsv componentsSeparatedByString:@","];
    CTFontDescriptorRef primaryDesc = NULL;
    NSMutableArray *cascadeDescs = nil;
    NSMutableSet<NSString *> *seenPs = nil;
    NSSet *famMand = [NSSet setWithObject:(id)kCTFontFamilyNameAttribute];
    NSSet *psMand = [NSSet setWithObject:(id)kCTFontNameAttribute];
    CGFloat ctWt = loom_qc_ct_weight_val(weight);
    uint32_t symMask = italic ? kCTFontItalicTrait : 0;

    for (NSString *raw in parts) {
        NSString *cand = [raw stringByTrimmingCharactersInSet:[NSCharacterSet whitespaceAndNewlineCharacterSet]];
        cand = [cand stringByTrimmingCharactersInSet:[NSCharacterSet characterSetWithCharactersInString:@"\"'"]];
        if (cand.length == 0) continue;
        NSString *low = cand.lowercaseString;
        if ([low isEqualToString:@"ui-sans-serif"] || [low isEqualToString:@"system-ui"]
            || [low isEqualToString:@"-apple-system"] || [low isEqualToString:@"sans-serif"]) {
            continue;
        }
        if ([low isEqualToString:@"ui-serif"] || [low isEqualToString:@"serif"]) {
            cand = @"Georgia";
        } else if ([low isEqualToString:@"ui-monospace"] || [low isEqualToString:@"monospace"]) {
            cand = @"Menlo";
        }

        CTFontDescriptorRef bestDesc = NULL;
        NSMutableDictionary *traits = [NSMutableDictionary dictionary];
        if (ctWt > 0.001) traits[(id)kCTFontWeightTrait] = @(ctWt);
        if (symMask != 0) traits[(id)kCTFontSymbolicTrait] = @(symMask);
        NSDictionary *famAttrs = @{
            (id)kCTFontFamilyNameAttribute: cand,
            (id)kCTFontTraitsAttribute: traits,
        };
        CTFontDescriptorRef famQuery = CTFontDescriptorCreateWithAttributes((__bridge CFDictionaryRef)famAttrs);
        if (famQuery) {
            CFArrayRef matches = CTFontDescriptorCreateMatchingFontDescriptors(famQuery, (__bridge CFSetRef)famMand);
            CFRelease(famQuery);
            if (matches) {
                CFIndex mc = CFArrayGetCount(matches);
                CGFloat bestScore = 1e9;
                for (CFIndex i = 0; i < mc; i++) {
                    CTFontDescriptorRef d = (CTFontDescriptorRef)CFArrayGetValueAtIndex(matches, i);
                    NSURL *u = CFBridgingRelease(CTFontDescriptorCopyAttribute(d, kCTFontURLAttribute));
                    if (!u) continue;
                    NSDictionary *dt = CFBridgingRelease(CTFontDescriptorCopyAttribute(d, kCTFontTraitsAttribute));
                    CGFloat dw = [dt[(id)kCTFontWeightTrait] respondsToSelector:@selector(doubleValue)]
                        ? [dt[(id)kCTFontWeightTrait] doubleValue] : 0.0;
                    uint32_t ds = [dt[(id)kCTFontSymbolicTrait] respondsToSelector:@selector(unsignedIntValue)]
                        ? [dt[(id)kCTFontSymbolicTrait] unsignedIntValue] : 0;
                    BOOL isIt = (ds & kCTFontItalicTrait) != 0;
                    CGFloat score = fabs(dw - ctWt) * 10.0 + (isIt == italic ? 0.0 : 5.0);
                    if (score < bestScore) {
                        bestScore = score;
                        if (bestDesc) CFRelease(bestDesc);
                        bestDesc = (CTFontDescriptorRef)CFRetain(d);
                    }
                }
                CFRelease(matches);
            }
        }
        if (!bestDesc) {
            CTFontDescriptorRef psQuery = CTFontDescriptorCreateWithAttributes((__bridge CFDictionaryRef)@{
                (id)kCTFontNameAttribute: cand,
            });
            if (psQuery) {
                CTFontDescriptorRef md = CTFontDescriptorCreateMatchingFontDescriptor(psQuery, (__bridge CFSetRef)psMand);
                CFRelease(psQuery);
                if (md) {
                    NSURL *u = CFBridgingRelease(CTFontDescriptorCopyAttribute(md, kCTFontURLAttribute));
                    if (u) bestDesc = md;
                    else CFRelease(md);
                }
            }
        }
        if (bestDesc) {
            NSString *psName = CFBridgingRelease(CTFontDescriptorCopyAttribute(bestDesc, kCTFontNameAttribute));
            if (psName.length > 0) {
                if (!seenPs) seenPs = [NSMutableSet set];
                if ([seenPs containsObject:psName]) {
                    CFRelease(bestDesc);
                    continue;
                }
                [seenPs addObject:psName];
            }
            if (!primaryDesc) primaryDesc = bestDesc;
            else {
                if (!cascadeDescs) cascadeDescs = [NSMutableArray array];
                [cascadeDescs addObject:CFBridgingRelease(bestDesc)];
            }
        }
    }

    if (!primaryDesc) return fallback;
    CTFontDescriptorRef finalDesc = primaryDesc;
    if (cascadeDescs.count > 0) {
        CTFontDescriptorRef mod = CTFontDescriptorCreateCopyWithAttributes(
            primaryDesc,
            (__bridge CFDictionaryRef)@{ (id)kCTFontCascadeListAttribute: cascadeDescs }
        );
        if (mod) {
            CFRelease(primaryDesc);
            finalDesc = mod;
        }
    }
    CTFontRef ct = CTFontCreateWithFontDescriptor(finalDesc, size, NULL);
    CFRelease(finalDesc);
    return ct ? CFBridgingRelease(ct) : fallback;
}

static BOOL loom_qc_is_ascii_digit(unichar ch) {
    return ch >= '0' && ch <= '9';
}

static BOOL loom_qc_is_ascii_alnum(unichar ch) {
    return loom_qc_is_ascii_digit(ch) || (ch >= 'A' && ch <= 'Z') || (ch >= 'a' && ch <= 'z');
}

static BOOL loom_qc_is_num_start(NSString *s, NSUInteger i) {
    NSUInteger n = s.length;
    if (i >= n) return NO;
    unichar c = [s characterAtIndex:i];
    if (loom_qc_is_ascii_digit(c)) return YES;
    if ((c == '+' || c == '-' || c == '~' || c == '.' || c == 0x2212) && i + 1 < n) {
        unichar c1 = [s characterAtIndex:i + 1];
        if (loom_qc_is_ascii_digit(c1)) return YES;
        if (c1 == '.' && i + 2 < n && loom_qc_is_ascii_digit([s characterAtIndex:i + 2])) return YES;
    }
    return NO;
}

/// Insert invisible layout-only controls so CoreText mirrors `quote_card_kernel.qcTokenizeAtoms`:
///   - U+2060 (WORD JOINER) keeps signed/decimal/percent/multiplier numbers (`44.6`, `+70.1%`, `-57.6%`, `8.7×`, `1,703`) unbroken
///   - U+200B (ZERO-WIDTH SPACE) adds preferred break points after `_`, `/`, `-` inside long non-numeric identifiers
static NSString *loom_qc_wrap_safe_text(NSString *src) {
    if (!src || src.length <= 1) return src ?: @"";
    NSUInteger n = src.length;
    NSMutableString *out = [NSMutableString stringWithCapacity:n + 16];
    const unichar WJ = 0x2060;
    const unichar ZWSP = 0x200B;
    NSUInteger i = 0;
    while (i < n) {
        if (loom_qc_is_num_start(src, i)) {
            NSUInteger start = i;
            unichar c0 = [src characterAtIndex:i];
            if (c0 == '+' || c0 == '-' || c0 == '~' || c0 == 0x2212) i++;
            while (i < n) {
                unichar c = [src characterAtIndex:i];
                if (loom_qc_is_ascii_digit(c)) i++;
                else if ((c == '.' || c == ',' || c == ':') && i + 1 < n && loom_qc_is_ascii_digit([src characterAtIndex:i + 1])) i++;
                else break;
            }
            while (i < n) {
                unichar c = [src characterAtIndex:i];
                if (c == '%' || c == 0x00D7 || c == 0x2030 || loom_qc_is_ascii_alnum(c)) i++;
                else break;
            }
            // If immediately followed by `_` identifier (e.g. `64_bit`), don't lock the identifier together
            BOOL isIdent = (i < n && [src characterAtIndex:i] == '_');
            for (NSUInteger k = start; k < i; k++) {
                [out appendFormat:@"%C", [src characterAtIndex:k]];
                if (!isIdent && k + 1 < i) {
                    [out appendFormat:@"%C", WJ];
                }
            }
        } else {
            unichar c = [src characterAtIndex:i];
            [out appendFormat:@"%C", c];
            if ((c == '_' || c == '/' || c == '-') && i + 1 < n) {
                unichar prev = (i > 0) ? [src characterAtIndex:i - 1] : 0;
                unichar next = [src characterAtIndex:i + 1];
                BOOL isNegAfterOpen = (c == '-' && (i == 0 || prev == '(' || prev == '[') && loom_qc_is_ascii_digit(next));
                if (!isNegAfterOpen && next != ' ' && next != '\t' && next != '\n') {
                    [out appendFormat:@"%C", ZWSP];
                }
            }
            i++;
        }
    }
    return out;
}

static void loom_qc_allocate_col_widths(
    CGFloat contentW,
    const CGFloat *rawNat,
    const CGFloat *rawMin,
    NSInteger colCount,
    CGFloat *outW
) {
    if (colCount <= 0) return;
    if (colCount == 1) { outW[0] = MAX(0.0, contentW); return; }
    if (contentW <= 0.0) { for (NSInteger i = 0; i < colCount; i++) outW[i] = 0.0; return; }

    CGFloat effFloor = MIN(40.0, contentW / (CGFloat)colCount);
    CGFloat maxShare = MIN(contentW, MAX(56.0, contentW / (CGFloat)(colCount + 1)));
    CGFloat *nat = (CGFloat *)calloc((size_t)colCount, sizeof(CGFloat));
    CGFloat *mn = (CGFloat *)calloc((size_t)colCount, sizeof(CGFloat));
    if (!nat || !mn) {
        free(nat); free(mn);
        CGFloat even = contentW / (CGFloat)colCount;
        for (NSInteger i = 0; i < colCount; i++) outW[i] = even;
        return;
    }
    CGFloat sumNat = 0.0;
    CGFloat sumMin = 0.0;
    for (NSInteger i = 0; i < colCount; i++) {
        nat[i] = MAX(effFloor, rawNat[i]);
        mn[i] = MIN(maxShare, MIN(nat[i], MAX(effFloor, rawMin[i])));
        sumNat += nat[i];
        sumMin += mn[i];
    }
    if (sumNat <= contentW) {
        CGFloat slack = contentW - sumNat;
        CGFloat denom = sumNat > 0.0 ? sumNat : (CGFloat)colCount;
        CGFloat used = 0.0;
        for (NSInteger i = 0; i < colCount; i++) {
            CGFloat w = (i + 1 == colCount) ? MAX(0.0, contentW - used)
                : (nat[i] + slack * (sumNat > 0.0 ? nat[i] : 1.0) / denom);
            outW[i] = w;
            used += w;
        }
    } else if (sumMin <= contentW) {
        CGFloat extra = contentW - sumMin;
        CGFloat sumDem = 0.0;
        for (NSInteger i = 0; i < colCount; i++) {
            CGFloat d = nat[i] - mn[i];
            if (d > 0.0) sumDem += d;
        }
        CGFloat used = 0.0;
        for (NSInteger i = 0; i < colCount; i++) {
            CGFloat d = MAX(0.0, nat[i] - mn[i]);
            CGFloat add = (sumDem > 0.0) ? (extra * d / sumDem) : (extra / (CGFloat)colCount);
            CGFloat w = (i + 1 == colCount) ? MAX(0.0, contentW - used) : (mn[i] + add);
            outW[i] = w;
            used += w;
        }
    } else {
        CGFloat denom = sumMin > 0.0 ? sumMin : (CGFloat)colCount;
        CGFloat used = 0.0;
        for (NSInteger i = 0; i < colCount; i++) {
            CGFloat w = (i + 1 == colCount) ? MAX(0.0, contentW - used) : (contentW * mn[i] / denom);
            outW[i] = w;
            used += w;
        }
    }
    free(nat);
    free(mn);
}

static NSAttributedString *loom_qc_build_attr(
    NSArray *runs,
    CGFloat baseFs,
    CGFloat lineH,
    int32_t baseWt,
    int32_t selWt,
    NSString *proseStack,
    CGFloat proseScale,
    NSString *codeStack,
    CGFloat codeScale,
    NSTextAlignment align,
    LoomQcColor *selFg,
    LoomQcColor *mutedFg,
    LoomQcColor *codeFg,
    LoomQcColor *mutedCodeFg,
    NSMutableArray<NSValue *> *outSelRanges,
    NSMutableArray<NSDictionary *> *outCodeRanges
) {
    NSMutableParagraphStyle *para = [[NSMutableParagraphStyle alloc] init];
    para.minimumLineHeight = lineH;
    para.maximumLineHeight = lineH;
    para.lineBreakMode = NSLineBreakByWordWrapping;
    para.alignment = align;

    NSMutableAttributedString *attr = [[NSMutableAttributedString alloc] init];
    if (![runs isKindOfClass:[NSArray class]]) return attr;
    NSRange openSel = NSMakeRange(NSNotFound, 0);
    CGFloat pFs = baseFs * proseScale;
    CGFloat cFs = baseFs * codeScale;
    for (id item in runs) {
        if (![item isKindOfClass:[NSDictionary class]]) continue;
        NSDictionary *r = (NSDictionary *)item;
        NSString *rawTxt = [r[@"t"] isKindOfClass:[NSString class]] ? r[@"t"] : @"";
        if (rawTxt.length == 0) continue;
        NSString *txt = loom_qc_wrap_safe_text(rawTxt);
        NSString *st = [r[@"s"] isKindOfClass:[NSString class]] ? r[@"s"] : @"n";
        BOOL sel = [r[@"h"] respondsToSelector:@selector(boolValue)] ? [r[@"h"] boolValue] : YES;

        NSUInteger startLoc = attr.length;
        LoomQcFont *font = nil;
        LoomQcColor *fg = sel ? selFg : mutedFg;
        NSMutableDictionary *attrs = [NSMutableDictionary dictionary];
        if ([st isEqualToString:@"b"]) {
            int32_t wtInt = sel ? (baseWt >= 600 ? baseWt : 600) : (baseWt >= 600 ? 600 : 400);
            font = loom_qc_resolve_font_stack(proseStack, pFs, wtInt, NO, NO);
        } else if ([st isEqualToString:@"i"]) {
            int32_t wtInt = baseWt >= 600 ? 600 : 400;
            font = loom_qc_resolve_font_stack(proseStack, pFs, wtInt, sel, NO);
        } else if ([st isEqualToString:@"c"]) {
            int32_t cWt = (sel && baseWt >= 500) ? baseWt : 400;
            font = loom_qc_resolve_font_stack(codeStack, cFs, cWt, NO, YES);
            fg = sel ? codeFg : mutedCodeFg;
        } else {
            int32_t wtInt = sel ? (baseWt >= selWt ? baseWt : selWt) : (baseWt >= 600 ? 600 : 400);
            font = loom_qc_resolve_font_stack(proseStack, pFs, wtInt, NO, NO);
            if ([st isEqualToString:@"s"]) {
                attrs[NSStrikethroughStyleAttributeName] = @(NSUnderlineStyleSingle);
            }
        }
        attrs[NSFontAttributeName] = font;
        attrs[NSForegroundColorAttributeName] = fg;
        attrs[NSParagraphStyleAttributeName] = para;
        NSAttributedString *part = [[NSAttributedString alloc] initWithString:txt attributes:attrs];
        [attr appendAttributedString:part];
        NSRange partRange = NSMakeRange(startLoc, part.length);

        if (sel) {
            if (openSel.location == NSNotFound) {
                openSel = partRange;
            } else {
                openSel.length += partRange.length;
            }
        } else {
            if (openSel.location != NSNotFound) {
                if (outSelRanges) [outSelRanges addObject:[NSValue valueWithRange:openSel]];
                openSel = NSMakeRange(NSNotFound, 0);
            }
        }

        if ([st isEqualToString:@"c"] && outCodeRanges) {
            [outCodeRanges addObject:@{ @"range": [NSValue valueWithRange:partRange], @"sel": @(sel) }];
        }
    }
    if (openSel.location != NSNotFound && outSelRanges) {
        [outSelRanges addObject:[NSValue valueWithRange:openSel]];
    }
    return attr;
}

static int32_t loom_qc_fade_permille(NSInteger dist, const int32_t fadeP[5]) {
    if (dist <= 0) return fadeP[0];
    if (dist == 1) return fadeP[1];
    if (dist == 2) return fadeP[2];
    if (dist == 3) return fadeP[3];
    return fadeP[4];
}

static NSInteger loom_qc_line_dist(NSInteger lineIdx, NSInteger firstSel, NSInteger lastSel) {
    if (firstSel < 0 || lastSel < firstSel) return 0;
    if (lineIdx < firstSel) return firstSel - lineIdx;
    if (lineIdx > lastSel) return lineIdx - lastSel;
    return 0;
}

static LoomQcColor *loom_qc_lerp_color(LoomQcColor *farCol, LoomQcColor *nearCol, int32_t permille) {
    int32_t p = permille < 0 ? 0 : (permille > 1000 ? 1000 : permille);
    CGFloat fr = 0, fg = 0, fb = 0, fa = 1;
    CGFloat nr = 0, ng = 0, nb = 0, na = 1;
    loom_qc_color_get_rgba(farCol, &fr, &fg, &fb, &fa);
    loom_qc_color_get_rgba(nearCol, &nr, &ng, &nb, &na);
    CGFloat t = (CGFloat)p / 1000.0;
    return loom_qc_color_rgba((fr * (1.0 - t) + nr * t),
                              (fg * (1.0 - t) + ng * t),
                              (fb * (1.0 - t) + nb * t),
                              (fa * (1.0 - t) + na * t));
}

static LoomQcColor *loom_qc_muted_code_bg_at_pm(LoomQcColor *nearBg, int32_t permille) {
    CGFloat r = 0, g = 0, b = 0, a = 0;
    loom_qc_color_get_rgba(nearBg, &r, &g, &b, &a);
    CGFloat minA = (a * 255.0 >= 3.0) ? (2.0 / 255.0) : 0.0;
    CGFloat t = (CGFloat)(permille < 0 ? 0 : (permille > 1000 ? 1000 : permille)) / 1000.0;
    return loom_qc_color_rgba(r, g, b, (minA * (1.0 - t) + a * t));
}

static LoomQcColor *loom_qc_border_at_pm(LoomQcColor *cardBg, LoomQcColor *borderCol, int32_t permille) {
    return loom_qc_lerp_color(cardBg, borderCol, 450 + permille / 2);
}

static BOOL loom_qc_range_has_selected_non_ws(NSString *str, NSRange cr, NSArray<NSValue *> *selRanges) {
    if (cr.length == 0 || !selRanges || selRanges.count == 0) return NO;
    NSCharacterSet *ws = [NSCharacterSet whitespaceAndNewlineCharacterSet];
    for (NSValue *v in selRanges) {
        NSRange inter = NSIntersectionRange(cr, v.rangeValue);
        if (inter.length > 0 && NSMaxRange(inter) <= str.length) {
            NSString *sub = [[str substringWithRange:inter] stringByTrimmingCharactersInSet:ws];
            if (sub.length > 0) return YES;
        }
    }
    return NO;
}

static NSMutableArray<NSValue *> *loom_qc_unselected_ranges(NSUInteger totalLen, NSArray<NSValue *> *selRanges) {
    NSMutableArray<NSValue *> *out = [NSMutableArray array];
    NSUInteger cursor = 0;
    for (NSValue *v in selRanges) {
        NSRange sr = v.rangeValue;
        if (sr.location > cursor) {
            [out addObject:[NSValue valueWithRange:NSMakeRange(cursor, sr.location - cursor)]];
        }
        NSUInteger end = NSMaxRange(sr);
        if (end > cursor) cursor = end;
    }
    if (cursor < totalLen) {
        [out addObject:[NSValue valueWithRange:NSMakeRange(cursor, totalLen - cursor)]];
    }
    return out;
}

@interface LoomQcPreparedText : NSObject
@property (nonatomic, strong) NSTextStorage *storage;
@property (nonatomic, strong) NSLayoutManager *lm;
@property (nonatomic, strong) NSTextContainer *tc;
@property (nonatomic, strong) NSArray<NSValue *> *selRanges;
@property (nonatomic, strong) NSArray<NSValue *> *unselRanges;
@property (nonatomic, strong) NSArray<NSDictionary *> *codeRanges;
@property (nonatomic, assign) CGFloat height;
@property (nonatomic, assign) NSInteger lineCount;
@property (nonatomic, assign) NSInteger startLine;
@end

@implementation LoomQcPreparedText
@end

static LoomQcPreparedText *loom_qc_prepare_text(
    NSAttributedString *attr,
    CGFloat maxW,
    CGFloat minH,
    NSArray<NSValue *> *selRanges,
    NSArray<NSDictionary *> *codeRanges,
    NSInteger startLine,
    NSInteger *ioFirstSel,
    NSInteger *ioLastSel
) {
    LoomQcPreparedText *pt = [[LoomQcPreparedText alloc] init];
    pt.selRanges = selRanges ?: @[];
    pt.codeRanges = codeRanges ?: @[];
    pt.unselRanges = loom_qc_unselected_ranges(attr ? attr.length : 0, pt.selRanges);
    pt.startLine = startLine;
    if (!attr || attr.length == 0) {
        pt.height = minH;
        pt.lineCount = 1;
        return pt;
    }
    NSTextStorage *storage = [[NSTextStorage alloc] initWithAttributedString:attr];
    NSLayoutManager *lm = [[NSLayoutManager alloc] init];
    NSTextContainer *tc = [[NSTextContainer alloc] initWithSize:CGSizeMake(MAX(10.0, maxW), CGFLOAT_MAX)];
    tc.lineFragmentPadding = 0.0;
    [lm addTextContainer:tc];
    [storage addLayoutManager:lm];
    [lm ensureLayoutForTextContainer:tc];
    pt.storage = storage;
    pt.lm = lm;
    pt.tc = tc;
    CGRect used = [lm usedRectForTextContainer:tc];
    pt.height = MAX(minH, ceil(used.size.height));

    NSString *fullStr = attr.string;
    NSRange fullGlyphs = [lm glyphRangeForTextContainer:tc];
    __block NSInteger lineIdx = 0;
    if (fullGlyphs.length > 0) {
        [lm enumerateLineFragmentsForGlyphRange:fullGlyphs usingBlock:^(CGRect rect, CGRect usedRect, NSTextContainer *container, NSRange glyphRange, BOOL *stop) {
            (void)rect; (void)usedRect; (void)container; (void)stop;
            NSRange cr = [lm characterRangeForGlyphRange:glyphRange actualGlyphRange:NULL];
            if (loom_qc_range_has_selected_non_ws(fullStr, cr, pt.selRanges)) {
                NSInteger gIdx = startLine + lineIdx;
                if (*ioFirstSel < 0 || gIdx < *ioFirstSel) *ioFirstSel = gIdx;
                if (gIdx > *ioLastSel) *ioLastSel = gIdx;
            }
            lineIdx++;
        }];
    }
    pt.lineCount = MAX(1, lineIdx);
    return pt;
}

static void loom_qc_draw_prepared_text(
    CGContextRef ctx,
    LoomQcPreparedText *pt,
    CGPoint origin,
    CGFloat lineH,
    NSInteger firstSel,
    NSInteger lastSel,
    const int32_t fadeP[5],
    LoomQcColor *mutedFg,
    LoomQcColor *farMutedFg,
    LoomQcColor *codeBg,
    LoomQcColor *mutedCodeBg
) {
    if (!pt || !pt.lm || !pt.storage || pt.storage.length == 0) return;
    NSLayoutManager *lm = pt.lm;
    NSTextStorage *storage = pt.storage;
    NSTextContainer *tc = pt.tc;
    NSRange fullGlyphs = [lm glyphRangeForTextContainer:tc];
    if (fullGlyphs.length == 0) return;

    __block NSInteger lineIdx = 0;
    [lm enumerateLineFragmentsForGlyphRange:fullGlyphs usingBlock:^(CGRect fragRect, CGRect usedRect, NSTextContainer *container, NSRange glyphRange, BOOL *stop) {
        (void)fragRect; (void)usedRect; (void)container; (void)stop;
        NSInteger dist = loom_qc_line_dist(pt.startLine + lineIdx, firstSel, lastSel);
        int32_t pm = loom_qc_fade_permille(dist, fadeP);
        LoomQcColor *lineMutedFg = loom_qc_lerp_color(farMutedFg, mutedFg, pm);
        LoomQcColor *lineMutedCodeBg = loom_qc_muted_code_bg_at_pm(mutedCodeBg, pm);
        NSRange cr = [lm characterRangeForGlyphRange:glyphRange actualGlyphRange:NULL];

        // Smooth distance-attenuated color for every unselected char on this visual line
        for (NSValue *uv in pt.unselRanges) {
            NSRange inter = NSIntersectionRange(cr, uv.rangeValue);
            if (inter.length > 0 && NSMaxRange(inter) <= storage.length) {
                [storage addAttribute:NSForegroundColorAttributeName value:lineMutedFg range:inter];
                [storage addAttribute:NSStrikethroughColorAttributeName value:lineMutedFg range:inter];
            }
        }

        // Subtle inline code pills (zero highlight box behind selected prose!)
        for (NSDictionary *entry in pt.codeRanges) {
            NSValue *v = entry[@"range"];
            BOOL sel = [entry[@"sel"] boolValue];
            NSRange inter = NSIntersectionRange(cr, v.rangeValue);
            if (inter.length == 0 || NSMaxRange(inter) > storage.length) continue;
            LoomQcColor *pillCol = sel ? codeBg : lineMutedCodeBg;
            NSRange gr = [lm glyphRangeForCharacterRange:inter actualCharacterRange:NULL];
            [lm enumerateEnclosingRectsForGlyphRange:gr
                            withinSelectedGlyphRange:NSMakeRange(NSNotFound, 0)
                                     inTextContainer:tc
                                          usingBlock:^(CGRect r, BOOL *stop2) {
                (void)stop2;
                if (r.size.width <= 0.5) return;
                CGFloat ph = MAX(8.0, MIN(r.size.height - 4.0, lineH - 4.0));
                CGFloat py = origin.y + r.origin.y + (r.size.height - ph) * 0.5;
                CGRect pill = CGRectMake(origin.x + r.origin.x - 2.0, py, r.size.width + 4.0, ph);
                loom_qc_fill_rounded_rect(ctx, pill, 4.0, pillCol);
            }];
        }
        lineIdx++;
    }];

    [lm drawGlyphsForGlyphRange:fullGlyphs atPoint:origin];
}

static NSTextAlignment loom_qc_align_from_str(NSString *a) {
    if ([a isEqualToString:@"c"]) return NSTextAlignmentCenter;
    if ([a isEqualToString:@"r"]) return NSTextAlignmentRight;
    return NSTextAlignmentLeft;
}

static BOOL loom_qc_runs_any_sel(NSArray *runs) {
    if (![runs isKindOfClass:[NSArray class]]) return NO;
    for (id item in runs) {
        if ([item isKindOfClass:[NSDictionary class]]) {
            id h = ((NSDictionary *)item)[@"h"];
            if ([h respondsToSelector:@selector(boolValue)] && [h boolValue]) return YES;
        }
    }
    return NO;
}

static CGFloat loom_qc_run_doc_pass(
    NSDictionary *docDict,
    CGContextRef ctx,
    CGFloat originX,
    CGFloat originY,
    CGFloat contentW,
    CGFloat bodyFs,
    CGFloat bodyLh,
    CGFloat tblFs,
    CGFloat tblLh,
    LoomQcColor *cardBg,
    LoomQcColor *selFg,
    LoomQcColor *mutedFg,
    LoomQcColor *farMutedFg,
    const int32_t fadeP[5],
    LoomQcColor *codeBg,
    LoomQcColor *codeFg,
    LoomQcColor *mutedCodeBg,
    LoomQcColor *mutedCodeFg,
    LoomQcColor *tblHdrBg,
    LoomQcColor *tblBorder,
    LoomQcColor *quoteBarCol,
    int32_t selWt,
    NSString *proseStack,
    CGFloat proseScale,
    NSString *codeStack,
    CGFloat codeScale,
    BOOL paint
) {
    CGFloat blockGap = 13.0;
    BOOL lead = [docDict[@"lead"] respondsToSelector:@selector(boolValue)] && [docDict[@"lead"] boolValue];
    BOOL trail = [docDict[@"trail"] respondsToSelector:@selector(boolValue)] && [docDict[@"trail"] boolValue];
    NSArray *blocks = [docDict[@"blocks"] isKindOfClass:[NSArray class]] ? docDict[@"blocks"] : @[];

    // Phase 1: prepare all blocks sequentially to compute exact global [firstSel, lastSel]
    NSInteger lineCursor = 0;
    __block NSInteger firstSel = -1;
    __block NSInteger lastSel = -1;
    CGFloat totalY = originY;
    BOOL first = YES;
    void (^addGap)(void) = ^{};
    (void)addGap;

    NSInteger leadLineIdx = lineCursor;
    if (lead) {
        first = NO;
        lineCursor += 1;
        totalY += 18.0;
    }

    NSMutableArray<NSDictionary *> *prepared = [NSMutableArray array];
    for (id bObj in blocks) {
        if (![bObj isKindOfClass:[NSDictionary class]]) continue;
        NSDictionary *b = (NSDictionary *)bObj;
        NSString *k = [b[@"k"] isKindOfClass:[NSString class]] ? b[@"k"] : @"p";
        if (!first) totalY += blockGap;
        first = NO;

        if ([k isEqualToString:@"h"]) {
            NSInteger lvl = [b[@"l"] respondsToSelector:@selector(integerValue)] ? [b[@"l"] integerValue] : 3;
            CGFloat hFs = (lvl <= 2) ? (bodyFs + 2.0) : (bodyFs + 1.0);
            CGFloat hLh = hFs + 8.0;
            NSMutableArray<NSValue *> *sr = [NSMutableArray array];
            NSMutableArray<NSDictionary *> *cr = [NSMutableArray array];
            NSAttributedString *at = loom_qc_build_attr(b[@"r"], hFs, hLh, 600, selWt, proseStack, proseScale, codeStack, codeScale, NSTextAlignmentLeft, selFg, mutedFg, codeFg, mutedCodeFg, sr, cr);
            LoomQcPreparedText *pt = loom_qc_prepare_text(at, contentW, hLh, sr, cr, lineCursor, &firstSel, &lastSel);
            lineCursor += pt.lineCount;
            [prepared addObject:@{ @"k": @"h", @"pt": pt, @"lh": @(hLh) }];
            totalY += pt.height;
        } else if ([k isEqualToString:@"p"]) {
            NSMutableArray<NSValue *> *sr = [NSMutableArray array];
            NSMutableArray<NSDictionary *> *cr = [NSMutableArray array];
            NSAttributedString *at = loom_qc_build_attr(b[@"r"], bodyFs, bodyLh, 400, selWt, proseStack, proseScale, codeStack, codeScale, NSTextAlignmentLeft, selFg, mutedFg, codeFg, mutedCodeFg, sr, cr);
            LoomQcPreparedText *pt = loom_qc_prepare_text(at, contentW, bodyLh, sr, cr, lineCursor, &firstSel, &lastSel);
            lineCursor += pt.lineCount;
            [prepared addObject:@{ @"k": @"p", @"pt": pt, @"lh": @(bodyLh) }];
            totalY += pt.height;
        } else if ([k isEqualToString:@"li"]) {
            NSString *marker = [b[@"m"] isKindOfClass:[NSString class]] ? b[@"m"] : @"•";
            NSInteger depth = [b[@"d"] respondsToSelector:@selector(integerValue)] ? [b[@"d"] integerValue] : 0;
            CGFloat indent = (CGFloat)MAX(0, depth) * 14.0;
            CGFloat markerW = 16.0;
            NSArray *runs = [b[@"r"] isKindOfClass:[NSArray class]] ? b[@"r"] : @[];
            NSMutableArray<NSValue *> *sr = [NSMutableArray array];
            NSMutableArray<NSDictionary *> *cr = [NSMutableArray array];
            NSAttributedString *at = loom_qc_build_attr(runs, bodyFs, bodyLh, 400, selWt, proseStack, proseScale, codeStack, codeScale, NSTextAlignmentLeft, selFg, mutedFg, codeFg, mutedCodeFg, sr, cr);
            CGFloat innerW = MAX(10.0, contentW - indent - markerW);
            LoomQcPreparedText *pt = loom_qc_prepare_text(at, innerW, bodyLh, sr, cr, lineCursor, &firstSel, &lastSel);
            lineCursor += pt.lineCount;
            [prepared addObject:@{
                @"k": @"li", @"pt": pt, @"lh": @(bodyLh),
                @"m": marker, @"indent": @(indent), @"mw": @(markerW),
                @"sel": @(loom_qc_runs_any_sel(runs)),
            }];
            totalY += pt.height;
        } else if ([k isEqualToString:@"q"]) {
            CGFloat qFs = bodyFs - 0.5;
            NSArray *runs = [b[@"r"] isKindOfClass:[NSArray class]] ? b[@"r"] : @[];
            NSMutableArray<NSValue *> *sr = [NSMutableArray array];
            NSMutableArray<NSDictionary *> *cr = [NSMutableArray array];
            NSAttributedString *at = loom_qc_build_attr(runs, qFs, bodyLh, 400, selWt, proseStack, proseScale, codeStack, codeScale, NSTextAlignmentLeft, selFg, mutedFg, codeFg, mutedCodeFg, sr, cr);
            CGFloat innerW = MAX(10.0, contentW - 12.0);
            LoomQcPreparedText *pt = loom_qc_prepare_text(at, innerW, bodyLh, sr, cr, lineCursor, &firstSel, &lastSel);
            lineCursor += pt.lineCount;
            [prepared addObject:@{
                @"k": @"q", @"pt": pt, @"lh": @(bodyLh),
                @"sel": @(loom_qc_runs_any_sel(runs)),
            }];
            totalY += pt.height;
        } else if ([k isEqualToString:@"tbl"]) {
            NSArray *aligns = [b[@"a"] isKindOfClass:[NSArray class]] ? b[@"a"] : @[];
            NSArray *weights = [b[@"w"] isKindOfClass:[NSArray class]] ? b[@"w"] : @[];
            NSArray *headers = [b[@"hd"] isKindOfClass:[NSArray class]] ? b[@"hd"] : @[];
            NSArray *rows = [b[@"rw"] isKindOfClass:[NSArray class]] ? b[@"rw"] : @[];
            NSInteger colCount = MAX((NSInteger)weights.count, (NSInteger)headers.count);
            if (colCount > 0) {
                CGFloat cellPadX = 8.0;
                CGFloat cellPadY = 7.0;
                // Measure real CoreText natural & minimum readable atom widths across header + all body rows
                CGFloat *natW = (CGFloat *)calloc((size_t)colCount, sizeof(CGFloat));
                CGFloat *minW = (CGFloat *)calloc((size_t)colCount, sizeof(CGFloat));
                CGFloat *colWs = (CGFloat *)calloc((size_t)colCount, sizeof(CGFloat));
                NSMutableArray<NSNumber *> *colWidthsArr = [NSMutableArray arrayWithCapacity:(NSUInteger)colCount];
                if (natW && minW && colWs) {
                    NSCharacterSet *breakSet = [NSCharacterSet characterSetWithCharactersInString:@" \t\n\r\u200B"];
                    void (^measureCellInto)(NSArray *, int32_t, NSInteger) = ^(NSArray *runs, int32_t wtFont, NSInteger c) {
                        if (![runs isKindOfClass:[NSArray class]] || runs.count == 0) return;
                        NSAttributedString *natAttr = loom_qc_build_attr(runs, tblFs, tblLh, wtFont, selWt, proseStack, proseScale, codeStack, codeScale, NSTextAlignmentLeft, selFg, mutedFg, codeFg, mutedCodeFg, nil, nil);
                        if (natAttr.length == 0) return;
                        // Natural unwrapped width across explicit newlines
                        NSString *full = natAttr.string;
                        NSArray<NSString *> *nlParts = [full componentsSeparatedByString:@"\n"];
                        NSUInteger offset = 0;
                        for (NSString *part in nlParts) {
                            if (part.length > 0 && offset + part.length <= natAttr.length) {
                                NSAttributedString *sub = [natAttr attributedSubstringFromRange:NSMakeRange(offset, part.length)];
                                CGFloat w = ceil([sub boundingRectWithSize:CGSizeMake(CGFLOAT_MAX, tblLh * 2.0)
                                                                   options:NSStringDrawingUsesLineFragmentOrigin | NSStringDrawingUsesFontLeading
                                                                   context:nil].size.width);
                                if (w > natW[c]) natW[c] = w;
                            }
                            offset += part.length + 1;
                        }
                        // Minimum unbreakable atom width (respects U+2060 numeric joiners and U+200B soft breaks)
                        NSUInteger pos = 0;
                        while (pos < full.length) {
                            NSRange sep = [full rangeOfCharacterFromSet:breakSet options:0 range:NSMakeRange(pos, full.length - pos)];
                            NSUInteger end = (sep.location == NSNotFound) ? full.length : sep.location;
                            if (end > pos) {
                                NSAttributedString *atom = [natAttr attributedSubstringFromRange:NSMakeRange(pos, end - pos)];
                                CGFloat aw = ceil([atom boundingRectWithSize:CGSizeMake(CGFLOAT_MAX, tblLh * 2.0)
                                                                     options:NSStringDrawingUsesLineFragmentOrigin | NSStringDrawingUsesFontLeading
                                                                     context:nil].size.width);
                                if (aw > minW[c]) minW[c] = aw;
                            }
                            if (sep.location == NSNotFound) break;
                            pos = sep.location + sep.length;
                        }
                    };
                    for (NSInteger c = 0; c < colCount; c++) {
                        if (c < (NSInteger)headers.count) measureCellInto(headers[(NSUInteger)c], 600, c);
                        for (id rObj in rows) {
                            if ([rObj isKindOfClass:[NSArray class]]) {
                                NSArray *rc = (NSArray *)rObj;
                                if (c < (NSInteger)rc.count) measureCellInto(rc[(NSUInteger)c], 400, c);
                            }
                        }
                        natW[c] += cellPadX * 2.0;
                        minW[c] += cellPadX * 2.0;
                    }
                    loom_qc_allocate_col_widths(contentW, natW, minW, colCount, colWs);
                    for (NSInteger c = 0; c < colCount; c++) [colWidthsArr addObject:@(colWs[c])];
                } else {
                    CGFloat even = contentW / (CGFloat)colCount;
                    for (NSInteger c = 0; c < colCount; c++) [colWidthsArr addObject:@(even)];
                }
                free(natW); free(minW); free(colWs);

                CGFloat (^colWidthAt)(NSInteger) = ^CGFloat(NSInteger c) {
                    return (c >= 0 && c < (NSInteger)colWidthsArr.count) ? [colWidthsArr[(NSUInteger)c] doubleValue] : 60.0;
                };
                NSTextAlignment (^colAlignAt)(NSInteger) = ^NSTextAlignment(NSInteger c) {
                    if (c < (NSInteger)aligns.count && [aligns[c] isKindOfClass:[NSString class]]) {
                        return loom_qc_align_from_str((NSString *)aligns[c]);
                    }
                    return NSTextAlignmentLeft;
                };
                NSDictionary *(^prepRow)(NSArray *, int32_t, NSInteger *) = ^NSDictionary *(NSArray *cells, int32_t wtFont, NSInteger *ioLine) {
                    CGFloat maxH = tblLh + cellPadY * 2.0;
                    NSInteger maxLines = 1;
                    NSMutableArray<LoomQcPreparedText *> *pts = [NSMutableArray arrayWithCapacity:(NSUInteger)colCount];
                    for (NSInteger c = 0; c < colCount; c++) {
                        NSArray *runs = (c < (NSInteger)cells.count && [cells[c] isKindOfClass:[NSArray class]]) ? cells[c] : @[];
                        CGFloat cw = colWidthAt(c);
                        CGFloat innerW = MAX(12.0, cw - cellPadX * 2.0);
                        NSMutableArray<NSValue *> *sr = [NSMutableArray array];
                        NSMutableArray<NSDictionary *> *cr = [NSMutableArray array];
                        NSAttributedString *at = loom_qc_build_attr(runs, tblFs, tblLh, wtFont, selWt, proseStack, proseScale, codeStack, codeScale, colAlignAt(c), selFg, mutedFg, codeFg, mutedCodeFg, sr, cr);
                        LoomQcPreparedText *pt = loom_qc_prepare_text(at, innerW, tblLh, sr, cr, *ioLine, &firstSel, &lastSel);
                        CGFloat ch = pt.height + cellPadY * 2.0;
                        if (ch > maxH) maxH = ch;
                        if (pt.lineCount > maxLines) maxLines = pt.lineCount;
                        [pts addObject:pt];
                    }
                    *ioLine += maxLines;
                    return @{ @"pts": pts, @"h": @(maxH) };
                };
                NSInteger sL = lineCursor;
                NSDictionary *hdrPrep = prepRow(headers, 600, &lineCursor);
                CGFloat tblH = [hdrPrep[@"h"] doubleValue];
                NSMutableArray<NSDictionary *> *rowPreps = [NSMutableArray arrayWithCapacity:rows.count];
                for (id rObj in rows) {
                    if ([rObj isKindOfClass:[NSArray class]]) {
                        NSDictionary *rp = prepRow((NSArray *)rObj, 400, &lineCursor);
                        tblH += [rp[@"h"] doubleValue];
                        [rowPreps addObject:rp];
                    }
                }
                NSInteger eL = MAX(sL, lineCursor - 1);
                BOOL tblSel = (firstSel >= 0 && lastSel >= sL && firstSel <= eL);
                [prepared addObject:@{
                    @"k": @"tbl", @"sL": @(sL), @"eL": @(eL), @"sel": @(tblSel),
                    @"hdr": hdrPrep, @"rows": rowPreps, @"h": @(tblH),
                    @"cw": colWidthsArr, @"colCount": @(colCount),
                    @"padX": @(cellPadX), @"padY": @(cellPadY),
                }];
                totalY += tblH;
            }
        } else if ([k isEqualToString:@"cb"]) {
            NSString *code = [b[@"c"] isKindOfClass:[NSString class]] ? b[@"c"] : @"";
            BOOL sel = [b[@"h"] respondsToSelector:@selector(boolValue)] ? [b[@"h"] boolValue] : YES;
            NSMutableParagraphStyle *cp = [[NSMutableParagraphStyle alloc] init];
            cp.minimumLineHeight = 18.0;
            cp.maximumLineHeight = 18.0;
            cp.lineBreakMode = NSLineBreakByWordWrapping;
            NSAttributedString *at = [[NSAttributedString alloc] initWithString:code attributes:@{
                NSFontAttributeName: loom_qc_resolve_font_stack(codeStack, 12.0, 400, NO, YES),
                NSForegroundColorAttributeName: sel ? codeFg : mutedCodeFg,
                NSParagraphStyleAttributeName: cp,
            }];
            NSArray<NSValue *> *sr = sel ? @[[NSValue valueWithRange:NSMakeRange(0, at.length)]] : @[];
            CGFloat innerW = MAX(10.0, contentW - 20.0);
            NSInteger sL = lineCursor;
            LoomQcPreparedText *pt = loom_qc_prepare_text(at, innerW, 18.0, sr, @[], sL, &firstSel, &lastSel);
            lineCursor += pt.lineCount;
            CGFloat ch = pt.height + 16.0;
            [prepared addObject:@{ @"k": @"cb", @"pt": pt, @"sL": @(sL), @"eL": @(sL + pt.lineCount - 1), @"sel": @(sel), @"h": @(ch) }];
            totalY += ch;
        } else if ([k isEqualToString:@"hr"]) {
            [prepared addObject:@{ @"k": @"hr", @"sL": @(lineCursor), @"h": @(9.0) }];
            lineCursor += 1;
            totalY += 9.0;
        }
    }

    NSInteger trailLineIdx = lineCursor;
    if (trail) {
        if (!first) totalY += blockGap;
        totalY += 18.0;
    }

    if (!paint) {
        return totalY - originY;
    }

    // Phase 2: paint every block with smooth distance-attenuated receding context (ZERO highlight box)
    CGFloat curY = originY;
    BOOL firstP = YES;
    if (lead) {
        firstP = NO;
        NSInteger d = loom_qc_line_dist(leadLineIdx, firstSel, lastSel);
        LoomQcColor *col = loom_qc_lerp_color(farMutedFg, mutedFg, loom_qc_fade_permille(d, fadeP));
        NSDictionary *ea = @{
            NSFontAttributeName: loom_qc_resolve_font_stack(proseStack, bodyFs * proseScale, 400, NO, NO),
            NSForegroundColorAttributeName: col,
        };
        [@"…" drawAtPoint:CGPointMake(originX, curY) withAttributes:ea];
        curY += 18.0;
    }

    for (NSDictionary *pb in prepared) {
        if (!firstP) curY += blockGap;
        firstP = NO;
        NSString *k = pb[@"k"];
        if ([k isEqualToString:@"h"] || [k isEqualToString:@"p"]) {
            LoomQcPreparedText *pt = pb[@"pt"];
            CGFloat lh = [pb[@"lh"] doubleValue];
            loom_qc_draw_prepared_text(ctx, pt, CGPointMake(originX, curY), lh, firstSel, lastSel, fadeP, mutedFg, farMutedFg, codeBg, mutedCodeBg);
            curY += pt.height;
        } else if ([k isEqualToString:@"li"]) {
            LoomQcPreparedText *pt = pb[@"pt"];
            CGFloat lh = [pb[@"lh"] doubleValue];
            CGFloat indent = [pb[@"indent"] doubleValue];
            CGFloat mw = [pb[@"mw"] doubleValue];
            NSString *marker = pb[@"m"];
            BOOL sel = [pb[@"sel"] boolValue];
            NSInteger d = loom_qc_line_dist(pt.startLine, firstSel, lastSel);
            LoomQcColor *mCol = sel ? selFg : loom_qc_lerp_color(farMutedFg, mutedFg, loom_qc_fade_permille(d, fadeP));
            NSDictionary *ma = @{
                NSFontAttributeName: loom_qc_resolve_font_stack(proseStack, bodyFs * proseScale, 400, NO, NO),
                NSForegroundColorAttributeName: mCol,
            };
            [marker drawAtPoint:CGPointMake(originX + indent, curY + 2.0) withAttributes:ma];
            loom_qc_draw_prepared_text(ctx, pt, CGPointMake(originX + indent + mw, curY), lh, firstSel, lastSel, fadeP, mutedFg, farMutedFg, codeBg, mutedCodeBg);
            curY += pt.height;
        } else if ([k isEqualToString:@"q"]) {
            LoomQcPreparedText *pt = pb[@"pt"];
            CGFloat lh = [pb[@"lh"] doubleValue];
            BOOL sel = [pb[@"sel"] boolValue];
            NSInteger d = loom_qc_line_dist(pt.startLine, firstSel, lastSel);
            LoomQcColor *bCol = sel ? quoteBarCol : loom_qc_border_at_pm(cardBg, tblBorder, loom_qc_fade_permille(d, fadeP));
            loom_qc_fill_rounded_rect(ctx, CGRectMake(originX, curY + 3.0, 2.5, MAX(4.0, pt.height - 6.0)), 1.25, bCol);
            loom_qc_draw_prepared_text(ctx, pt, CGPointMake(originX + 12.0, curY), lh, firstSel, lastSel, fadeP, mutedFg, farMutedFg, codeBg, mutedCodeBg);
            curY += pt.height;
        } else if ([k isEqualToString:@"tbl"]) {
            NSInteger sL = [pb[@"sL"] integerValue];
            NSInteger eL = [pb[@"eL"] integerValue];
            BOOL tblSel = [pb[@"sel"] boolValue];
            NSInteger dS = loom_qc_line_dist(sL, firstSel, lastSel);
            NSInteger dE = loom_qc_line_dist(eL, firstSel, lastSel);
            NSInteger tblDist = tblSel ? 0 : MIN(dS, dE);
            int32_t tblPm = loom_qc_fade_permille(tblDist, fadeP);
            LoomQcColor *rowBorder = loom_qc_border_at_pm(cardBg, tblBorder, tblPm);
            LoomQcColor *hdrBg = tblSel ? tblHdrBg : loom_qc_lerp_color(cardBg, tblHdrBg, tblPm);

            CGFloat tblH = [pb[@"h"] doubleValue];
            NSArray<NSNumber *> *colWidthsArr = pb[@"cw"];
            NSInteger colCount = [pb[@"colCount"] integerValue];
            CGFloat cellPadX = [pb[@"padX"] doubleValue];
            CGFloat cellPadY = [pb[@"padY"] doubleValue];
            NSDictionary *hdrPrep = pb[@"hdr"];
            NSArray *rowPreps = pb[@"rows"];

            void (^drawRowPrep)(NSDictionary *, CGFloat) = ^(NSDictionary *rp, CGFloat rowY) {
                NSArray<LoomQcPreparedText *> *pts = rp[@"pts"];
                CGFloat rh = [rp[@"h"] doubleValue];
                CGFloat cx = originX;
                for (NSInteger c = 0; c < colCount; c++) {
                    CGFloat cw = (c < (NSInteger)colWidthsArr.count) ? [colWidthsArr[(NSUInteger)c] doubleValue] : 60.0;
                    LoomQcPreparedText *pt = pts[(NSUInteger)c];
                    CGFloat offY = (rh > pt.height) ? (rh - pt.height) * 0.5 : cellPadY;
                    CGContextSaveGState(ctx);
                    CGContextClipToRect(ctx, CGRectMake(cx + 1.0, rowY, MAX(0.0, cw - 2.0), rh));
                    loom_qc_draw_prepared_text(ctx, pt, CGPointMake(cx + cellPadX, rowY + offY), tblLh, firstSel, lastSel, fadeP, mutedFg, farMutedFg, codeBg, mutedCodeBg);
                    CGContextRestoreGState(ctx);
                    cx += cw;
                }
            };

            CGContextSaveGState(ctx);
            CGRect tblRect = CGRectMake(originX, curY, contentW, tblH);
            loom_qc_clip_rounded_rect(ctx, tblRect, 8.0);
            CGFloat hdrH = [hdrPrep[@"h"] doubleValue];
            CGContextSetFillColorWithColor(ctx, hdrBg.CGColor);
            CGContextFillRect(ctx, CGRectMake(originX, curY, contentW, hdrH));
            drawRowPrep(hdrPrep, curY);
            CGContextSetFillColorWithColor(ctx, rowBorder.CGColor);
            CGContextFillRect(ctx, CGRectMake(originX, curY + hdrH - 0.5, contentW, 1.0));
            CGFloat ry = curY + hdrH;
            for (NSUInteger i = 0; i < rowPreps.count; i++) {
                NSDictionary *rp = rowPreps[i];
                CGFloat rh = [rp[@"h"] doubleValue];
                drawRowPrep(rp, ry);
                if (i + 1 < rowPreps.count) {
                    CGContextSetFillColorWithColor(ctx, rowBorder.CGColor);
                    CGContextFillRect(ctx, CGRectMake(originX, ry + rh - 0.5, contentW, 1.0));
                }
                ry += rh;
            }
            CGContextRestoreGState(ctx);
            loom_qc_stroke_rounded_rect(ctx, CGRectMake(originX + 0.5, curY + 0.5, contentW - 1.0, tblH - 1.0), 7.5, 1.0, rowBorder);
            curY += tblH;
        } else if ([k isEqualToString:@"cb"]) {
            LoomQcPreparedText *pt = pb[@"pt"];
            BOOL sel = [pb[@"sel"] boolValue];
            NSInteger dS = loom_qc_line_dist([pb[@"sL"] integerValue], firstSel, lastSel);
            NSInteger dE = loom_qc_line_dist([pb[@"eL"] integerValue], firstSel, lastSel);
            int32_t cbPm = loom_qc_fade_permille(sel ? 0 : MIN(dS, dE), fadeP);
            CGFloat ch = [pb[@"h"] doubleValue];
            loom_qc_fill_rounded_rect(ctx, CGRectMake(originX, curY, contentW, ch), 8.0, (sel ? codeBg : loom_qc_muted_code_bg_at_pm(mutedCodeBg, cbPm)));
            loom_qc_draw_prepared_text(ctx, pt, CGPointMake(originX + 10.0, curY + 8.0), 18.0, firstSel, lastSel, fadeP, mutedFg, farMutedFg, codeBg, mutedCodeBg);
            curY += ch;
        } else if ([k isEqualToString:@"hr"]) {
            NSInteger d = loom_qc_line_dist([pb[@"sL"] integerValue], firstSel, lastSel);
            CGContextSetFillColorWithColor(ctx, loom_qc_border_at_pm(cardBg, tblBorder, loom_qc_fade_permille(d, fadeP)).CGColor);
            CGContextFillRect(ctx, CGRectMake(originX, curY + 4.0, contentW, 1.0));
            curY += 9.0;
        }
    }

    if (trail) {
        if (!firstP) curY += blockGap;
        NSInteger d = loom_qc_line_dist(trailLineIdx, firstSel, lastSel);
        LoomQcColor *col = loom_qc_lerp_color(farMutedFg, mutedFg, loom_qc_fade_permille(d, fadeP));
        NSDictionary *ea = @{
            NSFontAttributeName: loom_qc_resolve_font_stack(proseStack, bodyFs * proseScale, 400, NO, NO),
            NSForegroundColorAttributeName: col,
        };
        [@"…" drawAtPoint:CGPointMake(originX, curY) withAttributes:ea];
        curY += 18.0;
    }

    return curY - originY;
}

int32_t loom_ios_render_quote_card_png(
    const char *doc_json_c,
    const char *brand_label_c,
    const char *slogan_label_c,
    const char *domain_label_c,
    const char *date_label_c,
    int32_t card_width,
    int32_t pad_x,
    int32_t pad_top,
    int32_t pad_bot,
    int32_t footer_gap,
    int32_t footer_h,
    int32_t radius,
    int32_t font_size,
    int32_t line_height,
    int32_t table_font_size,
    int32_t table_line_height,
    int32_t scale,
    uint32_t card_bg_rgba,
    uint32_t border_rgba,
    uint32_t sel_fg_rgba,
    uint32_t sel_bg_rgba,
    uint32_t muted_fg_rgba,
    uint32_t far_muted_fg_rgba,
    int32_t fade0,
    int32_t fade1,
    int32_t fade2,
    int32_t fade3,
    int32_t fade4,
    uint32_t divider_rgba,
    uint32_t code_bg_rgba,
    uint32_t code_fg_rgba,
    uint32_t muted_code_bg_rgba,
    uint32_t muted_code_fg_rgba,
    uint32_t table_header_bg_rgba,
    uint32_t table_border_rgba,
    uint32_t quote_bar_rgba,
    uint32_t brand_bg_rgba,
    uint32_t brand_inner_rgba,
    uint32_t brand_fg_rgba,
    uint32_t shuttle_accent_rgba,
    uint32_t meta_fg_rgba,
    uint32_t date_fg_rgba,
    int32_t hl_pad_x,
    int32_t hl_radius,
    int32_t hl_inset_y,
    int32_t sel_weight,
    const char *prose_font_stack_c,
    int32_t prose_scale_pct,
    const char *code_font_stack_c,
    int32_t code_scale_pct,
    const char *out_path_c,
    uint8_t **out_err,
    int32_t *out_err_len
) {
    if (out_err) *out_err = NULL;
    if (out_err_len) *out_err_len = 0;
    @autoreleasepool {
        if (!out_path_c || out_path_c[0] == '\0') {
            loom_copy_nsstring_out(@"invalid_path", out_err, out_err_len);
            return -1;
        }
        NSString *outPath = [NSString stringWithUTF8String:out_path_c];
        NSData *jsonData = (doc_json_c && doc_json_c[0] != '\0')
            ? [NSData dataWithBytes:doc_json_c length:strlen(doc_json_c)]
            : nil;
        id parsed = jsonData ? [NSJSONSerialization JSONObjectWithData:jsonData options:0 error:nil] : nil;
        NSDictionary *docDict = [parsed isKindOfClass:[NSDictionary class]] ? (NSDictionary *)parsed : @{};
        NSString *brandStr = brand_label_c ? [NSString stringWithUTF8String:brand_label_c] : @"Loom";
        NSString *sloganStr = slogan_label_c ? [NSString stringWithUTF8String:slogan_label_c] : @"Be the admiral of your agent fleet.";
        NSString *domainStr = domain_label_c ? [NSString stringWithUTF8String:domain_label_c] : @"loomd.dev";
        NSString *dateStr = date_label_c ? [NSString stringWithUTF8String:date_label_c] : @"";

        CGFloat W = (CGFloat)(card_width > 0 ? card_width : 440);
        CGFloat pX = (CGFloat)(pad_x >= 0 ? pad_x : 32);
        CGFloat pT = (CGFloat)(pad_top >= 0 ? pad_top : 32);
        CGFloat pB = (CGFloat)(pad_bot >= 0 ? pad_bot : 24);
        CGFloat fGap = (CGFloat)(footer_gap >= 0 ? footer_gap : 22);
        CGFloat fH = (CGFloat)(footer_h > 0 ? footer_h : 30);
        CGFloat rad = (CGFloat)(radius >= 0 ? radius : 16);
        CGFloat bodyFs = (CGFloat)(font_size > 0 ? font_size : 15);
        CGFloat bodyLh = (CGFloat)(line_height > 0 ? line_height : 25);
        CGFloat tblFs = (CGFloat)(table_font_size > 0 ? table_font_size : 12);
        CGFloat tblLh = (CGFloat)(table_line_height > 0 ? table_line_height : 19);
        CGFloat sc = (CGFloat)(scale >= 3 ? 3 : 2);
        CGFloat contentW = MAX(1.0, W - pX * 2.0);

        LoomQcColor *cardBg = loom_uicolor_from_rgba(card_bg_rgba);
        LoomQcColor *borderCol = loom_uicolor_from_rgba(border_rgba);
        LoomQcColor *selFg = loom_uicolor_from_rgba(sel_fg_rgba);
        (void)sel_bg_rgba;
        LoomQcColor *mutedFg = loom_uicolor_from_rgba(muted_fg_rgba);
        LoomQcColor *farMutedFg = loom_uicolor_from_rgba(far_muted_fg_rgba);
        const int32_t fadePArr[5] = { fade0, fade1, fade2, fade3, fade4 };
        const int32_t *fadeP = fadePArr;
        LoomQcColor *dividerCol = loom_uicolor_from_rgba(divider_rgba);
        LoomQcColor *codeBg = loom_uicolor_from_rgba(code_bg_rgba);
        LoomQcColor *codeFg = loom_uicolor_from_rgba(code_fg_rgba);
        LoomQcColor *mutedCodeBg = loom_uicolor_from_rgba(muted_code_bg_rgba);
        LoomQcColor *mutedCodeFg = loom_uicolor_from_rgba(muted_code_fg_rgba);
        LoomQcColor *tblHdrBg = loom_uicolor_from_rgba(table_header_bg_rgba);
        LoomQcColor *tblBorder = loom_uicolor_from_rgba(table_border_rgba);
        LoomQcColor *quoteBarCol = loom_uicolor_from_rgba(quote_bar_rgba);
        LoomQcColor *brandBg = loom_uicolor_from_rgba(brand_bg_rgba);
        LoomQcColor *brandInner = loom_uicolor_from_rgba(brand_inner_rgba);
        LoomQcColor *brandFg = loom_uicolor_from_rgba(brand_fg_rgba);
        LoomQcColor *shuttleAccent = loom_uicolor_from_rgba(shuttle_accent_rgba);
        LoomQcColor *metaFg = loom_uicolor_from_rgba(meta_fg_rgba);
        LoomQcColor *dateFg = loom_uicolor_from_rgba(date_fg_rgba);
        (void)dividerCol;
        (void)hl_pad_x; (void)hl_radius; (void)hl_inset_y;
        int32_t selWt = sel_weight >= 400 ? sel_weight : 500;
        NSString *proseStack = (prose_font_stack_c && prose_font_stack_c[0] != '\0')
            ? [NSString stringWithUTF8String:prose_font_stack_c] : @"";
        CGFloat proseScale = (prose_scale_pct >= 50 && prose_scale_pct <= 200) ? ((CGFloat)prose_scale_pct / 100.0) : 1.0;
        NSString *codeStack = (code_font_stack_c && code_font_stack_c[0] != '\0')
            ? [NSString stringWithUTF8String:code_font_stack_c] : @"";
        CGFloat codeScale = (code_scale_pct >= 50 && code_scale_pct <= 200) ? ((CGFloat)code_scale_pct / 100.0) : 0.88;

        // Pass 1: measure exact total height
        CGFloat bodyH0 = loom_qc_run_doc_pass(
            docDict, NULL, pX, pT, contentW, bodyFs, bodyLh, tblFs, tblLh,
            cardBg, selFg, mutedFg, farMutedFg, fadeP, codeBg, codeFg, mutedCodeBg, mutedCodeFg,
            tblHdrBg, tblBorder, quoteBarCol, selWt,
            proseStack, proseScale, codeStack, codeScale, NO
        );
        CGFloat bodyH = MAX(20.0, ceil(bodyH0));
        CGFloat H = pT + bodyH + fGap + fH + pB;

        void (^drawCard)(CGContextRef) = ^(CGContextRef ctx) {
            CGRect cardRect = CGRectMake(0.0, 0.0, W, H);
            loom_qc_fill_rounded_rect(ctx, cardRect, rad, cardBg);

            CGRect borderRect = CGRectMake(0.5, 0.5, W - 1.0, H - 1.0);
            loom_qc_stroke_rounded_rect(ctx, borderRect, MAX(0.0, rad - 0.5), 1.0, borderCol);

            // Pass 2: render structured editorial blocks & flat hairline tables with spotlight distance fade
            (void)loom_qc_run_doc_pass(
                docDict, ctx, pX, pT, contentW, bodyFs, bodyLh, tblFs, tblLh,
                cardBg, selFg, mutedFg, farMutedFg, fadeP, codeBg, codeFg, mutedCodeBg, mutedCodeFg,
                tblHdrBg, tblBorder, quoteBarCol, selWt,
                proseStack, proseScale, codeStack, codeScale, YES
            );

            // Borderless two-row editorial brand footer (zero divider line)
            CGFloat fTopY = pT + bodyH + fGap;
            CGFloat fRow1Y = fTopY + 10.0;
            CGFloat fRow2Y = fTopY + 28.0;

            // Left: flat Loom Shuttle vector mark + "Loom" + official slogan
            CGFloat ox = pX;
            CGFloat oy = fRow1Y - 8.0;
            CGContextSetFillColorWithColor(ctx, borderCol.CGColor);
            CGContextFillRect(ctx, CGRectMake(ox + 6.4, oy + 2.0, 1.0, 12.4));
            CGContextFillRect(ctx, CGRectMake(ox + 14.6, oy + 2.0, 1.0, 12.4));
            loom_qc_fill_rounded_rect(ctx, CGRectMake(ox + 1.5, oy + 11.4, 19.0, 1.6), 0.8, shuttleAccent);
            loom_qc_fill_rounded_rect(ctx, CGRectMake(ox + 4.3, oy + 4.2, 13.4, 7.6), 3.8, brandBg);
            loom_qc_fill_rounded_rect(ctx, CGRectMake(ox + 8.1, oy + 6.7, 1.9, 2.5), 0.95, brandInner);
            loom_qc_fill_rounded_rect(ctx, CGRectMake(ox + 12.0, oy + 6.7, 1.9, 2.5), 0.95, brandInner);

            LoomQcFont *brandFont = loom_qc_system_font(13.0, 600, NO, NO);
            NSDictionary *brandAttrs = @{
                NSFontAttributeName: brandFont,
                NSForegroundColorAttributeName: brandFg,
            };
            CGSize brandSize = [brandStr sizeWithAttributes:brandAttrs];
            [brandStr drawAtPoint:CGPointMake(pX + 29.0, fRow1Y - brandSize.height * 0.5) withAttributes:brandAttrs];

            if (sloganStr.length > 0) {
                LoomQcFont *sloganFont = loom_qc_system_font(10.5, 400, NO, NO);
                NSDictionary *sloganAttrs = @{
                    NSFontAttributeName: sloganFont,
                    NSForegroundColorAttributeName: metaFg,
                };
                CGSize sloganSize = [sloganStr sizeWithAttributes:sloganAttrs];
                [sloganStr drawAtPoint:CGPointMake(pX, fRow2Y - sloganSize.height * 0.5) withAttributes:sloganAttrs];
            }

            // Right: loomd.dev + fainter date
            if (domainStr.length > 0) {
                LoomQcFont *domainFont = loom_qc_system_font(11.0, 500, NO, NO);
                NSDictionary *domainAttrs = @{
                    NSFontAttributeName: domainFont,
                    NSForegroundColorAttributeName: metaFg,
                };
                CGSize domainSize = [domainStr sizeWithAttributes:domainAttrs];
                [domainStr drawAtPoint:CGPointMake(W - pX - domainSize.width, fRow1Y - domainSize.height * 0.5) withAttributes:domainAttrs];
            }
            if (dateStr.length > 0) {
                LoomQcFont *dateFont = loom_qc_system_font(10.5, 400, NO, NO);
                NSDictionary *dateAttrs = @{
                    NSFontAttributeName: dateFont,
                    NSForegroundColorAttributeName: dateFg,
                };
                CGSize dateSize = [dateStr sizeWithAttributes:dateAttrs];
                [dateStr drawAtPoint:CGPointMake(W - pX - dateSize.width, fRow2Y - dateSize.height * 0.5) withAttributes:dateAttrs];
            }
        };

        NSData *png = nil;
#if TARGET_OS_IPHONE
        UIGraphicsImageRendererFormat *fmt = [UIGraphicsImageRendererFormat preferredFormat];
        fmt.scale = sc;
        fmt.opaque = NO;
        UIGraphicsImageRenderer *renderer = [[UIGraphicsImageRenderer alloc] initWithSize:CGSizeMake(W, H) format:fmt];
        UIImage *img = [renderer imageWithActions:^(UIGraphicsImageRendererContext *rCtx) {
            drawCard(rCtx.CGContext);
        }];
        png = img ? UIImagePNGRepresentation(img) : nil;
#else
        size_t pixW = (size_t)MAX(1, (NSInteger)ceil(W * sc));
        size_t pixH = (size_t)MAX(1, (NSInteger)ceil(H * sc));
        CGColorSpaceRef cs = CGColorSpaceCreateWithName(kCGColorSpaceSRGB);
        if (!cs) cs = CGColorSpaceCreateDeviceRGB();
        CGContextRef cg = CGBitmapContextCreate(
            NULL, pixW, pixH, 8, pixW * 4, cs,
            (CGBitmapInfo)kCGImageAlphaPremultipliedLast | (CGBitmapInfo)kCGBitmapByteOrder32Big
        );
        CGColorSpaceRelease(cs);
        if (!cg) {
            loom_copy_nsstring_out(@"bitmap_alloc_failed", out_err, out_err_len);
            return -1;
        }
        CGContextSaveGState(cg);
        CGContextTranslateCTM(cg, 0.0, (CGFloat)pixH);
        CGContextScaleCTM(cg, sc, -sc);
        NSGraphicsContext *nsCtx = [NSGraphicsContext graphicsContextWithCGContext:cg flipped:YES];
        [NSGraphicsContext saveGraphicsState];
        [NSGraphicsContext setCurrentContext:nsCtx];
        drawCard(cg);
        [nsCtx flushGraphics];
        [NSGraphicsContext restoreGraphicsState];
        CGContextRestoreGState(cg);
        CGImageRef cgImg = CGBitmapContextCreateImage(cg);
        CGContextRelease(cg);
        if (cgImg) {
            NSBitmapImageRep *rep = [[NSBitmapImageRep alloc] initWithCGImage:cgImg];
            CGImageRelease(cgImg);
            png = [rep representationUsingType:NSBitmapImageFileTypePNG properties:@{}];
        }
#endif
        NSError *writeErr = nil;
        if (!png || ![png writeToFile:outPath options:NSDataWritingAtomic error:&writeErr]) {
            NSString *msg = writeErr.localizedDescription;
            loom_copy_nsstring_out(msg.length > 0 ? msg : @"png_write_failed", out_err, out_err_len);
            return -1;
        }
        return 0;
    }
}

// ---------------------------------------------------------------------------
// 7. iOS Background Flush Task (`beginBackgroundTask`) & Immediate Foreground Wake
// ---------------------------------------------------------------------------

#if TARGET_OS_IPHONE
extern void carafe_on_lifecycle(int32_t fg, void *fv) __attribute__((weak));

static pthread_mutex_t g_bg_task_mu = PTHREAD_MUTEX_INITIALIZER;
static int g_bg_task_active = 0;
static UIBackgroundTaskIdentifier g_bg_task_id = 0;
static uint64_t g_bg_task_gen = 0;
static BOOL g_lifecycle_observers_installed = NO;
static BOOL g_was_inactive = NO;

static void loom_ios_end_background_flush_locked(void) {
    int wasActive = g_bg_task_active;
    UIBackgroundTaskIdentifier tid = g_bg_task_id;
    g_bg_task_active = 0;
    g_bg_task_id = UIBackgroundTaskInvalid;
    g_bg_task_gen += 1;
    if (wasActive && tid != UIBackgroundTaskInvalid) {
        dispatch_async(dispatch_get_main_queue(), ^{
            [[UIApplication sharedApplication] endBackgroundTask:tid];
        });
    }
}

void loom_ios_end_background_flush(void) {
    pthread_mutex_lock(&g_bg_task_mu);
    loom_ios_end_background_flush_locked();
    pthread_mutex_unlock(&g_bg_task_mu);
}

void loom_ios_begin_background_flush(int32_t max_ms) {
    int32_t clamped = max_ms < 1000 ? 1000 : (max_ms > 25000 ? 25000 : max_ms);
    void (^startTask)(void) = ^{
        pthread_mutex_lock(&g_bg_task_mu);
        loom_ios_end_background_flush_locked();
        uint64_t myGen = ++g_bg_task_gen;
        __block UIBackgroundTaskIdentifier tid = UIBackgroundTaskInvalid;
        tid = [[UIApplication sharedApplication] beginBackgroundTaskWithName:@"dev.loomd.flush"
                                                           expirationHandler:^{
            pthread_mutex_lock(&g_bg_task_mu);
            if (g_bg_task_active && g_bg_task_id == tid) {
                g_bg_task_active = 0;
                g_bg_task_id = UIBackgroundTaskInvalid;
            }
            pthread_mutex_unlock(&g_bg_task_mu);
            if (tid != UIBackgroundTaskInvalid) {
                [[UIApplication sharedApplication] endBackgroundTask:tid];
                tid = UIBackgroundTaskInvalid;
            }
        }];
        g_bg_task_id = tid;
        g_bg_task_active = (tid != UIBackgroundTaskInvalid) ? 1 : 0;
        pthread_mutex_unlock(&g_bg_task_mu);
        if (tid != UIBackgroundTaskInvalid) {
            dispatch_after(
                dispatch_time(DISPATCH_TIME_NOW, (int64_t)clamped * NSEC_PER_MSEC),
                dispatch_get_main_queue(),
                ^{
                    pthread_mutex_lock(&g_bg_task_mu);
                    if (g_bg_task_gen == myGen && g_bg_task_active && g_bg_task_id == tid) {
                        loom_ios_end_background_flush_locked();
                    }
                    pthread_mutex_unlock(&g_bg_task_mu);
                }
            );
        }
    };
    if (NSThread.isMainThread) startTask();
    else dispatch_async(dispatch_get_main_queue(), startTask);
}

static void loom_ios_drain_pending_open_urls(void);
static void loom_ios_forward_open_url(NSString *urlStr);

void loom_ios_install_lifecycle_observers(void) {
    void (^install)(void) = ^{
        pthread_mutex_lock(&g_bg_task_mu);
        if (g_lifecycle_observers_installed) {
            pthread_mutex_unlock(&g_bg_task_mu);
            return;
        }
        g_lifecycle_observers_installed = YES;
        pthread_mutex_unlock(&g_bg_task_mu);
        loom_ios_drain_pending_open_urls();

        NSNotificationCenter *nc = [NSNotificationCenter defaultCenter];
        [nc addObserverForName:UIApplicationWillResignActiveNotification
                        object:nil
                         queue:[NSOperationQueue mainQueue]
                    usingBlock:^(__unused NSNotification *note) {
            g_was_inactive = YES;
        }];
        [nc addObserverForName:UIApplicationDidEnterBackgroundNotification
                        object:nil
                         queue:[NSOperationQueue mainQueue]
                    usingBlock:^(__unused NSNotification *note) {
            g_was_inactive = YES;
            loom_ios_begin_background_flush(12000);
        }];
        [nc addObserverForName:UIApplicationWillEnterForegroundNotification
                        object:nil
                         queue:[NSOperationQueue mainQueue]
                    usingBlock:^(__unused NSNotification *note) {
            g_was_inactive = NO;
            loom_ios_end_background_flush();
            if (carafe_on_lifecycle) carafe_on_lifecycle(1, NULL);
        }];
        [nc addObserverForName:UIApplicationDidBecomeActiveNotification
                        object:nil
                         queue:[NSOperationQueue mainQueue]
                    usingBlock:^(__unused NSNotification *note) {
            loom_ios_end_background_flush();
            if (g_was_inactive) {
                g_was_inactive = NO;
                if (carafe_on_lifecycle) carafe_on_lifecycle(1, NULL);
            }
        }];
    };
    dispatch_async(dispatch_get_main_queue(), install);
}

// ---------------------------------------------------------------------------
// 8. Minimal iOS OAuth Glue (`ASWebAuthenticationSession` + URL Forwarding)
//    Zero business logic: forwards raw callback URLs straight to pure Sidra.
// ---------------------------------------------------------------------------

#import <objc/runtime.h>

extern void carafe_on_open_url(const char *url, void *fv) __attribute__((weak));

@interface LoomOAuthAnchor : NSObject <ASWebAuthenticationPresentationContextProviding>
@end

@implementation LoomOAuthAnchor
- (ASPresentationAnchor)presentationAnchorForWebAuthenticationSession:(ASWebAuthenticationSession *)session {
    (void)session;
    UIViewController *top = loom_top_presenting_vc();
    if (top.view.window) return top.view.window;
    for (UIScene *sc in UIApplication.sharedApplication.connectedScenes) {
        if ([sc isKindOfClass:[UIWindowScene class]]) {
            for (UIWindow *w in ((UIWindowScene *)sc).windows) {
                if (w.isKeyWindow) return w;
            }
        }
    }
    return [[UIWindow alloc] init];
}
@end

static ASWebAuthenticationSession *g_loom_oauth_session = nil;
static LoomOAuthAnchor *g_loom_oauth_anchor = nil;
static NSMutableArray<NSString *> *g_loom_pending_open_urls = nil;
static BOOL g_loom_url_hooks_installed = NO;

static BOOL g_loom_sidra_ready = NO;

static void loom_ios_forward_open_url(NSString *urlStr) {
    if (!urlStr || urlStr.length == 0) return;
    if (g_loom_sidra_ready && carafe_on_open_url) {
        carafe_on_open_url(urlStr.UTF8String, NULL);
    } else {
        if (!g_loom_pending_open_urls) g_loom_pending_open_urls = [NSMutableArray array];
        [g_loom_pending_open_urls addObject:urlStr];
    }
}

static void loom_ios_drain_pending_open_urls(void) {
    g_loom_sidra_ready = YES;
    if (!carafe_on_open_url || g_loom_pending_open_urls.count == 0) return;
    NSArray<NSString *> *copy = [g_loom_pending_open_urls copy];
    [g_loom_pending_open_urls removeAllObjects];
    for (NSString *u in copy) {
        carafe_on_open_url(u.UTF8String, NULL);
    }
}

static void loom_scene_open_url_contexts(id self, SEL _cmd, UIScene *scene, NSSet<UIOpenURLContext *> *urlContexts) {
    (void)self; (void)_cmd; (void)scene;
    for (UIOpenURLContext *ctx in urlContexts) {
        if (ctx.URL.absoluteString.length > 0) {
            loom_ios_forward_open_url(ctx.URL.absoluteString);
        }
    }
}

static BOOL loom_app_open_url(id self, SEL _cmd, UIApplication *app, NSURL *url, NSDictionary<UIApplicationOpenURLOptionsKey, id> *options) {
    (void)self; (void)_cmd; (void)app; (void)options;
    if (url.absoluteString.length > 0) {
        loom_ios_forward_open_url(url.absoluteString);
        return YES;
    }
    return NO;
}

static void (*g_orig_scene_will_connect)(id, SEL, UIScene *, UISceneSession *, UISceneConnectionOptions *) = NULL;
static void loom_swizzled_scene_will_connect(id self, SEL _cmd, UIScene *scene, UISceneSession *session, UISceneConnectionOptions *opts) {
    if (g_orig_scene_will_connect) {
        g_orig_scene_will_connect(self, _cmd, scene, session, opts);
    }
    if (opts.URLContexts.count > 0) {
        for (UIOpenURLContext *ctx in opts.URLContexts) {
            if (ctx.URL.absoluteString.length > 0) {
                loom_ios_forward_open_url(ctx.URL.absoluteString);
            }
        }
    }
}

@interface LoomOAuthUrlHookLoader : NSObject
@end

@implementation LoomOAuthUrlHookLoader
+ (void)load {
    if (g_loom_url_hooks_installed) return;
    g_loom_url_hooks_installed = YES;
    Class sceneCls = NSClassFromString(@"CarafeSceneDelegate");
    if (sceneCls) {
        SEL openSel = @selector(scene:openURLContexts:);
        if (!class_getInstanceMethod(sceneCls, openSel)) {
            class_addMethod(sceneCls, openSel, (IMP)loom_scene_open_url_contexts, "v@:@@");
        }
        SEL connSel = @selector(scene:willConnectToSession:options:);
        Method connMethod = class_getInstanceMethod(sceneCls, connSel);
        if (connMethod && !g_orig_scene_will_connect) {
            g_orig_scene_will_connect = (void (*)(id, SEL, UIScene *, UISceneSession *, UISceneConnectionOptions *))
                method_setImplementation(connMethod, (IMP)loom_swizzled_scene_will_connect);
        }
    }
    Class appCls = NSClassFromString(@"CarafeIOSAppDelegate");
    if (appCls) {
        SEL appOpenSel = @selector(application:openURL:options:);
        if (!class_getInstanceMethod(appCls, appOpenSel)) {
            class_addMethod(appCls, appOpenSel, (IMP)loom_app_open_url, "B@:@@@");
        }
    }
}
@end

int32_t loom_ios_oauth_start(const char *url_c, const char *scheme_c) {
    if (!url_c || url_c[0] == '\0' || !scheme_c || scheme_c[0] == '\0') return -1;
    NSString *urlStr = [NSString stringWithUTF8String:url_c];
    NSString *schemeStr = [NSString stringWithUTF8String:scheme_c];
    NSURL *url = urlStr ? [NSURL URLWithString:urlStr] : nil;
    if (!url || schemeStr.length == 0) return -1;

    dispatch_async(dispatch_get_main_queue(), ^{
        loom_ios_drain_pending_open_urls();
        if (g_loom_oauth_session) {
            [g_loom_oauth_session cancel];
            g_loom_oauth_session = nil;
        }
        if (!g_loom_oauth_anchor) {
            g_loom_oauth_anchor = [[LoomOAuthAnchor alloc] init];
        }
        ASWebAuthenticationSession *sess = [[ASWebAuthenticationSession alloc]
            initWithURL:url
            callbackURLScheme:schemeStr
            completionHandler:^(NSURL * _Nullable callbackURL, NSError * _Nullable error) {
                dispatch_async(dispatch_get_main_queue(), ^{
                    g_loom_oauth_session = nil;
                    if (callbackURL && callbackURL.absoluteString.length > 0) {
                        loom_ios_forward_open_url(callbackURL.absoluteString);
                        return;
                    }
                    if (error && [error.domain isEqualToString:ASWebAuthenticationSessionErrorDomain]
                        && error.code == ASWebAuthenticationSessionErrorCodeCanceledLogin) {
                        loom_ios_forward_open_url(@"loom://auth/callback#cloud_error=cancelled");
                        return;
                    }
                    loom_ios_forward_open_url(@"loom://auth/callback#cloud_error=oauth_failed");
                });
            }];
        sess.presentationContextProvider = g_loom_oauth_anchor;
        sess.prefersEphemeralWebBrowserSession = NO;
        g_loom_oauth_session = sess;
        if (![sess start]) {
            g_loom_oauth_session = nil;
            loom_ios_forward_open_url(@"loom://auth/callback#cloud_error=oauth_failed");
        }
    });
    return 0;
}

void loom_desktop_activate_app(void) {}

// ---------------------------------------------------------------------------
// 9. Minimal iOS Sign in with Apple Glue (`ASAuthorizationAppleIDProvider`)
//    Zero business logic: forwards identityToken / fullName straight to Sidra.
// ---------------------------------------------------------------------------

extern void carafe_on_apple_auth(int32_t status, const char *id_token, const char *full_name, const char *err_code, void *fv) __attribute__((weak));

@interface LoomAppleAuthDelegate : NSObject <ASAuthorizationControllerDelegate, ASAuthorizationControllerPresentationContextProviding>
@end

static LoomAppleAuthDelegate *g_loom_apple_delegate = nil;

@implementation LoomAppleAuthDelegate
- (ASPresentationAnchor)presentationAnchorForAuthorizationController:(ASAuthorizationController *)controller {
    (void)controller;
    UIViewController *top = loom_top_presenting_vc();
    if (top.view.window) return top.view.window;
    for (UIScene *sc in UIApplication.sharedApplication.connectedScenes) {
        if ([sc isKindOfClass:[UIWindowScene class]]) {
            for (UIWindow *w in ((UIWindowScene *)sc).windows) {
                if (w.isKeyWindow) return w;
            }
        }
    }
    return [[UIWindow alloc] init];
}

- (void)authorizationController:(ASAuthorizationController *)controller
   didCompleteWithAuthorization:(ASAuthorization *)authorization {
    (void)controller;
    g_loom_apple_delegate = nil;
    if (!carafe_on_apple_auth) return;
    ASAuthorizationAppleIDCredential *cred = (ASAuthorizationAppleIDCredential *)authorization.credential;
    NSString *tokStr = nil;
    if ([cred isKindOfClass:[ASAuthorizationAppleIDCredential class]] && cred.identityToken) {
        tokStr = [[NSString alloc] initWithData:cred.identityToken encoding:NSUTF8StringEncoding];
    }
    NSMutableString *fullName = [NSMutableString string];
    if ([cred isKindOfClass:[ASAuthorizationAppleIDCredential class]] && cred.fullName) {
        if (cred.fullName.givenName.length > 0) [fullName appendString:cred.fullName.givenName];
        if (cred.fullName.familyName.length > 0) {
            if (fullName.length > 0) [fullName appendString:@" "];
            [fullName appendString:cred.fullName.familyName];
        }
    }
    dispatch_async(dispatch_get_main_queue(), ^{
        if (tokStr.length > 0) {
            carafe_on_apple_auth(0, tokStr.UTF8String, fullName.UTF8String ?: "", "", NULL);
        } else {
            carafe_on_apple_auth(-1, "", "", "apple_missing_token", NULL);
        }
    });
}

- (void)authorizationController:(ASAuthorizationController *)controller
           didCompleteWithError:(NSError *)error {
    (void)controller;
    g_loom_apple_delegate = nil;
    if (!carafe_on_apple_auth) return;
    const char *code = "apple_signin_failed";
    if (error && [error.domain isEqualToString:ASAuthorizationErrorDomain]
        && error.code == ASAuthorizationErrorCanceled) {
        code = "cancelled";
    }
    NSString *codeStr = [NSString stringWithUTF8String:code];
    dispatch_async(dispatch_get_main_queue(), ^{
        carafe_on_apple_auth(-1, "", "", codeStr.UTF8String, NULL);
    });
}
@end

int32_t loom_ios_apple_signin_available(void) { return 1; }

int32_t loom_ios_apple_signin_start(void) {
    dispatch_async(dispatch_get_main_queue(), ^{
        ASAuthorizationAppleIDProvider *provider = [[ASAuthorizationAppleIDProvider alloc] init];
        ASAuthorizationAppleIDRequest *request = [provider createRequest];
        request.requestedScopes = @[ASAuthorizationScopeFullName, ASAuthorizationScopeEmail];
        ASAuthorizationController *controller = [[ASAuthorizationController alloc] initWithAuthorizationRequests:@[request]];
        g_loom_apple_delegate = [[LoomAppleAuthDelegate alloc] init];
        controller.delegate = g_loom_apple_delegate;
        controller.presentationContextProvider = g_loom_apple_delegate;
        [controller performRequests];
    });
    return 0;
}
#else
void loom_ios_begin_background_flush(int32_t max_ms) { (void)max_ms; }
void loom_ios_end_background_flush(void) {}
static void loom_ios_drain_pending_open_urls(void);
static void loom_ios_forward_open_url(NSString *urlStr);

void loom_ios_install_lifecycle_observers(void) {}
int32_t loom_ios_oauth_start(const char *url_c, const char *scheme_c) { (void)url_c; (void)scheme_c; return -1; }
int32_t loom_ios_apple_signin_available(void) { return 0; }
int32_t loom_ios_apple_signin_start(void) { return -1; }
void loom_desktop_activate_app(void) {
    dispatch_async(dispatch_get_main_queue(), ^{
        [NSApp activateIgnoringOtherApps:YES];
        NSWindow *w = NSApp.keyWindow ?: NSApp.mainWindow ?: NSApp.windows.firstObject;
        if (w) [w makeKeyAndOrderFront:nil];
    });
}
#endif

// ---------------------------------------------------------------------------
// 10. Minimal Apple LocalAuthentication Biometric Glue (iOS Face ID / macOS Touch ID)
//     Zero business logic: invokes LAContext LAPolicyDeviceOwnerAuthentication and
//     forwards the boolean verification outcome back to Sidra on the main queue.
// ---------------------------------------------------------------------------

__attribute__((weak))
void carafe_on_biometric_auth(int32_t req_id, int32_t ok, const char *err_code, void *fv) {
    (void)req_id; (void)ok; (void)err_code; (void)fv;
}

static void loom_notify_biometric_auth(int32_t req_id, int32_t ok, const char *err_code) {
    carafe_on_biometric_auth(req_id, ok, err_code ? err_code : "", NULL);
}

int32_t loom_apple_biometric_available(void) {
    LAContext *ctx = [[LAContext alloc] init];
    NSError *err = nil;
    BOOL can = [ctx canEvaluatePolicy:LAPolicyDeviceOwnerAuthentication error:&err];
    return can ? 1 : 0;
}

int32_t loom_apple_biometric_auth(int32_t req_id, const char *reason_c) {
    NSString *reason = (reason_c && reason_c[0] != '\0')
        ? [NSString stringWithUTF8String:reason_c]
        : (loom_apple_is_zh() ? @"验证身份以批准 Vault 凭据访问" : @"Authenticate to approve Vault credential access");
    if (!reason || reason.length == 0) {
        reason = @"Authenticate to approve Vault credential access";
    }
    dispatch_async(dispatch_get_main_queue(), ^{
        LAContext *ctx = [[LAContext alloc] init];
        NSError *canErr = nil;
        if (![ctx canEvaluatePolicy:LAPolicyDeviceOwnerAuthentication error:&canErr]) {
            loom_notify_biometric_auth(req_id, 0, "biometric_unavailable");
            return;
        }
        [ctx evaluatePolicy:LAPolicyDeviceOwnerAuthentication
            localizedReason:reason
                      reply:^(BOOL success, NSError * _Nullable error) {
            const char *code = "";
            if (!success) {
                if (error && [error.domain isEqualToString:LAErrorDomain] &&
                    (error.code == LAErrorUserCancel || error.code == LAErrorSystemCancel || error.code == LAErrorAppCancel)) {
                    code = "cancelled";
                } else {
                    code = "auth_failed";
                }
            }
            NSString *codeStr = [NSString stringWithUTF8String:code];
            dispatch_async(dispatch_get_main_queue(), ^{
                loom_notify_biometric_auth(req_id, success ? 1 : 0, codeStr.UTF8String ?: "");
            });
        }];
    });
    return 0;
}

int32_t loom_win_autostart_set(const char *name_c, const char *cmd_c) {
    (void)name_c;
    (void)cmd_c;
    return -1;
}

int32_t loom_win_spawn_detached(
    const char *exe_c, const char *args_c, const char *workdir_c, const char *log_c
) {
    (void)exe_c;
    (void)args_c;
    (void)workdir_c;
    (void)log_c;
    return -1;
}

// ---------------------------------------------------------------------------
// 11. Minimal Apple WKWebView Localhost Preview Host Glue (iOS + macOS)
//     Zero networking/protocol logic: mounts an ephemeral nonPersistentDataStore
//     WKWebView pointing at the pure-Sidra loopback tunnel (`127.0.0.1:<port>`),
//     syncs frame geometry to Carafe's measured stage rect, and relays KVO/nav
//     status back to Sidra via `carafe_on_preview_status`.
// ---------------------------------------------------------------------------

__attribute__((weak))
void carafe_on_preview_status(
    int32_t gen,
    int32_t loading,
    int32_t connected,
    const char *url_or_path,
    const char *title,
    int32_t can_back,
    int32_t can_forward,
    const char *err_msg,
    void *fv
) {
    (void)gen; (void)loading; (void)connected;
    (void)url_or_path; (void)title; (void)can_back; (void)can_forward;
    (void)err_msg; (void)fv;
}

static void loom_notify_preview_status(
    int32_t gen,
    BOOL loading,
    BOOL connected,
    NSString *urlOrPath,
    NSString *title,
    BOOL canBack,
    BOOL canForward,
    NSString *errMsg
) {
    carafe_on_preview_status(
        gen,
        loading ? 1 : 0,
        connected ? 1 : 0,
        urlOrPath ? urlOrPath.UTF8String : "",
        title ? title.UTF8String : "",
        canBack ? 1 : 0,
        canForward ? 1 : 0,
        errMsg ? errMsg.UTF8String : "",
        NULL
    );
}

@interface LoomPreviewWeakScriptHandler : NSObject <WKScriptMessageHandler>
@property (nonatomic, weak) id<WKScriptMessageHandler> target;
@end

@implementation LoomPreviewWeakScriptHandler
- (void)userContentController:(WKUserContentController *)userContentController
      didReceiveScriptMessage:(WKScriptMessage *)message {
    [self.target userContentController:userContentController didReceiveScriptMessage:message];
}
@end

@interface LoomApplePreviewHost : NSObject <WKNavigationDelegate, WKUIDelegate, WKScriptMessageHandler>
@property (nonatomic, assign) int32_t gen;
@property (nonatomic, assign) int32_t tunnelPort;
@property (nonatomic, assign) int32_t targetPort;
@property (nonatomic, copy) NSString *secret;
@property (nonatomic, strong) NSURL *lastTargetUrl;
@property (nonatomic, strong) WKWebView *webView;
@property (nonatomic, assign) BOOL kvoRegistered;
@property (nonatomic, assign) BOOL revealed;
@property (nonatomic, assign) BOOL hasCommitted;
@end

static LoomApplePreviewHost *g_loom_preview_host = nil;

#if TARGET_OS_IPHONE
static UIView *loom_preview_parent_view(void) {
    UIWindow *win = nil;
    for (UIScene *scene in UIApplication.sharedApplication.connectedScenes) {
        if (![scene isKindOfClass:[UIWindowScene class]]) continue;
        UIWindowScene *ws = (UIWindowScene *)scene;
        for (UIWindow *w in ws.windows) {
            if (w.isKeyWindow && !w.hidden && w.rootViewController) {
                win = w;
                break;
            }
            if (!win && !w.hidden && w.rootViewController) {
                win = w;
            }
        }
        if (win) break;
    }
    UIView *rootV = win.rootViewController.view;
    if (!rootV) return nil;
    // CarafeIOSView lives at (0, 1, w, h) inside CarafeStatusBarScrollView with contentOffset=(0,1);
    // mounting inside CarafeIOSView aligns (x, y, w, h) 1:1 with Carafe screen coordinates.
    if ([rootV isKindOfClass:[UIScrollView class]]) {
        for (UIView *sub in rootV.subviews) {
            if ([NSStringFromClass(sub.class) isEqualToString:@"CarafeIOSView"]) {
                return sub;
            }
        }
        if (rootV.subviews.firstObject) {
            return rootV.subviews.firstObject;
        }
    }
    return rootV;
}
#else
static NSView *loom_preview_parent_view(void) {
    NSWindow *win = NSApp.keyWindow ?: NSApp.mainWindow ?: NSApp.windows.firstObject;
    return win ? win.contentView : nil;
}
#endif

static NSString *loom_preview_escape_js(NSString *s) {
    if (!s) return @"";
    NSString *r = [s stringByReplacingOccurrencesOfString:@"\\" withString:@"\\\\"];
    r = [r stringByReplacingOccurrencesOfString:@"\"" withString:@"\\\""];
    r = [r stringByReplacingOccurrencesOfString:@"\n" withString:@""];
    r = [r stringByReplacingOccurrencesOfString:@"\r" withString:@""];
    return r;
}

static NSString *loom_preview_bootstrap_js(int32_t tunnelPort, int32_t targetPort, NSString *secret) {
    NSString *escSecret = loom_preview_escape_js(secret);
    return [NSString stringWithFormat:
        @"(function(){"
        "var TP=%d,TARG=%d,TOK=\"%@\";"
        "var OrigWS=window.WebSocket;"
        "if(OrigWS){"
        "  function rewriteWsUrl(u){"
        "    try{"
        "      var s=String(u||'');"
        "      var p=new URL(s,window.location.href);"
        "      var h=(p.hostname||'').toLowerCase();"
        "      var isTarget=((h==='localhost'||h==='127.0.0.1'||h==='::1'||h==='[::1]')&&String(p.port||'')===String(TARG));"
        "      var isTunnel=(h==='127.0.0.1'&&String(p.port||'')===String(TP));"
        "      if(isTarget||isTunnel){"
        "        p.protocol='ws:';p.hostname='127.0.0.1';p.port=String(TP);"
        "        if(!p.searchParams.has('_loom_t')){p.searchParams.set('_loom_t',TOK);}"
        "        return p.toString();"
        "      }"
        "      return s;"
        "    }catch(_){return u;}"
        "  }"
        "  function LoomWS(url,protocols){"
        "    var rw=rewriteWsUrl(url);"
        "    return protocols!==undefined?new OrigWS(rw,protocols):new OrigWS(rw);"
        "  }"
        "  LoomWS.prototype=OrigWS.prototype;"
        "  LoomWS.CONNECTING=OrigWS.CONNECTING;LoomWS.OPEN=OrigWS.OPEN;"
        "  LoomWS.CLOSING=OrigWS.CLOSING;LoomWS.CLOSED=OrigWS.CLOSED;"
        "  try{Object.defineProperty(window,'WebSocket',{value:LoomWS,configurable:true,writable:true});}catch(_){window.WebSocket=LoomWS;}"
        "}"
        "if(window===window.top){"
        "  var notify=function(){try{if(window.webkit&&window.webkit.messageHandlers&&window.webkit.messageHandlers.loomPreview){window.webkit.messageHandlers.loomPreview.postMessage({t:'nav',href:String(window.location.href||''),title:String(document.title||'')});}}catch(_){}};"
        "  var op=history.pushState,or=history.replaceState;"
        "  if(op){history.pushState=function(){var r=op.apply(this,arguments);notify();return r;};}"
        "  if(or){history.replaceState=function(){var r=or.apply(this,arguments);notify();return r;};}"
        "  window.addEventListener('popstate',notify);"
        "  window.addEventListener('hashchange',notify);"
        "}"
        "})();",
        tunnelPort, targetPort, escSecret
    ];
}

@implementation LoomApplePreviewHost

- (void)applyRectX:(double)x y:(double)y w:(double)w h:(double)h {
    if (!self.webView) return;
    CGFloat cw = MAX(1.0, (CGFloat)w);
    CGFloat ch = MAX(1.0, (CGFloat)h);
    [CATransaction begin];
    [CATransaction setDisableActions:YES];
#if TARGET_OS_IPHONE
    CGRect f = CGRectMake((CGFloat)x, (CGFloat)y, cw, ch);
    if (!CGRectEqualToRect(self.webView.frame, f)) {
        self.webView.frame = f;
    }
#else
    NSView *parent = self.webView.superview;
    CGFloat ny = (parent && !parent.isFlipped)
        ? (NSHeight(parent.bounds) - (CGFloat)y - ch)
        : (CGFloat)y;
    NSRect f = NSMakeRect((CGFloat)x, ny, cw, ch);
    if (!NSEqualRects(self.webView.frame, f)) {
        self.webView.frame = f;
    }
#endif
    [CATransaction commit];
}

- (void)setVisibleAlpha:(BOOL)visible {
    if (!self.webView) return;
    if (visible && !self.revealed) {
        self.revealed = YES;
#if TARGET_OS_IPHONE
        self.webView.hidden = NO;
        [UIView animateWithDuration:0.14 animations:^{
            self.webView.alpha = 1.0;
        }];
#else
        self.webView.hidden = NO;
        [NSAnimationContext runAnimationGroup:^(NSAnimationContext *ctx) {
            ctx.duration = 0.14;
            self.webView.animator.alphaValue = 1.0;
        } completionHandler:nil];
#endif
    } else if (!visible) {
        self.revealed = NO;
#if TARGET_OS_IPHONE
        self.webView.alpha = 0.0;
        self.webView.hidden = YES;
#else
        self.webView.alphaValue = 0.0;
        self.webView.hidden = YES;
#endif
    }
}

- (void)emitStatusWithError:(NSString * _Nullable)errMsg {
    if (!self.webView) return;
    NSString *urlStr = self.webView.URL.absoluteString ?: @"";
    NSString *title = self.webView.title ?: @"";
    BOOL hasErr = (errMsg && errMsg.length > 0);
    loom_notify_preview_status(
        self.gen,
        hasErr ? NO : self.webView.isLoading,
        hasErr ? NO : self.hasCommitted,
        urlStr,
        title,
        self.webView.canGoBack,
        self.webView.canGoForward,
        errMsg ?: @""
    );
}

- (void)teardown {
    WKWebView *wv = self.webView;
    self.webView = nil;
    if (!wv) return;
    if (self.kvoRegistered) {
        self.kvoRegistered = NO;
        @try {
            [wv removeObserver:self forKeyPath:@"title"];
            [wv removeObserver:self forKeyPath:@"URL"];
            [wv removeObserver:self forKeyPath:@"canGoBack"];
            [wv removeObserver:self forKeyPath:@"canGoForward"];
            [wv removeObserver:self forKeyPath:@"loading"];
        } @catch (NSException *ex) {
            (void)ex;
        }
    }
    [wv.configuration.userContentController removeScriptMessageHandlerForName:@"loomPreview"];
    [wv.configuration.userContentController removeAllUserScripts];
    wv.navigationDelegate = nil;
    wv.UIDelegate = nil;
    [wv stopLoading];
#if !TARGET_OS_IPHONE
    NSWindow *win = wv.window;
    NSView *contentV = win.contentView;
    id fr = win.firstResponder;
    BOOL wasFocused = [fr isKindOfClass:[NSView class]] && [(NSView *)fr isDescendantOf:wv];
    [wv removeFromSuperview];
    if (wasFocused && win && contentV) {
        [win makeFirstResponder:contentV];
    }
#else
    [wv removeFromSuperview];
#endif
}

- (void)dealloc {
    [self teardown];
}

- (void)observeValueForKeyPath:(NSString *)keyPath
                      ofObject:(id)object
                        change:(NSDictionary<NSKeyValueChangeKey,id> *)change
                       context:(void *)context {
    (void)keyPath; (void)change; (void)context;
    if (object != self.webView || self != g_loom_preview_host) return;
    [self emitStatusWithError:nil];
}

- (void)userContentController:(WKUserContentController *)userContentController
      didReceiveScriptMessage:(WKScriptMessage *)message {
    (void)userContentController;
    if (self != g_loom_preview_host || !self.webView) return;
    if ([message.body isKindOfClass:[NSDictionary class]]) {
        NSDictionary *d = (NSDictionary *)message.body;
        NSString *href = [d[@"href"] isKindOfClass:[NSString class]] ? d[@"href"] : (self.webView.URL.absoluteString ?: @"");
        NSString *title = [d[@"title"] isKindOfClass:[NSString class]] ? d[@"title"] : (self.webView.title ?: @"");
        loom_notify_preview_status(
            self.gen,
            self.webView.isLoading,
            self.hasCommitted,
            href,
            title,
            self.webView.canGoBack,
            self.webView.canGoForward,
            @""
        );
    }
}

- (NSURL * _Nullable)rewriteTargetLocalhostUrl:(NSURL *)url {
    if (!url) return nil;
    NSString *scheme = [url.scheme lowercaseString];
    if (![scheme isEqualToString:@"http"] && ![scheme isEqualToString:@"https"]) return nil;
    NSString *host = [url.host lowercaseString] ?: @"";
    BOOL isLoopback = [host isEqualToString:@"localhost"] || [host isEqualToString:@"127.0.0.1"]
        || [host isEqualToString:@"::1"] || [host isEqualToString:@"[::1]"];
    if (!isLoopback) return nil;
    if (url.port && url.port.intValue == self.targetPort) {
        NSURLComponents *comps = [NSURLComponents componentsWithURL:url resolvingAgainstBaseURL:NO];
        comps.scheme = @"http";
        comps.host = @"127.0.0.1";
        comps.port = @(self.tunnelPort);
        return comps.URL;
    }
    return nil;
}

- (void)webView:(WKWebView *)webView
decidePolicyForNavigationAction:(WKNavigationAction *)navigationAction
decisionHandler:(void (^)(WKNavigationActionPolicy))decisionHandler {
    (void)webView;
    NSURL *url = navigationAction.request.URL;
    if (!url) {
        decisionHandler(WKNavigationActionPolicyAllow);
        return;
    }
    NSString *scheme = [url.scheme lowercaseString] ?: @"";
    if ([scheme isEqualToString:@"about"] || [scheme isEqualToString:@"blob"] || [scheme isEqualToString:@"data"]) {
        decisionHandler(WKNavigationActionPolicyAllow);
        return;
    }
    NSString *host = [url.host lowercaseString] ?: @"";
    if ([scheme isEqualToString:@"http"] && [host isEqualToString:@"127.0.0.1"]
        && url.port && url.port.intValue == self.tunnelPort) {
        decisionHandler(WKNavigationActionPolicyAllow);
        return;
    }
    NSURL *rewritten = [self rewriteTargetLocalhostUrl:url];
    if (rewritten) {
        decisionHandler(WKNavigationActionPolicyCancel);
        [self.webView loadRequest:[NSURLRequest requestWithURL:rewritten]];
        return;
    }
    if (navigationAction.navigationType == WKNavigationTypeLinkActivated
        && ([scheme isEqualToString:@"http"] || [scheme isEqualToString:@"https"])) {
        decisionHandler(WKNavigationActionPolicyCancel);
#if TARGET_OS_IPHONE
        [UIApplication.sharedApplication openURL:url options:@{} completionHandler:nil];
#else
        [NSWorkspace.sharedWorkspace openURL:url];
#endif
        return;
    }
    decisionHandler(WKNavigationActionPolicyAllow);
}

- (void)webView:(WKWebView *)webView didStartProvisionalNavigation:(WKNavigation *)navigation {
    (void)webView; (void)navigation;
    if (self != g_loom_preview_host) return;
    [self emitStatusWithError:nil];
}

- (void)webView:(WKWebView *)webView didCommitNavigation:(WKNavigation *)navigation {
    (void)webView; (void)navigation;
    if (self != g_loom_preview_host) return;
    self.hasCommitted = YES;
    [self setVisibleAlpha:YES];
    [self emitStatusWithError:nil];
}

- (void)webView:(WKWebView *)webView didFinishNavigation:(WKNavigation *)navigation {
    (void)webView; (void)navigation;
    if (self != g_loom_preview_host) return;
    self.hasCommitted = YES;
    [self setVisibleAlpha:YES];
    [self emitStatusWithError:nil];
}

- (void)webView:(WKWebView *)webView
didFailProvisionalNavigation:(WKNavigation *)navigation
      withError:(NSError *)error {
    (void)webView; (void)navigation;
    if (self != g_loom_preview_host) return;
    if (error && [error.domain isEqualToString:NSURLErrorDomain] && error.code == NSURLErrorCancelled) {
        return;
    }
    if (!self.hasCommitted) {
        [self setVisibleAlpha:NO];
    }
    [self emitStatusWithError:(error.localizedDescription ?: @"Failed to load localhost preview")];
}

- (void)webView:(WKWebView *)webView
didFailNavigation:(WKNavigation *)navigation
      withError:(NSError *)error {
    (void)webView; (void)navigation;
    if (self != g_loom_preview_host) return;
    if (error && [error.domain isEqualToString:NSURLErrorDomain] && error.code == NSURLErrorCancelled) {
        return;
    }
    [self emitStatusWithError:(error.localizedDescription ?: @"Navigation failed")];
}

- (void)webViewWebContentProcessDidTerminate:(WKWebView *)webView {
    (void)webView;
    if (self != g_loom_preview_host) return;
    self.hasCommitted = NO;
    [self setVisibleAlpha:NO];
    [self emitStatusWithError:@"Preview web process terminated — tap reload to retry"];
}

- (WKWebView * _Nullable)webView:(WKWebView *)webView
createWebViewWithConfiguration:(WKWebViewConfiguration *)configuration
           forNavigationAction:(WKNavigationAction *)navigationAction
                windowFeatures:(WKWindowFeatures *)windowFeatures {
    (void)configuration; (void)windowFeatures;
    if (!navigationAction.targetFrame || !navigationAction.targetFrame.isMainFrame) {
        NSURL *u = navigationAction.request.URL;
        NSURL *rw = [self rewriteTargetLocalhostUrl:u];
        [webView loadRequest:[NSURLRequest requestWithURL:(rw ?: u)]];
    }
    return nil;
}

@end

int32_t loom_apple_preview_available(void) {
    return 1;
}

int32_t loom_apple_preview_mount(
    int32_t gen,
    int32_t tunnel_port,
    int32_t target_port,
    const char *path_c,
    const char *secret_c,
    double x,
    double y,
    double w,
    double h
) {
    if (tunnel_port <= 0 || tunnel_port > 65535 || target_port <= 0 || target_port > 65535) {
        return -1;
    }
    NSString *pathStr = (path_c && path_c[0] != '\0')
        ? [NSString stringWithUTF8String:path_c]
        : @"/";
    if (!pathStr || ![pathStr hasPrefix:@"/"]) {
        pathStr = [@"/" stringByAppendingString:(pathStr ?: @"")];
    }
    NSString *secretStr = (secret_c && secret_c[0] != '\0')
        ? [NSString stringWithUTF8String:secret_c]
        : @"";

    dispatch_async(dispatch_get_main_queue(), ^{
        if (g_loom_preview_host) {
            [g_loom_preview_host teardown];
            g_loom_preview_host = nil;
        }
#if TARGET_OS_IPHONE
        UIView *parent = loom_preview_parent_view();
#else
        NSView *parent = loom_preview_parent_view();
#endif
        if (!parent) {
            loom_notify_preview_status(gen, NO, NO, pathStr, @"", NO, NO, @"Preview host view unavailable");
            return;
        }

        WKWebViewConfiguration *cfg = [[WKWebViewConfiguration alloc] init];
        cfg.websiteDataStore = [WKWebsiteDataStore nonPersistentDataStore];
#if TARGET_OS_IPHONE
        cfg.allowsInlineMediaPlayback = YES;
        cfg.mediaTypesRequiringUserActionForPlayback = WKAudiovisualMediaTypeNone;
#else
        cfg.mediaTypesRequiringUserActionForPlayback = WKAudiovisualMediaTypeNone;
#endif
        LoomApplePreviewHost *host = [[LoomApplePreviewHost alloc] init];
        host.gen = gen;
        host.tunnelPort = tunnel_port;
        host.targetPort = target_port;
        host.secret = secretStr;

        LoomPreviewWeakScriptHandler *weakHandler = [[LoomPreviewWeakScriptHandler alloc] init];
        weakHandler.target = host;
        [cfg.userContentController addScriptMessageHandler:weakHandler name:@"loomPreview"];

        NSString *js = loom_preview_bootstrap_js(tunnel_port, target_port, secretStr);
        WKUserScript *script = [[WKUserScript alloc] initWithSource:js
                                                      injectionTime:WKUserScriptInjectionTimeAtDocumentStart
                                                   forMainFrameOnly:NO];
        [cfg.userContentController addUserScript:script];

        WKWebView *wv = [[WKWebView alloc] initWithFrame:CGRectZero configuration:cfg];
        wv.navigationDelegate = host;
        wv.UIDelegate = host;
        wv.allowsBackForwardNavigationGestures = YES;
#if TARGET_OS_IPHONE
        wv.autoresizingMask = UIViewAutoresizingNone;
        wv.scrollView.contentInsetAdjustmentBehavior = UIScrollViewContentInsetAdjustmentNever;
        wv.alpha = 0.0;
        wv.hidden = YES;
#else
        wv.allowsMagnification = YES;
        wv.alphaValue = 0.0;
        wv.hidden = YES;
#endif
        if (@available(iOS 16.4, macOS 13.3, *)) {
            wv.inspectable = YES;
        }

        host.webView = wv;
        [parent addSubview:wv];
        [host applyRectX:x y:y w:w h:h];

        [wv addObserver:host forKeyPath:@"title" options:NSKeyValueObservingOptionNew context:NULL];
        [wv addObserver:host forKeyPath:@"URL" options:NSKeyValueObservingOptionNew context:NULL];
        [wv addObserver:host forKeyPath:@"canGoBack" options:NSKeyValueObservingOptionNew context:NULL];
        [wv addObserver:host forKeyPath:@"canGoForward" options:NSKeyValueObservingOptionNew context:NULL];
        [wv addObserver:host forKeyPath:@"loading" options:NSKeyValueObservingOptionNew context:NULL];
        host.kvoRegistered = YES;

        g_loom_preview_host = host;

        NSString *urlStr = [NSString stringWithFormat:@"http://127.0.0.1:%d%@", tunnel_port, pathStr];
        NSURL *targetUrl = [NSURL URLWithString:urlStr];
        if (!targetUrl) {
            loom_notify_preview_status(gen, NO, NO, pathStr, @"", NO, NO, @"Invalid preview URL");
            return;
        }
        host.lastTargetUrl = targetUrl;

        NSDictionary *cookieProps = @{
            NSHTTPCookieName: @"__loom_preview_auth",
            NSHTTPCookieValue: secretStr,
            NSHTTPCookieDomain: @"127.0.0.1",
            NSHTTPCookiePath: @"/",
            @"HttpOnly": @"TRUE",
        };
        NSHTTPCookie *cookie = [NSHTTPCookie cookieWithProperties:cookieProps];
        __block BOOL startedLoad = NO;
        void (^startLoadWithFallback)(BOOL) = ^(BOOL useQueryToken) {
            if (startedLoad) return;
            startedLoad = YES;
            if (g_loom_preview_host != host || !host.webView) return;
            NSURL *loadUrl = targetUrl;
            if (useQueryToken && secretStr.length > 0) {
                NSURLComponents *comps = [NSURLComponents componentsWithURL:targetUrl resolvingAgainstBaseURL:NO];
                NSMutableArray<NSURLQueryItem *> *qItems = comps.queryItems ? [comps.queryItems mutableCopy] : [NSMutableArray array];
                [qItems addObject:[NSURLQueryItem queryItemWithName:@"_loom_t" value:secretStr]];
                comps.queryItems = qItems;
                if (comps.URL) loadUrl = comps.URL;
            }
            [host.webView loadRequest:[NSURLRequest requestWithURL:loadUrl]];
        };
        if (cookie) {
            [wv.configuration.websiteDataStore.httpCookieStore setCookie:cookie completionHandler:^{
                dispatch_async(dispatch_get_main_queue(), ^{
                    startLoadWithFallback(NO);
                });
            }];
            // Safety net: if WKHTTPCookieStore ever stalls on a cold nonPersistentDataStore,
            // fall back to one-shot query token bootstrap (tunnel strips `_loom_t` and sets HttpOnly cookie).
            dispatch_after(dispatch_time(DISPATCH_TIME_NOW, (int64_t)(1200 * NSEC_PER_MSEC)), dispatch_get_main_queue(), ^{
                startLoadWithFallback(YES);
            });
        } else {
            startLoadWithFallback(YES);
        }
    });
    return 0;
}

void loom_apple_preview_update_rect(int32_t gen, double x, double y, double w, double h) {
    dispatch_async(dispatch_get_main_queue(), ^{
        if (g_loom_preview_host && g_loom_preview_host.gen == gen) {
            [g_loom_preview_host applyRectX:x y:y w:w h:h];
        }
    });
}

void loom_apple_preview_navigate(int32_t gen, const char *path_c) {
    NSString *pathStr = (path_c && path_c[0] != '\0')
        ? [NSString stringWithUTF8String:path_c]
        : @"/";
    if (!pathStr || ![pathStr hasPrefix:@"/"]) {
        pathStr = [@"/" stringByAppendingString:(pathStr ?: @"")];
    }
    dispatch_async(dispatch_get_main_queue(), ^{
        if (g_loom_preview_host && g_loom_preview_host.gen == gen && g_loom_preview_host.webView) {
            NSString *urlStr = [NSString stringWithFormat:@"http://127.0.0.1:%d%@",
                g_loom_preview_host.tunnelPort, pathStr];
            NSURL *u = [NSURL URLWithString:urlStr];
            if (u) {
                g_loom_preview_host.lastTargetUrl = u;
                [g_loom_preview_host.webView loadRequest:[NSURLRequest requestWithURL:u]];
            }
        }
    });
}

void loom_apple_preview_nav_action(int32_t gen, const char *action_c) {
    NSString *act = (action_c && action_c[0] != '\0')
        ? [NSString stringWithUTF8String:action_c]
        : @"";
    dispatch_async(dispatch_get_main_queue(), ^{
        if (!g_loom_preview_host || g_loom_preview_host.gen != gen || !g_loom_preview_host.webView) return;
        WKWebView *wv = g_loom_preview_host.webView;
        if ([act isEqualToString:@"back"]) {
            if (wv.canGoBack) [wv goBack];
        } else if ([act isEqualToString:@"forward"]) {
            if (wv.canGoForward) [wv goForward];
        } else if ([act isEqualToString:@"reload"]) {
            NSURL *cur = wv.URL;
            if (!cur || [cur.absoluteString isEqualToString:@"about:blank"]) {
                if (g_loom_preview_host.lastTargetUrl) {
                    [wv loadRequest:[NSURLRequest requestWithURL:g_loom_preview_host.lastTargetUrl]];
                }
            } else {
                [wv reload];
            }
        }
    });
}

void loom_apple_preview_unmount(int32_t gen) {
    dispatch_async(dispatch_get_main_queue(), ^{
        if (g_loom_preview_host && (gen <= 0 || g_loom_preview_host.gen == gen)) {
            [g_loom_preview_host teardown];
            g_loom_preview_host = nil;
        }
    });
}
