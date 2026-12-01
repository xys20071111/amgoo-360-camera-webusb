import { DEVICE_FILTERS, UsbBridge, switchUvcToBulk } from "./usb-transport.js";
import { Camera, basename, formatBytes } from "./camera.js";
import { H264Player, hasIdr, splitAnnexB } from "./h264-player.js";
import { DaydreamController } from "./daydream-controller.js";

const $ = (id) => document.getElementById(id);

const els = {
  badge: $("device-badge"),
  connect: $("connect-btn"),
  disconnect: $("disconnect-btn"),
  help: $("help-btn"),
  helpDialog: $("help-dialog"),
  noSdDialog: $("no-sd-dialog"),

  preview: $("preview"),
  previewEmpty: $("preview-empty"),
  previewWaiting: $("preview-waiting"),
  fpsBadge: $("fps-badge"),
  streamBadge: $("stream-badge"),
  resBadge: $("res-badge"),
  recBadge: $("rec-badge"),
  recTime: $("rec-time"),

  startPreview: $("start-preview"),
  stopPreview: $("stop-preview"),
  photoDevice: $("photo-device"),
  photoLocal: $("photo-local"),
  volumeShutter: $("volume-shutter"),
  daydreamConnect: $("daydream-connect"),
  daydreamStatus: $("daydream-status"),
  recordFormat: $("record-format"),
  recordLocal: $("record-local"),
  recordCamera: $("record-camera"),

  sourceChip: $("source-chip"),
  infoModel: $("info-model"),
  infoFirmware: $("info-firmware"),
  infoId: $("info-id"),
  infoBattery: $("info-battery"),
  infoPower: $("info-power"),
  infoStorage: $("info-storage"),
  infoStatus: $("info-status"),
  storageWarning: $("storage-warning"),

  resolution: $("resolution"),
  bitrate: $("bitrate"),
  audio: $("audio"),
  applySettings: $("apply-settings"),

  refreshFiles: $("refresh-files"),
  fileList: $("file-list"),

  log: $("log"),
  clearLog: $("clear-log"),
  toast: $("toast"),
};

const state = {
  bridge: null,
  camera: null,
  player: null,
  deviceInfo: null,
  previewing: false,
  connecting: false,
  localRec: null,
  rawRec: null,
  cameraRec: false,
  cameraRecStart: 0,
  previewWaitTimer: null,
  mediaFrames: 0,
  videoFrames: 0,
  audioFrames: 0,
  files: [],
  daydream: null,
  daydreamConnecting: false,
};

let toastTimer = null;
let recTimer = null;

// ─────────────────────────────────────────────────────────────────────────────
//  Small UI helpers
// ─────────────────────────────────────────────────────────────────────────────

function log(message, level = "info") {
  const prefixes = { info: "", debug: "[调试] ", warn: "[警告] ", error: "[错误] " };
  const time = new Date().toLocaleTimeString("en-GB", { hour12: false });
  const line = `[${time}] ${prefixes[level] ?? ""}${message}`;
  els.log.textContent = els.log.textContent ? `${els.log.textContent}\n${line}` : line;
  const lines = els.log.textContent.split("\n");
  if (lines.length > 400) els.log.textContent = lines.slice(-400).join("\n");
  els.log.scrollTop = els.log.scrollHeight;
}

function toast(message) {
  els.toast.textContent = message;
  els.toast.classList.add("show");
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => els.toast.classList.remove("show"), 3600);
}

function stamp() {
  const date = new Date();
  const pad = (value) => String(value).padStart(2, "0");
  return `${date.getFullYear()}${pad(date.getMonth() + 1)}${pad(date.getDate())}-${pad(
    date.getHours()
  )}${pad(date.getMinutes())}${pad(date.getSeconds())}`;
}

function directDownload(blob, filename) {
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement("a");
  anchor.href = url;
  anchor.download = filename;
  anchor.rel = "noopener";
  document.body.append(anchor);
  anchor.click();
  anchor.remove();
  setTimeout(() => URL.revokeObjectURL(url), 60_000);
}

async function saveBlobWithPicker(blob, filename) {
  if (window.showSaveFilePicker) {
    try {
      const handle = await window.showSaveFilePicker({ suggestedName: filename });
      const writable = await handle.createWritable();
      await writable.write(blob);
      await writable.close();
      return true;
    } catch (error) {
      if (error?.name === "AbortError") return false;
      log(`保存对话框不可用，改用浏览器下载：${error.message}`, "warn");
    }
  }
  directDownload(blob, filename);
  return true;
}

function makeProgressLogger(label) {
  let last = 0;
  return ({ received, total }) => {
    const now = performance.now();
    if (now - last < 700 && (!total || received < total)) return;
    last = now;
    log(
      `${label}：${formatBytes(received)}${Number.isFinite(total) && total ? ` / ${formatBytes(total)}` : ""}`,
      "debug"
    );
  };
}

async function runAction(button, fn) {
  if (!button || button.disabled) return;
  const previous = button.disabled;
  button.disabled = true;
  button.setAttribute("aria-busy", "true");
  try {
    await fn();
  } catch (error) {
    log(`操作失败：${error.message}`, "error");
    toast(`操作失败：${error.message}`);
  } finally {
    button.disabled = previous;
    button.removeAttribute("aria-busy");
    updateButtons();
  }
}

