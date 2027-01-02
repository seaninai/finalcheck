import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createCuFrameBridge } from '../desktop/src/main/cu-frame-bridge.mjs';
import { formatFrameDeltaNote } from '../desktop/src/main/tools/cu-tools.mjs';
import { createAgentTools } from '../desktop/src/main/agent-tools.mjs';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function makeBgraWithPatch(width, height, bg, patch = null) {
  const buf = Buffer.alloc(width * height * 4);
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const inPatch = patch
        && x >= patch.x && x < patch.x + patch.w
        && y >= patch.y && y < patch.y + patch.h;
      const [r, g, b] = inPatch ? patch.rgb : bg;
      const idx = (y * width + x) * 4;
      buf[idx] = b;
      buf[idx + 1] = g;
      buf[idx + 2] = r;
      buf[idx + 3] = 255;
    }
  }
  return buf;
}

function makeFakeImage(bgra, width, height) {
  return {
    isEmpty: () => false,
    getSize: () => ({ width, height }),
    toBitmap: () => bgra,
    toJPEG: () => Buffer.from([0xff, 0xd8, 0xff, 0xd9])
  };
}

test('CuFrameBridge: readFreshFrame 与 waitForSettleOnly 输出 frameSeq/capturedAt/elapsedSinceActionMs 与缩放后的 changedRect', async () => {
  const gateW = 64;
  const gateH = 40;
  const outW = 256;
  const outH = 160;
  let activePatch = null;

  const bridge = createCuFrameBridge({
    grabScreenFrame: async () => {
      const bgra = makeBgraWithPatch(gateW, gateH, [20, 20, 20], activePatch);
      const image = makeFakeImage(bgra, outW, outH);
      return {
        image,
        bgra,
        gateWidth: gateW,
        gateHeight: gateH,
        width: outW,
        height: outH,
        displayId: 1,
        source: { id: 'screen:1:0', name: 'Primary Screen' },
        sourceCount: 1
      };
    },
    fps: 30,
    maxFrameAgeMs: 500,
    settleOptions: { firstChangeTimeoutMs: 400, quietMs: 60, maxWaitMs: 800 }
  });

  try {
    bridge.ensureStream({ displayId: 1, requestedSize: { width: outW, height: outH } });
    await sleep(70);

    bridge.notifyActionStart();
    setTimeout(() => {
      activePatch = { x: 16, y: 10, w: 16, h: 10, rgb: [240, 220, 40] };
    }, 30);
    const fresh = await bridge.readFreshFrame({
      displayId: 1,
      requestedSize: { width: outW, height: outH },
      waitForSettle: true
    });
    assert.ok(fresh?.hit);
    assert.equal(fresh.settled, true);
    assert.equal(fresh.changed, true);
    assert.equal(typeof fresh.frameSeq, 'number');
    assert.ok(fresh.frameSeq > 0);
    assert.equal(typeof fresh.capturedAt, 'number');
    assert.ok(fresh.capturedAt > 0);
    assert.equal(typeof fresh.elapsedSinceActionMs, 'number');
    assert.ok(fresh.elapsedSinceActionMs >= 0);
    assert.ok(Array.isArray(fresh.changedRect) && fresh.changedRect.length === 4);
    assert.ok(fresh.changedRect[2] > gateW / 4, 'changedRect 宽度应已缩放到输出分辨率坐标系');
    assert.ok(fresh.changedRect[0] >= 0 && fresh.changedRect[0] + fresh.changedRect[2] <= outW);
    assert.ok(fresh.changedRect[1] >= 0 && fresh.changedRect[1] + fresh.changedRect[3] <= outH);

    bridge.notifyActionStart();
    setTimeout(() => {
      activePatch = { x: 32, y: 20, w: 20, h: 12, rgb: [40, 230, 180] };
    }, 30);
    const settledOnly = await bridge.waitForSettleOnly();
    assert.equal(settledOnly.settled, true);
    assert.equal(settledOnly.changed, true);
    assert.equal(typeof settledOnly.frameSeq, 'number');
    assert.ok(settledOnly.frameSeq > fresh.frameSeq);
    assert.equal(typeof settledOnly.capturedAt, 'number');
    assert.ok(settledOnly.capturedAt >= fresh.capturedAt);
    assert.equal(typeof settledOnly.elapsedSinceActionMs, 'number');
    assert.ok(settledOnly.elapsedSinceActionMs >= 0);
    assert.ok(Array.isArray(settledOnly.changedRect) && settledOnly.changedRect.length === 4);
    assert.ok(settledOnly.changedRect[0] >= 64, 'waitForSettleOnly 的 changedRect 应已按 4x 缩放到输出分辨率');
    assert.ok(settledOnly.changedRect[1] >= 40, 'waitForSettleOnly 的 changedRect Y 坐标应已按 4x 缩放');
  } finally {
    bridge.stop();
  }
});

