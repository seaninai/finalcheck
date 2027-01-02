// CU 实时帧环桥接层：把 CuFrameStream + ChangeGate + FrameRing 接入 computer-use 截图主路径。
// 设计红线：
// 1. 仅加速全屏（非 region、非 window）捕获；任何异常/未就绪/帧过期一律回退原冷截图路径；
// 2. 动作后严格不返回动作前旧帧（notifyActionStart 记录时间与 seq，读帧必过新鲜度闸门）；
// 3. 懒编码 JPEG + 未变化帧复用上一份 JPEG 字节，避免后台空转浪费 CPU；
// 4. 定时器启用 unref，且 CU 会话退出 / revoke / shutdown 时立即停止并释放引用。
import { ChangeGate, CuFrameStream, FrameRing } from './cu-frame-ring.mjs';

function sameSize(a, b, tolerance = 2) {
  if (!a || !b) return false;
  return Math.abs((a.width | 0) - (b.width | 0)) <= tolerance
    && Math.abs((a.height | 0) - (b.height | 0)) <= tolerance;
}

function scaleRectToOutput(rect, entry) {
  if (!Array.isArray(rect) || rect.length !== 4 || !entry) return rect ?? null;
  const outW = entry.outputWidth ?? entry.width;
  const outH = entry.outputHeight ?? entry.height;
  if (entry.width > 0 && entry.height > 0 && (outW !== entry.width || outH !== entry.height)) {
    const sx = outW / entry.width;
    const sy = outH / entry.height;
    return [
      Math.round(rect[0] * sx),
      Math.round(rect[1] * sy),
      Math.max(1, Math.round(rect[2] * sx)),
      Math.max(1, Math.round(rect[3] * sy))
    ];
  }
  return rect;
}

