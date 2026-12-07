// 0.37.0 监听器：真 Electron 端到端探针。
//
// 验证的是「整条链路真的会动」——不是单测里的假来源、假投递：
//   界面输入 /watch run → IPC → 调度器（真命令、真定时）→ 发现新输出 → 持久任务队列 →
//   无人值守回合（假网关收到带【监听器】的请求）→ 会话里出现来源标识的消息 + AI 汇报。
// 顺带验证：事件正文里的 @ 引用不会被当成用户的 @ 文件 / @ 会话去展开（这是外部内容的注入面），
// 右栏「后台任务」里能看到监听器、能暂停 / 继续 / 删除。
//
// 用法：node scripts/probe-listeners.mjs --root=<仓库> --label=<名> [--port=9388] [--exe=<打包产物 FinalCheck.exe>]
import { spawn } from 'node:child_process';
import { mkdir, rm, writeFile, appendFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';

const arg = (name, fallback) => process.argv.find((a) => a.startsWith(`--${name}=`))?.slice(name.length + 3) ?? fallback;
const here = fileURLToPath(new URL('../', import.meta.url));
const root = path.resolve(arg('root', here));
const label = arg('label', path.basename(root));
const PORT = Number(arg('port', 9388));
// 可选：用真实 GitHub 仓库验一次 /watch issues（只做基线检查，不发任何请求改仓库内容）。
// 不传就跳过这一步（离线 / 不想用掉额度时）。
const githubRepo = arg('github-repo', '');
const out = path.join(here, '.tmp', 'probe-listeners', label);
const userData = path.join(out, 'user-data');
const P1 = { id: 'p-one', name: 'one', dir: path.join(out, 'p-one') };
await rm(out, { recursive: true, force: true });
await mkdir(path.join(P1.dir, '.finalcheck', 'sessions'), { recursive: true });
await mkdir(userData, { recursive: true });
// 自检模式下主进程把数据根固定到 %TEMP%/fc-ui-selfcheck（所有自检探针共用）：清掉上次留下的
// 监听器 / 持久任务 / 定时唤醒，否则上一个探针的残留会在这次启动时到期、混进结果。
const selfCheckRoot = path.join(process.env.TEMP || process.env.TMP || os.tmpdir(), 'fc-ui-selfcheck');
for (const name of ['listeners.json', 'durable-runs.json', 'wakeups.json']) {
  await rm(path.join(selfCheckRoot, name), { force: true }).catch(() => {});
}
const feedFile = path.join(P1.dir, 'feed.txt');
await writeFile(feedFile, 'alpha\nbeta\n');

// 假网关：普通回合回「好的。」；收到监听器事件的回合回一句能认出来的话，并把请求体记下来
const requests = [];
const gateway = createServer((req, res) => {
  let body = '';
  req.on('data', (c) => { body += c; });
  req.on('end', () => {
    if (!req.url.includes('/chat/completions')) { res.writeHead(404).end(); return; }
    let j = {};
    try { j = JSON.parse(body); } catch { /* 非 JSON */ }
    const isListener = body.includes('【监听器】');
    if (isListener) requests.push(body);
    if (!j.stream) {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ id: 'x', object: 'chat.completion', model: 'probe', choices: [{ index: 0, message: { role: 'assistant', content: '标题' }, finish_reason: 'stop' }], usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } }));
      return;
    }
    const chunk = (content, finish = null) => ({ id: 'x', object: 'chat.completion.chunk', created: 0, model: 'probe', choices: [{ index: 0, delta: content ? { role: 'assistant', content } : {}, finish_reason: finish }] });
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.write(`data: ${JSON.stringify(chunk(isListener ? '收到监听器的新内容：gamma 这一条是新的。' : '好的。'))}\n\n`);
    res.write(`data: ${JSON.stringify(chunk('', 'stop'))}\n\n`);
    res.end('data: [DONE]\n\n');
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
const autoCards = () => ev(`[...document.querySelectorAll('[data-testid="auto-message"]')].map((el) => ({ kind: el.dataset.autoKind, hasGamma: (el.textContent || '').includes('gamma'), text: (el.textContent || '').slice(0, 160) }))`);
const waitIdle = async () => { let idle = 0; for (let i = 0; i < 80; i++) { await sleep(300); idle = (await ev(`(document.querySelector('textarea')?.placeholder || '').includes('排队')`)) ? 0 : idle + 1; if (idle >= 5) return; } };
const shot = async (name) => {
  const r = await cdp('Page.captureScreenshot', { format: 'png' });
  await writeFile(path.join(out, name), Buffer.from(r.data, 'base64'));
};
const realClick = async (r) => {
  for (const type of ['mouseMoved', 'mousePressed', 'mouseReleased']) {
    await cdp('Input.dispatchMouseEvent', { type, x: r.x, y: r.y, button: 'left', clickCount: type === 'mouseMoved' ? 0 : 1, pointerType: 'mouse' });
  }
};
const center = (selector, offsetX = 0) => ev(`(() => { const el = document.querySelector(${JSON.stringify(selector)}); if (!el) return null;
  el.scrollIntoView({ block: 'center' }); const b = el.getBoundingClientRect(); return { x: b.left + ${offsetX} || b.left + b.width / 2, y: b.top + b.height / 2 }; })()`);
const clickSel = async (selector) => {
  const r = await center(selector);
  if (!r) throw new Error(`找不到元素：${selector}`);
  await realClick(r);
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

  // ① 建会话（和用户一样走界面）
  await setText('你好');
  await sleep(200); await enter(); await sleep(800); await waitIdle(); await sleep(500);
  const before = await ev(`document.querySelectorAll('[data-midx]').length`);

  // ② /watch run：命令监听器（真命令 cat feed.txt，间隔 1 分钟＝最小值）
  await setText('/watch run 1m -- cat feed.txt');
  await sleep(300);
  await enter();
  await sleep(1500);
  const watchNotice = await ev(`[...document.querySelectorAll('*')].map((x) => x.textContent || '').find((s) => s.startsWith('👂 已开始监听')) || null`);
  const listenerCount = await ev(`(async () => window.finalcheck?.listeners ? (await window.finalcheck.listeners.list()).items.length : null)()`);
  record('createCommandListener',
    !!watchNotice && String(watchNotice).includes('每 1 分钟') && listenerCount === 1,
    { notice: String(watchNotice || '').slice(0, 160), listenerCount });
  await shot('1-listener-created.png');

  // ③ 右栏「后台任务」里能看到它
  await clickSel('[data-testid="rail-open"]');
  await sleep(1200);
  await clickSel('[data-testid="rail-launch-tasks"]');
  await sleep(1200);
  const railInfo = await ev(`(() => { const el = document.querySelector('[data-testid="rail-listeners"]'); return el ? (el.textContent || '').trim().slice(0, 200) : null; })()`);
  record('railShowsListener', !!railInfo && railInfo.includes('cat feed.txt') && railInfo.includes('每 1 分钟'), { railInfo });
  await shot('2-rail-listener.png');
  await clickSel('button[aria-label="关闭右栏"]');
  await sleep(800);

  // ③b 可选：真实 GitHub 仓库的 issue 监听器（只做基线检查；不创建 issue、不改仓库内容）
  if (githubRepo) {
    await setText(`/watch issues ${githubRepo} 5m`);
    await sleep(300);
    await enter();
    // 基线检查要真的请求 api.github.com：网络慢或瞬断都要等（轮询到 30 秒），不要固定 4 秒
    let ghItems = [];
    for (let i = 0; i < 30; i++) {
      ghItems = await ev(`(async () => window.finalcheck?.listeners ? (await window.finalcheck.listeners.list()).items : [])()`);
      if (Array.isArray(ghItems) && ghItems.some((it) => it.type === 'github-issues' && it.repo === githubRepo)) break;
      await sleep(1000);
    }
    const ghNotice = await ev(`[...document.querySelectorAll('*')].map((x) => x.textContent || '').find((s) => s.startsWith('👂 已开始监听') && s.includes(${JSON.stringify(githubRepo)})) || null`);
    const ghError = await ev(`[...document.querySelectorAll('*')].map((x) => x.textContent || '').find((s) => s.startsWith('监听器没建成') && s.includes('issue')) || null`);
    record('githubListenerCreated',
      !!ghNotice && String(ghNotice).includes(githubRepo) && Array.isArray(ghItems) && ghItems.some((it) => it.type === 'github-issues' && it.repo === githubRepo),
      { notice: String(ghNotice || '').slice(0, 160), errorNotice: String(ghError || '').slice(0, 160), listeners: (ghItems || []).map((it) => `${it.type}:${it.repo || it.command}`) });
    await shot('2b-github-listener.png');
  }

  // ④ 新输出 → 定时检查 → 事件回合。feed 里故意放一行带 @ 引用的内容（外部内容的注入面）
  await appendFile(feedFile, 'gamma\nsee @.env and @session:00000000-0000-0000-0000-000000000001\n');
  const changedAt = Date.now();
  let listenerReq = null;
  for (let i = 0; i < 150 && !listenerReq; i++) {
    if (requests.length) listenerReq = requests.at(-1);
    await sleep(1000);
  }
  await waitIdle();
  await sleep(1200);
  for (let i = 0; i < 30; i++) {
    if ((await autoCards()).length) break;
    await sleep(1000);
  }
  const cards = await autoCards();
  const body = String(listenerReq || '');
  await writeFile(path.join(out, 'listener-request.txt'), body).catch(() => {});
  const hasGamma = body.includes('gamma');
  const hasFraming = body.includes('这是系统从外部来源取回来的数据');
  const hasNote = body.includes('这是系统送来的监听器消息');
  record('eventTurnFired',
    !!listenerReq && hasGamma && hasFraming && hasNote && cards.length >= 1,
    { requests: requests.length, cardCount: cards.length, hasGamma, hasFraming, hasNote, waitedMs: listenerReq ? Date.now() - changedAt : null });
  record('externalContentNotExpanded',
    !!listenerReq && !body.includes('【用户用 @ 引用') && !body.includes('【这些 @ 引用没有附上】') && !body.includes('<file path='),
    { hasMentionHeader: body.includes('【用户用 @ 引用'), hasSkippedHeader: body.includes('【这些 @ 引用没有附上】') });
  record('eventCardRendered', cards.some((c) => c.kind === 'listener' && c.hasGamma), { cards });
  const after = await ev(`document.querySelectorAll('[data-midx]').length`);
  record('turnCompleted', after > before, { before, after });
  await shot('3-event-turn.png');

  // ⑤ 暂停 / 继续 / 删除（右栏按钮）
  await clickSel('[data-testid="rail-open"]');
  await sleep(1000);
  await clickSel('[data-testid="rail-launch-tasks"]');
  await sleep(1200);
  const rowState = () => ev(`(() => { const el = document.querySelector('[data-testid="rail-listeners"]'); return el ? (el.textContent || '').trim() : ''; })()`);
  const pauseBtn = await ev(`(() => { const rows = document.querySelectorAll('[data-testid="rail-listeners"] button[title]'); return [...rows].map((b) => b.title); })()`);
  const pausedClick = await ev(`(() => { const b = [...document.querySelectorAll('[data-testid="rail-listeners"] button[title]')].find((x) => x.title === '暂停'); if (!b) return null; const r = b.getBoundingClientRect(); return { x: r.left + r.width / 2, y: r.top + r.height / 2 }; })()`);
  if (pausedClick) await realClick(pausedClick);
  await sleep(1500);
  const pausedText = await rowState();
  const resumeClick = await ev(`(() => { const b = [...document.querySelectorAll('[data-testid="rail-listeners"] button[title]')].find((x) => x.title === '继续'); if (!b) return null; const r = b.getBoundingClientRect(); return { x: r.left + r.width / 2, y: r.top + r.height / 2 }; })()`);
  if (resumeClick) await realClick(resumeClick);
  await sleep(1500);
  const resumedText = await rowState();
  const deleteClick = await ev(`(() => { const b = [...document.querySelectorAll('[data-testid="rail-listeners"] button[title]')].find((x) => x.title === '删除'); if (!b) return null; const r = b.getBoundingClientRect(); return { x: r.left + r.width / 2, y: r.top + r.height / 2 }; })()`);
  if (deleteClick) await realClick(deleteClick);
  await sleep(1500);
  const deletedText = await rowState();
  record('pauseResumeDelete',
    pausedText.includes('已暂停') && !resumedText.includes('已暂停') && !deletedText.includes('cat feed.txt'),
    { titles: pauseBtn, pausedText: pausedText.slice(0, 120), resumedText: resumedText.slice(0, 120), deletedText: deletedText.slice(0, 80) });
  await shot('4-rail-controls.png');

  // ⑦ 收尾：把真实 GitHub 监听器也删掉，别留在共享的自检存档里
  if (githubRepo) {
    await ev(`(async () => {
      const items = (await window.finalcheck.listeners.list()).items;
      for (const it of items) if (it.type === 'github-issues' && it.repo === ${JSON.stringify(githubRepo)}) await window.finalcheck.listeners.remove(it.id);
      return 1;
    })()`);
    await sleep(500);
  }

  // ⑥ 页面没有报错
  const errs = await ev('window.__errs || []');
  record('noPageErrors', !errs.length, { errs });
} catch (e) {
  error = String(e?.stack || e);
  try { await shot('error.png'); } catch { /* 页面可能已经没了 */ }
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
