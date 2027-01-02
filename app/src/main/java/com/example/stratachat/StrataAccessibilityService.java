package com.example.stratachat;

import android.accessibilityservice.AccessibilityService;
import android.accessibilityservice.GestureDescription;
import android.content.Context;
import android.content.Intent;
import android.content.pm.PackageManager;
import android.content.pm.ResolveInfo;
import android.graphics.Bitmap;
import android.graphics.Path;
import android.graphics.Rect;
import android.hardware.HardwareBuffer;
import android.os.BatteryManager;
import android.os.Build;
import android.os.Bundle;
import android.os.Handler;
import android.os.Looper;
import android.util.Base64;
import android.util.DisplayMetrics;
import android.view.Display;
import android.view.WindowManager;
import android.view.accessibility.AccessibilityEvent;
import android.view.accessibility.AccessibilityNodeInfo;
import android.net.Uri;

import org.json.JSONObject;

import java.io.ByteArrayOutputStream;
import java.util.ArrayList;
import java.util.HashSet;
import java.util.List;

/**
 * Strata 的手机操作服务：给模型提供看屏幕、点按滑动、输入文字、打开应用等工具。
 * 由用户在 系统设置 -> 无障碍 里手动开启。
 */
public class StrataAccessibilityService extends AccessibilityService {

    public static volatile StrataAccessibilityService instance;

    public interface Done {
        void done(boolean ok, String result);
    }

    private final Handler main = new Handler(Looper.getMainLooper());

    @Override
    protected void onServiceConnected() {
        super.onServiceConnected();
        instance = this;
    }

    @Override
    public boolean onUnbind(Intent intent) {
        instance = null;
        return super.onUnbind(intent);
    }

    @Override
    public void onDestroy() {
        instance = null;
        super.onDestroy();
    }

    @Override
    public void onAccessibilityEvent(AccessibilityEvent event) {}

    @Override
    public void onInterrupt() {}

    private static void fail(Done done, String msg) {
        try {
            JSONObject o = new JSONObject();
            o.put("ok", false);
            o.put("error", msg == null ? "" : msg);
            done.done(false, o.toString());
        } catch (Exception e) {
            done.done(false, "{\"ok\":false}");
        }
    }

    public void exec(final String name, final JSONObject a, final Done done) {
        main.post(() -> {
            try {
                dispatch(name == null ? "" : name, a == null ? new JSONObject() : a, done);
            } catch (Throwable t) {
                fail(done, t.getClass().getSimpleName() + ": " + t.getMessage());
            }
        });
    }

    private void dispatch(String name, JSONObject a, Done done) {
        switch (name) {
            case "phone_state": done.done(true, stateJson()); return;
            case "ui_tree": uiTree(a, done); return;
            case "tap": tapTool(a, done); return;
            case "long_press": longPress(a, done); return;
            case "swipe": swipeTool(a, done); return;
            case "input_text": inputText(a, done); return;
            case "press_key": pressKey(a, done); return;
            case "open_app": openApp(a, done); return;
            case "list_apps": listApps(done); return;
            case "open_url": openUrl(a, done); return;
            case "screenshot": screenshot(done); return;
            default: fail(done, "不认识的工具：" + name);
        }
    }

    // ---------- 基础 ----------

    private static String clip(String s, int max) {
        if (s == null) return "";
        s = s.replace('\n', ' ').replace('\r', ' ').replace('|', '/').trim();
        if (s.length() > max) s = s.substring(0, max) + "…";
        return s;
    }

    private String stateJson() {
        try {
            JSONObject o = new JSONObject();
            o.put("ok", true);
            try {
                DisplayMetrics dm = new DisplayMetrics();
                WindowManager wm = (WindowManager) getSystemService(Context.WINDOW_SERVICE);
                if (wm != null && wm.getDefaultDisplay() != null) {
                    wm.getDefaultDisplay().getRealMetrics(dm);
                    o.put("width", dm.widthPixels);
                    o.put("height", dm.heightPixels);
                    o.put("density", dm.density);
                }
            } catch (Throwable ignored) {}
            String pkg = "";
            try {
                AccessibilityNodeInfo root = getRootInActiveWindow();
                if (root != null && root.getPackageName() != null) pkg = root.getPackageName().toString();
            } catch (Throwable ignored) {}
            o.put("foreground_package", pkg);
            o.put("sdk", Build.VERSION.SDK_INT);
            try {
                Intent b = registerReceiver(null, new android.content.IntentFilter(Intent.ACTION_BATTERY_CHANGED));
                if (b != null) {
                    int level = b.getIntExtra(BatteryManager.EXTRA_LEVEL, -1);
                    int scale = b.getIntExtra(BatteryManager.EXTRA_SCALE, -1);
                    if (level >= 0 && scale > 0) o.put("battery", Math.round(level * 100f / scale));
                }
            } catch (Throwable ignored) {}
            return o.toString();
        } catch (Throwable t) {
            return "{\"ok\":true}";
        }
    }