// ─────────────────────────────────────────────────────────────────────────────
//  State → UI
// ─────────────────────────────────────────────────────────────────────────────

function updateButtons() {
  const connected = Boolean(state.camera);
  const previewing = state.previewing;
  const hasFrame = Boolean(state.player?.hasFrame);
  const hasStream = state.videoFrames > 0;
  const localRecording = Boolean(state.localRec || state.rawRec);
  const format = els.recordFormat.value;

  els.connect.disabled = connected || state.connecting;
  els.disconnect.disabled = !connected;
  els.startPreview.disabled = !connected || previewing || state.connecting;
  els.stopPreview.disabled = !connected || !previewing;
  els.photoDevice.disabled = !connected;
  els.photoLocal.disabled = !hasFrame;
  els.recordLocal.disabled =
    !connected || !previewing || (format === "webm" ? !hasFrame : !hasStream);
  els.recordCamera.disabled = !connected;
  els.refreshFiles.disabled = !connected;
  els.applySettings.disabled = !connected;
  els.recordFormat.disabled = localRecording || state.cameraRec;
  els.daydreamConnect.disabled = state.daydreamConnecting;
  els.daydreamConnect.textContent = state.daydream ? "断开 Daydream" : "连接 Daydream";

  els.recordLocal.textContent = localRecording ? "停止录像" : "开始录像";
  els.recordLocal.classList.toggle("recording", localRecording);
  els.recordCamera.textContent = state.cameraRec ? "停止相机录像" : "相机录像";
  els.recordCamera.classList.toggle("recording", state.cameraRec);
  els.recBadge.hidden = !(localRecording || state.cameraRec);
}

function setConnected(connected) {
  els.badge.dataset.state = connected ? "connected" : "disconnected";
  els.badge.textContent = connected ? "已连接" : "未连接";
  if (!connected) {
    state.deviceInfo = null;
    els.sourceChip.textContent = "未连接";
    els.fpsBadge.textContent = "0 fps";
    els.resBadge.textContent = "—";
    state.mediaFrames = 0;
    state.videoFrames = 0;
    state.audioFrames = 0;
    els.streamBadge.textContent = "0 帧";
    els.infoModel.textContent = "—";
    els.infoFirmware.textContent = "—";
    els.infoId.textContent = "—";
    els.infoBattery.textContent = "—";
    els.infoPower.textContent = "—";
    els.infoStorage.textContent = "—";
    els.infoStatus.textContent = "—";
    els.storageWarning.hidden = true;
    els.fileList.replaceChildren(
      Object.assign(document.createElement("tr"), {
        innerHTML: '<td colspan="3" class="muted">尚未读取文件列表。</td>',
      })
    );
  }
  updateButtons();
}

const STATUS_NAMES = {
  0: "空闲",
  1: "预览中",
  2: "录像中",
  3: "直播中",
};

function updateDeviceInfo(info) {
  state.deviceInfo = info;
  const model = info.module || info.product || "AMGOO";
  els.infoModel.textContent = model;
  els.infoModel.title = model;
  els.infoFirmware.textContent = info.version ? `v${info.version}` : "—";
  els.infoId.textContent = info.deviceid || "—";
  els.infoId.title = info.deviceid || "";
  els.infoBattery.textContent =
    info.externalpower && !info.remainbattery
      ? "USB 供电"
      : info.remainbattery
        ? `${info.remainbattery}%`
        : "—";
  els.infoPower.textContent = info.externalpower ? "外部 / USB" : "电池";
  els.infoStorage.textContent =
    info.sdsize > 0
      ? `${formatBytes(info.sdused)} / ${formatBytes(info.sdsize)}（SD）`
      : "无 SD 卡 · /tmp 16 MB";
  els.infoStorage.title = els.infoStorage.textContent;
  els.infoStatus.textContent = STATUS_NAMES[info.devicestatus] ?? `#${info.devicestatus}`;

  const hasSd = info.sdsize > 0;
  els.sourceChip.textContent = hasSd ? "SD 卡" : "无 SD · /tmp";
  els.sourceChip.style.color = hasSd ? "" : "var(--warning)";
  els.storageWarning.hidden = hasSd;
  els.recordCamera.title = hasSd
    ? "在相机 SD 卡上录像，停止后下载 MP4"
    : "无 SD：录像会写入 /tmp（16 MB），很快写满";
}

// ─────────────────────────────────────────────────────────────────────────────
//  Connect / disconnect
// ─────────────────────────────────────────────────────────────────────────────

async function connect() {
  if (!navigator.usb) {
    toast(
      "当前浏览器没有 WebUSB。请使用 Chrome/Edge（桌面或 Android Chrome）；Android WebView/内置浏览器不支持。"
    );
    log(
      "WebUSB 不可用。需要 Chrome/Edge（桌面或 Android Chrome，Chrome 61+），并通过 HTTPS 或 localhost 打开。",
      "error"
    );
    return;
  }

  state.connecting = true;
  updateButtons();
  els.badge.dataset.state = "connecting";
  els.badge.textContent = "选择设备…";

  try {
    const device = await navigator.usb.requestDevice({ filters: DEVICE_FILTERS });

    if (device.vendorId === 0x040d && device.productId === 0x300a) {
      await switchUvcToBulk(device);
      log("已向 UVC 设备发送 SetBulkMode (0x40, 0x71)。");
      toast("已发送切换命令，请重新插拔相机后再连接。");
      return;
    }

    await openDevice(device);
  } catch (error) {
    if (error?.name === "NotFoundError") {
      log("没有选择 USB 设备。");
    } else {
      log(`连接失败：${error.message}`, "error");
      toast(`连接失败：${error.message}`);
    }
  } finally {
    state.connecting = false;
    if (!state.camera) {
      els.badge.dataset.state = "disconnected";
      els.badge.textContent = "未连接";
    }
    updateButtons();
  }
}

