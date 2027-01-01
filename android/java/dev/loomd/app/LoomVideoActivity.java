package dev.loomd.app;

import android.app.Activity;
import android.graphics.Color;
import android.graphics.Insets;
import android.graphics.Typeface;
import android.net.Uri;
import android.os.Build;
import android.os.Bundle;
import android.text.TextUtils;
import android.util.TypedValue;
import android.view.Gravity;
import android.view.View;
import android.view.Window;
import android.view.WindowInsets;
import android.widget.FrameLayout;
import android.widget.LinearLayout;
import android.widget.MediaController;
import android.widget.ProgressBar;
import android.widget.TextView;
import android.widget.VideoView;

import org.sidralang.carafe.CarafeFileProvider;

import java.io.File;
import java.net.HttpURLConnection;
import java.net.URI;
import java.net.URL;
import java.util.concurrent.atomic.AtomicBoolean;

/**
 * In-process Android native video player Activity for Loom.
 *
 * Runs strictly inside Loom's own process so the pure-Sidra loopback Range proxy
 * (`media_proxy.sdr` on `http://127.0.0.1:<port>/m/<secret>/...`) stays alive during playback
 * without being background-frozen by the OS, and reliably sends `DELETE .../close` on exit.
 */
public final class LoomVideoActivity extends Activity {
    public static final String EXTRA_MEDIA_TARGET = "dev.loomd.app.video.TARGET";
    public static final String EXTRA_TITLE = "dev.loomd.app.video.TITLE";
    public static final String EXTRA_CLEANUP_DIR = "dev.loomd.app.video.CLEANUP_DIR";

    private VideoView videoView;
    private ProgressBar spinner;
    private TextView errorView;
    private String mediaTarget;
    private String cleanupDir;
    private int resumePositionMs = 0;
    private final AtomicBoolean cleanedUp = new AtomicBoolean(false);

