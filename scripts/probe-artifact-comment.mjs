// 0.38.2：文档点评探针（真 Electron + 真 docx→PDF 预览 + 假网关抓请求）。
//
// 覆盖用户要的链路：点 Word/PPT 产物 → 预览 → 点「点评」→ 在页面上拖框 → 旁边输入要求 → 发送
// → 消息里带 [点评]/文件/页码/区域/附件截图，AI 收到的是「只改这一处」。
// 同时验证「资源管理器」按钮的 IPC 已接好（用敏感路径调用，只验闸门拒绝、不真打开 Explorer）。
//
// 用法：node scripts/probe-artifact-comment.mjs [--exe=<打包产物>]
import { spawn, execFileSync } from 'node:child_process';
import { createServer } from 'node:http';
import { appendFileSync, existsSync, readFileSync, statSync, writeFileSync } from 'node:fs';import { mkdir, rm } from 'node:fs/promises';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';

const arg = (n, d) => process.argv.find((a) => a.startsWith(`--${n}=`))?.slice(n.length + 3) ?? d;
const root = path.resolve(fileURLToPath(new URL('../', import.meta.url)));
const OUT = path.join(root, '.tmp', 'probe-artifact-comment');
const PORT = Number(arg('port', '9431'));
const project = path.join(OUT, 'project');
const userData = path.join(OUT, 'user-data');
const DOCX = path.join(project, 'report.docx');
const REQ_LOG = path.join(OUT, 'requests.jsonl');
await rm(OUT, { recursive: true, force: true });
await mkdir(project, { recursive: true });
await mkdir(userData, { recursive: true });
writeFileSync(REQ_LOG, '');

// ---- 生成一份真 docx（python-docx 已装）----
const pyFile = path.join(OUT, 'make-docx.py');
writeFileSync(pyFile, [
  'from docx import Document',
  'd = Document()',
  "d.add_heading('数据中心机房验收报告', 0)",
  "d.add_paragraph('一、项目概况')",
  "d.add_paragraph('这段文字是要点评的内容：本机房采用 1kW 级 MLCC 电卡制冷单元，全年运行 87600 小时。')",
  "d.add_paragraph('二、核算结果')",
  't = d.add_table(rows=2, cols=2)',
  "t.cell(0, 0).text = '项目'; t.cell(0, 1).text = '数值'",
  "t.cell(1, 0).text = '年耗电'; t.cell(1, 1).text = '待改（这里故意写错）'",
  "d.add_paragraph('三、结论')",
  "d.add_paragraph('以上数据需要复核。')",
  `d.save(r'${DOCX}')`
].join('\n'));
execFileSync(process.env.PYTHON || 'python', [pyFile], { stdio: 'ignore' });
if (!existsSync(DOCX)) { console.error('docx 生成失败'); process.exit(1); }

// ---- 预置会话（write_file 的 trace 让产物 chip 出现）----
process.env.FINALCHECK_SESSION_STORE = 'sqlite';
process.env.FINALCHECK_SESSIONS_DIR = path.join(project, '.finalcheck', 'sessions');
const sessions = await import(pathToFileURL(path.join(root, 'desktop/src/main/sessions.mjs')).href);
const s = await sessions.newSession('文档点评探针');
await sessions.appendUserMessage(s.id, '生成一份验收报告');
await sessions.appendAssistantMessage(s.id, {
  content: '报告写好了，右边可以预览。',
  trace: [{ tool: 'write_file', args: JSON.stringify({ file: DOCX }), result: { path: DOCX, title: 'report.docx', added: 0, removed: 0 } }],
  interrupted: false,
  error: null
});
sessions.closeAllSessionDatabases();
delete process.env.FINALCHECK_SESSIONS_DIR;
delete process.env.FINALCHECK_SESSION_STORE;

