// 0.43.0 分屏真机自检：把另一条会话拉到当前对话右侧。
//
// 真开 Electron（隔离 userData + 隔离项目目录 + 脚本网关），预置三条会话，然后：
//   ① 点侧栏会话行的 ⫴ → 右侧出现分屏面板（读得到那条会话的历史，主对话不变）
//   ② 拖拽两端：⫴ 的 dragstart 确实带上了会话 id；对话区的 dragenter / dragleave 计数 / drop 换分屏
//   ③ 在分屏里发消息 → 走产品自己的 agentChat；流式输出只进分屏，主对话一个字都不串
//   ④ 行宽不够 → 面板整体隐藏但组件还在（草稿不丢），拉宽自动回来
//   ⑤ ⇄ 两边对调；× 关闭；当前会话那一行不出 ⫴（不能和自己分屏）
//
// 用法：node scripts/ui-selfcheck-split-view.mjs
// 证据：.tmp/split-view-ui/
import { spawn } from 'node:child_process';
import { createServer } from 'node:http';
import { mkdirSync, writeFileSync } from 'node:fs';
import { mkdir, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';

const root = fileURLToPath(new URL('../', import.meta.url));
const out = path.join(root, '.tmp', 'split-view-ui');
const userData = path.join(out, 'user-data');
const projectsFile = path.join(userData, 'projects.json');
const projectDir = path.join(out, 'project');
const sessionsDir = path.join(projectDir, '.finalcheck', 'sessions');
const PORT = 9357; // 与其它自检脚本的 CDP 端口都不同
const MIME = 'application/x-fc-session';
const SPLIT_REPLY = '分栏逐字流式回复完毕';
const MAIN_REPLY = '主栏逐字流式回复完毕';

mkdirSync(out, { recursive: true });
await rm(projectDir, { recursive: true, force: true }).catch(() => {});
await rm(userData, { recursive: true, force: true }).catch(() => {});
// 三个目录都必须先建好：config.json / projects.json 都写在 userData 里，少了会起在首次向导
await mkdir(userData, { recursive: true });
await mkdir(sessionsDir, { recursive: true });
const reportPath = path.join(projectDir, '报告.md');
const imagePath = path.join(projectDir, '图表.png');
await writeFile(reportPath, '# 测试报告\n\n这份文件用来验证「产物 tab 落在哪一栏的右栏」。\n', 'utf8');
// 最小 1x1 PNG：给「大图 → 在右栏打开」那条自检用（0.43.0 重构漏改过这里，点了必抛 ReferenceError）
await writeFile(imagePath, Buffer.from('89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000d4944415478da63f8cfc0f01f0005000197d8c6b80000000049454e44ae426082', 'hex'));

/* ---- ① 脚本网关：流式逐字慢吐（才抓得到「流到一半」的中间态）；非流式 = 标题生成 ---- */
const requests = [];
const gateway = createServer((req, res) => {
  if (!req.url.startsWith('/v1/chat/completions') || req.method !== 'POST') { res.writeHead(404); res.end('not found'); return; }
  let body = '';
  req.on('data', (c) => { body += c; });
  req.on('end', () => {
    let parsed = null;
    try { parsed = JSON.parse(body); } catch { parsed = null; }
    const lastUser = [...(parsed?.messages || [])].reverse().find((m) => m.role === 'user');
    const userText = typeof lastUser?.content === 'string' ? lastUser.content : JSON.stringify(lastUser?.content || '');
    // 整段对话留档：下面要断言「排队消息是用最新的历史发出去的」
    requests.push({
      stream: parsed?.stream !== false, userText: userText.slice(0, 60),
      msgs: (parsed?.messages || []).map((m) => ({ role: m.role, text: typeof m?.content === 'string' ? m.content : JSON.stringify(m?.content || '') }))
    });
    if (parsed?.stream === false) { // 会话命名请求
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ choices: [{ message: { role: 'assistant', content: '分屏自检：网关起的标题' } }] }));
      return;
    }
    // 轮摘要之类的附带请求（提示词里带「摘要」）快速回一句，不拖时间
    const isSummary = /摘要|总结|压缩/.test(userText) && !/PING_/.test(userText);
    const text = /PING_SPLIT/.test(userText) ? SPLIT_REPLY : (/PING_MAIN/.test(userText) ? MAIN_REPLY : '网关默认回复');
    // 0.43.0：分屏会话里 AI「产出文件」→ 调 present_artifact（产物 tab 该落在分屏自己那栏）。
    // 只在一开始（还没有工具结果）调一次，否则拿到工具结果后又会再调，死循环。
    const toolResults = (parsed?.messages || []).filter((m) => m.role === 'tool').length;
    if (!isSummary && toolResults === 0 && /产出文件/.test(userText)) {
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      const chunks = [
        { id: 'c1', object: 'chat.completion.chunk', choices: [{ index: 0, delta: { role: 'assistant', tool_calls: [{ index: 0, id: 'call_art', type: 'function', function: { name: 'present_artifact', arguments: '' } }] } }] },
        { id: 'c1', object: 'chat.completion.chunk', choices: [{ index: 0, delta: { tool_calls: [{ index: 0, function: { arguments: JSON.stringify({ path: reportPath, title: '测试报告' }) } }] } }] },
        { id: 'c1', object: 'chat.completion.chunk', choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }] }
      ];
      for (const part of chunks) res.write(`data: ${JSON.stringify(part)}\n\n`);
      res.write('data: [DONE]\n\n');
      res.end();
      return;
    }
    const pieces = isSummary ? ['摘要占位'] : [...text];
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    let i = 0;
    const timer = setInterval(() => {
      if (i >= pieces.length) { clearInterval(timer); res.write('data: [DONE]\n\n'); res.end(); return; }
      const part = i === 0
        ? { id: 'c1', object: 'chat.completion.chunk', choices: [{ index: 0, delta: { role: 'assistant', content: pieces[0] } }] }
        : { id: 'c1', object: 'chat.completion.chunk', choices: [{ index: 0, delta: { content: pieces[i] } }] };
      res.write(`data: ${JSON.stringify(part)}\n\n`);
      i += 1;
    }, isSummary ? 5 : 220);
    // 只在「客户端中途断开」时停表。不能监听 req 的 close：新版 Node 在请求体读完后就会触发它，
    // 定时器刚建就被清掉 → 一个字都不发 → 引擎一直「等待网关响应」（上一版自检就栽在这里）。
    res.on('close', () => clearInterval(timer));
  });
});
await new Promise((r) => gateway.listen(0, '127.0.0.1', r));
const gatewayBase = `http://127.0.0.1:${gateway.address().port}/v1`;

