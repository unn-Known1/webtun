package io.github.unnknown1.webtun;

import android.app.AlertDialog;
import android.app.KeyguardManager;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.content.Intent;
import android.content.SharedPreferences;
import android.content.pm.ApplicationInfo;
import android.net.Uri;
import android.os.Build;
import android.os.Bundle;
import android.os.Handler;
import android.os.Looper;
import android.util.Base64;
import android.view.HapticFeedbackConstants;
import android.view.WindowManager;
import android.webkit.ValueCallback;
import android.webkit.WebChromeClient;
import android.webkit.WebResourceRequest;
import android.webkit.WebSettings;
import android.webkit.WebView;

import androidx.activity.OnBackPressedCallback;
import androidx.browser.customtabs.CustomTabsIntent;
import androidx.core.app.NotificationCompat;
import androidx.core.content.FileProvider;
import androidx.webkit.JavaScriptReplyProxy;
import androidx.webkit.ScriptHandler;
import androidx.webkit.WebMessageCompat;
import androidx.webkit.WebViewCompat;
import androidx.webkit.WebViewFeature;

import com.getcapacitor.BridgeActivity;
import com.getcapacitor.BridgeWebChromeClient;
import com.getcapacitor.BridgeWebViewClient;

import org.json.JSONObject;

import java.io.File;
import java.io.FileOutputStream;
import java.io.InputStream;
import java.net.HttpURLConnection;
import java.net.URI;
import java.net.URL;
import java.net.URLDecoder;
import java.nio.charset.StandardCharsets;
import java.util.Arrays;
import java.util.HashSet;
import java.util.Iterator;
import java.util.Locale;
import java.util.Map;
import java.util.Set;
import java.util.UUID;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.atomic.AtomicBoolean;

public class MainActivity extends BridgeActivity {
    private static final String LAUNCHER_ORIGIN = "https://localhost";
    private static final String MESSAGE_OBJECT = "__webtunMobileChannel";
    private static final String NOTIF_CHANNEL_ID = "webtun_alerts";
    private static final String PREFS_NAME = "webtun_mobile_native";
    private static final String PREF_BIO_GRACE = "biometric_grace";
    private static final String PREF_BG_AT = "background_at";
    private static final int REQ_FILE_CHOOSER = 4107;
    private static final int REQ_CONFIRM_CRED = 4108;
    private static final long STALE_CACHE_MS = 60L * 60L * 1000L;

    private static final Set<String> BLOCKED_QUERY_KEYS = new HashSet<>(Arrays.asList(
        "pin", "token", "access_token", "auth", "safetoken"
    ));
    private static final Set<String> ALLOWED_DOWNLOAD_HEADERS = new HashSet<>(Arrays.asList(
        "x-pin-token", "range", "accept", "if-range"
    ));

    private final ExecutorService ioPool = Executors.newCachedThreadPool();
    private final Map<String, AtomicBoolean> activeDownloads = new ConcurrentHashMap<>();
    private final Handler mainHandler = new Handler(Looper.getMainLooper());

    private volatile String activeHostOrigin = LAUNCHER_ORIGIN;
    private ScriptHandler documentStartScript = null;
    private ValueCallback<Uri[]> filePathCallback;
    private boolean bioPromptInFlight = false;

