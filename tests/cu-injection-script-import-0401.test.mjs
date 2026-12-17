// 0.40.1 注入闸补洞（用户真机：闲鱼演示视频那轮，模型写 hid.py / humouse.py 用真实鼠标键盘去点内置浏览器）。
//   ① 旧闸只读 -File/-f 引用的脚本和 heredoc：`python humouse.py click 1 2`（脚本直接跟在解释器后面）
//      和 `python -c "import hid; hid.click(...)"`（键鼠调用在 import 的本地模块里）都扫不到。
//   ② 用户为发微信授过桌面操作后，脚本键鼠一律放行——连前台是 FinalCheck 自己（右栏内置浏览器）时也放行。
import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import os from 'node:os';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { desktopBypassVerdict, collectInjectedScriptBodies } from '../desktop/src/main/desktop-bypass.mjs';

const dir = mkdtempSync(path.join(os.tmpdir(), 'fc-inj-'));
const video = path.join(dir, '_video');
mkdirSync(video);
writeFileSync(path.join(video, 'hid.py'), 'import ctypes\nu = ctypes.windll.user32\ndef click(x, y):\n    u.SetCursorPos(x, y); u.mouse_event(2, 0, 0, 0, 0)\n');
writeFileSync(path.join(video, 'humouse.py'), 'import sys\nimport hid\nhid.click(int(sys.argv[2]), int(sys.argv[3]))\n');
writeFileSync(path.join(video, 'plain.py'), 'print("hello")\n');
test.after(() => rmSync(dir, { recursive: true, force: true }));
const gitBash = (p) => p.replace(/\\/g, '/').replace(/^([A-Za-z]):/, (_, d) => '/' + d.toLowerCase());
const desk = ({ granted = [], fg = null } = {}) => async () => ({ computerUse: { grantedApps: () => granted, foregroundContext: async () => fg } });

test('python 直接跑的脚本、以及它 import 的本地模块都读进来（cd 用 git-bash 的 /d/ 写法也认）', () => {
  const { files } = collectInjectedScriptBodies(`cd ${gitBash(video)} && python humouse.py click 1310 242`, dir);
  assert.deepEqual(files.map((f) => path.basename(f)).sort(), ['hid.py', 'humouse.py']);
});

test('没有桌面授权：python humouse.py / python -c "import hid" 都被拒', async () => {
  for (const cmd of [
    `cd ${gitBash(video)} && python humouse.py click 1310 242`,
    `cd ${video} && python -X utf8 -c "\nimport sys,time; sys.path.insert(0,'.')\nimport hid\nhid.click(1, 2)\n"`
  ]) {
    const v = await desktopBypassVerdict(cmd, dir, desk());
    assert.equal(v?.deniedBy, 'policy', cmd);
  }
});

test('普通脚本不误伤', async () => {
  assert.equal(await desktopBypassVerdict(`cd ${video} && python plain.py`, dir, desk()), null);
  assert.equal(await desktopBypassVerdict(`cd ${video} && python -c "import json; print(1)"`, dir, desk()), null);
});

test('有桌面授权、但前台是 FinalCheck 自己（内置浏览器）：照样拒，并指路 browser_*', async () => {
  const v = await desktopBypassVerdict(`cd ${video} && python humouse.py click 1 2`, dir,
    desk({ granted: ['WeChat.exe'], fg: { ok: true, pid: 1, process: 'FinalCheck.exe', title: 'FinalCheck' } }));
  assert.equal(v?.deniedBy, 'policy');
  assert.equal(v.redirect, 'browser_tools');
  assert.match(v.error, /browser_click/);
});

test('有桌面授权、前台是被授权的别的应用：维持原规则放行（发微信这类桌面任务不受影响）', async () => {
  const v = await desktopBypassVerdict(`cd ${video} && python humouse.py click 1 2`, dir,
    desk({ granted: ['WeChat.exe'], fg: { ok: true, pid: 99999, process: 'WeChat.exe', title: '微信' } }));
  assert.equal(v, null);
});