await writeFile(path.join(userData, 'config.json'), JSON.stringify({
  providers: [{
    id: 'p-ui', name: 'UI Test', baseUrl: gatewayBase, apiFormat: 'chat-completions',
    apiKey: 'test-key', models: [{ id: 'ui-model', contextWindow: 200000 }], enabled: true
  }],
  activeProviderId: 'p-ui',
  language: 'zh',
  theme: 'dark'
}, null, 2), 'utf8');

/* ---- ② 预置三条会话（走产品自己的 sessions 模块，与运行时同一份存储） ---- */
process.env.FINALCHECK_SESSIONS_DIR = sessionsDir;
process.env.FINALCHECK_PROJECTS_FILE = projectsFile;
process.env.FINALCHECK_DEFAULT_PROJECT = projectDir;
const sessions = await import(pathToFileURL(path.join(root, 'desktop/src/main/sessions.mjs')).href);

async function seed(title, turns) {
  const created = await sessions.newSession(title);
  const sid = String(created.id);
  for (const [user, assistant] of turns) {
    // appendAssistantMessage 收的是**一个消息对象**（{ content, trace, ... }），不是 (text, trace, extra)
    await sessions.appendUserMessage(sid, user);
    await sessions.appendAssistantMessage(sid, { content: assistant, trace: [] });
  }
  // 最后显式改名：标题会被首条用户消息覆盖（产品行为）
  await sessions.renameSession(sid, title);
  return sid;
}
const A = await seed('甲会话-主对话', [['甲的第一问', '甲会话里的回答']]);
const B = await seed('乙会话-被分屏', [['乙的第一问', '乙会话里的回答'], ['乙的第二问', '乙的第二条回答']]);
const C = await seed('丙会话-第三条', [['丙的第一问', '丙会话里的回答']]);
console.log('[seed] A=%s B=%s C=%s', A, B, C);

