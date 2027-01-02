package com.example.stratachat;

import android.content.Context;
import android.os.Build;

import io.github.muntashirakon.adb.AbsAdbConnectionManager;
import io.github.muntashirakon.adb.AdbStream;
import io.github.muntashirakon.adb.android.AdbMdns;

import org.bouncycastle.cert.X509CertificateHolder;
import org.bouncycastle.cert.jcajce.JcaX509CertificateConverter;
import org.bouncycastle.cert.jcajce.JcaX509v3CertificateBuilder;
import org.bouncycastle.jce.provider.BouncyCastleProvider;
import org.bouncycastle.operator.ContentSigner;
import org.bouncycastle.operator.jcajce.JcaContentSignerBuilder;

import java.io.ByteArrayInputStream;
import java.io.ByteArrayOutputStream;
import java.io.File;
import java.io.FileInputStream;
import java.io.FileOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.math.BigInteger;
import java.nio.charset.StandardCharsets;
import java.security.KeyFactory;
import java.security.KeyPairGenerator;
import java.security.KeyStore;
import java.security.PrivateKey;
import java.security.Security;
import java.security.SecureRandom;
import java.security.cert.Certificate;
import java.security.cert.CertificateFactory;
import java.security.cert.X509Certificate;
import org.json.JSONObject;
import org.bouncycastle.asn1.x500.X500Name;
import java.security.spec.PKCS8EncodedKeySpec;
import java.util.Base64;
import java.util.Date;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicInteger;
import java.util.concurrent.atomic.AtomicReference;

/**
 * Strata 的 ADB 通道（v3.3）。
 *
 * 原理：安卓的「无线调试」本质就是手机上的 adbd 监听一个 TLS 端口。
 *  - 配对：在 设置→开发者选项→无线调试→使用配对码配对设备 里拿到 6 位码 + 配对端口，
 *          用 libadb 的 SPAKE2 配对，双方交换公钥，之后本应用的公钥就被 adbd 记住。
 *  - 连接：无线调试页面上显示的「IP 地址和端口」是连接端口（不是配对端口）。
 *          用 mDNS 自动发现（adb-tls-connect），或用户手填端口兜底。
 *  - 执行：连上后开一个 "shell:命令" 流，读输出。adbd 给的是 shell uid（uid 2000），
 *          不是 root；能跑 pm/am/settings/screencap/input 等。
 *
 * 密钥：RSA 2048，自签证书，存 files/strata-adb/adbkey.pk8 + adbkey.crt，生成一次复用。
 */
public class StrataAdb extends AbsAdbConnectionManager {

    private static final String DIR = "strata-adb";
    private static final String KEY_FILE = "adbkey.pk8";
    private static final String CRT_FILE = "adbkey.crt";
    private static final String DEVICE_NAME = "strata-app";

    private static StrataAdb instance;

    private final File dir;
    private PrivateKey privateKey;
    private Certificate certificate;
    private final Object keyLock = new Object();

    private StrataAdb(Context ctx) {
        this.dir = new File(ctx.getApplicationContext().getFilesDir(), DIR);
        if (!dir.exists()) dir.mkdirs();
        setApi(Build.VERSION.SDK_INT);
        setTimeout(10, TimeUnit.SECONDS);
        setThrowOnUnauthorised(false);
    }

    public static synchronized StrataAdb get(Context ctx) {
        if (instance == null) instance = new StrataAdb(ctx);
        return instance;
    }

    // ---------- 密钥 ----------

    private void ensureKeys() throws Exception {
        synchronized (keyLock) {
            if (privateKey != null && certificate != null) return;
            File kf = new File(dir, KEY_FILE);
            File cf = new File(dir, CRT_FILE);
            if (kf.exists() && cf.exists()) {
                try {
                    byte[] k = readAll(kf);
                    byte[] c = readAll(cf);
                    KeyFactory kfct = KeyFactory.getInstance("RSA");
                    privateKey = kfct.generatePrivate(new PKCS8EncodedKeySpec(k));
                    certificate = CertificateFactory.getInstance("X.509")
                            .generateCertificate(new ByteArrayInputStream(c));
                    return;
                } catch (Exception e) {
                    kf.delete();
                    cf.delete();
                }
            }
            generate();
        }
    }

