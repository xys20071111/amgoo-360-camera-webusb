# AMGOO 360 WebUSB 控制台

在 Chrome / Edge（桌面或 Android Chrome）里通过 **WebUSB** 直接控制 AMGOO（VPai 方案）360 相机：
实时 H.264 预览、相机拍照、Daydream 控制器拍照、自拍杆音量键拍照、视频截图、本地录像、相机端录像、文件列表与下载。

不需要安装 Python 网关，也不需要把相机的 WebSocket 端口转发到本地；
浏览器会自己实现 TCP2USB 协议，把 USB 上的 8720 / 8721 端口当成 TCP 连接使用。

```
┌──────────────────────────── Chrome ────────────────────────────┐
│  index.html / main.js                                          │
│    ├─ H264Player      WebCodecs 解码 → canvas → 截图/录像       │
│    ├─ Camera          控制 WS :8721 / 媒体 WS :8720 / HTTP 下载  │
│    ├─ WsClient        RFC6455 客户端（跑在 TCP 会话上）          │
│    └─ UsbBridge       WebUSB + TCP2USB 帧复用                   │
└───────────────────────────────┬────────────────────────────────┘
                                │ USB bulk IN/OUT
┌───────────────────────────────▼────────────────────────────────┐
│ AMGOO / VPai 相机                                               │
│  :8720 /Vpaimedia   H.264 + 音频 二进制 WebSocket               │
│  :8721 /req         控制 JSON WebSocket + HTTP 文件服务          │
│  :23                telnet（调试，本程序未使用）                 │
└────────────────────────────────────────────────────────────────┘
```

## 运行

```bash
python3 webusb/serve.py
# 打开 http://localhost:8787
```

页面必须从 `http://localhost`、`http://127.0.0.1` 或 `https://` 打开，
否则 Chrome 不会暴露 `navigator.usb`。

生产环境可以直接把这个目录静态部署到 GitHub Pages、Netlify、Cloudflare Pages
等支持 HTTPS 的站点；页面没有构建步骤，`serve.py` 只是本地开发用的静态服务器。
部署时把站点根目录指向 `webusb/`（或者部署仓库根目录后访问 `/webusb/`）即可。

### Linux udev 权限

仓库根目录已有 `99-amgoo-camera.rules`。安装并重新加载：

```bash
sudo cp 99-amgoo-camera.rules /etc/udev/rules.d/
sudo udevadm control --reload-rules
sudo udevadm trigger
```

规则做两件事：

1. 给 `0525:a4a0` 设备可读写权限；
2. 从 `usbtest` 内核驱动解绑接口 0，让 Chrome 可以 `claimInterface()`。

改完后请重新插拔相机。若 Chrome 报 “Unable to claim interface”，通常就是
`usbtest` 仍占用接口，或者有另一个程序（例如正在运行的 Python 网关）已经打开了设备。

Windows / macOS 通常不需要 udev。Windows 上如果设备被某个内核驱动占用、
Chrome 设备选择器里无法访问，可以用 Zadig 给它安装 WinUSB 驱动后再连接。

### Android / 手机

Chrome for Android 支持 WebUSB（MDN BCD 中 `chrome_android` 与桌面 Chrome 一样是
Chrome 61+），所以把页面静态部署到 HTTPS 后，手机 Chrome 可以直接使用。注意：

- **必须是 Chrome，不是 WebView/内置浏览器**。Android WebView 暴露了 `navigator.usb`，
  但明确不支持 WebUSB；微信、QQ 等内置浏览器通常也不行。
- 手机需要支持 **USB OTG / USB Host**，并使用合适的转接头。相机的功耗也要考虑；
  如果手机带不动，使用带供电的 OTG Hub。
- 页面必须是 **HTTPS 或 localhost 安全上下文**。`http://192.168.x.x` 这种局域网
  HTTP 地址不会暴露 `navigator.usb`，所以静态 HTTPS 部署反而比本地 LAN 服务更方便。
- Chrome 会弹出 USB 权限确认。如果设备被其它 App（相机 App、USB 调试工具）占用，
  先关闭它们；必要时拔插一次。