export function createCuFrameBridge({
  grabScreenFrame,
  fps = 5,
  idleFps = 1,
  idleAfterMs = 5000,
  maxFrameAgeMs = 450,
  ringSize = 8,
  jpegQuality = 92,
  settleOptions = { firstChangeTimeoutMs: 700, quietMs: 120, maxWaitMs: 1400 }
} = {}) {
  if (typeof grabScreenFrame !== 'function') {
    throw new TypeError('createCuFrameBridge: grabScreenFrame must be a function');
  }

  let stream = null;
  let targetSpec = null; // { displayId, requestedSize: { width, height } }
  let lastActionAt = 0;
  let pendingActionSeq = null;
  let lastJpeg = null; // { buf, width, height, seq }
  const metrics = {
    hits: 0,
    misses: 0,
    jpegReused: 0,
    jpegEncoded: 0,
    settledHits: 0,
    seeded: 0
  };

  function encodeOrReuseJpeg(entry) {
    if (!entry) return { buf: null, jpegCached: false };
    if (entry._jpegBuf && entry._jpegBuf.length > 0) {
      metrics.jpegReused += 1;
      return { buf: entry._jpegBuf, jpegCached: true };
    }
    if (entry.jpegBuf && entry.jpegBuf.length > 0) {
      entry._jpegBuf = entry.jpegBuf;
      const w = entry.outputWidth ?? entry.width;
      const h = entry.outputHeight ?? entry.height;
      lastJpeg = { buf: entry.jpegBuf, width: w, height: h, seq: entry.seq };
      metrics.jpegEncoded += 1;
      return { buf: entry.jpegBuf, jpegCached: false };
    }
    const w = entry.outputWidth ?? entry.width;
    const h = entry.outputHeight ?? entry.height;
    if (!entry.changed && lastJpeg && lastJpeg.buf?.length > 0
      && lastJpeg.width === w && lastJpeg.height === h) {
      entry._jpegBuf = lastJpeg.buf;
      metrics.jpegReused += 1;
      return { buf: lastJpeg.buf, jpegCached: true };
    }
    if (typeof entry.image?.toJPEG !== 'function') {
      return { buf: null, jpegCached: false };
    }
    const buf = entry.image.toJPEG(jpegQuality);
    if (!buf || !buf.length) return { buf: null, jpegCached: false };
    entry._jpegBuf = buf;
    lastJpeg = { buf, width: w, height: h, seq: entry.seq };
    metrics.jpegEncoded += 1;
    return { buf, jpegCached: false };
  }

  function ensureStream(spec, overrides = {}) {
    const nextSpec = spec && spec.requestedSize
      ? { displayId: spec.displayId, bounds: spec.bounds ? { ...spec.bounds } : null, requestedSize: { ...spec.requestedSize } }
      : targetSpec;
    if (!nextSpec?.requestedSize?.width || !nextSpec?.requestedSize?.height) return false;

    const specChanged = !targetSpec
      || targetSpec.displayId !== nextSpec.displayId
      || !sameSize(targetSpec.requestedSize, nextSpec.requestedSize, 0);

    if (stream && !specChanged && stream.isRunning()) {
      stream.markActive();
      return true;
    }

    stop();
    targetSpec = nextSpec;
    const gate = new ChangeGate();
    const ring = new FrameRing(ringSize);
    stream = new CuFrameStream({
      grabFn: async () => {
        if (!targetSpec) return null;
        const grabbed = await grabScreenFrame(targetSpec);
        if (!grabbed || !grabbed.bgra || (!grabbed.image && !grabbed.jpegBuf)) return null;
        return {
          bgra: grabbed.bgra,
          width: grabbed.gateWidth ?? grabbed.width,
          height: grabbed.gateHeight ?? grabbed.height,
          outputWidth: grabbed.width,
          outputHeight: grabbed.height,
          tMs: grabbed.tMs ?? Date.now(),
          displayId: grabbed.displayId ?? targetSpec.displayId,
          image: grabbed.image ?? null,
          jpegBuf: grabbed.jpegBuf ?? null,
          source: grabbed.source || null,
          sourceCount: grabbed.sourceCount ?? 1
        };
      },
      fps: overrides.fps ?? fps,
      idleFps: overrides.idleFps ?? idleFps,
      idleAfterMs: overrides.idleAfterMs ?? idleAfterMs,
      gate,
      ring,
      unref: true
    });
    stream.start();
    return true;
  }

  function stop() {
    if (stream) {
      stream.stop();
      stream = null;
    }
    targetSpec = null;
    pendingActionSeq = null;
    lastJpeg = null;
  }

  function notifyActionStart() {
    lastActionAt = Date.now();
    if (stream?.isRunning()) {
      pendingActionSeq = stream.ring.seq;
      stream.markActive();
    }
  }

  function notifyActionDone() {
    lastActionAt = Date.now();
    if (stream?.isRunning()) {
      stream.markActive();
    }
  }

  function seedFromColdCapture({ displayId, requestedSize, image, buf, source, sourceCount, bgra = null, width, height }) {
    if (!image || !requestedSize) return;
    const rawBgra = bgra || (typeof image.toBitmap === 'function' ? image.toBitmap() : null);
    if (!rawBgra || !rawBgra.length) return;
    const w = width || image.getSize?.().width || requestedSize.width;
    const h = height || image.getSize?.().height || requestedSize.height;
    if (!w || !h || rawBgra.length < w * h * 4) return;

    ensureStream({ displayId, requestedSize });
    if (!stream) return;

    const now = Date.now();
    const verdict = stream.gate.check({ bgra: rawBgra, width: w, height: h }, now);
    const entry = stream.ring.push({
      bgra: rawBgra,
      width: w,
      height: h,
      tMs: now,
      verifiedAt: now,
      displayId,
      image,
      source: source || null,
      sourceCount: sourceCount ?? 1,
      changed: verdict.changed,
      score: verdict.score,
      changedRect: verdict.changedRect
    });
    if (buf && buf.length) {
      entry._jpegBuf = buf;
      lastJpeg = { buf, width: w, height: h, seq: entry.seq };
    }
    metrics.seeded += 1;
  }

  async function readFreshFrame({ displayId, requestedSize, waitForSettle = false, maxAgeMs = maxFrameAgeMs } = {}) {
    if (!stream || !stream.isRunning() || !targetSpec) {
      metrics.misses += 1;
      return null;
    }
    if (targetSpec.displayId !== displayId || !sameSize(targetSpec.requestedSize, requestedSize, 2)) {
      metrics.misses += 1;
      return null;
    }
    stream.markActive();

    let entry = null;
    let settled = false;
    let waitedMs = 0;

    if (waitForSettle && pendingActionSeq !== null) {
      const seq = pendingActionSeq;
      pendingActionSeq = null;
      const t0 = Date.now();
      const res = await stream.ring.waitForSettled(seq, settleOptions);
      waitedMs = Date.now() - t0;
      if (res?.frame && Math.max(res.frame.tMs, res.frame.verifiedAt || 0) >= lastActionAt) {
        entry = res.frame;
        settled = Boolean(res.settled);
        if (settled) metrics.settledHits += 1;
      }
    } else {
      entry = stream.ring.newest();
    }

    if (!entry) {
      metrics.misses += 1;
      return null;
    }
    const freshAt = Math.max(entry.tMs, entry.verifiedAt || 0);
    const ageMs = Math.max(0, Date.now() - freshAt);
    if (ageMs > maxAgeMs || freshAt < lastActionAt) {
      metrics.misses += 1;
      return null;
    }
    const outW = entry.outputWidth ?? entry.width;
    const outH = entry.outputHeight ?? entry.height;
    if (entry.displayId !== displayId || !sameSize({ width: outW, height: outH }, requestedSize, 2)) {
      metrics.misses += 1;
      return null;
    }

    const { buf, jpegCached } = encodeOrReuseJpeg(entry);
    if (!buf) {
      metrics.misses += 1;
      return null;
    }

    const scaledRect = scaleRectToOutput(entry.changedRect, entry);

    metrics.hits += 1;
    pendingActionSeq = null;
    return {
      hit: true,
      image: entry.image,
      buf,
      width: outW,
      height: outH,
      source: entry.source,
      sourceCount: entry.sourceCount,
      changed: Boolean(entry.changed),
      score: entry.score ?? 0,
      changedRect: scaledRect,
      frameSeq: entry.seq,
      capturedAt: entry.tMs,
      elapsedSinceActionMs: lastActionAt > 0 ? Math.max(0, entry.tMs - lastActionAt) : null,
      ageMs,
      jpegCached,
      settled,
      waitedMs
    };
  }

  async function waitForSettleOnly() {
    if (!stream || !stream.isRunning() || pendingActionSeq === null) {
      return {
        settled: false,
        waitedMs: 0,
        changed: false,
        changedRect: null,
        frameSeq: null,
        capturedAt: null,
        elapsedSinceActionMs: null
      };
    }
    const seq = pendingActionSeq;
    pendingActionSeq = null;
    stream.markActive();
    const t0 = Date.now();
    const res = await stream.ring.waitForSettled(seq, settleOptions);
    const waitedMs = Date.now() - t0;
    const frame = res?.frame || null;
    if (res?.settled) metrics.settledHits += 1;
    return {
      settled: Boolean(res?.settled),
      waitedMs,
      changed: Boolean(frame?.changed),
      changedRect: frame ? scaleRectToOutput(frame.changedRect, frame) : null,
      frameSeq: frame?.seq ?? null,
      capturedAt: frame?.tMs ?? null,
      elapsedSinceActionMs: (frame && lastActionAt > 0) ? Math.max(0, frame.tMs - lastActionAt) : null
    };
  }

  function getStats() {
    return {
      running: Boolean(stream?.isRunning()),
      targetSpec: targetSpec ? { displayId: targetSpec.displayId, ...targetSpec.requestedSize } : null,
      ringLength: stream?.ring?.length ?? 0,
      ringSeq: stream?.ring?.seq ?? 0,
      stream: stream ? stream.getStats() : null,
      ...metrics
    };
  }

  return {
    ensureStream,
    stop,
    notifyActionStart,
    notifyActionDone,
    seedFromColdCapture,
    readFreshFrame,
    waitForSettleOnly,
    getStats,
    isRunning: () => Boolean(stream?.isRunning())
  };
}