    private void generate() throws Exception {
        if (Security.getProvider("BC") == null) {
            Security.addProvider(new BouncyCastleProvider());
        }
        KeyPairGenerator kpg = KeyPairGenerator.getInstance("RSA");
        kpg.initialize(2048, new SecureRandom());
        java.security.KeyPair kp = kpg.generateKeyPair();

        // libadb 的 AndroidPubkey 会把证书里的公钥转成 adb 格式，所以这里只要有 cert 就行。
        X500Name dn = new X500Name("CN=" + DEVICE_NAME);
        JcaX509v3CertificateBuilder builder = new JcaX509v3CertificateBuilder(
                dn,
                BigInteger.valueOf(System.currentTimeMillis()),
                new Date(System.currentTimeMillis() - 24 * 3600 * 1000L),
                new Date(System.currentTimeMillis() + 10L * 365 * 24 * 3600 * 1000L),
                dn,
                kp.getPublic());
        ContentSigner signer = new JcaContentSignerBuilder("SHA256withRSA")
                .setProvider("BC").build(kp.getPrivate());
        X509CertificateHolder holder = builder.build(signer);
        X509Certificate cert = new JcaX509CertificateConverter().setProvider("BC")
                .getCertificate(holder);

        writeFile(new File(dir, KEY_FILE), kp.getPrivate().getEncoded());
        writeFile(new File(dir, CRT_FILE), cert.getEncoded());
        privateKey = kp.getPrivate();
        certificate = cert;
    }

    @Override
    protected PrivateKey getPrivateKey() {
        try { ensureKeys(); } catch (Exception e) { throw new RuntimeException(e); }
        return privateKey;
    }

    @Override
    protected Certificate getCertificate() {
        try { ensureKeys(); } catch (Exception e) { throw new RuntimeException(e); }
        return certificate;
    }

    @Override
    protected String getDeviceName() {
        return DEVICE_NAME;
    }

    // ---------- mDNS 自动发现 ----------

    /** 在 timeoutMs 内用 mDNS 找 "adb-tls-connect" 端口；找不到回 -1。 */
    public int findConnectPort(Context ctx, long timeoutMs) {
        final AtomicInteger port = new AtomicInteger(-1);
        final CountDownLatch latch = new CountDownLatch(1);
        AdbMdns mdns = null;
        try {
            mdns = new AdbMdns(ctx, AdbMdns.SERVICE_TYPE_TLS_CONNECT, (addr, p) -> {
                if (addr != null && p > 0) {
                    port.set(p);
                    latch.countDown();
                }
            });
            mdns.start();
            latch.await(timeoutMs, TimeUnit.MILLISECONDS);
        } catch (Throwable ignored) {
        } finally {
            try { if (mdns != null) mdns.stop(); } catch (Throwable ignored) {}
        }
        return port.get();
    }

    // ---------- 配对 / 连接 ----------

    /** 用配对码配对。成功返回 null，失败返回原因。 */
    public String pairDevice(String host, int port, String code) {
        try {
            ensureKeys();
            boolean ok = pair(host == null || host.trim().isEmpty() ? "127.0.0.1" : host.trim(),
                    port, code.trim());
            return ok ? null : "配对失败（adbd 没有接受）";
        } catch (Throwable t) {
            return "配对失败：" + t.getMessage();
        }
    }

    /** 连接。port<=0 时用 mDNS 自动找。成功返回 null，失败返回原因。 */
    public String connectDevice(Context ctx, String host, int port) {
        try {
            ensureKeys();
            if (isConnected()) return null;
            String h = (host == null || host.trim().isEmpty()) ? null : host.trim();
            if (port <= 0) {
                int p = findConnectPort(ctx, 6000);
                if (p <= 0) return "没找到无线调试端口：确认「无线调试」开着，或在下面手填端口";
                port = p;
            }
            if (h == null) {
                // 无线调试的 mDNS 里只有端口，IP 一般是本机（如果电脑端 adb 走 loopback 转发）
                // 在手机上 adbd 监听 0.0.0.0，用 127.0.0.1 就行。
                h = "127.0.0.1";
            }
            boolean ok = connect(h, port);
            if (!ok) {
                return "连接被拒绝：可能还需要配对（到无线调试页重新配对一次），或端口是旧端口";
            }
            return null;
        } catch (Throwable t) {
            String m = t.getMessage();
            if (m != null && m.contains("pair")) return "需要先配对：" + m;
            return "连接失败：" + m;
        }
    }

