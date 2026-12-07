// 0.37.1：真机三个 bug 的端到端探针（真 Electron + 假网关 + 真实桌面截图）。
//
// ① browser_evaluate：脚本里 location.reload() 后返回一个永不 resolve 的 Promise ——
//    以前 executeJavaScript 的 Promise 永远不 settle，回合挂死（用户截图 2h13m）。修后应在 30 秒内失败返回。
// ② / ③ 右栏原生浏览器（WebContentsView）盖在渲染层上面：图片大图、重命名弹窗打开时盖不住它。
//    判定用窗口的真实位图（CDP 截图拍不到原生层）：绿页显示时纯绿像素很多，遮罩打开时应接近 0。
//
// 用法：node scripts/probe-browser-overlays.mjs --root=<仓库> --label=<名> [--port=9393] [--exe=<打包产物 FinalCheck.exe>]
import { spawn, spawnSync } from 'node:child_process';
import { mkdir, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { deflateSync } from 'node:zlib';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';

const arg = (name, fallback) => process.argv.find((a) => a.startsWith(`--${name}=`))?.slice(name.length + 3) ?? fallback;
const here = fileURLToPath(new URL('../', import.meta.url));
const root = path.resolve(arg('root', here));
const label = arg('label', path.basename(root));
const PORT = Number(arg('port', 9393));
const out = path.join(here, '.tmp', 'probe-browser-overlays', label);
const userData = path.join(out, 'user-data');
const P1 = { id: 'p-one', name: 'one', dir: path.join(out, 'p-one') };
await rm(out, { recursive: true, force: true });
await mkdir(path.join(P1.dir, '.finalcheck', 'sessions'), { recursive: true });
await mkdir(userData, { recursive: true });
const selfCheckRoot = path.join(process.env.TEMP || process.env.TMP || os.tmpdir(), 'fc-ui-selfcheck');
for (const name of ['listeners.json', 'durable-runs.json', 'wakeups.json']) await rm(path.join(selfCheckRoot, name), { force: true }).catch(() => {});

// ---- 一张 40×40 的红 PNG（红的：不会干扰「纯绿像素」判定）----
const crc32 = (buf) => {
  let crc = 0xffffffff;
  for (const byte of buf) {
    let c = (crc ^ byte) & 0xff;
    for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    crc = (crc >>> 8) ^ c;
  }
  return (crc ^ 0xffffffff) >>> 0;
};
const chunk = (type, data) => {
  const t = Buffer.from(type, 'ascii');
  const len = Buffer.alloc(4); len.writeUInt32BE(data.length);
  const crc = Buffer.alloc(4); crc.writeUInt32BE(crc32(Buffer.concat([t, data])));
  return Buffer.concat([len, t, data, crc]);
};
function solidPng(size, rgb) {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(size, 0); ihdr.writeUInt32BE(size, 4); ihdr[8] = 8; ihdr[9] = 2; // 8-bit RGB
  const row = Buffer.alloc(1 + size * 3);
  for (let x = 0; x < size; x += 1) { row[1 + x * 3] = rgb[0]; row[2 + x * 3] = rgb[1]; row[3 + x * 3] = rgb[2]; }
  const raw = Buffer.concat(Array.from({ length: size }, () => row));
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr), chunk('IDAT', deflateSync(raw)), chunk('IEND', Buffer.alloc(0))
  ]);
}
const PHOTO_B64 = solidPng(40, [220, 40, 40]).toString('base64');

// ---- 绿页（内嵌浏览器要打开的就是它）----
const green = createServer((req, res) => {
  res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
  res.end('<!doctype html><html><head><title>GREEN</title></head><body style="margin:0;background:#00ff00">GREEN</body></html>');
});
await new Promise((r) => green.listen(0, '127.0.0.1', r));
const GREEN_URL = `http://127.0.0.1:${green.address().port}/green`;

