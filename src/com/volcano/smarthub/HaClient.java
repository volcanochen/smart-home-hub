package com.volcano.smarthub;

import android.content.Context;
import android.content.SharedPreferences;
import android.util.Base64;

import org.json.JSONArray;
import org.json.JSONObject;

import java.io.ByteArrayOutputStream;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.HttpURLConnection;
import java.net.InetSocketAddress;
import java.net.Socket;
import java.net.URI;
import java.net.URL;
import java.net.URLEncoder;
import java.security.SecureRandom;

import javax.net.ssl.SSLSocketFactory;

/**
 * 直连 Home Assistant 的轻量客户端（v3.0 零令牌配置版）：
 * - REST 代理（状态/配置/服务调用）
 * - WebSocket 拉取注册表 + 长连接订阅 state_changed，推送给网页
 * - 内外网自动切换：探测内网 HA 可达 → 内网直连；否则走外网隧道
 * - HA 令牌不在本机配置：由内网 agent 统一保管并动态发放
 *     内网: GET {agent}:8125/token
 *     外网: GET {tunnel}/__agent__/ha-token?sharecode=...
 */
class HaClient {

    static final String PREFS = "hub_prefs";
    static final String KEY_EXT = "ext_url";          // 外网隧道地址
    static final String KEY_SC = "sharecode";         // 平台门禁 sharecode
    static final String KEY_INT_HA = "int_ha_url";    // 内网 HA 直连地址
    static final String KEY_INT_AGENT = "int_agent_url"; // 内网 agent 令牌服务地址

    static final String DEF_EXT = "https://smarthome-tunnel.app.workbuddy.host";
    static final String DEF_SC = "7UGRDUHFEP";
    static final String DEF_INT_HA = "http://192.168.50.2:8123";
    static final String DEF_INT_AGENT = "http://192.168.50.2:8125";

    private final Context ctx;
    private final SharedPreferences prefs;
    private volatile String extUrl = "";
    private volatile String sharecode = "";
    private volatile String intHa = "";
    private volatile String intAgent = "";
    private volatile boolean internal = false;   // true=在家(内网直连)
    private volatile String haToken = "";        // 动态获取，不落盘
    private volatile String tokenErr = "";
    private volatile String registryJson = "{\"areas\":[],\"devices\":[],\"entities\":[]}";
    private volatile boolean running = false;
    private Thread bridgeThread;
    private final Object bridgeLock = new Object();
    private final Object tokenLock = new Object();

    HaClient(Context ctx){
        this.ctx = ctx;
        this.prefs = ctx.getSharedPreferences(PREFS, Context.MODE_PRIVATE);
        // 默认值内置：装上即用，无需任何手工配置
        extUrl = norm(prefs.getString(KEY_EXT, DEF_EXT));
        sharecode = prefs.getString(KEY_SC, DEF_SC).trim();
        intHa = norm(prefs.getString(KEY_INT_HA, DEF_INT_HA));
        intAgent = norm(prefs.getString(KEY_INT_AGENT, DEF_INT_AGENT));
        detectNetwork();
    }

    static String norm(String s){
        if (s == null) return "";
        String v = s.trim();
        while (v.endsWith("/")) v = v.substring(0, v.length() - 1);
        return v;
    }

    private static String urlencode(String s){
        try{ return URLEncoder.encode(s, "UTF-8"); }catch(Exception e){ return s == null ? "" : s; }
    }

    /** 当前模式的 WebSocket 地址：内网直连 HA，外网走隧道（带 sharecode 过门禁） */
    String wsUrl(){
        if (internal) return intHa.replace("http://", "ws://").replace("https://", "wss://") + "/api/websocket";
        String b = extUrl.replace("http://", "ws://").replace("https://", "wss://");
        return b + "/api/websocket?sharecode=" + urlencode(sharecode);
    }

