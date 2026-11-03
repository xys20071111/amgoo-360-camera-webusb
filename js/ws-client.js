/**
 * Minimal RFC 6455 WebSocket client over a TcpSession.
 *
 * The camera's servers speak plain WebSocket on top of their TCP2USB tunnel:
 *   8720 /Vpaimedia  -> H.264/audio binary frames + JSON text responses
 *   8721 /req        -> JSON control messages
 */

const GUID = "258EAFA5-E914-47DA-95CA-5AB5DC11B735";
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

function bytesToBase64(bytes) {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary);
}

function randomKey() {
  const bytes = new Uint8Array(16);
  crypto.getRandomValues(bytes);
  return bytesToBase64(bytes);
}

async function acceptKey(key) {
  const digest = await crypto.subtle.digest("SHA-1", encoder.encode(key + GUID));
  return bytesToBase64(new Uint8Array(digest));
}

const CRLFCRLF = new Uint8Array([0x0d, 0x0a, 0x0d, 0x0a]);

export class WsClient {
  constructor(session, path) {
    this.session = session;
    this.path = path;
    this.buffer = new Uint8Array(0);
    this.closed = false;
    this.connected = false;
    this.fragments = [];
    this.fragmentOpcode = 0;
    this.session.onclose = () => {
      this.closed = true;
      this._resolvePings();
    };
    this._pingWaiters = [];
  }

  async connect(timeoutMs = 8000) {
    const key = randomKey();
    const request =
      `GET ${this.path} HTTP/1.1\r\n` +
      `Host: 127.0.0.1\r\n` +
      `Upgrade: websocket\r\n` +
      `Connection: Upgrade\r\n` +
      `Sec-WebSocket-Key: ${key}\r\n` +
      `Sec-WebSocket-Version: 13\r\n` +
      `\r\n`;
    await this.session.write(encoder.encode(request));

    const deadline = performance.now() + timeoutMs;
    let headerEnd = -1;
    let headerBytes = new Uint8Array(0);
    while (headerEnd < 0) {
      const remaining = deadline - performance.now();
      if (remaining <= 0) throw new Error(`WebSocket handshake timed out for ${this.path}`);
      const chunk = await this.session.read(remaining);
      if (!chunk) throw new Error(`WebSocket handshake closed for ${this.path}`);
      headerBytes = concat(headerBytes, chunk);
      headerEnd = indexOfBytes(headerBytes, CRLFCRLF);
      if (headerEnd < 0 && headerBytes.length > 128 * 1024) {
        throw new Error("WebSocket handshake response is too large");
      }
    }

    const headerText = decoder.decode(headerBytes.subarray(0, headerEnd));
    const statusLine = headerText.split("\r\n", 1)[0] || "";
    if (!/\s101\s/.test(statusLine)) {
      throw new Error(
        `WebSocket upgrade failed for ${this.path}: ${statusLine.slice(0, 120)}`
      );
    }

    const expected = await acceptKey(key);
    const accept = /Sec-WebSocket-Accept:\s*([^\r\n]+)/i.exec(headerText);
    if (accept && accept[1].trim() !== expected) {
      // The camera's implementation used to return a non-standard key on some
      // firmware revisions. Keep going: it still speaks valid frames.
      console.warn("WebSocket accept key mismatch", { expected, got: accept[1].trim() });
    }

    this.buffer = headerBytes.subarray(headerEnd + 4);
    this.connected = true;
    return this;
  }

