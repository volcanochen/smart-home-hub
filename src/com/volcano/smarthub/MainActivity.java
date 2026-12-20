package com.volcano.smarthub;

import android.app.Activity;
import android.app.AlertDialog;
import android.content.Context;
import android.graphics.Color;
import android.os.Build;
import android.os.Bundle;
import android.text.InputType;
import android.view.ViewGroup;
import android.view.WindowManager;
import android.webkit.JavascriptInterface;
import android.webkit.WebChromeClient;
import android.webkit.WebSettings;
import android.webkit.WebView;
import android.webkit.WebViewClient;
import android.widget.EditText;
import android.widget.LinearLayout;
import android.widget.Toast;

/** 智能家居控制中心 —— 完全独立运行的 WebView 应用 */
public class MainActivity extends Activity {

    private WebView web;
    private HaClient ha;
    private static WebView webRef;

    @Override
    protected void onCreate(Bundle savedInstanceState){
        super.onCreate(savedInstanceState);

        // 全面屏 / 刘海屏适配：内容延伸到状态栏下方，由网页自身处理安全区
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.P){
            WindowManager.LayoutParams lp = getWindow().getAttributes();
            lp.layoutInDisplayCutoutMode = WindowManager.LayoutParams.LAYOUT_IN_DISPLAY_CUTOUT_MODE_SHORT_EDGES;
            getWindow().setAttributes(lp);
        }
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.LOLLIPOP){
            getWindow().setStatusBarColor(Color.parseColor("#0B1020"));
            getWindow().setNavigationBarColor(Color.parseColor("#0B1020"));
        }

        ha = new HaClient(this);
        webRef = web = new WebView(this);
        web.setLayoutParams(new ViewGroup.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT));
        web.setBackgroundColor(Color.parseColor("#0B1020"));
        setContentView(web);

        configureWebView();

        // 页面来自 APK 内置 assets，不依赖电脑服务
        web.loadUrl("file:///android_asset/www/index.html");
        ha.startBridge();

        if (!ha.hasConfig()) showSettingsDialog();
    }

    private void configureWebView(){
        WebSettings s = web.getSettings();
        s.setJavaScriptEnabled(true);
        s.setDomStorageEnabled(true);
        s.setDatabaseEnabled(true);
        s.setUseWideViewPort(true);
        s.setLoadWithOverviewMode(false);
        s.setSupportZoom(false);
        s.setBuiltInZoomControls(false);
        s.setDisplayZoomControls(false);
        s.setCacheMode(WebSettings.LOAD_NO_CACHE);
        s.setMediaPlaybackRequiresUserGesture(false);
        s.setAllowFileAccess(true);
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.LOLLIPOP){
            s.setMixedContentMode(WebSettings.MIXED_CONTENT_ALWAYS_ALLOW);
        }
        web.setWebChromeClient(new WebChromeClient());
        web.addJavascriptInterface(new JsBridge(), "AndroidHub");
        web.setWebViewClient(new WebViewClient(){
            @Override
            public boolean shouldOverrideUrlLoading(WebView v, String url){
                if (url.startsWith("file:///android_asset/")){ v.loadUrl(url); return true; }
                return true; // 应用内不打开外部链接
            }
        });
    }

    /** 由 HaClient 推送 HA 事件到网页 */
    static void postToWeb(final String json){
        final WebView w = webRef;
        if (w == null) return;
        w.post(new Runnable(){
            @Override public void run(){
                w.evaluateJavascript("if(window.__haPush)window.__haPush(" + org.json.JSONObject.quote(json) + ");", null);
            }
        });
    }

    private void showSettingsDialog(){
        final EditText extInput = new EditText(this);
        extInput.setInputType(InputType.TYPE_CLASS_TEXT | InputType.TYPE_TEXT_VARIATION_URI);
        extInput.setHint("外网隧道地址");
        extInput.setText(ha.getExtUrl().isEmpty() ? HaClient.DEF_EXT : ha.getExtUrl());

        final EditText scInput = new EditText(this);
        scInput.setInputType(InputType.TYPE_CLASS_TEXT);
        scInput.setHint("Agent Sharecode（外网门禁凭证）");
        scInput.setText(ha.getSharecode());

        final EditText intHaInput = new EditText(this);
        intHaInput.setInputType(InputType.TYPE_CLASS_TEXT | InputType.TYPE_TEXT_VARIATION_URI);
        intHaInput.setHint("内网 HA 直连地址");
        intHaInput.setText(ha.getIntHa().isEmpty() ? HaClient.DEF_INT_HA : ha.getIntHa());

        final EditText intAgentInput = new EditText(this);
        intAgentInput.setInputType(InputType.TYPE_CLASS_TEXT | InputType.TYPE_TEXT_VARIATION_URI);
        intAgentInput.setHint("内网 Agent 令牌服务地址");
        intAgentInput.setText(ha.getIntAgent().isEmpty() ? HaClient.DEF_INT_AGENT : ha.getIntAgent());

        LinearLayout box = new LinearLayout(this);
        box.setOrientation(LinearLayout.VERTICAL);
        int pad = (int)(12 * getResources().getDisplayMetrics().density);
        box.setPadding(pad, pad, pad, pad);
        box.addView(extInput);
        box.addView(scInput);
        box.addView(intHaInput);
        box.addView(intAgentInput);

        final AlertDialog dialog = new AlertDialog.Builder(this)
                .setTitle("连接 Home Assistant")
                .setMessage("无需配置 HA 令牌：由内网 agent 自动发放。在家自动切内网直连，在外走隧道（只需 sharecode）。")
                .setView(box)
                .setPositiveButton("保存", null)
                .setNegativeButton("稍后", null)
                .setCancelable(ha.hasConfig())
                .create();
        dialog.setOnShowListener(new android.content.DialogInterface.OnShowListener(){
            @Override public void onShow(android.content.DialogInterface d){
                dialog.getButton(AlertDialog.BUTTON_POSITIVE).setOnClickListener(new android.view.View.OnClickListener(){
                    @Override public void onClick(android.view.View v){
                        String ext = extInput.getText().toString().trim();
                        String sc = scInput.getText().toString().trim();
                        String iHa = intHaInput.getText().toString().trim();
                        String iAgent = intAgentInput.getText().toString().trim();
                        if (!ext.startsWith("http://") && !ext.startsWith("https://")) ext = "https://" + ext;
                        if (!iHa.startsWith("http://") && !iHa.startsWith("https://")) iHa = "http://" + iHa;
                        if (sc.isEmpty()){
                            Toast.makeText(MainActivity.this, "sharecode 不能为空", Toast.LENGTH_LONG).show();
                            return;
                        }
                        final String fe = ext, fs = sc, fh = iHa, fa = iAgent;
                        Toast.makeText(MainActivity.this, "正在连接…", Toast.LENGTH_SHORT).show();
                        new Thread(new Runnable(){
                            @Override public void run(){
                                final String err = ha.saveAndResolve(fe, fs, fh, fa);
                                runOnUiThread(new Runnable(){
                                    @Override public void run(){
                                        if (err == null){
                                            ha.restartBridge();
                                            dialog.dismiss();
                                            Toast.makeText(MainActivity.this,
                                                    "已连接 Home Assistant（" + (ha.internalMode() ? "内网直连" : "外网隧道") + "）",
                                                    Toast.LENGTH_SHORT).show();
                                            web.reload();
                                        } else {
                                            Toast.makeText(MainActivity.this, err, Toast.LENGTH_LONG).show();
                                        }
                                    }
                                });
                            }
                        }).start();
                    }
                });
            }
        });
        dialog.show();
    }

    @Override public void onBackPressed(){
        if (web != null && web.canGoBack()) web.goBack();
        else super.onBackPressed();
    }
    @Override protected void onResume(){ super.onResume(); if (web != null) web.onResume(); }
    @Override protected void onPause(){ if (web != null) web.onPause(); super.onPause(); }
    @Override protected void onDestroy(){ webRef = null; if (web != null) web.destroy(); super.onDestroy(); }

    /** 供网页调用的 JS 桥 */
    private class JsBridge {
        @JavascriptInterface public boolean isStandalone(){ return true; }
        @JavascriptInterface public boolean haReady(){ return ha.ready(); }
        @JavascriptInterface public String getHubUrl(){ return ha.getUrl(); }
        @JavascriptInterface public String apiCall(String method, String path, String body){
            return ha.apiCall(method, path, body == null ? "" : body);
        }
        @JavascriptInterface public void openSettings(){
            runOnUiThread(new Runnable(){
                @Override public void run(){ showSettingsDialog(); }
            });
        }
        @JavascriptInterface public void reload(){
            runOnUiThread(new Runnable(){
                @Override public void run(){ web.reload(); }
            });
        }
        @JavascriptInterface public String appVersion(){ return UpdateManager.currentName(MainActivity.this); }

        /** 检查更新（返回 JSON 字符串，同步、轻量请求） */
        @JavascriptInterface public String checkUpdate(){
            return UpdateManager.check(MainActivity.this).toString();
        }

        /** 下载并安装更新（异步；进度经 __haPush update_progress 推送） */
        @JavascriptInterface public void installUpdate(){
            if (!UpdateManager.canInstall(MainActivity.this)){
                runOnUiThread(new Runnable(){
                    @Override public void run(){
                        Toast.makeText(MainActivity.this, "请先允许「安装未知应用」权限", Toast.LENGTH_LONG).show();
                        UpdateManager.requestInstallPermission(MainActivity.this);
                    }
                });
                return;
            }
            UpdateManager.downloadAndInstall(MainActivity.this, new UpdateManager.Runnable2(){
                @Override public void run(boolean ok, String msg){
                    runOnUiThread(new Runnable(){
                        @Override public void run(){
                            if (ok) Toast.makeText(MainActivity.this,
                                    "下载完成，请在系统弹窗中确认安装", Toast.LENGTH_LONG).show();
                            else Toast.makeText(MainActivity.this, msg, Toast.LENGTH_LONG).show();
                        }
                    });
                }
            });
        }
    }
}
