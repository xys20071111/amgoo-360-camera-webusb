/**
 * High-level AMGOO / VPai camera API over the WebUSB TCP2USB bridge.
 */

import { WsClient } from "./ws-client.js";
import { findStartCode } from "./h264-player.js";

const CTRL_PORT = 8721;
const MEDIA_PORT = 8720;
const CTRL_PATH = "/req";
const MEDIA_PATH = "/Vpaimedia";

const CRLF = new Uint8Array([0x0d, 0x0a]);
const CRLFCRLF = new Uint8Array([0x0d, 0x0a, 0x0d, 0x0a]);
const encoder = new TextEncoder();
const decoder = new TextDecoder();

function concat(a, b) {
  if (!a || a.length === 0) return b;
  if (!b || b.length === 0) return a;
  const out = new Uint8Array(a.length + b.length);
  out.set(a, 0);
  out.set(b, a.length);
  return out;
}

function indexOfBytes(haystack, needle, from = 0) {
  const last = haystack.length - needle.length;
  outer: for (let i = from; i <= last; i++) {
    for (let j = 0; j < needle.length; j++) {
      if (haystack[i + j] !== needle[j]) continue outer;
    }
    return i;
  }
  return -1;
}

export function formatBytes(value) {
  const n = Number(value) || 0;
  if (n <= 0) return "0 B";
  const units = ["B", "KB", "MB", "GB", "TB"];
  let index = 0;
  let size = n;
  while (size >= 1024 && index < units.length - 1) {
    size /= 1024;
    index++;
  }
  const digits = index === 0 || size >= 10 ? 0 : 1;
  return `${size.toFixed(digits)} ${units[index]}`;
}

export function basename(path) {
  if (!path) return "file";
  let value = String(path);
  try {
    value = new URL(value, "http://127.0.0.1").pathname;
  } catch {
    /* use the raw string */
  }
  const parts = value.split("/").filter(Boolean);
  const last = parts.length ? parts[parts.length - 1] : "file";
  try {
    return decodeURIComponent(last);
  } catch {
    return last;
  }
}

export function guessMime(path) {
  const name = basename(path).toLowerCase();
  if (name.endsWith(".jpg") || name.endsWith(".jpeg")) return "image/jpeg";
  if (name.endsWith(".png")) return "image/png";
  if (name.endsWith(".mp4")) return "video/mp4";
  if (name.endsWith(".h264") || name.endsWith(".264")) return "video/h264";
  if (name.endsWith(".webm")) return "video/webm";
  return "application/octet-stream";
}

export function parseDeviceInfo(message) {
  return {
    version: Number(message.version ?? 0),
    product: message.product ?? "",
    manufactory: message.manufactory ?? "",
    module: String(message.module ?? "").trim(),
    sdsize: Number(message.sdsize ?? 0),
    sdused: Number(message.sdused ?? 0),
    remainbattery: Number(message.remainbattery ?? 0),
    devicestatus: Number(message.devicestatus ?? 0),
    externalpower: Number(message.externalpower ?? 0),
    deviceid: message.deviceid ?? "",
    mac: message.mac ?? "",
    idletime: message.idletime ?? -1,
    stationenabled: Number(message.stationenabled ?? 0),
  };
}

/**
 * Parse one binary media frame.
 * Returns { header, data } where data is the Annex B H.264 payload (or audio).
 */
export function parseMediaFrame(payload) {
  if (!payload || payload.length === 0) return null;

  let depth = 0;
  let start = -1;
  let end = -1;
  for (let i = 0; i < payload.length; i++) {
    const byte = payload[i];
    if (byte === 0x7b) {
      if (depth === 0) start = i;
      depth++;
    } else if (byte === 0x7d) {
      depth--;
      if (depth === 0) {
        end = i;
        break;
      }
    }
    if (depth < 0) break;
  }
  if (start < 0 || end < 0) return null;

  let header;
  try {
    header = JSON.parse(decoder.decode(payload.subarray(start, end + 1)));
  } catch {
    return null;
  }

  let rawStart = end + 1;
  if (header.audio === 1) {
    // AAC/ADTS sync (0xFFF...) if present; otherwise the camera uses 2 padding
    // bytes between the JSON header and the audio payload.
    const limit = Math.min(end + 5, payload.length - 1);
    let found = -1;
    for (let i = end + 1; i < limit; i++) {
      if (payload[i] === 0xff && (payload[i + 1] & 0xf6) === 0xf0) {
        found = i;
        break;
      }
    }
    rawStart = found >= 0 ? found : Math.min(end + 3, payload.length);
  } else {
    // H.264 Annex B: find the first start code. The firmware pads with one or
    // two bytes, so search a short window instead of assuming a fixed offset.
    const found = findStartCode(payload, end + 1, Math.min(end + 8, payload.length));
    rawStart = found >= 0 ? found : Math.min(end + 3, payload.length);
  }

  return { header, data: payload.subarray(rawStart) };
}

