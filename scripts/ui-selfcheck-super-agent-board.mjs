// 0.43.0 真机自检（Super-Agent 三处 + 会话命名）。真开 Electron（隔离 userData + 隔离项目 + 脚本网关）：
//   ① 右栏「最近完成」默认折叠 → 展开 → × 隐藏一条 → 清空 → 重启后仍记得
//   ② 手机网页：对话全屏，顶栏按钮拉出看板覆盖层，能关
//   ③ 对话里「{n} 步 / 收起过程」那颗按钮没有边框和底色（真跑一次带工具的回合，按钮才出现）
//   ④ 新会话第一条消息发出后：标题从「用户的第一句话」变成 AI 起的名字，侧栏逐字打出（抓到打字中的那一帧）
//
// 用法：node scripts/ui-selfcheck-super-agent-board.mjs
// 证据：.tmp/super-agent-board-ui/
import { spawn } from 'node:child_process';
import { createServer } from 'node:http';
import { mkdirSync, writeFileSync } from 'node:fs';
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';

const root = fileURLToPath(new URL('../', import.meta.url));
const out = path.join(root, '.tmp', 'super-agent-board-ui');
const userData = path.join(out, 'user-data');
const projectsFile = path.join(userData, 'projects.json');
const projectDir = path.join(out, 'project');
const sessionsDir = path.join(projectDir, '.finalcheck', 'sessions');
const notesPath = path.join(projectDir, 'notes.txt');
const PORT = 9358; // 与其它自检脚本的 CDP 端口都不同
const AI_TITLE = '销售数据复盘报告';
const FIRST_MSG = '帮我把这个季度的销售数据整理成一份复盘报告';

mkdirSync(out, { recursive: true });
await rm(projectDir, { recursive: true, force: true }).catch(() => {});
await rm(userData, { recursive: true, force: true }).catch(() => {});
await mkdir(userData, { recursive: true });
await mkdir(sessionsDir, { recursive: true });
await writeFile(notesPath, 'NOTES_OK 这是给 read_file 读的笔记。', 'utf8');

/* ---- ① 脚本网关 ---- */
const requests = [];
function sse(res, deltas, finish = 'stop') {
  try {
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    for (const delta of deltas) {
      res.write(`data: ${JSON.stringify({ id: 'c1', object: 'chat.completion.chunk', choices: [{ index: 0, delta }] })}\n\n`);
    }
    res.write(`data: ${JSON.stringify({ id: 'c1', object: 'chat.completion.chunk', choices: [{ index: 0, delta: {}, finish_reason: finish }] })}\n\n`);
    res.write('data: [DONE]\n\n');
    res.end();
  } catch { /* 客户端中途断开 */ }
}
const textDeltas = (text) => [{ role: 'assistant', content: text }];
const toolCallDeltas = (id, name, args) => [
  { role: 'assistant', tool_calls: [{ index: 0, id, type: 'function', function: { name, arguments: '' } }] },
  { tool_calls: [{ index: 0, function: { arguments: args } }] }
];
const gateway = createServer((req, res) => {
  if (!req.url.startsWith('/v1/chat/completions') || req.method !== 'POST') { res.writeHead(404); res.end('not found'); return; }
  let body = '';
  req.on('data', (c) => { body += c; });
  req.on('end', () => {
    let parsed = null;
    try { parsed = JSON.parse(body); } catch { parsed = null; }
    const msgs = Array.isArray(parsed?.messages) ? parsed.messages : [];
    const sys = msgs.filter((m) => m.role === 'system').map((m) => String(m.content || '')).join('\n');
    const lastUser = [...msgs].reverse().find((m) => m.role === 'user');
    const userText = typeof lastUser?.content === 'string' ? lastUser.content : JSON.stringify(lastUser?.content || '');
    const toolResults = msgs.filter((m) => m.role === 'tool').length;
    requests.push({ kind: /会话标题生成器/.test(sys) ? 'title' : 'chat', stream: parsed?.stream, userText: userText.slice(0, 24), toolResults });
    if (/会话标题生成器/.test(sys)) {
      // 起名请求故意晚回：让「临时标题（用户第一句话）先出现 → AI 标题再替换」的打字动画一定看得到
      setTimeout(() => sse(res, textDeltas('「' + AI_TITLE + '”。')), 900);
      return;
    }
    if (toolResults > 0) return sse(res, textDeltas('读到了，笔记里写着 NOTES_OK。'));
    if (/读取笔记/.test(userText)) return sse(res, toolCallDeltas('call_read', 'read_file', JSON.stringify({ path: notesPath })), 'tool_calls');
    return sse(res, textDeltas('这是网关的默认回答。'));
  });
});
await new Promise((r) => gateway.listen(0, '127.0.0.1', r));
await writeFile(path.join(userData, 'config.json'), JSON.stringify({
  providers: [{
    id: 'p-ui', name: 'UI Test', baseUrl: `http://127.0.0.1:${gateway.address().port}/v1`, apiFormat: 'chat-completions',
    apiKey: 'test-key', models: [{ id: 'ui-model', contextWindow: 200000 }], enabled: true
  }],
  activeProviderId: 'p-ui',
  language: 'zh',
  theme: 'dark'
}, null, 2), 'utf8');