    // ---------- 读屏 ----------

    private void uiTree(JSONObject a, Done done) {
        int limit = a.optInt("limit", 120);
        if (limit <= 0) limit = 120;
        if (limit > 400) limit = 400;
        AccessibilityNodeInfo root = getRootInActiveWindow();
        if (root == null) {
            fail(done, "拿不到当前窗口（可能锁屏中，或当前界面不允许读取）");
            return;
        }
        String pkg = root.getPackageName() == null ? "" : root.getPackageName().toString();
        StringBuilder sb = new StringBuilder();
        int printed = 0;
        int total = 0;
        int depth = 0;
        ArrayList<AccessibilityNodeInfo> cur = new ArrayList<>();
        ArrayList<AccessibilityNodeInfo> next = new ArrayList<>();
        cur.add(root);
        while (!cur.isEmpty() && printed < limit && depth < 40 && total < 4000) {
            next.clear();
            for (int i = 0; i < cur.size() && printed < limit && total < 4000; i++) {
                AccessibilityNodeInfo n = cur.get(i);
                if (n == null) continue;
                total++;
                if (!n.isVisibleToUser()) continue;
                String text = n.getText() == null ? "" : n.getText().toString();
                String desc = n.getContentDescription() == null ? "" : n.getContentDescription().toString();
                String hint = "";
                if (Build.VERSION.SDK_INT >= 26 && n.getHintText() != null) hint = n.getHintText().toString();
                boolean click = n.isClickable();
                boolean editable = n.isEditable();
                boolean scroll = n.isScrollable();
                boolean checkable = n.isCheckable();
                boolean interesting = !text.isEmpty() || !desc.isEmpty() || click || editable || scroll || checkable;
                if (interesting) {
                    Rect r = new Rect();
                    n.getBoundsInScreen(r);
                    String cls = n.getClassName() == null ? "" : n.getClassName().toString();
                    int dot = cls.lastIndexOf('.');
                    if (dot >= 0) cls = cls.substring(dot + 1);
                    sb.append(printed).append(' ').append(cls);
                    if (!text.isEmpty()) sb.append(" \"").append(clip(text, 70)).append('"');
                    if (!desc.isEmpty() && !desc.equals(text)) sb.append(" desc=\"").append(clip(desc, 50)).append('"');
                    if (!hint.isEmpty() && !hint.equals(text)) sb.append(" hint=\"").append(clip(hint, 40)).append('"');
                    String id = n.getViewIdResourceName();
                    if (id != null && !id.isEmpty()) {
                        int slash = id.lastIndexOf('/');
                        if (slash >= 0) id = id.substring(slash + 1);
                        sb.append(" id=").append(id);
                    }
                    if (click || editable || scroll || checkable) {
                        sb.append(" [");
                        if (click) sb.append('C');
                        if (n.isLongClickable()) sb.append('L');
                        if (editable) sb.append('E');
                        if (scroll) sb.append('S');
                        if (checkable) sb.append(n.isChecked() ? '+' : '-');
                        if (n.isFocused()) sb.append('F');
                        if (!n.isEnabled()) sb.append('x');
                        sb.append(']');
                    }
                    sb.append(" [").append(r.left).append(',').append(r.top).append(',').append(r.right).append(',').append(r.bottom).append(']');
                    sb.append(" c(").append((r.left + r.right) / 2).append(',').append((r.top + r.bottom) / 2).append(')');
                    sb.append('\n');
                    printed++;
                }
                int cc = n.getChildCount();
                for (int k = 0; k < cc; k++) {
                    AccessibilityNodeInfo ch = n.getChild(k);
                    if (ch != null) next.add(ch);
                }
            }
            ArrayList<AccessibilityNodeInfo> tmp = cur;
            cur = next;
            next = tmp;
            depth++;
        }
        try {
            JSONObject o = new JSONObject();
            o.put("ok", true);
            o.put("package", pkg);
            o.put("count", printed);
            o.put("nodes", sb.toString());
            done.done(true, o.toString());
        } catch (Exception e) {
            fail(done, "组装结果失败：" + e.getMessage());
        }
    }