class ChunkedDecoder {
  constructor(onChunk) {
    this.onChunk = onChunk;
    this.buffer = new Uint8Array(0);
    this.state = "size";
    this.remaining = 0;
    this.done = false;
  }

  async push(bytes) {
    this.buffer = concat(this.buffer, bytes);
    await this._drain();
  }

  async _drain() {
    while (!this.done) {
      if (this.state === "size") {
        const index = indexOfBytes(this.buffer, CRLF);
        if (index < 0) return;
        const line = decoder.decode(this.buffer.subarray(0, index)).split(";")[0].trim();
        const size = parseInt(line, 16);
        if (!Number.isFinite(size)) throw new Error("Invalid chunked HTTP body");
        this.buffer = this.buffer.subarray(index + 2);
        if (size === 0) {
          this.state = "trailer";
        } else {
          this.remaining = size;
          this.state = "data";
        }
      } else if (this.state === "data") {
        if (this.buffer.length < this.remaining + 2) return;
        const chunk = this.buffer.subarray(0, this.remaining);
        await this.onChunk(chunk);
        this.buffer = this.buffer.subarray(this.remaining + 2);
        this.state = "size";
      } else if (this.state === "trailer") {
        const index = indexOfBytes(this.buffer, CRLF);
        if (index < 0) return;
        if (index === 0) {
          this.buffer = this.buffer.subarray(2);
          this.done = true;
          return;
        }
        this.buffer = this.buffer.subarray(index + 2);
      }
    }
  }
}

/**
 * Perform an HTTP/1.1 GET through a TCP2USB session.
 */
export async function httpGet(session, path, { onChunk, onProgress, timeoutMs = 60000 } = {}) {
  const request =
    `GET ${path} HTTP/1.1\r\n` +
    `Host: 127.0.0.1\r\n` +
    `User-Agent: AMGOO-WebUSB\r\n` +
    `Connection: close\r\n` +
    `\r\n`;
  await session.write(encoder.encode(request));

  const deadline = performance.now() + timeoutMs;
  let headerBytes = new Uint8Array(0);
  let headerEnd = -1;
  while (headerEnd < 0) {
    const remaining = deadline - performance.now();
    if (remaining <= 0) throw new Error("HTTP header timeout");
    const chunk = await session.read(remaining);
    if (!chunk) throw new Error("Connection closed before HTTP headers");
    headerBytes = concat(headerBytes, chunk);
    headerEnd = indexOfBytes(headerBytes, CRLFCRLF);
    if (headerEnd < 0 && headerBytes.length > 128 * 1024) {
      throw new Error("HTTP headers are too large");
    }
  }

  const headerText = decoder.decode(headerBytes.subarray(0, headerEnd));
  const lines = headerText.split("\r\n");
  const statusLine = lines[0] || "";
  const statusMatch = /^HTTP\/\d\.\d\s+(\d+)/.exec(statusLine);
  const status = statusMatch ? Number(statusMatch[1]) : 0;

  const headers = {};
  for (const line of lines.slice(1)) {
    const index = line.indexOf(":");
    if (index > 0) {
      headers[line.slice(0, index).trim().toLowerCase()] = line.slice(index + 1).trim();
    }
  }

  if (status !== 200) {
    throw new Error(`HTTP ${status || "error"} for ${path}`);
  }

  const parsedLength = headers["content-length"]
    ? Number.parseInt(headers["content-length"], 10)
    : Number.NaN;
  const contentLength = Number.isFinite(parsedLength) && parsedLength >= 0 ? parsedLength : null;
  const chunked = (headers["transfer-encoding"] || "").toLowerCase().includes("chunked");
  let bodyStart = headerBytes.subarray(headerEnd + 4);
  let received = 0;

  const emit = async (chunk) => {
    if (!chunk || chunk.length === 0) return;
    received += chunk.length;
    if (onChunk) await onChunk(chunk);
    if (onProgress) {
      onProgress({
        received,
        total: Number.isFinite(contentLength) ? contentLength : null,
      });
    }
  };

  if (chunked) {
    const decoderBody = new ChunkedDecoder(emit);
    await decoderBody.push(bodyStart);
    while (!decoderBody.done) {
      const chunk = await session.read(5000);
      if (!chunk) throw new Error("Chunked HTTP body was truncated");
      await decoderBody.push(chunk);
    }
  } else if (contentLength !== null) {
    if (bodyStart.length > 0) {
      await emit(bodyStart.subarray(0, Math.min(bodyStart.length, contentLength)));
    }
    while (received < contentLength) {
      const chunk = await session.read(5000);
      if (!chunk) throw new Error("HTTP body was truncated");
      const needed = contentLength - received;
      await emit(chunk.length > needed ? chunk.subarray(0, needed) : chunk);
    }
  } else {
    if (bodyStart.length > 0) await emit(bodyStart);
    while (true) {
      const chunk = await session.read(5000);
      if (!chunk) break;
      await emit(chunk);
    }
  }

  return { status, headers, size: received };
}

