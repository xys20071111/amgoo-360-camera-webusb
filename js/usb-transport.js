/**
 * WebUSB transport for AMGOO / VPai 360 cameras.
 *
 * The camera exposes a USB gadget with bulk IN/OUT endpoints. A tiny
 * TCP-over-USB protocol multiplexes TCP connections to ports inside the
 * camera (8720 = media WebSocket, 8721 = control/HTTP, 23 = telnet).
 *
 * Wire format (little endian):
 *   magic  ac bd 83 03 00
 *   cmd    1 byte
 *   plen   2 bytes
 *   conn   4 bytes
 *   data   plen bytes
 */

export const DEVICE_FILTERS = Object.freeze([
  { vendorId: 0x0525, productId: 0xa4a0 },
  { vendorId: 0x040d, productId: 0x300a },
]);

export const CMD = Object.freeze({
  CONNECT: 0x0a,
  CONNECT_REPLY: 0x0b,
  DATA: 0x14,
  FLOW: 0x15,
  CLOSE: 0x1e,
});

const MAGIC = Uint8Array.of(0xac, 0xbd, 0x83, 0x03, 0x00);
const HEADER_SIZE = 12;
const MAX_PACKET = 16384;

function isAndroid() {
  return typeof navigator !== "undefined" && /Android/i.test(navigator.userAgent);
}

function claimHint() {
  return isAndroid()
    ? "Android: 检查 OTG/USB Host 转接、Chrome 的 USB 权限，并关闭其它占用 USB 的应用（相机 App、调试工具）。"
    : "Install 99-amgoo-camera.rules (and unbind the usbtest driver), then replug the camera.";
}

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

function u32le(value) {
  const out = new Uint8Array(4);
  new DataView(out.buffer).setUint32(0, value >>> 0, true);
  return out;
}

function readI32le(bytes, offset = 0) {
  if (bytes.length < offset + 4) return -1;
  return new DataView(bytes.buffer, bytes.byteOffset + offset, 4).getInt32(0, true);
}

function makeFrame(cmd, connId, payload = new Uint8Array(0)) {
  const out = new Uint8Array(HEADER_SIZE + payload.length);
  out.set(MAGIC, 0);
  out[5] = cmd;
  out[6] = payload.length & 0xff;
  out[7] = (payload.length >>> 8) & 0xff;
  new DataView(out.buffer).setUint32(8, connId >>> 0, true);
  out.set(payload, HEADER_SIZE);
  return out;
}

/**
 * A TCP-like session carried by one TCP2USB connection id.
 */
export class TcpSession {
  constructor(bridge, connId, remotePort) {
    this.bridge = bridge;
    this.connId = connId;
    this.remotePort = remotePort;
    this.closed = false;
    this.onclose = null;
    this._chunks = [];
    this._head = 0;
    this._waiters = [];
    this._connectResult = null;
    this._connectWaiter = null;
  }

  get bufferedBytes() {
    let total = 0;
    for (let i = this._head; i < this._chunks.length; i++) total += this._chunks[i].length;
    return total;
  }

  _shiftChunk() {
    if (this._head >= this._chunks.length) {
      this._chunks = [];
      this._head = 0;
      return undefined;
    }
    const chunk = this._chunks[this._head++];
    if (this._head > 256 && this._head * 2 > this._chunks.length) {
      this._chunks = this._chunks.slice(this._head);
      this._head = 0;
    }
    return chunk;
  }

  pushChunk(data) {
    if (!data || data.length === 0) return;
    if (this._waiters.length > 0) {
      const waiter = this._waiters.shift();
      if (waiter.timer !== null) clearTimeout(waiter.timer);
      waiter.resolve(data);
      return;
    }
    this._chunks.push(data);
  }