// ---- 假网关：三轮脚本（navigate → evaluate（刷新后永不返回）→ 文本收尾）----
const bodies = [];
let streamTurns = 0;
const sseChunks = (chunks) => chunks.map((c) => `data: ${JSON.stringify(c)}\n\n`).join('') + 'data: [DONE]\n\n';
const textChunks = (text) => [
  { id: 'c1', object: 'chat.completion.chunk', choices: [{ index: 0, delta: { role: 'assistant' } }] },
  { id: 'c1', object: 'chat.completion.chunk', choices: [{ index: 0, delta: { content: text } }] },
  { id: 'c1', object: 'chat.completion.chunk', choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] }
];
const toolCallChunks = ({ id, name, args }) => [
  { id: 'c1', object: 'chat.completion.chunk', choices: [{ index: 0, delta: { role: 'assistant' } }] },
  { id: 'c1', object: 'chat.completion.chunk', choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id, type: 'function', function: { name, arguments: '' } }] } }] },
  { id: 'c1', object: 'chat.completion.chunk', choices: [{ index: 0, delta: { tool_calls: [{ index: 0, function: { arguments: args } }] } }] },
  { id: 'c1', object: 'chat.completion.chunk', choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }] }
];
const gateway = createServer((req, res) => {
  let body = '';
  req.on('data', (c) => { body += c; });
  req.on('end', () => {
    if (!req.url.includes('/chat/completions')) { res.writeHead(404).end(); return; }
    let j = {};
    try { j = JSON.parse(body); } catch { /* 非 JSON */ }
    if (!j.stream) {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ id: 'x', object: 'chat.completion', model: 'probe', choices: [{ index: 0, message: { role: 'assistant', content: '标题' }, finish_reason: 'stop' }], usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } }));
      return;
    }
    streamTurns += 1;
    bodies.push(body);
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    if (streamTurns === 1) {
      res.end(sseChunks(toolCallChunks({ id: 'call-nav', name: 'browser_navigate', args: JSON.stringify({ url: GREEN_URL }) })));
      return;
    }
    if (streamTurns === 2) {
      // 脚本刷新页面后返回一个永不 resolve 的 Promise —— 就是真机上挂 2h13m 的那个形状
      res.end(sseChunks(toolCallChunks({
        id: 'call-eval', name: 'browser_evaluate',
        args: JSON.stringify({ expression: '() => { location.reload(); return new Promise(() => {}); }' })
      })));
      return;
    }
    res.end(sseChunks(textChunks('脚本没有返回，改用点击提交。EVAL-BOUNDED-OK')));
  });
});
await new Promise((r) => gateway.listen(0, '127.0.0.1', r));
await writeFile(path.join(userData, 'config.json'), JSON.stringify({
  providers: [{ id: 'p-probe', name: 'Probe', baseUrl: `http://127.0.0.1:${gateway.address().port}/v1`, apiFormat: 'chat-completions', apiKey: 'test-key', models: [{ id: 'probe-model', contextWindow: 200000 }], enabled: true }],
  activeProviderId: 'p-probe', activeModel: 'probe-model', language: 'zh', theme: 'dark', permissionMode: 'full'
}, null, 2));
await writeFile(path.join(userData, 'projects.json'), JSON.stringify({
  projects: [{ id: P1.id, name: P1.name, path: P1.dir, createdAt: 0 }], activeProjectId: P1.id
}));

const packaged = arg('exe', '');
const electronExe = packaged || (await import(pathToFileURL(path.join(root, 'desktop/node_modules/electron/index.js')).href)).default;
const { ELECTRON_RUN_AS_NODE: _n, ...env } = process.env;
const child = spawn(electronExe, [...(packaged ? [] : [path.join(root, 'desktop')]), `--remote-debugging-port=${PORT}`, `--user-data-dir=${userData}`, '--no-first-run'], {
  env: { ...env, FINALCHECK_UI_SELFCHECK: '1', FINALCHECK_CONFIG_FILE: path.join(userData, 'config.json'),
    FINALCHECK_PROJECTS_FILE: path.join(userData, 'projects.json'), FINALCHECK_HOOKS_FILE: path.join(userData, 'hooks.json'),
    FINALCHECK_DEFAULT_PROJECT: P1.dir },
  stdio: 'ignore'
});

