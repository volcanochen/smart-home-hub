package com.volcano.smarthub;

import android.app.PendingIntent;
import android.content.Context;
import android.content.Intent;
import android.content.pm.PackageInfo;
import android.content.pm.PackageInstaller;
import android.content.pm.PackageManager;
import android.net.Uri;
import android.os.Build;

import org.json.JSONObject;

import java.io.File;
import java.io.FileInputStream;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.HttpURLConnection;
import java.net.URL;

/**
 * 应用自更新（v3.1+）：源 = GitHub Release latest。
 *
 * 机制：每次 release 上传两个资产
 *   - smart-home-hub.apk      新版本安装包
 *   - version.json            {"versionName":"3.1","versionCode":4}
 * 检查/下载都用稳定地址（自动跟随 latest）：
 *   https://github.com/volcanochen/smart-home-hub/releases/latest/download/version.json
 *   https://github.com/volcanochen/smart-home-hub/releases/latest/download/smart-home-hub.apk
 * 直连失败时自动回退 gh-proxy.com 镜像。
 * 安装用 PackageInstaller（无需 FileProvider/外部依赖）。
 */
class UpdateManager {

    static final String OWNER = "volcanochen";
    static final String REPO = "smart-home-hub";
    static final String APK_NAME = "smart-home-hub.apk";
    static final String VER_NAME = "version.json";

    private static String verUrl(boolean proxy){
        String base = "https://github.com/" + OWNER + "/" + REPO + "/releases/latest/download/" + VER_NAME;
        return proxy ? "https://gh-proxy.com/" + base : base;
    }

    private static String apkUrl(boolean proxy){
        String base = "https://github.com/" + OWNER + "/" + REPO + "/releases/latest/download/" + APK_NAME;
        return proxy ? "https://gh-proxy.com/" + base : base;
    }

    /** 当前安装的 versionCode / versionName */
    static int currentCode(Context ctx){
        try{
            PackageInfo p = ctx.getPackageManager().getPackageInfo(ctx.getPackageName(), 0);
            return p.versionCode;
        }catch(Exception e){ return 0; }
    }

    static String currentName(Context ctx){
        try{
            PackageInfo p = ctx.getPackageManager().getPackageInfo(ctx.getPackageName(), 0);
            return p.versionName;
        }catch(Exception e){ return "?"; }
    }

    /** 是否允许安装未知来源应用（API 26+ 才有该开关） */
    static boolean canInstall(Context ctx){
        if (Build.VERSION.SDK_INT < 26) return true;
        try{
            return ctx.getPackageManager().canRequestPackageInstalls();
        }catch(Exception e){ return false; }
    }

    /** 跳转到「允许安装未知应用」设置页 */
    static void requestInstallPermission(android.app.Activity act){
        if (Build.VERSION.SDK_INT < 26) return;
        try{
            Intent i = new Intent(android.provider.Settings.ACTION_MANAGE_UNKNOWN_APP_SOURCES,
                    Uri.parse("package:" + act.getPackageName()));
            act.startActivity(i);
        }catch(Exception ignored){}
    }

    /**
     * 检查更新。返回 JSON：
     * {ok, current_version, latest_version, current_code, latest_code, update_available, error?}
     */
    static JSONObject check(Context ctx){
        JSONObject o = new JSONObject();
        try{
            o.put("current_version", currentName(ctx));
            o.put("current_code", currentCode(ctx));
            String body = null;
            Exception err = null;
            for (boolean proxy : new boolean[]{false, true}){
                try{ body = httpGet(verUrl(proxy), 6000); err = null; break; }
                catch(Exception e){ err = e; }
            }
            if (err != null) throw err;
            if (body == null || body.trim().isEmpty()) throw new Exception("version.json 为空");
            JSONObject v = new JSONObject(body.trim());
            String latest = v.optString("versionName", "").trim();
            int latestCode = v.optInt("versionCode", 0);
            o.put("latest_version", latest);
            o.put("latest_code", latestCode);
            o.put("update_available",
                    latestCode > currentCode(ctx) || (latestCode == 0 && isNewer(latest, currentName(ctx))));
            o.put("ok", true);
        }catch(Exception e){
            try{
                o.put("ok", false);
                o.put("error", e.getMessage() == null ? e.toString() : e.getMessage());
            }catch(Exception ignored){}
        }
        return o;
    }

    /** 版本号比较：3.2 > 3.1.5 > 3.1 */
    private static boolean isNewer(String a, String b){
        if (a == null || a.isEmpty() || b == null || b.isEmpty()) return false;
        try{
            String[] pa = a.replaceAll("^v", "").split("\\.");
            String[] pb = b.replaceAll("^v", "").split("\\.");
            for (int i = 0; i < Math.max(pa.length, pb.length); i++){
                int va = i < pa.length ? Integer.parseInt(pa[i].trim()) : 0;
                int vb = i < pb.length ? Integer.parseInt(pb[i].trim()) : 0;
                if (va != vb) return va > vb;
            }
            return false;
        }catch(Exception e){ return false; }
    }

