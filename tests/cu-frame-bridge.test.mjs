import test from 'node:test';
import assert from 'node:assert/strict';
import { createCuFrameBridge } from '../desktop/src/main/cu-frame-bridge.mjs';

function makeSolidBgra(width, height, r, g, b) {
  const buf = Buffer.alloc(width * height * 4);
  for (let i = 0; i < buf.length; i += 4) {
    buf[i] = b;
    buf[i + 1] = g;
    buf[i + 2] = r;
    buf[i + 3] = 255;
  }
  return buf;
}

function makeFakeImage(bgra, width, height, onEncode) {
  return {
    isEmpty: () => false,
    getSize: () => ({ width, height }),
    toBitmap: () => bgra,
    toJPEG: (q) => {
      onEncode?.(q);
      return Buffer.from(`jpg:${width}x${height}:${bgra[0]}:${bgra[1]}:${bgra[2]}`);
    }
  };
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

test('CuFrameBridge: 静态画面高命中且复用 JPEG（0 次重复编码）', async () => {
  const width = 64;
  const height = 40;
  let encodeCount = 0;
  const bgra = makeSolidBgra(width, height, 40, 80, 120);
  const image = makeFakeImage(bgra, width, height, () => { encodeCount += 1; });

  const bridge = createCuFrameBridge({
    grabScreenFrame: async () => ({
      image, bgra, width, height, displayId: 1,
      source: { id: 'screen:1:0', name: 'Screen 1' }, sourceCount: 1
    }),
    fps: 20,
    maxFrameAgeMs: 400
  });

  try {
    bridge.ensureStream({ displayId: 1, requestedSize: { width, height } });
    await sleep(90);

    const first = await bridge.readFreshFrame({ displayId: 1, requestedSize: { width, height } });
    assert.ok(first?.hit);
    assert.equal(first.jpegCached, false);
    assert.equal(encodeCount, 1);

    await sleep(90);
    const second = await bridge.readFreshFrame({ displayId: 1, requestedSize: { width, height } });
    assert.ok(second?.hit);
    assert.equal(second.jpegCached, true, '静态画面再次读取必须复用 JPEG 缓存');
    assert.equal(encodeCount, 1, '不能重复调用 toJPEG');
    assert.equal(second.buf.equals(first.buf), true);
  } finally {
    bridge.stop();
  }
});

test('CuFrameBridge: 动作后绝不返回动作前旧帧，且 waitForSettle 等到画面变化并稳定后返回新帧', async () => {
  const width = 64;
  const height = 40;
  let color = [10, 10, 10];
  let encodeCount = 0;
  const bridge = createCuFrameBridge({
    grabScreenFrame: async () => {
      const bgra = makeSolidBgra(width, height, color[0], color[1], color[2]);
      const image = makeFakeImage(bgra, width, height, () => { encodeCount += 1; });
      return {
        image, bgra, width, height, displayId: 1,
        source: { id: 'screen:1:0', name: 'Screen 1' }, sourceCount: 1
      };
    },
    fps: 25,
    maxFrameAgeMs: 500,
    settleOptions: { firstChangeTimeoutMs: 400, quietMs: 60, maxWaitMs: 800 }
  });

  try {
    bridge.ensureStream({ displayId: 1, requestedSize: { width, height } });
    await sleep(70);

    // 模拟动作开始后立刻变化画面
    bridge.notifyActionStart();
    // 立刻不等待去读（在下一帧到来之前），由于动作时间晚于旧帧，绝不能返回旧帧
    const immediate = await bridge.readFreshFrame({ displayId: 1, requestedSize: { width, height }, waitForSettle: false });
    assert.equal(immediate, null, '动作后未拿到新帧前必须拒绝旧帧');

    // 重新标记动作并走 waitForSettle，40ms 后画面变色
    bridge.notifyActionStart();
    setTimeout(() => { color = [220, 180, 40]; }, 40);
    const settled = await bridge.readFreshFrame({ displayId: 1, requestedSize: { width, height }, waitForSettle: true });
    assert.ok(settled?.hit);
    assert.equal(settled.settled, true);
    assert.equal(settled.changed, true);
    assert.ok(settled.buf.toString('utf8').includes(':40:180:220'));
    assert.ok(encodeCount >= 1);
  } finally {
    bridge.stop();
  }
});

test('CuFrameBridge: 尺寸或显示器不匹配时安全回退 miss，stop 后立刻停止', async () => {
  const width = 64;
  const height = 40;
  const bgra = makeSolidBgra(width, height, 100, 100, 100);
  const image = makeFakeImage(bgra, width, height);
  const bridge = createCuFrameBridge({
    grabScreenFrame: async () => ({
      image, bgra, width, height, displayId: 1,
      source: { id: 'screen:1:0', name: 'Screen 1' }, sourceCount: 1
    }),
    fps: 20
  });
  try {
    bridge.ensureStream({ displayId: 1, requestedSize: { width, height } });
    await sleep(70);
    const wrongDisplay = await bridge.readFreshFrame({ displayId: 2, requestedSize: { width, height } });
    assert.equal(wrongDisplay, null);
    const wrongSize = await bridge.readFreshFrame({ displayId: 1, requestedSize: { width: 120, height: 80 } });
    assert.equal(wrongSize, null);
    bridge.stop();
    assert.equal(bridge.isRunning(), false);
    const afterStop = await bridge.readFreshFrame({ displayId: 1, requestedSize: { width, height } });
    assert.equal(afterStop, null);
  } finally {
    bridge.stop();
  }
});
