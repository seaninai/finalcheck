import test from 'node:test';
import assert from 'node:assert/strict';
import { register } from 'node:module';
import { parseUiaSnapshot, uiaSnapshot, shutdownUia } from '../desktop/src/main/uia-adapter.mjs';
import { validateSequenceStep } from '../desktop/src/main/cu-sequence.mjs';
import { host, original, reset } from './fixtures/cu-desktop-host.mjs';

register('./fixtures/cu-desktop-host.mjs', import.meta.url);
let instance = 0;

async function freshCu() {
  reset();
  return import(`../desktop/src/main/computer-use.mjs?regression=${++instance}`);
}

test('parseUiaSnapshot: 正确解析多控件（含中文 Base64 控件名）并过滤无效项', () => {
  const b64 = (s) => Buffer.from(s, 'utf8').toString('base64');
  const line = `SNAP|42|Button:${b64('椭圆')}:500:80:28:28;Button:${b64('发送')}:900:600:60:32;Button:${b64('太小')}:10:10:2:2`;
  const parsed = parseUiaSnapshot(line);
  assert.equal(parsed.ok, true);
  assert.equal(parsed.visited, 42);
  assert.equal(parsed.elements.length, 2);
  assert.equal(parsed.elements[0].name, '椭圆');
  assert.equal(parsed.elements[0].cx, 514);
  assert.equal(parsed.elements[0].cy, 94);
  assert.equal(parsed.elements[1].name, '发送');
  assert.equal(parsed.elements[1].cx, 930);
  assert.equal(parsed.elements[1].cy, 616);
});

test('cu-sequence: 支持 ref 控件编号点击与拖拽', () => {
  assert.equal(validateSequenceStep({ action: 'left_click', ref: '#3' }, 0), null);
  assert.equal(validateSequenceStep({ action: 'drag', ref: '#1', x2: 400, y2: 300 }, 0), null);
  assert.equal(validateSequenceStep({ action: 'drag', ref: '#1', ref2: '#8' }, 0), null);
  assert.match(String(validateSequenceStep({ action: 'left_click' }, 0)), /ref/);
});

test('computer-use: 截屏自动映射 UIA 控件表，传 ref:"#1" 精准点击、未知 ref 拒绝', async () => {
  const cu = await freshCu();
  cu.setUnrestrictedMode(true);
  try {
    host.foreground = original;
    host.target = original; // bounds: 0,0,300,200
    host.snapshot = {
      ok: true,
      visited: 20,
      elements: [
        { type: 'Button', name: '保存', rect: { x: 40, y: 20, width: 40, height: 24 }, cx: 60, cy: 32 },
        { type: 'Button', name: '取消', rect: { x: 100, y: 20, width: 40, height: 24 }, cx: 120, cy: 32 }
      ]
    };

    const shot = await cu.captureScreen({ target: 'window', hwnd: original.hwnd });
    assert.equal(shot.ok, true);
    assert.equal(shot.elements?.length, 2);
    assert.equal(shot.elements[0].ref, '#1');
    assert.equal(shot.elements[0].name, '保存');
    assert.equal(shot.elements[0].x, 60);
    assert.equal(shot.elements[0].y, 32);

    const okClick = await cu.performAction('left_click', { screenshotId: shot.screenshotId, ref: '#1' });
    assert.equal(okClick.ok, true, okClick.error);
    assert.deepEqual(host.calls, ['click']);

    const badRef = await cu.performAction('left_click', { screenshotId: shot.screenshotId, ref: '#99' });
    assert.equal(badRef.ok, false);
    assert.equal(badRef.deniedBy, 'invalid-coordinates');
  } finally {
    cu.setUnrestrictedMode(false);
    cu.shutdown();
  }
});

test('computer-use: 人动鼠标即停——光标被用户移走 >=80px 时立刻暂停让位，抖动 <=20px 不误触', async () => {
  const cu = await freshCu();
  cu.setUnrestrictedMode(true);
  let cursor = { x: 50, y: 50 };
  const takeovers = [];
  cu.setCursorReaderForTests(() => cursor);
  cu.onHumanTakeover((info) => takeovers.push(info));
  try {
    host.foreground = original;
    const shot = await cu.captureScreen({ target: 'screen' });
    assert.equal(shot.canAct, true);

    // 1) AI 点 (50, 50)
    const r1 = await cu.performAction('left_click', { screenshotId: shot.screenshotId, x: 50, y: 50 });
    assert.equal(r1.ok, true);

    // 2) 微小抖动 10px（仍在阈值内）→ 不误触暂停
    cursor = { x: 55, y: 55 };
    const r2 = await cu.performAction('left_click', { screenshotId: shot.screenshotId, x: 60, y: 60 });
    assert.equal(r2.ok, true);
    assert.equal(takeovers.length, 0);

    // 3) 人类把鼠标拖走 200px → 下一步立刻暂停让位并触发 onHumanTakeover
    cursor = { x: 200, y: 150 };
    const r3 = await cu.performAction('left_click', { screenshotId: shot.screenshotId, x: 70, y: 70 });
    assert.equal(r3.ok, false);
    assert.equal(r3.paused, true);
    assert.equal(r3.deniedBy, 'user-active');
    assert.match(r3.error, /手动移动了鼠标/);
    assert.equal(takeovers.length, 1);
    assert.ok(takeovers[0].movedPx >= 80);
  } finally {
    cu.setCursorReaderForTests(null);
    cu.onHumanTakeover(null);
    cu.setUnrestrictedMode(false);
    cu.shutdown();
  }
});

test('uiaSnapshot: 内嵌 C# FcUia::Snapshot 在真 Windows 上可编译运行', { skip: process.platform !== 'win32' && '仅 Windows' }, async () => {
  try {
    // 传无效句柄 999999999 即可验证完整 C# 编译与协议链路（不依赖外部窗口）
    const res = await uiaSnapshot(999999999, { timeoutMs: 5000 });
    assert.equal(res.ok, false);
    assert.match(String(res.message || ''), /window-closed|ERR/);
  } finally {
    shutdownUia();
  }
});