async function openDevice(device) {
  const bridge = new UsbBridge({
    onStatus: (event) => {
      if (event.type === "disconnect") handleDisconnect("USB 设备已断开");
      else if (event.type === "error") log(`USB：${event.detail}`, "error");
      else if (event.type === "connected") {
        log(
          `USB 已打开：${device.productName || "AMGOO"} ` +
            `(${device.vendorId.toString(16)}:${device.productId.toString(16)})，` +
            `接口 ${event.detail.interfaceNumber}，IN=0x${event.detail.endpointIn.toString(16)}，` +
            `OUT=0x${event.detail.endpointOut.toString(16)}`
        );
      }
    },
  });

  try {
    await bridge.open(device);
  } catch (error) {
    try {
      await bridge.close();
    } catch {
      /* ignore */
    }
    throw error;
  }

  const player = new H264Player(els.preview, {
    onStats: ({ fps, width, height }) => {
      els.fpsBadge.textContent = `${Math.round(fps)} fps`;
      if (width && height) els.resBadge.textContent = `${width}×${height}`;
    },
    onFirstFrame: ({ width, height }) => {
      els.previewEmpty.hidden = true;
      els.previewWaiting.hidden = true;
      els.resBadge.textContent = `${width}×${height}`;
      log(`收到视频帧：${width}×${height}`);
      updateButtons();
    },
    onError: (error) => log(`解码器：${error.message}`, "error"),
    onInfo: (message) => log(`解码器：${message}`, "debug"),
  });

  const camera = new Camera(bridge, {
    onDeviceInfo: updateDeviceInfo,
    onError: (error) => log(`相机：${error.message}`, "error"),
    onLog: ({ message, level }) => log(message, level),
    onMediaFrame: (parsed, rawPayload) => {
      state.mediaFrames++;
      if (!parsed) {
        if (state.mediaFrames === 1) {
          log(`收到二进制媒体帧，但 JSON 头解析失败（${rawPayload.length} B）。`, "warn");
        }
        return;
      }
      const header = parsed.header || {};
      if (header.audio === 1) {
        state.audioFrames++;
      } else {
        state.videoFrames++;
        if (state.videoFrames === 1) {
          const nals = splitAnnexB(parsed.data)
            .slice(0, 8)
            .map((nal) => (nal[0] & 0x1f).toString());
          const head = Array.from(parsed.data.slice(0, 8))
            .map((byte) => byte.toString(16).padStart(2, "0"))
            .join(" ");
          log(
            `首个视频帧：payload=${rawPayload.length}B，raw=${parsed.data.length}B，` +
              `header=${JSON.stringify(header)}，NAL=[${nals.join(",")}]，头字节=${head}`
          );
        }
      }
      if (state.mediaFrames === 1 || state.mediaFrames % 10 === 0) {
        els.streamBadge.textContent =
          state.audioFrames > 0
            ? `${state.videoFrames} 帧 / A${state.audioFrames}`
            : `${state.videoFrames} 帧`;
      }
    },
    onMediaMessage: (message) => {
      if (message.cmd === "takingPic") log(`拍照中… ret=${message.ret}`);
      else if (message.cmd === "toastcommand") log(`相机提示：${JSON.stringify(message)}`);
      else if (message.cmd === "startRec" || message.cmd === "stopRec") {
        log(`媒体事件：${JSON.stringify(message)}`, "debug");
      }
    },
  });
  camera.setPlayer(player);

  state.bridge = bridge;
  state.player = player;
  state.camera = camera;

  try {
    const info = await camera.connect();
    updateDeviceInfo(info);
    setConnected(true);
    log(`相机已连接：${info.module || info.product || "AMGOO"}，固件 v${info.version}`);
    toast("相机已连接");
    await startPreview();
  } catch (error) {
    log(`初始化失败：${error.message}`, "error");
    toast(`初始化失败：${error.message}`);
    try {
      await camera.close();
    } catch {
      /* ignore */
    }
    try {
      await bridge.close();
    } catch {
      /* ignore */
    }
    state.bridge = null;
    state.camera = null;
    state.player = null;
    setConnected(false);
    throw error;
  }
}

function handleDisconnect(reason = "USB 设备已断开") {
  if (!state.camera && !state.bridge) return;
  clearPreviewWait();
  log(reason, "warn");
  toast(reason);

  const camera = state.camera;
  const bridge = state.bridge;
  const localRec = state.localRec;
  const rawRec = state.rawRec;
  state.camera = null;
  state.bridge = null;
  state.player = null;
  state.previewing = false;
  state.localRec = null;
  state.rawRec = null;
  state.cameraRec = false;
  stopRecUi();

  // Preserve whatever was already captured before the device vanished.
  if (localRec?.recorder && localRec.recorder.state !== "inactive") {
    try {
      localRec.recorder.stop();
    } catch {
      /* ignore */
    }
  }
  if (rawRec?.started && rawRec.chunks?.length) {
    try {
      const blob = new Blob(rawRec.chunks, { type: "video/h264" });
      directDownload(blob, `amgoo-${stamp()}.h264`);
      log(`USB 断开：已保存部分 H.264 录像（${formatBytes(blob.size)}）`, "warn");
    } catch (error) {
      log(`保存部分录像失败：${error.message}`, "error");
    }
  }

  Promise.resolve(camera?.close()).catch(() => {});
  Promise.resolve(bridge?.close()).catch(() => {});
  setConnected(false);
  els.previewWaiting.hidden = true;
  els.previewEmpty.hidden = false;
  setPreviewEmptyText("连接已断开", "重新插拔相机后再点击“连接相机”。");
}