    @Override
    protected void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);
        ensureNotificationChannel();
        cleanupStaleTempFiles();
        configureWebViewSecurity();
        installBackButtonHandler();
        handleIncomingIntent(getIntent());
    }

    @Override
    protected void onPause() {
        super.onPause();
        SharedPreferences prefs = getSharedPreferences(PREFS_NAME, MODE_PRIVATE);
        prefs.edit().putLong(PREF_BG_AT, System.currentTimeMillis()).apply();
    }

    @Override
    protected void onResume() {
        super.onResume();
        enforceBiometricLockIfDue();
    }

    @Override
    protected void onNewIntent(Intent intent) {
        super.onNewIntent(intent);
        setIntent(intent);
        handleIncomingIntent(intent);
    }

    private void enforceBiometricLockIfDue() {
        if (bioPromptInFlight) return;
        SharedPreferences prefs = getSharedPreferences(PREFS_NAME, MODE_PRIVATE);
        String grace = prefs.getString(PREF_BIO_GRACE, "off");
        if (grace == null || "off".equals(grace)) return;
        long bgAt = prefs.getLong(PREF_BG_AT, 0L);
        if (bgAt <= 0L) return;
        long graceMs;
        try {
            graceMs = Long.parseLong(grace) * 1000L;
        } catch (NumberFormatException e) {
            return;
        }
        if (System.currentTimeMillis() - bgAt < graceMs) return;
        KeyguardManager km = getSystemService(KeyguardManager.class);
        if (km == null || !km.isDeviceSecure()) return;
        Intent confirm = km.createConfirmDeviceCredentialIntent(
            "Unlock WebTun",
            "Verify your identity to return to your WebTun session."
        );
        if (confirm != null) {
            bioPromptInFlight = true;
            startActivityForResult(confirm, REQ_CONFIRM_CRED);
        }
    }

    private void ensureNotificationChannel() {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            NotificationChannel ch = new NotificationChannel(
                NOTIF_CHANNEL_ID,
                "WebTun Alerts",
                NotificationManager.IMPORTANCE_DEFAULT
            );
            NotificationManager nm = getSystemService(NotificationManager.class);
            if (nm != null) nm.createNotificationChannel(ch);
        }
    }

    private void cleanupStaleTempFiles() {
        ioPool.execute(() -> {
            File cache = getCacheDir();
            if (cache == null) return;
            File[] files = cache.listFiles();
            if (files == null) return;
            long cutoff = System.currentTimeMillis() - STALE_CACHE_MS;
            for (File f : files) {
                String n = f.getName();
                if ((n.startsWith("dl_") || n.startsWith("exp_")) && f.lastModified() < cutoff) {
                    //noinspection ResultOfMethodCallIgnored
                    f.delete();
                }
            }
        });
    }

    private void configureWebViewSecurity() {
        if (getBridge() == null || getBridge().getWebView() == null) return;
        WebView wv = getBridge().getWebView();
        WebSettings settings = wv.getSettings();
        settings.setAllowFileAccess(false);
        settings.setAllowContentAccess(false);
        settings.setAllowFileAccessFromFileURLs(false);
        settings.setAllowUniversalAccessFromFileURLs(false);
        settings.setMixedContentMode(WebSettings.MIXED_CONTENT_NEVER_ALLOW);

        boolean isDebuggable = (getApplicationInfo().flags & ApplicationInfo.FLAG_DEBUGGABLE) != 0;
        WebView.setWebContentsDebuggingEnabled(isDebuggable);

        rebindBridgeForCurrentOrigin(wv);

        // Extend Capacitor's BridgeWebViewClient so bundled https://localhost/* assets continue working.
        getBridge().setWebViewClient(new BridgeWebViewClient(getBridge()) {
            @Override
            public boolean shouldOverrideUrlLoading(WebView view, WebResourceRequest request) {
                Uri uri = request.getUrl();
                if (uri == null || !request.isForMainFrame()) return false;
                String scheme = uri.getScheme() == null ? "" : uri.getScheme().toLowerCase(Locale.ROOT);
                if ("mailto".equals(scheme)) {
                    openMailto(uri);
                    return true;
                }
                String origin = extractOrigin(uri.toString());
                if (origin == null) return true;
                if (origin.equals(LAUNCHER_ORIGIN)) {
                    return super.shouldOverrideUrlLoading(view, request);
                }
                if (origin.equals(activeHostOrigin)) {
                    return false;
                }
                openInCustomTab(uri);
                return true;
            }
        });

        // Extend Capacitor's BridgeWebChromeClient so plugin JS dialogs remain intact.
        wv.setWebChromeClient(new BridgeWebChromeClient(getBridge()) {
            @Override
            public boolean onShowFileChooser(WebView webView, ValueCallback<Uri[]> callback, WebChromeClient.FileChooserParams params) {
                if (filePathCallback != null) filePathCallback.onReceiveValue(null);
                filePathCallback = callback;
                try {
                    Intent chooser = params.createIntent();
                    chooser.putExtra(Intent.EXTRA_ALLOW_MULTIPLE, true);
                    startActivityForResult(chooser, REQ_FILE_CHOOSER);
                    return true;
                } catch (Exception e) {
                    filePathCallback = null;
                    return false;
                }
            }
        });
    }

    @Override
    protected void onActivityResult(int requestCode, int resultCode, Intent data) {
        if (requestCode == REQ_FILE_CHOOSER && filePathCallback != null) {
            Uri[] results = WebChromeClient.FileChooserParams.parseResult(resultCode, data);
            filePathCallback.onReceiveValue(results);
            filePathCallback = null;
            return;
        }
        if (requestCode == REQ_CONFIRM_CRED) {
            bioPromptInFlight = false;
            getSharedPreferences(PREFS_NAME, MODE_PRIVATE).edit().putLong(PREF_BG_AT, 0L).apply();
            if (resultCode != RESULT_OK) {
                openHostLauncherInternal(null);
            }
            return;
        }
        super.onActivityResult(requestCode, resultCode, data);
    }

    private void installBackButtonHandler() {
        getOnBackPressedDispatcher().addCallback(this, new OnBackPressedCallback(true) {
            @Override
            public void handleOnBackPressed() {
                WebView wv = getBridge() != null ? getBridge().getWebView() : null;
                if (wv == null) {
                    finish();
                    return;
                }
                if (LAUNCHER_ORIGIN.equals(activeHostOrigin)) {
                    if (wv.canGoBack()) wv.goBack();
                    else finish();
                    return;
                }
                wv.evaluateJavascript(
                    "(function(){var o=document.querySelector('.overlay.open,.modal.open,.drawer.open');if(o){document.dispatchEvent(new KeyboardEvent('keydown',{key:'Escape',bubbles:true}));return true;}return false;})()",
                    value -> {
                        if (!"true".equals(value)) {
                            openHostLauncherInternal(null);
                        }
                    }
                );
            }
        });
    }

    private void handleIncomingIntent(Intent intent) {
        if (intent == null || intent.getData() == null) return;
        Uri data = intent.getData();
        if (!"webtun".equalsIgnoreCase(data.getScheme())) return;
        if (data.getHost() == null || !"connect".equalsIgnoreCase(data.getHost())) return;
        String encoded = Uri.encode(data.toString());
        activeHostOrigin = LAUNCHER_ORIGIN;
        WebView wv = getBridge() != null ? getBridge().getWebView() : null;
        if (wv != null) {
            rebindBridgeForCurrentOrigin(wv);
            wv.loadUrl(LAUNCHER_ORIGIN + "/index.html?pair=" + encoded);
        }
    }

    private Set<String> currentAllowedOrigins() {
        Set<String> allowed = new HashSet<>();
        allowed.add(LAUNCHER_ORIGIN);
        if (activeHostOrigin != null && !activeHostOrigin.isEmpty()) {
            allowed.add(activeHostOrigin);
        }
        return allowed;
    }

    private void rebindBridgeForCurrentOrigin(WebView wv) {
        Set<String> allowed = currentAllowedOrigins();
        if (WebViewFeature.isFeatureSupported(WebViewFeature.WEB_MESSAGE_LISTENER)) {
            try {
                WebViewCompat.removeWebMessageListener(wv, MESSAGE_OBJECT);
            } catch (Exception ignored) {}
            try {
                WebViewCompat.addWebMessageListener(
                    wv,
                    MESSAGE_OBJECT,
                    allowed,
                    (view, message, sourceOrigin, isMainFrame, replyProxy) -> {
                        if (!isMainFrame || sourceOrigin == null) return;
                        String caller = extractOrigin(sourceOrigin.toString());
                        if (caller == null || !currentAllowedOrigins().contains(caller)) {
                            return;
                        }
                        handleBridgeMessage(message, replyProxy, caller);
                    }
                );
            } catch (Exception ignored) {}
        }

        if (WebViewFeature.isFeatureSupported(WebViewFeature.DOCUMENT_START_SCRIPT)) {
            if (documentStartScript != null) {
                try { documentStartScript.remove(); } catch (Exception ignored) {}
                documentStartScript = null;
            }
            try {
                documentStartScript = WebViewCompat.addDocumentStartJavaScript(wv, buildFrozenBridgeJs(), allowed);
            } catch (Exception ignored) {}
        }
    }

    private String buildFrozenBridgeJs() {
        String version = BuildConfig.VERSION_NAME;
        boolean storeBuild = BuildConfig.STORE_BUILD;
        return "(function(){"
            + "if(window.webtunMobile)return;"
            + "var _p=Object.create(null);var _id=0;"
            + "function _call(cmd,args){return new Promise(function(res,rej){"
            + "var id=String(++_id);_p[id]={res:res,rej:rej};"
            + "if(window." + MESSAGE_OBJECT + "){window." + MESSAGE_OBJECT + ".postMessage(JSON.stringify({id:id,cmd:cmd,args:args||{}}));}"
            + "else{delete _p[id];rej(new Error('Bridge unavailable'));}"
            + "});}"
            + "window.__webtunMobileResolve=function(id,ok,val){var h=_p[id];if(!h)return;delete _p[id];ok?h.res(val):h.rej(new Error(val||'Error'));};"
            + "var api={"
            + "platform:'android',"
            + "appVersion:" + JSONObject.quote(version) + ","
            + "storeBuild:" + (storeBuild ? "true" : "false") + ","
            + "openHostLauncher:function(){return _call('openHostLauncher');},"
            + "switchHost:function(url){return _call('switchHost',{url:String(url||'')});},"
            + "probeHost:function(url){return _call('probeHost',{url:String(url||'')});},"
            + "haptic:function(kind){return _call('haptic',{kind:String(kind||'light')});},"
            + "setKeepAwake:function(enabled){return _call('setKeepAwake',{enabled:!!enabled});},"
            + "setBiometricGrace:function(grace){return _call('setBiometricGrace',{grace:String(grace||'off')});},"
            + "downloadUrl:function(url,name,mime,headers,opts){return _call('downloadUrl',{url:String(url||''),name:String(name||'download'),mime:String(mime||''),headers:headers||{},jobId:(opts&&opts.jobId)||''});},"
            + "cancelDownload:function(jobId){return _call('cancelDownload',{jobId:String(jobId||'')});},"
            + "saveFile:function(name,base64,mime,opts){return _call('saveFile',{name:String(name||'export'),base64:String(base64||''),mime:String(mime||'application/octet-stream'),sensitive:!!(opts&&opts.sensitive)});},"
            + "shareText:function(title,text){return _call('shareText',{title:String(title||''),text:String(text||'')});},"
            + "notify:function(title,body){return _call('notify',{title:String(title||''),body:String(body||'')});},"
            + "openExternal:function(url){return _call('openExternal',{url:String(url||'')});},"
            + "clearCache:function(){return _call('clearCache');}"
            + "};"
            + "Object.defineProperty(window,'webtunMobile',{value:Object.freeze(api),writable:false,configurable:false});"
            + "})();";
    }

    private void handleBridgeMessage(WebMessageCompat message, JavaScriptReplyProxy replyProxy, String callerOrigin) {
        try {
            JSONObject payload = new JSONObject(message.getData() == null ? "{}" : message.getData());
            String id = payload.optString("id", "");
            String cmd = payload.optString("cmd", "");
            JSONObject args = payload.optJSONObject("args");
            if (args == null) args = new JSONObject();

            switch (cmd) {
                case "openHostLauncher":
                    openHostLauncherInternal(null);
                    reply(id, true, "true");
                    break;
                case "switchHost": {
                    String rawTarget = args.optString("url", "");
                    String validatedOrigin = validateHttpOrigin(rawTarget);
                    if (validatedOrigin == null) {
                        reply(id, false, "Invalid or unsafe server URL");
                        return;
                    }
                    if (BuildConfig.STORE_BUILD && validatedOrigin.startsWith("http://") && !isLoopbackOrigin(validatedOrigin)) {
                        reply(id, false, "The Play Store build requires HTTPS for remote servers");
                        return;
                    }
                    String targetUrl = hasNewTermShortcut(rawTarget)
                        ? validatedOrigin + "/?newTerm=1"
                        : validatedOrigin;
                    activeHostOrigin = validatedOrigin;
                    mainHandler.post(() -> {
                        WebView wv = getBridge() != null ? getBridge().getWebView() : null;
                        if (wv != null) {
                            rebindBridgeForCurrentOrigin(wv);
                            wv.loadUrl(targetUrl);
                        }
                    });
                    reply(id, true, "true");
                    break;
                }
                case "setBiometricGrace": {
                    String grace = args.optString("grace", "off");
                    if ("off".equals(grace) || "0".equals(grace) || "60".equals(grace) || "300".equals(grace)) {
                        getSharedPreferences(PREFS_NAME, MODE_PRIVATE).edit().putString(PREF_BIO_GRACE, grace).apply();
                    }
                    reply(id, true, "true");
                    break;
                }
                case "probeHost": {
                    String validated = validateHttpOrigin(args.optString("url", ""));
                    if (validated == null) {
                        reply(id, true, new JSONObject().put("online", false).put("error", "Invalid URL").toString());
                        return;
                    }
                    ioPool.execute(() -> probeHostAsync(id, validated));
                    break;
                }
                case "haptic":
                    mainHandler.post(() -> {
                        if (getBridge() != null && getBridge().getWebView() != null) {
                            getBridge().getWebView().performHapticFeedback(HapticFeedbackConstants.VIRTUAL_KEY);
                        }
                    });
                    reply(id, true, "true");
                    break;
                case "setKeepAwake": {
                    boolean enabled = args.optBoolean("enabled", false);
                    mainHandler.post(() -> {
                        if (enabled) getWindow().addFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON);
                        else getWindow().clearFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON);
                    });
                    reply(id, true, "true");
                    break;
                }
                case "downloadUrl": {
                    String url = args.optString("url", "");
                    String origin = extractOrigin(url);
                    if (origin == null || !origin.equals(callerOrigin)) {
                        reply(id, true, new JSONObject().put("ok", false).put("error", "Cross-origin download blocked").toString());
                        return;
                    }
                    String name = sanitizeFilename(args.optString("name", "download"));
                    String mime = args.optString("mime", "");
                    String jobId = args.optString("jobId", "");
                    JSONObject headers = args.optJSONObject("headers");
                    ioPool.execute(() -> downloadUrlAsync(id, url, name, mime, headers, jobId));
                    break;
                }
                case "cancelDownload": {
                    String jobId = args.optString("jobId", "");
                    AtomicBoolean flag = activeDownloads.get(jobId);
                    if (flag != null) flag.set(true);
                    reply(id, true, "true");
                    break;
                }
                case "saveFile": {
                    String name = sanitizeFilename(args.optString("name", "export"));
                    String b64 = args.optString("base64", "");
                    String mime = args.optString("mime", "application/octet-stream");
                    boolean sensitive = args.optBoolean("sensitive", false);
                    ioPool.execute(() -> saveFileAsync(id, name, b64, mime, sensitive));
                    break;
                }
                case "shareText": {
                    String title = args.optString("title", "WebTun");
                    String text = args.optString("text", "");
                    mainHandler.post(() -> {
                        Intent share = new Intent(Intent.ACTION_SEND);
                        share.setType("text/plain");
                        share.putExtra(Intent.EXTRA_SUBJECT, title);
                        share.putExtra(Intent.EXTRA_TEXT, text);
                        startActivity(Intent.createChooser(share, title));
                    });
                    reply(id, true, "true");
                    break;
                }
                case "notify": {
                    String title = args.optString("title", "WebTun");
                    String body = args.optString("body", "");
                    mainHandler.post(() -> {
                        NotificationCompat.Builder b = new NotificationCompat.Builder(this, NOTIF_CHANNEL_ID)
                            .setSmallIcon(android.R.drawable.ic_dialog_info)
                            .setContentTitle(title)
                            .setContentText(body)
                            .setAutoCancel(true);
                        NotificationManager nm = getSystemService(NotificationManager.class);
                        if (nm != null) nm.notify((int) (System.currentTimeMillis() & 0x7fffffff), b.build());
                    });
                    reply(id, true, "true");
                    break;
                }
                case "openExternal": {
                    String raw = args.optString("url", "");
                    String origin = extractOrigin(raw);
                    if (origin == null) {
                        reply(id, false, "Blocked external URL scheme");
                        return;
                    }
                    mainHandler.post(() -> openInCustomTab(Uri.parse(raw)));
                    reply(id, true, "true");
                    break;
                }
                case "clearCache":
                    mainHandler.post(() -> {
                        if (getBridge() != null && getBridge().getWebView() != null) {
                            getBridge().getWebView().clearCache(true);
                        }
                    });
                    reply(id, true, "true");
                    break;
                default:
                    reply(id, false, "Unknown bridge method");
            }
        } catch (Exception e) {
            // Do not crash WebView on malformed bridge messages
        }
    }

    private void probeHostAsync(String id, String origin) {
        long start = System.currentTimeMillis();
        HttpURLConnection conn = null;
        try {
            URL url = new URL(origin + "/api/auth/required");
            conn = (HttpURLConnection) url.openConnection();
            conn.setRequestMethod("GET");
            conn.setConnectTimeout(5000);
            conn.setReadTimeout(5000);
            int code = conn.getResponseCode();
            long ms = System.currentTimeMillis() - start;
            boolean online = code >= 200 && code < 400;
            JSONObject res = new JSONObject().put("online", online).put("ms", ms);
            if (!online) res.put("error", "HTTP " + code);
            reply(id, true, res.toString());
        } catch (Exception e) {
            try {
                reply(id, true, new JSONObject().put("online", false).put("error", "Unreachable").toString());
            } catch (Exception ignored) {}
        } finally {
            if (conn != null) conn.disconnect();
        }
    }

    private void downloadUrlAsync(String id, String urlStr, String name, String mime, JSONObject headers, String jobId) {
        AtomicBoolean cancelled = new AtomicBoolean(false);
        if (!jobId.isEmpty()) activeDownloads.put(jobId, cancelled);
        HttpURLConnection conn = null;
        File outFile = new File(getCacheDir(), "dl_" + UUID.randomUUID() + "_" + name);
        long written = 0;
        try {
            URL url = new URL(urlStr);
            conn = (HttpURLConnection) url.openConnection();
            conn.setRequestMethod("GET");
            conn.setConnectTimeout(15000);
            conn.setReadTimeout(30000);
            if (headers != null) {
                Iterator<String> keys = headers.keys();
                while (keys.hasNext()) {
                    String k = keys.next();
                    if (!ALLOWED_DOWNLOAD_HEADERS.contains(k.toLowerCase(Locale.ROOT))) continue;
                    String v = headers.optString(k, "");
                    if (v.contains("\r") || v.contains("\n")) continue;
                    conn.setRequestProperty(k, v);
                }
            }
            int code = conn.getResponseCode();
            if (code < 200 || code >= 300) {
                reply(id, true, new JSONObject().put("ok", false).put("error", "HTTP " + code).toString());
                return;
            }
            long total = conn.getContentLengthLong();
            String disp = conn.getHeaderField("Content-Disposition");
            String ct = conn.getContentType();
            String resolvedMime = (mime != null && !mime.isEmpty()) ? mime : (ct != null ? ct.split(";")[0].trim() : "");
            if ((resolvedMime.toLowerCase(Locale.ROOT).contains("application/zip")) || (disp != null && disp.toLowerCase(Locale.ROOT).contains(".zip"))) {
                resolvedMime = "application/zip";
                if (!outFile.getName().toLowerCase(Locale.ROOT).endsWith(".zip")) {
                    outFile = new File(getCacheDir(), outFile.getName() + ".zip");
                }
            }
            if (resolvedMime.isEmpty()) resolvedMime = "application/octet-stream";

            try (InputStream in = conn.getInputStream(); FileOutputStream out = new FileOutputStream(outFile)) {
                byte[] buf = new byte[16384];
                int n;
                long lastEmit = 0;
                while ((n = in.read(buf)) != -1) {
                    if (cancelled.get()) {
                        //noinspection ResultOfMethodCallIgnored
                        outFile.delete();
                        reply(id, true, new JSONObject().put("ok", false).put("cancelled", true).toString());
                        return;
                    }
                    out.write(buf, 0, n);
                    written += n;
                    long now = System.currentTimeMillis();
                    if (!jobId.isEmpty() && now - lastEmit > 150) {
                        lastEmit = now;
                        emitProgress(jobId, written, total);
                    }
                }
            }
            if (!jobId.isEmpty()) emitProgress(jobId, written, written);
            final File finalFile = outFile;
            final String shareMime = resolvedMime;
            mainHandler.post(() -> shareFile(finalFile, shareMime, name, false, null, null));
            reply(id, true, new JSONObject().put("ok", true).put("bytes", written).toString());
        } catch (Exception e) {
            //noinspection ResultOfMethodCallIgnored
            outFile.delete();
            try {
                reply(id, true, new JSONObject().put("ok", false).put("error", "Download failed").toString());
            } catch (Exception ignored) {}
        } finally {
            if (!jobId.isEmpty()) activeDownloads.remove(jobId);
            if (conn != null) conn.disconnect();
        }
    }

    private void saveFileAsync(String id, String name, String b64, String mime, boolean sensitive) {
        try {
            byte[] data = Base64.decode(b64, Base64.DEFAULT);
            File outFile = new File(getCacheDir(), "exp_" + UUID.randomUUID() + "_" + name);
            try (FileOutputStream out = new FileOutputStream(outFile)) {
                out.write(data);
            }
            mainHandler.post(() -> shareFile(
                outFile,
                mime,
                name,
                sensitive,
                () -> reply(id, true, "true"),
                () -> reply(id, true, "{\"ok\":false,\"cancelled\":true}")
            ));
        } catch (Exception e) {
            reply(id, false, "Failed to save file");
        }
    }

    private void shareFile(File file, String mime, String title, boolean sensitive, Runnable onDone, Runnable onCancel) {
        Runnable launch = () -> {
            try {
                Uri uri = FileProvider.getUriForFile(this, getPackageName() + ".fileprovider", file);
                Intent intent = new Intent(Intent.ACTION_SEND);
                intent.setType(mime == null || mime.isEmpty() ? "application/octet-stream" : mime);
                intent.putExtra(Intent.EXTRA_STREAM, uri);
                intent.addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION);
                startActivity(Intent.createChooser(intent, title));
            } catch (Exception ignored) {}
            if (onDone != null) onDone.run();
        };

        if (sensitive) {
            Runnable cancelAction = () -> {
                //noinspection ResultOfMethodCallIgnored
                file.delete();
                if (onCancel != null) onCancel.run();
                else if (onDone != null) onDone.run();
            };
            new AlertDialog.Builder(this)
                .setTitle("Sensitive File")
                .setMessage("This file (" + title + ") may contain an unencrypted private key. Share only to a trusted destination.")
                .setPositiveButton("Continue", (d, w) -> launch.run())
                .setNegativeButton("Cancel", (d, w) -> cancelAction.run())
                .setOnCancelListener(d -> cancelAction.run())
                .setCancelable(true)
                .show();
        } else {
            launch.run();
        }
    }

    private void emitProgress(String jobId, long loaded, long total) {
        try {
            String detail = new JSONObject()
                .put("jobId", jobId)
                .put("loaded", loaded)
                .put("total", total)
                .toString();
            String js = "window.dispatchEvent(new CustomEvent('webtun-mobile-download-progress',{detail:" + detail + "}));";
            mainHandler.post(() -> {
                if (getBridge() != null && getBridge().getWebView() != null) {
                    getBridge().getWebView().evaluateJavascript(js, null);
                }
            });
        } catch (Exception ignored) {}
    }

    private void reply(String id, boolean ok, String jsonValue) {
        String safeVal = ok ? jsonValue : JSONObject.quote(jsonValue);
        String js = "window.__webtunMobileResolve&&window.__webtunMobileResolve("
            + JSONObject.quote(id) + "," + (ok ? "true" : "false") + "," + safeVal + ");";
        mainHandler.post(() -> {
            if (getBridge() != null && getBridge().getWebView() != null) {
                getBridge().getWebView().evaluateJavascript(js, null);
            }
        });
    }

    private void openHostLauncherInternal(String offlineMessage) {
        activeHostOrigin = LAUNCHER_ORIGIN;
        String target = LAUNCHER_ORIGIN + "/index.html"
            + (offlineMessage != null ? "?offline=" + Uri.encode(offlineMessage) : "");
        mainHandler.post(() -> {
            WebView wv = getBridge() != null ? getBridge().getWebView() : null;
            if (wv != null) {
                rebindBridgeForCurrentOrigin(wv);
                wv.loadUrl(target);
            }
        });
    }

    private void openMailto(Uri uri) {
        try {
            Intent intent = new Intent(Intent.ACTION_SENDTO, uri);
            startActivity(intent);
        } catch (Exception ignored) {}
    }

    private void openInCustomTab(Uri uri) {
        try {
            new CustomTabsIntent.Builder().build().launchUrl(this, uri);
        } catch (Exception e) {
            try {
                startActivity(new Intent(Intent.ACTION_VIEW, uri));
            } catch (Exception ignored) {}
        }
    }

    private static String extractOrigin(String raw) {
        try {
            URI u = new URI(raw);
            String scheme = u.getScheme() == null ? "" : u.getScheme().toLowerCase(Locale.ROOT);
            if (!"https".equals(scheme) && !"http".equals(scheme)) return null;
            if (u.getHost() == null || u.getHost().isEmpty()) return null;
            int port = u.getPort();
            boolean defaultPort = (port == -1) || ("http".equals(scheme) && port == 80) || ("https".equals(scheme) && port == 443);
            return scheme + "://" + u.getHost().toLowerCase(Locale.ROOT) + (defaultPort ? "" : ":" + port);
        } catch (Exception e) {
            return null;
        }
    }

    private static String validateHttpOrigin(String raw) {
        try {
            URI u = new URI(raw);
            if (u.getUserInfo() != null && !u.getUserInfo().isEmpty()) return null;
            String query = u.getRawQuery();
            if (query != null && !query.isEmpty()) {
                for (String pair : query.split("&")) {
                    int eq = pair.indexOf('=');
                    String rawKey = eq >= 0 ? pair.substring(0, eq) : pair;
                    String key = URLDecoder.decode(rawKey, StandardCharsets.UTF_8.name()).toLowerCase(Locale.ROOT);
                    if (BLOCKED_QUERY_KEYS.contains(key)) return null;
                }
            }
            return extractOrigin(raw);
        } catch (Exception e) {
            return null;
        }
    }

    private static boolean isLoopbackOrigin(String origin) {
        try {
            URI u = new URI(origin);
            String host = u.getHost() == null ? "" : u.getHost().toLowerCase(Locale.ROOT);
            return "localhost".equals(host) || "127.0.0.1".equals(host) || "::1".equals(host) || "[::1]".equals(host);
        } catch (Exception e) {
            return false;
        }
    }

    private static boolean hasNewTermShortcut(String raw) {
        try {
            URI u = new URI(raw == null ? "" : raw.trim());
            String path = u.getPath() == null ? "" : u.getPath();
            if (!path.isEmpty() && !"/".equals(path)) return false;
            String query = u.getRawQuery();
            if (query == null || query.isEmpty()) return false;
            for (String pair : query.split("&")) {
                int eq = pair.indexOf('=');
                if (eq < 0) continue;
                String k = URLDecoder.decode(pair.substring(0, eq), StandardCharsets.UTF_8.name());
                String v = URLDecoder.decode(pair.substring(eq + 1), StandardCharsets.UTF_8.name());
                if ("newTerm".equals(k) && "1".equals(v)) return true;
            }
            return false;
        } catch (Exception e) {
            return false;
        }
    }

    private static String sanitizeFilename(String raw) {
        String clean = raw == null ? "download" : raw.replaceAll("[^a-zA-Z0-9._-]", "_");
        return clean.isEmpty() ? "download" : clean;
    }

    @Override
    public void onDestroy() {
        ioPool.shutdownNow();
        super.onDestroy();
    }
}
