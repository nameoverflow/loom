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
import java.net.SocketTimeoutException;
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
import java.util.concurrent.atomic.AtomicInteger;
import java.util.concurrent.atomic.AtomicLong;

import javax.crypto.Cipher;
import javax.crypto.KeyGenerator;
import javax.crypto.SecretKey;
import javax.crypto.spec.GCMParameterSpec;
import javax.net.ssl.SSLSocket;
import javax.net.ssl.SSLSocketFactory;

/**
 * Thin Android platform IO adapter for Loom (`android/native/loom_android_helper.c`).
 * Exposes SharedPreferences, Android Keystore AES-256-GCM secret storage, Custom Tabs OAuth,
 * redirect-safe HttpURLConnection HTTP/SSE, RFC 6455 TLS WebSocket, and ConnectivityManager.
 * Zero business, protocol, gesture, or UI logic.
 */
public final class LoomAndroidBridge {
    private static final String PREFS_NAME = "dev.loomd.app.prefs";
    private static final String SECRETS_NAME = "dev.loomd.app.secrets";
    private static final String KEYSTORE_PROVIDER = "AndroidKeyStore";
    private static final String KEY_ALIAS = "dev.loomd.app.vault.aes256gcm.v1";

    private static final ConcurrentHashMap<Integer, HttpURLConnection> sHttpConns = new ConcurrentHashMap<>();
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
    // Redirect-Safe HTTP & Streaming SSE (`cf_auth.sdr`)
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

    private static byte[] readAllBytes(InputStream is) throws IOException {
        ByteArrayOutputStream out = new ByteArrayOutputStream();
        byte[] buf = new byte[8192];
        int n;
        while ((n = is.read(buf)) > 0) out.write(buf, 0, n);
        return out.toByteArray();
    }