    // ---------- 手势 ----------

    private void gesture(final Path p, long ms, final Done done) {
        if (ms < 1) ms = 1;
        if (ms > 60000) ms = 60000;
        GestureDescription.StrokeDescription st = new GestureDescription.StrokeDescription(p, 0, ms);
        GestureDescription gd = new GestureDescription.Builder().addStroke(st).build();
        boolean ok = dispatchGesture(gd, new GestureDescription.GestureResultCallback() {
            @Override
            public void onCompleted(GestureDescription g) {
                main.postDelayed(() -> {
                    try {
                        JSONObject o = new JSONObject();
                        o.put("ok", true);
                        done.done(true, o.toString());
                    } catch (Exception ignored) {}
                }, 320);
            }

            @Override
            public void onCancelled(GestureDescription g) {
                fail(done, "手势被系统取消");
            }
        }, null);
        if (!ok) fail(done, "系统没接受手势（dispatchGesture=false）");
    }

    private void gestureTap(int x, int y, long ms, Done done) {
        Path p = new Path();
        p.moveTo(x, y);
        gesture(p, ms, done);
    }

    private void tapTool(JSONObject a, Done done) {
        String text = a.optString("text", "").trim();
        if (!text.isEmpty()) {
            int index = Math.max(0, a.optInt("index", 0));
            tapByText(text, index, done);
            return;
        }
        if (!a.has("x") || !a.has("y")) {
            fail(done, "要给 x,y 或者 text");
            return;
        }
        final int x = a.optInt("x", 0), y = a.optInt("y", 0);
        gestureTap(x, y, 60, done);
    }

    private void tapByText(String q, int index, Done done) {
        AccessibilityNodeInfo root = getRootInActiveWindow();
        if (root == null) {
            fail(done, "拿不到当前窗口");
            return;
        }
        List<AccessibilityNodeInfo> hits = new ArrayList<>();
        ArrayList<AccessibilityNodeInfo> cur = new ArrayList<>();
        ArrayList<AccessibilityNodeInfo> next = new ArrayList<>();
        cur.add(root);
        int depth = 0;
        int scanned = 0;
        while (!cur.isEmpty() && depth < 40 && scanned < 4000 && hits.size() < 60) {
            next.clear();
            for (int i = 0; i < cur.size(); i++) {
                AccessibilityNodeInfo n = cur.get(i);
                if (n == null) continue;
                scanned++;
                if (n.isVisibleToUser()) {
                    String t = n.getText() == null ? "" : n.getText().toString();
                    String d = n.getContentDescription() == null ? "" : n.getContentDescription().toString();
                    if (t.contains(q) || d.contains(q)) hits.add(n);
                }
                for (int k = 0; k < n.getChildCount(); k++) {
                    AccessibilityNodeInfo ch = n.getChild(k);
                    if (ch != null) next.add(ch);
                }
            }
            ArrayList<AccessibilityNodeInfo> tmp = cur;
            cur = next;
            next = tmp;
            depth++;
        }
        if (hits.isEmpty()) {
            fail(done, "屏幕上没看到包含「" + q + "」的控件（先 ui_tree 看看）");
            return;
        }
        if (index >= hits.size()) index = hits.size() - 1;
        AccessibilityNodeInfo node = hits.get(index);
        AccessibilityNodeInfo n = node;
        AccessibilityNodeInfo clickable = null;
        while (n != null) {
            if (n.isClickable() && n.isEnabled()) {
                clickable = n;
                break;
            }
            n = n.getParent();
        }
        if (clickable != null) {
            boolean clicked = clickable.performAction(AccessibilityNodeInfo.ACTION_CLICK);
            if (clicked) {
                main.postDelayed(() -> {
                    try {
                        JSONObject o = new JSONObject();
                        o.put("ok", true);
                        o.put("clicked", q);
                        done.done(true, o.toString());
                    } catch (Exception ignored) {}
                }, 350);
                return;
            }
        }
        Rect r = new Rect();
        node.getBoundsInScreen(r);
        gestureTap((r.left + r.right) / 2, (r.top + r.bottom) / 2, 60, done);
    }