  /**
   * Resolve with the next chunk, or null on timeout / close.
   */
  read(timeoutMs = 1000) {
    const queued = this._shiftChunk();
    if (queued !== undefined) return Promise.resolve(queued);
    if (this.closed) return Promise.resolve(null);

    return new Promise((resolve) => {
      const waiter = {
        resolve: (value) => {
          if (waiter.timer !== null) clearTimeout(waiter.timer);
          resolve(value);
        },
        timer: null,
      };
      if (timeoutMs > 0) {
        waiter.timer = setTimeout(() => {
          const index = this._waiters.indexOf(waiter);
          if (index >= 0) this._waiters.splice(index, 1);
          resolve(null);
        }, timeoutMs);
      }
      this._waiters.push(waiter);
    });
  }

  async write(data) {
    if (this.closed) throw new Error("USB TCP session is closed");
    await this.bridge.writeFrame(CMD.DATA, this.connId, data);
  }

  close() {
    if (this.closed) return;
    this.closed = true;
    this.bridge.writeFrame(CMD.CLOSE, this.connId, new Uint8Array(0)).catch(() => {});
    this.bridge.sessions.delete(this.connId);
    this._resolveWaiters(null);
  }

  remoteClose() {
    if (this.closed) return;
    this.closed = true;
    this.bridge.sessions.delete(this.connId);
    this._resolveWaiters(null);
  }

  _resolveWaiters(value) {
    const waiters = this._waiters.splice(0);
    for (const waiter of waiters) {
      if (waiter.timer !== null) clearTimeout(waiter.timer);
      waiter.resolve(value);
    }
    if (typeof this.onclose === "function") {
      try {
        this.onclose();
      } catch {
        /* ignore */
      }
    }
  }

  waitForConnect(timeoutMs = 8000) {
    if (this._connectResult !== null) return Promise.resolve(this._connectResult);
    if (this.closed) return Promise.resolve(-1);
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        this._connectWaiter = null;
        resolve(-1);
      }, timeoutMs);
      this._connectWaiter = (result) => {
        clearTimeout(timer);
        this._connectWaiter = null;
        resolve(result);
      };
    });
  }

  _resolveConnect(result) {
    if (this._connectResult !== null) return;
    this._connectResult = result;
    if (this._connectWaiter) this._connectWaiter(result);
  }
}

/**
 * WebUSB bridge with TCP2USB framing.
 */
export class UsbBridge {
  constructor({ onStatus } = {}) {
    this.device = null;
    this.interfaceNumber = null;
    this.interfaceNumbers = [];
    this.endpointIn = null;
    this.endpointOut = null;
    this.sessions = new Map();
    this.nextConnId = 1;
    this.running = false;
    this._rx = new Uint8Array(0);
    this._txChain = Promise.resolve();
    this._onStatus = onStatus || (() => {});
    this._readTask = null;
  }

  _notify(type, detail) {
    try {
      this._onStatus({ type, detail });
    } catch {
      /* ignore */
    }
  }

