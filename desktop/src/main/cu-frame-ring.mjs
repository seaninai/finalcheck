// CU 实时帧环加速模块：零外部依赖、纯 Node 可测的后台抓帧环与三级变化门控。
import { Buffer } from 'node:buffer';

const THUMB_W = 96;
const THUMB_H = 60;
const THUMB_PIXELS = THUMB_W * THUMB_H;

/**
 * 将灰度 / RGBA / BGRA 像素帧统一转换为单通道亮度 Uint8Array（BT.601 整数近似）。
 */
export function frameToGray(frame) {
  if (!frame || typeof frame !== 'object') {
    throw new TypeError('ChangeGate: frame must be an object');
  }
  const width = frame.width | 0;
  const height = frame.height | 0;
  if (width <= 0 || height <= 0) {
    throw new RangeError(`ChangeGate: invalid frame dimensions ${width}x${height}`);
  }
  const pixelCount = width * height;

  if (frame.gray) {
    if (frame.gray.length < pixelCount) {
      throw new RangeError(`ChangeGate: gray buffer too small (${frame.gray.length} < ${pixelCount})`);
    }
    const src = frame.gray instanceof Uint8Array
      ? frame.gray
      : new Uint8Array(frame.gray.buffer, frame.gray.byteOffset, frame.gray.byteLength);
    return src.length === pixelCount ? src : src.subarray(0, pixelCount);
  }

  if (frame.rgba || frame.bgra) {
    const isBgra = !frame.rgba;
    const raw = isBgra ? frame.bgra : frame.rgba;
    const needed = pixelCount * 4;
    if (raw.length < needed) {
      throw new RangeError(`ChangeGate: ${isBgra ? 'bgra' : 'rgba'} buffer too small (${raw.length} < ${needed})`);
    }
    const gray = new Uint8Array(pixelCount);
    if (isBgra) {
      for (let i = 0, off = 0; i < pixelCount; i += 1, off += 4) {
        gray[i] = (77 * raw[off + 2] + 150 * raw[off + 1] + 29 * raw[off]) >> 8;
      }
    } else {
      for (let i = 0, off = 0; i < pixelCount; i += 1, off += 4) {
        gray[i] = (77 * raw[off] + 150 * raw[off + 1] + 29 * raw[off + 2]) >> 8;
      }
    }
    return gray;
  }

  throw new TypeError('ChangeGate: frame must provide gray, rgba, or bgra pixel data');
}

function downsampleThumb(gray, width, height) {
  const thumb = new Uint8Array(THUMB_PIXELS);
  for (let ty = 0; ty < THUMB_H; ty += 1) {
    const sy = Math.min(height - 1, Math.floor(((ty + 0.5) * height) / THUMB_H));
    const rowOff = sy * width;
    const thumbRow = ty * THUMB_W;
    for (let tx = 0; tx < THUMB_W; tx += 1) {
      const sx = Math.min(width - 1, Math.floor(((tx + 0.5) * width) / THUMB_W));
      thumb[thumbRow + tx] = gray[rowOff + sx];
    }
  }
  return thumb;
}

function meanAbsDiff(a, b) {
  let sum = 0;
  for (let i = 0; i < a.length; i += 1) {
    const d = a[i] - b[i];
    sum += d < 0 ? -d : d;
  }
  return sum / a.length;
}

function bytesEqual(a, b) {
  if (a.byteLength !== b.byteLength) return false;
  return Buffer.compare(
    Buffer.from(a.buffer, a.byteOffset, a.byteLength),
    Buffer.from(b.buffer, b.byteOffset, b.byteLength)
  ) === 0;
}

function computePixelBbox(gray, prevGray, width, height, diffThreshold) {
  let minX = width;
  let minY = height;
  let maxX = -1;
  let maxY = -1;
  for (let y = 0; y < height; y += 1) {
    const rowOff = y * width;
    for (let x = 0; x < width; x += 1) {
      const d = gray[rowOff + x] - prevGray[rowOff + x];
      if ((d < 0 ? -d : d) > diffThreshold) {
        if (x < minX) minX = x;
        if (x > maxX) maxX = x;
        if (y < minY) minY = y;
        if (y > maxY) maxY = y;
      }
    }
  }
  if (maxX < minX || maxY < minY) return null;
  return [minX, minY, maxX - minX + 1, maxY - minY + 1];
}

