package dev.loomd.app;

import android.app.Activity;
import android.app.Application;
import android.content.ClipData;
import android.content.ClipboardManager;
import android.content.ContentResolver;
import android.content.ContentValues;
import android.content.Context;
import android.content.Intent;
import android.content.SharedPreferences;
import android.net.ConnectivityManager;
import android.net.Network;
import android.net.NetworkCapabilities;
import android.net.Uri;
import android.os.Build;
import android.os.Bundle;
import android.os.Environment;
import android.os.Handler;
import android.os.Looper;
import android.provider.MediaStore;
import android.security.keystore.KeyGenParameterSpec;
import android.security.keystore.KeyPermanentlyInvalidatedException;
import android.security.keystore.KeyProperties;
import android.util.Base64;

import org.sidralang.carafe.CarafeFileProvider;
import org.sidralang.carafe.CarafeNative;

import java.io.File;
import java.io.FileInputStream;
import java.io.FileOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.nio.charset.StandardCharsets;
import java.security.InvalidKeyException;
import java.security.KeyStore;
import java.security.KeyStoreException;
import java.security.UnrecoverableKeyException;
import java.util.Locale;
import java.util.TimeZone;
import java.util.concurrent.atomic.AtomicBoolean;

import javax.crypto.AEADBadTagException;
import javax.crypto.Cipher;
import javax.crypto.KeyGenerator;
import javax.crypto.SecretKey;
import javax.crypto.spec.GCMParameterSpec;

/**
 * Minimal Android OS-SDK-only adapter for Loom (`android/native/loom_android_helper.c`).
 *
 * Strictly exposes capabilities that ONLY Android OS SDKs can provide:
 * - SharedPreferences, Locale & TimeZone
 * - AndroidKeyStore AES-256-GCM secret storage (device keys + CF Access cookies)
 * - Chrome Custom Tabs OAuth + resume-cancel recovery
 * - In-process video player launch (`LoomVideoActivity`), ShareSheet (`CarafeFileProvider`),
 *   gallery save (`MediaStore`), and image clipboard (`ClipboardManager`)
 * - ConnectivityManager network path change monitor
 *
 * Zero HTTP, zero WebSocket, zero SSE, zero protocol/retry/caching/UI logic
 * (all networking and protocol logic lives in pure Sidra: `net.tls` + `transport.pure_http`).
 */
public final class LoomAndroidBridge {
    private static final String PREFS_NAME = "dev.loomd.app.prefs";
    private static final String SECRETS_NAME = "dev.loomd.app.secrets";
    private static final String KEYSTORE_PROVIDER = "AndroidKeyStore";
    private static final String KEY_ALIAS = "dev.loomd.app.vault.aes256gcm.v1";

    private static final Object sKeystoreLock = new Object();
    private static final Object sOAuthLock = new Object();
    private static final Handler sMainHandler = new Handler(Looper.getMainLooper());
    private static boolean sOAuthLifecycleRegistered = false;
    private static volatile boolean sOAuthInFlight = false;
    private static volatile boolean sOAuthSawPause = false;
    private static volatile Intent sIntentBeforeOAuth = null;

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

