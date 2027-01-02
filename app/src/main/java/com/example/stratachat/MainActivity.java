package com.example.stratachat;

import android.annotation.SuppressLint;
import android.animation.ValueAnimator;
import android.app.Activity;
import android.view.animation.PathInterpolator;
import android.content.ClipData;
import android.content.ClipboardManager;
import android.content.Context;
import android.content.Intent;
import android.content.SharedPreferences;
import android.graphics.Bitmap;
import android.graphics.BitmapFactory;
import android.graphics.Canvas;
import android.graphics.Color;
import android.net.Uri;
import android.util.Base64;
import android.os.Build;
import android.os.Bundle;
import android.os.Handler;
import android.os.Looper;
import android.view.View;
import android.view.Window;
import android.view.WindowInsets;
import android.view.WindowInsetsController;
import android.view.WindowManager;
import android.webkit.JavascriptInterface;
import android.webkit.WebChromeClient;
import android.webkit.WebSettings;
import android.webkit.WebView;
import android.webkit.WebViewClient;
import android.widget.FrameLayout;
import android.widget.Toast;

import org.json.JSONArray;
import org.json.JSONObject;

import java.io.BufferedReader;
import java.io.ByteArrayOutputStream;
import java.io.InputStream;
import java.io.InputStreamReader;
import java.io.OutputStream;
import java.net.HttpURLConnection;
import java.net.URL;
import java.nio.charset.StandardCharsets;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.atomic.AtomicBoolean;

public class MainActivity extends Activity {

    private static final String PREFS = "strata_chat";
    private static final String PREF_URL = "url";
    private static final String PREF_KEY = "key";
    private static final String PREF_MODEL = "model";
    private static final String PREF_TOKEN = "token";
    private static final String PREF_USER = "user";

    private WebView webView;
    private FrameLayout root;
    private final Handler main = new Handler(Looper.getMainLooper());
    private final ExecutorService io = Executors.newCachedThreadPool();

    private volatile HttpURLConnection chatConn = null;
    private int imeTarget = 0, imeCur = 0;
    private ValueAnimator imeAnim = null;
    private final AtomicBoolean chatCancelled = new AtomicBoolean(false);
    private volatile boolean streaming = false;
    private volatile String pendingImage = null;
    private static final int REQ_PICK_IMAGE = 4101;