function randomDigits(length) {
  let out = "";
  for (let i = 0; i < length; i++) out += Math.floor(Math.random() * 10);
  return out;
}

function timeMessage() {
  const now = new Date();
  const date = `${now.getFullYear()}/${now.getMonth() + 1}/${now.getDate()}`;
  const time = `${now.getHours()}:${now.getMinutes()}:${now.getSeconds()}`;
  let timezone = "UTC";
  try {
    timezone = new Intl.DateTimeFormat("en", { timeZoneName: "long" })
      .formatToParts(now)
      .find((part) => part.type === "timeZoneName")?.value || "UTC";
  } catch {
    /* ignore */
  }
  return { date, time, timezone };
}

export class Camera {
  constructor(bridge, handlers = {}) {
    this.bridge = bridge;
    this.handlers = handlers;
    this.ctrl = null;
    this.media = null;
    this.ctrlSession = null;
    this.mediaSession = null;
    this.player = null;
    this.deviceInfo = null;
    this.closed = false;
    this.cookie = 0;
    this.ctrlPending = new Map();
    this.mediaPending = new Map();
    this.keepaliveTimer = null;
    this.ctrlLoopPromise = null;
    this.mediaLoopPromise = null;
  }

  setPlayer(player) {
    this.player = player;
  }

  async connect() {
    if (this.closed) throw new Error("Camera object is closed");

    this.ctrlSession = await this.bridge.connect(CTRL_PORT);
    this.ctrl = new WsClient(this.ctrlSession, CTRL_PATH);
    await this.ctrl.connect();
    this.ctrlLoopPromise = this._ctrlLoop();

    this.mediaSession = await this.bridge.connect(MEDIA_PORT);
    this.media = new WsClient(this.mediaSession, MEDIA_PATH);
    await this.media.connect();
    this.mediaLoopPromise = this._mediaLoop();

    try {
      await this.sendCtrl("synctime", timeMessage(), 5000);
    } catch (error) {
      this._log(`Time sync skipped: ${error.message}`, "warn");
    }

    const info = await this.sendCtrl("getdeviceinfo", { random: randomDigits(14) }, 8000);
    this.deviceInfo = parseDeviceInfo(info);
    this._emitDeviceInfo();

    this.keepaliveTimer = setInterval(() => {
      if (this.closed || !this.ctrl) return;
      const cookie = ++this.cookie;
      this.ctrl
        .sendText(JSON.stringify({ action: "getdeviceinfo", cookie, random: randomDigits(14) }))
        .catch(() => {});
    }, 5000);

    return this.deviceInfo;
  }

  _log(message, level = "info") {
    try {
      this.handlers.onLog?.({ message, level });
    } catch {
      /* ignore */
    }
  }

  _emitDeviceInfo() {
    try {
      this.handlers.onDeviceInfo?.(this.deviceInfo);
    } catch {
      /* ignore */
    }
  }

  _onError(error) {
    try {
      this.handlers.onError?.(error);
    } catch {
      /* ignore */
    }
  }

  async _ctrlLoop() {
    try {
      while (!this.closed) {
        const frame = await this.ctrl.recv(500);
        if (!frame) {
          if (this.closed || this.ctrl.closed) break;
          continue;
        }
        if (frame.opcode !== 0x1) continue;
        let message;
        try {
          message = JSON.parse(decoder.decode(frame.payload));
        } catch {
          continue;
        }

        const cookie = Number(message.cookie);
        if (Number.isFinite(cookie) && this.ctrlPending.has(cookie)) {
          const pending = this.ctrlPending.get(cookie);
          this.ctrlPending.delete(cookie);
          clearTimeout(pending.timer);
          if (message.ret !== undefined && message.ret !== 0) {
            pending.reject(new Error(`${pending.action} returned ret=${message.ret}`));
          } else {
            pending.resolve(message);
          }
        }

        if (message.action === "getdeviceinfo" && message.ret === 0) {
          this.deviceInfo = parseDeviceInfo(message);
          this._emitDeviceInfo();
        }

        try {
          this.handlers.onCtrlMessage?.(message);
        } catch {
          /* ignore */
        }
      }
    } catch (error) {
      if (!this.closed) this._onError(error);
    } finally {
      this._rejectPending(this.ctrlPending, "Control WebSocket closed");
    }
  }