async function disconnect() {
  const camera = state.camera;
  const bridge = state.bridge;
  clearPreviewWait();

  if (state.localRec || state.rawRec) {
    try {
      await stopLocalRecording();
    } catch (error) {
      log(`停止本地录像失败：${error.message}`, "warn");
    }
  }

  state.camera = null;
  state.bridge = null;
  state.player = null;
  state.previewing = false;
  state.localRec = null;
  state.rawRec = null;
  state.cameraRec = false;
  stopRecUi();

  try {
    await camera?.close();
  } catch {
    /* ignore */
  }
  try {
    await bridge?.close();
  } catch {
    /* ignore */
  }

  setConnected(false);
  els.previewWaiting.hidden = true;
  els.previewEmpty.hidden = false;
  setPreviewEmptyText("已断开", "点击“连接相机”重新开始。");
  log("已断开相机。");
}

// ─────────────────────────────────────────────────────────────────────────────
//  Preview
// ─────────────────────────────────────────────────────────────────────────────

function setPreviewEmptyText(title, body) {
  const titleEl = els.previewEmpty.querySelector(".overlay-title");
  const bodyEl = els.previewEmpty.querySelector(".overlay-body");
  if (titleEl) titleEl.textContent = title;
  if (bodyEl) bodyEl.innerHTML = body;
}

function clearPreviewWait() {
  if (state.previewWaitTimer !== null) {
    clearInterval(state.previewWaitTimer);
    state.previewWaitTimer = null;
  }
}

async function startPreview() {
  if (!state.camera) return;
  clearPreviewWait();
  state.player?.reset();
  state.mediaFrames = 0;
  state.videoFrames = 0;
  state.audioFrames = 0;
  els.streamBadge.textContent = "0 帧";
  els.previewEmpty.hidden = true;
  els.previewWaiting.hidden = false;
  els.resBadge.textContent = "—";
  els.fpsBadge.textContent = "0 fps";

  try {
    const response = await state.camera.startPreview();
    state.previewing = true;
    updateButtons();
    log(`startPrv → ${JSON.stringify(response)}`, "debug");
    if (response?.ret === -2) {
      log(
        "相机报告预览已经启动。如果仍然没有画面，可能有其它客户端占用媒体流；先停止预览再开始，或关闭 Python 网关。",
        "warn"
      );
    }

    const startedAt = performance.now();
    const timer = setInterval(() => {
      if (state.player?.hasFrame) {
        clearInterval(timer);
        if (state.previewWaitTimer === timer) state.previewWaitTimer = null;
        return;
      }
      if (performance.now() - startedAt > 8000) {
        clearInterval(timer);
        if (state.previewWaitTimer === timer) state.previewWaitTimer = null;
        if (!state.player?.hasFrame) {
          els.previewWaiting.hidden = true;
          els.previewEmpty.hidden = false;
          if (state.videoFrames > 0) {
            setPreviewEmptyText(
              "收到帧，但解码失败",
              `已收到 ${state.videoFrames} 个视频帧。请查看日志里的 WebCodecs 候选与 NAL 类型；` +
                "可先切到“H.264（原始码流）”录几秒，用 VLC 验证码流。"
            );
            log(
              `收到 ${state.videoFrames} 个视频帧，但 WebCodecs 没有解出画面（音频帧 ${state.audioFrames}）。`,
              "error"
            );
          } else {
            setPreviewEmptyText(
              "没有收到视频帧",
              "请确认相机没有被其它程序占用（例如 Python 网关），然后停止预览再重新开始。"
            );
            log(
              `8 秒内没有收到视频帧（二进制媒体帧 ${state.mediaFrames} 个，音频 ${state.audioFrames}）。`,
              "warn"
            );
          }
        }
      }
    }, 500);
    state.previewWaitTimer = timer;
  } catch (error) {
    state.previewing = false;
    els.previewWaiting.hidden = true;
    els.previewEmpty.hidden = false;
    setPreviewEmptyText("预览启动失败", "查看右侧日志获取错误详情。");
    log(`开始预览失败：${error.message}`, "error");
    toast(`开始预览失败：${error.message}`);
  } finally {
    updateButtons();
  }
}

async function stopPreview() {
  if (!state.camera) return;
  clearPreviewWait();
  try {
    await state.camera.stopPreview();
  } catch (error) {
    log(`停止预览：${error.message}`, "warn");
  }
  state.previewing = false;
  els.previewWaiting.hidden = true;
  els.previewEmpty.hidden = false;
  setPreviewEmptyText("预览已停止", "点击“开始预览”重新拉流。");
  updateButtons();
  log("预览已停止。");
}

// ─────────────────────────────────────────────────────────────────────────────
//  Photos
// ─────────────────────────────────────────────────────────────────────────────