// ---- 假网关：把请求体落盘，回一句固定答复 ----
const gateway = createServer((req, res) => {
  let body = '';
  req.on('data', (d) => { body += d; });
  req.on('end', () => {
    if (!req.url.includes('/chat/completions')) { res.writeHead(404).end(); return; }
    appendFileSync(REQ_LOG, body + '\n');
    const chunk = (content, finish = null) => ({ id: 'x', object: 'chat.completion.chunk', choices: [{ index: 0, delta: content ? { role: 'assistant', content } : {}, finish_reason: finish }] });
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.write(`data: ${JSON.stringify(chunk('收到点评，我会只改这一处。'))}\n\n`);
    res.write(`data: ${JSON.stringify(chunk('', 'stop'))}\n\n`);
    res.end('data: [DONE]\n\n');
  });
});
await new Promise((r) => gateway.listen(0, '127.0.0.1', r));
writeFileSync(path.join(userData, 'config.json'), JSON.stringify({
  providers: [{ id: 'p-probe', name: 'probe', baseUrl: `http://127.0.0.1:${gateway.address().port}/v1`, apiFormat: 'chat-completions', apiKey: 'test-key', models: [{ id: 'probe-model', contextWindow: 200000, vision: true }], enabled: true }],
  activeProviderId: 'p-probe', activeModel: 'probe-model', language: 'zh', theme: 'dark', permissionMode: 'full'
}, null, 2));
writeFileSync(path.join(userData, 'projects.json'), JSON.stringify({
  projects: [{ id: 'p-comment', name: 'p-comment', path: project, createdAt: 0 }], activeProjectId: 'p-comment'
}, null, 2));

const packaged = arg('exe', '');
const electronExe = packaged || (await import(pathToFileURL(path.join(root, 'desktop/node_modules/electron/index.js')).href)).default;
const { ELECTRON_RUN_AS_NODE: _n, ...env } = process.env;
const { FINALCHECK_SESSIONS_DIR: _d, FINALCHECK_SESSION_STORE: _s, ...cleanEnv } = env;
const child = spawn(electronExe, [...(packaged ? [] : [path.join(root, 'desktop')]), `--remote-debugging-port=${PORT}`, `--user-data-dir=${userData}`, '--no-first-run'], {
  env: { ...cleanEnv, FINALCHECK_UI_SELFCHECK: '1', FINALCHECK_CONFIG_FILE: path.join(userData, 'config.json'), FINALCHECK_PROJECTS_FILE: path.join(userData, 'projects.json'), FINALCHECK_HOOKS_FILE: path.join(userData, 'hooks.json'), FINALCHECK_DEFAULT_PROJECT: project },
  stdio: 'ignore'
});
const killApp = () => { try { execFileSync('taskkill', ['/PID', String(child.pid), '/T', '/F'], { stdio: 'ignore' }); } catch { /* */ } };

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
  writeFileSync(path.join(OUT, name), Buffer.from(r.data, 'base64'));
};
const steps = {};
const record = (name, pass, detail = {}) => { steps[name] = { pass: !!pass, ...detail }; };

