// 0.37.5：右栏图片预览「右键复制图片」的真机探针（真 Electron + 真系统剪贴板）。
//
// 步骤：预置一个带 PNG 产物的会话 → 打开会话 → 点产物 chip 打开右栏 → 右键图片 →
// 断言菜单出现（复制图片 / 复制图片路径）→ 点空白关闭 → 复制路径（校验剪贴板文本）→
// 复制图片（校验剪贴板里真的有位图，宽高与图片一致）→ 截图。
//
// 用法：node scripts/probe-artifact-copy-image.mjs --root=<仓库> --label=<名> [--port=9413] [--exe=<打包产物>]
import { spawn, execFileSync } from 'node:child_process';
import { mkdir, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';
import zlib from 'node:zlib';

const arg = (name, fallback) => process.argv.find((a) => a.startsWith(`--${name}=`))?.slice(name.length + 3) ?? fallback;
const here = fileURLToPath(new URL('../', import.meta.url));
const root = path.resolve(arg('root', here));
const label = arg('label', path.basename(root));
const PORT = Number(arg('port', 9413));
const out = path.join(here, '.tmp', 'probe-artifact-copy-image', label);
const userData = path.join(out, 'user-data');
const project = path.join(out, 'p-one');
const PNG = path.join(project, 'probe-image.png');
const PNG_W = 900;
const PNG_H = 500;
await rm(out, { recursive: true, force: true });
await mkdir(path.join(project, '.finalcheck', 'sessions'), { recursive: true });
await mkdir(userData, { recursive: true });
const selfCheckRoot = path.join(process.env.TEMP || process.env.TMP || os.tmpdir(), 'fc-ui-selfcheck');
for (const name of ['listeners.json', 'durable-runs.json', 'wakeups.json']) await rm(path.join(selfCheckRoot, name), { force: true }).catch(() => {});

// ---- 最小 PNG 生成（不引第三方依赖）：深底 + 金色/青色块，截图里一眼能认出 ----
const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
    t[n] = c >>> 0;
  }
  return t;
})();
const crc32 = (buf) => {
  let c = 0xffffffff;
  for (const b of buf) c = CRC_TABLE[(c ^ b) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
};
const chunk = (type, data) => {
  const len = Buffer.alloc(4); len.writeUInt32BE(data.length);
  const t = Buffer.from(type);
  const crc = Buffer.alloc(4); crc.writeUInt32BE(crc32(Buffer.concat([t, data])));
  return Buffer.concat([len, t, data, crc]);
};
function makePng(w, h, pixel) {
  const raw = Buffer.alloc((w * 3 + 1) * h);
  let o = 0;
  for (let y = 0; y < h; y++) {
    raw[o++] = 0;
    for (let x = 0; x < w; x++) {
      const [r, g, b] = pixel(x, y);
      raw[o++] = r; raw[o++] = g; raw[o++] = b;
    }
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(w, 0); ihdr.writeUInt32BE(h, 4); ihdr[8] = 8; ihdr[9] = 2;
  return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk('IHDR', ihdr), chunk('IDAT', zlib.deflateSync(raw)), chunk('IEND', Buffer.alloc(0))]);
}
const SVG = path.join(project, 'probe-graphic.svg');
await writeFile(SVG, '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 400 200">'
  + '<rect x="0" y="0" width="400" height="200" fill="#22242c"/>'
  + '<rect x="30" y="30" width="140" height="140" fill="#c9a227"/>'
  + '<circle cx="300" cy="100" r="60" fill="#5aaac8"/></svg>', 'utf8');
await writeFile(PNG, makePng(PNG_W, PNG_H, (x, y) => {
  if (x < 20 && y < 20) return [255, 255, 255]; // 左上角白点：截图里能看清
  const band = Math.floor(y / 60) % 2 === 0;
  if (x > PNG_W * 0.55 && y > PNG_H * 0.2 && y < PNG_H * 0.8) return [90, 170, 200];
  return band ? [26, 28, 34] : [40, 43, 52];
}));