async function takeDevicePhoto() {
  if (!state.camera) return;
  await runAction(els.photoDevice, async () => {
    try {
      const response = await state.camera.takePicture();
      if (response.ret !== 0) throw new Error(`takePic ret=${response.ret}`);
      if (!response.filename) {
        log("takePic 没有返回 filename，改用视频截图。", "warn");
        await takeScreenshot();
        return;
      }

      log(`相机返回照片：${response.filename}${response.flag === 1 ? "（无 SD /tmp）" : ""}`);
      const progress = makeProgressLogger("下载照片");
      const { blob, filename } = await state.camera.downloadUrl(response.filename, {
        onProgress: progress,
      });
      const name = filename || `amgoo-photo-${stamp()}.jpg`;
      directDownload(blob, name);
      log(`照片已保存：${name}（${formatBytes(blob.size)}）`);
      toast("照片已保存");

      const noSd = response.flag === 1 || state.deviceInfo?.sdsize === 0;
      if (noSd) {
        try {
          await state.camera.deleteFiles([filename || basename(response.filename)]);
          log(`已从相机 /tmp 删除 ${filename || basename(response.filename)}`);
        } catch (error) {
          log(`删除相机照片失败：${error.message}`, "warn");
        }
      }
      await refreshFiles();
    } catch (error) {
      log(`相机拍照失败：${error.message}`, "error");
      log("尝试从实时视频流截图兜底…", "warn");
      try {
        await takeScreenshot();
        toast("相机拍照失败，已改用视频截图");
      } catch (fallbackError) {
        log(`截图兜底也失败：${fallbackError.message}`, "error");
        toast("拍照失败：相机没有返回照片，且当前没有可用视频帧");
      }
    }
  });
}

async function takeScreenshot() {
  if (!state.player?.hasFrame) {
    toast("还没有可截图的视频帧");
    return;
  }
  const blob = await state.player.snapshot("image/jpeg", 0.95);
  const name = `amgoo-photo-${stamp()}.jpg`;
  directDownload(blob, name);
  log(`截图已保存：${name}（${formatBytes(blob.size)}）`);
  toast("截图已保存");
}

function handleVolumeShutter(event) {
  const isVolumeDown =
    event.key === "AudioVolumeUp" ||
    event.key === "VolumeUp" ||
    event.code === "AudioVolumeUp" ||
    event.keyCode === 174;
  const target = event.target;
  const isEditing =
    target instanceof HTMLElement &&
    target.closest("input, select, textarea, [contenteditable='true']");

  if (
    !isVolumeDown ||
    event.repeat ||
    !els.volumeShutter.checked ||
    !state.camera ||
    els.photoDevice.disabled ||
    els.helpDialog.open ||
    els.noSdDialog.open ||
    isEditing
  ) {
    return;
  }

  event.preventDefault();
  takeDevicePhoto();
}

async function connectDaydreamController() {
  if (state.daydream) {
    disconnectDaydreamController();
    return;
  }
  if (state.daydreamConnecting) return;

  state.daydreamConnecting = true;
  updateButtons();
  els.daydreamStatus.textContent = "正在连接…";

  const controller = new DaydreamController();
  controller.onAppButton = () => {
    if (!state.camera || els.photoDevice.disabled) return;
    log("Daydream Controller：检测到 App button，拍照。");
    takeDevicePhoto();
  };
  controller.onDisconnect = () => {
    if (state.daydream !== controller) return;
    state.daydream = null;
    els.daydreamStatus.textContent = "未连接";
    updateButtons();
    log("Daydream Controller 已断开。", "warn");
  };

  try {
    await controller.connect();
    state.daydream = controller;
    els.daydreamStatus.textContent = controller.device?.name || "已连接";
    log("Daydream Controller 已连接。按下 App button 拍照。");
  } catch (error) {
    els.daydreamStatus.textContent = "未连接";
    log(`Daydream Controller 连接失败：${error.message}`, "error");
    toast(`Daydream 连接失败：${error.message}`);
  } finally {
    state.daydreamConnecting = false;
    updateButtons();
  }
}

function disconnectDaydreamController() {
  state.daydream?.disconnect();
  state.daydream = null;
  els.daydreamStatus.textContent = "未连接";
  updateButtons();
}

// ─────────────────────────────────────────────────────────────────────────────
//  Local recording
// ─────────────────────────────────────────────────────────────────────────────

async function toggleLocalRecording() {
  if (state.localRec || state.rawRec) {
    await runAction(els.recordLocal, stopLocalRecording);
    return;
  }
  await runAction(els.recordLocal, startLocalRecording);
}