    private void longPress(JSONObject a, Done done) {
        if (!a.has("x") || !a.has("y")) {
            fail(done, "要给 x,y");
            return;
        }
        int x = a.optInt("x", 0), y = a.optInt("y", 0);
        int ms = a.optInt("ms", 600);
        Path p = new Path();
        p.moveTo(x, y);
        gesture(p, ms, done);
    }

    private void swipeTool(JSONObject a, Done done) {
        if (!a.has("x1") || !a.has("y1") || !a.has("x2") || !a.has("y2")) {
            fail(done, "要给 x1,y1,x2,y2");
            return;
        }
        Path p = new Path();
        p.moveTo(a.optInt("x1", 0), a.optInt("y1", 0));
        p.lineTo(a.optInt("x2", 0), a.optInt("y2", 0));
        gesture(p, a.optInt("ms", 300), done);
    }

    // ---------- 输入 ----------

    private AccessibilityNodeInfo findEditable(AccessibilityNodeInfo root) {
        AccessibilityNodeInfo first = null;
        ArrayList<AccessibilityNodeInfo> cur = new ArrayList<>();
        ArrayList<AccessibilityNodeInfo> next = new ArrayList<>();
        cur.add(root);
        int depth = 0;
        int scanned = 0;
        while (!cur.isEmpty() && depth < 40 && scanned < 4000) {
            next.clear();
            for (int i = 0; i < cur.size(); i++) {
                AccessibilityNodeInfo n = cur.get(i);
                if (n == null) continue;
                scanned++;
                if (n.isEditable() && n.isVisibleToUser()) {
                    if (n.isFocused()) return n;
                    if (first == null) first = n;
                }
                for (int k = 0; k < n.getChildCount(); k++) {
                    AccessibilityNodeInfo ch = n.getChild(k);
                    if (ch != null) next.add(ch);
                }
            }
            ArrayList<AccessibilityNodeInfo> tmp = cur;
            cur = next;
            next = tmp;
            depth++;
        }
        return first;
    }

    private boolean setNodeText(AccessibilityNodeInfo n, String text) {
        if (n == null) return false;
        try {
            n.performAction(AccessibilityNodeInfo.ACTION_FOCUS);
        } catch (Throwable ignored) {}
        Bundle b = new Bundle();
        b.putCharSequence(AccessibilityNodeInfo.ACTION_ARGUMENT_SET_TEXT_CHARSEQUENCE, text);
        try {
            return n.performAction(AccessibilityNodeInfo.ACTION_SET_TEXT, b);
        } catch (Throwable t) {
            return false;
        }
    }

    private void inputText(JSONObject a, Done done) {
        final String text = a.optString("text", "");
        AccessibilityNodeInfo root = getRootInActiveWindow();
        if (root == null) {
            fail(done, "拿不到当前窗口");
            return;
        }
        AccessibilityNodeInfo n = findEditable(root);
        if (n == null) {
            fail(done, "屏幕上没找到可输入的框");
            return;
        }
        if (setNodeText(n, text)) {
            main.postDelayed(() -> {
                try {
                    JSONObject o = new JSONObject();
                    o.put("ok", true);
                    done.done(true, o.toString());
                } catch (Exception ignored) {}
            }, 250);
            return;
        }
        Rect r = new Rect();
        n.getBoundsInScreen(r);
        Path p = new Path();
        p.moveTo((r.left + r.right) / 2, (r.top + r.bottom) / 2);
        GestureDescription.StrokeDescription st = new GestureDescription.StrokeDescription(p, 0, 60);
        final GestureDescription gd = new GestureDescription.Builder().addStroke(st).build();
        dispatchGesture(gd, new GestureDescription.GestureResultCallback() {
            @Override
            public void onCompleted(GestureDescription g) {
                main.postDelayed(() -> {
                    AccessibilityNodeInfo r2 = getRootInActiveWindow();
                    AccessibilityNodeInfo n2 = r2 == null ? null : findEditable(r2);
                    if (n2 != null && setNodeText(n2, text)) {
                        try {
                            JSONObject o = new JSONObject();
                            o.put("ok", true);
                            done.done(true, o.toString());
                        } catch (Exception ignored) {}
                    } else {
                        fail(done, "输入框不接受直接填字；可以先 tap 它点出键盘，再用 input_text，或用其他办法");
                    }
                }, 450);
            }

            @Override
            public void onCancelled(GestureDescription g) {
                fail(done, "手势被取消");
            }
        }, null);
    }

