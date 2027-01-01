package dev.loomd.app;

import android.app.Activity;
import android.content.Context;
import android.content.Intent;
import android.content.SharedPreferences;
import android.net.ConnectivityManager;
import android.net.Network;
import android.net.NetworkCapabilities;
import android.net.Uri;
import android.os.Bundle;
import android.security.keystore.KeyGenParameterSpec;
import android.security.keystore.KeyProperties;
import android.util.Base64;

import org.json.JSONObject;

import java.io.BufferedInputStream;
import java.io.BufferedOutputStream;
import java.io.ByteArrayOutputStream;
import java.io.EOFException;
import java.io.File;
import java.io.FileInputStream;
import java.io.FileOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.HttpURLConnection;
import java.net.InetSocketAddress;
import java.net.Socket;
import java.net.URI;
import java.net.URL;
import java.nio.charset.StandardCharsets;
import java.security.KeyStore;
import java.security.MessageDigest;
import java.security.SecureRandom;
import java.util.Arrays;
import java.util.Iterator;
import java.util.Locale;
import java.util.TimeZone;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.LinkedBlockingQueue;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicLong;

import javax.crypto.Cipher;
import javax.crypto.KeyGenerator;
import javax.crypto.SecretKey;
import javax.crypto.spec.GCMParameterSpec;
import javax.net.ssl.HttpsURLConnection;
import javax.net.ssl.SSLParameters;
import javax.net.ssl.SSLPeerUnverifiedException;
import javax.net.ssl.SSLSocket;
import javax.net.ssl.SSLSocketFactory;

/**
 * Thin Android platform IO adapter for Loom (`android/native/loom_android_helper.c`).
 * Exposes SharedPreferences, Android Keystore AES-256-GCM secret storage, Custom Tabs OAuth,
 * redirect-safe HttpURLConnection HTTP/SSE/NDJSON streaming, RFC 6455 TLS WebSocket, and
 * ConnectivityManager. Zero business, protocol, gesture, or UI logic.
 */
public final class LoomAndroidBridge {
    private static final String PREFS_NAME = "dev.loomd.app.prefs";
    private static final String SECRETS_NAME = "dev.loomd.app.secrets";
    private static final String KEYSTORE_PROVIDER = "AndroidKeyStore";
    private static final String KEY_ALIAS = "dev.loomd.app.vault.aes256gcm.v1";

    private static final int HTTP_STATUS_NETWORK_ERROR = 0;
    private static final int HTTP_STATUS_ABORTED = -2;
    private static final int HTTP_STATUS_CF_CHALLENGE = -401;

    private static final ConcurrentHashMap<Integer, HttpURLConnection> sHttpConns = new ConcurrentHashMap<>();
    private static final ConcurrentHashMap<Integer, Boolean> sAbortedHttpIds = new ConcurrentHashMap<>();
    private static final ConcurrentHashMap<Long, SseStream> sSseStreams = new ConcurrentHashMap<>();
    private static final ConcurrentHashMap<Long, WsConn> sWsConns = new ConcurrentHashMap<>();
    private static final AtomicLong sHandleSeq = new AtomicLong(1);
    private static final SecureRandom sRng = new SecureRandom();

    private static final Object sNetLock = new Object();
    private static long sNetGen = 0;
    private static String sNetSnap =
        "{\"generation\":1,\"satisfied\":true,\"interfaceKind\":\"wifi\",\"interfaceSig\":\"android\",\"isExpensive\":false,\"isConstrained\":false}";
    private static ConnectivityManager sNetCm = null;
    private static ConnectivityManager.NetworkCallback sNetCb = null;

    private LoomAndroidBridge() {}

    // =========================================================================
    // Preferences, Locale, Timezone & OAuth Custom Tabs
    // =========================================================================