async function startLocalRecording() {
  const format = els.recordFormat.value;
  if (!state.player) {
    toast("先连接相机");
    return;
  }
  if (format === "webm" && !state.player.hasFrame) {
    toast("先等画面出现再录 WebM；如果一直黑屏，可改用 H.264（原始码流）验证");
    return;
  }
  if (format === "h264" && state.videoFrames === 0) {
    toast("还没有收到视频帧");
    return;
  }

  if (format === "webm") {
    if (typeof MediaRecorder === "undefined") {
      throw new Error("当前浏览器不支持 MediaRecorder");
    }
    const mime = [
      "video/webm;codecs=vp9",
      "video/webm;codecs=vp8",
      "video/webm",
    ].find((candidate) => MediaRecorder.isTypeSupported(candidate));
    if (!mime) throw new Error("当前浏览器不支持 WebM 录像");

    const stream = els.preview.captureStream(30);
    const chunks = [];
    let resolveStopped;
    const stopped = new Promise((resolve) => {
      resolveStopped = resolve;
    });

    const recorder = new MediaRecorder(stream, {
      mimeType: mime,
      videoBitsPerSecond: 12_000_000,
    });
    recorder.ondataavailable = (event) => {
      if (event.data && event.data.size) chunks.push(event.data);
    };
    recorder.onerror = (event) => {
      log(`WebM 录像错误：${event.error?.message || "unknown"}`, "error");
    };
    recorder.onstop = async () => {
      try {
        const blob = new Blob(chunks, { type: mime.split(";")[0] });
        log(`WebM 录像结束：${formatBytes(blob.size)}`);
        if (blob.size > 0) {
          await saveBlobWithPicker(blob, `amgoo-${stamp()}.webm`);
          toast("WebM 录像已保存");
        } else {
          toast("没有录到画面");
        }
      } catch (error) {
        log(`保存 WebM 失败：${error.message}`, "error");
        toast(`保存 WebM 失败：${error.message}`);
      } finally {
        state.localRec = null;
        stopRecUi();
        updateButtons();
        resolveStopped();
      }
    };

    recorder.start(1000);
    state.localRec = { recorder, chunks, start: Date.now(), stopped };
    startRecUi();
    log(`开始本地 WebM 录像（${mime}，30 fps）。`);
  } else {
    state.rawRec = { chunks: [], started: false, start: Date.now() };
    state.player.setRawSink((data) => {
      const recording = state.rawRec;
      if (!recording) return;
      if (!recording.started) {
        if (!hasIdr(data)) return;
        recording.started = true;
        log("已捕获关键帧，开始写入 H.264。");
      }
      recording.chunks.push(data.slice());
    });
    startRecUi();
    log("开始原始 H.264 录像，等待关键帧…");
  }
  updateButtons();
}

async function stopLocalRecording() {
  if (state.localRec) {
    const { recorder, stopped } = state.localRec;
    if (recorder.state !== "inactive") recorder.stop();
    await stopped;
    return;
  }

  if (state.rawRec) {
    state.player?.setRawSink(null);
    const recording = state.rawRec;
    state.rawRec = null;
    if (!recording.started || recording.chunks.length === 0) {
      log("原始 H.264 录像在关键帧之前停止，没有保存。", "warn");
      toast("没有录到关键帧，未保存");
    } else {
      const blob = new Blob(recording.chunks, { type: "video/h264" });
      log(`H.264 录像结束：${formatBytes(blob.size)}`);
      await saveBlobWithPicker(blob, `amgoo-${stamp()}.h264`);
      toast("H.264 录像已保存");
    }
    stopRecUi();
    updateButtons();
  }
}

function startRecUi() {
  els.recBadge.hidden = false;
  els.recTime.textContent = "00:00";
  clearInterval(recTimer);
  recTimer = setInterval(() => {
    const start = state.localRec?.start || state.rawRec?.start || state.cameraRecStart;
    if (!start) return;
    const seconds = Math.max(0, Math.floor((Date.now() - start) / 1000));
    const mm = String(Math.floor(seconds / 60)).padStart(2, "0");
    const ss = String(seconds % 60).padStart(2, "0");
    els.recTime.textContent = `${mm}:${ss}`;
  }, 400);
  updateButtons();
}

function stopRecUi() {
  clearInterval(recTimer);
  recTimer = null;
  if (!state.localRec && !state.rawRec && !state.cameraRec) {
    els.recBadge.hidden = true;
    els.recTime.textContent = "00:00";
  }
  updateButtons();
}

// ─────────────────────────────────────────────────────────────────────────────
//  Camera recording
// ─────────────────────────────────────────────────────────────────────────────

function askNoSdRecording() {
  const dialog = els.noSdDialog;
  return new Promise((resolve) => {
    const onClose = () => {
      dialog.removeEventListener("close", onClose);
      resolve(dialog.returnValue === "record");
    };
    dialog.addEventListener("close", onClose);
    dialog.returnValue = "cancel";
    dialog.showModal();
  });
}

async function toggleCameraRecording() {
  if (!state.camera) return;

  if (state.cameraRec) {
    await runAction(els.recordCamera, async () => {
      let response;
      try {
        response = await state.camera.stopCameraRecording();
      } catch (error) {
        log(`停止相机录像失败：${error.message}`, "error");
        toast("停止相机录像失败");
        return;
      }
      state.cameraRec = false;
      stopRecUi();
      log(`相机端录像已停止：${JSON.stringify(response)}`);

      if (response.filename) {
        await downloadCameraFile(
          response.filename,
          basename(response.filename),
          state.deviceInfo?.sdsize === 0
        );
      } else {
        toast("相机录像已停止");
        await refreshFiles();
      }
    });
    return;
  }

  if (state.deviceInfo && state.deviceInfo.sdsize === 0) {
    const proceed = await askNoSdRecording();
    if (!proceed) return;
  }

  await runAction(els.recordCamera, async () => {
    try {
      const response = await state.camera.startCameraRecording();
      if (response.ret !== undefined && response.ret !== 0 && response.ret !== -2) {
        throw new Error(`startRec ret=${response.ret}`);
      }
      state.cameraRec = true;
      state.cameraRecStart = Date.now();
      startRecUi();
      log("相机端录像已开始。");
      toast(state.deviceInfo?.sdsize === 0 ? "相机开始录像（写入 /tmp）" : "相机开始录像");
    } catch (error) {
      log(`开始相机录像失败：${error.message}`, "error");
      toast(`开始相机录像失败：${error.message}`);
    }
  });
}

