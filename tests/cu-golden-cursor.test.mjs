import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { register } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { host, original, reset } from './fixtures/cu-desktop-host.mjs';

register('./fixtures/cu-desktop-host.mjs', import.meta.url);
let instance = 0;

async function freshCu() {
  reset();
  return import(`../desktop/src/main/computer-use.mjs?regression=${++instance}`);
}

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, '..');

test('onComputerUseVisualEvent: 订阅/退订/异常隔离，完整覆盖点击、拖拽、移动、滚动、按键且 type 绝不透出明文', async () => {
  const cu = await freshCu();
  cu.setUnrestrictedMode(true);
  const events = [];
  const offBad = cu.onComputerUseVisualEvent(() => {
    throw new Error('visual subscriber boom');
  });
  const off = cu.onComputerUseVisualEvent((ev) => events.push(ev));
  try {
    host.foreground = original;
    const shot = await cu.captureScreen({ target: 'screen' });
    assert.equal(shot.ok, true);
    assert.equal(shot.canAct, true);

    const rClick = await cu.performAction('left_click', { screenshotId: shot.screenshotId, x: 40, y: 50 });
    assert.equal(rClick.ok, true, rClick.error);

    const rDouble = await cu.performAction('double_click', { screenshotId: shot.screenshotId, x: 60, y: 70 });
    assert.equal(rDouble.ok, true, rDouble.error);

    const rDrag = await cu.performAction('drag', { screenshotId: shot.screenshotId, x: 20, y: 30, x2: 120, y2: 130 });
    assert.equal(rDrag.ok, true, rDrag.error);

    const rMove = await cu.performAction('move', { screenshotId: shot.screenshotId, x: 80, y: 90 });
    assert.equal(rMove.ok, true, rMove.error);

    const rScroll = await cu.performAction('scroll', { screenshotId: shot.screenshotId, x: 100, y: 110, direction: 'up' });
    assert.equal(rScroll.ok, true, rScroll.error);

    const rKey = await cu.performAction('key', { screenshotId: shot.screenshotId, keys: 'Ctrl+S' });
    assert.equal(rKey.ok, true, rKey.error);

    const secret = 'SuperSecretPassword!999';
    const rType = await cu.performAction('type', { screenshotId: shot.screenshotId, text: secret });
    assert.equal(rType.ok, true, rType.error);

    assert.deepEqual(events, [
      { type: 'click', action: 'left_click', x: 40, y: 50, count: 1 },
      { type: 'click', action: 'double_click', x: 60, y: 70, count: 2 },
      { type: 'drag', action: 'drag', x: 20, y: 30, x2: 120, y2: 130 },
      { type: 'move', action: 'move', x: 80, y: 90 },
      { type: 'scroll', action: 'scroll', x: 100, y: 110, direction: 'up' },
      { type: 'key', action: 'key', label: 'Ctrl+S' },
      { type: 'key', action: 'type', label: 'Typing…' }
    ]);
    assert.ok(!JSON.stringify(events).includes(secret), 'type 视觉事件绝不能包含用户输入明文/密码');

    // 退订后不再接收新事件
    off();
    offBad();
    const countBefore = events.length;
    const rAfter = await cu.performAction('left_click', { screenshotId: shot.screenshotId, x: 45, y: 55 });
    assert.equal(rAfter.ok, true, rAfter.error);
    assert.equal(events.length, countBefore, '取消订阅后不应再收到视觉事件');
  } finally {
    off();
    offBad();
    cu.setUnrestrictedMode(false);
    cu.shutdown();
  }
});

test('index.mjs 源码契约：金色 AI 鼠标、光效接口、截图隔离、定时器清理、动态接线与既有锚点完整保留', () => {
  const src = readFileSync(path.join(repoRoot, 'desktop/src/main/index.mjs'), 'utf8');

  // 金色鼠标与光效
  assert.ok(src.includes('#fc-gold-cursor'), '必须包含金色光标节点 #fc-gold-cursor');
  assert.ok(src.includes('__fcCuFx'), '必须暴露 window.__fcCuFx 视觉特效接口');
  assert.ok(src.includes('setContentProtection(true)'), '必须对 cuOverlay 启用 setContentProtection(true) 截图隔离');
  assert.ok(src.includes('cuCursorTimer = setInterval('), 'enterCuMode 必须启动 cuCursorTimer 跟踪光标');
  assert.ok(src.includes('clearInterval(cuCursorTimer)') && src.includes('cuCursorTimer = null'), 'exitCuMode 必须清理 cuCursorTimer 并置 null');
  assert.ok(src.includes('onComputerUseVisualEvent'), '必须从动态加载模块解构并订阅 onComputerUseVisualEvent');
  assert.ok(src.includes('MAX_FX_NODES'), '必须具备 DOM 节点数量上限保护');
  assert.ok(!/import\s*\{[^}]*onComputerUseVisualEvent[^}]*\}\s*from\s*'\.\/computer-use\.mjs'/.test(src),
    '禁止静态 import onComputerUseVisualEvent');

  // 既有 CU 回归锚点（100% 保留）
  const anchors = [
    'background:rgba(214,158,52,.15)',
    'left:50%;transform:translateX(-50%)',
    'color:#f2c566',
    '按 ESC 或点右上角小窗',
    "globalShortcut.register('Escape'",
    "globalShortcut.unregister('Escape'",
    "await import(engineUrl('desktop/src/main/computer-use.mjs'))",
    'enterCuMode() : exitCuMode()',
    'win.setMinimumSize(300, 200)',
    'cuSavedMinSize',
    "classList.add('fc-cu-mini')",
    "classList.remove('fc-cu-mini')"
  ];
  for (const anchor of anchors) {
    assert.ok(src.includes(anchor), `必须原样保留既有锚点：${anchor}`);
  }
});