    // ---------- 系统 ----------

    private void pressKey(JSONObject a, Done done) {
        String k = a.optString("key", "").toLowerCase();
        int act;
        switch (k) {
            case "back": act = GLOBAL_ACTION_BACK; break;
            case "home": act = GLOBAL_ACTION_HOME; break;
            case "recents": act = GLOBAL_ACTION_RECENTS; break;
            case "notifications": act = GLOBAL_ACTION_NOTIFICATIONS; break;
            case "quicksettings": act = GLOBAL_ACTION_QUICK_SETTINGS; break;
            case "lock": act = GLOBAL_ACTION_LOCK_SCREEN; break;
            default:
                fail(done, "不认识的按键：" + k + "（可用 back/home/recents/notifications/quicksettings/lock）");
                return;
        }
        boolean ok = performGlobalAction(act);
        if (!ok) {
            fail(done, "系统没有执行这个按键");
            return;
        }
        main.postDelayed(() -> {
            try {
                JSONObject o = new JSONObject();
                o.put("ok", true);
                o.put("key", k);
                done.done(true, o.toString());
            } catch (Exception ignored) {}
        }, 350);
    }

    private void openApp(JSONObject a, Done done) {
        String q = a.optString("app", "").trim();
        if (q.isEmpty()) {
            fail(done, "要给 app（应用名或包名）");
            return;
        }
        PackageManager pm = getPackageManager();
        Intent it = null;
        String label = "";
        try {
            it = pm.getLaunchIntentForPackage(q);
        } catch (Throwable ignored) {}
        if (it == null) {
            Intent mainI = new Intent(Intent.ACTION_MAIN).addCategory(Intent.CATEGORY_LAUNCHER);
            List<ResolveInfo> list = null;
            try {
                list = pm.queryIntentActivities(mainI, 0);
            } catch (Throwable ignored) {}
            if (list != null) {
                String ql = q.toLowerCase();
                for (int i = 0; i < list.size(); i++) {
                    ResolveInfo ri = list.get(i);
                    if (ri == null || ri.activityInfo == null) continue;
                    CharSequence lb = ri.loadLabel(pm);
                    String lbs = lb == null ? "" : lb.toString();
                    String pn = ri.activityInfo.packageName;
                    if (lbs.equalsIgnoreCase(q) || pn.equalsIgnoreCase(q)) {
                        it = new Intent(Intent.ACTION_MAIN).addCategory(Intent.CATEGORY_LAUNCHER)
                                .setClassName(pn, ri.activityInfo.name);
                        label = lbs;
                        break;
                    }
                }
                if (it == null) {
                    for (int i = 0; i < list.size(); i++) {
                        ResolveInfo ri = list.get(i);
                        if (ri == null || ri.activityInfo == null) continue;
                        CharSequence lb = ri.loadLabel(pm);
                        String lbs = lb == null ? "" : lb.toString();
                        if (lbs.toLowerCase().contains(ql) || ri.activityInfo.packageName.toLowerCase().contains(ql)) {
                            it = new Intent(Intent.ACTION_MAIN).addCategory(Intent.CATEGORY_LAUNCHER)
                                    .setClassName(ri.activityInfo.packageName, ri.activityInfo.name);
                            label = lbs;
                            break;
                        }
                    }
                }
            }
        }
        if (it == null) {
            fail(done, "找不到应用：" + q);
            return;
        }
        try {
            it.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
            startActivity(it);
        } catch (Throwable t) {
            fail(done, "打开失败：" + t.getMessage());
            return;
        }
        final String fl = label;
        main.postDelayed(() -> {
            try {
                JSONObject o = new JSONObject();
                o.put("ok", true);
                o.put("launched", q);
                if (!fl.isEmpty()) o.put("label", fl);
                done.done(true, o.toString());
            } catch (Exception ignored) {}
        }, 1200);
    }