async function downloadCameraFile(url, filename, deleteAfter) {
  try {
    const progress = makeProgressLogger(`下载 ${filename || "相机文件"}`);
    const { blob, filename: actual } = await state.camera.downloadUrl(url, {
      onProgress: progress,
    });
    const name = filename || actual || `amgoo-${stamp()}.mp4`;
    await saveBlobWithPicker(blob, name);
    log(`相机文件已保存：${name}（${formatBytes(blob.size)}）`);
    toast(`已保存 ${name}`);

    if (deleteAfter) {
      const remoteName = actual || basename(url) || name;
      try {
        await state.camera.deleteFiles([remoteName]);
        log(`已从相机 /tmp 删除 ${remoteName}`);
      } catch (error) {
        log(`删除相机文件失败：${error.message}`, "warn");
      }
    }
    await refreshFiles();
  } catch (error) {
    log(`下载相机文件失败：${error.message}`, "error");
    toast(`下载失败：${error.message}`);
  }
}

// ─────────────────────────────────────────────────────────────────────────────
//  File list
// ─────────────────────────────────────────────────────────────────────────────

async function refreshFiles() {
  if (!state.camera) return;
  await runAction(els.refreshFiles, async () => {
    try {
      const response = await state.camera.fileList();
      const files = Array.isArray(response.list) ? response.list : [];
      renderFiles(files);
      log(`相机文件列表：${files.length} 项。`);
    } catch (error) {
      log(`读取文件列表失败：${error.message}`, "error");
      els.fileList.replaceChildren(
        Object.assign(document.createElement("tr"), {
          innerHTML: '<td colspan="3" class="muted">读取文件列表失败。</td>',
        })
      );
      toast("读取文件列表失败");
    }
  });
}

function renderFiles(files) {
  state.files = files;
  const realFiles = files.filter((file) => file && file.filename);
  if (realFiles.length === 0) {
    els.fileList.replaceChildren(
      Object.assign(document.createElement("tr"), {
        innerHTML:
          '<td colspan="3" class="muted">没有文件。无 SD 卡型号的 /tmp 文件是临时的。</td>',
      })
    );
    return;
  }

  const rows = realFiles.map((file) => {
    const row = document.createElement("tr");

    const nameCell = document.createElement("td");
    nameCell.textContent = file.filename;
    nameCell.title = file.filename;
    nameCell.className = "mono";

    const sizeCell = document.createElement("td");
    const size = Number(file.size ?? file.lsize ?? 0);
    sizeCell.textContent = size > 0 ? formatBytes(size) : "—";

    const actionCell = document.createElement("td");
    actionCell.className = "file-actions";

    const downloadButton = document.createElement("button");
    downloadButton.type = "button";
    downloadButton.className = "btn small";
    downloadButton.textContent = "下载";
    downloadButton.addEventListener("click", () =>
      runAction(downloadButton, () => downloadEntry(file))
    );

    const deleteButton = document.createElement("button");
    deleteButton.type = "button";
    deleteButton.className = "btn small ghost";
    deleteButton.textContent = "删除";
    deleteButton.addEventListener("click", () =>
      runAction(deleteButton, () => deleteEntry(file, deleteButton))
    );

    actionCell.append(downloadButton, deleteButton);
    row.append(nameCell, sizeCell, actionCell);
    return row;
  });

  els.fileList.replaceChildren(...rows);
}

async function downloadEntry(file) {
  if (!state.camera) return;
  const filename = file.filename || basename(file.url);
  const sourceUrl = file.url || `/${filename}`;

  // Call the picker before any await so the user activation is still valid.
  let writable = null;
  if (window.showSaveFilePicker) {
    try {
      const handle = await window.showSaveFilePicker({ suggestedName: filename });
      writable = await handle.createWritable();
    } catch (error) {
      if (error?.name === "AbortError") return;
      log(`保存对话框不可用，改用浏览器下载：${error.message}`, "warn");
    }
  }

  const progress = makeProgressLogger(`下载 ${filename}`);
  try {
    if (writable) {
      const result = await state.camera.downloadToWritable(sourceUrl, writable, {
        onProgress: progress,
      });
      await writable.close();
      writable = null;
      log(`已保存 ${result.filename}（${formatBytes(result.size)}）`);
    } else {
      const { blob } = await state.camera.downloadUrl(sourceUrl, { onProgress: progress });
      directDownload(blob, filename);
      log(`已保存 ${filename}（${formatBytes(blob.size)}）`);
    }
    toast(`已下载 ${filename}`);
  } catch (error) {
    if (writable) {
      try {
        await writable.abort();
      } catch {
        /* ignore */
      }
    }
    log(`下载失败：${error.message}`, "error");
    toast(`下载失败：${error.message}`);
  }
}

async function deleteEntry(file, button) {
  if (!state.camera) return;
  if (!window.confirm(`确定从相机删除 ${file.filename}？`)) return;
  try {
    const response = await state.camera.deleteFiles([file.filename]);
    if (response.ret !== undefined && response.ret !== 0) {
      throw new Error(`deletefiles ret=${response.ret}`);
    }
    log(`已删除 ${file.filename}`);
    toast("已删除");
    await refreshFiles();
  } catch (error) {
    log(`删除失败：${error.message}`, "error");
    toast(`删除失败：${error.message}`);
  }
}

