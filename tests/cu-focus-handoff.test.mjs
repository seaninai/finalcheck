import test from 'node:test';
import assert from 'node:assert/strict';
import { register } from 'node:module';
import { host, original, other, reset } from './fixtures/cu-desktop-host.mjs';

register('./fixtures/cu-desktop-host.mjs', import.meta.url);
let instance = 0;

async function freshCu() {
  reset();
  return import(`../desktop/src/main/computer-use.mjs?regression=${++instance}`);
}

test('focus: 当前前台是 FinalCheck 自身（pid===process.pid）时，只需目标已授权，不再要求给 FinalCheck 授权并支持跨进程交接', async () => {
  const cu = await freshCu();
  const selfWin = { ...other, hwnd: 99, pid: process.pid, process: 'FinalCheck', title: 'FinalCheck' };
  host.foreground = selfWin;
  host.target = original; // notepad, hwnd=11
  cu.grantApps(['notepad']); // 注意：故意不授权 FinalCheck

  const r = await cu.performAction('focus', { hwnd: original.hwnd });
  // 关键断言：绝不能被 deniedBy:'access' 拦截去索要 FinalCheck 授权；且在首次 guarded focus 未返回 becameForeground 时触发跨进程交接重试
  assert.notEqual(r.deniedBy, 'access', '不能再要求给 FinalCheck 自身授权');
  assert.deepEqual(host.calls, ['focus', 'focus']);
});

test('focus: 当前前台是其它未授权第三方应用时，仍拒绝切窗', async () => {
  const cu = await freshCu();
  host.foreground = other; // calc, pid=22 (!== process.pid)
  host.target = original; // notepad
  cu.grantApps(['notepad']); // 未授权 calc

  const r = await cu.performAction('focus', { hwnd: original.hwnd });
  assert.equal(r.ok, false);
  assert.equal(r.deniedBy, 'access');
  assert.equal(r.needAccess, 'calc');
  assert.deepEqual(host.calls, []);
});

test('window capture: 目标不在前台时返回 targetHwnd 且 note 直接给出 focus 命令提示', async () => {
  const cu = await freshCu();
  host.foreground = { ...other, hwnd: 99, pid: process.pid, process: 'FinalCheck', title: 'FinalCheck' };
  host.target = original;

  const shot = await cu.captureScreen({ target: 'window', hwnd: original.hwnd });
  assert.equal(shot.ok, true);
  assert.equal(shot.canAct, false);
  assert.equal(shot.targetHwnd, original.hwnd);
  assert.match(shot.note, new RegExp(`hwnd:\\s*${original.hwnd}`));
});

test('access ledger: 授权中文「微信」或带 .exe 后缀时能正确匹配 Weixin 进程', async () => {
  const { AccessLedger } = await import('../desktop/src/main/computer-use-policy.mjs');
  const ledger = new AccessLedger();
  ledger.grant(['微信']);
  assert.equal(ledger.isGranted('Weixin'), true);
  assert.equal(ledger.isGranted('Weixin.exe'), true);
  assert.equal(ledger.isGranted('WeChat'), true);
  assert.equal(ledger.isGranted('notepad'), false);
});
