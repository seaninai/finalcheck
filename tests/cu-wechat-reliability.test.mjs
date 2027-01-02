import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const inputSrc = readFileSync(path.join(repoRoot, 'desktop/src/main/desktop-input-win.mjs'), 'utf8');
const cuSrc = readFileSync(path.join(repoRoot, 'desktop/src/main/computer-use.mjs'), 'utf8');

test('desktop-input-win: AssertPoint 允许同进程弹出窗/下拉搜索框与 allowAnyWindow（任务栏点击）', () => {
  const assertPoint = inputSrc.slice(inputSrc.indexOf('static void AssertPoint'), inputSrc.indexOf('static POINT ReadCursor'));
  assert.match(assertPoint, /IntPtr root = GetAncestor\(window, GA_ROOT\);/);
  assert.match(assertPoint, /GetWindowThreadProcessId\(root, out rootPid\) != 0 && rootPid == guard\.pid/);
  assert.match(assertPoint, /if \(!sameProcess && !guard\.allowAnyWindow\)/);
  assert.match(inputSrc, /public bool allowAnyWindow \{ get; set; \}/);
  assert.match(inputSrc, /\$guard\.allowAnyWindow = \[bool\]\$value\.allowAnyWindow/);
});

test('desktop-input-win: GuardedFocus 恢复最小化窗口并校验不再处于 iconic 状态', () => {
  const guardedFocus = inputSrc.slice(inputSrc.indexOf('public static bool GuardedFocus'), inputSrc.indexOf('static bool FindMessageTarget'));
  assert.match(guardedFocus, /if \(IsIconic\(target\)\)/);
  assert.match(guardedFocus, /ShowWindow\(target, 9\)/);
  assert.match(guardedFocus, /return GetForegroundWindow\(\) == target && !IsIconic\(target\);/);
  assert.doesNotMatch(guardedFocus, /AttachThreadInput/);
});

test('computer-use: 免权限全屏截图下点击 Windows 任务栏（explorer）放行不误报遮挡', () => {
  const runActionBody = cuSrc.slice(cuSrc.indexOf('async function runAction'), cuSrc.indexOf('function validateActionArguments'));
  assert.match(runActionBody, /unrestrictedMode && !shot\.windowRect && \/\^explorer\(\\\.exe\)\?\$\/i\.test\(String\(top\?\.process \|\| ''\)\)/);
  assert.match(runActionBody, /guard\.allowAnyWindow = true;/);
});

test('main/index: CU 迷你窗进出自动开关 setContentProtection(true/false)，对 AI 截屏隐身、人眼仍可见', () => {
  const indexSrc = readFileSync(path.join(repoRoot, 'desktop/src/main/index.mjs'), 'utf8');
  const enterBody = indexSrc.slice(indexSrc.indexOf('function enterCuMode()'), indexSrc.indexOf('function exitCuMode()'));
  const exitBody = indexSrc.slice(indexSrc.indexOf('function exitCuMode()'), indexSrc.indexOf('function exitCuMode()') + 1200);
  assert.match(enterBody, /win\.setContentProtection\(true\)/);
  assert.match(exitBody, /win\.setContentProtection\(false\)/);
});