// ─────────────────────────────────────────────────────────────────────────────
//  Settings
// ─────────────────────────────────────────────────────────────────────────────

async function applySettings() {
  if (!state.camera) return;
  await runAction(els.applySettings, async () => {
    const resolution = els.resolution.value;
    const bitrateMbps = Number(els.bitrate.value);
    const audio = els.audio.checked;
    const messages = [];

    if (resolution !== "default") {
      const [width, height] = resolution.split("x").map(Number);
      try {
        const response = await state.camera.setResolution(width, height);
        messages.push(`分辨率 ${width}×${height} → ${JSON.stringify(response)}`);
      } catch (error) {
        messages.push(`分辨率失败：${error.message}`);
      }
    }

    if (Number.isFinite(bitrateMbps) && bitrateMbps > 0) {
      try {
        const response = await state.camera.setVideoConfig(Math.round(bitrateMbps * 1_000_000));
        messages.push(`码率 ${bitrateMbps} Mbps → ${JSON.stringify(response)}`);
      } catch (error) {
        messages.push(`码率失败：${error.message}`);
      }
    }

    try {
      const response = await state.camera.setAudio(audio);
      messages.push(`音频 ${audio ? "开" : "关"} → ${JSON.stringify(response)}`);
    } catch (error) {
      messages.push(`音频失败：${error.message}`);
    }

    for (const message of messages) log(message, "debug");
    log("视频设置已发送。部分设置可能需要重新开始预览才生效。", "warn");
    toast("视频设置已发送");
  });
}

// ─────────────────────────────────────────────────────────────────────────────
//  Dialogs / bootstrap
// ─────────────────────────────────────────────────────────────────────────────

function bindDialogs() {
  els.help.addEventListener("click", () => els.helpDialog.showModal());
  for (const dialog of [els.helpDialog, els.noSdDialog]) {
    dialog.addEventListener("click", (event) => {
      if (event.target === dialog) dialog.close();
    });
  }
}

function bootstrap() {
  bindDialogs();

  els.connect.addEventListener("click", connect);
  els.disconnect.addEventListener("click", () => {
    disconnect().catch((error) => log(`断开失败：${error.message}`, "error"));
  });
  els.startPreview.addEventListener("click", () =>
    runAction(els.startPreview, startPreview)
  );
  els.stopPreview.addEventListener("click", () =>
    runAction(els.stopPreview, stopPreview)
  );
  els.photoDevice.addEventListener("click", takeDevicePhoto);
  els.daydreamConnect.addEventListener("click", connectDaydreamController);
  document.addEventListener("keydown", handleVolumeShutter);
  els.photoLocal.addEventListener("click", () =>
    runAction(els.photoLocal, takeScreenshot)
  );
  els.recordLocal.addEventListener("click", toggleLocalRecording);
  els.recordCamera.addEventListener("click", toggleCameraRecording);
  els.refreshFiles.addEventListener("click", refreshFiles);
  els.applySettings.addEventListener("click", applySettings);
  els.clearLog.addEventListener("click", () => {
    els.log.textContent = "";
  });

  els.recordFormat.addEventListener("change", updateButtons);

  if (!navigator.usb) {
    els.connect.disabled = true;
    log(
      "当前浏览器没有 navigator.usb。请使用 Chrome/Edge（桌面或 Android Chrome）；Android WebView/内置浏览器不支持 WebUSB。",
      "error"
    );
  } else {
    navigator.usb.addEventListener("disconnect", (event) => {
      if (state.bridge && event.device === state.bridge.device) {
        handleDisconnect("USB 设备已断开");
      }
    });
  }

  if (typeof VideoDecoder === "undefined") {
    log("当前浏览器没有 WebCodecs VideoDecoder，无法解码 H.264。请升级 Chrome。", "error");
  } else {
    Promise.all(
      ["avc1.42E01E", "avc1.640028"].map(async (codec) => {
        try {
          const result = await VideoDecoder.isConfigSupported({ codec });
          return `${codec}:${result.supported ? "yes" : "no"}`;
        } catch (error) {
          return `${codec}:${error.message}`;
        }
      })
    )
      .then((results) => log(`WebCodecs H.264 基础候选：${results.join("，")}`, "debug"))
      .catch(() => {});
  }
  if (typeof MediaRecorder === "undefined") {
    log("当前浏览器没有 MediaRecorder，WebM 本地录像不可用；仍可使用原始 H.264 模式。", "warn");
  }

  setConnected(false);
  els.previewEmpty.hidden = false;
  setPreviewEmptyText("还没有画面", "通过 USB 连接相机，然后点击 <strong>开始预览</strong>。");

  const isSecure =
    location.protocol === "https:" ||
    location.hostname === "localhost" ||
    location.hostname === "127.0.0.1";
  if (!isSecure) {
    log(
      "当前页面不是安全上下文。WebUSB 需要 https 或 localhost；Android 上 http://192.168.x.x 不行，请用静态 HTTPS 部署。",
      "error"
    );
    toast("请通过 https 或 localhost 打开本页面");
  }

  log("AMGOO WebUSB 控制台已就绪。");
}

bootstrap();
