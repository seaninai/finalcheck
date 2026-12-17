// 0.38.2：网页点评探针（真 Electron + 真 WebContentsView + 真页面点击 + 假网关抓请求）。
//
// 链路：打开内嵌网页 → 点「点评」→ 页面进入点选模式（悬停高亮）→ 点一个元素
// → 主进程返回元素信息 + 整页截图 + 元素截图 → 原生视图藏起、截图冻结显示，框选 + 输入框
// → 发送 → 消息里带 [点评] 页面/元素选择器/截图路径，AI 收到的是「只改这个元素」。
//
// 用法：node scripts/probe-browser-comment.mjs [--exe=<打包产物>]
import { spawn, execFileSync } from 'node:child_process';
import { createServer } from 'node:http';
import { appendFileSync, existsSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { mkdir, rm } from 'node:fs/promises';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';

const arg = (n, d) => process.argv.find((a) => a.startsWith(`--${n}=`))?.slice(n.length + 3) ?? d;
const root = path.resolve(fileURLToPath(new URL('../', import.meta.url)));
const OUT = path.join(root, '.tmp', 'probe-browser-comment');
const PORT = Number(arg('port', '9441'));
const project = path.join(OUT, 'project');
const userData = path.join(OUT, 'user-data');
const REQ_LOG = path.join(OUT, 'requests.jsonl');
await rm(OUT, { recursive: true, force: true });
await mkdir(project, { recursive: true });
await mkdir(userData, { recursive: true });
writeFileSync(REQ_LOG, '');

const PAGE = `<!doctype html><html><head><meta charset="utf-8"><title>店铺首页</title>
<style>body{font-family:system-ui,sans-serif;padding:28px;background:#faf7ef;color:#222}
h1{font-size:28px}.card{background:#fff;border:1px solid #e6dfcf;border-radius:14px;padding:18px;margin-top:18px;max-width:420px}
#target-btn{background:#c9a227;color:#111;border:0;border-radius:10px;padding:12px 22px;font-size:17px;margin-top:12px}
</style></head><body><h1>店铺首页</h1>
<div class="card"><h2>今日推荐</h2><p id="copy">这段文案太长了，需要缩短到一行。</p>
<button id="target-btn">立即购买</button></div></body></html>`;
const site = createServer((req, res) => { res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }); res.end(PAGE); });
await new Promise((r) => site.listen(0, '127.0.0.1', r));
const PAGE_URL = `http://127.0.0.1:${site.address().port}/shop`;

// ---- 预置会话 ----
process.env.FINALCHECK_SESSION_STORE = 'sqlite';
process.env.FINALCHECK_SESSIONS_DIR = path.join(project, '.finalcheck', 'sessions');
const sessions = await import(pathToFileURL(path.join(root, 'desktop/src/main/sessions.mjs')).href);
const s = await sessions.newSession('网页点评探针');
await sessions.appendUserMessage(s.id, '看看这个页面');
await sessions.appendAssistantMessage(s.id, { content: '页面已经在右栏打开了。', trace: [], interrupted: false, error: null });
sessions.closeAllSessionDatabases();
delete process.env.FINALCHECK_SESSIONS_DIR;
delete process.env.FINALCHECK_SESSION_STORE;

// ---- 假网关 ----
const gateway = createServer((req, res) => {
  let body = '';
  req.on('data', (d) => { body += d; });
  req.on('end', () => {
    if (!req.url.includes('/chat/completions')) { res.writeHead(404).end(); return; }
    appendFileSync(REQ_LOG, body + '\n');
    const chunk = (content, finish = null) => ({ id: 'x', object: 'chat.completion.chunk', choices: [{ index: 0, delta: content ? { role: 'assistant', content } : {}, finish_reason: finish }] });
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.write(`data: ${JSON.stringify(chunk('收到网页点评，我会只改这个元素。'))}\n\n`);
    res.write(`data: ${JSON.stringify(chunk('', 'stop'))}\n\n`);
    res.end('data: [DONE]\n\n');
  });
});
await new Promise((r) => gateway.listen(0, '127.0.0.1', r));
writeFileSync(path.join(userData, 'config.json'), JSON.stringify({
  providers: [{ id: 'p-probe', name: 'probe', baseUrl: `http://127.0.0.1:${gateway.address().port}/v1`, apiFormat: 'chat-completions', apiKey: 'test-key', models: [{ id: 'probe-model', contextWindow: 200000, vision: true }], enabled: true }],
  activeProviderId: 'p-probe', activeModel: 'probe-model', language: 'zh', theme: 'dark', permissionMode: 'full'
}, null, 2));
writeFileSync(path.join(userData, 'projects.json'), JSON.stringify({ projects: [{ id: 'p-bc', name: 'p-bc', path: project, createdAt: 0 }], activeProjectId: 'p-bc' }, null, 2));