- Android Chrome 不支持 File System Access API（`showSaveFilePicker`），
  本页会自动回退到 Blob + `<a download>`。大文件会占用内存；长时间录像优先用
  原始 H.264 模式，或从文件列表逐个下载到手机“下载”目录。
- WebCodecs 在手机上通常走硬件 H.264 解码，但不同 SoC 支持的 profile 可能不同。
  如果预览黑屏但帧计数在涨，先切到“H.264（原始码流）”录几秒，用 VLC 验证码流；
  再根据日志里的 WebCodecs 候选结果判断是否是解码器问题。
- 如果把页面嵌进 iframe，需要给 iframe 加 `allow="usb"`，并且最好直接打开页面，
  避免跨域 iframe 的权限限制。

## 连接模式

| VID:PID | 模式 | 处理 |
| --- | --- | --- |
| `0525:a4a0` | USB gadget + TCP2USB | 正常工作模式 |
| `040d:300a` | UVC 摄像头模式 | 程序发送 `SetBulkMode (0x40, 0x71)`，然后需要重新插拔 |

UVC 模式下没有 bulk IN/OUT 端点，所以不能直接跑 TCP2USB。
发送切换命令后，设备会重新枚举成 `0525:a4a0`。

## 功能

### 实时预览

媒体 WebSocket 的二进制帧格式是：

```
{JSON 头} + 1~2 字节填充 + Annex B H.264 数据
```

JSON 头包含 `time`、`audio`、`cookie`。程序用花括号配对找到 JSON 结尾，
再在后面的短窗口里寻找 `00 00 01` 起始码，因此不依赖固件具体的填充字节数。
视频交给 `VideoDecoder`（Annex B，无 `description`）解码，画到 canvas 上。

相机可能把一个 access unit（甚至一个 NAL）拆到多个 WebSocket 二进制消息里，
所以 `H264Player` 不是逐消息解码，而是维护一个跨消息的 Annex B 字节缓冲：
先按起始码提取完整 NAL，再用 `first_mb_in_slice`（slice 首字节的最高位）判断
新 picture 的边界，重组成完整 access unit 后送 `VideoDecoder`。这样对
“一帧一个消息”“一帧多个 slice”“NAL 跨消息”都兼容。

### 相机拍照

发送：

```json
{"cmd":"takePic","cookie":123}
```

相机返回文本帧：

```json
{"cmd":"takePic","ret":0,"filename":"http://.../xxx.jpg","flag":1}
```

- `flag=1`：无 SD 卡，照片在 `/tmp`，下载后程序会自动删除；
- `flag!=1`：照片在 SD 卡上，也照常通过 HTTP 下载；
- 如果 `takePic` 失败或没有返回 `filename`，程序自动改用**视频截图**兜底。

默认启用“音量下键拍照”。连接相机后，按自拍杆的音量减键会调用同一套相机拍照流程；
也可以取消勾选关闭。浏览器必须将 `AudioVolumeDown` / `VolumeDown` 按键事件交给页面，
Android Chrome 或特定自拍杆可能仍会直接调节系统音量。

### Daydream Controller 拍照

点击“连接 Daydream”，在浏览器设备选择器中选择控制器并授权；连接后按控制器的 **App button**
即可调用相机拍照流程，再次点击按钮可断开。实现基于 Web Bluetooth，使用 `0xfe55` 服务、
`00000001-1000-1000-8000-00805f9b34fb` 输入特征值，并读取报告第 19 字节的 bit 2（App button）。

