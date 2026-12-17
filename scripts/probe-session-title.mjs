// 0.40.2 会话命名探针（真 Electron + 本地模拟网关，确定性）：
// 用户反馈：「信息发出来还叫 New session，我点其他会话才刷新」。
// 模拟一轮要跑 15 秒的回答，验收：
//   T1 发出后 3 秒内，侧栏里这个会话就不叫「新会话 / New session」了（先用第一句话当临时名）
//   T2 回答还没结束，AI 起的正式标题就已经显示在侧栏
//   T3 回答结束后标题不再变（不闪第二次）
// 用法：cd desktop && npx electron-vite build；然后 node scripts/probe-session-title.mjs
import { spawn, execFileSync } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { startGateway } from './sim/gateway.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));
const appRoot = path.resolve(process.argv.find((a) => a.startsWith('--root='))?.slice(7) || root);
const out = path.join(root, '.tmp', 'probe-session-title', path.basename(appRoot));
const userData = path.join(out, 'user-data');
const projectDir = path.join(out, 'project');
const PORT = Number(process.argv.find((a) => a.startsWith('--port='))?.slice(7) || 9369);
await rm(out, { recursive: true, force: true }).catch(() => {});
mkdirSync(userData, { recursive: true });
mkdirSync(path.join(projectDir, '.finalcheck', 'sessions'), { recursive: true });

const TITLE = '整理实验报告模板';
const FIRST = '帮我把这三份实验报告的格式统一一下，按模板1来';
let answerDoneAt = 0;
const gw = await startGateway({
  mode: 'script',
  respond: async (body, { kind }) => {
    if (kind === 'title') return { content: TITLE };
    if (kind !== 'main') return null;
    await sleep(15000); // 一轮很长的回答
    answerDoneAt = Date.now();
    return { content: '好的，格式已经统一。PROBE-DONE' };
  }
});
writeFileSync(path.join(userData, 'config.json'), JSON.stringify({
  providers: [{ id: 'p-ui', name: 'Probe', baseUrl: gw.url, apiFormat: 'chat-completions', apiKey: 'k', models: [{ id: 'ui-model', contextWindow: 200000 }], enabled: true }],
  activeProviderId: 'p-ui', activeModel: 'ui-model', language: 'zh', theme: 'dark', permissionMode: 'full'
}, null, 2), 'utf8');
writeFileSync(path.join(userData, 'projects.json'), JSON.stringify({ projects: [{ id: 'p', name: 'p', path: projectDir }], activeId: 'p' }));

const electronExe = path.join(appRoot, 'desktop', 'node_modules', 'electron', 'dist', 'electron.exe');
const { ELECTRON_RUN_AS_NODE: _n, ...env } = process.env;
const child = spawn(electronExe, [path.join(appRoot, 'desktop'), `--remote-debugging-port=${PORT}`, `--user-data-dir=${userData}`, '--no-first-run'], {
  env: { ...env, FINALCHECK_UI_SELFCHECK: '1', FINALCHECK_CONFIG_FILE: path.join(userData, 'config.json'),
    FINALCHECK_PROJECTS_FILE: path.join(userData, 'projects.json'), FINALCHECK_HOOKS_FILE: path.join(userData, 'hooks.json'),
    FINALCHECK_SESSIONS_DIR: path.join(projectDir, '.finalcheck', 'sessions'), FINALCHECK_DEFAULT_PROJECT: projectDir },
  stdio: 'ignore'
});
const results = [];
const record = (n, ok, d) => { results.push({ n, ok, d }); console.log(`${ok ? 'PASS' : 'FAIL'}  ${n}  ${String(d ?? '').slice(0, 200)}`); };
let ws = null;
try {
  let page = null;
  for (let i = 0; i < 90 && !page; i++) {
    await sleep(500);
    try { page = (await (await fetch(`http://127.0.0.1:${PORT}/json/list`)).json()).find((t) => t.type === 'page' && String(t.url).startsWith('file:')); } catch { /* 等 */ }
  }
  if (!page) throw new Error('CDP 没起来');
  ws = new WebSocket(page.webSocketDebuggerUrl); let seq = 0; const pending = new Map();
  await new Promise((r, j) => { ws.onopen = r; ws.onerror = () => j(new Error('ws')); });
  ws.onmessage = (m) => { const g = JSON.parse(m.data); const p = pending.get(g.id); if (p) { pending.delete(g.id); p(g.result); } };
  const ev = (x) => new Promise((res) => { const id = ++seq; pending.set(id, (r) => res(r?.result?.value)); ws.send(JSON.stringify({ id, method: 'Runtime.evaluate', params: { expression: x, returnByValue: true, awaitPromise: true } })); });
  for (let i = 0; i < 40 && !(await ev(`!!document.querySelector('textarea')`)); i++) await sleep(500);
  await sleep(800);
  // 侧栏（aside / nav）里的文字
  const sidebar = `(() => { const el = document.querySelector('aside') || document.querySelector('nav') || document.body; return el.innerText; })()`;
  await ev(`(() => { const ta = document.querySelector('textarea'); ta.focus();
    const set = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set;
    set.call(ta, ${JSON.stringify(FIRST)}); ta.dispatchEvent(new Event('input', { bubbles: true })); })()`);
  await sleep(250);
  const sentAt = Date.now();
  await ev(`document.querySelector('textarea').dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }))`);
  let provisionalAt = 0; let titleAt = 0;
  while (Date.now() - sentAt < 30000) {
    const txt = String(await ev(sidebar) || '');
    if (!provisionalAt && txt.includes(FIRST.slice(0, 8))) provisionalAt = Date.now();
    if (!titleAt && txt.includes(TITLE)) titleAt = Date.now();
    if (answerDoneAt && titleAt) break;
    await sleep(200);
  }
  await sleep(3000);
  const after = String(await ev(sidebar) || '');
  record('T1 发出后 3 秒内侧栏就有名字（不再是 New session）', (provisionalAt && provisionalAt - sentAt < 3000) || (titleAt && titleAt - sentAt < 3000), `临时名 ${provisionalAt ? provisionalAt - sentAt : '-'}ms，AI 标题 ${titleAt ? titleAt - sentAt : '-'}ms`);
  record('T2 回答还没结束，AI 起的标题已经在侧栏', titleAt > 0 && answerDoneAt > 0 && titleAt < answerDoneAt, `标题 ${titleAt ? titleAt - sentAt : '-'}ms / 回答结束 ${answerDoneAt ? answerDoneAt - sentAt : '-'}ms`);
  record('T3 回答结束后标题保持不变', after.includes(TITLE), '');
  const failed = results.filter((r) => !r.ok);
  console.log(`\n=== 会话命名 ${failed.length === 0 ? '全过' : failed.length + ' 项失败'}（${results.length - failed.length}/${results.length}）===`);
  process.exitCode = failed.length ? 1 : 0;
} catch (e) {
  console.error('[FATAL]', e?.message || e); process.exitCode = 1;
} finally {
  try { ws?.close(); } catch { /* 已关 */ }
  try { execFileSync('taskkill', ['/PID', String(child.pid), '/T', '/F'], { stdio: 'ignore' }); } catch { /* 已退 */ }
  try { await gw.close(); } catch { /* 已关 */ }
  process.exit(process.exitCode || 0);
}