function scanLocalCells(gray, prevGray, width, height, cellSize, localThreshold) {
  let maxCellDiff = 0;
  let minX = width;
  let minY = height;
  let maxX = -1;
  let maxY = -1;

  for (let y0 = 0; y0 < height; y0 += cellSize) {
    const y1 = Math.min(height, y0 + cellSize);
    for (let x0 = 0; x0 < width; x0 += cellSize) {
      const x1 = Math.min(width, x0 + cellSize);
      let sum = 0;
      const count = (y1 - y0) * (x1 - x0);
      for (let y = y0; y < y1; y += 1) {
        const rowOff = y * width;
        for (let x = x0; x < x1; x += 1) {
          const d = gray[rowOff + x] - prevGray[rowOff + x];
          sum += d < 0 ? -d : d;
        }
      }
      const cellDiff = sum / count;
      if (cellDiff > maxCellDiff) maxCellDiff = cellDiff;
      if (cellDiff > localThreshold) {
        for (let y = y0; y < y1; y += 1) {
          const rowOff = y * width;
          for (let x = x0; x < x1; x += 1) {
            const d = gray[rowOff + x] - prevGray[rowOff + x];
            if ((d < 0 ? -d : d) > localThreshold) {
              if (x < minX) minX = x;
              if (x > maxX) maxX = x;
              if (y < minY) minY = y;
              if (y > maxY) maxY = y;
            }
          }
        }
      }
    }
  }

  const changedRect = maxX >= minX && maxY >= minY
    ? [minX, minY, maxX - minX + 1, maxY - minY + 1]
    : null;
  return { maxCellDiff, changedRect };
}

/**
 * 三级极速差分门控：
 * ① 整帧字节全等快判；
 * ② 96×60 降采样缩略图均值差分；
 * ③ 局部 cellSize×cellSize 网格差分 + 文本光标闪烁过滤。
 */
export class ChangeGate {
  constructor({
    threshold = 1.5,
    heartbeatMs = 2000,
    cellSize = 4,
    caretMaxW = 4,
    caretMaxH = 48
  } = {}) {
    this.threshold = threshold;
    this.heartbeatMs = heartbeatMs;
    this.cellSize = Math.max(1, cellSize | 0);
    this.caretMaxW = caretMaxW;
    this.caretMaxH = caretMaxH;
    this._prevGray = null;
    this._prevWidth = 0;
    this._prevHeight = 0;
    this._prevThumb = null;
    this._lastKeptAt = -Infinity;
  }

  reset() {
    this._prevGray = null;
    this._prevWidth = 0;
    this._prevHeight = 0;
    this._prevThumb = null;
    this._lastKeptAt = -Infinity;
  }