  async open(device) {
    if (this.device) await this.close();
    this.device = device;
    await device.open();

    if (!device.configuration) {
      const configs = device.configurations || [];
      const config =
        configs.find((cfg) =>
          cfg.interfaces.some((iface) =>
            iface.alternates.some((alt) =>
              alt.endpoints.some((ep) => ep.type === "bulk")
            )
          )
        ) || configs[0];
      if (!config) throw new Error("USB device has no configuration");
      await device.selectConfiguration(config.configurationValue);
    }

    const config = device.configuration;
    if (!config) throw new Error("USB device is not configured");
    let inChoice = null;
    let outChoice = null;

    // Prefer an alternate setting that has both bulk endpoints.
    for (const iface of config.interfaces) {
      for (const alt of iface.alternates) {
        const epIn = alt.endpoints.find((ep) => ep.direction === "in" && ep.type === "bulk");
        const epOut = alt.endpoints.find((ep) => ep.direction === "out" && ep.type === "bulk");
        if (epIn && epOut) {
          inChoice = { iface, alt, endpoint: epIn };
          outChoice = { iface, alt, endpoint: epOut };
          break;
        }
      }
      if (inChoice) break;
    }

    // Some gadgets put bulk IN and OUT on different interfaces. Claim both.
    if (!inChoice || !outChoice) {
      for (const iface of config.interfaces) {
        for (const alt of iface.alternates) {
          if (!inChoice) {
            const ep = alt.endpoints.find((ep) => ep.direction === "in" && ep.type === "bulk");
            if (ep) inChoice = { iface, alt, endpoint: ep };
          }
          if (!outChoice) {
            const ep = alt.endpoints.find((ep) => ep.direction === "out" && ep.type === "bulk");
            if (ep) outChoice = { iface, alt, endpoint: ep };
          }
        }
      }
    }

    if (!inChoice || !outChoice) {
      throw new Error(
        "No bulk IN/OUT endpoints found. The camera may be in UVC mode (040d:300a). " +
          (isAndroid()
            ? "Android: 关闭系统相机 App，确认设备没有以 UVC 模式被占用；必要时先在电脑上发送 SetBulkMode。"
            : "Use the switch-mode command, then replug it.")
      );
    }

    if (
      inChoice.iface.interfaceNumber === outChoice.iface.interfaceNumber &&
      inChoice.alt.alternateSetting !== outChoice.alt.alternateSetting
    ) {
      throw new Error(
        "Bulk IN and OUT endpoints are on different alternate settings of the same interface"
      );
    }

    const claimed = new Map();
    for (const choice of [inChoice, outChoice]) {
      const key = `${choice.iface.interfaceNumber}:${choice.alt.alternateSetting}`;
      if (!claimed.has(key)) claimed.set(key, choice);
    }

    // Record the interfaces before claiming so close() can release a partially
    // claimed configuration if one of the claim calls fails.
    this.interfaceNumbers = [...new Set([...claimed.values()].map((c) => c.iface.interfaceNumber))];
    this.interfaceNumber = this.interfaceNumbers[0] ?? null;

    try {
      for (const choice of claimed.values()) {
        await device.claimInterface(choice.iface.interfaceNumber);
      }
    } catch (error) {
      throw new Error(
        `Cannot claim USB interface. ` +
          claimHint() +
          ` Original error: ${error.message}`
      );
    }

    for (const choice of claimed.values()) {
      if (choice.alt.alternateSetting !== 0) {
        try {
          await device.selectAlternateSetting(
            choice.iface.interfaceNumber,
            choice.alt.alternateSetting
          );
        } catch {
          /* vendors often work fine on the default alternate setting */
        }
      }
    }

    this.endpointIn = inChoice.endpoint.endpointNumber;
    this.endpointOut = outChoice.endpoint.endpointNumber;
    this.running = true;
    this._notify("connected", {
      vendorId: device.vendorId,
      productId: device.productId,
      interfaceNumber: this.interfaceNumber,
      interfaceNumbers: this.interfaceNumbers,
      endpointIn: this.endpointIn,
      endpointOut: this.endpointOut,
    });
    this._readTask = this._readLoop();
  }

  writeFrame(cmd, connId, payload) {
    const frame = makeFrame(cmd, connId, payload);
    const attempt = this._txChain.then(async () => {
      if (!this.device) throw new Error("USB device is not open");
      const result = await this.device.transferOut(this.endpointOut, frame);
      if (result.status !== "ok") {
        throw new Error(`USB bulk write failed: ${result.status}`);
      }
    });
    this._txChain = attempt.catch(() => {});
    return attempt;
  }

