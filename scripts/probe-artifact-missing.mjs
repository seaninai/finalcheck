// 0.37.7 探针：右栏产物「文件已不存在」错误态（截图中那块红字）要给出下一步动作。
//
// 真机背景：用户截图里右栏显示 `File no longer exists (it may have been deleted or moved)`，
// 只有一行红字，不知道该刷新、关标签还是等。0.37.7 起错误态带「刷新 / 关闭这个标签」+ 一句说明。
//
// 步骤：预置会话（产物 png）→ 打开右栏看到图 → 把文件删掉 → 点刷新 → 断言错误态出现且两个按钮可点 →
// 「关闭这个标签」真的把 tab 关掉 → 截图。
//
// 用法：node scripts/probe-artifact-missing.mjs --root=<仓库> --label=<名> [--port=9431] [--exe=<打包产物>]
import { spawn } from 'node:child_process';
import { mkdir, rm, writeFile, unlink } from 'node:fs/promises';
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
const PORT = Number(arg('port', 9431));
const out = path.join(here, '.tmp', 'probe-artifact-missing', label);
const userData = path.join(out, 'user-data');
const project = path.join(out, 'p-one');
const PNG = path.join(project, 'gone-soon.png');
await rm(out, { recursive: true, force: true });
await mkdir(path.join(project, '.finalcheck'), { recursive: true });
await mkdir(userData, { recursive: true });
const selfCheckRoot = path.join(process.env.TEMP || process.env.TMP || os.tmpdir(), 'fc-ui-selfcheck');
for (const name of ['listeners.json', 'durable-runs.json', 'wakeups.json']) await rm(path.join(selfCheckRoot, name), { force: true }).catch(() => {});

// 最小 PNG
const T = (() => { const t = new Uint32Array(256); for (let n = 0; n < 256; n++) { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1); t[n] = c >>> 0; } return t; })();
const crc = (b) => { let c = 0xffffffff; for (const x of b) c = T[(c ^ x) & 0xff] ^ (c >>> 8); return (c ^ 0xffffffff) >>> 0; };
const chunk = (ty, d) => { const l = Buffer.alloc(4); l.writeUInt32BE(d.length); const t = Buffer.from(ty); const c = Buffer.alloc(4); c.writeUInt32BE(crc(Buffer.concat([t, d]))); return Buffer.concat([l, t, d, c]); };
const W = 800, H = 450;
{
  const raw = Buffer.alloc((W * 3 + 1) * H);
  let o = 0;
  for (let y = 0; y < H; y++) { raw[o++] = 0; for (let x = 0; x < W; x++) { raw[o++] = 40; raw[o++] = 180; raw[o++] = 120; } }
  const ih = Buffer.alloc(13); ih.writeUInt32BE(W, 0); ih.writeUInt32BE(H, 4); ih[8] = 8; ih[9] = 2;
  await writeFile(PNG, Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk('IHDR', ih), chunk('IDAT', zlib.deflateSync(raw)), chunk('IEND', Buffer.alloc(0))]));
}

// 预置会话
process.env.FINALCHECK_SESSION_STORE = 'sqlite';
process.env.FINALCHECK_SESSIONS_DIR = path.join(project, '.finalcheck', 'sessions');
const sessions = await import(pathToFileURL(path.join(root, 'desktop/src/main/sessions.mjs')).href);
const s = await sessions.newSession('产物失效探针');
await sessions.appendUserMessage(s.id, '生成一张图');
await sessions.appendAssistantMessage(s.id, {
  content: '图好了。', trace: [{ tool: 'present_artifact', args: JSON.stringify({ path: PNG }), result: { path: PNG, title: 'gone-soon.png' } }],
  interrupted: false, error: null
});
sessions.closeAllSessionDatabases();
delete process.env.FINALCHECK_SESSIONS_DIR;
delete process.env.FINALCHECK_SESSION_STORE;

const gateway = createServer((req, res) => {
  req.on('data', () => {});
  req.on('end', () => {
    if (!req.url.includes('/chat/completions')) { res.writeHead(404).end(); return; }
    const c = (content, finish = null) => ({ id: 'x', object: 'chat.completion.chunk', choices: [{ index: 0, delta: content ? { role: 'assistant', content } : {}, finish_reason: finish }] });
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.write(`data: ${JSON.stringify(c('好的。'))}\n\n`);
    res.write(`data: ${JSON.stringify(c('', 'stop'))}\n\n`);
    res.end('data: [DONE]\n\n');
  });
});
await new Promise((r) => gateway.listen(0, '127.0.0.1', r));
await writeFile(path.join(userData, 'config.json'), JSON.stringify({
  providers: [{ id: 'p', name: 'probe', baseUrl: `http://127.0.0.1:${gateway.address().port}/v1`, apiFormat: 'chat-completions', apiKey: 'k', models: [{ id: 'm', contextWindow: 200000 }], enabled: true }],
  activeProviderId: 'p', activeModel: 'm', language: 'zh', theme: 'dark', permissionMode: 'full'
}));
await writeFile(path.join(userData, 'projects.json'), JSON.stringify({ projects: [{ id: 'p-one', name: 'p-one', path: project, createdAt: 0 }], activeProjectId: 'p-one' }));