test('formatFrameDeltaNote: 覆盖全屏变化、全屏无变化、fast-window、无 frameStream 兜底 4 种场景', () => {
  const changedFull = formatFrameDeltaNote({
    canAct: true,
    screenshot_id: 'shot-1',
    frameStream: {
      hit: true,
      changed: true,
      settled: true,
      waitedMs: 340,
      frameSeq: 12,
      elapsedSinceActionMs: 340,
      changedRect: [120, 240, 300, 180]
    }
  });
  assert.match(changedFull, /实时帧 #12（t=\+340ms）：界面已变化（变化区域 \[120,240,300,180\]），340ms 后落定。/);
  assert.match(changedFull, /screenshot_id=shot-1/);

  const unchangedFull = formatFrameDeltaNote({
    canAct: true,
    screenshot_id: 'shot-2',
    frameStream: {
      hit: true,
      changed: false,
      settled: true,
      waitedMs: 420,
      frameSeq: 13,
      elapsedSinceActionMs: 420,
      changedRect: null
    }
  });
  assert.match(unchangedFull, /实时帧 #13（t=\+420ms）：未检测到明显像素变化，420ms 后落定（若预期界面应变化，请核对坐标或焦点）。/);

  const fastWin = formatFrameDeltaNote({
    canAct: true,
    screenshot_id: 'shot-3',
    windowSource: 'fast-window',
    width: 1280,
    height: 720,
    grid: 100,
    frameStream: {
      hit: true,
      changed: true,
      settled: true,
      waitedMs: 185,
      frameSeq: 21,
      elapsedSinceActionMs: 185,
      changedRect: [40, 80, 320, 200],
      mode: 'fast-window'
    }
  });
  assert.match(fastWin, /1:1 前台窗口/);
  assert.match(fastWin, /实时帧 #21（t=\+185ms）/);
  assert.match(fastWin, /变化区域 \[40,80,320,200\]/);
  assert.match(fastWin, /185ms 后落定/);

  const fallback = formatFrameDeltaNote({
    canAct: true,
    screenshot_id: 'shot-4'
  });
  assert.match(fallback, /^动作已执行，已附上操作后的截图。/);
  assert.match(fallback, /screenshot_id=shot-4/);
});

test('createAgentTools 端到端: computer_screenshot / computer_action / computer_sequence 的 note 均带出实时帧 #seq、t=+Xms 与变化区域', async () => {
  let shotSeq = 10;
  const computerUse = {
    isUnrestricted: () => true,
    getFrameStreamStats: () => ({ running: true }),
    captureScreen: async () => {
      shotSeq += 1;
      const elapsed = shotSeq * 20;
      return {
        ok: true,
        buf: Buffer.from([0xff, 0xd8, 0xff, 0xd9]),
        mime: 'image/jpeg',
        width: 1560,
        height: 878,
        screenshotId: `shot-${shotSeq}`,
        canAct: true,
        windowSource: 'screen',
        windowRect: null,
        region: null,
        foreground: {
          hwnd: 1024,
          pid: 4321,
          process: 'notepad.exe',
          title: 'notes.txt - Notepad',
          tierLabel: 'full',
          granted: true
        },
        frameStream: {
          hit: true,
          changed: true,
          settled: true,
          waitedMs: elapsed,
          frameSeq: shotSeq,
          capturedAt: Date.now(),
          elapsedSinceActionMs: elapsed,
          changedRect: [120, 240, 300, 180]
        }
      };
    },
    performAction: async (action) => ({
      ok: true,
      action,
      foregroundAtAction: {
        hwnd: 1024,
        pid: 4321,
        process: 'notepad.exe',
        title: 'notes.txt - Notepad'
      }
    })
  };

  const tools = createAgentTools({
    repoRoot,
    permissions: { sessionAllowed: () => true },
    getDesktopToolsAsync: async () => ({ computerUse })
  });

  const shot = await tools.computer_screenshot({});
  assert.equal(shot.ok, true);
  assert.match(shot.note, /当前前台：notepad\.exe/);
  assert.match(shot.note, /实时帧 #11/);
  assert.match(shot.note, /t=\+220ms/);
  assert.match(shot.note, /变化区域 \[120,240,300,180\]/);

  const act = await tools.computer_action({
    action: 'left_click',
    screenshot_id: shot.screenshot_id,
    x: 200,
    y: 300
  });
  assert.equal(act.ok, true);
  assert.match(act.note, /实时帧 #12/);
  assert.match(act.note, /t=\+240ms/);
  assert.match(act.note, /变化区域 \[120,240,300,180\]/);

  const seq = await tools.computer_sequence({
    screenshot_id: act.screenshot_id,
    steps: [
      { action: 'left_click', x: 200, y: 300 },
      { action: 'type', text: 'hello' }
    ],
    observe: true
  });
  assert.equal(seq.ok, true);
  assert.match(seq.note, /2\/2/);
  assert.match(seq.note, /实时帧 #13/);
  assert.match(seq.note, /t=\+260ms/);
  assert.match(seq.note, /变化区域 \[120,240,300,180\]/);
});