  async connect(remotePort, timeoutMs = 8000) {
    if (!this.device) throw new Error("USB device is not open");
    const connId = this.nextConnId++;
    const session = new TcpSession(this, connId, remotePort);
    this.sessions.set(connId, session);
    await this.writeFrame(CMD.CONNECT, connId, u32le(remotePort));
    const result = await session.waitForConnect(timeoutMs);
    if (result !== 0) {
      session.close();
      throw new Error(
        result === -1
          ? `Camera port ${remotePort} did not reply`
          : `Camera port ${remotePort} refused the connection (code ${result})`
      );
    }
    return session;
  }

  async _readLoop() {
    try {
      while (this.running) {
        let result;
        try {
          result = await this.device.transferIn(this.endpointIn, MAX_PACKET);
        } catch (error) {
          if (this.running) {
            this._notify("error", `USB read failed: ${error.message}`);
          }
          break;
        }
        if (!this.running) break;
        if (result.status !== "ok") {
          this._notify("error", `USB read status: ${result.status}`);
          break;
        }
        const view = result.data;
        if (view && view.byteLength > 0) {
          const bytes = new Uint8Array(view.buffer, view.byteOffset, view.byteLength);
          this._consume(bytes);
        }
      }
    } finally {
      this._handleDisconnect();
    }
  }

  _consume(bytes) {
    this._rx = concat(this._rx, bytes);

    while (this._rx.length >= HEADER_SIZE) {
      const start = indexOfBytes(this._rx, MAGIC);
      if (start < 0) {
        // Keep a short tail in case the magic is split across transfers.
        this._rx = this._rx.slice(Math.max(0, this._rx.length - MAGIC.length + 1));
        return;
      }
      if (start > 0) this._rx = this._rx.slice(start);
      if (this._rx.length < HEADER_SIZE) return;

      const cmd = this._rx[5];
      const payloadLength = this._rx[6] | (this._rx[7] << 8);
      const total = HEADER_SIZE + payloadLength;
      if (this._rx.length < total) return;

      const connId =
        this._rx[8] | (this._rx[9] << 8) | (this._rx[10] << 16) | (this._rx[11] << 24);
      const payload = this._rx.slice(HEADER_SIZE, total);
      this._rx = this._rx.slice(total);
      this._dispatch(cmd, connId >>> 0, payload);
    }
  }

  _dispatch(cmd, connId, payload) {
    const session = this.sessions.get(connId);
    if (!session) {
      this.writeFrame(CMD.CLOSE, connId, new Uint8Array(0)).catch(() => {});
      return;
    }

    switch (cmd) {
      case CMD.CONNECT_REPLY:
        session._resolveConnect(readI32le(payload));
        break;
      case CMD.DATA:
        session.pushChunk(payload);
        break;
      case CMD.CLOSE:
        session.remoteClose();
        break;
      case CMD.FLOW:
        break;
      default:
        break;
    }
  }

  _handleDisconnect() {
    if (!this.running && !this.device) return;
    this.running = false;
    for (const session of this.sessions.values()) session.remoteClose();
    this.sessions.clear();
    this._notify("disconnect", null);
  }

  async close() {
    this.running = false;
    this._handleDisconnect();
    const device = this.device;
    this.device = null;
    if (device) {
      for (const interfaceNumber of this.interfaceNumbers) {
        try {
          await device.releaseInterface(interfaceNumber);
        } catch {
          /* ignore */
        }
      }
      try {
        await device.close();
      } catch {
        /* ignore */
      }
    }
    this.interfaceNumber = null;
    this.interfaceNumbers = [];
    this.endpointIn = null;
    this.endpointOut = null;
  }
}

/**
 * UVC-mode cameras (040d:300a) need a vendor-specific control request before
 * they expose the bulk TCP2USB endpoints. After this succeeds, unplug/replug.
 */
export async function switchUvcToBulk(device) {
  await device.open();
  try {
    await device.controlTransferOut({
      requestType: "vendor",
      recipient: "device",
      request: 0x71,
      value: 0,
      index: 0,
    });
  } finally {
    try {
      await device.close();
    } catch {
      /* the gadget may already have re-enumerated */
    }
  }
}