    private static void ensureOAuthLifecycleObserver(Activity act) {
        synchronized (sOAuthLock) {
            if (sOAuthLifecycleRegistered || act == null) return;
            Application app = act.getApplication();
            if (app == null) return;
            sOAuthLifecycleRegistered = true;
            app.registerActivityLifecycleCallbacks(new Application.ActivityLifecycleCallbacks() {
                @Override public void onActivityCreated(Activity activity, Bundle savedInstanceState) {}
                @Override public void onActivityStarted(Activity activity) {}

                @Override
                public void onActivityPaused(Activity activity) {
                    if (sOAuthInFlight && activity != null
                        && "org.sidralang.carafe.CarafeActivity".equals(activity.getClass().getName())) {
                        sOAuthSawPause = true;
                    }
                }

                @Override
                public void onActivityResumed(Activity activity) {
                    if (!sOAuthInFlight || activity == null
                        || !"org.sidralang.carafe.CarafeActivity".equals(activity.getClass().getName())) {
                        return;
                    }
                    Intent curIntent = activity.getIntent();
                    if (curIntent != sIntentBeforeOAuth && isOAuthCallbackIntent(curIntent)) {
                        sOAuthInFlight = false;
                        sOAuthSawPause = false;
                        sIntentBeforeOAuth = null;
                        return;
                    }
                    if (!sOAuthSawPause) return;
                    sMainHandler.postDelayed(() -> {
                        if (!sOAuthInFlight) return;
                        Intent latest = activity.getIntent();
                        if (latest != sIntentBeforeOAuth && isOAuthCallbackIntent(latest)) {
                            sOAuthInFlight = false;
                            sOAuthSawPause = false;
                            sIntentBeforeOAuth = null;
                            return;
                        }
                        sOAuthInFlight = false;
                        sOAuthSawPause = false;
                        sIntentBeforeOAuth = null;
                        CarafeNative.nativeOnOpenUrl("loom://auth/callback#cloud_error=cancelled");
                    }, 250L);
                }

                @Override public void onActivityStopped(Activity activity) {}
                @Override public void onActivitySaveInstanceState(Activity activity, Bundle outState) {}
                @Override public void onActivityDestroyed(Activity activity) {}
            });
        }
    }

    private static boolean isOAuthCallbackIntent(Intent intent) {
        if (intent == null || !Intent.ACTION_VIEW.equals(intent.getAction())) return false;
        Uri data = intent.getData();
        return data != null && data.toString().startsWith("loom://auth/callback");
    }

    public static int openOAuthUrl(Activity act, String url) {
        if (act == null || url == null || url.isEmpty()) return -1;
        ensureOAuthLifecycleObserver(act);
        sIntentBeforeOAuth = act.getIntent();
        sOAuthInFlight = true;
        sOAuthSawPause = false;
        act.runOnUiThread(() -> {
            try {
                Intent intent = new Intent(Intent.ACTION_VIEW, Uri.parse(url));
                // Request Chrome Custom Tabs UI when available (zero AndroidX dependency).
                Bundle extras = new Bundle();
                extras.putBinder("android.support.customtabs.extra.SESSION", null);
                intent.putExtras(extras);
                intent.putExtra("android.support.customtabs.extra.TOOLBAR_COLOR", 0xFF18181B);
                act.startActivity(intent);
            } catch (Throwable ignored) {
                sOAuthInFlight = false;
                sOAuthSawPause = false;
                CarafeNative.nativeOnOpenUrl("loom://auth/callback#cloud_error=cancelled");
            }
        });
        return 0;
    }

    // =========================================================================
    // Native Media Actions (Video Activity, ShareSheet, MediaStore, Image Clipboard)
    // =========================================================================

    private static File ensureProviderAccessibleFile(Context appCtx, File src, String prefix) throws IOException {
        File cacheDir = appCtx.getCacheDir().getCanonicalFile();
        File filesDir = appCtx.getFilesDir().getCanonicalFile();
        File canonical = src.getCanonicalFile();
        String p = canonical.getPath();
        if (p.startsWith(cacheDir.getPath() + "/") || p.startsWith(filesDir.getPath() + "/")) {
            return canonical;
        }
        File exportDir = new File(cacheDir, "CarafeExports");
        exportDir.mkdirs();
        File dst = new File(exportDir, prefix + "_" + System.currentTimeMillis() + "_" + src.getName());
        copyFileBytes(canonical, dst);
        return dst;
    }

    private static void copyFileBytes(File src, File dst) throws IOException {
        try (FileInputStream fis = new FileInputStream(src); FileOutputStream fos = new FileOutputStream(dst)) {
            byte[] buf = new byte[32768];
            int n;
            while ((n = fis.read(buf)) > 0) fos.write(buf, 0, n);
        }
    }