  check(frame, tMs = Date.now()) {
    const gray = frameToGray(frame);
    const width = frame.width | 0;
    const height = frame.height | 0;

    // 首帧：必保留
    if (this._prevGray === null) {
      this._commit(gray, width, height, downsampleThumb(gray, width, height), tMs);
      return {
        keep: true,
        changed: true,
        score: 0,
        changedRect: [0, 0, width, height]
      };
    }

    // 尺寸变更：必判变化并保留
    if (width !== this._prevWidth || height !== this._prevHeight) {
      this._commit(gray, width, height, downsampleThumb(gray, width, height), tMs);
      return {
        keep: true,
        changed: true,
        score: 255,
        changedRect: [0, 0, width, height]
      };
    }

    // ① 同尺寸整帧字节全等快判
    if (bytesEqual(gray, this._prevGray)) {
      const keep = (tMs - this._lastKeptAt) >= this.heartbeatMs;
      if (keep) this._lastKeptAt = tMs;
      return {
        keep,
        changed: false,
        score: 0,
        changedRect: null
      };
    }

    // ② 96×60 降采样缩略图均值差分
    const thumb = downsampleThumb(gray, width, height);
    const score = meanAbsDiff(thumb, this._prevThumb);
    const localThreshold = 4 * this.threshold;

    if (score >= this.threshold) {
      const localScan = scanLocalCells(gray, this._prevGray, width, height, this.cellSize, localThreshold);
      const changedRect = localScan.changedRect
        || computePixelBbox(gray, this._prevGray, width, height, this.threshold)
        || [0, 0, width, height];
      this._commit(gray, width, height, thumb, tMs);
      return {
        keep: true,
        changed: true,
        score,
        changedRect
      };
    }

    // ③ 局部网格差分 + 光标闪烁过滤
    const { maxCellDiff, changedRect } = scanLocalCells(
      gray,
      this._prevGray,
      width,
      height,
      this.cellSize,
      localThreshold
    );

    if (maxCellDiff > localThreshold && changedRect) {
      const rectW = changedRect[2];
      const rectH = changedRect[3];
      const isCaretBlink = rectW <= this.caretMaxW && rectH <= this.caretMaxH;
      if (!isCaretBlink) {
        this._commit(gray, width, height, thumb, tMs);
        return {
          keep: true,
          changed: true,
          score,
          changedRect
        };
      }
    }

    const keep = (tMs - this._lastKeptAt) >= this.heartbeatMs;
    if (keep) this._lastKeptAt = tMs;
    return {
      keep,
      changed: false,
      score,
      changedRect: null
    };
  }

  _commit(gray, width, height, thumb, tMs) {
    this._prevGray = gray.slice();
    this._prevWidth = width;
    this._prevHeight = height;
    this._prevThumb = thumb;
    this._lastKeptAt = tMs;
  }
}

/**
 * 固定容量环形帧缓冲区，支持增量等待与动作后稳定帧等待（零 timer 泄漏）。
 */
export class FrameRing {
  constructor(size = 8) {
    const rawSize = typeof size === 'object' && size !== null ? size.size : size;
    const parsed = Number(rawSize);
    this._capacity = Number.isFinite(parsed) && parsed >= 1 ? Math.floor(parsed) : 8;
    this._buf = [];
    this._seq = 0;
    this._listeners = new Set();
  }

  get capacity() {
    return this._capacity;
  }

  get length() {
    return this._buf.length;
  }

  get seq() {
    return this._seq;
  }

  push(frame = {}) {
    this._seq += 1;
    const entry = {
      ...frame,
      seq: this._seq,
      tMs: typeof frame.tMs === 'number' ? frame.tMs : Date.now(),
      changed: Boolean(frame.changed),
      score: typeof frame.score === 'number' ? frame.score : 0,
      changedRect: frame.changedRect ?? null
    };
    this._buf.push(entry);
    if (this._buf.length > this._capacity) {
      this._buf.shift();
    }
    for (const listener of Array.from(this._listeners)) {
      listener(entry);
    }
    return entry;
  }

  newest() {
    return this._buf.length > 0 ? this._buf[this._buf.length - 1] : null;
  }

  latest(n = 1) {
    const count = Math.floor(Number(n) || 0);
    if (count <= 0) return [];
    return this._buf.slice(-count);
  }

  changedAfter(tMs) {
    return this._buf.filter((f) => f.changed && f.tMs > tMs);
  }

  waitForChanged(afterSeq = this._seq, { timeoutMs = 1500 } = {}) {
    for (let i = this._buf.length - 1; i >= 0; i -= 1) {
      const f = this._buf[i];
      if (f.seq > afterSeq && f.changed) {
        return Promise.resolve(f);
      }
    }

    return new Promise((resolve) => {
      let done = false;
      let timer = null;

      const finish = (result) => {
        if (done) return;
        done = true;
        if (timer !== null) {
          clearTimeout(timer);
          timer = null;
        }
        this._listeners.delete(onPush);
        resolve(result);
      };

      const onPush = (entry) => {
        if (entry.seq > afterSeq && entry.changed) {
          finish(entry);
        }
      };

      this._listeners.add(onPush);
      timer = setTimeout(() => finish(null), Math.max(0, timeoutMs));
    });
  }