    public static Object[] httpRequest(
        int reqId, String method, String urlStr, String headersJson,
        byte[] body, String filePath, long fileOffset, int fileLen, int timeoutMs
    ) {
        int statusOut = -1;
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
            if (reqId > 0) sHttpConns.put(reqId, conn);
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
            if (sc == 301 || sc == 302 || sc == 303 || sc == 307 || sc == 308) {
                String loc = conn.getHeaderField("Location");
                statusOut = -401;
                bytesOut = loc != null ? loc.getBytes(StandardCharsets.UTF_8) : new byte[0];
            } else {
                statusOut = sc;
                InputStream is = sc >= 400 ? conn.getErrorStream() : conn.getInputStream();
                bytesOut = is != null ? readAllBytes(is) : new byte[0];
            }
        } catch (Throwable t) {
            statusOut = -1;
            String msg = t.getMessage() != null ? t.getMessage() : t.toString();
            bytesOut = msg.getBytes(StandardCharsets.UTF_8);
        } finally {
            if (reqId > 0) sHttpConns.remove(reqId, conn);
            if (conn != null) {
                try { conn.disconnect(); } catch (Throwable ignored) {}
            }
        }
        return new Object[] { Integer.valueOf(statusOut), bytesOut };
    }

    public static void httpAbort(int reqId) {
        HttpURLConnection conn = sHttpConns.remove(reqId);
        if (conn != null) {
            try { conn.disconnect(); } catch (Throwable ignored) {}
        }
    }

    public static void httpResetPool(boolean cancelInFlight) {
        if (!cancelInFlight) return;
        for (Integer k : sHttpConns.keySet()) {
            HttpURLConnection c = sHttpConns.remove(k);
            if (c != null) {
                try { c.disconnect(); } catch (Throwable ignored) {}
            }
        }
    }

    private static final class SseStream {
        final HttpURLConnection conn;
        final InputStream is;
        final int status;
        final String redirectLoc;
        volatile boolean closed = false;

        SseStream(HttpURLConnection conn, InputStream is, int status, String redirectLoc) {
            this.conn = conn;
            this.is = is;
            this.status = status;
            this.redirectLoc = redirectLoc;
        }
    }

    public static long sseOpen(String urlStr, String headersJson) {
        try {
            HttpURLConnection conn = (HttpURLConnection) new URL(urlStr).openConnection();
            conn.setRequestMethod("GET");
            conn.setInstanceFollowRedirects(false);
            conn.setRequestProperty("Accept", "text/event-stream");
            conn.setConnectTimeout(15000);
            conn.setReadTimeout(1000);
            applyHeaders(conn, headersJson);
            int sc = conn.getResponseCode();
            String loc = conn.getHeaderField("Location");
            InputStream is = (sc >= 200 && sc < 300) ? conn.getInputStream() : null;
            long h = sHandleSeq.getAndIncrement();
            sSseStreams.put(h, new SseStream(conn, is, sc, loc));
            return h;
        } catch (Throwable t) {
            return 0;
        }
    }

    public static Object[] sseRead(long handle, int timeoutMs) {
        SseStream s = sSseStreams.get(handle);
        if (s == null || s.closed) return new Object[] { Integer.valueOf(-1), null };
        if (s.status == 301 || s.status == 302 || s.status == 303 || s.status == 307 || s.status == 308) {
            byte[] loc = s.redirectLoc != null ? s.redirectLoc.getBytes(StandardCharsets.UTF_8) : new byte[0];
            return new Object[] { Integer.valueOf(-401), loc };
        }
        if (s.status < 200 || s.status >= 300 || s.is == null) {
            byte[] msg = ("SSE HTTP " + s.status).getBytes(StandardCharsets.UTF_8);
            return new Object[] { Integer.valueOf(-2), msg };
        }
        try {
            if (timeoutMs > 0) s.conn.setReadTimeout(timeoutMs);
            byte[] buf = new byte[4096];
            int n = s.is.read(buf);
            if (n < 0) return new Object[] { Integer.valueOf(-1), null };
            if (n == 0) return new Object[] { Integer.valueOf(0), null };
            return new Object[] { Integer.valueOf(1), Arrays.copyOf(buf, n) };
        } catch (SocketTimeoutException te) {
            return new Object[] { Integer.valueOf(0), null };
        } catch (Throwable t) {
            return new Object[] { Integer.valueOf(-1), null };
        }
    }

    public static void sseClose(long handle) {
        SseStream s = sSseStreams.remove(handle);
        if (s == null) return;
        s.closed = true;
        try { if (s.is != null) s.is.close(); } catch (Throwable ignored) {}
        try { s.conn.disconnect(); } catch (Throwable ignored) {}
    }

    // =========================================================================
    // RFC 6455 TLS/Plain WebSocket over Android System SSLSocketFactory
    // =========================================================================

    private static final class WsConn {
        final Socket sock;
        final BufferedInputStream in;
        final BufferedOutputStream out;
        volatile boolean closed = false;

        WsConn(Socket sock) throws IOException {
            this.sock = sock;
            this.in = new BufferedInputStream(sock.getInputStream(), 16384);
            this.out = new BufferedOutputStream(sock.getOutputStream(), 16384);
        }
    }

    public static Object[] wsOpen(String urlStr, int timeoutMs) {
        Socket sock = null;
        try {
            URI uri = URI.create(urlStr);
            String scheme = uri.getScheme() != null ? uri.getScheme().toLowerCase(Locale.US) : "wss";
            boolean secure = "wss".equals(scheme) || "https".equals(scheme);
            String host = uri.getHost();
            if (host == null || host.isEmpty()) throw new IOException("empty ws host");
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
                ssl.startHandshake();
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
        int prev = -1;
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
            prev = b;
            if (baos.size() > 16384) throw new IOException("ws header too long");
            if (prev < -1) break;
        }
        return null;
    }

    private static void readExact(InputStream in, byte[] dst, int off, int len) throws IOException {
        int got = 0;
        while (got < len) {
            int n = in.read(dst, off + got, len - got);
            if (n < 0) throw new EOFException("ws eof");
            got += n;
        }
    }

    private static synchronized void wsWriteFrame(WsConn ws, int opcode, byte[] payload) throws IOException {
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
            ws.sock.setSoTimeout(timeoutMs > 0 ? timeoutMs : 8000);
            ByteArrayOutputStream acc = null;
            int msgKind = 0;
            for (;;) {
                int b0 = ws.in.read();
                if (b0 < 0) return new Object[] { Integer.valueOf(-1), Integer.valueOf(0), null };
                int b1 = ws.in.read();
                if (b1 < 0) return new Object[] { Integer.valueOf(-1), Integer.valueOf(0), null };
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
                    return new Object[] { Integer.valueOf(-1), Integer.valueOf(0), null };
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
                if (op == 0x9) { // Ping -> Pong
                    try { wsWriteFrame(ws, 0xA, body); } catch (Throwable ignored) {}
                    continue;
                }
                if (op == 0xA) { // Pong
                    continue;
                }
                if (op == 0x8) { // Close
                    return new Object[] { Integer.valueOf(1), Integer.valueOf(3), body };
                }
                if (op == 0x1 || op == 0x2) {
                    msgKind = (op == 0x1) ? 1 : 2;
                    if (fin && acc == null) {
                        return new Object[] { Integer.valueOf(1), Integer.valueOf(msgKind), body };
                    }
                    acc = new ByteArrayOutputStream();
                    acc.write(body);
                } else if (op == 0x0 && acc != null) {
                    acc.write(body);
                }
                if (fin && acc != null) {
                    return new Object[] { Integer.valueOf(1), Integer.valueOf(msgKind), acc.toByteArray() };
                }
            }
        } catch (SocketTimeoutException te) {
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
        try { wsWriteFrame(ws, 0x8, new byte[0]); } catch (Throwable ignored) {}
        try { ws.sock.close(); } catch (Throwable ignored) {}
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