    public static String playVideo(Activity act, Context ctx, String pathOrUrl, String title, String cleanupDir) {
        if (ctx == null || pathOrUrl == null || pathOrUrl.trim().isEmpty()) {
            return "invalid_video_target";
        }
        String target = pathOrUrl.trim();
        Context appCtx = ctx.getApplicationContext();
        if (!target.startsWith("http://127.0.0.1:") && !target.startsWith("http://localhost:")) {
            File f = new File(target);
            if (!f.exists() || !f.isFile() || f.length() <= 0) {
                return "video_file_missing";
            }
            try {
                target = ensureProviderAccessibleFile(appCtx, f, "video").getAbsolutePath();
            } catch (Throwable t) {
                return t.getMessage() != null ? t.getMessage() : "video_stage_failed";
            }
        }
        final String fTarget = target;
        final String fTitle = title != null ? title : "";
        final String fCleanup = cleanupDir != null ? cleanupDir : "";
        try {
            Intent intent = new Intent(appCtx, LoomVideoActivity.class);
            intent.putExtra(LoomVideoActivity.EXTRA_MEDIA_TARGET, fTarget);
            intent.putExtra(LoomVideoActivity.EXTRA_TITLE, fTitle);
            intent.putExtra(LoomVideoActivity.EXTRA_CLEANUP_DIR, fCleanup);
            if (act != null && !act.isFinishing()) {
                act.runOnUiThread(() -> {
                    try { act.startActivity(intent); } catch (Throwable ignored) {}
                });
            } else {
                intent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
                appCtx.startActivity(intent);
            }
            return null;
        } catch (Throwable t) {
            return t.getMessage() != null ? t.getMessage() : "video_launch_failed";
        }
    }

    public static String shareFile(Activity act, Context ctx, String filePath, String title, String cleanupDir) {
        if (ctx == null || filePath == null || filePath.trim().isEmpty()) {
            return "invalid_file";
        }
        Context appCtx = ctx.getApplicationContext();
        File src = new File(filePath.trim());
        if (!src.exists() || !src.isFile() || src.length() <= 0) {
            return "file_missing";
        }
        try {
            File shareable = ensureProviderAccessibleFile(appCtx, src, "share");
            String authority = appCtx.getPackageName() + ".fileprovider";
            Uri contentUri = CarafeFileProvider.getUriForFile(appCtx, authority, shareable);
            String mime = CarafeFileProvider.guessMimeType(shareable);

            Intent send = new Intent(Intent.ACTION_SEND);
            send.setType(mime);
            send.putExtra(Intent.EXTRA_STREAM, contentUri);
            if (title != null && !title.isEmpty()) {
                send.putExtra(Intent.EXTRA_SUBJECT, title);
                send.putExtra(Intent.EXTRA_TITLE, title);
            }
            send.setClipData(ClipData.newRawUri(title != null ? title : shareable.getName(), contentUri));
            send.addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION);

            Intent chooser = Intent.createChooser(send, (title != null && !title.isEmpty()) ? title : shareable.getName());
            chooser.addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION);

