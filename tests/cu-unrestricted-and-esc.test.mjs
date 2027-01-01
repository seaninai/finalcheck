import test from 'node:test';
import assert from 'node:assert/strict';
import { register } from 'node:module';
import { host, original, reset } from './fixtures/cu-desktop-host.mjs';

register('./fixtures/cu-desktop-host.mjs', import.meta.url);
let instance = 0;

async function freshCu() {
  reset();
  return import(`../desktop/src/main/computer-use.mjs?regression=${++instance}`);
}

test('unrestricted mode: 无需 grantApps 即可直接操作任意应用（含 read/click 级应用）', async () => {
  const cu = await freshCu();
  cu.setUnrestrictedMode(true);
  try {
    // 故意不调用 grantApps，且前台设为浏览器（原本属于 read 级）
    host.foreground = { ...original, process: 'msedge', title: 'Microsoft Edge' };
    const shot = await cu.captureScreen({ target: 'screen' });
    assert.equal(shot.ok, true);
    assert.equal(shot.canAct, true, shot.observationOnlyReason || '免权限模式下不应被 read tier 拦下');

    const act = await cu.performAction('left_click', { screenshotId: shot.screenshotId, x: 20, y: 20 });
    assert.equal(act.ok, true, act.error || JSON.stringify(act));
    assert.deepEqual(host.calls, ['click']);
  } finally {
    cu.setUnrestrictedMode(false);
  }
});

test('self-Escape protection: AI 发送 Escape 按键前短暂挂起全局 ESC 热键，发完后恢复', async () => {
  const cu = await freshCu();
  cu.setUnrestrictedMode(true);
  const events = [];
  cu.onEscapeSuspend((suspended) => events.push(suspended));
  try {
    host.foreground = original;
    const shot = await cu.captureScreen({ target: 'screen' });
    assert.equal(shot.canAct, true);
    // cu-desktop-host 未实现 pressKey，捕获调用顺序即可：关键是先 suspend(true)，finally 恢复 suspend(false)
    await cu.performAction('key', { screenshotId: shot.screenshotId, keys: 'Escape' });
    assert.deepEqual(events, [true, false], '发送 Escape 时必须先摘热键再恢复热键');
  } finally {
    cu.onEscapeSuspend(null);
    cu.setUnrestrictedMode(false);
  }
});