  async _mediaLoop() {
    try {
      while (!this.closed) {
        const frame = await this.media.recv(500);
        if (!frame) {
          if (this.closed || this.media.closed) break;
          continue;
        }

        if (frame.opcode === 0x2) {
          const parsed = parseMediaFrame(frame.payload);
          if (parsed) {
            try {
              this.handlers.onMediaFrame?.(parsed, frame.payload);
            } catch {
              /* ignore */
            }
            if (this.player) this.player.push(parsed.data, parsed.header);
          } else {
            try {
              this.handlers.onMediaFrame?.(null, frame.payload);
            } catch {
              /* ignore */
            }
          }
          continue;
        }

        if (frame.opcode !== 0x1) continue;
        let message;
        try {
          message = JSON.parse(decoder.decode(frame.payload));
        } catch {
          continue;
        }

        if (message.cmd) {
          const queue = this.mediaPending.get(message.cmd);
          if (queue && queue.length > 0) {
            const pending = queue.shift();
            clearTimeout(pending.timer);
            if (message.ret !== undefined && message.ret !== 0 && message.ret !== -2) {
              pending.reject(new Error(`${pending.action} returned ret=${message.ret}`));
            } else {
              pending.resolve(message);
            }
          }
        }

        try {
          this.handlers.onMediaMessage?.(message);
        } catch {
          /* ignore */
        }
      }
    } catch (error) {
      if (!this.closed) this._onError(error);
    } finally {
      const pending = [];
      for (const queue of this.mediaPending.values()) pending.push(...queue);
      this.mediaPending.clear();
      for (const item of pending) {
        clearTimeout(item.timer);
        item.reject(new Error("Media WebSocket closed"));
      }
    }
  }

  _rejectPending(map, reason) {
    for (const pending of map.values()) {
      clearTimeout(pending.timer);
      pending.reject(new Error(reason));
    }
    map.clear();
  }