            if (act != null && !act.isFinishing()) {
                act.runOnUiThread(() -> {
                    try { act.startActivity(chooser); } catch (Throwable ignored) {}
                });
            } else {
                chooser.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
                appCtx.startActivity(chooser);
            }
            return null;
        } catch (Throwable t) {
            return t.getMessage() != null ? t.getMessage() : "share_failed";
        }
    }

    public static String saveImageToPhotos(Context ctx, String filePath) {
        if (ctx == null || filePath == null || filePath.trim().isEmpty()) {
            return "invalid_file";
        }
        File src = new File(filePath.trim());
        if (!src.exists() || !src.isFile() || src.length() <= 0) {
            return "file_missing";
        }
        Context appCtx = ctx.getApplicationContext();
        ContentResolver cr = appCtx.getContentResolver();
        String mime = CarafeFileProvider.guessMimeType(src);
        if (!mime.startsWith("image/")) mime = "image/png";
        String displayName = src.getName();
        if (displayName.isEmpty()) displayName = "loom-image-" + System.currentTimeMillis() + ".png";

        Uri inserted = null;
        try {
            ContentValues values = new ContentValues();
            values.put(MediaStore.Images.Media.DISPLAY_NAME, displayName);
            values.put(MediaStore.Images.Media.MIME_TYPE, mime);
            if (Build.VERSION.SDK_INT >= 29) {
                values.put(MediaStore.Images.Media.RELATIVE_PATH, Environment.DIRECTORY_PICTURES + "/Loom");
                values.put(MediaStore.Images.Media.IS_PENDING, 1);
            }
            Uri collection = Build.VERSION.SDK_INT >= 29
                ? MediaStore.Images.Media.getContentUri(MediaStore.VOLUME_EXTERNAL_PRIMARY)
                : MediaStore.Images.Media.EXTERNAL_CONTENT_URI;
            inserted = cr.insert(collection, values);
            if (inserted == null) return "mediastore_insert_failed";
            try (InputStream is = new FileInputStream(src); OutputStream os = cr.openOutputStream(inserted)) {
                if (os == null) throw new IOException("cannot open mediastore output stream");
                byte[] buf = new byte[32768];
                int n;
                while ((n = is.read(buf)) > 0) os.write(buf, 0, n);
            }
            if (Build.VERSION.SDK_INT >= 29) {
                ContentValues done = new ContentValues();
                done.put(MediaStore.Images.Media.IS_PENDING, 0);
                cr.update(inserted, done, null, null);
            }
            return null;
        } catch (Throwable t) {
            if (inserted != null) {
                try { cr.delete(inserted, null, null); } catch (Throwable ignored) {}
            }
            return t.getMessage() != null ? t.getMessage() : "save_failed";
        }
    }

    public static String copyImageToPasteboard(Context ctx, String filePath) {
        if (ctx == null || filePath == null || filePath.trim().isEmpty()) {
            return "invalid_file";
        }
        File src = new File(filePath.trim());
        if (!src.exists() || !src.isFile() || src.length() <= 0) {
            return "file_missing";
        }
        try {
            Context appCtx = ctx.getApplicationContext();
            File clipDir = new File(appCtx.getCacheDir(), "CarafeExports");
            clipDir.mkdirs();
            long cutoff = System.currentTimeMillis() - 3600_000L;
            File[] existing = clipDir.listFiles();
            if (existing != null) {
                for (File f : existing) {
                    if (f.isFile() && f.getName().startsWith("clip_") && f.lastModified() < cutoff) {
                        f.delete();
                    }
                }
            }
            File dst = new File(clipDir, "clip_" + System.currentTimeMillis() + "_" + src.getName());
            copyFileBytes(src, dst);
            String authority = appCtx.getPackageName() + ".fileprovider";
            Uri uri = CarafeFileProvider.getUriForFile(appCtx, authority, dst);
            AtomicBoolean ok = new AtomicBoolean(false);
            Runnable copyTask = () -> {
                ClipboardManager cm = (ClipboardManager) appCtx.getSystemService(Context.CLIPBOARD_SERVICE);
                if (cm != null) {
                    cm.setPrimaryClip(ClipData.newUri(appCtx.getContentResolver(), "Loom Image", uri));
                    ok.set(true);
                }
            };
            if (Looper.myLooper() == Looper.getMainLooper()) {
                copyTask.run();
            } else {
                Object latch = new Object();
                AtomicBoolean done = new AtomicBoolean(false);
                sMainHandler.post(() -> {
                    try { copyTask.run(); } finally {
                        synchronized (latch) {
                            done.set(true);
                            latch.notifyAll();
                        }
                    }
                });
                synchronized (latch) {
                    if (!done.get()) {
                        try { latch.wait(3000L); } catch (InterruptedException ignored) { Thread.currentThread().interrupt(); }
                    }
                }
            }
            return ok.get() ? null : "clipboard_unavailable";
        } catch (Throwable t) {
            return t.getMessage() != null ? t.getMessage() : "copy_image_failed";
        }
    }

    // =========================================================================
    // Encrypted Secret Storage (AndroidKeyStore AES-256-GCM + Lock + Self-Heal)
    // =========================================================================

    private static void deleteKeyAliasLocked() {
        try {
            KeyStore ks = KeyStore.getInstance(KEYSTORE_PROVIDER);
            ks.load(null);
            if (ks.containsAlias(KEY_ALIAS)) ks.deleteEntry(KEY_ALIAS);
        } catch (Throwable ignored) {}
    }

    private static SecretKey getOrCreateKeyLocked() throws Exception {
        KeyStore ks = KeyStore.getInstance(KEYSTORE_PROVIDER);
        ks.load(null);
        if (ks.containsAlias(KEY_ALIAS)) {
            try {
                KeyStore.Entry entry = ks.getEntry(KEY_ALIAS, null);
                if (entry instanceof KeyStore.SecretKeyEntry) {
                    SecretKey sk = ((KeyStore.SecretKeyEntry) entry).getSecretKey();
                    if (sk != null) return sk;
                }
            } catch (Throwable ignored) {}
            try { ks.deleteEntry(KEY_ALIAS); } catch (Throwable ignored) {}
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

    private static boolean isKeyInvalidationError(Throwable t) {
        for (Throwable cur = t; cur != null; cur = cur.getCause()) {
            if (cur instanceof KeyPermanentlyInvalidatedException
                || cur instanceof InvalidKeyException
                || cur instanceof UnrecoverableKeyException
                || cur instanceof KeyStoreException) {
                return true;
            }
        }
        return false;
    }

    public static int secretSave(Context ctx, String kind, String key, String val) {
        if (ctx == null || key == null || key.isEmpty() || val == null) return -1;
        synchronized (sKeystoreLock) {
            for (int attempt = 0; attempt < 2; attempt++) {
                try {
                    SecretKey sk = getOrCreateKeyLocked();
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
                    if (attempt == 0 && isKeyInvalidationError(t)) {
                        deleteKeyAliasLocked();
                        continue;
                    }
                    return -1;
                }
            }
            return -1;
        }
    }

    public static String secretRead(Context ctx, String kind, String key) {
        if (ctx == null || key == null || key.isEmpty()) return null;
        synchronized (sKeystoreLock) {
            SharedPreferences sp = ctx.getApplicationContext().getSharedPreferences(SECRETS_NAME, Context.MODE_PRIVATE);
            String fullKey = secretKeyName(kind, key);
            try {
                String raw = sp.getString(fullKey, null);
                if (raw == null || !raw.startsWith("v1:")) return null;
                byte[] blob = Base64.decode(raw.substring(3), Base64.NO_WRAP);
                if (blob.length < 2) return null;
                int ivLen = blob[0] & 0xFF;
                if (ivLen <= 0 || 1 + ivLen >= blob.length) return null;
                SecretKey sk = getOrCreateKeyLocked();
                Cipher c = Cipher.getInstance("AES/GCM/NoPadding");
                c.init(Cipher.DECRYPT_MODE, sk, new GCMParameterSpec(128, blob, 1, ivLen));
                byte[] pt = c.doFinal(blob, 1 + ivLen, blob.length - 1 - ivLen);
                return new String(pt, StandardCharsets.UTF_8);
            } catch (Throwable t) {
                if (isKeyInvalidationError(t)) {
                    deleteKeyAliasLocked();
                    sp.edit().clear().commit();
                } else if (t instanceof AEADBadTagException || t instanceof IllegalArgumentException) {
                    sp.edit().remove(fullKey).commit();
                }
                return null;
            }
        }
    }

    public static int secretDelete(Context ctx, String kind, String key) {
        if (ctx == null || key == null || key.isEmpty()) return 0;
        synchronized (sKeystoreLock) {
            SharedPreferences sp = ctx.getApplicationContext().getSharedPreferences(SECRETS_NAME, Context.MODE_PRIVATE);
            sp.edit().remove(secretKeyName(kind, key)).commit();
            return 0;
        }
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
                            @Override public void onAvailable(Network network) {
                                synchronized (sNetLock) { probeNetworkLocked(appCtx); }
                            }
                            @Override public void onLost(Network network) {
                                synchronized (sNetLock) { probeNetworkLocked(appCtx); }
                            }
                            @Override public void onCapabilitiesChanged(Network network, NetworkCapabilities caps) {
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
}