/* ---- ② 预置：总控会话 + 两条普通会话 + 三条「已完成」的计划 ---- */
process.env.FINALCHECK_SESSIONS_DIR = sessionsDir;
process.env.FINALCHECK_PROJECTS_FILE = projectsFile;
process.env.FINALCHECK_DEFAULT_PROJECT = projectDir;
const sessions = await import(pathToFileURL(path.join(root, 'desktop/src/main/sessions.mjs')).href);
async function seed(title, turns) {
  const created = await sessions.newSession(title);
  const sid = String(created.id);
  for (const [user, assistant] of turns) {
    await sessions.appendUserMessage(sid, user);
    await sessions.appendAssistantMessage(sid, { content: assistant, trace: [] });
  }
  await sessions.renameSession(sid, title);
  return sid;
}
const SA = await seed('总控会话', []);
const A = await seed('甲会话', [['甲的第一问', '甲的回答']]);
const B = await seed('乙会话', [['乙的第一问', '乙的回答']]);
const now = Date.now();
const plan = (id, title, ago) => ({ id, title, goal: title, status: 'done', summary: '完成了', createdAt: now - ago - 6e5, updatedAt: now - ago, finishedAt: now - ago });
// ⚠️ Super-Agent 的数据（orchestrator.json）跟着主进程的数据根走，而自检模式下数据根被固定到
// %TEMP%/fc-ui-selfcheck（index.mjs：app.setPath('userData', …)）——传 --user-data-dir 不起作用。
// 上一版把种子写进了自己的 user-data，应用根本没读，看板上显示的是别的自检留在共享目录里的旧计划。
// 这里写进共享目录；跑完在 finally 里把原文件还回去，不影响别的自检。
const sharedRoot = path.join(process.env.TEMP || process.env.TMP || '/tmp', 'fc-ui-selfcheck');
const orchestratorFile = path.join(sharedRoot, 'orchestrator.json');
await mkdir(sharedRoot, { recursive: true });
const orchestratorBackup = await readFile(orchestratorFile, 'utf8').catch(() => null);
await writeFile(orchestratorFile, JSON.stringify({
  version: 1, enabled: false, name: '小总', avatarPath: '', sessionId: SA,
  plans: [plan('plan-1', '整理周报', 8e6), plan('plan-2', '修复登录样式', 5e6), plan('plan-3', '写接口文档', 2e6)],
  tasks: [
    { id: 'task-1', planId: 'plan-1', sessionId: A, projectId: '', prompt: '整理周报', label: '整理周报', status: 'done', summary: '', resultSummary: '完成', createdAt: now - 86e5, updatedAt: now - 8e6 },
    { id: 'task-2', planId: 'plan-2', sessionId: B, projectId: '', prompt: '修复登录样式', label: '修复登录样式', status: 'done', summary: '', resultSummary: '完成', createdAt: now - 56e5, updatedAt: now - 5e6 },
    { id: 'task-3', planId: 'plan-3', sessionId: null, projectId: '', prompt: '写接口文档', label: '写接口文档', status: 'done', summary: '', resultSummary: '完成', createdAt: now - 26e5, updatedAt: now - 2e6 }
  ],
  inbox: [], projects: {}
}, null, 2), 'utf8');
console.log('[seed] SA=%s A=%s B=%s plans=3(done) → %s', SA, A, B, orchestratorFile);