需要支持 Web Bluetooth 的浏览器和 HTTPS/localhost 安全上下文。参考库
[`mrdoob/daydream-controller.js`](https://github.com/mrdoob/daydream-controller.js) 提示，Google 后续固件
更新后可能不再支持该 Web Bluetooth 协议；若连接失败或按键无反应，可能是控制器固件协议已变化。

### 从视频截图

把当前解码画面 `canvas.toBlob('image/jpeg')` 导出。
这是无 SD 卡型号最可靠的拍照方式。

### 本地录像

两种格式：

| 格式 | 实现 | 特点 |
| --- | --- | --- |
| WebM | `canvas.captureStream(30)` + `MediaRecorder` | 浏览器可直接播放；视频-only（canvas 没有音轨） |
| H.264 | 直接写媒体流的 Annex B 数据 | 不重新编码、质量无损；文件需 VLC/ffmpeg 播放；等关键帧后才开始写 |

### 相机端录像

发送 `startRec` / `stopRec`。停止时相机返回 `filename`，程序通过 HTTP 下载 MP4。
SD 卡型号会写入 `/mnt/sdcard/...`；无 SD 型号会写入 `/tmp/...`（见下节）。

### 文件列表与下载

控制 WebSocket：

```json
{"action":"filelist","cookie":123}
```

返回 `list`，每项包含 `filename`、`size`、`url`、`thumbnailurl`。
下载时程序在 USB 上新建一条到 8721 的 TCP 会话，直接发 HTTP GET：

```
GET /sdcard/xxx.mp4 HTTP/1.1
Host: 127.0.0.1
Connection: close
```

支持 `Content-Length`、`Transfer-Encoding: chunked` 和读到连接关闭三种情况。
Chrome 支持 File System Access API 时用 `showSaveFilePicker()` 流式写盘，
否则回退到内存 Blob + `<a download>`。

## 无 SD 卡型号能否把保存目录指向 `/tmp`？

**可以，而且这正是固件的默认行为。** 不是需要额外打开的开关。

从 `firmware/mtd2_Rootfs.bin` 和 `firmware/mtd3_Jffs2.bin` 解包后可以看到：

1. `rootfs/etc/fstab`：

   ```
   tmpfs /tmp tmpfs size=16m
   ```

   `/tmp` 是 16 MB 的 tmpfs。

2. `rootfs/etc/rc.local` 里还有：

   ```sh
   ln -s /mnt/sdcard /tmp
   ```

   设计意图就是把 `/tmp` 当作存储根；实际启动时 fstab 已经先挂了 tmpfs，
   所以这行会变成 `/tmp/sdcard` 符号链接，但媒体服务仍然使用 `/tmp`。

3. `VpaiMediaServer` 的 `MediaRecorder::createFolder()`（ARM 地址 `0x23d98`）
   逻辑是：

   ```
   if (isSdcardMounted())
       folder = "/mnt/sdcard/" + subdir + "/";
   else
       folder = "/tmp/" + subdir + "/";
   ```

   所以**未挂载 SD 卡时，照片和录像默认就写入 `/tmp`**。

4. `MediaRecorder::takePicture()`（`0x233e8`）调用 `createFolder()`，
   然后显式检查目录是否以 `/tmp/` 开头，并据此设置返回的 `flag=1`。
   手机 App 看到 `flag=1` 就走 `downloadAndDeleteFile(url)`：下载后删除，
   正是为了及时清空 16 MB 的 `/tmp`。

5. 媒体命令解析器（`MediaWebSocketServer::ThreadLoop`，`0x1cf14`）
   确实支持 `"storage"` 字段：

   ```json
   {"cmd":"toggleRec","timelimit":0,"timelapse":0,"storage":"/tmp","cookie":1}
   ```

   它会调用 `MediaRecorder::setRecordStorage()`（`0x22afc`）。
   **但是**这个固件里的 `MediaRecorder::toggleRecord()`（`0x21cd4`）
   被实现成直接返回 `"No Sdcard"` / `ret=-3`，所以 `toggleRec` 的
   `storage` 覆盖在该型号上没有实际效果。要录像应使用 `startRec` / `stopRec`；
   媒体服务在构造 `MediaRecorder` 时已经通过 `createFolder()` 选好目录
   （无卡时即 `/tmp`），`takePicture()` 每次拍照也会重新调用 `createFolder()`。

**结论：**

- 拍照：无 SD 时自动写 `/tmp`，`takePic` 返回 `flag=1`，下载后删除即可。
- 录像：`startRec` 也会写 `/tmp`，但 16 MB 只够默认码率下几秒钟。
  `storage` 参数无法绕过 `toggleRec` 的无卡限制。
- 想录更久，只有三条路：
  1. 用本页的**本地录像**（推荐）；
  2. 在相机上重新挂载更大的 tmpfs（需要 telnet/root，且受 RAM 限制）；
  3. 改固件/内核，把媒体目录指到可写的 JFFS2 分区（`/mnt/flash` 只有 ~11 MB，
     也会磨损闪存，不建议）。

## 目录结构

```
webusb/
  index.html          页面结构
  styles.css          设计令牌 + 深/浅色主题
  serve.py            本地静态服务器（127.0.0.1:8787）
  js/
    main.js            UI 绑定、拍照/录像/下载流程
    usb-transport.js   WebUSB + TCP2USB 帧与 TCP 会话
    ws-client.js       WebSocket 客户端（握手/掩码/分片/ping-pong）
    h264-player.js     Annex B 解析 + WebCodecs 解码 + canvas + 截图
    camera.js          相机控制/媒体 API + HTTP over USB
```

## 协议速查

TCP2USB 帧（小端）：

```
AC BD 83 03 00 | cmd(1) | plen(2) | conn_id(4) | payload
```

| cmd | 名称 | 说明 |
| --- | --- | --- |
| `0x0A` | CONNECT | payload = 远端端口（uint32 LE） |
| `0x0B` | CONNECT_REPLY | payload = int32 结果（0 成功） |
| `0x14` | DATA | TCP 字节流 |
| `0x15` | FLOW | 流控（本程序忽略） |
| `0x1E` | CLOSE | 关闭连接 |

控制命令（`:8721/req`）：`getdeviceinfo`、`filelist`、`deletefiles`、`synctime`、
`restartdevice`、`setlanguage` 等。

媒体命令（`:8720/Vpaimedia`）：`startPrv`、`stopPrv`、`takePic`、`startRec`、
`stopRec`、`toggleRec`、`setResolution`、`setVideoConfig`、`audio`、`videoInfo` 等。

## 已知限制

- 本地 WebM 录像没有音频（canvas 音轨为空）；相机端 MP4 有音频。
- 原始 H.264 模式要等一个关键帧才开始写，开头可能丢不到一个 GOP。
- WebCodecs 能否硬解取决于 Chrome 和系统；H.264 需要浏览器支持对应 profile。
- 同一时刻只能有一个程序占用相机 USB；运行本页前请关闭 Python 网关/推流脚本。
- `serve.py` 只绑定 `127.0.0.1`，适合本地开发；静态部署时由托管平台提供 HTTPS。
- 文件下载通过 USB 传输，速度受 USB 2.0 bulk 与相机端 HTTP 服务限制。

## 排错

| 现象 | 处理 |
| --- | --- |
| `navigator.usb` 不存在 | 用 Chrome/Edge（桌面或 Android Chrome），并通过 HTTPS/localhost 打开；Android WebView 不支持 |
| 设备选择器里没有相机 | 检查 USB 线/供电；确认 `lsusb` 能看到 `0525:a4a0`；Android 检查 OTG |
| `Unable to claim interface` | Linux 安装 udev 规则、解除 `usbtest`；Android 关闭其它占用 USB 的 App |
| 连接后没有视频帧 | 先看日志里的 `startPrv → ...`；`ret=-2` 说明预览已被其它客户端占用，先停止预览再开始，或关闭 Python 网关。再看右上角“帧”计数：一直为 0 说明二进制媒体帧没到；在涨但黑屏说明解码/渲染问题 |
| 帧计数在涨但黑屏 | 看日志里的 `首个视频帧 ... NAL=[...] 头字节=...` 和 `WebCodecs H.264 候选：...`；切到“H.264（原始码流）”录几秒，用 VLC/ffmpeg 验证码流。若 VLC 能播，问题在 WebCodecs/Canvas |
| 有画面但拍照失败 | 无 SD 型号可能 `/tmp` 已满；改用“从视频截图”，并清理文件 |
| 下载 404 | 相机返回的 URL 路径与 HTTP 根目录不匹配；查看日志里的候选路径 |
| WebM 录像卡顿 | 降低分辨率/码率，或改用原始 H.264 模式 |