    // ---------- 执行 shell ----------

    /** 在设备上执行一条 shell 命令，返回 JSON {ok, exit, stdout, stderr}。 */
    public String execShell(String cmd, long timeoutMs) {
        if (cmd == null) cmd = "";
        if (timeoutMs < 1000) timeoutMs = 1000;
        if (timeoutMs > 120000) timeoutMs = 120000;
        if (!isConnected()) {
            return "{\"ok\":false,\"error\":\"ADB 还没连上：先在设置页配对并连接\"}";
        }
        // shell: 流不会自己结束（adbd 不关流），所以给命令包一层：结尾打个标记 + exit 码
        final String MARK = "__STRATA_DONE_";
        final String wrapped = "{ " + cmd + " ; }; rc=$?; echo " + MARK + "$rc";
        AdbStream stream = null;
        try {
            stream = openStream("shell:" + wrapped);
            InputStream in = stream.openInputStream();
            final ByteArrayOutputStream out = new ByteArrayOutputStream();
            final AdbStream st = stream;
            final boolean[] finished = new boolean[] { false };
            Thread reader = new Thread(() -> {
                byte[] buf = new byte[4096];
                try {
                    while (true) {
                        int n = in.read(buf);
                        if (n < 0) break;
                        if (n > 0) {
                            synchronized (out) { out.write(buf, 0, n); }
                        }
                    }
                } catch (Throwable ignored) {
                } finally {
                    finished[0] = true;
                }
            });
            reader.start();
            // 等到标记出现或超时
            long deadline = System.currentTimeMillis() + timeoutMs;
            String text = "";
            boolean done = false;
            int exit = -1;
            while (System.currentTimeMillis() < deadline) {
                synchronized (out) {
                    text = new String(out.toByteArray(), StandardCharsets.UTF_8);
                }
                int idx = text.indexOf(MARK);
                if (idx >= 0) {
                    int nl = text.indexOf('\n', idx);
                    String tail = nl >= 0 ? text.substring(idx, nl).trim() : text.substring(idx).trim();
                    String num = tail.substring(MARK.length());
                    try { exit = Integer.parseInt(num.trim()); } catch (Exception ignored) { exit = 0; }
                    if (nl >= 0) text = text.substring(0, idx) + text.substring(nl + 1);
                    else text = text.substring(0, idx);
                    done = true;
                    break;
                }
                if (finished[0]) break;
                try { Thread.sleep(30); } catch (InterruptedException ignored) {}
            }
            if (!done) {
                try { st.close(); } catch (Throwable ignored) {}
            }
            text = text.replace("\r\n", "\n");
            synchronized (out) { out.reset(); }
            if (!done) {
                return "{\"ok\":false,\"timedOut\":true,\"stdout\":" + JSONObject.quote(text)
                        + ",\"error\":\"命令超时（" + timeoutMs + "ms）\"}";
            }
            return "{\"ok\":true,\"exit\":" + exit + ",\"stdout\":" + JSONObject.quote(text) + "}";
        } catch (Throwable t) {
            return "{\"ok\":false,\"error\":" + JSONObject.quote("执行失败：" + t.getMessage()) + "}";
        } finally {
            try { if (stream != null) stream.close(); } catch (Throwable ignored) {}
        }
    }

    // ---------- 小工具 ----------

    private static byte[] readAll(File f) throws IOException {
        try (FileInputStream in = new FileInputStream(f)) {
            ByteArrayOutputStream out = new ByteArrayOutputStream();
            byte[] b = new byte[4096];
            int n;
            while ((n = in.read(b)) > 0) out.write(b, 0, n);
            return out.toByteArray();
        }
    }

    private static void writeFile(File f, byte[] data) throws IOException {
        try (FileOutputStream out = new FileOutputStream(f)) {
            out.write(data);
        }
        try { f.setReadable(false, false); f.setReadable(true, true); } catch (Throwable ignored) {}
        try { f.setWritable(false, false); f.setWritable(true, true); } catch (Throwable ignored) {}
    }
}
