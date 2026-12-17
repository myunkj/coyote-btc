# coyote-btc · 波动电击

用币种实时价格波动驱动 **DG-LAB 郊狼 3.0** 脉冲的完整项目，包含两个版本：

| 版本 | 说明 | 依赖 |
| --- | --- | --- |
| `coyote-apk/` | **独立安卓 App**：装到自己手机上就能用，不依赖任何服务器；每个人各自配置自己的币种、郊狼配对和布防状态 | Android 7+，网络 |
| `coyote-btc-app/` | **本地 Web 应用**：Node 服务器 + 浏览器页面，支持多人独立会话与在线人数 | Node.js 22+ |

## 功能

- 自定义币种（`BTC`、`ETH`、`DOGE` 等，2–12 位字母数字），自动换算为 `XXX/USDT`
- 实时价格、10 秒波动、24 小时涨跌与 2 分钟价格走势图
- 连接郊狼：生成配对二维码，用手机上的 **DG-LAB 4 App** 扫码配对
- 触发方向：涨跌都触发 / 只涨 / 只跌
- 通道：涨 A / 跌 B，或只用 A、只用 B
- 24 种内置波形
- 可调波动阈值、最大强度（10–100，10 的倍数）、单次时长、冷却时间、布防自动解除时间
- 布防 / 解除布防、急停、测试一次、清零强度
- 断开连接或 App 断开时自动解除布防并清零
- 状态显示：价格、10 秒波动、24h 涨跌、已触发次数、冷却倒计时

## 工作原理

```
浏览器 / 安卓 WebView
   ├─ 每 2 秒请求 Binance Vision 行情接口（所选币种 USDT 交易对）
   ├─ 用当前价与约 10 秒前的价格算涨跌幅
   └─ 已布防且超过阈值 → dglab-kit
          │  wss://trex.dungeon-lab.cn/v4（官方 V4 中继）
          ▼
     DG-LAB 4 App ⇄ 郊狼 3.0（蓝牙）
```

- 触发强度：`min(最大强度, 四舍五入(超出阈值的倍数) × 10)`，单发时长与冷却可调
- 同一时间只发一发；冷却内跳过；布防超时自动解除
- 独立 App 内置 `dglab-kit`、`qrcode-generator`、`mqtt`，界面和逻辑都在本地 WebView 运行
- 独立 App 的在线人数通过公共 MQTT 服务匿名心跳统计（仅随机编号和时间，约 35 秒内有心跳计入）
- Web 版的每个访客通过 Cookie 获得独立会话，自己的币种、设置、郊狼连接、布防状态互不干扰；在线人数为最近 15 秒内有活动的会话数

## 快速开始

### 独立安卓 App

1. 安装 `coyote-btc.apk`（构建产物）。
2. 打开应用，选择币种并保存设置。
3. 点「连接郊狼」，用 DG-LAB 4 App 扫码。
4. 等设备出现后先「测试一次」，确认反应正常再「布防」。
5. 布防时保持 App 在前台（应用会保持屏幕常亮）。

构建方法（需要 JDK 17、Android SDK build-tools 34 / platform android-34；arm64 主机上 `aapt2` / `zipalign` 通过 qemu 运行）：

```sh
cd coyote-apk
npm install
node scripts/make-icon.mjs
./build-apk.sh
# 产物在 android/build/coyote-btc.apk
```

### Web 版

```sh
cd coyote-btc-app
npm install
./start.sh
# 打开 http://127.0.0.1:8787
```

默认监听 `0.0.0.0:8787`，同 Wi-Fi 设备可用 `http://<本机局域网IP>:8787` 访问。

## 目录结构

```
coyote-apk/
  src/app.js                 前端逻辑（行情、触发、郊狼控制、在线人数）
  src/index.template.html    界面模板
  build.mjs                  esbuild 打包并注入模板
  build-apk.sh               构建 APK
  android/                   AndroidManifest、MainActivity、图标
  scripts/make-icon.mjs      生成应用图标

coyote-btc-app/
  server.mjs                 Node HTTP 服务、会话管理、行情与郊狼控制
  public/index.html          浏览器界面
  start.sh                   启动脚本
```

## 安全

- 只限成年人使用；这是控制真实电刺激设备的软件。
- 先把最大强度设低，电极避开胸口与心脏路径。
- DG-LAB App 上的强度上限同样生效；发生异常请使用「急停」并断开设备。
- 安卓系统可能在后台暂停 WebView，布防时请保持 App 在前台。

## License

MIT
