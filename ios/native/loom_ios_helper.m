// Thin Objective-C / C helper for Loom iOS & macOS (`loom_ios`):
// 1. Streaming zlib gzip decompression with 32 MiB zip-bomb protection (`loom_zlib_gunzip`)
// 2. Redirect-safe NSURLSession HTTP + Binary + SSE engine with Cloudflare Access interception
//    (`loom_ios_http_request`, `loom_ios_http_abort`, `loom_ios_http_get_binary`, `loom_ios_sse_*`)
// 3. Cloudflare Access `CF_Authorization` cookie persistence (Keychain + NSHTTPCookieStorage)
//    and native iOS `WKWebView` sign-in modal (`loom_ios_cf_auth_present`, `loom_ios_cf_cookie_*`)
// 4. Lightweight file mtime touch for disk LRU cache (`loom_ios_touch_file`)
// 5. Thread-safe Network.framework path monitor (`loom_net_monitor_*`)

#import <TargetConditionals.h>
#import <Foundation/Foundation.h>
#import <Network/Network.h>
#if TARGET_OS_IPHONE
#import <UIKit/UIKit.h>
#import <WebKit/WebKit.h>
#import <Security/Security.h>
#endif
#include <pthread.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/time.h>
#include <zlib.h>

static const int32_t LOOM_HTTP_CF_CHALLENGE = -401;
static const int32_t LOOM_HTTP_ABORTED = -2;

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
    if (explicitCookie && explicitCookie.length > 0) {
        // CFNetwork ignores/overwrites manual Cookie headers when HTTPShouldHandleCookies == YES.
        // Merge any non-conflicting cookies from sharedHTTPCookieStorage (e.g. loom_session)
        // with our explicit Cookie header and disable automatic overwrite so CF_Authorization
        // is guaranteed to be sent on every HTTP, binary, and SSE request.
        NSMutableArray<NSString *> *parts = [NSMutableArray arrayWithObject:explicitCookie];
        BOOL hasCfInExplicit = [explicitCookie containsString:@"CF_Authorization="];
        if (req.URL) {
            NSArray<NSHTTPCookie *> *stored = [[NSHTTPCookieStorage sharedHTTPCookieStorage] cookiesForURL:req.URL];
            for (NSHTTPCookie *c in stored) {
                if (hasCfInExplicit && [c.name isEqualToString:@"CF_Authorization"]) {
                    continue;
                }
                if (c.name.length > 0 && c.value.length > 0) {
                    [parts addObject:[NSString stringWithFormat:@"%@=%@", c.name, c.value]];
                }
            }
        }
        req.HTTPShouldHandleCookies = NO;
        [req setValue:[parts componentsJoinedByString:@"; "] forHTTPHeaderField:@"Cookie"];
    } else {
        req.HTTPShouldHandleCookies = YES;
    }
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
    completionHandler(request);
}

@end

static NSURLSession *g_loom_http_session = nil;
static LoomCfRedirectDelegate *g_loom_http_delegate = nil;
static NSMutableDictionary<NSNumber *, NSURLSessionDataTask *> *g_loom_active_http_tasks = nil;
static NSMutableSet<NSNumber *> *g_loom_aborted_http_ids = nil;
static pthread_mutex_t g_loom_http_mu = PTHREAD_MUTEX_INITIALIZER;

static void loom_ensure_http_session(void) {
    static dispatch_once_t onceToken;
    dispatch_once(&onceToken, ^{
        g_loom_http_delegate = [[LoomCfRedirectDelegate alloc] init];
        NSURLSessionConfiguration *cfg = [NSURLSessionConfiguration defaultSessionConfiguration];
        cfg.requestCachePolicy = NSURLRequestReloadIgnoringLocalCacheData;
        cfg.HTTPShouldSetCookies = YES;
        cfg.HTTPCookieAcceptPolicy = NSHTTPCookieAcceptPolicyAlways;
        cfg.HTTPCookieStorage = [NSHTTPCookieStorage sharedHTTPCookieStorage];
        NSOperationQueue *q = [[NSOperationQueue alloc] init];
        q.name = @"com.hcyue.loom.http";
        q.maxConcurrentOperationCount = 8;
        g_loom_http_session = [NSURLSession sessionWithConfiguration:cfg delegate:g_loom_http_delegate delegateQueue:q];
        g_loom_active_http_tasks = [[NSMutableDictionary alloc] init];
        g_loom_aborted_http_ids = [[NSMutableSet alloc] init];
    });
}