    @Override
    protected void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);
        requestWindowFeature(Window.FEATURE_NO_TITLE);
        Window w = getWindow();
        if (w != null) {
            w.setStatusBarColor(Color.TRANSPARENT);
            w.setNavigationBarColor(Color.TRANSPARENT);
            if (Build.VERSION.SDK_INT >= 30) {
                w.setDecorFitsSystemWindows(false);
            }
        }

        mediaTarget = getIntent() != null ? getIntent().getStringExtra(EXTRA_MEDIA_TARGET) : null;
        String title = getIntent() != null ? getIntent().getStringExtra(EXTRA_TITLE) : null;
        cleanupDir = getIntent() != null ? getIntent().getStringExtra(EXTRA_CLEANUP_DIR) : null;

        float dpr = getResources().getDisplayMetrics().density;
        int padH = Math.round(16f * dpr);
        int padV = Math.round(12f * dpr);

        FrameLayout root = new FrameLayout(this);
        root.setBackgroundColor(0xFF09090B);

        videoView = new VideoView(this);
        FrameLayout.LayoutParams vlp = new FrameLayout.LayoutParams(
            FrameLayout.LayoutParams.MATCH_PARENT,
            FrameLayout.LayoutParams.MATCH_PARENT,
            Gravity.CENTER
        );
        root.addView(videoView, vlp);

        spinner = new ProgressBar(this);
        FrameLayout.LayoutParams slp = new FrameLayout.LayoutParams(
            FrameLayout.LayoutParams.WRAP_CONTENT,
            FrameLayout.LayoutParams.WRAP_CONTENT,
            Gravity.CENTER
        );
        root.addView(spinner, slp);

        errorView = new TextView(this);
        errorView.setTextColor(0xFFE4E4E7);
        errorView.setTextSize(TypedValue.COMPLEX_UNIT_SP, 14f);
        errorView.setGravity(Gravity.CENTER);
        errorView.setPadding(padH * 2, padV, padH * 2, padV);
        errorView.setVisibility(View.GONE);
        FrameLayout.LayoutParams elp = new FrameLayout.LayoutParams(
            FrameLayout.LayoutParams.MATCH_PARENT,
            FrameLayout.LayoutParams.WRAP_CONTENT,
            Gravity.CENTER
        );
        root.addView(errorView, elp);

        LinearLayout topBar = new LinearLayout(this);
        topBar.setOrientation(LinearLayout.HORIZONTAL);
        topBar.setGravity(Gravity.CENTER_VERTICAL);
        topBar.setBackgroundColor(0x9909090B);
        topBar.setPadding(padH, padV, padH, padV);

        TextView closeBtn = new TextView(this);
        closeBtn.setText("\u2715");
        closeBtn.setTextColor(0xFFFFFFFF);
        closeBtn.setTextSize(TypedValue.COMPLEX_UNIT_SP, 18f);
        closeBtn.setGravity(Gravity.CENTER);
        int btnSize = Math.round(40f * dpr);
        closeBtn.setMinimumWidth(btnSize);
        closeBtn.setMinimumHeight(btnSize);
        closeBtn.setOnClickListener(v -> finish());
        topBar.addView(closeBtn, new LinearLayout.LayoutParams(btnSize, btnSize));

        TextView titleView = new TextView(this);
        titleView.setText(title != null ? title : "");
        titleView.setTextColor(0xFFF4F4F5);
        titleView.setTextSize(TypedValue.COMPLEX_UNIT_SP, 15f);
        titleView.setTypeface(Typeface.SANS_SERIF, Typeface.NORMAL);
        titleView.setSingleLine(true);
        titleView.setEllipsize(TextUtils.TruncateAt.END);
        LinearLayout.LayoutParams tlp = new LinearLayout.LayoutParams(0, LinearLayout.LayoutParams.WRAP_CONTENT, 1.0f);
        tlp.setMarginStart(Math.round(8f * dpr));
        topBar.addView(titleView, tlp);

        FrameLayout.LayoutParams barLp = new FrameLayout.LayoutParams(
            FrameLayout.LayoutParams.MATCH_PARENT,
            FrameLayout.LayoutParams.WRAP_CONTENT,
            Gravity.TOP
        );
        root.addView(topBar, barLp);

        root.setOnApplyWindowInsetsListener((v, insets) -> {
            if (insets != null) {
                int insetTop;
                int insetLeft;
                int insetRight;
                if (Build.VERSION.SDK_INT >= 30) {
                    Insets sys = insets.getInsets(WindowInsets.Type.systemBars() | WindowInsets.Type.displayCutout());
                    insetTop = sys.top;
                    insetLeft = sys.left;
                    insetRight = sys.right;
                } else {
                    insetTop = insets.getSystemWindowInsetTop();
                    insetLeft = insets.getSystemWindowInsetLeft();
                    insetRight = insets.getSystemWindowInsetRight();
                }
                topBar.setPadding(padH + insetLeft, padV + insetTop, padH + insetRight, padV);
            }
            return insets;
        });

        setContentView(root);

        Uri playUri = resolvePlayUri(mediaTarget);
        if (playUri == null) {
            showError("Unable to open video source");
            return;
        }

        MediaController controller = new MediaController(this);
        controller.setAnchorView(videoView);
        videoView.setMediaController(controller);

        videoView.setOnPreparedListener(mp -> {
            spinner.setVisibility(View.GONE);
            errorView.setVisibility(View.GONE);
            if (resumePositionMs > 0) {
                try { mp.seekTo(resumePositionMs); } catch (Throwable ignored) {}
            }
            videoView.start();
        });

        videoView.setOnCompletionListener(mp -> {
            resumePositionMs = 0;
        });

        videoView.setOnErrorListener((mp, what, extra) -> {
            showError("Video playback failed (" + what + "/" + extra + ")");
            return true;
        });

        videoView.setVideoURI(playUri);
    }

    private Uri resolvePlayUri(String target) {
        if (target == null || target.trim().isEmpty()) return null;
        String trimmed = target.trim();
        if (trimmed.startsWith("http://127.0.0.1:") || trimmed.startsWith("http://localhost:")) {
            return Uri.parse(trimmed);
        }
        if (trimmed.startsWith("content://")) {
            return Uri.parse(trimmed);
        }
        File f = new File(trimmed);
        if (!f.exists() || !f.isFile() || f.length() <= 0) return null;
        try {
            String authority = getPackageName() + ".fileprovider";
            return CarafeFileProvider.getUriForFile(this, authority, f);
        } catch (Throwable ignored) {
            return null;
        }
    }

    private void showError(String msg) {
        spinner.setVisibility(View.GONE);
        errorView.setText(msg);
        errorView.setVisibility(View.VISIBLE);
    }

    @Override
    protected void onPause() {
        super.onPause();
        if (videoView != null && videoView.isPlaying()) {
            resumePositionMs = videoView.getCurrentPosition();
            videoView.pause();
        }
    }

    @Override
    protected void onDestroy() {
        if (videoView != null) {
            try { videoView.stopPlayback(); } catch (Throwable ignored) {}
        }
        if (isFinishing()) {
            cleanupResources();
        }
        super.onDestroy();
    }

    @Override
    public void finish() {
        cleanupResources();
        super.finish();
    }

    private void cleanupResources() {
        if (!cleanedUp.compareAndSet(false, true)) return;
        final String target = mediaTarget;
        final String dir = cleanupDir;
        final File cacheRoot = getCacheDir();
        Thread t = new Thread(() -> {
            notifyLoopbackProxyClose(target);
            safeDeleteCleanupDir(dir, cacheRoot);
        }, "loom-video-cleanup");
        t.setDaemon(true);
        t.start();
    }

    /**
     * Exact parity with iOS `notifyLoopbackProxyClose` (`ios/src/native_apple/qr_media.sdr`):
     * sends `DELETE http://127.0.0.1:<port>/m/<secret>/close` so `media_proxy.sdr` releases its
     * active proxy reference and listener immediately when the player closes.
     */
    private static void notifyLoopbackProxyClose(String rawTarget) {
        if (rawTarget == null || !rawTarget.startsWith("http://127.0.0.1:")) return;
        HttpURLConnection conn = null;
        try {
            URI u = URI.create(rawTarget);
            if (!"http".equalsIgnoreCase(u.getScheme()) || !"127.0.0.1".equals(u.getHost())) return;
            String path = u.getRawPath();
            if (path == null) return;
            int lastSlash = path.lastIndexOf('/');
            if (lastSlash <= 0) return;
            String closePath = path.substring(0, lastSlash + 1) + "close";
            URL closeUrl = new URL("http", "127.0.0.1", u.getPort(), closePath);
            conn = (HttpURLConnection) closeUrl.openConnection();
            conn.setRequestMethod("DELETE");
            conn.setConnectTimeout(3000);
            conn.setReadTimeout(3000);
            conn.getResponseCode();
        } catch (Throwable ignored) {
        } finally {
            if (conn != null) {
                try { conn.disconnect(); } catch (Throwable ignored) {}
            }
        }
    }

    private static void safeDeleteCleanupDir(String dirPath, File cacheRoot) {
        if (dirPath == null || dirPath.isEmpty() || cacheRoot == null) return;
        try {
            File target = new File(dirPath).getCanonicalFile();
            File root = cacheRoot.getCanonicalFile();
            String rootPath = root.getPath();
            String targetPath = target.getPath();
            if (targetPath.equals(rootPath) || !targetPath.startsWith(rootPath + "/")) {
                return;
            }
            deleteRecursive(target);
        } catch (Throwable ignored) {}
    }

    private static void deleteRecursive(File f) {
        if (f == null || !f.exists()) return;
        if (f.isDirectory()) {
            File[] kids = f.listFiles();
            if (kids != null) {
                for (File k : kids) deleteRecursive(k);
            }
        }
        f.delete();
    }
}