    /**
     * 下载最新 APK 并提交 PackageInstaller 会话。
     * onDone.run(Boolean ok, String msg) 在主线程回调（成功时 msg 为空，等系统弹窗确认）。
     * 下载进度经 MainActivity.postToWeb 推送 {"type":"update_progress",...}。
     */
    static void downloadAndInstall(final Context ctx, final Runnable2 onDone){
        new Thread(new Runnable(){
            @Override public void run(){
                File apk = new File(ctx.getExternalFilesDir(null) == null
                        ? ctx.getFilesDir() : ctx.getExternalFilesDir(null), APK_NAME);
                Exception failure = null;
                for (boolean proxy : new boolean[]{false, true}){
                    try{
                        download(apkUrl(proxy), apk, ctx);
                        failure = null;
                        break;
                    }catch(Exception e){ failure = e; }
                }
                if (failure != null){
                    MainActivity.postToWeb("{\"type\":\"update_progress\",\"pct\":-1,\"phase\":\"error\",\"error\":"
                            + JSONObject.quote(failure.getMessage() == null ? failure.toString() : failure.getMessage()) + "}");
                    onDone.run(false, "下载失败：" + (failure.getMessage() == null ? failure.toString() : failure.getMessage()));
                    return;
                }
                try{
                    install(ctx, apk);
                    MainActivity.postToWeb("{\"type\":\"update_progress\",\"pct\":100,\"phase\":\"confirm\"}");
                    onDone.run(true, "");
                }catch(Exception e){
                    MainActivity.postToWeb("{\"type\":\"update_progress\",\"pct\":-1,\"phase\":\"error\",\"error\":"
                            + JSONObject.quote(e.getMessage() == null ? e.toString() : e.getMessage()) + "}");
                    onDone.run(false, "安装提交失败：" + (e.getMessage() == null ? e.toString() : e.getMessage()));
                }
            }
        }, "apk-updater").start();
    }

    /** 下载（GitHub 或镜像直连，进度推送到网页） */
    private static void download(String url, File out, Context ctx) throws Exception{
        HttpURLConnection c = null;
        InputStream is = null;
        OutputStream fos = null;
        try{
            c = (HttpURLConnection)new URL(url).openConnection();
            c.setInstanceFollowRedirects(true);
            c.setConnectTimeout(10000);
            c.setReadTimeout(30000);
            int st = c.getResponseCode();
            if (st >= 400) throw new Exception("HTTP " + st);
            is = c.getInputStream();
            fos = new java.io.FileOutputStream(out);
            long total = c.getContentLength();
            long done = 0;
            int lastPct = -1;
            byte[] buf = new byte[16384];
            int n;
            while ((n = is.read(buf)) != -1){
                fos.write(buf, 0, n);
                done += n;
                if (total > 0){
                    int pct = (int)(done * 100 / total);
                    if (pct != lastPct && pct % 10 == 0){
                        lastPct = pct;
                        MainActivity.postToWeb("{\"type\":\"update_progress\",\"pct\":" + pct + ",\"phase\":\"download\"}");
                    }
                }
            }
            fos.flush();
            if (total > 0 && done < total) throw new Exception("下载不完整 " + done + "/" + total);
        }finally{
            try{ if (is != null) is.close(); }catch(Exception ignored){}
            try{ if (fos != null) fos.close(); }catch(Exception ignored){}
            if (c != null) c.disconnect();
        }
    }

    /** PackageInstaller 提交安装（触发系统确认弹窗） */
    private static void install(Context ctx, File apk) throws Exception{
        PackageInstaller installer = ctx.getPackageManager().getPackageInstaller();
        PackageInstaller.SessionParams p = new PackageInstaller.SessionParams(
                PackageInstaller.SessionParams.MODE_FULL_INSTALL);
        int sessionId = installer.createSession(p);
        PackageInstaller.Session session = null;
        try{
            session = installer.openSession(sessionId);
            OutputStream out = session.openWrite(APK_NAME, 0, apk.length());
            InputStream in = new FileInputStream(apk);
            byte[] buf = new byte[16384];
            int n;
            while ((n = in.read(buf)) != -1) out.write(buf, 0, n);
            session.fsync(out);
            in.close();
            out.close();
            Intent confirm = new Intent(ctx, MainActivity.class);
            confirm.setAction("com.volcano.smarthub.INSTALL_CONFIRM");
            int flags = PendingIntent.FLAG_UPDATE_CURRENT;
            if (Build.VERSION.SDK_INT >= 31) flags |= 0x02000000; // FLAG_MUTABLE
            PendingIntent pi = PendingIntent.getActivity(ctx, sessionId, confirm, flags);
            session.commit(pi.getIntentSender());
        }catch(Exception e){
            try{ installer.abandonSession(sessionId); }catch(Exception ignored){}
            throw e;
        }finally{
            try{ if (session != null) session.close(); }catch(Exception ignored){}
        }
    }

    private static String httpGet(String u, int timeout) throws Exception{
        HttpURLConnection c = null;
        try{
            c = (HttpURLConnection)new URL(u).openConnection();
            c.setInstanceFollowRedirects(true);
            c.setRequestMethod("GET");
            c.setConnectTimeout(timeout);
            c.setReadTimeout(timeout);
            int st = c.getResponseCode();
            InputStream is = st < 400 ? c.getInputStream() : c.getErrorStream();
            return is == null ? "" : readAll(is);
        }finally{
            if (c != null) c.disconnect();
        }
    }

    private static String readAll(InputStream is) throws Exception{
        java.io.ByteArrayOutputStream bos = new java.io.ByteArrayOutputStream();
        byte[] buf = new byte[8192];
        int n;
        while ((n = is.read(buf)) != -1) bos.write(buf, 0, n);
        return new String(bos.toByteArray(), "UTF-8");
    }

    /** 双参数回调（Java 7 兼容写法） */
    interface Runnable2 { void run(boolean ok, String msg); }
}