void loom_ios_http_abort(int32_t req_id) {
    if (req_id <= 0) {
        return;
    }
    @autoreleasepool {
        loom_ensure_http_session();
        NSURLSessionDataTask *task = nil;
        pthread_mutex_lock(&g_loom_http_mu);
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
        req.HTTPShouldHandleCookies = YES;
        loom_apply_headers_json(req, headers_json_c);

        if (![req.HTTPMethod isEqualToString:@"GET"] && ![req.HTTPMethod isEqualToString:@"HEAD"]) {
            if (file_path_c && file_path_c[0] != '\0') {
                NSString *fPath = [NSString stringWithUTF8String:file_path_c];
                NSFileHandle *fh = fPath ? [NSFileHandle fileHandleForReadingAtPath:fPath] : nil;
                if (!fh) {
                    loom_copy_nsstring_out(@"failed to open file handle", out_buf, out_len);
                    return 0;
                }
                unsigned long long offU = file_offset > 0 ? (unsigned long long)file_offset : 0ULL;
                NSUInteger lenU = file_len > 0 ? (NSUInteger)file_len : 0U;
                [fh seekToFileOffset:offU];
                NSData *slice = [fh readDataOfLength:lenU];
                [fh closeFile];
                req.HTTPBody = slice ?: [NSData data];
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
        NSURLSessionDataTask *task = [g_loom_http_session dataTaskWithRequest:req
            completionHandler:^(NSData *data, NSURLResponse *resp, NSError *err) {
                NSURL *blocked = [g_loom_http_delegate takeBlockedRedirectForTaskId:taskIdent];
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
                    outMsg = err.localizedDescription ?: @"network error";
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
                return LOOM_HTTP_ABORTED;
            }
            g_loom_active_http_tasks[@(req_id)] = task;
            pthread_mutex_unlock(&g_loom_http_mu);
        }

        [task resume];
        dispatch_time_t dl = dispatch_time(DISPATCH_TIME_NOW, (int64_t)((timeoutSec + 2.0) * (double)NSEC_PER_SEC));
        if (dispatch_semaphore_wait(sem, dl) != 0) {
            [task cancel];
            (void)[g_loom_http_delegate takeBlockedRedirectForTaskId:taskIdent];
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

int32_t loom_ios_http_get_binary(
    const char *url_c,
    const char *headers_json_c,
    int32_t timeout_ms,
    uint8_t **out_buf,
    int32_t *out_len
) {
    return loom_ios_http_request(
        0,
        "GET",
        url_c,
        headers_json_c,
        NULL,
        0,
        NULL,
        0,
        0,
        timeout_ms,
        out_buf,
        out_len
    );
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
    BOOL _closed;
    BOOL _finished;
    BOOL _cfChallenge;
    BOOL _sawValidChunk;
    NSString *_cfLoginUrl;
    NSString *_errorMsg;
}
- (instancetype)initWithUrl:(NSURL *)url headersJson:(const char *)headersJson;
- (int32_t)readChunkWithTimeoutMs:(int32_t)timeoutMs outBuf:(uint8_t **)outBuf outLen:(int32_t *)outLen;
- (void)close;
@end

@implementation LoomNativeSseStream

- (instancetype)initWithUrl:(NSURL *)url headersJson:(const char *)headersJson {
    self = [super init];
    if (!self) return nil;
    pthread_mutex_init(&_mu, NULL);
    pthread_cond_init(&_cond, NULL);
    _chunks = [[NSMutableArray alloc] init];

    NSURLSessionConfiguration *cfg = [NSURLSessionConfiguration defaultSessionConfiguration];
    cfg.timeoutIntervalForRequest = 3600;
    cfg.requestCachePolicy = NSURLRequestReloadIgnoringLocalCacheData;
    cfg.HTTPShouldSetCookies = YES;
    cfg.HTTPCookieAcceptPolicy = NSHTTPCookieAcceptPolicyAlways;
    cfg.HTTPCookieStorage = [NSHTTPCookieStorage sharedHTTPCookieStorage];
    NSOperationQueue *q = [[NSOperationQueue alloc] init];
    q.name = @"com.hcyue.loom.sse";
    q.maxConcurrentOperationCount = 1;
    _session = [NSURLSession sessionWithConfiguration:cfg delegate:self delegateQueue:q];

    NSMutableURLRequest *req = [NSMutableURLRequest requestWithURL:url
                                                       cachePolicy:NSURLRequestReloadIgnoringLocalCacheData
                                                   timeoutInterval:3600];
    req.HTTPMethod = @"GET";
    req.HTTPShouldHandleCookies = YES;
    loom_apply_headers_json(req, headersJson);
    if (![req valueForHTTPHeaderField:@"Accept"]) {
        [req setValue:@"text/event-stream" forHTTPHeaderField:@"Accept"];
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
    completionHandler(request);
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
            _errorMsg = [NSString stringWithFormat:@"SSE HTTP %ld", (long)httpResp.statusCode];
            _finished = YES;
            pthread_cond_broadcast(&_cond);
        }
        pthread_mutex_unlock(&_mu);
        completionHandler(NSURLSessionResponseCancel);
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
        if (!_sawValidChunk && loom_body_is_cf_access_html(data)) {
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
    (void)session;
    (void)task;
    pthread_mutex_lock(&_mu);
    if (!_closed && !_cfChallenge) {
        if (error && error.code != NSURLErrorCancelled) {
            _errorMsg = error.localizedDescription ?: @"sse closed";
        } else if (!_errorMsg) {
            _errorMsg = @"sse closed";
        }
    }
    _finished = YES;
    pthread_cond_broadcast(&_cond);
    pthread_mutex_unlock(&_mu);
}

- (int32_t)readChunkWithTimeoutMs:(int32_t)timeoutMs outBuf:(uint8_t **)outBuf outLen:(int32_t *)outLen {
    if (!outBuf || !outLen) {
        return -1;
    }
    *outBuf = NULL;
    *outLen = 0;

    pthread_mutex_lock(&_mu);
    if (_chunks.count == 0 && !_finished && !_closed && timeoutMs > 0) {
        struct timespec ts;
        ts.tv_sec = (time_t)(timeoutMs / 1000);
        ts.tv_nsec = (long)((timeoutMs % 1000) * 1000000LL);
        pthread_cond_timedwait_relative_np(&_cond, &_mu, &ts);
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

    if (_closed || _finished) {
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

int64_t loom_ios_sse_open(const char *url_c, const char *headers_json_c) {
    if (!url_c || url_c[0] == '\0') {
        return 0;
    }
    @autoreleasepool {
        NSString *uStr = [NSString stringWithUTF8String:url_c];
        NSURL *u = uStr ? [NSURL URLWithString:uStr] : nil;
        if (!u) {
            return 0;
        }
        LoomNativeSseStream *st = [[LoomNativeSseStream alloc] initWithUrl:u headersJson:headers_json_c];
        if (!st) {
            return 0;
        }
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

// ---------------------------------------------------------------------------
// 5. Cloudflare Access Cookie Persistence & Native iOS WKWebView Auth Modal
// ---------------------------------------------------------------------------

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

static void loom_install_cf_cookie_in_shared_storage(NSString *host, NSString *cookieVal, NSDate *expires) {
    if (!host || host.length == 0 || !cookieVal || cookieVal.length == 0) {
        return;
    }
    NSDate *effExp = expires ?: [NSDate dateWithTimeIntervalSinceNow:(24.0 * 3600.0)];
    NSDictionary *props = @{
        NSHTTPCookieName: @"CF_Authorization",
        NSHTTPCookieValue: cookieVal,
        NSHTTPCookieDomain: host,
        NSHTTPCookiePath: @"/",
        NSHTTPCookieSecure: @"TRUE",
        NSHTTPCookieExpires: effExp,
    };
    NSHTTPCookie *cookie = [NSHTTPCookie cookieWithProperties:props];
    if (cookie) {
        [[NSHTTPCookieStorage sharedHTTPCookieStorage] setCookie:cookie];
    }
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

static void loom_delete_cf_cookie_in_shared_storage(NSString *host) {
    if (!host || host.length == 0) {
        return;
    }
    NSHTTPCookieStorage *storage = [NSHTTPCookieStorage sharedHTTPCookieStorage];
    NSArray<NSHTTPCookie *> *all = [storage.cookies copy];
    for (NSHTTPCookie *c in all) {
        if ([c.name isEqualToString:@"CF_Authorization"] && loom_cookie_matches_host(c, host)) {
            [storage deleteCookie:c];
        }
    }
}

#if TARGET_OS_IPHONE

static NSString *const kLoomCfKeychainService = @"com.hcyue.loom.cf-access";

static NSString *loom_keychain_load_cf_cookie(NSString *host) {
    if (!host || host.length == 0) {
        return nil;
    }
    NSDictionary *query = @{
        (__bridge id)kSecClass: (__bridge id)kSecClassGenericPassword,
        (__bridge id)kSecAttrService: kLoomCfKeychainService,
        (__bridge id)kSecAttrAccount: host,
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

static void loom_keychain_save_cf_cookie(NSString *host, NSString *val) {
    if (!host || host.length == 0 || !val || val.length == 0) {
        return;
    }
    NSData *data = [val dataUsingEncoding:NSUTF8StringEncoding];
    if (!data) {
        return;
    }
    NSDictionary *query = @{
        (__bridge id)kSecClass: (__bridge id)kSecClassGenericPassword,
        (__bridge id)kSecAttrService: kLoomCfKeychainService,
        (__bridge id)kSecAttrAccount: host,
    };
    NSDictionary *update = @{
        (__bridge id)kSecValueData: data,
    };
    OSStatus st = SecItemUpdate((__bridge CFDictionaryRef)query, (__bridge CFDictionaryRef)update);
    if (st == errSecItemNotFound) {
        NSMutableDictionary *add = [query mutableCopy];
        add[(__bridge id)kSecValueData] = data;
        add[(__bridge id)kSecAttrAccessible] = (__bridge id)kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly;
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

@interface LoomCfAuthViewController : UIViewController
    <WKNavigationDelegate, WKUIDelegate, WKHTTPCookieStoreObserver, UIAdaptivePresentationControllerDelegate>
@property (nonatomic, copy) NSString *targetHost;
@property (nonatomic, strong) NSURL *entryUrl;
@property (nonatomic, strong) WKWebView *webView;
@property (nonatomic, strong) UIActivityIndicatorView *spinner;
@property (nonatomic, copy) void (^completion)(int32_t code, NSString *value);
@property (nonatomic) BOOL finished;
@property (nonatomic) BOOL startedLoad;
@end

@implementation LoomCfAuthViewController

- (void)viewDidLoad {
    [super viewDidLoad];
    BOOL isZh = [[NSLocale preferredLanguages].firstObject hasPrefix:@"zh"];
    self.title = isZh ? @"Cloudflare Access 登录" : @"Cloudflare Access";
    self.view.backgroundColor = [UIColor systemBackgroundColor];

    self.navigationItem.leftBarButtonItem = [[UIBarButtonItem alloc]
        initWithTitle:(isZh ? @"取消" : @"Cancel")
                style:UIBarButtonItemStylePlain
               target:self
               action:@selector(onCancelTap)];
    self.navigationItem.rightBarButtonItem = [[UIBarButtonItem alloc]
        initWithBarButtonSystemItem:UIBarButtonSystemItemRefresh
                             target:self
                             action:@selector(onReloadTap)];

    WKWebViewConfiguration *cfg = [[WKWebViewConfiguration alloc] init];
    cfg.websiteDataStore = [WKWebsiteDataStore defaultDataStore];
    cfg.applicationNameForUserAgent = @"Version/17.0 Mobile/15E148 Safari/604.1";

    self.webView = [[WKWebView alloc] initWithFrame:self.view.bounds configuration:cfg];
    self.webView.autoresizingMask = UIViewAutoresizingFlexibleWidth | UIViewAutoresizingFlexibleHeight;
    self.webView.navigationDelegate = self;
    self.webView.UIDelegate = self;
    [self.view addSubview:self.webView];

    self.spinner = [[UIActivityIndicatorView alloc] initWithActivityIndicatorStyle:UIActivityIndicatorViewStyleMedium];
    self.spinner.hidesWhenStopped = YES;
    self.spinner.translatesAutoresizingMaskIntoConstraints = NO;
    [self.view addSubview:self.spinner];
    [NSLayoutConstraint activateConstraints:@[
        [self.spinner.centerXAnchor constraintEqualToAnchor:self.view.centerXAnchor],
        [self.spinner.centerYAnchor constraintEqualToAnchor:self.view.centerYAnchor],
    ]];
    [self.spinner startAnimating];

    // Clear stale CF_Authorization in WKWebsiteDataStore BEFORE loading entryUrl so we
    // never capture an expired cookie and Cloudflare issues a clean CF_AppSession + login flow.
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

- (void)dealloc {
    [self.webView.configuration.websiteDataStore.httpCookieStore removeObserver:self];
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
    [self.webView.configuration.websiteDataStore.httpCookieStore removeObserver:self];
    [self.webView stopLoading];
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

- (void)onReloadTap {
    if (self.webView.URL) {
        [self.webView reload];
    } else if (self.entryUrl) {
        [self.webView loadRequest:[NSURLRequest requestWithURL:self.entryUrl]];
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
    NSURL *u = webView.URL;
    if (u && [u.host.lowercaseString isEqualToString:self.targetHost] && !loom_url_is_cf_access_login(u)) {
        [self inspectCookieStore];
    }
}

- (void)webView:(WKWebView *)webView didFailProvisionalNavigation:(WKNavigation *)navigation withError:(NSError *)error {
    (void)webView;
    (void)navigation;
    [self.spinner stopAnimating];
    if (error && error.code != NSURLErrorCancelled && !self.finished) {
        // Keep modal open so the user can tap Refresh or Cancel rather than flashing away on transient 5G hiccup.
    }
}

- (WKWebView *)webView:(WKWebView *)webView
createWebViewWithConfiguration:(WKWebViewConfiguration *)configuration
   forNavigationAction:(WKNavigationAction *)navigationAction
        windowFeatures:(WKWindowFeatures *)windowFeatures {
    (void)configuration;
    (void)windowFeatures;
    if (!navigationAction.targetFrame.isMainFrame && navigationAction.request.URL) {
        [webView loadRequest:navigationAction.request];
    }
    return nil;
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
            for (NSHTTPCookie *c in [NSHTTPCookieStorage sharedHTTPCookieStorage].cookies) {
                if ([c.name isEqualToString:@"CF_Authorization"] && loom_cookie_matches_host(c, host)) {
                    if (!c.expiresDate || [c.expiresDate timeIntervalSinceNow] > 10.0) {
                        val = c.value;
                        break;
                    }
                }
            }
        }
        if (!val || val.length == 0) {
            return 0;
        }
        NSDate *jwtExp = loom_jwt_exp_date_or_nil(val);
        if (jwtExp && [jwtExp timeIntervalSinceNow] <= 10.0) {
            loom_delete_cf_cookie_in_shared_storage(host);
#if TARGET_OS_IPHONE
            loom_keychain_delete_cf_cookie(host);
#endif
            return 0;
        }
        loom_install_cf_cookie_in_shared_storage(host, val, jwtExp);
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
        NSDate *jwtExp = loom_jwt_exp_date_or_nil(val);
        loom_install_cf_cookie_in_shared_storage(host, val, jwtExp);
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
        loom_delete_cf_cookie_in_shared_storage(host);
#if TARGET_OS_IPHONE
        loom_keychain_delete_cf_cookie(host);
#endif
    }
}

int32_t loom_ios_cf_auth_present(
    const char *api_base_c,
    const char *login_url_c,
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
        // Always start WKWebView at `<apiBase>/api/version` so Cloudflare Access issues a fresh
        // `CF_AppSession` cookie + matching `meta` JWT directly inside WKWebView (and lands on a
        // lightweight JSON endpoint instead of booting the full WebUI after authorization).
        NSURL *entryUrl = [NSURL URLWithString:[baseStr stringByAppendingString:@"/api/version"]];
        if (!host || !entryUrl) {
            loom_copy_nsstring_out(@"invalid apiBase for Cloudflare Access", out_buf, out_len);
            return -1;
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
static int32_t g_net_expensive = 0;
static int32_t g_net_constrained = 0;

int32_t loom_net_monitor_start(void) {
    pthread_mutex_lock(&g_net_mu);
    if (g_net_started) {
        pthread_mutex_unlock(&g_net_mu);
        return 0;
    }
    nw_path_monitor_t mon = nw_path_monitor_create();
    dispatch_queue_t q = dispatch_queue_create("com.hcyue.loom.netmon", DISPATCH_QUEUE_SERIAL);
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
        int32_t exp = nw_path_is_expensive(path) ? 1 : 0;
        int32_t con = nw_path_is_constrained(path) ? 1 : 0;

        pthread_mutex_lock(&g_net_mu);
        if (g_net_started && g_net_monitor == mon) {
            g_net_generation += 1;
            g_net_satisfied = sat;
            snprintf(g_net_kind, sizeof(g_net_kind), "%s", kind);
            g_net_expensive = exp;
            g_net_constrained = con;
            pthread_cond_broadcast(&g_net_cond);
        }
        pthread_mutex_unlock(&g_net_mu);
    });
    nw_path_monitor_set_queue(mon, q);
    nw_path_monitor_start(mon);
    pthread_mutex_unlock(&g_net_mu);
    return 0;
}

void loom_net_monitor_stop(void) {
    pthread_mutex_lock(&g_net_mu);
    nw_path_monitor_t mon = g_net_monitor;
    g_net_started = 0;
    g_net_monitor = nil;
    g_net_queue = nil;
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
    int32_t exp = g_net_expensive;
    int32_t con = g_net_constrained;
    pthread_mutex_unlock(&g_net_mu);

    char tmp[256];
    int n = snprintf(
        tmp,
        sizeof(tmp),
        "{\"generation\":%lld,\"satisfied\":%s,\"interfaceKind\":\"%s\",\"isExpensive\":%s,\"isConstrained\":%s}",
        (long long)gen,
        sat ? "true" : "false",
        kind,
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