    String getUrl(){ return internal ? intHa : extUrl; }
    String getExtUrl(){ return extUrl; }
    String getSharecode(){ return sharecode; }
    String getIntHa(){ return intHa; }
    String getIntAgent(){ return intAgent; }
    boolean internalMode(){ return internal; }
    String getTokenError(){ return tokenErr; }
    boolean ready(){ return !haToken.isEmpty(); }
    boolean hasConfig(){ return !sharecode.isEmpty(); }

    /** 启动探测：内网 HA 可达(任意 HTTP 应答都算，401 也算) → 内网模式 */
    void detectNetwork(){
        internal = reachable(intHa + "/api/", 800);
    }

    /** 保存新配置并重新探测网络 + 取令牌。返回 null 成功，否则错误信息（须在非 UI 线程调用） */
    String saveAndResolve(String ext, String sc, String iHa, String iAgent){
        extUrl = norm(ext);
        sharecode = sc == null ? "" : sc.trim();
        intHa = norm(iHa);
        intAgent = norm(iAgent);
        prefs.edit().putString(KEY_EXT, extUrl).putString(KEY_SC, sharecode)
                .putString(KEY_INT_HA, intHa).putString(KEY_INT_AGENT, intAgent).apply();
        registryJson = "{\"areas\":[],\"devices\":[],\"entities\":[]}";
        detectNetwork();
        resolveToken(true);
        return haToken.isEmpty() ? ("令牌获取失败：" + tokenErr) : null;
    }

    /**
     * 获取 HA 令牌：内网走 agent LAN 服务，外网走隧道发放接口。
     * 令牌只在内存中，不写入任何本地存储。
     */
    String resolveToken(boolean force){
        synchronized(tokenLock){
            if (!force && !haToken.isEmpty()) return haToken;
            tokenErr = "";
            String u;
            if (internal) u = intAgent + "/token";
            else u = extUrl + "/__agent__/ha-token?sharecode=" + urlencode(sharecode);
            try{
                String body = httpGet(u, 8000);
                JSONObject o = new JSONObject(body);
                String t = o.optString("token", "").trim();
                if (!t.isEmpty()){ haToken = t; }
                else tokenErr = o.optString("error", "agent 未返回令牌");
            }catch(Exception e){
                tokenErr = (e.getMessage() == null ? e.toString() : e.getMessage());
            }
            return haToken;
        }
    }

    String validate(String ext, String sc, String iHa, String iAgent){
        // 探测内网 HA 可达性（可达即可，HA 未认证会回 401，同样证明服务在线）
        StringBuilder sb = new StringBuilder();
        if (!reachable(norm(iHa) + "/api/", 1000)) sb.append("内网 HA 当前不可达（在外网环境属正常）;");
        String oldExt = extUrl, oldSc = sharecode, oldIntHa = intHa, oldIntAgent = intAgent;
        extUrl = norm(ext); sharecode = sc == null ? "" : sc.trim();
        intHa = norm(iHa); intAgent = norm(iAgent);
        String t = resolveToken(true);
        extUrl = oldExt; sharecode = oldSc; intHa = oldIntHa; intAgent = oldIntAgent;
        if (t.isEmpty()) sb.append("令牌获取失败：").append(tokenErr);
        String msg = sb.toString();
        return msg.isEmpty() ? null : msg.replaceAll(";$", "");
    }

    /** 可达性探测：收到任何 HTTP 状态码都算在线 */
    private static boolean reachable(String u, int timeout){
        HttpURLConnection c = null;
        try{
            c = (HttpURLConnection)new URL(u).openConnection();
            c.setRequestMethod("GET");
            c.setConnectTimeout(timeout);
            c.setReadTimeout(timeout);
            c.getResponseCode();
            return true;
        }catch(Exception e){
            return false;
        }finally{
            if (c != null) c.disconnect();
        }
    }