let ws = null; let seq = 0;
const pending = new Map();
const cdp = (method, params = {}) => new Promise((res, rej) => {
  const id = ++seq; pending.set(id, { res, rej });
  ws.send(JSON.stringify({ id, method, params }));
  setTimeout(() => { if (pending.has(id)) { pending.delete(id); rej(new Error('timeout ' + method)); } }, 60000);
});
const ev = async (expression) => (await cdp('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true }))?.result?.value;
const setText = (text) => ev(`(() => { const ta = document.querySelector('textarea'); ta.focus();
  const set = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set;
  set.call(ta, ${JSON.stringify(text)}); ta.dispatchEvent(new Event('input', { bubbles: true })); })()`);
const enter = () => ev(`document.querySelector('textarea').dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }))`);
const pressEsc = async () => {
  for (const type of ['keyDown', 'keyUp']) await cdp('Input.dispatchKeyEvent', { type, key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27, nativeVirtualKeyCode: 27 });
};
const pasteImage = () => ev(`(() => { const ta = document.querySelector('textarea'); ta.focus();
  const dt = new DataTransfer();
  const bytes = Uint8Array.from(atob(${JSON.stringify(PHOTO_B64)}), (c) => c.charCodeAt(0));
  dt.items.add(new File([bytes], 'photo.png', { type: 'image/png' }));
  ta.dispatchEvent(new ClipboardEvent('paste', { clipboardData: dt, bubbles: true, cancelable: true })); return 1; })()`);
const realClick = async (r) => {
  for (const type of ['mouseMoved', 'mousePressed', 'mouseReleased']) {
    await cdp('Input.dispatchMouseEvent', { type, x: r.x, y: r.y, button: 'left', clickCount: type === 'mouseMoved' ? 0 : 1, pointerType: 'mouse' });
  }
};
const center = (selector) => ev(`(() => { const el = document.querySelector(${JSON.stringify(selector)}); if (!el) return null;
  el.scrollIntoView({ block: 'center' }); const b = el.getBoundingClientRect(); return { x: b.left + b.width / 2, y: b.top + b.height / 2 }; })()`);
const busy = () => ev(`(document.querySelector('textarea')?.placeholder || '').includes('排队')`);
const has = (selector) => ev(`!!document.querySelector(${JSON.stringify(selector)})`);

// 真实窗口截图 + 纯绿像素数（CDP 截图拍不到原生 WebContentsView，必须走桌面位图）
const captureOnce = (png) => {
  const r = spawnSync('powershell', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', path.join(here, 'scripts', 'capture-green-window.ps1'),
    '-TargetPid', String(child.pid), '-OutPath', png], { encoding: 'utf8', timeout: 60000 });
  const text = String(r.stdout || '').trim();
  // 前台不是我们的窗口时截到的是别人：这次不算数（FG=0 时宁可重试，也不产出「假 0 绿像素」）
  if (!text.includes('FG=1')) return { green: -1, raw: `${text} ${String(r.stderr || '').trim()}`.trim() };
  const m = text.match(/GREEN=(\d+)/);
  return { green: m ? Number(m[1]) : -1, raw: `${text} ${String(r.stderr || '').trim()}`.trim() };
};
const capture = async (name) => {
  const png = name ? path.join(out, name) : '';
  let last = null;
  for (let i = 0; i < 5; i += 1) {
    // 先让应用自己把窗口带到前台（比 PowerShell 硬抢温和，失败才回落到最小化/恢复）
    await ev(`(async () => window.finalcheck?.windowCtl?.('show'))()`).catch(() => {});
    await sleep(350);
    last = captureOnce(png);
    if (last.green >= 0) return last;
    await sleep(400);
  }
  return last;
};

const steps = {};
const record = (name, pass, detail) => { steps[name] = { pass: !!pass, ...detail }; };
let error = null;
try {
  let page = null;
  for (let i = 0; i < 60 && !page; i++) {
    await sleep(500);
    try { page = (await (await fetch(`http://127.0.0.1:${PORT}/json/list`)).json()).find((t) => t.type === 'page' && !String(t.url).startsWith('devtools')); } catch { /* 等 */ }
  }
  if (!page) throw new Error('CDP 没起来');
  ws = new WebSocket(page.webSocketDebuggerUrl);
  await new Promise((res, rej) => { ws.onopen = res; ws.onerror = () => rej(new Error('ws')); });
  ws.onmessage = (m) => { const msg = JSON.parse(m.data); const p = pending.get(msg.id); if (!p) return; pending.delete(msg.id); msg.error ? p.rej(new Error(JSON.stringify(msg.error))) : p.res(msg.result); };
  for (let i = 0; i < 60; i++) { if (await ev("!!document.querySelector('textarea')").catch(() => false)) break; await sleep(500); }
  await sleep(800);
  await ev(`(() => { window.__errs = []; window.addEventListener('error', (e) => window.__errs.push(String(e.message || e.type))); return 1; })()`);

  const baseline = await capture();
  // ① 发一条带图片的消息：模型照脚本先 browser_navigate（右栏自动开绿页），再 browser_evaluate 刷新后永不返回
  await pasteImage();
  await sleep(400);
  await setText('GREEN-TEST 打开绿页，然后测一下刷新');
  await sleep(200);
  const t0 = Date.now();
  await enter();

  // ② 绿页出现在右栏（原生视图真的显示了）
  let shown = null;
  for (let i = 0; i < 10 && !shown; i++) {
    await sleep(1500);
    const c = await capture();
    if (c.green >= 300) shown = c;
  }
  record('greenVisibleBeforeOverlay', !!shown, { baseline: baseline.green, green: shown?.green ?? -1 });

  // ③ 点消息里的图片 → 大图打开；遮罩盖住一切，原生浏览器必须被藏起来
  for (let i = 0; i < 30 && !(await has('[data-testid="message-image"]')); i++) await sleep(500);
  const imgBtn = await center('[data-testid="message-image"]');
  if (!imgBtn) throw new Error('消息里的图片没出现');
  await realClick(imgBtn);
  for (let i = 0; i < 20 && !(await has('[data-testid="image-lightbox"]')); i++) await sleep(300);
  await sleep(600);
  const lightboxCap = await capture('1-lightbox-open.png');
  record('lightboxHidesBrowser', lightboxCap.green >= 0 && lightboxCap.green < 20, { green: lightboxCap.green, raw: lightboxCap.raw });
  await pressEsc();
  for (let i = 0; i < 20 && (await has('[data-testid="image-lightbox"]')); i++) await sleep(300);
  await sleep(600);
  const afterClose = await capture('2-after-lightbox-close.png');
  record('browserRestoredAfterLightbox', afterClose.green >= 300, { green: afterClose.green });

  // ④ 重命名弹窗（同一个根因的第二例）：打开时原生浏览器也必须是藏着的
  // 注意 data-sidebar-sort-id 在「项目行」上也有；要右键的是会话行（带 data-sidebar-sort-handle）
  await ev(`(() => { const el = document.querySelector('[data-sidebar-sort-handle][data-sidebar-sort-id]'); if (!el) return null;
    const b = el.getBoundingClientRect(); el.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, clientX: b.left + 40, clientY: b.top + b.height / 2 })); return 1; })()`);
  let renameOpened = false;
  for (let i = 0; i < 20 && !renameOpened; i++) {
    await sleep(300);
    renameOpened = await ev(`[...document.querySelectorAll('button')].some((b) => (b.textContent || '').trim() === 'Rename task')`);
  }
  if (!renameOpened) throw new Error('右键菜单里没找到 Rename task');
  const renameBtn = await ev(`(() => { const b = [...document.querySelectorAll('button')].find((x) => (x.textContent || '').trim() === 'Rename task'); const r = b.getBoundingClientRect(); return { x: r.left + r.width / 2, y: r.top + r.height / 2 }; })()`);
  await realClick(renameBtn);
  let dialogOpen = false;
  for (let i = 0; i < 20 && !dialogOpen; i++) {
    await sleep(300);
    dialogOpen = await ev(`(document.body.textContent || '').includes('重命名会话')`);
  }
  if (!dialogOpen) throw new Error('重命名弹窗没打开');
  await sleep(600);
  const renameCap = await capture('3-rename-dialog.png');
  record('renameDialogHidesBrowser', renameCap.green >= 0 && renameCap.green < 20, { green: renameCap.green, raw: renameCap.raw });
  const cancelBtn = await ev(`(() => { const b = [...document.querySelectorAll('button')].find((x) => (x.textContent || '').trim() === '取消'); if (!b) return null; const r = b.getBoundingClientRect(); return { x: r.left + r.width / 2, y: r.top + r.height / 2 }; })()`);
  if (cancelBtn) await realClick(cancelBtn);
  await sleep(800);
  const afterRename = await capture('4-after-rename-cancel.png');
  record('browserRestoredAfterRename', afterRename.green >= 300, { green: afterRename.green });

  // ⑤ browser_evaluate 必须在 30 秒内失败返回，回合接着走完（不能挂死）
  let idleAt = null;
  for (let i = 0; i < 140; i += 1) {
    await sleep(500);
    if (!(await busy())) { idleAt = Date.now(); break; }
  }
  const elapsed = ((idleAt || Date.now()) - t0) / 1000;
  const answer = await ev(`(document.body.textContent || '').includes('EVAL-BOUNDED-OK')`);
  const toolResult = String(bodies[2] || '');
  record('evaluateTimeoutBounded', !!idleAt && answer && elapsed <= 55 && toolResult.includes('没有返回'),
    { elapsedSec: Number(elapsed.toFixed(1)), turnEnded: !!idleAt, answer, hasTimeoutError: toolResult.includes('没有返回') });

  const errs = await ev('window.__errs || []');
  record('noPageErrors', !errs.length, { errs });
} catch (e) {
  error = String(e?.stack || e);
} finally {
  try { child.kill(); } catch { /* 已退出 */ }
  green.close();
  gateway.close();
}

const summary = Object.entries(steps).map(([name, s]) => `${s.pass ? 'PASS' : 'FAIL'} ${name} ${JSON.stringify(s)}`).join('\n');
const passCount = Object.values(steps).filter((s) => s.pass).length;
const total = Object.keys(steps).length;
console.log(summary);
console.log(`\n${passCount}/${total} 通过${error ? `\n探针异常：${error}` : ''}`);
console.log(`截图在 ${out}`);
process.exit(error || passCount !== total ? 1 : 0);