    @SuppressLint("SetJavaScriptEnabled")
    @Override
    protected void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);
        try {
            initUi();
        } catch (Throwable t) {
            logCrash(t);
            showFatal(t);
        }
    }

    private void initUi() {
        root = new FrameLayout(this);
        root.setBackgroundColor(Color.parseColor("#151517"));

        webView = new WebView(this);
        webView.setBackgroundColor(Color.TRANSPARENT);
        WebSettings s = webView.getSettings();
        s.setJavaScriptEnabled(true);
        s.setDomStorageEnabled(true);
        s.setDatabaseEnabled(true);
        s.setAllowFileAccess(true);
        s.setAllowContentAccess(false);
        s.setTextZoom(100);
        s.setSupportZoom(false);
        s.setBuiltInZoomControls(false);
        s.setDisplayZoomControls(false);
        s.setMediaPlaybackRequiresUserGesture(false);
        webView.setOverScrollMode(View.OVER_SCROLL_NEVER);
        webView.setVerticalScrollBarEnabled(false);
        webView.setHorizontalScrollBarEnabled(false);
        webView.setWebChromeClient(new WebChromeClient());
        webView.setWebViewClient(new WebViewClient());
        webView.addJavascriptInterface(new Bridge(), "StrataNative");
        webView.loadUrl("file:///android_asset/www/index.html");

        root.addView(webView, new FrameLayout.LayoutParams(
                FrameLayout.LayoutParams.MATCH_PARENT, FrameLayout.LayoutParams.MATCH_PARENT));

        setContentView(root);

        // 窗口装饰必须在 setContentView 之后弄，部分机型 getInsetsController 提前调用会 NPE
        try {
            Window w = getWindow();
            w.addFlags(WindowManager.LayoutParams.FLAG_DRAWS_SYSTEM_BAR_BACKGROUNDS);
            w.setStatusBarColor(Color.TRANSPARENT);
            w.setNavigationBarColor(Color.TRANSPARENT);
            if (Build.VERSION.SDK_INT >= 30) {
                w.setDecorFitsSystemWindows(false);
                w.setNavigationBarContrastEnforced(false);
            }
            WindowInsetsController c = w.getInsetsController();
            if (c != null) {
                c.setSystemBarsAppearance(0,
                        WindowInsetsController.APPEARANCE_LIGHT_STATUS_BARS
                                | WindowInsetsController.APPEARANCE_LIGHT_NAVIGATION_BARS);
            }
        } catch (Throwable ignored) {}

        root.setOnApplyWindowInsetsListener((v, insets) -> {
            int top = 0, bottom = 0;
            boolean kb = false;
            if (Build.VERSION.SDK_INT >= 30) {
                WindowInsets a = insets;
                top = a.getInsets(WindowInsets.Type.systemBars() | WindowInsets.Type.displayCutout()).top;
                int barsBottom = a.getInsets(WindowInsets.Type.systemBars() | WindowInsets.Type.displayCutout()).bottom;
                int imeBottom = a.getInsets(WindowInsets.Type.ime()).bottom;
                if (imeBottom > barsBottom) { bottom = imeBottom; kb = true; } else { bottom = barsBottom; }
                // 键盘高度不再让网页自己算 padding：直接把 WebView 的底边抬到键盘上沿，跟浏览器 resize 一样。
                // 网页那边只在没缩成功时才用 --kb 兜底。
                applyImeBottom(kb ? imeBottom : 0);
            }
            final int ft = top, fb = bottom;
            final boolean fkb = kb;
            main.post(() -> eval("window.__insets && window.__insets(" + ft + "," + fb + "," + (fkb ? "true" : "false") + ")"));
            return insets;
        });

        root.requestApplyInsets();
    }

    /** 把 WebView 底边按键盘高度（px）抬起/放下，普通缓动，不过冲。 */
    private void applyImeBottom(int target) {
        if (target == imeTarget) return;
        imeTarget = target;
        if (imeAnim != null) imeAnim.cancel();
        imeAnim = ValueAnimator.ofFloat((float) imeCur, (float) target);
        imeAnim.setDuration(180);
        imeAnim.setInterpolator(new PathInterpolator(0.4f, 0f, 0.2f, 1f));
        imeAnim.addUpdateListener(a -> {
            int v = Math.max(0, Math.round((Float) a.getAnimatedValue()));
            setWebBottomMargin(v);
        });
        imeAnim.start();
    }

    private void setWebBottomMargin(int v) {
        if (v == imeCur) return;
        imeCur = v;
        FrameLayout.LayoutParams lp = (FrameLayout.LayoutParams) webView.getLayoutParams();
        if (lp != null && lp.bottomMargin != v) {
            lp.bottomMargin = v;
            webView.setLayoutParams(lp);
        }
    }

    private void logCrash(Throwable t) {
        try {
            java.io.File d = getExternalFilesDir("log");
            if (d == null) return;
            if (!d.exists()) d.mkdirs();
            java.io.File f = new java.io.File(d, "crash.log");
            java.io.FileWriter fw = new java.io.FileWriter(f, true);
            fw.write(new java.util.Date().toString() + " ");
            fw.write(android.util.Log.getStackTraceString(t));
            fw.write("\n");
            fw.close();
        } catch (Throwable ignored) {}
    }

    private void showFatal(Throwable t) {
        try {
            android.widget.ScrollView sv = new android.widget.ScrollView(this);
            android.widget.TextView tv = new android.widget.TextView(this);
            String st = android.util.Log.getStackTraceString(t);
            if (st.length() > 1600) st = st.substring(0, 1600);
            tv.setText("启动失败: " + t.getClass().getName() + "\n" + t.getMessage() + "\n\n" + st);
            tv.setTextColor(Color.parseColor("#EEF4F6"));
            tv.setBackgroundColor(Color.parseColor("#070B10"));
            tv.setTextSize(13);
            tv.setPadding(36, 110, 36, 60);
            tv.setTextIsSelectable(true);
            sv.addView(tv);
            sv.setBackgroundColor(Color.parseColor("#070B10"));
            setContentView(sv);
        } catch (Throwable ignored) {}
    }

    private void eval(String js) {
        if (webView == null) return;
        webView.evaluateJavascript(js, null);
    }

    private void runOnJs(String fn, String... quotedArgs) {
        StringBuilder sb = new StringBuilder("window.");
        sb.append(fn).append("(");
        for (int i = 0; i < quotedArgs.length; i++) {
            if (i > 0) sb.append(",");
            sb.append(quotedArgs[i]);
        }
        sb.append(")");
        main.post(() -> eval(sb.toString()));
    }

    private static String base(String rawUrl) {
        String u = rawUrl == null ? "" : rawUrl.trim();
        while (u.endsWith("/")) u = u.substring(0, u.length() - 1);
        if (u.isEmpty()) return "";
        if (u.endsWith("/v1")) return u;
        return u + "/v1";
    }

    private static String readAll(InputStream in) {
        try {
            StringBuilder sb = new StringBuilder();
            BufferedReader br = new BufferedReader(new InputStreamReader(in, StandardCharsets.UTF_8));
            String line;
            while ((line = br.readLine()) != null) sb.append(line).append('\n');
            return sb.toString();
        } catch (Exception e) {
            return "";
        }
    }

    private static String errorMessage(int code, InputStream err, String fallback) {
        String body = readAll(err);
        try {
            JSONObject o = new JSONObject(body);
            JSONObject e = o.optJSONObject("error");
            if (e != null) return e.optString("message", fallback);
            Object es = o.opt("error");
            if (es instanceof String) return (String) es;
            if (o.has("message")) return o.optString("message");
            if (o.has("detail")) return o.optString("detail");
        } catch (Exception ignored) {}
        if (body.length() > 0 && body.length() < 300) return body.trim();
        return fallback + " (HTTP " + code + ")";
    }

    private class Bridge {

        @JavascriptInterface
        public String getConfig() {
            SharedPreferences sp = getSharedPreferences(PREFS, MODE_PRIVATE);
            try {
                JSONObject o = new JSONObject();
                o.put("url", sp.getString(PREF_URL, ""));
                o.put("key", sp.getString(PREF_KEY, ""));
                o.put("model", sp.getString(PREF_MODEL, ""));
                o.put("token", sp.getString(PREF_TOKEN, ""));
                o.put("user", sp.getString(PREF_USER, ""));
                return o.toString();
            } catch (Exception e) {
                return "{}";
            }
        }

        @JavascriptInterface
        public void setConfig(String url, String key, String model) {
            getSharedPreferences(PREFS, MODE_PRIVATE).edit()
                    .putString(PREF_URL, url == null ? "" : url.trim())
                    .putString(PREF_KEY, key == null ? "" : key.trim())
                    .putString(PREF_MODEL, model == null ? "" : model.trim())
                    .apply();
        }

        @JavascriptInterface
        public void saveToken(String token, String user) {
            getSharedPreferences(PREFS, MODE_PRIVATE).edit()
                    .putString(PREF_TOKEN, token == null ? "" : token.trim())
                    .putString(PREF_USER, user == null ? "" : user.trim())
                    .apply();
        }

        @JavascriptInterface
        public void copyText(String text) {
            main.post(() -> {
                try {
                    ClipboardManager cm = (ClipboardManager) getSystemService(Context.CLIPBOARD_SERVICE);
                    cm.setPrimaryClip(ClipData.newPlainText("Strata", text == null ? "" : text));
                    Toast.makeText(MainActivity.this, "已复制", Toast.LENGTH_SHORT).show();
                } catch (Exception ignored) {}
            });
        }

        @JavascriptInterface
        public void setSystemBars(boolean dark) {
            // dark = 深色主题 → 状态栏用浅色图标（APPEARANCE_LIGHT_* 关掉）
            main.post(() -> {
                try {
                    if (Build.VERSION.SDK_INT >= 30) {
                        WindowInsetsController c = getWindow().getInsetsController();
                        if (c == null) return;
                        int mask = WindowInsetsController.APPEARANCE_LIGHT_STATUS_BARS
                                | WindowInsetsController.APPEARANCE_LIGHT_NAVIGATION_BARS;
                        c.setSystemBarsAppearance(dark ? 0 : mask, mask);
                    }
                } catch (Throwable ignored) {}
            });
        }

        @JavascriptInterface
        public void toast(String msg) {
            main.post(() -> Toast.makeText(MainActivity.this, msg == null ? "" : msg, Toast.LENGTH_SHORT).show());
        }

        @JavascriptInterface
        public void fetchModels(String url, String key) {
            io.execute(() -> {
                HttpURLConnection conn = null;
                try {
                    String b = base(url);
                    if (b.isEmpty()) { runOnJs("onModels", "false", JSONObject.quote("请先填写服务地址")); return; }
                    conn = (HttpURLConnection) new URL(b + "/models").openConnection();
                    conn.setConnectTimeout(12000);
                    conn.setReadTimeout(20000);
                    conn.setRequestMethod("GET");
                    conn.setRequestProperty("Accept", "application/json");
                    if (key != null && !key.trim().isEmpty()) conn.setRequestProperty("Authorization", "Bearer " + key.trim());
                    int code = conn.getResponseCode();
                    if (code < 200 || code >= 300) {
                        String msg = errorMessage(code, conn.getErrorStream(), "拉取模型列表失败");
                        runOnJs("onModels", "false", JSONObject.quote(msg));
                        return;
                    }
                    String body = readAll(conn.getInputStream());
                    runOnJs("onModels", "true", JSONObject.quote(body));
                } catch (Exception e) {
                    runOnJs("onModels", "false", JSONObject.quote("连不上：" + e.getMessage()));
                } finally {
                    if (conn != null) conn.disconnect();
                }
            });
        }

        @JavascriptInterface
        public void send(String payloadJson) {
            io.execute(() -> streamChat(payloadJson));
        }

        @JavascriptInterface
        public void abort() {
            chatCancelled.set(true);
            HttpURLConnection c = chatConn;
            if (c != null) c.disconnect();
        }

        @JavascriptInterface
        public void pickImage() {
            main.post(() -> {
                try {
                    Intent it = new Intent(Intent.ACTION_GET_CONTENT);
                    it.setType("image/*");
                    it.addCategory(Intent.CATEGORY_OPENABLE);
                    startActivityForResult(Intent.createChooser(it, "选择图片"), REQ_PICK_IMAGE);
                } catch (Exception e) {
                    Toast.makeText(MainActivity.this, "打不开图库：" + e.getMessage(), Toast.LENGTH_SHORT).show();
                }
            });
        }

        @JavascriptInterface
        public String takeImage() {
            String s = pendingImage;
            pendingImage = null;
            return s == null ? "" : s;
        }

        /** 无障碍服务（手机操作）是否已开。 */
        @JavascriptInterface
        public boolean opsReady() {
            return StrataAccessibilityService.instance != null;
        }

        /** 跳到系统无障碍设置页，让用户手动给 Strata 开「手机操作」服务。 */
        @JavascriptInterface
        public void openOpsSettings() {
            main.post(() -> {
                try {
                    Intent it = new Intent(android.provider.Settings.ACTION_ACCESSIBILITY_SETTINGS);
                    it.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
                    startActivity(it);
                } catch (Exception e) {
                    Toast.makeText(MainActivity.this, "打不开无障碍设置：" + e.getMessage(), Toast.LENGTH_SHORT).show();
                }
            });
        }

        // ================= ADB 通道（v3.3） =================

        /** ADB 状态：connected / pair(是否能连) 等。 */
        @JavascriptInterface
        public String adbStatus() {
            try {
                StrataAdb adb = StrataAdb.get(MainActivity.this);
                JSONObject o = new JSONObject();
                o.put("connected", adb.isConnected());
                return o.toString();
            } catch (Throwable t) {
                return "{\"connected\":false,\"error\":" + JSONObject.quote(String.valueOf(t.getMessage())) + "}";
            }
        }

        /** 用 6 位配对码配对：host 可为空（默认 127.0.0.1），port 是配对端口。 */
        @JavascriptInterface
        public void adbPair(final String cbId, final String host, final int port, final String code) {
            io.execute(() -> {
                String err = null;
                try {
                    err = StrataAdb.get(MainActivity.this).pairDevice(host, port, code == null ? "" : code);
                } catch (Throwable t) {
                    err = "配对异常：" + t.getMessage();
                }
                final String e = err;
                runOnJs("onAdbResult", JSONObject.quote(cbId == null ? "" : cbId),
                        e == null ? "true" : "false", JSONObject.quote(e == null ? "{}" : "{\"error\":" + JSONObject.quote(e) + "}"));
            });
        }

        /** 连接无线调试：port<=0 时用 mDNS 自动找。 */
        @JavascriptInterface
        public void adbConnect(final String cbId, final String host, final int port) {
            io.execute(() -> {
                String err = null;
                try {
                    err = StrataAdb.get(MainActivity.this).connectDevice(MainActivity.this, host, port);
                } catch (Throwable t) {
                    err = "连接异常：" + t.getMessage();
                }
                final String e = err;
                boolean ok = e == null;
                runOnJs("onAdbResult", JSONObject.quote(cbId == null ? "" : cbId),
                        ok ? "true" : "false",
                        JSONObject.quote(ok ? "{\"connected\":true}" : "{\"error\":" + JSONObject.quote(e) + "}"));
            });
        }

        @JavascriptInterface
        public void adbDisconnect() {
            io.execute(() -> {
                try { StrataAdb.get(MainActivity.this).disconnect(); } catch (Throwable ignored) {}
            });
        }

        /** 执行一条 shell 命令，结果经 onToolResult(cbId, ok, json) 回去。 */
        @JavascriptInterface
        public void adbShell(final String cbId, final String cmd) {
            io.execute(() -> {
                String r;
                try {
                    r = StrataAdb.get(MainActivity.this).execShell(cmd, 60000);
                } catch (Throwable t) {
                    r = "{\"ok\":false,\"error\":" + JSONObject.quote("ADB 执行异常：" + t.getMessage()) + "}";
                }
                final String out = r;
                boolean ok = true;
                try { ok = new JSONObject(out).optBoolean("ok", true); } catch (Exception ignored) {}
                runOnJs("onToolResult", JSONObject.quote(cbId == null ? "" : cbId),
                        ok ? "true" : "false", JSONObject.quote(out));
            });
        }

        /** 打开 设置 → 开发者选项 → 无线调试（不同机型可能打不开，兜底到 开发者选项 或 设置）。 */
        @JavascriptInterface
        public void openWirelessDebugSettings() {
            main.post(() -> {
                try {
                    Intent it = new Intent("android.settings.WIRELESS_DEBUGGING_SETTINGS");
                    it.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
                    startActivity(it);
                } catch (Exception e1) {
                    try {
                        Intent it = new Intent(android.provider.Settings.ACTION_APPLICATION_DEVELOPMENT_SETTINGS);
                        it.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
                        startActivity(it);
                    } catch (Exception e2) {
                        try {
                            Intent it = new Intent(android.provider.Settings.ACTION_SETTINGS);
                            it.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
                            startActivity(it);
                        } catch (Exception e3) {
                            Toast.makeText(MainActivity.this, "打不开设置", Toast.LENGTH_SHORT).show();
                        }
                    }
                }
            });
        }

        /** 执行一个手机操作工具，结果回给 JS 的 onToolResult(cbId, ok, resultJson)。 */
        @JavascriptInterface
        public void opsTool(final String cbId, final String name, final String argsJson) {
            if ("adb_shell".equals(name)) {
                JSONObject aa;
                String cmd = "";
                try {
                    aa = new JSONObject(argsJson == null || argsJson.trim().isEmpty() ? "{}" : argsJson);
                    cmd = aa.optString("cmd", "");
                } catch (Exception ignored) {}
                adbShell(cbId, cmd);
                return;
            }
            StrataAccessibilityService svc = StrataAccessibilityService.instance;
            if (svc == null) {
                runOnJs("onToolResult", JSONObject.quote(cbId), "false",
                        JSONObject.quote("{\"ok\":false,\"error\":\"无障碍服务没开：请到 系统设置→无障碍 里打开「Strata 手机操作」\"}"));
                return;
            }
            JSONObject args;
            try {
                args = new JSONObject(argsJson == null || argsJson.trim().isEmpty() ? "{}" : argsJson);
            } catch (Exception e) {
                args = new JSONObject();
            }
            svc.exec(name, args, (ok, result) -> runOnJs("onToolResult", JSONObject.quote(cbId), ok ? "true" : "false",
                    JSONObject.quote(result == null ? "{}" : result)));
        }
    }

    @Override
    protected void onActivityResult(int requestCode, int resultCode, Intent data) {
        super.onActivityResult(requestCode, resultCode, data);
        if (requestCode != REQ_PICK_IMAGE) return;
        if (resultCode != RESULT_OK || data == null || data.getData() == null) return;
        final Uri uri = data.getData();
        io.execute(() -> {
            try {
                String d = encodeImage(uri);
                if (d == null) { runOnJs("onImageError", JSONObject.quote("图片读不出来")); return; }
                pendingImage = d;
                runOnJs("onImagePicked", "true");
            } catch (Throwable e) {
                runOnJs("onImageError", JSONObject.quote("图片处理失败：" + e.getMessage()));
            }
        });
    }

    /** 读图 -> 缩到最长边 1280 -> 白底 JPEG -> data URL。 */
    private String encodeImage(Uri uri) throws Exception {
        BitmapFactory.Options o = new BitmapFactory.Options();
        o.inJustDecodeBounds = true;
        try (InputStream in = getContentResolver().openInputStream(uri)) {
            BitmapFactory.decodeStream(in, null, o);
        }
        if (o.outWidth <= 0 || o.outHeight <= 0) return null;
        int maxSide = 1280;
        int longest = Math.max(o.outWidth, o.outHeight);
        int sample = 1;
        while (longest / (sample * 2) >= maxSide) sample *= 2;
        BitmapFactory.Options o2 = new BitmapFactory.Options();
        o2.inSampleSize = sample;
        Bitmap bmp;
        try (InputStream in = getContentResolver().openInputStream(uri)) {
            bmp = BitmapFactory.decodeStream(in, null, o2);
        }
        if (bmp == null) return null;
        if (Math.max(bmp.getWidth(), bmp.getHeight()) > maxSide) {
            float sc = maxSide / (float) Math.max(bmp.getWidth(), bmp.getHeight());
            Bitmap s = Bitmap.createScaledBitmap(bmp,
                    Math.max(1, Math.round(bmp.getWidth() * sc)),
                    Math.max(1, Math.round(bmp.getHeight() * sc)), true);
            if (s != bmp) bmp.recycle();
            bmp = s;
        }
        Bitmap flat = Bitmap.createBitmap(bmp.getWidth(), bmp.getHeight(), Bitmap.Config.ARGB_8888);
        Canvas cv = new Canvas(flat);
        cv.drawColor(Color.WHITE);
        cv.drawBitmap(bmp, 0, 0, null);
        bmp.recycle();
        int q = 82;
        byte[] bytes;
        while (true) {
            ByteArrayOutputStream bo = new ByteArrayOutputStream();
            flat.compress(Bitmap.CompressFormat.JPEG, q, bo);
            bytes = bo.toByteArray();
            if (bytes.length <= 1500000 || q <= 40) break;
            q -= 12;
        }
        flat.recycle();
        return "data:image/jpeg;base64," + Base64.encodeToString(bytes, Base64.NO_WRAP);
    }

    private void streamChat(String payloadJson) {
        String id = "c";
        HttpURLConnection conn = null;
        try {
            JSONObject payload = new JSONObject(payloadJson);
            id = payload.optString("id", "c");
            String url = payload.optString("url", "");
            String key = payload.optString("key", "");
            String model = payload.optString("model", "");
            JSONArray messages = payload.optJSONArray("messages");

            String b = base(url);
            if (b.isEmpty()) { runOnJs("onError", JSONObject.quote(id), JSONObject.quote("请先填写服务地址")); return; }
            if (model == null || model.trim().isEmpty()) { runOnJs("onError", JSONObject.quote(id), JSONObject.quote("请先选择模型")); return; }

            JSONObject reqBody = new JSONObject();
            reqBody.put("model", model);
            reqBody.put("stream", true);
            reqBody.put("messages", messages == null ? new JSONArray() : messages);
            String effort = payload.optString("effort", "");
            if (effort != null && !effort.trim().isEmpty()) reqBody.put("reasoning_effort", effort.trim());
            try {
                JSONArray tools = payload.optJSONArray("tools");
                if (tools != null && tools.length() > 0) {
                    reqBody.put("tools", tools);
                    reqBody.put("tool_choice", "auto");
                }
            } catch (Exception ignored) {}
            JSONObject so = new JSONObject();
            so.put("include_usage", true);
            reqBody.put("stream_options", so);

            chatCancelled.set(false);
            streaming = true;
            conn = (HttpURLConnection) new URL(b + "/chat/completions").openConnection();
            chatConn = conn;
            conn.setConnectTimeout(15000);
            conn.setReadTimeout(600000);
            conn.setRequestMethod("POST");
            conn.setDoOutput(true);
            conn.setRequestProperty("Content-Type", "application/json; charset=utf-8");
            conn.setRequestProperty("Accept", "text/event-stream");
            if (key != null && !key.trim().isEmpty()) conn.setRequestProperty("Authorization", "Bearer " + key.trim());

            byte[] out = reqBody.toString().getBytes(StandardCharsets.UTF_8);
            conn.setFixedLengthStreamingMode(out.length);
            try (OutputStream os = conn.getOutputStream()) {
                os.write(out);
            }

            int code = conn.getResponseCode();
            if (code < 200 || code >= 300) {
                String msg = errorMessage(code, conn.getErrorStream(), "请求失败");
                String qid = JSONObject.quote(id);
                runOnJs("onError", qid, JSONObject.quote(msg));
                return;
            }

            BufferedReader br = new BufferedReader(new InputStreamReader(conn.getInputStream(), StandardCharsets.UTF_8));
            StringBuilder full = new StringBuilder();
            StringBuilder pendingDt = new StringBuilder();
            StringBuilder pendingContent = new StringBuilder();
            StringBuilder pendingReasoning = new StringBuilder();
            String line;
            String error = null;
            JSONObject usage = null;
            JSONObject timings = null;
            // 工具调用（流式分片）：index -> {id, name, arguments}
            final java.util.TreeMap<Integer, JSONObject> tcAcc = new java.util.TreeMap<>();

            while ((line = br.readLine()) != null) {
                if (chatCancelled.get()) break;
                if (line.isEmpty() || !line.startsWith("data:")) continue;
                String data = line.substring(5).trim();
                if (data.equals("[DONE]")) break;
                JSONObject o;
                try { o = new JSONObject(data); } catch (Exception e) { continue; }
                if (o.has("error")) {
                    JSONObject e = o.optJSONObject("error");
                    error = e != null ? e.optString("message", data) : o.optString("error");
                    break;
                }
                JSONObject u = o.optJSONObject("usage");
                if (u != null) usage = u;
                JSONObject tm = o.optJSONObject("timings");
                if (tm != null) timings = tm;
                JSONArray choices = o.optJSONArray("choices");
                if (choices == null || choices.length() == 0) continue;
                JSONObject ch = choices.optJSONObject(0);
                if (ch == null) continue;
                JSONObject delta = ch.optJSONObject("delta");
                if (delta == null) continue;
                Object rc = delta.opt("reasoning_content");
                if (rc instanceof String && !((String) rc).isEmpty()) {
                    pendingReasoning.append((String) rc);
                    if (pendingReasoning.length() >= 6) {
                        runOnJs("onReasoning", JSONObject.quote(id), JSONObject.quote(pendingReasoning.toString()));
                        pendingReasoning.setLength(0);
                    }
                }
                Object c = delta.opt("content");
                String piece = "";
                if (c instanceof String) piece = (String) c;
                else if (c instanceof JSONArray) {
                    JSONArray arr = (JSONArray) c;
                    for (int i = 0; i < arr.length(); i++) {
                        JSONObject p = arr.optJSONObject(i);
                        if (p != null) piece += p.optString("text", "");
                    }
                }
                if (!piece.isEmpty()) {
                    full.append(piece);
                    pendingContent.append(piece);
                    if (pendingContent.length() >= 6) {
                        runOnJs("onDelta", JSONObject.quote(id), JSONObject.quote(pendingContent.toString()));
                        pendingContent.setLength(0);
                    }
                }
                // 工具调用分片
                JSONArray dts = delta.optJSONArray("tool_calls");
                if (dts != null) {
                    for (int ti = 0; ti < dts.length(); ti++) {
                        JSONObject tco = dts.optJSONObject(ti);
                        if (tco == null) continue;
                        int idx = tco.optInt("index", tcAcc.size());
                        JSONObject acc = tcAcc.get(idx);
                        if (acc == null) {
                            acc = new JSONObject();
                            acc.put("id", "");
                            acc.put("name", "");
                            acc.put("arguments", "");
                            tcAcc.put(idx, acc);
                        }
                        String tid = tco.optString("id", "");
                        if (!tid.isEmpty()) acc.put("id", tid);
                        JSONObject fn = tco.optJSONObject("function");
                        if (fn != null) {
                            String fnName = fn.optString("name", "");
                            if (!fnName.isEmpty()) acc.put("name", fnName);
                            String fa = fn.optString("arguments", "");
                            if (fa != null && !fa.isEmpty()) {
                                acc.put("arguments", acc.optString("arguments", "") + fa);
                            }
                        }
                    }
                }
            }

            if (chatCancelled.get()) {
                if (pendingReasoning.length() > 0) runOnJs("onReasoning", JSONObject.quote(id), JSONObject.quote(pendingReasoning.toString()));
                if (pendingContent.length() > 0) runOnJs("onDelta", JSONObject.quote(id), JSONObject.quote(pendingContent.toString()));
                runOnJs("onDone", JSONObject.quote(id), "true");
                return;
            }
            if (error != null) {
                runOnJs("onError", JSONObject.quote(id), JSONObject.quote(error));
                return;
            }
            if (pendingReasoning.length() > 0) runOnJs("onReasoning", JSONObject.quote(id), JSONObject.quote(pendingReasoning.toString()));
            if (pendingContent.length() > 0) runOnJs("onDelta", JSONObject.quote(id), JSONObject.quote(pendingContent.toString()));
            JSONObject stats = new JSONObject();
            if (usage != null) stats.put("usage", usage);
            if (timings != null) stats.put("timings", timings);
            JSONArray tcArr = new JSONArray();
            for (JSONObject acc : tcAcc.values()) {
                try {
                    JSONObject t = new JSONObject();
                    String tid = acc.optString("id", "");
                    if (tid.isEmpty()) tid = "call_" + id + "_" + tcArr.length();
                    t.put("id", tid);
                    t.put("name", acc.optString("name", ""));
                    t.put("arguments", acc.optString("arguments", ""));
                    tcArr.put(t);
                } catch (Exception ignored) {}
            }
            runOnJs("onDone", JSONObject.quote(id), "false", JSONObject.quote(stats.toString()), JSONObject.quote(tcArr.toString()));
        } catch (Exception e) {
            if (chatCancelled.get()) {
                runOnJs("onDone", JSONObject.quote(id), "true");
            } else {
                runOnJs("onError", JSONObject.quote(id), JSONObject.quote(e.getMessage() == null ? "网络错误" : e.getMessage()));
            }
        } finally {
            streaming = false;
            if (conn != null) conn.disconnect();
            chatConn = null;
        }
    }

    @Override
    protected void onDestroy() {
        try { if (webView != null) { webView.removeJavascriptInterface("StrataNative"); webView.destroy(); } } catch (Exception ignored) {}
        try { io.shutdownNow(); } catch (Exception ignored) {}
        super.onDestroy();
    }
}
