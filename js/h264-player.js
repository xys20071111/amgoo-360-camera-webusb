/**
 * H.264 (Annex B) decoding and canvas rendering via WebCodecs.
 *
 * The camera sends binary WebSocket payloads shaped like:
 *   {JSON header} + padding + Annex B NAL units
 *
 * VideoDecoder is configured without a `description`, which tells it to
 * interpret the data as Annex B (start-code separated) H.264.
 */

export function findStartCode(data, from = 0, to = data.length) {
  const limit = Math.min(to, data.length) - 3;
  for (let i = from; i <= limit; i++) {
    if (data[i] === 0x00 && data[i + 1] === 0x00 && data[i + 2] === 0x01) {
      return i;
    }
  }
  return -1;
}

export function splitAnnexB(data) {
  const nals = [];
  let start = -1;
  let i = 0;
  while (i < data.length - 2) {
    if (data[i] === 0x00 && data[i + 1] === 0x00 && data[i + 2] === 0x01) {
      if (start >= 0) {
        const nal = data.subarray(start, i);
        if (nal.length > 0) nals.push(nal);
      }
      i += 3;
      start = i;
    } else {
      i++;
    }
  }
  if (start >= 0 && start < data.length) {
    const nal = data.subarray(start);
    if (nal.length > 0) nals.push(nal);
  }
  return nals;
}

/**
 * Build an RFC 6381 codec string from an SPS NAL unit (with its 1-byte header).
 */
export function codecFromSps(sps) {
  if (!sps || sps.length < 4) return null;
  const hex = (value) => value.toString(16).padStart(2, "0");
  return `avc1.${hex(sps[1])}${hex(sps[2])}${hex(sps[3])}`;
}

export function hasIdr(data) {
  for (const nal of splitAnnexB(data)) {
    const type = nal[0] & 0x1f;
    if (type === 5 || type === 7) return true;
  }
  return false;
}

/**
 * first_mb_in_slice == 0 is encoded as a single leading 1 bit, so the high bit
 * of the first RBSP byte tells us whether this slice starts a new picture.
 */
function startsNewPicture(nal) {
  return nal.length >= 2 && (nal[1] & 0x80) !== 0;
}

function concatBytes(a, b) {
  if (!a || a.length === 0) return b;
  if (!b || b.length === 0) return a;
  const out = new Uint8Array(a.length + b.length);
  out.set(a, 0);
  out.set(b, a.length);
  return out;
}

export class H264Player {
  constructor(canvas, { onStats, onFirstFrame, onError, onInfo } = {}) {
    this.canvas = canvas;
    this.ctx = canvas.getContext("2d", { alpha: false, desynchronized: true });
    this.onStats = onStats || (() => {});
    this.onFirstFrame = onFirstFrame || (() => {});
    this.onError = onError || (() => {});
    this.onInfo = onInfo || (() => {});
    this.decoder = null;
    this.codec = null;
    this.decoderCodec = null;
    this.sps = null;
    this.pps = null;
    this.pending = [];
    this.au = [];
    this.auHasVcl = false;
    this.byteBuffer = new Uint8Array(0);
    this.rawSink = null;
    this.hasFrame = false;
    this.width = 0;
    this.height = 0;
    this._generation = 0;
    this._configuring = null;
    this._failedCodec = null;
    this._warnedNoWebCodecs = false;
    this._warnedWaitingSps = false;
    this._timestampUs = 0;
    this._frames = 0;
    this._lastStat = performance.now();
    this._fps = 0;
  }

  setRawSink(sink) {
    this.rawSink = sink;
  }

  reset() {
    this._generation++;
    this._closeDecoder();
    this._configuring = null;
    this._failedCodec = null;
    this._warnedWaitingSps = false;
    this.codec = null;
    this.decoderCodec = null;
    this.sps = null;
    this.pps = null;
    this.pending = [];
    this.au = [];
    this.auHasVcl = false;
    this.byteBuffer = new Uint8Array(0);
    this.hasFrame = false;
    this.width = 0;
    this.height = 0;
    this._frames = 0;
    this._fps = 0;
    this._lastStat = performance.now();
    const { ctx, canvas } = this;
    if (ctx) {
      ctx.fillStyle = "#000";
      ctx.fillRect(0, 0, canvas.width, canvas.height);
    }
  }