/* ---- ③ 起 Electron（隔离 userData + 自检模式 + CDP） ---- */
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
const waitFor = async (fn, { timeout = 15000, every = 150, label = '' } = {}) => {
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

// 页面内的小工具：主对话 / 分屏各看各的滚动区
const HELPERS = `window.__sc = {
  // 用 textContent 而不是 innerText：AI 回答那几行带 content-visibility:auto，
  // 窗口没在画的时候会被当成「屏外」跳过渲染，innerText 就读成空（断言会假红）
  mainText: () => document.querySelector('main.chat-veil [data-testid="message-scroll"]')?.textContent || '',
  splitText: () => document.querySelector('[data-testid="split-pane"] [data-testid="message-scroll"]')?.textContent || '',
  pane: () => document.querySelector('[data-testid="split-pane"]'),
  paneShown: () => { const p = document.querySelector('[data-testid="split-pane"]'); return !!p && getComputedStyle(p).display !== 'none' && p.getBoundingClientRect().width > 50; },
  paneTitle: () => document.querySelector('[data-testid="split-pane"] span.truncate')?.innerText || '',
  paneHiddenClass: () => document.querySelector('[data-testid="split-pane"]')?.classList.contains('hidden') ?? null,
  hosts: () => document.querySelectorAll('[data-testid="message-scroll"]').length,
  click: (el) => { for (const t of ['pointerdown', 'mousedown', 'mouseup', 'click']) el.dispatchEvent(new MouseEvent(t, { bubbles: true, cancelable: true, view: window })); },
  row: (id) => document.querySelector('[data-sidebar-sort-id="' + id + '"]'),
  grip: (id) => document.querySelector('[data-testid="sidebar-split"][data-session-id="' + id + '"]'),
  typeIn: (host, text) => {
    const ta = document.querySelector((host === 'split' ? '[data-testid="split-pane"] ' : 'main.chat-veil ') + 'textarea');
    if (!ta) return 'no-textarea';
    Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, 'value').set.call(ta, text);
    ta.dispatchEvent(new Event('input', { bubbles: true }));
    return ta.value;
  },
  pressEnter: (host) => {
    const ta = document.querySelector((host === 'split' ? '[data-testid="split-pane"] ' : 'main.chat-veil ') + 'textarea');
    if (!ta) return false;
    ta.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
    return true;
  },
  splitDraft: () => document.querySelector('[data-testid="split-pane"] textarea')?.value ?? null
};`;

try {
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
  await ev(HELPERS);
  const booted = await waitFor('!!window.__sc.row(' + JSON.stringify(A) + ')', { timeout: 30000 });
  check('侧栏列出预置会话', booted, `A 行${booted ? '' : ' 没出现'}`);
  const vp = await ev('({ w: window.innerWidth, h: window.innerHeight })');
  console.log('  [viewport]', JSON.stringify(vp));

  /* ① 打开甲会话为主对话 → 点乙会话那一行的 ⫴ */
  await ev(`(() => { const r = window.__sc.row(${JSON.stringify(A)}); window.__sc.click(r); return true; })()`);
  const mainA = await waitFor(`window.__sc.mainText().includes('甲会话里的回答')`);
  check('主对话打开的是甲会话', mainA);
  if (!mainA) {
    // 假红/真红都要能定位：主区现在到底画了什么、会话里到底存了几条
    const diag = await ev(`(async () => {
      const main = document.querySelector('main.chat-veil');
      const rec = await window.finalcheck.sessions.open(${JSON.stringify(A)}).catch((e) => ({ error: String(e && e.message || e) }));
      return {
        testids: [...new Set([...main.querySelectorAll('[data-testid]')].map((e) => e.dataset.testid))].slice(0, 30),
        mainText: main.textContent.replace(/\\s+/g, ' ').slice(0, 240),
        stored: Array.isArray(rec?.messages) ? rec.messages.map((m) => m.role + ':' + String(m.content || '').slice(0, 14)) : rec
      };
    })()`);
    console.log('  [diag] ' + JSON.stringify(diag));
  }
  check('当前会话那一行不出 ⫴（不能和自己分屏）', await ev(`window.__sc.grip(${JSON.stringify(A)}) === null`));
  check('其它会话行有 ⫴', await ev(`!!window.__sc.grip(${JSON.stringify(B)}) && !!window.__sc.grip(${JSON.stringify(C)})`));
  check('还没分屏时没有面板', await ev(`window.__sc.pane() === null`));

  await ev(`(() => { window.__sc.click(window.__sc.grip(${JSON.stringify(B)})); return true; })()`);
  const paneB = await waitFor(`window.__sc.paneShown() && window.__sc.splitText().includes('乙的第二条回答')`);
  check('点 ⫴ 后右侧出现分屏面板并读到乙会话历史', paneB, `标题=${JSON.stringify(await ev('window.__sc.paneTitle()'))}`);
  check('分屏标题是乙会话', /乙会话-被分屏/.test(await ev('window.__sc.paneTitle()')));
  check('主对话仍是甲会话（没被切走）', await ev(`window.__sc.mainText().includes('甲会话里的回答')`));
  check('乙的内容没串进主对话', await ev(`!window.__sc.mainText().includes('乙会话里的回答')`));
  check('两个独立的消息区', (await ev('window.__sc.hosts()')) === 2);
  const boxes = await ev(`(() => {
    const m = document.querySelector('main.chat-veil').getBoundingClientRect();
    const p = window.__sc.pane().getBoundingClientRect();
    return { mainRight: Math.round(m.right), paneLeft: Math.round(p.left), paneWidth: Math.round(p.width), mainWidth: Math.round(m.width) };
  })()`);
  check('分屏在主对话右侧（不重叠）', boxes.paneLeft >= boxes.mainRight - 1 && boxes.paneWidth >= 340 && boxes.mainWidth >= 420, JSON.stringify(boxes));
  await shot('01-split-open.png');

  /* ② 拖拽：dragstart 带会话 id → 对话区 dragenter 显示提示层 → dragleave 计数 → drop 换成丙会话 */
  const drag = await ev(`(async () => {
    const tick = (ms) => new Promise((r) => setTimeout(r, ms));
    const grip = window.__sc.grip(${JSON.stringify(C)});
    if (!grip) return { fatal: 'no-grip' };
    const dt = new DataTransfer();
    grip.dispatchEvent(new DragEvent('dragstart', { bubbles: true, cancelable: true, dataTransfer: dt }));
    const carried = dt.getData(${JSON.stringify(MIME)});
    const row = document.querySelector('.fc-chat-row');
    const fire = (type) => row.dispatchEvent(new DragEvent(type, { bubbles: true, cancelable: true, dataTransfer: dt }));
    const zone = () => !!document.querySelector('[data-testid="split-dropzone"]');
    fire('dragenter'); await tick(80);
    const shownOnEnter = zone();
    fire('dragenter'); fire('dragleave'); await tick(80);   // 在子元素之间移动：成对触发，不该当成离开
    const stillShownAfterPair = zone();
    fire('dragleave'); await tick(80);                      // 真正离开这一行
    const hiddenAfterLeave = !zone();
    fire('dragenter'); fire('dragover'); await tick(80);
    return { carried, shownOnEnter, stillShownAfterPair, hiddenAfterLeave, shownAgain: zone() };
  })()`);
  if (drag?.fatal) throw new Error('拖拽前找不到丙会话的 ⫴');
  check('⫴ 的 dragstart 带上了会话 id', drag.carried === C, JSON.stringify(drag.carried));
  check('拖到对话区 → 出现「松开分屏」提示层', drag.shownOnEnter === true && drag.shownAgain === true);
  check('子元素之间移动不会误判成离开', drag.stillShownAfterPair === true);
  check('真正离开 → 提示层消失', drag.hiddenAfterLeave === true);
  await shot('02-split-dragover.png');

  await ev(`(async () => {
    const tick = (ms) => new Promise((r) => setTimeout(r, ms));
    const dt = new DataTransfer();
    dt.setData(${JSON.stringify(MIME)}, ${JSON.stringify(C)});
    const row = document.querySelector('.fc-chat-row');
    const fire = (type) => row.dispatchEvent(new DragEvent(type, { bubbles: true, cancelable: true, dataTransfer: dt }));
    fire('dragenter'); fire('dragover'); await tick(60);
    fire('drop');
    return true;
  })()`);
  const paneC = await waitFor(`/丙会话-第三条/.test(window.__sc.paneTitle()) && window.__sc.splitText().includes('丙会话里的回答')`);
  check('松手后分屏换成丙会话', paneC, `标题=${JSON.stringify(await ev('window.__sc.paneTitle()'))}`);
  check('松手后提示层收起', await ev(`!document.querySelector('[data-testid="split-dropzone"]')`));
  check('主对话仍是甲会话', await ev(`window.__sc.mainText().includes('甲会话里的回答')`));

  // 放错东西（拖文件进来）不该触发分屏
  await ev(`(async () => {
    const dt = new DataTransfer(); dt.setData('text/uri-list', 'file:///D:/somewhere/a.png');
    const row = document.querySelector('.fc-chat-row');
    row.dispatchEvent(new DragEvent('dragenter', { bubbles: true, cancelable: true, dataTransfer: dt }));
    await new Promise((r) => setTimeout(r, 80));
    return true;
  })()`);
  check('拖文件进对话区不触发分屏提示层', await ev(`!document.querySelector('[data-testid="split-dropzone"]')`));

  /* ③ 在分屏里发消息：走产品 agentChat，流式只进分屏 */
  const cBefore = await ev(`window.finalcheck.sessions.open(${JSON.stringify(C)}).then((s) => s.messages.length)`);
  const aBefore = await ev(`window.finalcheck.sessions.open(${JSON.stringify(A)}).then((s) => s.messages.length)`);
  void cBefore;
  const typed = await ev(`window.__sc.typeIn('split', 'PING_SPLIT 请回复')`);
  check('分屏输入框能输入', typed === 'PING_SPLIT 请回复', JSON.stringify(typed));
  await ev(`(() => { const b = document.querySelector('[data-testid="split-pane"] [data-testid="composer-send"]'); if (b) window.__sc.click(b); return !!b; })()`);
  console.log('  [gateway] 已收到 ' + requests.length + ' 个请求' + (requests.length ? '，最近一条用户消息=' + JSON.stringify(requests.at(-1).userText) : ''));
  const mid = await waitFor(`(() => {
    const s = window.__sc.splitText();
    return s.includes(${JSON.stringify(SPLIT_REPLY.slice(0, 3))}) && !s.includes(${JSON.stringify(SPLIT_REPLY.slice(-2))}) ? s : '';
  })()`, { timeout: 20000, every: 60 });
  check('分屏里能看到流式输出（抓到中间态）', !!mid, mid ? JSON.stringify(mid.slice(-24)) : '没抓到中间态');
  if (mid) {
    check('流到一半：主对话一个字都没串进来', !(await ev('window.__sc.mainText()')).includes(SPLIT_REPLY.slice(0, 3)));
    await shot('03-split-streaming.png');
  }
  const done = await waitFor(`window.__sc.splitText().includes(${JSON.stringify(SPLIT_REPLY)})`, { timeout: 30000 });
  check('分屏里回复完整', done);
  // 回合收尾才会把 assistant 落盘：等它落盘再比两边，避免拿「还在流」的中间态下结论
  const cAfter = await waitFor(`window.finalcheck.sessions.open(${JSON.stringify(C)}).then((s) => s.messages.some((m) => m.role === 'assistant' && String(m.content || '').includes(${JSON.stringify(SPLIT_REPLY)})) ? s.messages.map((m) => m.role + ':' + String(m.content || '').slice(0, 12)) : null)`, { timeout: 30000 });
  check('回复结束后主对话仍然没有这段话', !(await ev('window.__sc.mainText()')).includes(SPLIT_REPLY.slice(0, 3)));
  if (!done || !Array.isArray(cAfter)) {
    const pane = await ev(`({
      text: window.__sc.splitText().replace(/\\s+/g, ' ').slice(-200),
      note: document.querySelector('[data-testid="split-pane"] [role="status"]')?.textContent || '',
      busy: !!document.querySelector('[data-testid="split-pane"] [data-testid="composer-send"]')?.disabled
    })`);
    console.log('  [diag] 分屏=' + JSON.stringify(pane) + ' 网关请求=' + JSON.stringify(requests.slice(-6)));
  }
  check('消息落在了分屏那条会话（丙）', Array.isArray(cAfter) && cAfter.some((x) => x.startsWith('user:PING_SPLIT')) && cAfter.some((x) => x.includes(SPLIT_REPLY.slice(0, 4))), JSON.stringify(cAfter));
  const aAfter = await ev(`window.finalcheck.sessions.open(${JSON.stringify(A)}).then((s) => s.messages.length)`);
  check('甲会话没有被写入', aAfter === aBefore, `${aBefore} → ${aAfter}`);

  // 反向：主对话发消息，分屏不串
  await ev(`window.__sc.typeIn('main', 'PING_MAIN 请回复')`);
  const mainSend = await ev(`(() => { const b = document.querySelector('main.chat-veil [data-testid="composer-send"]'); if (b) window.__sc.click(b); return !!b; })()`);
  check('主对话有输入框（有历史才有）', mainSend === true);
  const mainDone = await waitFor(`window.__sc.mainText().includes(${JSON.stringify(MAIN_REPLY)})`, { timeout: 30000 });
  check('主对话发消息有回复', mainDone);
  check('主对话的回复没串进分屏', !(await ev('window.__sc.splitText()')).includes(MAIN_REPLY));

  /* ③b 正在运行的会话分屏：实时流原位替换磁盘上的 pending 回复，不多画一条、不误标「已中断」 */
  const historyOf = (sid) => `window.finalcheck.sessions.open(${JSON.stringify(sid)}).then((s) => s.messages.map((m) => m.role + ':' + String(m.content || '').slice(0, 24)))`;
  await ev(`(() => { window.__sc.click(document.querySelector('[data-testid="split-close"]')); return true; })()`);
  await waitFor('window.__sc.pane() === null');
  await ev(`(() => { window.__sc.click(window.__sc.row(${JSON.stringify(C)})); return true; })()`);
  await waitFor(`window.__sc.mainText().includes(${JSON.stringify(SPLIT_REPLY)})`); // 等丙会话真正打开：切会话会换掉输入框草稿，太早打字会被清掉
  await ev(`window.__sc.typeIn('main', 'PING_SPLIT 后台运行')`);
  await ev(`(() => { const b = document.querySelector('main.chat-veil [data-testid="composer-send"]'); if (b) window.__sc.click(b); return !!b; })()`);
  check('丙会话在主对话里起了一个回合', await waitFor(`document.querySelector('main.chat-veil [title="停止本回合"]') !== null`, { timeout: 8000 }));
  await ev(`(() => { window.__sc.click(window.__sc.row(${JSON.stringify(A)})); return true; })()`); // 主对话切走，丙在后台继续跑
  await waitFor(`window.__sc.mainText().includes('甲会话里的回答')`);
  await ev(`(() => { window.__sc.click(window.__sc.grip(${JSON.stringify(C)})); return true; })()`);
  const attached = await waitFor(`(() => { const t = window.__sc.splitText(); return window.__sc.paneShown() && t.includes('后台运行') ? t : ''; })()`, { timeout: 8000, every: 60 });
  const live = await ev(`(() => ({
    assistantRows: document.querySelectorAll('[data-testid="split-pane"] [data-testid="message-scroll"] .border-l-2').length,
    text: window.__sc.splitText(),
    stopBtn: !!document.querySelector('[data-testid="split-pane"] [title="停止本回合"]')
  }))()`);
  // 丙的历史：2 条旧回答 + 这条正在跑的 = 3 行；多一行就是「pending 副本 + 实时流」画了两份
  check('正在跑的会话分屏：只有一条正在输出的回复（没有重复）', !!attached && live.assistantRows === 3, `回答行数=${live.assistantRows}`);
  check('没有把正在跑的那条误标成「已中断」', !!attached && !live.text.includes('已中断'));
  check('分屏显示它在运行（停止键在）', live.stopBtn === true);
  // 它在跑的时候再发一条 → 进队列（回合进行中「发送」键变成了「停止」键，按回车才是排队）
  await ev(`window.__sc.typeIn('split', '排队消息甲')`);
  await ev(`window.__sc.pressEnter('split')`);
  check('运行中发的消息进了队列（没有报「正在运行」）', await waitFor(`document.querySelector('[data-testid="split-pane"] [data-testid="queue-item"]')?.textContent.includes('排队消息甲')`, { timeout: 5000 }));
  await shot('07-split-running-attached.png');
  // 外部回合结束 → 队列自动发出 → 又一轮回复
  const pumped = await waitFor(`${historyOf(C)}.then((h) => (h.some((x) => x.startsWith('user:排队消息甲')) && h.some((x, i) => x.startsWith('user:排队消息甲') && (h[i + 1] || '').startsWith('assistant'))) ? h : null)`, { timeout: 40000 });
  check('回合结束后队列里的消息自动发出并得到回复', Array.isArray(pumped), JSON.stringify((pumped || []).slice(-4)));
  // 到这里丙会话一共 4 条回答：预置的 1 条 + 上面 3 轮。多一行就是「磁盘 pending 副本 + 实时流」画了两份
  const counted = await waitFor(`(() => {
    const rows = document.querySelectorAll('[data-testid="split-pane"] [data-testid="message-scroll"] .border-l-2').length;
    const hits = (window.__sc.splitText().match(new RegExp(${JSON.stringify(SPLIT_REPLY)}, 'g')) || []).length;
    return rows === 4 ? { rows, hits } : null;
  })()`, { timeout: 15000 });
  check('分屏里每轮回复各一条（没有多画）', counted?.rows === 4 && counted.hits === 2, JSON.stringify(counted));
  // 「排队消息甲」那一轮的对话请求：前一条必须是这一轮刚跑完的回答（用的是最新历史，不是回合开始前的旧盘）。
  // 取「最后一条 user 是它」的第一个请求：回合后的摘要请求里也会出现这段文字，不能拿那个判断
  const isTurnFor = (r, text) => { const u = [...r.msgs].reverse().find((m) => m.role === 'user'); return !!u && u.text.includes(text); };
  const qReq = requests.find((r) => isTurnFor(r, '排队消息甲'));
  const qIdx = qReq ? qReq.msgs.findLastIndex((m) => m.role === 'user' && m.text.includes('排队消息甲')) : -1;
  const before = qIdx > 0 ? qReq.msgs[qIdx - 1] : null;
  check('排队消息是用最新历史发出去的（带着刚跑完的回答）', !!before && before.role === 'assistant' && before.text.includes(SPLIT_REPLY),
    before ? `${before.role}:${before.text.slice(0, 20)}` : '没抓到这次请求');

  /* ③c 点停止后队列不自动发；盘上存的排队消息恢复成「待发送」，取回编辑连粘贴块一起还 */
  await ev(`window.__sc.typeIn('split', 'PING_SPLIT 这一轮会被停止')`);
  await ev(`(() => { const b = document.querySelector('[data-testid="split-pane"] [data-testid="composer-send"]'); if (b) window.__sc.click(b); return !!b; })()`);
  check('又起了一轮', await waitFor(`document.querySelector('[data-testid="split-pane"] [title="停止本回合"]') !== null`, { timeout: 8000 }));
  await ev(`window.__sc.typeIn('split', '停止后的排队消息')`);
  await ev(`window.__sc.pressEnter('split')`);
  check('第二条进了队列', await waitFor(`document.querySelector('[data-testid="split-pane"] [data-testid="queue-item"]')?.textContent.includes('停止后的排队消息')`, { timeout: 5000 }));
  await ev(`(() => { const b = document.querySelector('[data-testid="split-pane"] [title="停止本回合"]'); if (b) window.__sc.click(b); return !!b; })()`);
  check('停止后回合收尾', await waitFor(`!document.querySelector('[data-testid="split-pane"] [title="停止本回合"]')`, { timeout: 15000 }));
  await sleep(1800); // 给「自动发下一条」留出时间——它不该发生
  check('停止后队列不自动发（仍留在队列里）', await ev(`document.querySelector('[data-testid="split-pane"] [data-testid="queue-item"]')?.textContent.includes('停止后的排队消息') === true`));
  check('「停止后的排队消息」没有被发出去', !((await ev(historyOf(C))) || []).some((x) => x.startsWith('user:停止后的排队消息')));
  await shot('08-split-stopped-queue-held.png');
  await ev(`(() => { const b = document.querySelector('[data-testid="split-pane"] [data-testid="queue-send"]'); if (b) window.__sc.click(b); return !!b; })()`);
  check('点「发送」才发出这条', await waitFor(`${historyOf(C)}.then((h) => h.some((x) => x.startsWith('user:停止后的排队消息')))` , { timeout: 15000 }));
  await waitFor(`!document.querySelector('[data-testid="split-pane"] [title="停止本回合"]')`, { timeout: 30000 });

  // 关掉分屏 → 往盘上放一条排队消息 → 重新分屏：恢复成「待发送」，不自动发
  await ev(`(() => { window.__sc.click(document.querySelector('[data-testid="split-close"]')); return true; })()`);
  await waitFor('window.__sc.pane() === null');
  await ev(`window.finalcheck.sessions.queueSave(${JSON.stringify(C)}, [{ id: 'q-seed', text: '盘上存的排队消息', pasted: ['粘贴块里的长文本'], previews: [] }]).then(() => true)`);
  await ev(`(() => { window.__sc.click(window.__sc.grip(${JSON.stringify(C)})); return true; })()`);
  check('重新分屏：盘上的排队消息恢复了', await waitFor(`document.querySelector('[data-testid="split-pane"] [data-testid="queue-item"]')?.textContent.includes('盘上存的排队消息')`, { timeout: 8000 }));
  await sleep(1800);
  check('恢复出来的排队消息不自动发（待发送）', !((await ev(historyOf(C))) || []).some((x) => x.startsWith('user:盘上存的排队消息')));
  await ev(`(() => { const b = document.querySelector('[data-testid="split-pane"] [data-testid="queue-edit"]'); if (b) window.__sc.click(b); return !!b; })()`);
  const taken = await ev(`({
    input: document.querySelector('[data-testid="split-pane"] textarea')?.value || '',
    pasted: [...document.querySelectorAll('[data-testid="split-pane"] [data-testid="pasted-card"]')].map((e) => e.textContent).join('|'),
    queueLeft: !!document.querySelector('[data-testid="split-pane"] [data-testid="queue-item"]')
  })`);
  check('取回编辑：打的字和粘贴块都回到输入框', taken.input === '盘上存的排队消息' && taken.pasted.includes('粘贴块里的长文本') && taken.queueLeft === false, JSON.stringify(taken));
  check('取回后盘上的队列清空', JSON.stringify(await ev(`window.finalcheck.sessions.queueGet(${JSON.stringify(C)})`)) === '[]');
  await ev(`(() => { const ta = document.querySelector('[data-testid="split-pane"] textarea'); Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, 'value').set.call(ta, ''); ta.dispatchEvent(new Event('input', { bubbles: true })); return true; })()`);

  /* ④ 行宽不够 → 面板隐藏但组件还在（草稿不丢） */
  await ev(`window.__sc.typeIn('split', '窗口变窄也不丢的草稿')`);
  await cdp('Emulation.setDeviceMetricsOverride', { width: 900, height: 800, deviceScaleFactor: 0, mobile: false });
  await sleep(500);
  const narrow = await ev(`({ shown: window.__sc.paneShown(), inDom: !!window.__sc.pane(), hiddenClass: window.__sc.paneHiddenClass(), row: Math.round(document.querySelector('.fc-chat-row').getBoundingClientRect().width) })`);
  check('行宽不够 → 分屏面板隐藏', narrow.shown === false && narrow.inDom === true, JSON.stringify(narrow));
  check('隐藏是 CSS 容器查询做的（组件没卸载，也没加 .hidden）', narrow.hiddenClass === false);
  await shot('04-split-narrow-hidden.png');
  await cdp('Emulation.clearDeviceMetricsOverride');
  const back = await waitFor('window.__sc.paneShown()');
  check('拉宽后面板回来', back);
  check('草稿还在', (await ev('window.__sc.splitDraft()')) === '窗口变窄也不丢的草稿', JSON.stringify(await ev('window.__sc.splitDraft()')));
  await shot('05-split-wide-back.png');

  /* ④b 两列右栏：每个会话自己的右栏（主对话一列 + 分屏一列，同屏可见） */
  await cdp('Emulation.setDeviceMetricsOverride', { width: 1920, height: 1000, deviceScaleFactor: 0, mobile: false });
  await sleep(500);
  await ev(`(() => { const b = document.querySelector('[data-testid="rail-open"]'); if (b) window.__sc.click(b); return !!b; })()`);
  await ev(`(() => { const b = document.querySelector('[data-testid="split-rail-open"]'); if (b) window.__sc.click(b); return !!b; })()`);
  const paneExpr = (sid) => `[...document.querySelectorAll('[data-testid="rail-pane"]')].find((p) => p.dataset.railSession === ${JSON.stringify(sid)})`;
  const two = await waitFor(`(() => {
    const panes = [...document.querySelectorAll('[data-testid="rail-pane"]')];
    return panes.length === 2 ? panes.map((p) => ({ sid: p.dataset.railSession, left: Math.round(p.getBoundingClientRect().left), right: Math.round(p.getBoundingClientRect().right), w: Math.round(p.getBoundingClientRect().width) })) : null;
  })()`, { timeout: 8000 });
  check('两列右栏同时在：主对话一列、分屏一列', Array.isArray(two) && two.length === 2, JSON.stringify(two));
  if (!two) throw new Error('两列右栏没出现：' + JSON.stringify(two));
  check('两列都归自己的会话', two[0].sid === A && two[1].sid === C, JSON.stringify(two.map((p) => p.sid)));
  check('两列都展开（1920 宽下各 ≥300）', two.every((p) => p.w >= 300), JSON.stringify(two.map((p) => p.w)));
  const order = await ev(`(() => {
    const mainEl = document.querySelector('main.chat-veil');
    const pane = document.querySelector('[data-testid="split-pane"]');
    const panes = [...document.querySelectorAll('[data-testid="rail-pane"]')].map((p) => ({ left: Math.round(p.getBoundingClientRect().left), right: Math.round(p.getBoundingClientRect().right) }));
    return {
      mainRight: mainEl ? Math.round(mainEl.getBoundingClientRect().right) : null,
      splitLeft: pane ? Math.round(pane.getBoundingClientRect().left) : null,
      splitRight: pane ? Math.round(pane.getBoundingClientRect().right) : null,
      panes
    };
  })()`);
  check('排布是「主对话 → 主对话栏 → 分屏 → 分屏栏」', order.mainRight != null && order.splitLeft != null && Math.abs(order.panes[0].left - order.mainRight) <= 1 && Math.abs(order.panes[0].right - order.splitLeft) <= 1 && Math.abs(order.panes[1].left - order.splitRight) <= 1, JSON.stringify(order));

  // 主对话栏选浏览器 → 网页画面归它；分屏栏再选浏览器 → 画面切过去，主对话栏变成「在另一栏」占位
  await ev(`(() => { const p = ${paneExpr(A)}; const b = p && p.querySelector('[data-testid="rail-launch-browser"]'); if (b) window.__sc.click(b); return !!b; })()`);
  check('主对话栏选了浏览器 → 立刻显示网页画面（不是占位）', await waitFor(`!!(${paneExpr(A)})?.querySelector('[data-browser-box]') && !(${paneExpr(A)})?.querySelector('[data-testid="browser-panel-not-owner"]')`, { timeout: 8000 }));
  await ev(`(() => { const p = ${paneExpr(C)}; const b = p && p.querySelector('[data-testid="rail-launch-browser"]'); if (b) window.__sc.click(b); return !!b; })()`);
  check('分屏栏也选了浏览器 → 原生画面切到分屏那一栏', await waitFor(`!!(${paneExpr(C)})?.querySelector('[data-browser-box]') && !(${paneExpr(C)})?.querySelector('[data-testid="browser-panel-not-owner"]')`, { timeout: 8000 }));
  check('主对话栏改为「画面在另一栏」占位（同屏只显示一栏的网页）', await waitFor(`!!(${paneExpr(A)})?.querySelector('[data-testid="browser-panel-not-owner"]')`, { timeout: 8000 }));
  await shot('10-two-rails-browser-owner.png');
  await ev(`(() => { const p = ${paneExpr(A)}; const b = p && p.querySelector('[data-testid="browser-panel-claim"]'); if (b) window.__sc.click(b); return !!b; })()`);
  check('点「把网页画面切到这一栏」→ 画面切回主对话栏', await waitFor(`!(${paneExpr(A)})?.querySelector('[data-testid="browser-panel-not-owner"]') && !!(${paneExpr(C)})?.querySelector('[data-testid="browser-panel-not-owner"]')`, { timeout: 8000 }));

  // 分屏会话里 AI 产出文件 → 产物 tab 落在分屏自己那栏，不混进主对话栏
  await ev(`window.__sc.typeIn('split', '产出文件')`);
  await ev(`(() => { const b = document.querySelector('[data-testid="split-pane"] [data-testid="composer-send"]'); if (b) window.__sc.click(b); return !!b; })()`);
  const tabInSplit = await waitFor(`!![...(${paneExpr(C)}).querySelectorAll('[data-rail-tab]')].find((t) => t.dataset.railKind === 'artifact')`, { timeout: 30000 });
  check('分屏里 AI 产出文件 → 产物 tab 落在分屏自己的右栏', tabInSplit === true);
  check('主对话栏没有被塞进分屏的产物', await ev(`![...(${paneExpr(A)}).querySelectorAll('[data-rail-tab]')].some((t) => t.dataset.railKind === 'artifact')`));
  await shot('09-two-rails.png');

  // 大图 →「在右栏打开」：重构时漏改的 setRailCollapsed 就在这里（点了必抛 ReferenceError，产物打不开）
  await ev(`window.dispatchEvent(new CustomEvent('fc:lightbox', { detail: { items: [{ src: 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP4z8DwHwAFAAH/28bYAAAAAElFTkSuQmCC', name: '图表.png', path: ${JSON.stringify(imagePath)} }], index: 0 } }))`);
  check('点开大图', await waitFor(`!!document.querySelector('[data-testid="image-lightbox"]')`, { timeout: 5000 }));
  const railBtn = await ev(`(() => {
    const box = document.querySelector('[data-testid="image-lightbox"]');
    const btn = box && [...box.querySelectorAll('button')].find((b) => b.textContent.trim() === '在右栏打开');
    if (btn) window.__sc.click(btn);
    return !!btn;
  })()`);
  check('大图里「在右栏打开」没崩（0.43.0 漏改的那个死函数）', railBtn === true && await waitFor(`!document.querySelector('[data-testid="image-lightbox"]')`, { timeout: 5000 }));
  check('「在右栏打开」真的在主对话栏开了产物 tab', await waitFor(`!![...(${paneExpr(A)}).querySelectorAll('[data-rail-tab]')].find((t) => t.dataset.railKind === 'artifact')`, { timeout: 8000 }));
  await shot('11-lightbox-open-in-rail.png');

  // 窗口缩回 1280：两列自动收成窄条（标签还在，点一下就能展开）
  await cdp('Emulation.clearDeviceMetricsOverride');
  await sleep(600);
  const strips = await ev(`[...document.querySelectorAll('[data-testid="rail-pane"]')].map((p) => ({ sid: p.dataset.railSession, w: Math.round(p.getBoundingClientRect().width) }))`);
  check('窄窗口下两列右栏收成窄条（不是消失）', Array.isArray(strips) && strips.length === 2 && strips.every((p) => p.w <= 60), JSON.stringify(strips));

  /* ⑤ ⇄ 对调 / × 关闭 */
  await ev(`(() => { window.__sc.click(document.querySelector('[data-testid="split-switch"]')); return true; })()`);
  const swapped = await waitFor(`window.__sc.mainText().includes('丙会话里的回答') && window.__sc.paneShown() && window.__sc.splitText().includes('甲会话里的回答')`);
  check('⇄ 两边对调：丙成了主对话、甲去了右边', swapped, `分屏标题=${JSON.stringify(await ev('window.__sc.paneTitle()'))}`);
  check('对调后主对话里的丙历史还在', await ev(`window.__sc.mainText().includes(${JSON.stringify(SPLIT_REPLY)})`));
  check('新当前会话（丙）那一行不再出 ⫴', await ev(`window.__sc.grip(${JSON.stringify(C)}) === null`));
  check('甲会话行重新出了 ⫴', await ev(`!!window.__sc.grip(${JSON.stringify(A)})`));
  await shot('06-split-swapped.png');
  await ev(`(() => { window.__sc.click(document.querySelector('[data-testid="split-close"]')); return true; })()`);
  check('× 关闭分屏', await waitFor('window.__sc.pane() === null'));
  check('关闭后主对话不变', await ev(`window.__sc.mainText().includes('丙会话里的回答')`));

  /* ⑥ 手机网页：不分屏。侧栏在手机上本来就不出 ⫴（按 window.__FC_MOBILE__ 渲染时判断），
        这里在运行时才打标记，侧栏那颗按钮还在——正好用来验证 App 这一层的兜底：点它 = 普通打开 */
  await ev(`window.__FC_MOBILE__ = true`);
  await ev(`(() => { const grip = window.__sc.grip(${JSON.stringify(B)}); if (grip) window.__sc.click(grip); return true; })()`);
  const mobileOpened = await waitFor(`window.__sc.mainText().includes('乙的第二问')`);
  check('手机网页：点 ⫴ 不分屏，直接打开那条会话', mobileOpened && (await ev('window.__sc.pane() === null')));
  await ev(`window.__FC_MOBILE__ = false`);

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
  await sleep(600);
  process.exit(process.exitCode || 0);
}