    private void listApps(Done done) {
        try {
            PackageManager pm = getPackageManager();
            Intent mainI = new Intent(Intent.ACTION_MAIN).addCategory(Intent.CATEGORY_LAUNCHER);
            List<ResolveInfo> list = pm.queryIntentActivities(mainI, 0);
            StringBuilder sb = new StringBuilder();
            HashSet<String> seen = new HashSet<>();
            int count = 0;
            if (list != null) {
                for (int i = 0; i < list.size() && count < 160; i++) {
                    ResolveInfo ri = list.get(i);
                    if (ri == null || ri.activityInfo == null) continue;
                    String pn = ri.activityInfo.packageName;
                    if (!seen.add(pn)) continue;
                    CharSequence lb = ri.loadLabel(pm);
                    String lbs = lb == null ? pn : lb.toString();
                    sb.append(lbs).append(" | ").append(pn).append('\n');
                    count++;
                }
            }
            JSONObject o = new JSONObject();
            o.put("ok", true);
            o.put("count", count);
            o.put("apps", sb.toString());
            done.done(true, o.toString());
        } catch (Throwable t) {
            fail(done, "列应用失败：" + t.getMessage());
        }
    }

    private void openUrl(JSONObject a, Done done) {
        String u = a.optString("url", "").trim();
        if (!u.startsWith("http://") && !u.startsWith("https://")) {
            fail(done, "只接受 http/https 链接");
            return;
        }
        try {
            Intent it = new Intent(Intent.ACTION_VIEW, Uri.parse(u));
            it.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
            startActivity(it);
        } catch (Throwable t) {
            fail(done, "打开链接失败：" + t.getMessage());
            return;
        }
        main.postDelayed(() -> {
            try {
                JSONObject o = new JSONObject();
                o.put("ok", true);
                done.done(true, o.toString());
            } catch (Exception ignored) {}
        }, 800);
    }

    // ---------- 截图 ----------

    private void screenshot(Done done) {
        if (Build.VERSION.SDK_INT < 30) {
            fail(done, "截图要 Android 11 以上");
            return;
        }
        try {
            takeScreenshot(Display.DEFAULT_DISPLAY, getMainExecutor(), new TakeScreenshotCallback() {
                @Override
                public void onSuccess(ScreenshotResult result) {
                    HardwareBuffer hb = null;
                    Bitmap copy = null;
                    try {
                        hb = result.getHardwareBuffer();
                        Bitmap hbmp = Bitmap.wrapHardwareBuffer(hb, result.getColorSpace());
                        if (hbmp == null) throw new RuntimeException("wrapHardwareBuffer returned null");
                        copy = hbmp.copy(Bitmap.Config.ARGB_8888, false);
                    } catch (Throwable t) {
                        fail(done, "截图处理失败：" + t.getMessage());
                        return;
                    } finally {
                        try {
                            if (hb != null) hb.close();
                        } catch (Throwable ignored) {}
                    }
                    if (copy == null) {
                        fail(done, "截图 bitmap 为空");
                        return;
                    }
                    final Bitmap src = copy;
                    new Thread(() -> encodeShot(src, done)).start();
                }

                @Override
                public void onFailure(int errorCode) {
                    fail(done, "截图失败，错误码 " + errorCode);
                }
            });
        } catch (Throwable t) {
            fail(done, "截图异常：" + t.getMessage());
        }
    }

    private void encodeShot(Bitmap src, Done done) {
        try {
            int maxSide = 900;
            int w = src.getWidth(), h = src.getHeight();
            int longest = Math.max(w, h);
            Bitmap out = src;
            if (longest > maxSide) {
                float sc = maxSide / (float) longest;
                out = Bitmap.createScaledBitmap(src, Math.max(1, Math.round(w * sc)), Math.max(1, Math.round(h * sc)), true);
                if (out != src) src.recycle();
            }
            int q = 72;
            byte[] bytes;
            while (true) {
                ByteArrayOutputStream bo = new ByteArrayOutputStream();
                out.compress(Bitmap.CompressFormat.JPEG, q, bo);
                bytes = bo.toByteArray();
                if (bytes.length <= 260000 || q <= 35) break;
                q -= 10;
            }
            int ow = out.getWidth(), oh = out.getHeight();
            out.recycle();
            String b64 = Base64.encodeToString(bytes, Base64.NO_WRAP);
            JSONObject o = new JSONObject();
            o.put("ok", true);
            o.put("width", ow);
            o.put("height", oh);
            o.put("image", "data:image/jpeg;base64," + b64);
            done.done(true, o.toString());
        } catch (Throwable t) {
            fail(done, "截图编码失败：" + t.getMessage());
        }
    }
}