const packaged = arg('exe', '');
const electronExe = packaged || (await import(pathToFileURL(path.join(root, 'desktop/node_modules/electron/index.js')).href)).default;
const { ELECTRON_RUN_AS_NODE: _n, ...env } = process.env;
const { FINALCHECK_SESSIONS_DIR: _d, FINALCHECK_SESSION_STORE: _s, ...cleanEnv } = env;
const child = spawn(electronExe, [...(packaged ? [] : [path.join(root, 'desktop')]), `--remote-debugging-port=${PORT}`, `--user-data-dir=${userData}`, '--no-first-run'], {
  env: { ...cleanEnv, FINALCHECK_UI_SELFCHECK: '1', FINALCHECK_DEBUG_FREEZE: path.join(OUT, 'freeze.log'), FINALCHECK_CONFIG_FILE: path.join(userData, 'config.json'), FINALCHECK_PROJECTS_FILE: path.join(userData, 'projects.json'), FINALCHECK_HOOKS_FILE: path.join(userData, 'hooks.json'), FINALCHECK_DEFAULT_PROJECT: project },
  stdio: 'ignore'
});
const killApp = () => { try { execFileSync('taskkill', ['/PID', String(child.pid), '/T', '/F'], { stdio: 'ignore' }); } catch { /* */ } };