  _closeDecoder() {
    if (!this.decoder) return;
    try {
      if (this.decoder.state !== "closed") this.decoder.close();
    } catch {
      /* ignore */
    }
    this.decoder = null;
    this.decoderCodec = null;
  }

  push(data, header = {}) {
    if (!data || data.length === 0) return;
    if (header.audio === 1) return;
    if (typeof VideoDecoder === "undefined" || typeof EncodedVideoChunk === "undefined") {
      if (!this._warnedNoWebCodecs) {
        this._warnedNoWebCodecs = true;
        this.onError(new Error("WebCodecs VideoDecoder is not available in this browser"));
      }
      return;
    }

    if (this.rawSink) {
      try {
        this.rawSink(data);
      } catch (error) {
        this.onError(error);
      }
    }

    this._consumeBytes(data);
  }

  /**
   * Reassemble an Annex B byte stream across media messages. A NAL is only
   * emitted when the next start code arrives, so partial NALs and access units
   * split across WebSocket messages are handled correctly.
   */
  _consumeBytes(data) {
    this.byteBuffer = concatBytes(this.byteBuffer, data);
    const firstStart = findStartCode(this.byteBuffer, 0, this.byteBuffer.length);
    if (firstStart < 0) {
      if (this.byteBuffer.length > 3) {
        this.byteBuffer = this.byteBuffer.slice(this.byteBuffer.length - 3);
      }
      return;
    }
    if (firstStart > 0) this.byteBuffer = this.byteBuffer.slice(firstStart);

    let searchFrom = 3;
    let nalStart = 3;
    while (true) {
      const next = findStartCode(this.byteBuffer, searchFrom, this.byteBuffer.length);
      if (next < 0) break;
      let end = next;
      while (end > nalStart && this.byteBuffer[end - 1] === 0) end--;
      if (end > nalStart) this._onNal(this.byteBuffer.subarray(nalStart, end));
      searchFrom = next + 3;
      nalStart = next + 3;
    }

    // Keep the last start code and its (possibly incomplete) NAL.
    this.byteBuffer = this.byteBuffer.slice(nalStart - 3);
  }

  _onNal(nal) {
    const type = nal[0] & 0x1f;
    if (type === 9) {
      if (this.au.length > 0) this._flushAccessUnit();
      this.au.push(nal);
      return;
    }
    if (type >= 1 && type <= 5) {
      if (this.auHasVcl && startsNewPicture(nal)) {
        this._flushAccessUnit();
      }
      this.au.push(nal);
      this.auHasVcl = true;
      return;
    }
    this.au.push(nal);
  }

  _flushAccessUnit() {
    if (this.au.length === 0) return;
    const nals = this.au;
    this.au = [];
    this.auHasVcl = false;

    let total = 0;
    for (const nal of nals) total += nal.length + 3;
    const data = new Uint8Array(total);
    let offset = 0;
    let isKey = false;
    let codec = this.codec;

    for (const nal of nals) {
      data[offset++] = 0;
      data[offset++] = 0;
      data[offset++] = 1;
      data.set(nal, offset);
      offset += nal.length;

      const type = nal[0] & 0x1f;
      if (type === 7) {
        this.sps = nal;
        codec = codecFromSps(nal) || codec;
        isKey = true;
      } else if (type === 8) {
        this.pps = nal;
        isKey = true;
      } else if (type === 5) {
        isKey = true;
      }
    }

    if (codec) {
      this.codec = codec;
      this._warnedWaitingSps = false;
    }
    this._submit(data, isKey, codec);
  }

  _submit(data, isKey, codec) {
    if (!codec) {
      // Wait for the SPS. The camera sends it in the first video frame.
      if (!this._warnedWaitingSps) {
        this._warnedWaitingSps = true;
        this.onInfo("收到视频帧，但还没有找到 SPS/PPS，暂不能初始化解码器。");
      }
      return;
    }

    if (!this.decoder || this.decoderCodec !== codec) {
      if (!this._configuring) this._ensureDecoder(codec);
      if (this.pending.length < 16) {
        this.pending.push(this._makeChunk(data, isKey));
      }
      return;
    }

    this._decode(this._makeChunk(data, isKey));
  }