/* ---- ③ 起 Electron ---- */
const electronExe = (await import(pathToFileURL(path.join(root, 'desktop/node_modules/electron/index.js')).href)).default;
const { ELECTRON_RUN_AS_NODE: _n, ...env } = process.env;
const child = spawn(electronExe, [
  path.join(root, 'desktop'),
  `--remote-debugging-port=${PORT}`,
  `--user-data-dir=${userData}`,
  '--no-first-run'
], {
  env: {
    ...env,
    FINALCHECK_UI_SELFCHECK: '1',
    FINALCHECK_CONFIG_FILE: path.join(userData, 'config.json'),
    FINALCHECK_PROJECTS_FILE: projectsFile,
    FINALCHECK_DEFAULT_PROJECT: projectDir,
    FINALCHECK_SESSIONS_DIR: sessionsDir
  },
  stdio: 'ignore', windowsHide: false
});

let ws = null;
let seq = 0;
const pending = new Map();
const cdp = (method, params = {}) => new Promise((res, rej) => {
  const id = ++seq;
  pending.set(id, { res, rej });
  ws.send(JSON.stringify({ id, method, params }));
  setTimeout(() => { if (pending.has(id)) { pending.delete(id); rej(new Error('timeout ' + method)); } }, 30000);
});
const ev = async (expression) => {
  const r = await cdp('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true });
  if (r?.exceptionDetails) throw new Error('eval: ' + JSON.stringify(r.exceptionDetails).slice(0, 400));
  return r?.result?.value;
};
const shot = async (name) => {
  const r = await cdp('Page.captureScreenshot', { format: 'png' });
  if (!r?.data) throw new Error('screenshot failed');
  const file = path.join(out, name);
  writeFileSync(file, Buffer.from(r.data, 'base64'));
  console.log('[shot]', file);
  return file;
};
const waitFor = async (fn, { timeout = 15000, every = 150 } = {}) => {
  const until = Date.now() + timeout;
  for (;;) {
    const v = await ev(fn);
    if (v) return v;
    if (Date.now() > until) return null;
    await sleep(every);
  }
};
const ok = [];
const check = (name, pass, detail = '') => {
  ok.push(!!pass);
  console.log(`  ${pass ? '✅' : '❌'} ${name}${detail ? '  ' + detail : ''}`);
};

const HELPERS = `window.__sc = {
  click: (el) => { for (const t of ['pointerdown', 'mousedown', 'mouseup', 'click']) el.dispatchEvent(new MouseEvent(t, { bubbles: true, cancelable: true, view: window })); },
  openSa: () => { const g = document.querySelector('[data-testid="super-agent-toggle"] [role="group"]'); if (g) window.__sc.click(g); return !!g; },
  newSession: () => { const b = [...document.querySelectorAll('.fc-sidebar button')].find((x) => /New Session/.test(x.textContent)); if (b) window.__sc.click(b); return !!b; },
  progress: () => document.querySelector('[data-testid="sa-progress"]'),
  completedToggle: () => document.querySelector('[data-testid="sa-progress"] [data-testid="sa-group-toggle"]'),
  completedList: () => document.querySelector('[data-testid="sa-completed-list"]'),
  cards: () => [...document.querySelectorAll('[data-testid="sa-completed-list"] [data-testid="sa-progress-card"]')],
  dismissed: () => { try { return JSON.parse(localStorage.getItem('fc.superAgent.dismissedPlans') || '[]'); } catch { return ['<bad json>']; } },
  rect: (el) => { if (!el) return null; const r = el.getBoundingClientRect(); return { x: Math.round(r.left), y: Math.round(r.top), w: Math.round(r.width), h: Math.round(r.height) }; }
};`;

// 等 CDP 起来 + 应用启动完成（首次和 Page.reload 之后都要走一遍）
async function boot() {
  let page = null;
  for (let i = 0; i < 90; i++) {
    await sleep(500);
    try {
      const list = await (await fetch(`http://127.0.0.1:${PORT}/json/list`)).json();
      page = list.find((t) => t.type === 'page');
      if (page) break;
    } catch { /* 等端口 */ }
  }
  if (!page) throw new Error('CDP 没起来');
  if (!ws) {
    ws = new WebSocket(page.webSocketDebuggerUrl);
    await new Promise((r, j) => { ws.onopen = r; ws.onerror = () => j(new Error('ws')); setTimeout(() => j(new Error('ws to')), 12000); });
    ws.onmessage = (m) => {
      const g = JSON.parse(m.data);
      if (!g.id || !pending.has(g.id)) return;
      const p = pending.get(g.id);
      pending.delete(g.id);
      g.error ? p.rej(new Error(JSON.stringify(g.error))) : p.res(g.result);
    };
    await cdp('Page.enable');
    await cdp('Runtime.enable');
  }
  const ready = await waitFor('typeof window.finalcheck?.sessions?.list === "function" && !!document.querySelector("[data-testid=\\"super-agent-toggle\\"]")', { timeout: 30000 });
  await ev(HELPERS);
  await sleep(2000); // 让启动时的「恢复上次会话」先跑完
  return ready;
}

try {
  check('应用启动、侧栏有 Super-Agent 行', (await boot()) === true);
  // 进 Super-Agent 页并确认「停住了」：启动时应用会异步恢复上次的会话，那次 openSession 会把页面切回对话页
  // （上一版自检点得太早，被它切走，看板断言全空）。最多重试 6 次，每次进去后停 800ms 看还在不在。
  const enterSaPage = async (expect = '!!window.__sc.progress()') => {
    for (let i = 0; i < 6; i++) {
      await ev('window.__sc.openSa()');
      const hit = await waitFor(`!!document.querySelector('[data-testid="sa-page"]') && (${expect})`, { timeout: 4000 });
      await sleep(800);
      if (hit && (await ev(`!!document.querySelector('[data-testid="sa-page"]') && (${expect})`))) return true;
    }
    return false;
  };

  /* ① 桌面端看板：默认折叠 → 展开 → 隐藏一条 → 清空 → 重启仍记得 */
  check('进了 Super-Agent 页', await enterSaPage());
  const collapsed = await waitFor('!!window.__sc.completedToggle()');
  check('「最近完成」默认折叠（列表不画）', collapsed && (await ev('window.__sc.completedList() === null')), `分组文案=${JSON.stringify(await ev('window.__sc.completedToggle()?.textContent'))}`);
  check('折叠标题显示条数 3', /3/.test(await ev(`window.__sc.completedToggle()?.textContent || ''`)));
  await shot('01-board-collapsed.png');
  await ev('(() => { window.__sc.click(window.__sc.completedToggle()); return true; })()');
  const expanded = await waitFor('window.__sc.cards().length === 3');
  check('点一下展开，三条完成记录都在', expanded, JSON.stringify(await ev('window.__sc.cards().map((c) => c.dataset.planId)')));
  await shot('02-board-expanded.png');
  await ev('(() => { window.__sc.click(window.__sc.cards()[0].querySelector("[data-testid=\\"sa-dismiss\\"]")); return true; })()');
  check('× 隐藏一条 → 剩两条', await waitFor('window.__sc.cards().length === 2'));
  const one = await ev('window.__sc.dismissed()');
  check('隐藏记在本机 localStorage', Array.isArray(one) && one.length === 1 && /^plan-/.test(String(one[0])), JSON.stringify(one));
  await ev('(() => { window.__sc.click(document.querySelector("[data-testid=\\"sa-clear-completed\\"]")); return true; })()');
  check('清空已完成 → 分组整块消失', await waitFor('window.__sc.completedToggle() === null'));
  const all = await ev('window.__sc.dismissed()');
  check('三条都记下了', Array.isArray(all) && all.length === 3, JSON.stringify(all));
  await shot('03-board-cleared.png');
  await cdp('Page.reload');
  await sleep(1500);
  await boot();
  await enterSaPage('window.__sc.progress()?.textContent.includes("还没有派出去的任务") === true');
  // 全隐藏后看板是空态；多等一会儿再确认，排除「数据还没到所以暂时是空态」
  const emptyShown = await waitFor('window.__sc.progress()?.textContent.includes("还没有派出去的任务")');
  await sleep(1500);
  check('重启后仍记得：完成记录没有回来', emptyShown && (await ev('window.__sc.completedToggle() === null')), JSON.stringify(await ev('window.__sc.dismissed()')));
  // 清掉本机记录，恢复三条（给后面的手机端用）
  await ev('localStorage.removeItem("fc.superAgent.dismissedPlans"); true');
  await cdp('Page.reload');
  await sleep(1500);
  await boot();
  await enterSaPage('!!window.__sc.completedToggle()');
  check('清掉记录后三条完成记录回来（仍是折叠的）', await waitFor('window.__sc.cards().length === 0'));

  /* ② 手机网页：对话全屏 + 按钮拉出看板 */
  await ev('window.__FC_MOBILE__ = true; window.__sc.newSession(); true');
  await sleep(500);
  const phone = await enterSaPage("!!document.querySelector('[data-testid=\"sa-mobile-board-open\"]')");
  const mobile = await ev(`(() => {
    const page = window.__sc.rect(document.querySelector('[data-testid="sa-page"]'));
    const chat = window.__sc.rect(document.querySelector('[data-testid="sa-chat"]'));
    return { page, chat, desktopBoard: !!document.querySelector('[data-testid="sa-page"] [class*="w-[340px]"]'), overlay: !!document.querySelector('[data-testid="sa-mobile-board"]') };
  })()`);
  check('手机上出现看板按钮、没有桌面右栏', phone === true && mobile.desktopBoard === false, JSON.stringify(mobile));
  check('对话占满整页宽度', Math.abs(mobile.chat.w - mobile.page.w) <= 2, `对话 ${mobile.chat.w} / 整页 ${mobile.page.w}`);
  check('看板默认不盖着对话', mobile.overlay === false);
  await shot('04-mobile-chat.png');
  await ev('(() => { window.__sc.click(document.querySelector("[data-testid=\\"sa-mobile-board-open\\"]")); return true; })()');
  const overlayRect = await waitFor(`(() => { const o = document.querySelector('[data-testid="sa-mobile-board"]'); return o && o.getBoundingClientRect().width > 50 ? window.__sc.rect(o) : null; })()`);
  check('点按钮 → 看板覆盖层出现并铺满', overlayRect && Math.abs(overlayRect.w - mobile.page.w) <= 2 && Math.abs(overlayRect.h - mobile.page.h) <= 2, JSON.stringify(overlayRect));
  check('覆盖层里能展开完成记录', await ev('(() => { window.__sc.click(window.__sc.completedToggle()); return true; })()') && await waitFor('window.__sc.cards().length === 3'));
  check('覆盖层里看板不重复画大标题', await ev(`!document.querySelector('[data-testid="sa-mobile-board"] h3')`));
  await shot('05-mobile-board.png');
  await ev(`(() => { window.__sc.click(document.querySelector('[data-testid="sa-mobile-board-close"]')); return true; })()`);
  check('← 收起看板回到对话', await waitFor(`!document.querySelector('[data-testid="sa-mobile-board"]')`));
  await ev('window.__FC_MOBILE__ = false; window.__sc.newSession(); true');
  await sleep(500);

  /* ③「{n} 步」按钮没有方框：真跑一次带工具的回合 */
  await enterSaPage("!!document.querySelector('[data-testid=\"sa-page\"] textarea')");
  await ev(`(() => {
    const ta = document.querySelector('[data-testid="sa-page"] textarea');
    Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, 'value').set.call(ta, '请读取笔记文件给我看');
    ta.dispatchEvent(new Event('input', { bubbles: true }));
    return true;
  })()`);
  await ev('(() => { const b = [...document.querySelectorAll("[data-testid=\\"sa-page\\"] button")].find((x) => x.dataset.testid === "composer-send"); if (b) window.__sc.click(b); return !!b; })()');
  const answered = await waitFor(`document.querySelector('[data-testid="sa-chat"]')?.textContent.includes("NOTES_OK")`, { timeout: 30000 });
  check('总控对话真跑完一轮带工具的回合（读到了文件）', answered, JSON.stringify(requests.filter((r) => r.kind === 'chat').map((r) => `${r.userText}|tool=${r.toolResults}`)));
  const stepBtn = `[...document.querySelectorAll('[data-testid="sa-chat"] button[aria-expanded]')].find((b) => /步|收起过程/.test(b.textContent))`;
  const hasBtn = await waitFor(`!!(${stepBtn})`);
  check('回答里有「{n} 步」按钮', hasBtn);
  const style = await ev(`(() => { const b = ${stepBtn}; if (!b) return null; const s = getComputedStyle(b); return { border: s.borderTopWidth, bg: s.backgroundColor, padTop: s.paddingTop, padLeft: s.paddingLeft, radius: s.borderTopLeftRadius }; })()`);
  check('按钮没有边框 / 底色 / 内边距（只剩文字和符号）', style && style.border === '0px' && style.bg === 'rgba(0, 0, 0, 0)' && style.padTop === '0px' && style.padLeft === '0px' && style.radius === '0px', JSON.stringify(style));
  await shot('06-bubble-no-box.png');
  await ev(`(() => { const b = ${stepBtn}; if (b) window.__sc.click(b); return !!b; })()`);
  await sleep(400);
  await shot('07-bubble-steps-open.png');

  /* ④ 会话命名：新会话第一条消息 → 临时标题 → AI 标题逐字打出 */
  await ev('window.__sc.newSession()');
  await waitFor('!!document.querySelector("main.chat-veil textarea")');
  await ev(`(() => {
    window.__titleTyping = false;
    const host = document.querySelector('[data-sidebar-scroll]');
    new MutationObserver((list) => {
      for (const m of list) if (m.target.classList?.contains('fc-title-typing')) window.__titleTyping = true;
    }).observe(host, { subtree: true, attributes: true, attributeFilter: ['class'] });
    return !!host;
  })()`);
  await ev(`(() => {
    const ta = document.querySelector('main.chat-veil textarea');
    Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, 'value').set.call(ta, ${JSON.stringify(FIRST_MSG)});
    ta.dispatchEvent(new Event('input', { bubbles: true }));
    const b = document.querySelector('main.chat-veil [data-testid="composer-send"]');
    if (b) window.__sc.click(b);
    return !!b;
  })()`);
  // 先盯「打字中的那一帧」截图（整段动画只有几百毫秒）
  const typingSeen = await waitFor('window.__titleTyping === true', { timeout: 20000, every: 40 });
  if (typingSeen) await shot('08-title-typing.png');
  const titled = await waitFor(`[...document.querySelectorAll('[data-sidebar-sort-id] span.truncate')].some((s) => s.textContent === ${JSON.stringify(AI_TITLE)})`, { timeout: 20000 });
  check('新会话的标题变成了 AI 起的名字（不是我的第一句话）', titled === true, typingSeen ? '抓到了打字中的那一帧' : '没抓到打字中的那一帧');
  const rowTitle = await ev(`(() => { const s = [...document.querySelectorAll('[data-sidebar-sort-id] span.truncate')].find((x) => x.textContent === ${JSON.stringify(AI_TITLE)}); return s ? s.parentElement.textContent.slice(0, 60) : ''; })()`);
  check('侧栏那一行不再是我的第一句话', titled && !rowTitle.includes('销售数据整理'), JSON.stringify(rowTitle));
  check('打字过程中标题带过光标样式', typingSeen === true);
  const titleReq = requests.find((r) => r.kind === 'title');
  check('起名请求是流式发出的（推理型网关非流式拿不到正文）', !!titleReq && titleReq.stream === true, JSON.stringify(titleReq || null));
  await shot('09-title-done.png');

  const pass = ok.filter(Boolean).length;
  console.log(`\n=== ${pass}/${ok.length} 通过 ===`);
  console.log('截图：' + out);
  process.exitCode = pass === ok.length ? 0 : 1;
} catch (e) {
  console.error('[FATAL]', e?.message || e);
  process.exitCode = 1;
} finally {
  try { child.kill(); } catch { /* 已退 */ }
  await new Promise((r) => gateway.close(r));
  // 还原共享目录里的 Super-Agent 数据（原来没有就删掉种子）
  if (orchestratorBackup === null) await rm(orchestratorFile, { force: true }).catch(() => {});
  else await writeFile(orchestratorFile, orchestratorBackup, 'utf8').catch(() => {});
  await sleep(600);
  process.exit(process.exitCode || 0);
}