  waitForSettled(
    afterSeq = this._seq,
    { firstChangeTimeoutMs = 1200, quietMs = 150, maxWaitMs = 2500 } = {}
  ) {
    const startMs = Date.now();
    const safeQuietMs = Math.max(0, quietMs);
    const safeMaxWaitMs = Math.max(0, maxWaitMs);
    const safeFirstTimeoutMs = Math.max(0, Math.min(firstChangeTimeoutMs, safeMaxWaitMs));

    let existingChanged = null;
    for (let i = this._buf.length - 1; i >= 0; i -= 1) {
      const f = this._buf[i];
      if (f.seq > afterSeq && f.changed) {
        existingChanged = f;
        break;
      }
    }

    return new Promise((resolve) => {
      let done = false;
      let sawChange = existingChanged !== null;
      let lastChangedFrame = existingChanged;
      let firstChangeTimer = null;
      let quietTimer = null;
      let maxTimer = null;

      const clearAllTimers = () => {
        if (firstChangeTimer !== null) {
          clearTimeout(firstChangeTimer);
          firstChangeTimer = null;
        }
        if (quietTimer !== null) {
          clearTimeout(quietTimer);
          quietTimer = null;
        }
        if (maxTimer !== null) {
          clearTimeout(maxTimer);
          maxTimer = null;
        }
      };

      const finish = ({ frame, settled, changed, timedOut }) => {
        if (done) return;
        done = true;
        clearAllTimers();
        this._listeners.delete(onPush);
        resolve({
          frame,
          settled,
          changed,
          elapsedMs: Date.now() - startMs,
          timedOut
        });
      };

      const armQuietTimer = () => {
        if (quietTimer !== null) {
          clearTimeout(quietTimer);
          quietTimer = null;
        }
        quietTimer = setTimeout(() => {
          finish({
            frame: this.newest() ?? lastChangedFrame,
            settled: true,
            changed: true,
            timedOut: false
          });
        }, safeQuietMs);
      };

      const onPush = (entry) => {
        if (done || entry.seq <= afterSeq) return;
        if (entry.changed) {
          lastChangedFrame = entry;
          if (!sawChange) {
            sawChange = true;
            if (firstChangeTimer !== null) {
              clearTimeout(firstChangeTimer);
              firstChangeTimer = null;
            }
          }
          armQuietTimer();
        }
      };

      this._listeners.add(onPush);

      maxTimer = setTimeout(() => {
        finish({
          frame: this.newest() ?? lastChangedFrame,
          settled: false,
          changed: sawChange,
          timedOut: true
        });
      }, safeMaxWaitMs);

      if (sawChange) {
        armQuietTimer();
      } else {
        firstChangeTimer = setTimeout(() => {
          finish({
            frame: this.newest(),
            settled: false,
            changed: false,
            timedOut: true
          });
        }, safeFirstTimeoutMs);
      }
    });
  }
}

/**
 * 后台自适应帧率抓帧流：
 * - 防重入（不重叠并发调用 grabFn）；
 * - 空闲超 idleAfterMs 自动降频至 idleFps；
 * - 画面变化或 markActive() 立即恢复高帧率；
 * - stop() 立即清理所有定时器。
 */
export class CuFrameStream {
  constructor({
    grabFn,
    fps = 5,
    idleFps = 1,
    idleAfterMs = 5000,
    gate = new ChangeGate(),
    ring = new FrameRing(),
    onFrame = null,
    onError = null,
    unref = false
  } = {}) {
    if (typeof grabFn !== 'function') {
      throw new TypeError('CuFrameStream: grabFn must be a function');
    }
    this._grabFn = grabFn;
    this._fps = Math.max(0.1, Number(fps) || 5);
    this._idleFps = Math.max(0.1, Number(idleFps) || 1);
    const parsedIdle = Number(idleAfterMs);
    this._idleAfterMs = Number.isFinite(parsedIdle) && parsedIdle >= 0 ? parsedIdle : 5000;
    this.gate = gate;
    this.ring = ring;
    this._onFrame = typeof onFrame === 'function' ? onFrame : null;
    this._onError = typeof onError === 'function' ? onError : null;
    this._unref = unref === true;

    this._running = false;
    this._inFlight = false;
    this._timer = null;
    this._lastActivityAt = 0;
    this._lastTickAt = 0;
    this._stats = {
      grabs: 0,
      kept: 0,
      skipped: 0,
      errors: 0,
      totalGrabMs: 0
    };
  }

