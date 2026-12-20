# Smart Home Hub

Android 智能家居控制面板（`com.volcano.smarthub`）。WebView 壳 + 内置网页 UI，直连 Home Assistant。

<p align="center">
  <img src="docs/overview.png" width="23%" alt="首页概览：设备统计 / 房间概览 / 实时功率">
  <img src="docs/devices.png" width="23%" alt="全部设备：按房间分组控制">
  <img src="docs/environ.png" width="23%" alt="环境感知：温湿度 / 光照 / 电量 / 能耗">
  <img src="docs/scenes.png" width="23%" alt="智能场景：回家 / 离家 / 睡眠 / 观影">
</p>

> 界面为实时数据截图：53 个可控设备、6 个房间、实时功率与能耗统计。

## 特性

- **零令牌配置**：HA 访问令牌不写在 App 里，由内网 agent 统一保管并动态发放
  - 内网：`GET http://<agent>:8125/token`
  - 外网：`GET <tunnel>/__agent__/ha-token?sharecode=...`
- **内外网自动切换**：启动时探测内网 HA 可达 → 内网直连；否则走外网隧道（只需 sharecode 过平台门禁）
- **实时状态**：WebSocket 订阅 `state_changed`，状态秒级推送
- **软件自更新**（v3.1+）：设置 → 软件更新 → 检查更新，源为 GitHub Release latest

## 自更新机制

每次 Release 上传两个资产：

| 资产 | 说明 |
|---|---|
| `smart-home-hub.apk` | 安装包 |
| `version.json` | `{"versionName":"3.1","versionCode":4}` |

App 使用稳定地址检查/下载（自动跟随 latest，直连失败自动回退 gh-proxy.com 镜像）：

```
https://github.com/volcanochen/smart-home-hub/releases/latest/download/version.json
https://github.com/volcanochen/smart-home-hub/releases/latest/download/smart-home-hub.apk
```

版本号规则：每迭代一次功能必须升级版本号（versionName 与 versionCode 同步 +1 档），发布新 Release。

## 构建

手工构建链（无需 Gradle）：aapt2 + javac + d8 + zipalign + apksigner，见 `build.sh`。
Web UI 源码在 `../smart-home-hub/static/`，构建脚本自动同步进 assets。

```bash
bash build.sh
```

## 外网隧道架构

外网访问基于自建 WS 隧道（云端跑在 WorkBuddy 托管平台，agent 跑在 NAS）：
云端只有 HTTPS 单端口，agent 主动出站建隧道（NAT 后无需端口映射），
HTTP 应用层转发 + WebSocket 原始字节透传，详见隧道项目 README。

## 安全说明

仓库内 `sharecode` 为外网访问门禁凭证，泄露即代表隧道可被访问；如需轮换，
在云端重新生成并同步更新 App 默认值或用户配置。