const pool = new Map();
async function connect(wsUrl) {
  const ws = new WebSocket(wsUrl);
  await new Promise((res, rej) => { ws.onopen = res; ws.onerror = () => rej(new Error('ws')); });
  let seq = 0; const pending = new Map();
  ws.onmessage = (m) => { const msg = JSON.parse(m.data); const p = pending.get(msg.id); if (!p) return; pending.delete(msg.id); msg.error ? p.rej(new Error(JSON.stringify(msg.error))) : p.res(msg.result); };
  const cdp = (method, params = {}) => new Promise((res, rej) => {
    const id = ++seq; pending.set(id, { res, rej }); ws.send(JSON.stringify({ id, method, params }));
    setTimeout(() => { if (pending.has(id)) { pending.delete(id); rej(new Error('timeout ' + method)); } }, 60000);
  });
  return { ws, cdp, ev: async (expression) => (await cdp('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true }))?.result?.value };
}

const steps = {};
const record = (name, pass, detail = {}) => { steps[name] = { pass: !!pass, ...detail }; };
let error = null;
try {
  let mainPage = null;
  for (let i = 0; i < 80 && !mainPage; i++) {
    await sleep(500);
    try { mainPage = (await (await fetch(`http://127.0.0.1:${PORT}/json/list`)).json()).find((t) => t.type === 'page' && String(t.url).includes('index.html')); } catch { /* 等 */ }
  }
  if (!mainPage) throw new Error('CDP 没起来');
  const main = await connect(mainPage.webSocketDebuggerUrl);
  pool.set('main', main);
  for (let i = 0; i < 120; i++) { if (await main.ev("!!document.querySelector('textarea')").catch(() => false)) break; await sleep(500); }
  await sleep(800);

  // 打开会话 + 让 app 打开内嵌浏览器
  await main.ev(`(() => { const rows=[...document.querySelectorAll('[data-sidebar-sort-handle][data-sidebar-sort-id]')];
    const row = rows.find((r) => r.getAttribute('data-sidebar-sort-id') === ${JSON.stringify(s.id)}) || rows[0]; row?.click(); return !!row; })()`);
  let sessionOpen = false;
  for (let i = 0; i < 40 && !sessionOpen; i++) {
    await sleep(300);
    sessionOpen = await main.ev(`document.body.innerText.includes('页面已经在右栏打开了')`);
  }
  record('sessionOpen', sessionOpen);
  if (!sessionOpen) {
    // 再点一次（侧栏可能刚渲染完）
    await main.ev(`(() => { const rows=[...document.querySelectorAll('[data-sidebar-sort-handle][data-sidebar-sort-id]')]; rows[0]?.click(); return true; })()`);
    await sleep(1200);
  }
  // 在调 browserGoto 之前挂一个监听，确认真实事件有没有到渲染层（以及带的是哪个 sessionId）
  await main.ev(`window.__railOpen=null; if(!window.__railOpenSub){ window.__railOpenSub=window.finalcheck.onBrowserRailOpen((p)=>{ window.__railOpen=p; }); } 1`);
  const opened = await main.ev(`window.finalcheck.browserGoto(${JSON.stringify(PAGE_URL)}, undefined, ${JSON.stringify(s.id)})`);
  record('browserOpened', !!opened && opened.ok !== false, opened || {});
  if (!opened || opened.ok === false) throw new Error('浏览器打开失败：' + JSON.stringify(opened));
  await sleep(1200);
  const railOpen = await main.ev(`window.__railOpen || null`);
  record('railOpenEvent', !!railOpen, railOpen || {});
  // 右栏可能是折叠的：等它挂载出来再点展开
  for (let i = 0; i < 20; i++) {
    const clickedExpand = await main.ev(`(() => { const b=document.querySelector('[data-rail-toggle="expand"]'); if(b){ b.click(); return true; } return false; })()`);
    if (clickedExpand) break;
    await sleep(300);
  }
  await sleep(800);

  let boxReady = false;
  for (let i = 0; i < 120 && !boxReady; i++) {
    await sleep(500);
    boxReady = await main.ev(`(() => { const b=document.querySelector('[data-browser-box]'); if(!b) return false; const r=b.getBoundingClientRect(); return r.width>200 && r.height>200; })()`);
  }
  record('browserBoxVisible', boxReady);
  if (!boxReady) {
    const diag = await main.ev(`(() => ({
      rail: !!document.querySelector('[data-panel-mode="rail"]'),
      kind: document.querySelector('[data-rail-body]')?.getAttribute('data-rail-active-kind') || '',
      tabs: [...document.querySelectorAll('[data-rail-tab]')].map((x) => x.textContent),
      collapsed: document.querySelector('[data-rail]')?.getAttribute('data-rail') || '',
      expandBtn: !!document.querySelector('[data-rail-toggle="expand"]'),
      box: !!document.querySelector('[data-browser-box]'),
      boxRect: (() => { const b=document.querySelector('[data-browser-box]'); if(!b) return null; const r=b.getBoundingClientRect(); return { w:r.width, h:r.height }; })()
    }))()`);
    console.log('DIAG', JSON.stringify(diag));
    await main.cdp('Page.captureScreenshot', { format: 'png' }).then((r) => writeFileSync(path.join(OUT, 'no-browser.png'), Buffer.from(r.data, 'base64'))).catch(() => {});
    throw new Error('浏览器面板没有出现');
  }

  // 找到内嵌页面的 CDP target（WebContentsView 是独立 webContents）
  let viewTarget = null;
  for (let i = 0; i < 40 && !viewTarget; i++) {
    await sleep(500);
    try {
      const list = await (await fetch(`http://127.0.0.1:${PORT}/json/list`)).json();
      viewTarget = list.find((t) => t.type === 'page' && String(t.url).includes('/shop'));
    } catch { /* 等 */ }
  }
  record('viewTargetFound', !!viewTarget, viewTarget ? { url: viewTarget.url } : {});
  if (!viewTarget) throw new Error('找不到内嵌页面的 CDP target');
  const view = await connect(viewTarget.webSocketDebuggerUrl);
  pool.set('view', view);
  for (let i = 0; i < 60; i++) { if (await view.ev("!!document.querySelector('#target-btn')").catch(() => false)) break; await sleep(500); }

  // 首屏视口必须等于原生视图尺寸（按页面 zoom 换算）：0.38.3 的「第一次只画上半页」回归
  const hostInfo0 = await main.ev(`window.finalcheck.browserTabs(${JSON.stringify(s.id)})`);
  const vp0 = await view.ev(`({ w: innerWidth, h: innerHeight })`);
  const zoom0 = hostInfo0?.hostRect?.width ? hostInfo0.hostRect.width / vp0.w : 1;
  const expectedH0 = hostInfo0?.hostRect?.height ? hostInfo0.hostRect.height / zoom0 : 0;
  record('viewportFillsView', !!expectedH0 && Math.abs(vp0.h - expectedH0) < 40, { vp0, hostRect: hostInfo0?.hostRect, zoom: zoom0, expectedH: Math.round(expectedH0) });

  // 进入点评（点 app 工具条上的按钮）
  const clicked = await main.ev(`(() => { const b=document.querySelector('[data-browser-comment]'); if(!b || b.disabled) return false; b.click(); return true; })()`);
  record('commentButtonClicked', clicked);
  let pickerReady = false;
  for (let i = 0; i < 40 && !pickerReady; i++) {
    await sleep(300);
    pickerReady = await view.ev("!!document.getElementById('__fc_pick_style')").catch(() => false);
  }
  record('pickerActive', pickerReady, {});
  await sleep(300);

  // 在内嵌页面上点 #target-btn（真实鼠标事件，走 picker 的 click 捕获）
  const br = await view.ev(`(() => { const r=document.querySelector('#target-btn').getBoundingClientRect(); return { x:r.left+r.width/2, y:r.top+r.height/2 }; })()`);
  await view.cdp('Input.dispatchMouseEvent', { type: 'mouseMoved', x: Math.round(br.x), y: Math.round(br.y) });
  await sleep(200);
  await view.cdp('Input.dispatchMouseEvent', { type: 'mousePressed', x: Math.round(br.x), y: Math.round(br.y), button: 'left', clickCount: 1 });
  await view.cdp('Input.dispatchMouseEvent', { type: 'mouseReleased', x: Math.round(br.x), y: Math.round(br.y), button: 'left', clickCount: 1 });

  let frozen = false;
  for (let i = 0; i < 60 && !frozen; i++) {
    await sleep(300);
    frozen = await main.ev(`!!document.querySelector('[data-testid="browser-pick-frozen"]')`);
  }
  record('frozenScreenshotShown', frozen);
  if (!frozen) throw new Error('选中元素后没有出现冻结截图');
  const selector = await main.ev(`document.querySelector('[data-testid="browser-pick-frozen"] .font-mono')?.textContent || ''`);
  record('selectorShown', /target-btn/.test(selector), { selector });
  await main.cdp('Page.captureScreenshot', { format: 'png' }).then((r) => writeFileSync(path.join(OUT, 'browser-comment.png'), Buffer.from(r.data, 'base64')));

  // 输入并发送
  const text = '这个按钮颜色不对，改成品牌金';
  const taRect = await main.ev(`(() => { const ta=document.querySelector('[data-testid="browser-pick-input"]'); if(!ta) return null; const r=ta.getBoundingClientRect(); ta.focus(); return { x:r.left, y:r.top, w:r.width, h:r.height }; })()`);
  record('inputFound', !!taRect, taRect || {});
  if (!taRect) throw new Error('没有找到网页点评输入框');
  await main.cdp('Input.dispatchMouseEvent', { type: 'mousePressed', x: Math.round(taRect.x + 20), y: Math.round(taRect.y + 12), button: 'left', clickCount: 1 });
  await main.cdp('Input.dispatchMouseEvent', { type: 'mouseReleased', x: Math.round(taRect.x + 20), y: Math.round(taRect.y + 12), button: 'left', clickCount: 1 });
  await main.cdp('Input.insertText', { text });
  await sleep(300);
  const typed = await main.ev(`document.querySelector('[data-testid="browser-pick-input"]')?.value || ''`);
  record('commentTyped', typed === text, { typed });
  // 加入对话（不是立即发送）：应出现输入框上方的点评 chip，冻结页恢复
  await main.ev(`document.querySelector('[data-testid="browser-pick-send"]')?.click()`);
  let chips = 0;
  for (let i = 0; i < 40 && chips < 1; i++) {
    await sleep(250);
    chips = await main.ev(`document.querySelectorAll('[data-testid="composer-comment-chip"]').length`);
  }
  record('commentChipAdded', chips === 1, { chips });
  record('frozenClosed', !(await main.ev(`!!document.querySelector('[data-testid="browser-pick-frozen"]')`)));
  await main.cdp('Page.captureScreenshot', { format: 'png' }).then((r) => writeFileSync(path.join(OUT, 'browser-comment-added.png'), Buffer.from(r.data, 'base64')));

  // 主输入框补正文，再从主输入框统一发送
  const body = '顺便把卡片也加宽一点';
  const mainTa = await main.ev(`(() => { const ta=document.querySelector('textarea'); if(!ta) return null; const r=ta.getBoundingClientRect(); ta.focus(); return { x:r.left, y:r.top }; })()`);
  if (!mainTa) throw new Error('没有找到主输入框');
  await main.cdp('Input.dispatchMouseEvent', { type: 'mousePressed', x: Math.round(mainTa.x + 20), y: Math.round(mainTa.y + 12), button: 'left', clickCount: 1 });
  await main.cdp('Input.dispatchMouseEvent', { type: 'mouseReleased', x: Math.round(mainTa.x + 20), y: Math.round(mainTa.y + 12), button: 'left', clickCount: 1 });
  await main.cdp('Input.insertText', { text: body });
  await sleep(300);
  record('composerSendEnabled', (await main.ev(`document.querySelector('[data-testid="composer-send"]')?.disabled`)) === false);
  await main.ev(`document.querySelector('[data-testid="composer-send"]')?.click()`);
  await sleep(1000);
  await main.cdp('Page.captureScreenshot', { format: 'png' }).then((r) => writeFileSync(path.join(OUT, 'browser-comment-sent.png'), Buffer.from(r.data, 'base64')));

  let reqText = null;
  for (let i = 0; i < 60 && !reqText; i++) {
    await sleep(500);
    const lines = readFileSync(REQ_LOG, 'utf8').split('\n').filter(Boolean);
    for (const line of lines) {
      try {
        const j = JSON.parse(line);
        const asText = (m) => (typeof m?.content === 'string' ? m.content : Array.isArray(m?.content) ? m.content.map((p) => String(p?.text || '')).join('\n') : '');
        const hit = (j.messages || []).map(asText).find((c) => c.includes('[点评]'));
        if (hit) { reqText = hit; break; }
      } catch { /* 半行 */ }
    }
  }
  record('requestCaptured', !!reqText);
  if (!reqText) throw new Error('网关没收到网页点评消息');
  record('hasPageAndSelector', reqText.includes(PAGE_URL) && reqText.includes('#target-btn'), { head: reqText.slice(0, 220) });
  record('hasComment', reqText.includes(text));
  record('hasTypedBody', reqText.includes(body));
  const m = /位置截图：(.+?)（已作为附件/.exec(reqText);
  const attach = m ? m[1].trim() : '';
  record('attachmentSaved', !!attach && existsSync(attach) && statSync(attach).size > 200, { attach, size: attach && existsSync(attach) ? statSync(attach).size : 0 });
} catch (e) {
  error = String(e?.stack || e);
} finally {
  killApp();
  try { gateway.close(); } catch { /* */ }
  try { site.close(); } catch { /* */ }
}
const pass = Object.values(steps).every((x) => x.pass !== false);
writeFileSync(path.join(OUT, 'result.json'), JSON.stringify({ pass: pass && !error, error, steps }, null, 2));
console.log(JSON.stringify({ pass: pass && !error, error, steps }, null, 2));
process.exit(pass && !error ? 0 : 1);