  start() {
    if (this._running) return;
    this._running = true;
    this._lastActivityAt = Date.now();
    this._lastTickAt = 0;
    void this._tick();
  }

  stop() {
    this._running = false;
    if (this._timer !== null) {
      clearTimeout(this._timer);
      this._timer = null;
    }
  }

  markActive() {
    const now = Date.now();
    this._lastActivityAt = now;
    if (this._running && !this._inFlight && this._timer !== null) {
      clearTimeout(this._timer);
      this._timer = null;
      const activeInterval = this._activeIntervalMs();
      const sinceLast = now - this._lastTickAt;
      const delay = sinceLast >= activeInterval ? 0 : activeInterval - sinceLast;
      this._scheduleNext(delay);
    }
  }

  isRunning() {
    return this._running;
  }

  getStats() {
    const { grabs, kept, skipped, errors, totalGrabMs } = this._stats;
    return {
      grabs,
      kept,
      skipped,
      errors,
      avgGrabMs: grabs > 0 ? totalGrabMs / grabs : 0
    };
  }

  _activeIntervalMs() {
    return Math.max(1, Math.round(1000 / this._fps));
  }

  _idleIntervalMs() {
    return Math.max(1, Math.round(1000 / this._idleFps));
  }

  _currentIntervalMs(now) {
    if (now - this._lastActivityAt >= this._idleAfterMs) {
      return this._idleIntervalMs();
    }
    return this._activeIntervalMs();
  }

  _scheduleNext(delayMs) {
    if (!this._running) return;
    if (this._timer !== null) {
      clearTimeout(this._timer);
      this._timer = null;
    }
    this._timer = setTimeout(() => {
      this._timer = null;
      void this._tick();
    }, Math.max(0, delayMs));
    if (this._unref && typeof this._timer?.unref === 'function') {
      this._timer.unref();
    }
  }

  _reportError(err) {
    if (this._onError) {
      try {
        this._onError(err);
      } catch {
        /* 回调异常不影响后台抓帧循环 */
      }
    }
  }

  async _tick() {
    if (!this._running || this._inFlight) return;
    this._inFlight = true;
    this._lastTickAt = Date.now();
    const t0 = performance.now();

    try {
      const raw = await this._grabFn();
      const grabMs = performance.now() - t0;
      this._stats.grabs += 1;
      this._stats.totalGrabMs += grabMs;

      if (!this._running) {
        this._stats.skipped += 1;
        return;
      }

      if (!raw) {
        this._stats.skipped += 1;
      } else {
        const tMs = typeof raw.tMs === 'number' ? raw.tMs : Date.now();
        const verdict = this.gate.check(raw, tMs);
        if (verdict.changed) {
          this._lastActivityAt = Date.now();
        }
        if (verdict.keep) {
          this._stats.kept += 1;
          const entry = this.ring.push({
            ...raw,
            tMs,
            verifiedAt: tMs,
            changed: verdict.changed,
            score: verdict.score,
            changedRect: verdict.changedRect
          });
          if (this._onFrame) {
            try {
              this._onFrame(entry);
            } catch (cbErr) {
              this._reportError(cbErr);
            }
          }
        } else {
          this._stats.skipped += 1;
          const newest = this.ring.newest();
          if (newest) {
            newest.verifiedAt = tMs;
          }
        }
      }
    } catch (err) {
      const grabMs = performance.now() - t0;
      this._stats.grabs += 1;
      this._stats.errors += 1;
      this._stats.totalGrabMs += grabMs;
      this._reportError(err);
    } finally {
      this._inFlight = false;
      if (this._running) {
        const elapsed = performance.now() - t0;
        const target = this._currentIntervalMs(Date.now());
        this._scheduleNext(Math.max(1, Math.round(target - elapsed)));
      }
    }
  }
}