    public static void prefSet(Context ctx, String key, String val) {
        if (ctx == null || key == null || key.isEmpty()) return;
        SharedPreferences sp = ctx.getApplicationContext().getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE);
        sp.edit().putString(key, val != null ? val : "").apply();
    }

    public static String prefGet(Context ctx, String key) {
        if (ctx == null || key == null || key.isEmpty()) return null;
        SharedPreferences sp = ctx.getApplicationContext().getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE);
        return sp.contains(key) ? sp.getString(key, "") : null;
    }

    public static String systemLang() {
        Locale loc = Locale.getDefault();
        return loc != null ? loc.toLanguageTag() : "en-US";
    }

    public static int tzOffsetMin() {
        TimeZone tz = TimeZone.getDefault();
        return tz != null ? (tz.getOffset(System.currentTimeMillis()) / 60000) : 0;
    }

    public static int openOAuthUrl(Activity act, String url) {
        if (act == null || url == null || url.isEmpty()) return -1;
        act.runOnUiThread(() -> {
            try {
                Intent intent = new Intent(Intent.ACTION_VIEW, Uri.parse(url));
                // Request Chrome Custom Tabs UI when available (zero AndroidX dependency).
                Bundle extras = new Bundle();
                extras.putBinder("android.support.customtabs.extra.SESSION", null);
                intent.putExtras(extras);
                intent.putExtra("android.support.customtabs.extra.TOOLBAR_COLOR", 0xFF18181B);
                intent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
                act.startActivity(intent);
            } catch (Throwable ignored) {}
        });
        return 0;
    }

    // =========================================================================
    // Encrypted Secret Storage (AndroidKeyStore AES-256-GCM + SharedPreferences)
    // =========================================================================

    private static SecretKey getOrCreateKey() throws Exception {
        KeyStore ks = KeyStore.getInstance(KEYSTORE_PROVIDER);
        ks.load(null);
        if (ks.containsAlias(KEY_ALIAS)) {
            KeyStore.Entry entry = ks.getEntry(KEY_ALIAS, null);
            if (entry instanceof KeyStore.SecretKeyEntry) {
                return ((KeyStore.SecretKeyEntry) entry).getSecretKey();
            }
        }
        KeyGenerator kg = KeyGenerator.getInstance(KeyProperties.KEY_ALGORITHM_AES, KEYSTORE_PROVIDER);
        KeyGenParameterSpec spec = new KeyGenParameterSpec.Builder(
            KEY_ALIAS,
            KeyProperties.PURPOSE_ENCRYPT | KeyProperties.PURPOSE_DECRYPT
        )
            .setBlockModes(KeyProperties.BLOCK_MODE_GCM)
            .setEncryptionPaddings(KeyProperties.ENCRYPTION_PADDING_NONE)
            .setKeySize(256)
            .build();
        kg.init(spec);
        return kg.generateKey();
    }

    private static String secretKeyName(String kind, String key) {
        return kind + ":" + key;
    }

    public static int secretSave(Context ctx, String kind, String key, String val) {
        if (ctx == null || key == null || key.isEmpty() || val == null) return -1;
        try {
            SecretKey sk = getOrCreateKey();
            Cipher c = Cipher.getInstance("AES/GCM/NoPadding");
            c.init(Cipher.ENCRYPT_MODE, sk);
            byte[] iv = c.getIV();
            byte[] ct = c.doFinal(val.getBytes(StandardCharsets.UTF_8));
            byte[] blob = new byte[1 + iv.length + ct.length];
            blob[0] = (byte) iv.length;
            System.arraycopy(iv, 0, blob, 1, iv.length);
            System.arraycopy(ct, 0, blob, 1 + iv.length, ct.length);
            String encoded = "v1:" + Base64.encodeToString(blob, Base64.NO_WRAP);
            SharedPreferences sp = ctx.getApplicationContext().getSharedPreferences(SECRETS_NAME, Context.MODE_PRIVATE);
            return sp.edit().putString(secretKeyName(kind, key), encoded).commit() ? 0 : -1;
        } catch (Throwable t) {
            return -1;
        }
    }

    public static String secretRead(Context ctx, String kind, String key) {
        if (ctx == null || key == null || key.isEmpty()) return null;
        try {
            SharedPreferences sp = ctx.getApplicationContext().getSharedPreferences(SECRETS_NAME, Context.MODE_PRIVATE);
            String raw = sp.getString(secretKeyName(kind, key), null);
            if (raw == null || !raw.startsWith("v1:")) return null;
            byte[] blob = Base64.decode(raw.substring(3), Base64.NO_WRAP);
            if (blob.length < 2) return null;
            int ivLen = blob[0] & 0xFF;
            if (ivLen <= 0 || 1 + ivLen >= blob.length) return null;
            SecretKey sk = getOrCreateKey();
            Cipher c = Cipher.getInstance("AES/GCM/NoPadding");
            c.init(Cipher.DECRYPT_MODE, sk, new GCMParameterSpec(128, blob, 1, ivLen));
            byte[] pt = c.doFinal(blob, 1 + ivLen, blob.length - 1 - ivLen);
            return new String(pt, StandardCharsets.UTF_8);
        } catch (Throwable t) {
            return null;
        }
    }

    public static int secretDelete(Context ctx, String kind, String key) {
        if (ctx == null || key == null || key.isEmpty()) return 0;
        SharedPreferences sp = ctx.getApplicationContext().getSharedPreferences(SECRETS_NAME, Context.MODE_PRIVATE);
        sp.edit().remove(secretKeyName(kind, key)).commit();
        return 0;
    }

    // =========================================================================
    // Cloudflare Access Challenge Detection (Exact Parity with iOS `http_sse.sdr`)
    // =========================================================================

    private static boolean isCfAccessUrl(String rawUrl) {
        if (rawUrl == null || rawUrl.isEmpty()) return false;
        try {
            URI u = URI.create(rawUrl.trim());
            String host = u.getHost() != null ? u.getHost().toLowerCase(Locale.US) : "";
            String path = u.getPath() != null ? u.getPath().toLowerCase(Locale.US) : "";
            return "cloudflareaccess.com".equals(host)
                || host.endsWith(".cloudflareaccess.com")
                || path.contains("/cdn-cgi/access/login")
                || path.contains("/cdn-cgi/access/verify-code")
                || path.contains("/cdn-cgi/access/session-expired");
        } catch (Throwable ignored) {
            String low = rawUrl.toLowerCase(Locale.US);
            return low.contains(".cloudflareaccess.com")
                || low.contains("/cdn-cgi/access/login")
                || low.contains("/cdn-cgi/access/verify-code")
                || low.contains("/cdn-cgi/access/session-expired");
        }
    }

    private static boolean bodyIsCfAccessHtml(byte[] body) {
        if (body == null || body.length < 16) return false;
        int cap = Math.min(body.length, 4096);
        int i = 0;
        if (cap >= 3
            && (body[0] & 0xFF) == 0xEF
            && (body[1] & 0xFF) == 0xBB
            && (body[2] & 0xFF) == 0xBF) {
            i = 3;
        }
        while (i < cap) {
            int b = body[i] & 0xFF;
            if (b == ' ' || b == '\t' || b == '\r' || b == '\n') i++;
            else break;
        }
        if (i >= cap || (body[i] & 0xFF) != '<') return false;
        String low = new String(body, i, cap - i, StandardCharsets.UTF_8).toLowerCase(Locale.US);
        return low.contains("cloudflare access")
            || low.contains(".cloudflareaccess.com")
            || low.contains("/cdn-cgi/access/login")
            || low.contains("/cdn-cgi/access/verify-code")
            || low.contains("/cdn-cgi/access/session-expired");
    }

    private static String resolveRelativeUrl(String baseUrl, String location) {
        if (location == null || location.isEmpty()) return "";
        try {
            return new URL(new URL(baseUrl), location).toString();
        } catch (Throwable ignored) {
            return location;
        }
    }

    private static String detectCfChallengeUrl(HttpURLConnection conn, String reqUrl, int statusCode, byte[] body) {
        String loc = conn.getHeaderField("Location");
        if (loc != null && !loc.isEmpty()) {
            String resolved = resolveRelativeUrl(reqUrl, loc);
            if (isCfAccessUrl(resolved)) return resolved;
        }
        String wwwAuth = conn.getHeaderField("WWW-Authenticate");
        if (wwwAuth != null && wwwAuth.toLowerCase(Locale.US).contains("cloudflare-access")) {
            return reqUrl;
        }
        URL finalUrl = conn.getURL();
        String finalStr = finalUrl != null ? finalUrl.toString() : reqUrl;
        if (isCfAccessUrl(finalStr)) return finalStr;
        if ((statusCode == 200 || statusCode == 401 || statusCode == 403) && bodyIsCfAccessHtml(body)) {
            return finalStr;
        }
        return null;
    }

    // =========================================================================
    // Redirect-Safe HTTP & Streaming SSE / NDJSON (`cf_auth.sdr`)
    // =========================================================================

    private static void applyHeaders(HttpURLConnection conn, String headersJson) {
        if (headersJson == null || headersJson.isEmpty()) return;
        try {
            JSONObject obj = new JSONObject(headersJson);
            Iterator<String> it = obj.keys();
            while (it.hasNext()) {
                String k = it.next();
                String v = obj.optString(k, null);
                if (v != null) conn.setRequestProperty(k, v);
            }
        } catch (Throwable ignored) {}
    }

    private static boolean hasHeaderIgnoreCase(String headersJson, String targetName) {
        if (headersJson == null || headersJson.isEmpty()) return false;
        try {
            JSONObject obj = new JSONObject(headersJson);
            Iterator<String> it = obj.keys();
            while (it.hasNext()) {
                String k = it.next();
                if (k != null && k.equalsIgnoreCase(targetName)) return true;
            }
        } catch (Throwable ignored) {}
        return false;
    }

    private static byte[] readAllBytes(InputStream is, int maxBytes) throws IOException {
        ByteArrayOutputStream out = new ByteArrayOutputStream();
        byte[] buf = new byte[8192];
        int n;
        int total = 0;
        while ((n = is.read(buf)) > 0) {
            if (maxBytes > 0 && total + n > maxBytes) {
                int take = maxBytes - total;
                if (take > 0) out.write(buf, 0, take);
                break;
            }
            out.write(buf, 0, n);
            total += n;
        }
        return out.toByteArray();
    }

    public static Object[] httpRequest(
        int reqId, String method, String urlStr, String headersJson,
        byte[] body, String filePath, long fileOffset, int fileLen, int timeoutMs
    ) {
        if (reqId > 0 && sAbortedHttpIds.remove(reqId) != null) {
            return new Object[] { Integer.valueOf(HTTP_STATUS_ABORTED), new byte[0] };
        }
        int statusOut = HTTP_STATUS_NETWORK_ERROR;
        byte[] bytesOut = null;
        HttpURLConnection conn = null;
        try {
            byte[] sendBytes = body;
            if (filePath != null && !filePath.isEmpty() && fileLen > 0) {
                try (FileInputStream fis = new FileInputStream(filePath)) {
                    if (fileOffset > 0) {
                        long rem = fileOffset;
                        while (rem > 0) {
                            long sk = fis.skip(rem);
                            if (sk <= 0) throw new EOFException("short skip");
                            rem -= sk;
                        }
                    }
                    byte[] slice = new byte[fileLen];
                    int got = 0;
                    while (got < fileLen) {
                        int n = fis.read(slice, got, fileLen - got);
                        if (n <= 0) break;
                        got += n;
                    }
                    sendBytes = (got == fileLen) ? slice : Arrays.copyOf(slice, got);
                }
            }

            conn = (HttpURLConnection) new URL(urlStr).openConnection();
            if (reqId > 0) {
                sHttpConns.put(reqId, conn);
                if (sAbortedHttpIds.remove(reqId) != null) {
                    sHttpConns.remove(reqId, conn);
                    return new Object[] { Integer.valueOf(HTTP_STATUS_ABORTED), new byte[0] };
                }
            }
            String m = (method != null && !method.isEmpty()) ? method : "GET";
            conn.setRequestMethod(m);
            conn.setInstanceFollowRedirects(false);
            int to = timeoutMs > 0 ? timeoutMs : 30000;
            conn.setConnectTimeout(to);
            conn.setReadTimeout(to);
            applyHeaders(conn, headersJson);
            if (sendBytes != null && sendBytes.length > 0 && !"GET".equals(m) && !"HEAD".equals(m)) {
                conn.setDoOutput(true);
                conn.setFixedLengthStreamingMode(sendBytes.length);
                try (OutputStream os = conn.getOutputStream()) {
                    os.write(sendBytes);
                }
            }
            int sc = conn.getResponseCode();
            InputStream is = sc >= 400 ? conn.getErrorStream() : conn.getInputStream();
            byte[] respBody = is != null ? readAllBytes(is, -1) : new byte[0];

            if (reqId > 0 && sAbortedHttpIds.remove(reqId) != null) {
                statusOut = HTTP_STATUS_ABORTED;
                bytesOut = new byte[0];
            } else {
                String cfUrl = detectCfChallengeUrl(conn, urlStr, sc, respBody);
                if (cfUrl != null) {
                    statusOut = HTTP_STATUS_CF_CHALLENGE;
                    bytesOut = cfUrl.getBytes(StandardCharsets.UTF_8);
                } else {
                    // Non-CF 3xx redirects return their actual HTTP status code (matching iOS URLSession).
                    statusOut = sc;
                    bytesOut = respBody;
                }
            }
        } catch (Throwable t) {
            boolean wasAborted = (reqId > 0) && (sAbortedHttpIds.remove(reqId) != null);
            if (wasAborted) {
                statusOut = HTTP_STATUS_ABORTED;
                bytesOut = new byte[0];
            } else {
                statusOut = HTTP_STATUS_NETWORK_ERROR;
                String msg = t.getMessage() != null ? t.getMessage() : t.toString();
                bytesOut = msg.getBytes(StandardCharsets.UTF_8);
            }
        } finally {
            if (reqId > 0) {
                sHttpConns.remove(reqId, conn);
                if (sAbortedHttpIds.size() > 1024) sAbortedHttpIds.clear();
            }
            if (conn != null) {
                try { conn.disconnect(); } catch (Throwable ignored) {}
            }
        }
        return new Object[] { Integer.valueOf(statusOut), bytesOut };
    }

    public static void httpAbort(int reqId) {
        if (reqId <= 0) return;
        sAbortedHttpIds.put(reqId, Boolean.TRUE);
        HttpURLConnection conn = sHttpConns.remove(reqId);
        if (conn != null) {
            try { conn.disconnect(); } catch (Throwable ignored) {}
        }
    }

    public static void httpResetPool(boolean cancelInFlight) {
        if (!cancelInFlight) return;
        for (Integer k : sHttpConns.keySet()) {
            sAbortedHttpIds.put(k, Boolean.TRUE);
            HttpURLConnection c = sHttpConns.remove(k);
            if (c != null) {
                try { c.disconnect(); } catch (Throwable ignored) {}
            }
        }
    }

    private static final class StreamItem {
        final int rc;       // 1=chunk, -1=error/closed, -2=SSE non-2xx, -3=stream clean EOF, -401=CF, <=-100=stream HTTP err
        final byte[] data;

        StreamItem(int rc, byte[] data) {
            this.rc = rc;
            this.data = data;
        }
    }

    private static final class SseStream {
        final HttpURLConnection conn;
        final boolean isSse;
        final LinkedBlockingQueue<StreamItem> queue = new LinkedBlockingQueue<>(256);
        volatile InputStream is = null;
        volatile boolean closed = false;
        volatile boolean terminalEnqueued = false;

        SseStream(HttpURLConnection conn, boolean isSse) {
            this.conn = conn;
            this.isSse = isSse;
        }

        void enqueue(StreamItem item) {
            try {
                queue.put(item);
            } catch (InterruptedException ignored) {
                Thread.currentThread().interrupt();
            }
        }

        void enqueueTerminal(StreamItem item) {
            if (terminalEnqueued) return;
            terminalEnqueued = true;
            if (!queue.offer(item)) {
                try {
                    queue.put(item);
                } catch (InterruptedException ignored) {
                    Thread.currentThread().interrupt();
                }
            }
        }
    }

    private static long openStreamInternal(
        String method, String urlStr, String headersJson, byte[] bodyBytes, boolean isSse
    ) {
        if (urlStr == null || urlStr.isEmpty()) return 0;
        HttpURLConnection conn = null;
        try {
            conn = (HttpURLConnection) new URL(urlStr).openConnection();
            String effMethod = (method != null && !method.isEmpty()) ? method : (isSse ? "GET" : "POST");
            conn.setRequestMethod(effMethod);
            conn.setInstanceFollowRedirects(false);
            // Set timeouts strictly BEFORE connecting (OkHttp ignores post-connect setReadTimeout).
            conn.setConnectTimeout(15000);
            conn.setReadTimeout(0);
            applyHeaders(conn, headersJson);
            if (isSse && !hasHeaderIgnoreCase(headersJson, "Accept")) {
                conn.setRequestProperty("Accept", "text/event-stream");
            }
            if (!hasHeaderIgnoreCase(headersJson, "Cache-Control")) {
                conn.setRequestProperty("Cache-Control", "no-cache");
            }
            if (!hasHeaderIgnoreCase(headersJson, "Accept-Encoding")) {
                conn.setRequestProperty("Accept-Encoding", "identity");
            }

            SseStream stream = new SseStream(conn, isSse);
            long h = sHandleSeq.getAndIncrement();
            sSseStreams.put(h, stream);

            final HttpURLConnection fConn = conn;
            final byte[] fBody = bodyBytes;
            final String fMethod = effMethod;
            Thread reader = new Thread(() -> {
                try {
                    if (fBody != null && fBody.length > 0 && !"GET".equals(fMethod) && !"HEAD".equals(fMethod)) {
                        fConn.setDoOutput(true);
                        fConn.setFixedLengthStreamingMode(fBody.length);
                        try (OutputStream os = fConn.getOutputStream()) {
                            os.write(fBody);
                        }
                    }
                    int sc = fConn.getResponseCode();
                    String cfHeaderUrl = detectCfChallengeUrl(fConn, urlStr, sc, null);
                    String ct = fConn.getHeaderField("Content-Type");
                    boolean isHtmlAuth = (sc == 200 || sc == 401 || sc == 403)
                        && ct != null && ct.toLowerCase(Locale.US).contains("text/html");
                    if (cfHeaderUrl != null) {
                        stream.enqueueTerminal(new StreamItem(HTTP_STATUS_CF_CHALLENGE, cfHeaderUrl.getBytes(StandardCharsets.UTF_8)));
                        return;
                    }
                    if (isHtmlAuth) {
                        URL fu = fConn.getURL();
                        String uStr = fu != null ? fu.toString() : urlStr;
                        stream.enqueueTerminal(new StreamItem(HTTP_STATUS_CF_CHALLENGE, uStr.getBytes(StandardCharsets.UTF_8)));
                        return;
                    }
                    if (sc < 200 || sc >= 300) {
                        if (isSse) {
                            byte[] msg = ("SSE HTTP " + sc).getBytes(StandardCharsets.UTF_8);
                            stream.enqueueTerminal(new StreamItem(-2, msg));
                        } else {
                            InputStream es = fConn.getErrorStream();
                            byte[] errBody = es != null ? readAllBytes(es, 32768) : new byte[0];
                            if (bodyIsCfAccessHtml(errBody)) {
                                URL fu = fConn.getURL();
                                String uStr = fu != null ? fu.toString() : urlStr;
                                stream.enqueueTerminal(new StreamItem(HTTP_STATUS_CF_CHALLENGE, uStr.getBytes(StandardCharsets.UTF_8)));
                            } else {
                                stream.enqueueTerminal(new StreamItem(-sc, errBody));
                            }
                        }
                        return;
                    }

                    InputStream in = fConn.getInputStream();
                    stream.is = in;
                    byte[] buf = new byte[4096];
                    boolean sawValidChunk = false;
                    int n;
                    while (!stream.closed && (n = in.read(buf)) > 0) {
                        byte[] chunk = Arrays.copyOf(buf, n);
                        if (!sawValidChunk && bodyIsCfAccessHtml(chunk)) {
                            URL fu = fConn.getURL();
                            String uStr = fu != null ? fu.toString() : urlStr;
                            stream.enqueueTerminal(new StreamItem(HTTP_STATUS_CF_CHALLENGE, uStr.getBytes(StandardCharsets.UTF_8)));
                            return;
                        }
                        sawValidChunk = true;
                        stream.enqueue(new StreamItem(1, chunk));
                    }
                    if (!stream.closed) {
                        if (isSse) {
                            stream.enqueueTerminal(new StreamItem(-1, "sse closed".getBytes(StandardCharsets.UTF_8)));
                        } else {
                            stream.enqueueTerminal(new StreamItem(-3, new byte[0]));
                        }
                    }
                } catch (Throwable t) {
                    if (!stream.closed) {
                        String msg = t.getMessage() != null ? t.getMessage() : "sse closed";
                        stream.enqueueTerminal(new StreamItem(-1, msg.getBytes(StandardCharsets.UTF_8)));
                    }
                } finally {
                    try { if (stream.is != null) stream.is.close(); } catch (Throwable ignored) {}
                    try { fConn.disconnect(); } catch (Throwable ignored) {}
                }
            }, isSse ? ("loom-sse-" + h) : ("loom-stream-" + h));
            reader.setDaemon(true);
            reader.start();
            return h;
        } catch (Throwable t) {
            if (conn != null) {
                try { conn.disconnect(); } catch (Throwable ignored) {}
            }
            return 0;
        }
    }

    public static long sseOpen(String urlStr, String headersJson) {
        return openStreamInternal("GET", urlStr, headersJson, null, true);
    }

    public static long streamOpen(String method, String urlStr, String headersJson, byte[] body) {
        String m = (method != null && !method.isEmpty()) ? method : "POST";
        return openStreamInternal(m, urlStr, headersJson, body, false);
    }

    public static Object[] sseRead(long handle, int timeoutMs) {
        SseStream s = sSseStreams.get(handle);
        if (s == null || s.closed) return new Object[] { Integer.valueOf(-1), null };
        try {
            StreamItem item = (timeoutMs > 0)
                ? s.queue.poll(timeoutMs, TimeUnit.MILLISECONDS)
                : s.queue.poll();
            if (item == null) {
                if (s.closed) return new Object[] { Integer.valueOf(-1), null };
                return new Object[] { Integer.valueOf(0), null };
            }
            return new Object[] { Integer.valueOf(item.rc), item.data };
        } catch (InterruptedException ie) {
            Thread.currentThread().interrupt();
            return new Object[] { Integer.valueOf(0), null };
        } catch (Throwable t) {
            return new Object[] { Integer.valueOf(-1), null };
        }
    }

    public static void sseClose(long handle) {
        SseStream s = sSseStreams.remove(handle);
        if (s == null) return;
        s.closed = true;
        s.queue.clear();
        s.queue.offer(new StreamItem(-1, null));
        try { if (s.is != null) s.is.close(); } catch (Throwable ignored) {}
        try { s.conn.disconnect(); } catch (Throwable ignored) {}
    }

    // =========================================================================
    // RFC 6455 TLS WebSocket (Strict Hostname Verification + Per-Socket Locks + Reader Thread)
    // =========================================================================

    private static final class WsRxItem {
        final int rc;    // 1=frame, -1=error/eof
        final int kind;  // 1=text, 2=binary, 3=close
        final byte[] data;

        WsRxItem(int rc, int kind, byte[] data) {
            this.rc = rc;
            this.kind = kind;
            this.data = data;
        }
    }

    private static final class WsConn {
        final Socket sock;
        final BufferedInputStream in;
        final BufferedOutputStream out;
        final Object writeLock = new Object();
        final LinkedBlockingQueue<WsRxItem> rxQueue = new LinkedBlockingQueue<>(512);
        volatile boolean closed = false;
        volatile boolean eof = false;

        WsConn(Socket sock) throws IOException {
            this.sock = sock;
            this.in = new BufferedInputStream(sock.getInputStream(), 16384);
            this.out = new BufferedOutputStream(sock.getOutputStream(), 16384);
        }

        void enqueue(WsRxItem item) {
            try {
                rxQueue.put(item);
            } catch (InterruptedException ignored) {
                Thread.currentThread().interrupt();
            }
        }
    }

    private static boolean isLoopbackHost(String host) {
        if (host == null) return false;
        String h = host.toLowerCase(Locale.US);
        return "127.0.0.1".equals(h) || "localhost".equals(h) || "::1".equals(h) || "[::1]".equals(h);
    }

    private static void startWsReader(long handle, WsConn ws) {
        Thread reader = new Thread(() -> {
            ByteArrayOutputStream acc = null;
            int msgKind = 0;
            try {
                // Dedicated blocking reader eliminates mid-frame SocketTimeoutException RFC 6455 desync.
                ws.sock.setSoTimeout(0);
                while (!ws.closed) {
                    int b0 = ws.in.read();
                    if (b0 < 0) break;
                    int b1 = ws.in.read();
                    if (b1 < 0) break;
                    boolean fin = (b0 & 0x80) != 0;
                    int op = b0 & 0x0F;
                    boolean masked = (b1 & 0x80) != 0;
                    long plen = b1 & 0x7F;
                    if (plen == 126) {
                        byte[] ext = new byte[2];
                        readExact(ws.in, ext, 0, 2);
                        plen = ((ext[0] & 0xFF) << 8) | (ext[1] & 0xFF);
                    } else if (plen == 127) {
                        byte[] ext = new byte[8];
                        readExact(ws.in, ext, 0, 8);
                        plen = 0;
                        for (int i = 0; i < 8; i++) plen = (plen << 8) | (ext[i] & 0xFFL);
                    }
                    if (plen < 0 || plen > 33554432L) {
                        throw new IOException("ws frame too large");
                    }
                    byte[] mask = null;
                    if (masked) {
                        mask = new byte[4];
                        readExact(ws.in, mask, 0, 4);
                    }
                    byte[] body = new byte[(int) plen];
                    if (plen > 0) readExact(ws.in, body, 0, (int) plen);
                    if (masked && mask != null) {
                        for (int i = 0; i < body.length; i++) body[i] = (byte) (body[i] ^ mask[i & 3]);
                    }
                    if (op == 0x9) { // Ping -> Pong (per-socket writeLock)
                        try { wsWriteFrame(ws, 0xA, body); } catch (Throwable ignored) {}
                        continue;
                    }
                    if (op == 0xA) { // Pong
                        continue;
                    }
                    if (op == 0x8) { // Close
                        ws.enqueue(new WsRxItem(1, 3, body));
                        break;
                    }
                    if (op == 0x1 || op == 0x2) {
                        msgKind = (op == 0x1) ? 1 : 2;
                        if (fin && acc == null) {
                            ws.enqueue(new WsRxItem(1, msgKind, body));
                        } else {
                            acc = new ByteArrayOutputStream();
                            acc.write(body);
                            if (fin) {
                                ws.enqueue(new WsRxItem(1, msgKind, acc.toByteArray()));
                                acc = null;
                            }
                        }
                    } else if (op == 0x0 && acc != null) {
                        if (acc.size() + body.length > 33554432) {
                            throw new IOException("ws fragmented message too large");
                        }
                        acc.write(body);
                        if (fin) {
                            ws.enqueue(new WsRxItem(1, msgKind, acc.toByteArray()));
                            acc = null;
                        }
                    }
                }
                if (!ws.closed) {
                    ws.eof = true;
                    ws.enqueue(new WsRxItem(-1, 0, null));
                }
            } catch (Throwable t) {
                if (!ws.closed) {
                    ws.eof = true;
                    String msg = t.getMessage() != null ? t.getMessage() : "ws error";
                    ws.enqueue(new WsRxItem(-1, 0, msg.getBytes(StandardCharsets.UTF_8)));
                }
            } finally {
                try { ws.sock.close(); } catch (Throwable ignored) {}
            }
        }, "loom-ws-rx-" + handle);
        reader.setDaemon(true);
        reader.start();
    }

    public static Object[] wsOpen(String urlStr, int timeoutMs) {
        Socket sock = null;
        try {
            if (urlStr == null || urlStr.isEmpty()) throw new IOException("empty ws url");
            URI uri = URI.create(urlStr);
            String scheme = uri.getScheme() != null ? uri.getScheme().toLowerCase(Locale.US) : "";
            String host = uri.getHost();
            if (host == null || host.isEmpty()) throw new IOException("empty ws host");
            if (uri.getRawUserInfo() != null && !uri.getRawUserInfo().isEmpty()) {
                throw new IOException("ws url credentials disallowed");
            }
            boolean secure;
            if ("wss".equals(scheme)) {
                secure = true;
            } else if ("ws".equals(scheme) && isLoopbackHost(host)) {
                secure = false;
            } else {
                throw new IOException("cleartext non-loopback ws:// disallowed");
            }

            int port = uri.getPort() > 0 ? uri.getPort() : (secure ? 443 : 80);
            String path = uri.getRawPath();
            if (path == null || path.isEmpty()) path = "/";
            if (uri.getRawQuery() != null && !uri.getRawQuery().isEmpty()) {
                path = path + "?" + uri.getRawQuery();
            }
            int to = timeoutMs > 0 ? timeoutMs : 8000;
            Socket raw = new Socket();
            raw.connect(new InetSocketAddress(host, port), to);
            raw.setSoTimeout(to);
            if (secure) {
                SSLSocket ssl = (SSLSocket) ((SSLSocketFactory) SSLSocketFactory.getDefault())
                    .createSocket(raw, host, port, true);
                ssl.setSoTimeout(to);
                SSLParameters params = ssl.getSSLParameters();
                params.setEndpointIdentificationAlgorithm("HTTPS");
                ssl.setSSLParameters(params);
                ssl.startHandshake();
                if (!HttpsURLConnection.getDefaultHostnameVerifier().verify(host, ssl.getSession())) {
                    throw new SSLPeerUnverifiedException("TLS hostname verification failed for " + host);
                }
                sock = ssl;
            } else {
                sock = raw;
            }
            WsConn ws = new WsConn(sock);
            byte[] nonce = new byte[16];
            sRng.nextBytes(nonce);
            String key = Base64.encodeToString(nonce, Base64.NO_WRAP);
            String hostHdr = (port == (secure ? 443 : 80)) ? host : (host + ":" + port);
            String req = "GET " + path + " HTTP/1.1\r\n"
                + "Host: " + hostHdr + "\r\n"
                + "Upgrade: websocket\r\n"
                + "Connection: Upgrade\r\n"
                + "Sec-WebSocket-Key: " + key + "\r\n"
                + "Sec-WebSocket-Version: 13\r\n"
                + "User-Agent: LoomAndroid/1.0\r\n\r\n";
            ws.out.write(req.getBytes(StandardCharsets.US_ASCII));
            ws.out.flush();

            String statusLine = readHttpLine(ws.in);
            if (statusLine == null || !statusLine.contains(" 101 ")) {
                throw new IOException("ws upgrade rejected: " + (statusLine != null ? statusLine : "eof"));
            }
            String acceptGot = null;
            for (;;) {
                String line = readHttpLine(ws.in);
                if (line == null || line.isEmpty()) break;
                int colon = line.indexOf(':');
                if (colon > 0) {
                    String k = line.substring(0, colon).trim().toLowerCase(Locale.US);
                    if ("sec-websocket-accept".equals(k)) {
                        acceptGot = line.substring(colon + 1).trim();
                    }
                }
            }
            MessageDigest sha1 = MessageDigest.getInstance("SHA-1");
            String expect = Base64.encodeToString(
                sha1.digest((key + "258EAFA5-E914-47DA-95CA-C5AB0DC85B11").getBytes(StandardCharsets.US_ASCII)),
                Base64.NO_WRAP
            );
            if (acceptGot == null || !expect.equals(acceptGot)) {
                throw new IOException("ws accept mismatch");
            }
            long h = sHandleSeq.getAndIncrement();
            sWsConns.put(h, ws);
            startWsReader(h, ws);
            return new Object[] { Long.valueOf(h), null };
        } catch (Throwable t) {
            if (sock != null) {
                try { sock.close(); } catch (Throwable ignored) {}
            }
            String msg = t.getMessage() != null ? t.getMessage() : t.toString();
            return new Object[] { Long.valueOf(0L), msg.getBytes(StandardCharsets.UTF_8) };
        }
    }

    private static String readHttpLine(InputStream in) throws IOException {
        ByteArrayOutputStream baos = new ByteArrayOutputStream();
        for (;;) {
            int b = in.read();
            if (b < 0) return baos.size() == 0 ? null : baos.toString("US-ASCII");
            if (b == '\n') {
                byte[] arr = baos.toByteArray();
                int len = arr.length;
                if (len > 0 && arr[len - 1] == '\r') len--;
                return new String(arr, 0, len, StandardCharsets.US_ASCII);
            }
            baos.write(b);
            if (baos.size() > 16384) throw new IOException("ws header too long");
        }
    }

    private static void readExact(InputStream in, byte[] dst, int off, int len) throws IOException {
        int got = 0;
        while (got < len) {
            int n = in.read(dst, off + got, len - got);
            if (n < 0) throw new EOFException("ws eof");
            got += n;
        }
    }

    private static void wsWriteFrame(WsConn ws, int opcode, byte[] payload) throws IOException {
        synchronized (ws.writeLock) {
            if (ws.closed) throw new IOException("ws closed");
            byte[] data = payload != null ? payload : new byte[0];
            int len = data.length;
            ws.out.write(0x80 | (opcode & 0x0F));
            if (len <= 125) {
                ws.out.write(0x80 | len);
            } else if (len <= 65535) {
                ws.out.write(0x80 | 126);
                ws.out.write((len >>> 8) & 0xFF);
                ws.out.write(len & 0xFF);
            } else {
                ws.out.write(0x80 | 127);
                long l64 = len & 0xFFFFFFFFL;
                for (int i = 7; i >= 0; i--) ws.out.write((int) ((l64 >>> (i * 8)) & 0xFF));
            }
            byte[] mask = new byte[4];
            sRng.nextBytes(mask);
            ws.out.write(mask);
            byte[] masked = new byte[len];
            for (int i = 0; i < len; i++) {
                masked[i] = (byte) (data[i] ^ mask[i & 3]);
            }
            ws.out.write(masked);
            ws.out.flush();
        }
    }

    public static int wsSend(long handle, boolean isBinary, byte[] data) {
        WsConn ws = sWsConns.get(handle);
        if (ws == null || ws.closed) return -1;
        try {
            wsWriteFrame(ws, isBinary ? 0x2 : 0x1, data);
            return 0;
        } catch (Throwable t) {
            return -1;
        }
    }

    /**
     * Returns Object[3]: { rc (1=frame, 0=timeout, -1=error), kind (1=text, 2=binary, 3=close), byte[] payload }
     */
    public static Object[] wsRecv(long handle, int timeoutMs) {
        WsConn ws = sWsConns.get(handle);
        if (ws == null || ws.closed) {
            return new Object[] { Integer.valueOf(-1), Integer.valueOf(0), null };
        }
        try {
            WsRxItem item = (timeoutMs > 0)
                ? ws.rxQueue.poll(timeoutMs, TimeUnit.MILLISECONDS)
                : ws.rxQueue.poll();
            if (item == null) {
                if (ws.closed || ws.eof) {
                    return new Object[] { Integer.valueOf(-1), Integer.valueOf(0), null };
                }
                return new Object[] { Integer.valueOf(0), Integer.valueOf(0), null };
            }
            return new Object[] { Integer.valueOf(item.rc), Integer.valueOf(item.kind), item.data };
        } catch (InterruptedException ie) {
            Thread.currentThread().interrupt();
            return new Object[] { Integer.valueOf(0), Integer.valueOf(0), null };
        } catch (Throwable t) {
            String msg = t.getMessage() != null ? t.getMessage() : "ws error";
            return new Object[] { Integer.valueOf(-1), Integer.valueOf(0), msg.getBytes(StandardCharsets.UTF_8) };
        }
    }

    public static void wsClose(long handle) {
        WsConn ws = sWsConns.remove(handle);
        if (ws == null) return;
        ws.closed = true;
        // Close socket immediately (never block on wsWriteFrame or a stalled TCP send buffer).
        try { ws.sock.close(); } catch (Throwable ignored) {}
        ws.rxQueue.clear();
        ws.rxQueue.offer(new WsRxItem(-1, 0, null));
    }

    // =========================================================================
    // Network Path Monitor (`ConnectivityManager`)
    // =========================================================================

    private static void probeNetworkLocked(Context ctx) {
        boolean sat = false;
        String kind = "other";
        String sig = "none";
        boolean expensive = false;
        try {
            ConnectivityManager cm = ctx != null
                ? (ConnectivityManager) ctx.getApplicationContext().getSystemService(Context.CONNECTIVITY_SERVICE)
                : null;
            if (cm != null) {
                Network active = cm.getActiveNetwork();
                NetworkCapabilities nc = active != null ? cm.getNetworkCapabilities(active) : null;
                if (nc != null && nc.hasCapability(NetworkCapabilities.NET_CAPABILITY_INTERNET)) {
                    sat = true;
                    if (nc.hasTransport(NetworkCapabilities.TRANSPORT_WIFI)) kind = "wifi";
                    else if (nc.hasTransport(NetworkCapabilities.TRANSPORT_CELLULAR)) kind = "cellular";
                    else if (nc.hasTransport(NetworkCapabilities.TRANSPORT_ETHERNET)) kind = "wired";
                    else kind = "other";
                    expensive = !nc.hasCapability(NetworkCapabilities.NET_CAPABILITY_NOT_METERED);
                    sig = "net" + active.toString() + "-" + kind;
                }
            }
        } catch (Throwable ignored) {
            sat = true;
            kind = "wifi";
            sig = "fallback";
        }
        sNetGen++;
        sNetSnap = "{\"generation\":" + sNetGen
            + ",\"satisfied\":" + sat
            + ",\"interfaceKind\":\"" + kind + "\""
            + ",\"interfaceSig\":\"" + sig + "\""
            + ",\"isExpensive\":" + expensive
            + ",\"isConstrained\":false}";
        sNetLock.notifyAll();
    }

    public static int netStart(Context ctx) {
        synchronized (sNetLock) {
            if (sNetGen == 0) probeNetworkLocked(ctx);
            if (sNetCb == null && ctx != null) {
                try {
                    final Context appCtx = ctx.getApplicationContext();
                    ConnectivityManager cm = (ConnectivityManager) appCtx.getSystemService(Context.CONNECTIVITY_SERVICE);
                    if (cm != null) {
                        sNetCm = cm;
                        sNetCb = new ConnectivityManager.NetworkCallback() {
                            @Override
                            public void onAvailable(Network network) {
                                synchronized (sNetLock) { probeNetworkLocked(appCtx); }
                            }
                            @Override
                            public void onLost(Network network) {
                                synchronized (sNetLock) { probeNetworkLocked(appCtx); }
                            }
                            @Override
                            public void onCapabilitiesChanged(Network network, NetworkCapabilities caps) {
                                synchronized (sNetLock) { probeNetworkLocked(appCtx); }
                            }
                        };
                        cm.registerDefaultNetworkCallback(sNetCb);
                    }
                } catch (Throwable ignored) {}
            }
        }
        return 0;
    }

    public static int netRefresh(Context ctx) {
        synchronized (sNetLock) {
            probeNetworkLocked(ctx);
        }
        return 0;
    }

    public static void netStop() {
        synchronized (sNetLock) {
            if (sNetCm != null && sNetCb != null) {
                try { sNetCm.unregisterNetworkCallback(sNetCb); } catch (Throwable ignored) {}
            }
            sNetCb = null;
            sNetCm = null;
            sNetLock.notifyAll();
        }
    }

    public static String netSnapshot() {
        synchronized (sNetLock) {
            return sNetSnap;
        }
    }

    public static int netWait(long lastGen, int timeoutMs) {
        synchronized (sNetLock) {
            if (sNetGen > lastGen) return 1;
            if (timeoutMs > 0) {
                try { sNetLock.wait(timeoutMs); } catch (InterruptedException ignored) {}
            }
            return sNetGen > lastGen ? 1 : 0;
        }
    }

    // =========================================================================
    // Font Download Helper
    // =========================================================================

    public static int downloadToFile(String urlStr, String tmpPath) {
        HttpURLConnection conn = null;
        try {
            conn = (HttpURLConnection) new URL(urlStr).openConnection();
            conn.setRequestMethod("GET");
            conn.setConnectTimeout(15000);
            conn.setReadTimeout(60000);
            if (conn.getResponseCode() != 200) return -1;
            File f = new File(tmpPath);
            File parent = f.getParentFile();
            if (parent != null) parent.mkdirs();
            try (InputStream is = conn.getInputStream(); FileOutputStream fos = new FileOutputStream(f)) {
                byte[] buf = new byte[32768];
                int n;
                while ((n = is.read(buf)) > 0) fos.write(buf, 0, n);
            }
            return 0;
        } catch (Throwable t) {
            try { new File(tmpPath).delete(); } catch (Throwable ignored) {}
            return -1;
        } finally {
            if (conn != null) {
                try { conn.disconnect(); } catch (Throwable ignored) {}
            }
        }
    }
}