  async sendFrame(opcode, payload = new Uint8Array(0)) {
    if (this.closed) throw new Error("WebSocket is closed");
    const length = payload.length;
    let headerLength = 2;
    if (length >= 126 && length < 65536) headerLength += 2;
    else if (length >= 65536) headerLength += 8;
    headerLength += 4; // client mask key

    const frame = new Uint8Array(headerLength + length);
    frame[0] = 0x80 | (opcode & 0x0f);
    let offset = 2;
    if (length < 126) {
      frame[1] = 0x80 | length;
    } else if (length < 65536) {
      frame[1] = 0x80 | 126;
      frame[2] = (length >>> 8) & 0xff;
      frame[3] = length & 0xff;
      offset = 4;
    } else {
      frame[1] = 0x80 | 127;
      const view = new DataView(frame.buffer);
      view.setBigUint64(2, BigInt(length), false);
      offset = 10;
    }

    const mask = new Uint8Array(4);
    crypto.getRandomValues(mask);
    frame.set(mask, offset);
    offset += 4;
    for (let i = 0; i < length; i++) frame[offset + i] = payload[i] ^ mask[i & 3];
    await this.session.write(frame);
  }

  sendText(text) {
    return this.sendFrame(0x1, encoder.encode(text));
  }

  sendBinary(bytes) {
    return this.sendFrame(0x2, bytes);
  }

  async recv(timeoutMs = 1000) {
    const deadline = performance.now() + timeoutMs;
    while (true) {
      const frame = this._parseFrame();
      if (frame) {
        if (frame.opcode === 0x9) {
          await this.sendFrame(0xa, frame.payload);
          continue;
        }
        if (frame.opcode === 0xa) continue;
        if (frame.opcode === 0x8) {
          this.closed = true;
          return null;
        }
        if (frame.opcode === 0x0) {
          this.fragments.push(frame.payload);
          if (frame.fin) {
            const payload = concatMany(this.fragments);
            const opcode = this.fragmentOpcode || 0x1;
            this.fragments = [];
            this.fragmentOpcode = 0;
            return { opcode, payload };
          }
          continue;
        }
        if (!frame.fin) {
          this.fragmentOpcode = frame.opcode;
          this.fragments = [frame.payload];
          continue;
        }
        return { opcode: frame.opcode, payload: frame.payload };
      }

      if (this.closed) return null;
      const remaining = deadline - performance.now();
      if (remaining <= 0) return null;
      const chunk = await this.session.read(remaining);
      if (chunk) {
        this.buffer = concat(this.buffer, chunk);
      } else if (performance.now() >= deadline) {
        return null;
      }
    }
  }

  _parseFrame() {
    const buffer = this.buffer;
    if (buffer.length < 2) return null;

    const first = buffer[0];
    const second = buffer[1];
    const fin = (first & 0x80) !== 0;
    const opcode = first & 0x0f;
    const masked = (second & 0x80) !== 0;
    let length = second & 0x7f;
    let offset = 2;

    if (length === 126) {
      if (buffer.length < 4) return null;
      length = (buffer[2] << 8) | buffer[3];
      offset = 4;
    } else if (length === 127) {
      if (buffer.length < 10) return null;
      const view = new DataView(buffer.buffer, buffer.byteOffset, buffer.byteLength);
      const big = view.getBigUint64(2, false);
      if (big > BigInt(Number.MAX_SAFE_INTEGER)) throw new Error("WebSocket frame too large");
      length = Number(big);
      offset = 10;
    }

    let mask = null;
    if (masked) {
      if (buffer.length < offset + 4) return null;
      mask = buffer.subarray(offset, offset + 4);
      offset += 4;
    }

    if (buffer.length < offset + length) return null;
    let payload = buffer.subarray(offset, offset + length);
    if (mask) {
      const unmasked = new Uint8Array(length);
      for (let i = 0; i < length; i++) unmasked[i] = payload[i] ^ mask[i & 3];
      payload = unmasked;
    }
    this.buffer = buffer.subarray(offset + length);
    return { fin, opcode, payload };
  }

  async close() {
    if (this.closed) return;
    try {
      await this.sendFrame(0x8, new Uint8Array(0));
    } catch {
      /* ignore */
    }
    this.closed = true;
    this.session.close();
  }

  _resolvePings() {
    const waiters = this._pingWaiters.splice(0);
    for (const resolve of waiters) resolve();
  }
}

function concatMany(chunks) {
  if (chunks.length === 1) return chunks[0];
  let total = 0;
  for (const chunk of chunks) total += chunk.length;
  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.length;
  }
  return out;
}