// ---- 预置会话（写进项目的 .finalcheck/finalcheck.db，应用启动后能读到） ----
process.env.FINALCHECK_SESSION_STORE = 'sqlite';
process.env.FINALCHECK_SESSIONS_DIR = path.join(project, '.finalcheck', 'sessions');
const sessions = await import(pathToFileURL(path.join(root, 'desktop/src/main/sessions.mjs')).href);
const s = await sessions.newSession('图片复制探针');
await sessions.appendUserMessage(s.id, '看看这张图');
await sessions.appendAssistantMessage(s.id, {
  content: '图已经生成，右边可以预览。',
  trace: [{ tool: 'write_file', args: JSON.stringify({ file: PNG }), result: { path: PNG, title: 'probe-image.png', added: 0, removed: 0 } }],
  interrupted: false,
  error: null
});
// 第二条：SVG（非 png 格式也要能复制——渲染层统一用 canvas 转 PNG）
await sessions.appendAssistantMessage(s.id, {
  content: '再生成一张 SVG。',
  trace: [{ tool: 'write_file', args: JSON.stringify({ file: SVG }), result: { path: SVG, title: 'probe-graphic.svg', added: 0, removed: 0 } }],
  interrupted: false,
  error: null
});
sessions.closeAllSessionDatabases();
delete process.env.FINALCHECK_SESSIONS_DIR;
delete process.env.FINALCHECK_SESSION_STORE;

// ---- 假网关（只为让应用正常启动；本探针不发聊天） ----
const gateway = createServer((req, res) => {
  req.on('data', () => { /* 请求体用不上 */ });
  req.on('end', () => {
    if (!req.url.includes('/chat/completions')) { res.writeHead(404).end(); return; }
    const sseChunk = (content, finish = null) => ({ id: 'x', object: 'chat.completion.chunk', choices: [{ index: 0, delta: content ? { role: 'assistant', content } : {}, finish_reason: finish }] });
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.write(`data: ${JSON.stringify(sseChunk('好的。'))}\n\n`);
    res.write(`data: ${JSON.stringify(sseChunk('', 'stop'))}\n\n`);
    res.end('data: [DONE]\n\n');
  });
});
await new Promise((r) => gateway.listen(0, '127.0.0.1', r));
await writeFile(path.join(userData, 'config.json'), JSON.stringify({
  providers: [{ id: 'p-probe', name: 'probe', baseUrl: `http://127.0.0.1:${gateway.address().port}/v1`, apiFormat: 'chat-completions', apiKey: 'test-key', models: [{ id: 'probe-model', contextWindow: 200000 }], enabled: true }],
  activeProviderId: 'p-probe', activeModel: 'probe-model', language: 'zh', theme: 'dark', permissionMode: 'full'
}, null, 2));
await writeFile(path.join(userData, 'projects.json'), JSON.stringify({
  projects: [{ id: 'p-one', name: 'p-one', path: project, createdAt: 0 }], activeProjectId: 'p-one'
}, null, 2));

// ---- 剪贴板备份（探针会覆盖用户剪贴板，跑完恢复文本/位图） ----
const ps = (script) => execFileSync('powershell.exe', ['-NoProfile', '-STA', '-Command', script], { encoding: 'utf8' }).trim();
const clipDir = path.join(out, 'clipboard');
await mkdir(clipDir);
const bakPng = path.join(clipDir, 'backup.png');
const bakTxt = path.join(clipDir, 'backup.txt');
let backupKind = 'none';
try {
  backupKind = ps(`Add-Type -AssemblyName System.Windows.Forms; Add-Type -AssemblyName System.Drawing;
    $img=[System.Windows.Forms.Clipboard]::GetImage();
    if ($img) { $img.Save('${bakPng.replace(/\\/g, '/')}',[System.Drawing.Imaging.ImageFormat]::Png); 'image' }
    elseif ([System.Windows.Forms.Clipboard]::ContainsText()) { [System.IO.File]::WriteAllText('${bakTxt.replace(/\\/g, '/')}', [System.Windows.Forms.Clipboard]::GetText()); 'text' }
    else { 'none' }`);
} catch { /* 剪贴板不可读就跳过恢复 */ }

