// 0.37.3：压缩 402 的界面探针（真 Electron + 假网关）。
//
// 假网关对「摘要请求」（最后一条 user 消息以 [压缩上下文] 开头）返回 HTTP 402，普通聊天正常回。
// 手动触发 /compact → 断言界面出现失败行，且文案是英文人话（带供应商/模型/原因/下一步），
// 并确认失败原因不再被单行 truncate 吃掉（0.37.3 起失败态换行显示全文）。截图在输出目录。
//
// 用法：node scripts/probe-compact-402.mjs --root=<仓库> --label=<名> [--port=9399] [--exe=<打包产物>]
import { spawn } from 'node:child_process';
import { mkdir, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';

const arg = (name, fallback) => process.argv.find((a) => a.startsWith(`--${name}=`))?.slice(name.length + 3) ?? fallback;
const here = fileURLToPath(new URL('../', import.meta.url));
const root = path.resolve(arg('root', here));
const label = arg('label', path.basename(root));
const PORT = Number(arg('port', 9399));
const out = path.join(here, '.tmp', 'probe-compact-402', label);
const userData = path.join(out, 'user-data');
const P1 = { id: 'p-one', name: 'one', dir: path.join(out, 'p-one') };
await rm(out, { recursive: true, force: true });
await mkdir(path.join(P1.dir, '.finalcheck', 'sessions'), { recursive: true });
await mkdir(userData, { recursive: true });
const selfCheckRoot = path.join(process.env.TEMP || process.env.TMP || os.tmpdir(), 'fc-ui-selfcheck');
for (const name of ['listeners.json', 'durable-runs.json', 'wakeups.json']) await rm(path.join(selfCheckRoot, name), { force: true }).catch(() => {});

const gateway = createServer((req, res) => {
  let body = '';
  req.on('data', (c) => { body += c; });
  req.on('end', () => {
    if (!req.url.includes('/chat/completions')) { res.writeHead(404).end(); return; }
    let j = {};
    try { j = JSON.parse(body); } catch { /* 非 JSON */ }
    if (!j.stream) {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ id: 'x', object: 'chat.completion', model: 'probe', choices: [{ index: 0, message: { role: 'assistant', content: 'Title' }, finish_reason: 'stop' }], usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } }));
      return;
    }
    const last = (j.messages || [])[j.messages.length - 1] || {};
    const isSummary = String(last.content || '').startsWith('[压缩上下文]');
    if (isSummary) {
      // 摘要请求：网关按额度拒绝（正是真机 402 的形状）
      res.writeHead(402, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: { message: 'insufficient balance', type: 'payment_required' } }));
      return;
    }
    const chunk = (content, finish = null) => ({ id: 'x', object: 'chat.completion.chunk', choices: [{ index: 0, delta: content ? { role: 'assistant', content } : {}, finish_reason: finish }] });
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.write(`data: ${JSON.stringify(chunk('好的。'))}\n\n`);
    res.write(`data: ${JSON.stringify(chunk('', 'stop'))}\n\n`);
    res.end('data: [DONE]\n\n');
  });
});
await new Promise((r) => gateway.listen(0, '127.0.0.1', r));
await writeFile(path.join(userData, 'config.json'), JSON.stringify({
  providers: [{ id: 'p-probe', name: 'opendesignM', baseUrl: `http://127.0.0.1:${gateway.address().port}/v1`, apiFormat: 'chat-completions', apiKey: 'test-key', models: [{ id: 'deepseek-v4.1-flash-eco', contextWindow: 200000 }], enabled: true }],
  activeProviderId: 'p-probe', activeModel: 'deepseek-v4.1-flash-eco', language: 'en', theme: 'dark', permissionMode: 'full'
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
const busy = () => ev(`(document.querySelector('textarea')?.placeholder || '').includes('queue')`);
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
  await sleep(800);
  await ev(`(() => { window.__errs = []; window.addEventListener('error', (e) => window.__errs.push(String(e.message || e.type))); return 1; })()`);

  // 建会话（一条消息），等回合结束
  await setText('hello');
  await sleep(300);
  await enter();
  for (let i = 0; i < 40; i++) { await sleep(500); if (!(await busy())) break; }
  await sleep(500);
  const sid = await ev(`document.querySelector('[data-sidebar-sort-handle][data-sidebar-sort-id]')?.getAttribute('data-sidebar-sort-id') || null`);
  if (!sid) throw new Error('没找到会话 id');
  record('sessionCreated', true, { sid });

  // 手动压缩：输入框里打 /compact（走真实 UI 路径）。注意斜杠菜单会先用 Enter 选中命令，
  // 所以可能要把「选中 → 再发送」按两次；用输入框里还剩什么来判断。
  await setText('/compact');
  await sleep(400);
  await enter();
  await sleep(500);
  const stillTyped = await ev(`document.querySelector('textarea')?.value || ''`);
  if (String(stillTyped).trim().startsWith('/compact')) await enter();
  let text = '';
  let box = {};
  for (let i = 0; i < 60; i++) {
    await sleep(300);
    const info = await ev(`(() => { const el = document.querySelector('[data-testid="compaction-status"][data-phase="failed"]'); if (!el) return null;
      const outer = el.querySelector('[data-testid="compaction-line"] span:nth-child(2)'); const t = outer?.querySelector('span') || outer; if (!t) return null;
      const cs = getComputedStyle(t);
      return { text: (t.textContent || '').trim(), ws: cs.whiteSpace, sw: Math.round(t.scrollWidth), cw: Math.round(t.clientWidth), h: Math.round(t.getBoundingClientRect().height) }; })()`);
    if (info && info.text) { text = info.text; box = info; break; }
  }
  await shot('1-compact-402.png');
  record('uiShowsHumanizedError',
    text.includes('Compaction failed') && text.includes('Balance or plan quota insufficient (HTTP 402)')
      && text.includes('opendesignM / deepseek-v4.1-flash-eco') && text.includes('top up'),
    { text: text.slice(0, 220), stillTyped: String(stillTyped).slice(0, 20) });
  // 0.37.3 之前是单行 truncate（nowrap + overflow 省略），关键后半句会看不见；
  // 现在失败态是 pre-wrap 换行、且横向不溢出。宽窗口下也可能只有一行，所以按「换行规则 + 不截断」判。
  record('errorTextNotTruncated', box.ws === 'pre-wrap' && Number(box.sw) <= Number(box.cw) + 1, box);

  const errs = await ev('window.__errs || []');
  record('noPageErrors', !errs.length, { errs });
} catch (e) {
  error = String(e?.stack || e);
} finally {
  try { child.kill(); } catch { /* 已退出 */ }
  gateway.close();
}

const summary = Object.entries(steps).map(([name, s]) => `${s.pass ? 'PASS' : 'FAIL'} ${name} ${JSON.stringify(s)}`).join('\n');
const passCount = Object.values(steps).filter((s) => s.pass).length;
const total = Object.keys(steps).length;
console.log(summary);
console.log(`\n${passCount}/${total} 通过${error ? `\n探针异常：${error}` : ''}`);
console.log(`截图在 ${out}`);
process.exit(error || passCount !== total ? 1 : 0);
