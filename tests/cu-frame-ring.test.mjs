// CU 实时帧环与三级变化门控模块单元测试（纯 Node 内置 node:test，零外部依赖）
import { test } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const moduleUrl = pathToFileURL(
  path.resolve(__dirname, '..', 'desktop', 'src', 'main', 'cu-frame-ring.mjs')
).href;

const { ChangeGate, FrameRing, CuFrameStream, frameToGray } = await import(moduleUrl);

function makeGrayFrame(width, height, fill = 40) {
  const gray = new Uint8Array(width * height);
  gray.fill(fill);
  return { width, height, gray };
}

function paintRect(frame, x, y, w, h, value) {
  const { width, height, gray } = frame;
  const xEnd = Math.min(width, x + w);
  const yEnd = Math.min(height, y + h);
  for (let py = Math.max(0, y); py < yEnd; py += 1) {
    const rowOff = py * width;
    for (let px = Math.max(0, x); px < xEnd; px += 1) {
      gray[rowOff + px] = value;
    }
  }
  return frame;
}

function cloneGrayFrame(frame) {
  return {
    width: frame.width,
    height: frame.height,
    gray: frame.gray.slice()
  };
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

// ============================================================
// 1. ChangeGate 测试
// ============================================================

test('ChangeGate: 首帧必保留，同内容全等帧走快速路径判无变化', () => {
  const gate = new ChangeGate({ threshold: 1.5, heartbeatMs: 2000 });
  const base = makeGrayFrame(320, 240, 80);

  const r1 = gate.check(base, 1000);
  assert.equal(r1.keep, true);
  assert.equal(r1.changed, true);
  assert.deepEqual(r1.changedRect, [0, 0, 320, 240]);

  const r2 = gate.check(cloneGrayFrame(base), 1200);
  assert.equal(r2.keep, false);
  assert.equal(r2.changed, false);
  assert.equal(r2.score, 0);
  assert.equal(r2.changedRect, null);
});

test('ChangeGate: 全局变化触发缩略图均值差分', () => {
  const gate = new ChangeGate({ threshold: 1.5, heartbeatMs: 2000 });
  const f1 = makeGrayFrame(320, 240, 60);
  const f2 = makeGrayFrame(320, 240, 70);

  gate.check(f1, 1000);
  const r2 = gate.check(f2, 1100);
  assert.equal(r2.keep, true);
  assert.equal(r2.changed, true);
  assert.ok(r2.score >= 9.9 && r2.score <= 10.1, `expected score ~10, got ${r2.score}`);
  assert.deepEqual(r2.changedRect, [0, 0, 320, 240]);
});

test('ChangeGate: 局部小按钮/打字变化在全局 score < threshold 时仍能被三级网格检出', () => {
  const gate = new ChangeGate({ threshold: 1.5, heartbeatMs: 2000, cellSize: 4, caretMaxW: 4, caretMaxH: 48 });
  const f1 = makeGrayFrame(320, 240, 30);
  const f2 = paintRect(cloneGrayFrame(f1), 60, 40, 16, 12, 220);

  gate.check(f1, 1000);
  const r2 = gate.check(f2, 1100);
  assert.ok(r2.score < 1.5, `expected small global score < 1.5, got ${r2.score}`);
  assert.equal(r2.changed, true);
  assert.equal(r2.keep, true);
  assert.deepEqual(r2.changedRect, [60, 40, 16, 12]);
});

test('ChangeGate: 4x48 文本光标闪烁过滤（含非网格对齐坐标与边界尺寸校验）', () => {
  const gate = new ChangeGate({ threshold: 1.5, heartbeatMs: 2000, cellSize: 4, caretMaxW: 4, caretMaxH: 48 });
  const base = makeGrayFrame(320, 240, 20);
  gate.check(base, 1000);

  // 非 4px 对齐的 4x48 光标（x=101 跨 cell 边界）：应被识别为光标闪烁并忽略
  const caretOn = paintRect(cloneGrayFrame(base), 101, 50, 4, 48, 250);
  const rCaret = gate.check(caretOn, 1300);
  assert.equal(rCaret.changed, false);
  assert.equal(rCaret.keep, false);
  assert.equal(rCaret.changedRect, null);

  // 宽度超出 caretMaxW（5x48）：不应被过滤，应判为真实变化
  const wider = paintRect(cloneGrayFrame(base), 101, 50, 5, 48, 250);
  const rWider = gate.check(wider, 1500);
  assert.equal(rWider.changed, true);
  assert.equal(rWider.keep, true);
  assert.deepEqual(rWider.changedRect, [101, 50, 5, 48]);

  // 高度超出 caretMaxH（4x49）：不应被过滤，应判为真实变化
  const taller = paintRect(cloneGrayFrame(wider), 200, 30, 4, 49, 250);
  const rTaller = gate.check(taller, 1700);
  assert.equal(rTaller.changed, true);
  assert.equal(rTaller.keep, true);
  assert.deepEqual(rTaller.changedRect, [200, 30, 4, 49]);
});

test('ChangeGate: 心跳保活（达到 heartbeatMs 后 keep=true 且 changed=false，并重置计时）', () => {
  const gate = new ChangeGate({ threshold: 1.5, heartbeatMs: 2000 });
  const base = makeGrayFrame(160, 120, 100);

  assert.equal(gate.check(base, 1000).keep, true);
  assert.equal(gate.check(cloneGrayFrame(base), 2999).keep, false);

  const hb = gate.check(cloneGrayFrame(base), 3000);
  assert.equal(hb.keep, true);
  assert.equal(hb.changed, false);
  assert.equal(hb.score, 0);
  assert.equal(hb.changedRect, null);

  // 心跳后重新计算间隔
  assert.equal(gate.check(cloneGrayFrame(base), 4500).keep, false);
  assert.equal(gate.check(cloneGrayFrame(base), 5000).keep, true);
});

test('ChangeGate: 尺寸变更强制判为变化并保留', () => {
  const gate = new ChangeGate({ threshold: 1.5, heartbeatMs: 2000 });
  gate.check(makeGrayFrame(320, 240, 50), 1000);

  const resized = gate.check(makeGrayFrame(160, 120, 50), 1100);
  assert.equal(resized.keep, true);
  assert.equal(resized.changed, true);
  assert.deepEqual(resized.changedRect, [0, 0, 160, 120]);
});

test('ChangeGate: changedRect 精确像素包围盒坐标（非 cellSize 整数倍对齐）', () => {
  const gate = new ChangeGate({ threshold: 1.5, heartbeatMs: 2000, cellSize: 4 });
  const base = makeGrayFrame(320, 240, 10);
  gate.check(base, 1000);

  const next = paintRect(cloneGrayFrame(base), 53, 37, 23, 19, 200);
  const res = gate.check(next, 1100);
  assert.equal(res.changed, true);
  assert.deepEqual(res.changedRect, [53, 37, 23, 19]);
});

test('ChangeGate: RGBA / BGRA 自动转灰度且等价颜色一致', () => {
  const width = 32;
  const height = 24;
  const pixelCount = width * height;
  const rgba = new Uint8Array(pixelCount * 4);
  const bgra = new Uint8Array(pixelCount * 4);

  // R=200, G=100, B=50, A=255 -> luma = (77*200 + 150*100 + 29*50) >> 8 = 31850 >> 8 = 124
  for (let i = 0, off = 0; i < pixelCount; i += 1, off += 4) {
    rgba[off] = 200;
    rgba[off + 1] = 100;
    rgba[off + 2] = 50;
    rgba[off + 3] = 255;

    bgra[off] = 50;
    bgra[off + 1] = 100;
    bgra[off + 2] = 200;
    bgra[off + 3] = 255;
  }

  const gRgba = frameToGray({ width, height, rgba });
  const gBgra = frameToGray({ width, height, bgra });
  assert.equal(gRgba[0], 124);
  assert.deepEqual(gRgba, gBgra);

  const gate = new ChangeGate({ threshold: 1.5, heartbeatMs: 2000 });
  const r1 = gate.check({ width, height, rgba }, 1000);
  assert.equal(r1.keep, true);
  assert.equal(r1.changed, true);

  // 相同画面改用 BGRA 传入，转换后应与 RGBA 完全一致
  const r2 = gate.check({ width, height, bgra }, 1100);
  assert.equal(r2.changed, false);
  assert.equal(r2.keep, false);
  assert.equal(r2.score, 0);
});

// ============================================================
// 2. FrameRing 测试
// ============================================================

test('FrameRing: 环形淘汰、newest、latest 与 changedAfter', () => {
  const ring = new FrameRing(3);
  assert.equal(ring.capacity, 3);
  assert.equal(ring.newest(), null);
  assert.deepEqual(ring.latest(2), []);

  ring.push({ tMs: 100, changed: true, score: 5, meta: 'f1' });
  ring.push({ tMs: 200, changed: false, score: 0, meta: 'f2' });
  ring.push({ tMs: 300, changed: true, score: 8, meta: 'f3' });
  ring.push({ tMs: 400, changed: false, score: 0, meta: 'f4' });
  ring.push({ tMs: 500, changed: true, score: 12, meta: 'f5' });

  assert.equal(ring.length, 3);
  assert.equal(ring.newest().seq, 5);
  assert.equal(ring.newest().meta, 'f5');
  assert.deepEqual(ring.latest(2).map((f) => f.seq), [4, 5]);
  assert.deepEqual(ring.changedAfter(250).map((f) => f.seq), [3, 5]);
  assert.deepEqual(ring.changedAfter(300).map((f) => f.seq), [5]);
});

test('FrameRing: waitForChanged 命中已有帧、异步等待变化帧与超时返回 null', async () => {
  const ring = new FrameRing(8);
  const f1 = ring.push({ tMs: 100, changed: true, meta: 'init' });

  // 异步等待：先推一帧无变化（忽略），再推一帧变化（唤醒）
  const pHit = ring.waitForChanged(f1.seq, { timeoutMs: 500 });
  setTimeout(() => ring.push({ tMs: 120, changed: false, meta: 'hb' }), 15);
  setTimeout(() => ring.push({ tMs: 140, changed: true, meta: 'delta' }), 35);

  const hit = await pHit;
  assert.ok(hit);
  assert.equal(hit.seq, 3);
  assert.equal(hit.meta, 'delta');

  // 已有满足 seq > afterSeq && changed 的帧时立即返回
  const immediate = await ring.waitForChanged(f1.seq, { timeoutMs: 500 });
  assert.equal(immediate.seq, 3);

  // 超时兜底返回 null
  const miss = await ring.waitForChanged(ring.seq, { timeoutMs: 40 });
  assert.equal(miss, null);
});

test('FrameRing: waitForSettled 动画多帧 -> 静止瞬间立即返回（真实时序验证）', async () => {
  const ring = new FrameRing(8);
  const baseline = ring.push({ tMs: Date.now(), changed: true, meta: 'before-click' });

  // 模拟动作后 3 帧连续动画（25ms, 55ms, 85ms），之后画面静止
  const timers = [
    setTimeout(() => ring.push({ tMs: Date.now(), changed: true, score: 12, meta: 'anim-1' }), 25),
    setTimeout(() => ring.push({ tMs: Date.now(), changed: true, score: 9, meta: 'anim-2' }), 55),
    setTimeout(() => ring.push({ tMs: Date.now(), changed: true, score: 6, meta: 'anim-3' }), 85),
    setTimeout(() => ring.push({ tMs: Date.now(), changed: false, score: 0, meta: 'quiet-hb' }), 120)
  ];

  const res = await ring.waitForSettled(baseline.seq, {
    firstChangeTimeoutMs: 600,
    quietMs: 80,
    maxWaitMs: 1500
  });
  for (const t of timers) clearTimeout(t);

  assert.equal(res.settled, true);
  assert.equal(res.changed, true);
  assert.equal(res.timedOut, false);
  assert.ok(res.frame && res.frame.seq >= 4, `expected settled frame seq >= 4, got ${res.frame?.seq}`);
  // 85ms（最后一帧变化）+ 80ms（quietMs）= ~165ms，远小于 maxWaitMs=1500ms
  assert.ok(res.elapsedMs >= 145 && res.elapsedMs < 450, `unexpected elapsedMs=${res.elapsedMs}`);
});

test('FrameRing: waitForSettled 超时兜底（无首帧变化 / 持续动画不收敛）', async () => {
  const ring = new FrameRing(8);
  const base = ring.push({ tMs: Date.now(), changed: true, meta: 'base' });

  // 场景 A：无任何变化帧 -> 触发 firstChangeTimeoutMs
  const noChange = await ring.waitForSettled(base.seq, {
    firstChangeTimeoutMs: 60,
    quietMs: 40,
    maxWaitMs: 500
  });
  assert.equal(noChange.settled, false);
  assert.equal(noChange.changed, false);
  assert.equal(noChange.timedOut, true);
  assert.equal(noChange.frame.seq, base.seq);
  assert.ok(noChange.elapsedMs >= 50 && noChange.elapsedMs < 250);

  // 场景 B：持续动画不停刷新 quietTimer -> 触发 maxWaitMs
  const spam = setInterval(() => {
    ring.push({ tMs: Date.now(), changed: true, score: 15, meta: 'spinner' });
  }, 25);

  const neverSettled = await ring.waitForSettled(ring.seq, {
    firstChangeTimeoutMs: 200,
    quietMs: 80,
    maxWaitMs: 140
  });
  clearInterval(spam);

  assert.equal(neverSettled.settled, false);
  assert.equal(neverSettled.changed, true);
  assert.equal(neverSettled.timedOut, true);
  assert.ok(neverSettled.elapsedMs >= 120 && neverSettled.elapsedMs < 350);
});

test('FrameRing: waitForSettled vs 固定等待延迟对比基准', async () => {
  const FIXED_SLEEP_MS = 600;
  const ring = new FrameRing(8);
  const startSeq = ring.push({ tMs: Date.now(), changed: true, meta: 'pre-action' }).seq;

  // 模拟点击后 2 帧渲染完成（20ms, 45ms）
  setTimeout(() => ring.push({ tMs: Date.now(), changed: true, score: 18, meta: 'render-1' }), 20);
  setTimeout(() => ring.push({ tMs: Date.now(), changed: true, score: 5, meta: 'render-2' }), 45);

  const settledRes = await ring.waitForSettled(startSeq, {
    firstChangeTimeoutMs: 500,
    quietMs: 60,
    maxWaitMs: 1000
  });

  assert.equal(settledRes.settled, true);
  assert.equal(settledRes.changed, true);
  assert.equal(settledRes.frame.meta, 'render-2');
  // 动态稳定等待显著快于固定 600ms sleep（通常 ~105-140ms）
  assert.ok(
    settledRes.elapsedMs < FIXED_SLEEP_MS / 2,
    `expected waitForSettled (${settledRes.elapsedMs}ms) << fixed sleep (${FIXED_SLEEP_MS}ms)`
  );
});

// ============================================================
// 3. CuFrameStream 测试
// ============================================================

test('CuFrameStream: 启停、防重入（慢 grabFn 不重叠并发）与统计数据', async () => {
  let inFlight = 0;
  let maxConcurrent = 0;
  let frameIndex = 0;
  const received = [];

  const stream = new CuFrameStream({
    fps: 50, // 20ms 间隔，但 grabFn 耗时 55ms，用于验证防重入
    idleFps: 5,
    idleAfterMs: 5000,
    gate: new ChangeGate({ threshold: 1.5, heartbeatMs: 2000 }),
    ring: new FrameRing(8),
    grabFn: async () => {
      inFlight += 1;
      if (inFlight > maxConcurrent) maxConcurrent = inFlight;
      await sleep(55);
      inFlight -= 1;
      frameIndex += 1;
      // 奇偶交替制造变化与静止帧
      const fill = frameIndex <= 2 ? frameIndex * 30 : 60;
      return { ...makeGrayFrame(64, 48, fill), tMs: Date.now(), meta: `g-${frameIndex}` };
    },
    onFrame: (entry) => received.push(entry)
  });

  assert.equal(stream.isRunning(), false);
  stream.start();
  stream.start(); // 幂等调用
  assert.equal(stream.isRunning(), true);

  await sleep(230);
  stream.stop();
  assert.equal(stream.isRunning(), false);

  const countAtStop = frameIndex;
  await sleep(100);
  assert.ok(frameIndex <= countAtStop + 1, 'stop() 后不应继续调度新抓帧');
  assert.equal(maxConcurrent, 1, 'grabFn 严禁并发重入');

  const stats = stream.getStats();
  assert.ok(stats.grabs >= 3, `expected >= 3 grabs, got ${stats.grabs}`);
  assert.equal(stats.errors, 0);
  assert.equal(stats.kept + stats.skipped + stats.errors, stats.grabs);
  assert.ok(stats.kept >= 2, `expected >= 2 kept frames, got ${stats.kept}`);
  assert.ok(stats.skipped >= 1, `expected >= 1 skipped frames, got ${stats.skipped}`);
  assert.ok(stats.avgGrabMs >= 45, `expected avgGrabMs >= 45, got ${stats.avgGrabMs}`);
  assert.equal(received.length, stats.kept);
});

test('CuFrameStream: 空闲自动降频至 idleFps，markActive() 立即恢复高帧率', async () => {
  const timestamps = [];
  const staticFrame = makeGrayFrame(64, 48, 90);

  const stream = new CuFrameStream({
    fps: 40, // 25ms
    idleFps: 4, // 250ms
    idleAfterMs: 70,
    gate: new ChangeGate({ threshold: 1.5, heartbeatMs: 10000 }),
    ring: new FrameRing(4),
    grabFn: async () => {
      timestamps.push(Date.now());
      return { ...cloneGrayFrame(staticFrame), tMs: Date.now() };
    }
  });

  stream.start();
  // 等足够时间进入 idle（> 70ms）并触发至少一次慢周期
  await sleep(380);
  const idleSampleCount = timestamps.length;

  // 在空闲期间应出现明显大于 active 周期(25ms)的抓取间隔（~250ms）
  let maxGapMs = 0;
  for (let i = 1; i < timestamps.length; i += 1) {
    const gap = timestamps[i] - timestamps[i - 1];
    if (gap > maxGapMs) maxGapMs = gap;
  }
  assert.ok(maxGapMs >= 150, `expected idle gap >= 150ms, got ${maxGapMs}ms`);

  // 调用 markActive() 立即恢复高频抓帧
  stream.markActive();
  await sleep(110);
  stream.stop();

  const resumedGrabs = timestamps.length - idleSampleCount;
  assert.ok(resumedGrabs >= 3, `expected >= 3 grabs within 110ms after markActive(), got ${resumedGrabs}`);
});

test('CuFrameStream: grabFn 抛错容错并上报 onError，循环不中断', async () => {
  let calls = 0;
  const errors = [];

  const stream = new CuFrameStream({
    fps: 50,
    idleFps: 10,
    idleAfterMs: 5000,
    gate: new ChangeGate({ threshold: 1.5, heartbeatMs: 2000 }),
    ring: new FrameRing(4),
    grabFn: async () => {
      calls += 1;
      if (calls === 2 || calls === 4) {
        throw new Error(`transient-grab-error-${calls}`);
      }
      return { ...makeGrayFrame(32, 24, calls * 20), tMs: Date.now() };
    },
    onError: (err) => errors.push(err.message)
  });

  stream.start();
  await sleep(140);
  stream.stop();

  const stats = stream.getStats();
  assert.ok(calls >= 5, `expected >= 5 grab attempts despite errors, got ${calls}`);
  assert.equal(stats.errors, 2);
  assert.deepEqual(errors, ['transient-grab-error-2', 'transient-grab-error-4']);
  assert.ok(stats.kept >= 3, `expected >= 3 kept frames, got ${stats.kept}`);
  assert.equal(stats.kept + stats.skipped + stats.errors, stats.grabs);
});