  _makeChunk(data, isKey) {
    const timestamp = Math.max(this._timestampUs + 1, Math.round(performance.now() * 1000));
    this._timestampUs = timestamp;
    return new EncodedVideoChunk({
      type: isKey ? "key" : "delta",
      timestamp,
      data: data.slice(),
    });
  }

  _decode(chunk) {
    if (!this.decoder) return;
    try {
      this.decoder.decode(chunk);
    } catch (error) {
      this.onError(error);
      this._closeDecoder();
    }
  }

  _ensureDecoder(codec) {
    if (this._configuring) return this._configuring;
    if (this._failedCodec === codec) return Promise.resolve();
    const generation = this._generation;
    const candidates = [...new Set([
      codec,
      "avc1.640028",
      "avc1.4d401f",
      "avc1.42e01e",
    ])];

    this._configuring = (async () => {
      let chosen = null;
      const attempts = [];
      for (const candidate of candidates) {
        try {
          const support = await VideoDecoder.isConfigSupported({
            codec: candidate,
            optimizeForLatency: true,
          });
          attempts.push(`${candidate}:${support.supported ? "yes" : "no"}`);
          if (support.supported) {
            chosen = candidate;
            break;
          }
        } catch (error) {
          attempts.push(`${candidate}:${error.message}`);
        }
      }

      if (generation !== this._generation) return;
      this.onInfo(`WebCodecs H.264 候选：${attempts.join("，")}`);
      if (!chosen) {
        this._failedCodec = codec;
        this.onError(
          new Error(
            "No supported H.264 WebCodecs profile. " +
              "Try desktop Chrome (not Chromium) or a build with H.264 software decoding."
          )
        );
        return;
      }
      this.onInfo(`WebCodecs 使用：${chosen}`);

      this._closeDecoder();
      const decoder = new VideoDecoder({
        output: (frame) => {
          if (generation !== this._generation) {
            frame.close();
            return;
          }
          this._onFrame(frame);
        },
        error: (error) => {
          if (generation !== this._generation) return;
          this.onError(error);
          this.decoder = null;
          this.decoderCodec = null;
          this.pending = [];
        },
      });

      try {
        decoder.configure({ codec: chosen, optimizeForLatency: true });
      } catch (error) {
        this.onError(error);
        try {
          decoder.close();
        } catch {
          /* ignore */
        }
        return;
      }

      this.decoder = decoder;
      this.codec = codec;
      this.decoderCodec = codec;
      const pending = this.pending.splice(0);
      for (const chunk of pending) this._decode(chunk);
    })().finally(() => {
      this._configuring = null;
    });

    return this._configuring;
  }

  _onFrame(frame) {
    try {
      const width = frame.displayWidth || frame.codedWidth;
      const height = frame.displayHeight || frame.codedHeight;
      if (width && height && (this.canvas.width !== width || this.canvas.height !== height)) {
        this.canvas.width = width;
        this.canvas.height = height;
        this.canvas.style.setProperty("--aspect", `${width} / ${height}`);
        this.canvas.dataset.width = String(width);
        this.canvas.dataset.height = String(height);
      }

      if (this.ctx && width && height) {
        this.ctx.drawImage(frame, 0, 0, width, height);
        this.width = width;
        this.height = height;
        if (!this.hasFrame) {
          this.hasFrame = true;
          this.onFirstFrame({ width, height });
        }
        this._frames++;
        this._maybeReportStats();
      }
    } catch (error) {
      this.onError(error);
    } finally {
      frame.close();
    }
  }

  _maybeReportStats() {
    const now = performance.now();
    const elapsed = now - this._lastStat;
    if (elapsed < 1000) return;
    this._fps = (this._frames * 1000) / elapsed;
    this._frames = 0;
    this._lastStat = now;
    this.onStats({
      fps: this._fps,
      width: this.width,
      height: this.height,
    });
  }

  async snapshot(type = "image/jpeg", quality = 0.95) {
    if (!this.hasFrame) throw new Error("No video frame is available yet");
    return new Promise((resolve, reject) => {
      this.canvas.toBlob(
        (blob) => (blob ? resolve(blob) : reject(new Error("Canvas export failed"))),
        type,
        quality
      );
    });
  }
}