    private static String httpGet(String u, int timeout) throws Exception{
        HttpURLConnection c = null;
        try{
            c = (HttpURLConnection)new URL(u).openConnection();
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

    /** JS 桥统一入口：返回 {"status":N,"body":"..."} */
    String apiCall(String method, String path, String body){
        try{
            if ("/api/settings".equals(path)){
                if ("GET".equals(method)) return settingsGet();
                return settingsPost(body);
            }
            if (!hasConfig()) return result(401, "{\"error\":\"未配置 sharecode\"}");
            if ("/api/states".equals(path)) return proxy("GET", "/api/states", null);
            if ("/api/config".equals(path)) return proxy("GET", "/api/config", null);
            if ("/api/registry".equals(path)){
                if (registryJson.length() < 50) registryJson = fetchRegistry();
                return result(200, registryJson);
            }
            if (path != null && path.startsWith("/api/services/")) return proxy("POST", path, body);
            return result(404, "{\"error\":\"not found\"}");
        }catch(Exception e){
            return result(502, "{\"error\":" + quote(e.getMessage() == null ? e.toString() : e.getMessage()) + "}");
        }
    }

    private String settingsGet(){
        JSONObject o = new JSONObject();
        try{
            o.put("standalone", true);
            o.put("internal", internal);
            o.put("ext_url", extUrl);
            o.put("sharecode", sharecode);
            o.put("int_ha_url", intHa);
            o.put("int_agent_url", intAgent);
            String masked = haToken.length() > 12 ? haToken.substring(0, 6) + "…" + haToken.substring(haToken.length() - 4) : "";
            o.put("token_masked", masked);
            o.put("has_token", !haToken.isEmpty());
            o.put("token_error", tokenErr);
            o.put("app_version", UpdateManager.currentName(ctx));
        }catch(Exception ignored){}
        return result(200, o.toString());
    }

    private String settingsPost(String body){
        try{
            JSONObject in = new JSONObject(body == null ? "{}" : body);
            String ext = norm(in.optString("ext_url", extUrl));
            String sc = in.optString("sharecode", sharecode).trim();
            String iHa = norm(in.optString("int_ha_url", intHa));
            String iAgent = norm(in.optString("int_agent_url", intAgent));
            if (!ext.startsWith("http://") && !ext.startsWith("https://"))
                return result(400, "{\"error\":\"外网地址必须以 http:// 或 https:// 开头\"}");
            if (sc.isEmpty()) return result(400, "{\"error\":\"sharecode 不能为空\"}");
            if (!iHa.startsWith("http://") && !iHa.startsWith("https://"))
                return result(400, "{\"error\":\"内网 HA 地址必须以 http:// 开头\"}");
            String err = saveAndResolve(ext, sc, iHa, iAgent);
            if (err != null) return result(400, "{\"error\":" + quote(err) + "}");
            restartBridge();
            JSONObject ok = new JSONObject();
            ok.put("ok", true);
            ok.put("internal", internal);
            ok.put("ha_url", getUrl());
            return result(200, ok.toString());
        }catch(Exception e){
            return result(400, "{\"error\":" + quote(e.getMessage() == null ? e.toString() : e.getMessage()) + "}");
        }
    }

    private String proxy(String method, String path, String body){
        HttpURLConnection c = null;
        try{
            String target;
            if (internal){
                target = intHa + path;
            } else {
                String sep = path.contains("?") ? "&" : "?";
                target = extUrl + path + sep + "sharecode=" + urlencode(sharecode);
            }
            c = (HttpURLConnection)new URL(target).openConnection();
            c.setRequestMethod(method);
            c.setConnectTimeout(12000);
            c.setReadTimeout(15000);
            // 内网直连时带令牌；外网由平台覆盖 Authorization，agent 内网侧自动注入
            if (internal && !haToken.isEmpty()){
                c.setRequestProperty("Authorization", "Bearer " + haToken);
            }
            c.setRequestProperty("Content-Type", "application/json");
            if ("POST".equals(method)){
                c.setDoOutput(true);
                OutputStream os = c.getOutputStream();
                os.write((body == null ? "{}" : body).getBytes("UTF-8"));
                os.flush(); os.close();
            }
            int st = c.getResponseCode();
            InputStream is = st < 400 ? c.getInputStream() : c.getErrorStream();
            String text = is == null ? "" : readAll(is);
            return result(st, text);
        }catch(Exception e){
            return result(502, "{\"error\":" + quote(e.getMessage() == null ? e.toString() : e.getMessage()) + "}");
        }finally{
            if (c != null) c.disconnect();
        }
    }

    /** 通过 HA WebSocket 拉取区域/设备/实体注册表 */
    private String fetchRegistry(){
        Ws ws = null;
        try{
            String tok = resolveToken(false);
            if (tok.isEmpty()) return "{\"areas\":[],\"devices\":[],\"entities\":[]}";
            ws = new Ws(wsUrl());
            ws.connect();
            ws.send("{\"type\":\"auth\",\"access_token\":" + quote(tok) + "}");
            boolean authed = false;
            for (int i = 0; i < 12 && !authed; i++){
                String m = ws.read();
                if (m == null) break;
                if (m.contains("\"auth_ok\"")) authed = true;
                if (m.contains("\"auth_invalid\"")){ resolveToken(true); break; }
            }
            if (!authed) return "{\"areas\":[],\"devices\":[],\"entities\":[]}";
            ws.send("{\"id\":1,\"type\":\"config/area_registry/list\"}");
            ws.send("{\"id\":2,\"type\":\"config/device_registry/list\"}");
            ws.send("{\"id\":3,\"type\":\"config/entity_registry/list\"}");
            JSONArray areas = null, devices = null, entities = null;
            int got = 0;
            for (int i = 0; i < 30 && got < 3; i++){
                String m = ws.read();
                if (m == null) break;
                JSONObject o = new JSONObject(m);
                int id = o.optInt("id", -1);
                if (o.optBoolean("success") && id >= 1 && id <= 3){
                    JSONArray r = o.optJSONArray("result");
                    if (id == 1) areas = r;
                    else if (id == 2) devices = r;
                    else entities = r;
                    got++;
                }
            }
            JSONObject reg = new JSONObject();
            reg.put("areas", areas == null ? new JSONArray() : areas);
            reg.put("devices", devices == null ? new JSONArray() : devices);
            reg.put("entities", entities == null ? new JSONArray() : entities);
            registryJson = reg.toString();
            return registryJson;
        }catch(Exception e){
            return "{\"areas\":[],\"devices\":[],\"entities\":[]}";
        }finally{
            if (ws != null) ws.close();
        }
    }

    void startBridge(){
        synchronized(bridgeLock){
            if (running) return;
            running = true;
        }
        bridgeThread = new Thread(new Runnable(){
            @Override public void run(){ bridgeLoop(); }
        }, "ha-event-bridge");
        bridgeThread.setDaemon(true);
        bridgeThread.start();
    }

    private void stopBridge(){
        synchronized(bridgeLock){ running = false; }
        if (bridgeThread != null){ bridgeThread.interrupt(); bridgeThread = null; }
    }

    void restartBridge(){
        stopBridge();
        startBridge();
    }

    private void bridgeLoop(){
        while (running){
            Ws ws = null;
            try{
                String tok = resolveToken(false);
                if (tok.isEmpty()){
                    // 令牌没拿到（agent 离线/配置错误），稍后重试
                    if (bridgeThread != null) push("{\"type\":\"token_error\",\"data\":" + quote(tokenErr) + "}");
                    Thread.sleep(5000);
                    continue;
                }
                ws = new Ws(wsUrl());
                ws.connect();
                ws.send("{\"type\":\"auth\",\"access_token\":" + quote(tok) + "}");
                boolean authed = false;
                boolean badToken = false;
                for (int i = 0; i < 12 && !authed; i++){
                    String m = ws.read();
                    if (m == null) break;
                    if (m.contains("\"auth_ok\"")) authed = true;
                    if (m.contains("\"auth_invalid\"")){ badToken = true; break; }
                }
                if (!authed){
                    ws.close();
                    if (badToken) resolveToken(true); // 令牌失效，强制重新获取
                    Thread.sleep(5000);
                    continue;
                }
                // 初次连接推送完整快照
                String states = proxy("GET", "/api/states", null);
                String body = new JSONObject(states).optString("body", "[]");
                push("{\"type\":\"snapshot\",\"data\":" + body + "}");
                ws.send("{\"id\":1,\"type\":\"subscribe_events\",\"event_type\":\"state_changed\"}");
                while (running){
                    String m = ws.read();
                    if (m == null) break;
                    try{
                        JSONObject msg = new JSONObject(m);
                        if (!"event".equals(msg.optString("type"))) continue;
                        JSONObject ev = msg.optJSONObject("event");
                        if (ev == null || !"state_changed".equals(ev.optString("event_type"))) continue;
                        JSONObject data = ev.optJSONObject("data");
                        if (data == null) continue;
                        String eid = data.optString("entity_id", "");
                        Object ns = data.opt("new_state");
                        JSONObject out = new JSONObject();
                        out.put("type", "state_changed");
                        out.put("entity_id", eid);
                        out.put("data", ns == null ? JSONObject.NULL : ns);
                        push(out.toString());
                   }catch(Exception ignored){}
                }
            }catch(Exception e){
                // 断线重试
            }finally{
                if (ws != null) ws.close();
            }
            if (running){
                try{ Thread.sleep(3000); }catch(InterruptedException ie){ break; }
            }
        }
    }

    private void push(final String json){
        MainActivity.postToWeb(json);
    }

    private static String result(int status, String body){
        try{
            JSONObject o = new JSONObject();
            o.put("status", status);
            o.put("body", body == null ? "" : body);
            return o.toString();
        }catch(Exception e){ return "{\"status\":502,\"body\":\"{}\"}"; }
    }

    private static String quote(String s){ return JSONObject.quote(s); }

    private static String readAll(InputStream is) throws Exception{
        ByteArrayOutputStream bos = new ByteArrayOutputStream();
        byte[] buf = new byte[8192];
        int n;
        while ((n = is.read(buf)) != -1) bos.write(buf, 0, n);
        return new String(bos.toByteArray(), "UTF-8");
    }

    /** 最小 WebSocket 客户端：支持 ws/wss、文本帧、掩码、ping/pong、close */
    static class Ws {
        private final String wsUrl;
        private Socket socket;
        private InputStream in;
        private OutputStream out;

        Ws(String fullWsUrl){ this.wsUrl = fullWsUrl; }

        void connect() throws Exception{
            URI uri = new URI(wsUrl);
            String scheme = uri.getScheme();
            int port = uri.getPort() >= 0 ? uri.getPort() : ("wss".equals(scheme) ? 443 : 80);
            if ("wss".equals(scheme)){
                SSLSocketFactory f = (SSLSocketFactory)SSLSocketFactory.getDefault();
                socket = f.createSocket(uri.getHost(), port);
            } else {
                socket = new Socket();
                socket.connect(new InetSocketAddress(uri.getHost(), port), 10000);
            }
            socket.setSoTimeout(20000);
            in = socket.getInputStream();
            out = socket.getOutputStream();
            byte[] keyBytes = new byte[16];
            new SecureRandom().nextBytes(keyBytes);
            String key = Base64.encodeToString(keyBytes, Base64.NO_WRAP);
            String path = uri.getRawPath() == null || uri.getRawPath().isEmpty() ? "/" : uri.getRawPath();
            if (uri.getRawQuery() != null) path += "?" + uri.getRawQuery();
            String req = "GET " + path + " HTTP/1.1\r\n"
                    + "Host: " + uri.getHost() + ":" + port + "\r\n"
                    + "Upgrade: websocket\r\n"
                    + "Connection: Upgrade\r\n"
                    + "Sec-WebSocket-Key: " + key + "\r\n"
                    + "Sec-WebSocket-Version: 13\r\n\r\n";
            out.write(req.getBytes("UTF-8"));
            out.flush();
            // 读到响应头结束
            ByteArrayOutputStream hdr = new ByteArrayOutputStream();
            int b;
            int crlf = 0;
            while ((b = in.read()) != -1){
                hdr.write(b);
                if (b == '\n') crlf++;
                else if (b == '\r'){ /* count on next \n */ }
                else crlf = 0;
                if (crlf >= 2) break;
            }
            String head = new String(hdr.toByteArray(), "ISO-8859-1");
            if (!head.contains("101")) throw new Exception("WebSocket handshake failed: " + head.split("\r\n")[0]);
        }

        void send(String text) throws Exception{
            byte[] payload = text.getBytes("UTF-8");
            ByteArrayOutputStream f = new ByteArrayOutputStream();
            f.write(0x81); // FIN + text
            int len = payload.length;
            byte[] mask = new byte[4];
            new SecureRandom().nextBytes(mask);
            if (len < 126){ f.write(0x80 | len); }
            else if (len < 65536){ f.write(0x80 | 126); f.write((len >> 8) & 0xff); f.write(len & 0xff); }
            else { f.write(0x80 | 127); for (int i = 7; i >= 0; i--) f.write((len >> (i * 8)) & 0xff); }
            f.write(mask, 0, 4);
            for (int i = 0; i < len; i++) f.write(payload[i] ^ mask[i % 4]);
            out.write(f.toByteArray());
            out.flush();
        }

        String read() throws Exception{
            while (true){
                int b0 = in.read();
                if (b0 < 0) return null;
                int b1 = in.read();
                if (b1 < 0) return null;
                int opcode = b0 & 0x0f;
                boolean masked = (b1 & 0x80) != 0;
                long len = b1 & 0x7f;
                if (len == 126){ len = (in.read() << 8) | in.read(); }
                else if (len == 127){ long v = 0; for (int i = 0; i < 8; i++) v = (v << 8) | in.read(); len = v; }
                byte[] mask = null;
                if (masked){ mask = new byte[4]; readFully(mask); }
                byte[] data = new byte[(int)len];
                readFully(data);
                if (masked){ for (int i = 0; i < data.length; i++) data[i] ^= mask[i % 4]; }
                if (opcode == 0x8) return null;               // close
                if (opcode == 0x9){ sendPong(data); continue; } // ping
                if (opcode == 0xA) continue;                   // pong
                if (opcode == 0x1) return new String(data, "UTF-8");
                // 其他帧类型（continuation/binary）忽略
            }
        }

        private void readFully(byte[] b) throws Exception{
            int off = 0;
            while (off < b.length){
                int n = in.read(b, off, b.length - off);
                if (n < 0) throw new Exception("socket closed");
                off += n;
            }
        }

        private void sendPong(byte[] data) throws Exception{
            ByteArrayOutputStream f = new ByteArrayOutputStream();
            f.write(0x8A);
            int len = data.length;
            byte[] mask = new byte[4];
            new SecureRandom().nextBytes(mask);
            if (len < 126) f.write(0x80 | len);
            else { f.write(0x80 | 126); f.write((len >> 8) & 0xff); f.write(len & 0xff); }
            f.write(mask, 0, 4);
            for (int i = 0; i < len; i++) f.write(data[i] ^ mask[i % 4]);
            out.write(f.toByteArray());
            out.flush();
        }

        void close(){
            try{ if (socket != null) socket.close(); }catch(Exception ignored){}
        }
    }
}