const packaged = arg('exe', '');
const electronExe = packaged || (await import(pathToFileURL(path.join(root, 'desktop/node_modules/electron/index.js')).href)).default;
const { ELECTRON_RUN_AS_NODE: _n, ...env } = process.env;
const { FINALCHECK_SESSIONS_DIR: _d, FINALCHECK_SESSION_STORE: _s, ...cleanEnv } = env;
const child = spawn(electronExe, [...(packaged ? [] : [path.join(root, 'desktop')]), `--remote-debugging-port=${PORT}`, `--user-data-dir=${userData}`, '--no-first-run'], {
  env: { ...cleanEnv, FINALCHECK_UI_SELFCHECK: '1', FINALCHECK_CONFIG_FILE: path.join(userData, 'config.json'),
    FINALCHECK_PROJECTS_FILE: path.join(userData, 'projects.json'), FINALCHECK_HOOKS_FILE: path.join(userData, 'hooks.json'),
    FINALCHECK_DEFAULT_PROJECT: project },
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
const shot = async (name) => {
  const r = await cdp('Page.captureScreenshot', { format: 'png' });
  await writeFile(path.join(out, name), Buffer.from(r.data, 'base64'));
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
  await sleep(1000);
  await ev(`(() => { window.__errs = []; window.addEventListener('error', (e) => window.__errs.push(String(e.message || e.type))); return 1; })()`);

  // 打开预置会话（侧栏里只有一个）
  await ev(`(() => { const rows=[...document.querySelectorAll('[data-sidebar-sort-handle][data-sidebar-sort-id]')];
    const row = rows.find((r) => r.getAttribute('data-sidebar-sort-id') === ${JSON.stringify(s.id)}) || rows[0];
    row?.click(); return !!row; })()`);
  let chipClicked = false;
  for (let i = 0; i < 40 && !chipClicked; i++) {
    await sleep(300);
    chipClicked = await ev(`(() => { const b=[...document.querySelectorAll('button')].find((x) => (x.getAttribute('title')||'').replace(/\\\\/g,'/') === ${JSON.stringify(PNG.replace(/\\/g, '/'))});
      if (!b) return false; b.click(); return true; })()`);
  }
  record('artifactChipOpened', chipClicked);
  let imageVisible = false;
  for (let i = 0; i < 30 && !imageVisible; i++) {
    await sleep(300);
    imageVisible = await ev(`(() => { const img=document.querySelector('img[alt="probe-image.png"]'); if(!img || !img.complete || !img.naturalWidth) return false; window.__img=img; return true; })()`);
  }
  record('imageVisible', imageVisible, imageVisible ? { w: PNG_W, h: PNG_H } : {});

  // 右键 → 菜单
  const menuOpen = await ev(`(() => { const img=window.__img || document.querySelector('img[alt="probe-image.png"]'); if(!img) return false;
    const r=img.getBoundingClientRect();
    img.dispatchEvent(new MouseEvent('contextmenu', { bubbles:true, cancelable:true, button:2, buttons:2, clientX:r.left+r.width/2, clientY:r.top+r.height/2 }));
    return true; })()`);
  let menuText = '';
  for (let i = 0; i < 20; i++) { await sleep(150); menuText = await ev(`(() => { const m=document.querySelector('[data-testid="artifact-image-menu"]'); if(!m) return ''; return m.innerText || ''; })()`); if (menuText) break; }
  await shot('1-image-menu.png');
  record('menuOpened', menuOpen && menuText.includes('复制图片') && menuText.includes('复制图片路径'), { menuText: menuText.replace(/\s+/g, ' ').slice(0, 80) });

  // 点空白关闭
  await ev(`document.querySelector('[data-testid="artifact-image-menu-overlay"]')?.dispatchEvent(new MouseEvent('click', { bubbles:true }))`);
  await sleep(400);
  record('menuClosesOnOutsideClick', !(await ev(`!!document.querySelector('[data-testid="artifact-image-menu"]')`)));

  // 右键图片两侧留白（容器，不是 img）不应弹菜单
  await ev(`(() => { const box=document.querySelector('img[alt="probe-image.png"]')?.parentElement; if(!box) return 0;
    const r=box.getBoundingClientRect();
    box.dispatchEvent(new MouseEvent('contextmenu', { bubbles:true, cancelable:true, button:2, buttons:2, clientX:r.left+4, clientY:r.top+4 })); return 1; })()`);
  await sleep(300);
  record('noMenuOnPadding', !(await ev(`!!document.querySelector('[data-testid="artifact-image-menu"]')`)));

  // ESC 关闭
  await ev(`(() => { const img=window.__img || document.querySelector('img[alt="probe-image.png"]'); const r=img.getBoundingClientRect();
    img.dispatchEvent(new MouseEvent('contextmenu', { bubbles:true, cancelable:true, button:2, buttons:2, clientX:r.left+r.width/2, clientY:r.top+r.height/2 })); return 1; })()`);
  for (let i = 0; i < 20; i++) { await sleep(150); if (await ev(`!!document.querySelector('[data-testid="artifact-image-menu"]')`)) break; }
  await ev(`window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))`);
  await sleep(300);
  record('menuClosesOnEscape', !(await ev(`!!document.querySelector('[data-testid="artifact-image-menu"]')`)));

  // 滚轮也要收菜单
  await ev(`(() => { const img=window.__img || document.querySelector('img[alt="probe-image.png"]'); const r=img.getBoundingClientRect();
    img.dispatchEvent(new MouseEvent('contextmenu', { bubbles:true, cancelable:true, button:2, buttons:2, clientX:r.left+r.width/2, clientY:r.top+r.height/2 })); return 1; })()`);
  for (let i = 0; i < 20; i++) { await sleep(150); if (await ev(`!!document.querySelector('[data-testid="artifact-image-menu"]')`)) break; }
  await ev(`window.dispatchEvent(new WheelEvent('wheel', { bubbles: true }))`);
  await sleep(300);
  record('menuClosesOnWheel', !(await ev(`!!document.querySelector('[data-testid="artifact-image-menu"]')`)));

  // 复制图片路径 → 剪贴板文本就是该路径
  await ev(`(() => { const img=window.__img || document.querySelector('img[alt="probe-image.png"]'); const r=img.getBoundingClientRect();
    img.dispatchEvent(new MouseEvent('contextmenu', { bubbles:true, cancelable:true, button:2, buttons:2, clientX:r.left+r.width/2, clientY:r.top+r.height/2 })); return 1; })()`);
  for (let i = 0; i < 20; i++) { await sleep(150); if (await ev(`!!document.querySelector('[data-testid="artifact-copy-image-path"]')`)) break; }
  await ev(`document.querySelector('[data-testid="artifact-copy-image-path"]')?.click()`);
  await sleep(600);
  let clipText = '';
  try { clipText = ps('Add-Type -AssemblyName System.Windows.Forms; [System.Windows.Forms.Clipboard]::GetText()'); } catch { /* 读不到 */ }
  record('copyPathToClipboard', clipText.replace(/\\/g, '/') === PNG.replace(/\\/g, '/'), { clipText: clipText.slice(0, 120) });

  // 复制图片 → 剪贴板里必须有位图，尺寸与图片一致
  await ev(`(() => { const img=window.__img || document.querySelector('img[alt="probe-image.png"]'); const r=img.getBoundingClientRect();
    img.dispatchEvent(new MouseEvent('contextmenu', { bubbles:true, cancelable:true, button:2, buttons:2, clientX:r.left+r.width/2, clientY:r.top+r.height/2 })); return 1; })()`);
  for (let i = 0; i < 20; i++) { await sleep(150); if (await ev(`!!document.querySelector('[data-testid="artifact-copy-image"]')`)) break; }
  await ev(`document.querySelector('[data-testid="artifact-copy-image"]')?.click()`);
  let toast = '';
  for (let i = 0; i < 40; i++) { await sleep(200); toast = await ev(`(() => document.querySelector('[data-testid="artifact-copy-toast"]')?.textContent || '')() \n`) || ''; if (toast) break; }
  await shot('2-image-copied.png');
  let clipImg = 'NOIMAGE';
  try {
    clipImg = ps('Add-Type -AssemblyName System.Windows.Forms; if ([System.Windows.Forms.Clipboard]::ContainsImage()) { $i=[System.Windows.Forms.Clipboard]::GetImage(); "IMAGE $($i.Width)x$($i.Height)" } else { "NOIMAGE" }');
  } catch { /* 读不到 */ }
  record('copyImageToast', String(toast).includes('已复制图片'), { toast });
  record('clipboardHasImage', clipImg === `IMAGE ${PNG_W}x${PNG_H}`, { clipImg });

  // 坏数据必须明确拒绝（不能把非图片塞进 IPC 还返回成功）
  const bad = await ev(`window.finalcheck.copyImage('data:text/html;base64,PHNjcmlwdD4=')`);
  record('rejectsNonImageData', !!bad && bad.ok === false, { bad });

  // 菜单确实关掉了（复制后）
  await sleep(400);
  record('menuClosedAfterCopy', !(await ev(`!!document.querySelector('[data-testid="artifact-image-menu"]')`)));
  record('menuTextIsChinese', menuText.includes('复制图片') && !/Copy image/.test(menuText), {});

  // 非 PNG（SVG）也能复制：canvas 栅格化后进剪贴板
  const svgChip = await ev(`(() => { const b=[...document.querySelectorAll('button')].find((x) => (x.getAttribute('title')||'').replace(/\\\\/g,'/') === ${JSON.stringify(SVG.replace(/\\/g, '/'))});
    if (!b) return false; b.click(); return true; })()`);
  let svgImg = false;
  for (let i = 0; i < 30 && !svgImg; i++) {
    await sleep(300);
    svgImg = await ev(`(() => { const img=document.querySelector('img[alt="probe-graphic.svg"]'); if(!img || !img.complete) return false; window.__svg=img; return true; })()`);
  }
  await ev(`(() => { const img=window.__svg; const r=img.getBoundingClientRect();
    img.dispatchEvent(new MouseEvent('contextmenu', { bubbles:true, cancelable:true, button:2, buttons:2, clientX:r.left+r.width/2, clientY:r.top+r.height/2 })); return 1; })()`);
  for (let i = 0; i < 20; i++) { await sleep(150); if (await ev(`!!document.querySelector('[data-testid="artifact-copy-image"]')`)) break; }
  await ev(`document.querySelector('[data-testid="artifact-copy-image"]')?.click()`);
  let svgToast = '';
  for (let i = 0; i < 40; i++) { await sleep(200); svgToast = await ev(`document.querySelector('[data-testid="artifact-copy-toast"]')?.textContent || ''`); if (svgToast) break; }
  let svgClip = 'NOIMAGE';
  try { svgClip = ps('Add-Type -AssemblyName System.Windows.Forms; if ([System.Windows.Forms.Clipboard]::ContainsImage()) { "IMAGE" } else { "NOIMAGE" }'); } catch { /* 读不到 */ }
  await shot('3-svg-copied.png');
  record('svgCopyWorks', svgChip && svgImg && String(svgToast).includes('已复制图片') && svgClip === 'IMAGE', { svgChip, svgImg, svgToast, svgClip });

  const errs = await ev('window.__errs || []');
  record('noPageErrors', !errs.length, { errs });
} catch (e) {
  error = String(e?.stack || e);
} finally {
  try { child.kill(); } catch { /* 已退出 */ }
  gateway.close();
  // 恢复剪贴板
  try {
    if (backupKind === 'image') ps(`Add-Type -AssemblyName System.Windows.Forms; Add-Type -AssemblyName System.Drawing; [System.Windows.Forms.Clipboard]::SetImage([System.Drawing.Image]::FromFile('${bakPng.replace(/\\/g, '/')}'))`);
    else if (backupKind === 'text') ps(`Add-Type -AssemblyName System.Windows.Forms; [System.Windows.Forms.Clipboard]::SetText([System.IO.File]::ReadAllText('${bakTxt.replace(/\\/g, '/')}'))`);
  } catch { /* 恢复失败不影响结果 */ }
}

const summary = Object.entries(steps).map(([name, v]) => `${v.pass ? 'PASS' : 'FAIL'} ${name} ${JSON.stringify(v)}`).join('\n');
const passCount = Object.values(steps).filter((v) => v.pass).length;
const total = Object.keys(steps).length;
console.log(summary);
console.log(`\n${passCount}/${total} 通过${error ? `\n探针异常：${error}` : ''}`);
console.log(`截图在 ${out}`);
process.exit(error || passCount !== total ? 1 : 0);