const packaged = arg('exe', '');
const electronExe = packaged || (await import(pathToFileURL(path.join(root, 'desktop/node_modules/electron/index.js')).href)).default;
const { ELECTRON_RUN_AS_NODE: _n, ...env } = process.env;
const { FINALCHECK_SESSIONS_DIR: _d, FINALCHECK_SESSION_STORE: _s, ...cleanEnv } = env;
const child = spawn(electronExe, [...(packaged ? [] : [path.join(root, 'desktop')]), `--remote-debugging-port=${PORT}`, `--user-data-dir=${userData}`, '--no-first-run'], {
  env: { ...cleanEnv, FINALCHECK_UI_SELFCHECK: '1', FINALCHECK_CONFIG_FILE: path.join(userData, 'config.json'), FINALCHECK_PROJECTS_FILE: path.join(userData, 'projects.json'), FINALCHECK_HOOKS_FILE: path.join(userData, 'hooks.json'), FINALCHECK_DEFAULT_PROJECT: project },
  stdio: 'ignore'
});

let ws = null; let seq = 0; const pending = new Map();
const cdp = (m, p = {}) => new Promise((res, rej) => { const id = ++seq; pending.set(id, { res, rej }); ws.send(JSON.stringify({ id, method: m, params: p })); setTimeout(() => { if (pending.has(id)) { pending.delete(id); rej(new Error('timeout ' + m)); } }, 60000); });
const ev = async (e) => (await cdp('Runtime.evaluate', { expression: e, returnByValue: true, awaitPromise: true }))?.result?.value;
const shot = async (n) => { const r = await cdp('Page.captureScreenshot', { format: 'png' }); await writeFile(path.join(out, n), Buffer.from(r.data, 'base64')); };

const steps = {};
const record = (n, pass, d) => { steps[n] = { pass: !!pass, ...d }; };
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

  // 打开会话 + 点产物 chip
  await ev(`(() => { const rows=[...document.querySelectorAll('[data-sidebar-sort-handle][data-sidebar-sort-id]')];
    const row = rows.find((r) => r.getAttribute('data-sidebar-sort-id') === ${JSON.stringify(s.id)}) || rows[0]; row?.click(); return !!row; })()`);
  let opened = false;
  for (let i = 0; i < 40 && !opened; i++) {
    await sleep(300);
    opened = await ev(`(() => { const b=[...document.querySelectorAll('button')].find((x) => (x.getAttribute('title')||'').replace(/\\\\/g,'/') === ${JSON.stringify(PNG.replace(/\\/g, '/'))}); if(!b) return false; b.click(); return true; })()`);
  }
  let imgOk = false;
  for (let i = 0; i < 30 && !imgOk; i++) { await sleep(300); imgOk = await ev(`(() => { const i=document.querySelector('img[alt="gone-soon.png"]'); return !!(i && i.complete && i.naturalWidth); })()`); }
  await shot('1-image-ok.png');
  record('imageOpensFirst', opened && imgOk, {});

  // 删掉文件 → 点「刷新」→ 应出现错误态 + 两个按钮
  await unlink(PNG);
  await ev(`(() => { const b=[...document.querySelectorAll('button')].find((x) => (x.textContent||'').trim() === '刷新'); b?.click(); return !!b; })()`);
  let errState = null;
  for (let i = 0; i < 40; i++) {
    await sleep(250);
    errState = await ev(`(() => { const box=document.querySelector('[data-testid="artifact-error"]'); if(!box) return null;
      return { text: (box.innerText||'').replace(/\\s+/g,' ').slice(0,200),
        retry: !!document.querySelector('[data-testid="artifact-error-retry"]'),
        close: !!document.querySelector('[data-testid="artifact-error-close"]') }; })()`);
    if (errState) break;
  }
  await shot('2-missing-error.png');
  record('errorStateShown', !!errState, { text: errState?.text || '' });
  record('errorOffersRetryAndClose', !!(errState?.retry && errState?.close), errState || {});
  record('errorExplainsNextStep', /移动|删除|重新生成/.test(String(errState?.text || '')), { text: String(errState?.text || '').slice(0, 120) });

  // 「关闭这个标签」真的关掉 tab
  await ev(`document.querySelector('[data-testid="artifact-error-close"]')?.click()`);
  await sleep(800);
  const afterClose = await ev(`(() => { const box=document.querySelector('[data-testid="artifact-error"]'); return { gone: !box }; })()`);
  await shot('3-tab-closed.png');
  record('closeTabWorks', !!afterClose?.gone, afterClose || {});

  const errs = await ev('window.__errs || []');
  record('noPageErrors', !errs.length, { errs });
} catch (e) {
  error = String(e?.stack || e);
} finally {
  try { child.kill(); } catch { /* 已退出 */ }
  gateway.close();
}

const summary = Object.entries(steps).map(([n, v]) => `${v.pass ? 'PASS' : 'FAIL'} ${n} ${JSON.stringify(v)}`).join('\n');
const passCount = Object.values(steps).filter((v) => v.pass).length;
const total = Object.keys(steps).length;
console.log(summary);
console.log(`\n${passCount}/${total} 通过${error ? `\n探针异常：${error}` : ''}`);
console.log(`截图在 ${out}`);
process.exit(error || passCount !== total ? 1 : 0);