let error = null;
try {
  let page = null;
  for (let i = 0; i < 80 && !page; i++) {
    await sleep(500);
    try { page = (await (await fetch(`http://127.0.0.1:${PORT}/json/list`)).json()).find((t) => t.type === 'page' && !String(t.url).startsWith('devtools')); } catch { /* 等 */ }
  }
  if (!page) throw new Error('CDP 没起来');
  ws = new WebSocket(page.webSocketDebuggerUrl);
  await new Promise((res, rej) => { ws.onopen = res; ws.onerror = () => rej(new Error('ws')); });
  ws.onmessage = (m) => { const msg = JSON.parse(m.data); const p = pending.get(msg.id); if (!p) return; pending.delete(msg.id); msg.error ? p.rej(new Error(JSON.stringify(msg.error))) : p.res(msg.result); };
  for (let i = 0; i < 120; i++) { if (await ev("!!document.querySelector('textarea')").catch(() => false)) break; await sleep(500); }
  await sleep(1000);

  // 打开预置会话
  await ev(`(() => { const rows=[...document.querySelectorAll('[data-sidebar-sort-handle][data-sidebar-sort-id]')];
    const row = rows.find((r) => r.getAttribute('data-sidebar-sort-id') === ${JSON.stringify(s.id)}) || rows[0];
    row?.click(); return !!row; })()`);
  // 点 docx 产物 chip
  let chip = false;
  for (let i = 0; i < 40 && !chip; i++) {
    await sleep(300);
    chip = await ev(`(() => { const norm=(x)=>String(x||'').replace(/\\\\/g,'/');
      const b=[...document.querySelectorAll('button')].find((x) => norm(x.getAttribute('title')) === ${JSON.stringify(DOCX.replace(/\\/g, '/'))});
      if (!b) return false; b.click(); return true; })()`);
  }
  record('artifactChipOpened', chip);
  if (!chip) throw new Error('没有找到 docx 产物 chip');

  // 等转换 + 预览 + 点评按钮
  let ready = false;
  for (let i = 0; i < 180 && !ready; i++) {
    await sleep(500);
    ready = await ev(`(() => {
      const btn = document.querySelector('[data-testid="artifact-comment-toggle"]');
      const c = document.querySelector('[data-browser-box]') ? null : [...document.querySelectorAll('canvas')].find((x) => x.width > 200 && x.clientWidth > 200);
      return !!btn && !!c; })()`);
  }
  record('docxPreviewReady', ready);
  if (!ready) throw new Error('docx 预览没有出来（LibreOffice 转换失败？）');
  const rect = await ev(`(() => { const c=[...document.querySelectorAll('canvas')].find((x) => x.width > 200 && x.clientWidth > 200); const r=c.getBoundingClientRect(); return { x:r.left, y:r.top, w:r.width, h:r.height }; })()`);
  record('canvasRect', !!rect, rect || {});

  // 进入点评
  await ev(`document.querySelector('[data-testid="artifact-comment-toggle"]').click()`);
  await sleep(500);

  const dragBox = async (dy1, dy2) => {
    const x1 = Math.round(rect.x + Math.min(60, rect.w * 0.1));
    const y1 = Math.round(rect.y + dy1);
    const x2 = Math.round(rect.x + Math.min(rect.w - 30, 420));
    const y2 = Math.round(rect.y + dy2);
    await cdp('Input.dispatchMouseEvent', { type: 'mousePressed', x: x1, y: y1, button: 'left', clickCount: 1 });
    for (let k = 1; k <= 6; k++) {
      await cdp('Input.dispatchMouseEvent', { type: 'mouseMoved', x: Math.round(x1 + ((x2 - x1) * k) / 6), y: Math.round(y1 + ((y2 - y1) * k) / 6), button: 'left' });
      await sleep(40);
    }
    await cdp('Input.dispatchMouseEvent', { type: 'mouseReleased', x: x2, y: y2, button: 'left', clickCount: 1 });
    let ok = false;
    for (let i = 0; i < 30 && !ok; i++) {
      await sleep(200);
      ok = await ev(`!!document.querySelector('[data-testid="region-comment-popover"]')`);
    }
    return ok;
  };
  const typeAndAdd = async (value) => {
    const taRect = await ev(`(() => { const ta=document.querySelector('[data-testid="region-comment-input"]'); if(!ta) return null; const r=ta.getBoundingClientRect(); ta.focus(); return { x:r.left, y:r.top }; })()`);
    if (!taRect) return false;
    await cdp('Input.dispatchMouseEvent', { type: 'mousePressed', x: Math.round(taRect.x + 20), y: Math.round(taRect.y + 12), button: 'left', clickCount: 1 });
    await cdp('Input.dispatchMouseEvent', { type: 'mouseReleased', x: Math.round(taRect.x + 20), y: Math.round(taRect.y + 12), button: 'left', clickCount: 1 });
    await cdp('Input.insertText', { text: value });
    await sleep(250);
    const typed = await ev(`document.querySelector('[data-testid="region-comment-input"]')?.value || ''`);
    if (typed !== value) return false;
    await ev(`document.querySelector('[data-testid="region-comment-send"]')?.click()`);
    await sleep(500);
    return true;
  };
  const chipCount = () => ev(`document.querySelectorAll('[data-testid="composer-comment-chip"]').length`);

  // 第 1 条点评
  const c1 = '这一行数字写错了，改成 12.5%';
  const firstBox = await dragBox(120, 230);
  record('regionSelected', firstBox);
  if (!firstBox) throw new Error('拖框后没有出现输入框');
  await shot('comment-mode.png');
  record('comment1Added', await typeAndAdd(c1));
  let chips = 0;
  for (let i = 0; i < 40 && chips < 1; i++) { await sleep(250); chips = await chipCount(); }
  record('chip1', chips === 1, { chips });

  // 第 2 条点评（点评模式保持开启，直接拖第二个框）
  const c2 = '标题也要改短一点';
  const secondBox = await dragBox(300, 420);
  record('regionSelected2', secondBox);
  if (!secondBox) throw new Error('第二次拖框没有出现输入框');
  record('comment2Added', await typeAndAdd(c2));
  for (let i = 0; i < 40 && chips < 2; i++) { await sleep(250); chips = await chipCount(); }
  record('chipsAccumulated', chips === 2, { chips });
  await shot('comment-accumulated.png');

  // 删掉第 1 条
  await ev(`document.querySelectorAll('[data-testid="composer-comment-remove"]')[0]?.click()`);
  await sleep(500);
  chips = await chipCount();
  record('chipRemoved', chips === 1, { chips });

  // 主输入框补一句正文，然后从主输入框统一发送
  const mainText = '最后再整体检查一遍';
  const mainTa = await ev(`(() => { const ta=document.querySelector('textarea'); if(!ta) return null; const r=ta.getBoundingClientRect(); ta.focus(); return { x:r.left, y:r.top }; })()`);
  if (!mainTa) throw new Error('没有找到主输入框');
  await cdp('Input.dispatchMouseEvent', { type: 'mousePressed', x: Math.round(mainTa.x + 20), y: Math.round(mainTa.y + 12), button: 'left', clickCount: 1 });
  await cdp('Input.dispatchMouseEvent', { type: 'mouseReleased', x: Math.round(mainTa.x + 20), y: Math.round(mainTa.y + 12), button: 'left', clickCount: 1 });
  await cdp('Input.insertText', { text: mainText });
  await sleep(300);
  const sendDisabled = await ev(`document.querySelector('[data-testid="composer-send"]')?.disabled`);
  record('composerSendEnabled', sendDisabled === false, { sendDisabled });
  await ev(`document.querySelector('[data-testid="composer-send"]')?.click()`);
  await sleep(800);
  await shot('comment-combined-sent.png');

  // 等网关收到带 [点评] 的请求
  let req = null;
  for (let i = 0; i < 60 && !req; i++) {
    await sleep(500);
    const lines = readFileSync(REQ_LOG, 'utf8').split('\n').filter(Boolean);
    for (const line of lines) {
      try {
        const j = JSON.parse(line);
        const msgs = Array.isArray(j.messages) ? j.messages : [];
        const asText = (m) => (typeof m?.content === 'string' ? m.content
          : Array.isArray(m?.content) ? m.content.map((p) => (typeof p === 'string' ? p : String(p?.text || ''))).join('\n') : '');
        const hit = msgs.map(asText).find((c) => c.includes('[点评]'));
        if (hit) { req = { body: j, text: hit }; break; }
      } catch { /* 半行 */ }
    }
  }
  record('requestCaptured', !!req);
  if (!req) throw new Error('网关没收到点评消息');
  const textOf = req.text;
  record('hasFileAndPage', textOf.includes('report.docx') && textOf.includes('第 1 页') && /区域 x=\d+/.test(textOf), { head: textOf.slice(0, 200) });
  record('hasSecondComment', textOf.includes(c2));
  record('hasTypedBody', textOf.includes(mainText));
  record('removedCommentGone', !textOf.includes('12.5%'), { text: textOf.slice(0, 300) });
  const m = /位置截图：(.+?)（已作为附件/.exec(textOf);
  const attach = m ? m[1].trim() : '';
  const attachOk = !!attach && existsSync(attach) && statSync(attach).size > 1024;
  record('attachmentSaved', attachOk, { attach, size: attach && existsSync(attach) ? statSync(attach).size : 0 });
  await shot('comment-sent.png');

  // 资源管理器按钮：敏感路径应被闸门拒绝（不真的打开 Explorer）
  const reveal = await ev(`window.finalcheck.artifactReveal(${JSON.stringify(path.join(process.env.APPDATA || '', 'FinalCheck', 'config.json').replace(/\\/g, '/'))})`);
  record('revealGuarded', !!reveal && reveal.ok === false, reveal || {});
} catch (e) {
  error = String(e?.stack || e);
  try { await shot('error.png'); } catch { /* */ }
} finally {
  killApp();
  try { gateway.close(); } catch { /* */ }
}
const pass = Object.values(steps).every((x) => x.pass !== false);
writeFileSync(path.join(OUT, 'result.json'), JSON.stringify({ pass: pass && !error, error, steps }, null, 2));
console.log(JSON.stringify({ pass: pass && !error, error, steps }, null, 2));
process.exit(pass && !error ? 0 : 1);