  sendCtrl(action, extra = {}, timeoutMs = 10000) {
    if (!this.ctrl) return Promise.reject(new Error("Control WebSocket is not connected"));
    const cookie = ++this.cookie;
    const message = { action, cookie, ...extra };
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.ctrlPending.delete(cookie);
        reject(new Error(`Timed out waiting for ${action}`));
      }, timeoutMs);
      this.ctrlPending.set(cookie, { resolve, reject, timer, action });
      this.ctrl.sendText(JSON.stringify(message)).catch((error) => {
        clearTimeout(timer);
        this.ctrlPending.delete(cookie);
        reject(error);
      });
    });
  }

  sendMedia(cmd, extra = {}, timeoutMs = 15000) {
    if (!this.media) return Promise.reject(new Error("Media WebSocket is not connected"));
    const cookie = ++this.cookie;
    const message = { cmd, cookie, ...extra };
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        const queue = this.mediaPending.get(cmd);
        if (queue) {
          const index = queue.findIndex((item) => item.cookie === cookie);
          if (index >= 0) queue.splice(index, 1);
        }
        reject(new Error(`Timed out waiting for ${cmd}`));
      }, timeoutMs);
      const queue = this.mediaPending.get(cmd) || [];
      queue.push({ resolve, reject, timer, cookie, action: cmd });
      this.mediaPending.set(cmd, queue);
      this.media.sendText(JSON.stringify(message)).catch((error) => {
        clearTimeout(timer);
        const current = this.mediaPending.get(cmd);
        if (current) {
          const index = current.findIndex((item) => item.cookie === cookie);
          if (index >= 0) current.splice(index, 1);
        }
        reject(error);
      });
    });
  }

  async startPreview() {
    try {
      const response = await this.sendMedia("startPrv", {}, 5000);
      return response;
    } catch (error) {
      // Some firmware revisions stream video without sending a text ACK.
      if (!/Timed out/.test(error.message)) throw error;
      return { cmd: "startPrv", ret: 0, assumed: true };
    }
  }

  async stopPreview() {
    try {
      return await this.sendMedia("stopPrv", {}, 4000);
    } catch (error) {
      if (/Timed out/.test(error.message)) return { cmd: "stopPrv", ret: 0, assumed: true };
      throw error;
    }
  }

  takePicture(timeoutMs = 20000) {
    return this.sendMedia("takePic", {}, timeoutMs);
  }

  startCameraRecording(timeoutMs = 15000) {
    return this.sendMedia("startRec", {}, timeoutMs);
  }

  stopCameraRecording(timeoutMs = 20000) {
    return this.sendMedia("stopRec", {}, timeoutMs);
  }

  toggleCameraRecording(timeLimit = 0, timeLapse = 0, storage = null, timeoutMs = 15000) {
    const extra = { timelimit: timeLimit, timelapse: timeLapse };
    if (storage) extra.storage = storage;
    return this.sendMedia("toggleRec", extra, timeoutMs);
  }

  fileList(timeoutMs = 20000) {
    return this.sendCtrl("filelist", {}, timeoutMs);
  }

  deleteFiles(names, timeoutMs = 20000) {
    const list = (Array.isArray(names) ? names : [names]).map((filename) => ({ filename }));
    return this.sendCtrl("deletefiles", { list }, timeoutMs);
  }

  setResolution(width, height, timeoutMs = 10000) {
    return this.sendMedia("setResolution", { width, height }, timeoutMs);
  }

  setVideoConfig(vbps, timeoutMs = 10000) {
    return this.sendMedia("setVideoConfig", { vbps }, timeoutMs);
  }

  setAudio(enabled, timeoutMs = 10000) {
    return this.sendMedia("audio", { audio: enabled ? 1 : 0 }, timeoutMs);
  }

  videoInfo(timeoutMs = 10000) {
    return this.sendMedia("videoInfo", {}, timeoutMs);
  }

  async downloadUrl(url, { onProgress } = {}) {
    const candidates = this._pathCandidates(url);
    let lastError = null;
    for (const path of candidates) {
      const session = await this.bridge.connect(CTRL_PORT);
      try {
        const chunks = [];
        const result = await httpGet(session, path, {
          onProgress,
          onChunk: async (chunk) => {
            chunks.push(chunk.slice());
          },
        });
        const blob = new Blob(chunks, { type: guessMime(path) });
        return { blob, filename: basename(path), size: result.size, path };
      } catch (error) {
        lastError = error;
      } finally {
        session.close();
      }
    }
    throw lastError || new Error(`Cannot download ${url}`);
  }

  async downloadToWritable(url, writable, { onProgress } = {}) {
    const path = this._pathCandidates(url)[0];
    if (!path) throw new Error(`Cannot determine HTTP path for ${url}`);
    const session = await this.bridge.connect(CTRL_PORT);
    try {
      const result = await httpGet(session, path, {
        onProgress,
        onChunk: async (chunk) => {
          await writable.write(chunk);
        },
      });
      return { filename: basename(path), size: result.size, path };
    } finally {
      session.close();
    }
  }

  _pathCandidates(url) {
    if (!url) return [];
    let path = null;
    try {
      const parsed = new URL(String(url), "http://127.0.0.1");
      path = parsed.pathname + parsed.search;
    } catch {
      path = String(url);
    }
    if (!path.startsWith("/")) path = `/${path}`;

    const candidates = [path];
    const name = basename(path);
    if (name && name !== "file") {
      const encoded = encodeURIComponent(name);
      if (!path.startsWith("/sdcard/")) candidates.push(`/sdcard/${encoded}`);
      if (!path.startsWith("/tmp/")) candidates.push(`/tmp/${encoded}`);
      if (!path.startsWith("/mnt/")) {
        candidates.push(`/mnt/sdcard/${encoded}`);
        candidates.push(`/mnt/flash/${encoded}`);
      }
    }
    return [...new Set(candidates)];
  }

  async close() {
    if (this.closed) return;
    this.closed = true;
    if (this.keepaliveTimer) {
      clearInterval(this.keepaliveTimer);
      this.keepaliveTimer = null;
    }
    this._rejectPending(this.ctrlPending, "Camera closed");
    for (const queue of this.mediaPending.values()) {
      for (const pending of queue) {
        clearTimeout(pending.timer);
        pending.reject(new Error("Camera closed"));
      }
    }
    this.mediaPending.clear();
    try {
      await this.ctrl?.close();
    } catch {
      /* ignore */
    }
    try {
      await this.media?.close();
    } catch {
      /* ignore */
    }
    this.ctrl = null;
    this.media = null;
  }
}
