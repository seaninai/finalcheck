// 0.40「像人一样用内置浏览器」端到端探针（真 Electron + 本地模拟网关 + 模拟学习通站点，确定性、不花模型钱）。
// 复现用户真机：AI 先开了一个标签；用户自己在右栏「＋」开新标签、登录、打开作业页；然后说「打开好了，你看」。
// 逐项验收：
//   H1 用户自己开的标签，AI 不 navigate 直接读到（自动跟随用户正看着的标签）
//   H2 点作业（window.open 开新标签）→ 自动切到新标签，并附上新页面正文（题眼编号在 160 字之后）
//   H3 拿列表页的 ref 点下一项 → 自动切回列表标签执行，再开新标签
//   H4 browser_tabs 能列出标签，标出用户在看哪个 / AI 在操作哪个
//   H5 快照里的链接是完整的（带 enc 的 180+ 字地址，不再截成 80 字）
//   H6 browser_back 回到上一页；H7 browser_scroll / browser_press 正常
//   H8 鼠标 UI：点击时页面里出现鼠标（截图存档给人看）；H9 截图前鼠标自动藏起来
// 用法：cd desktop && npx electron-vite build；然后 node scripts/probe-browser-human.mjs
import { spawn } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { startGateway } from './sim/gateway.mjs';
import { startLms, listUrl } from './bench-browser-lms.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));
const appRoot = path.resolve(process.argv.find((a) => a.startsWith('--root='))?.slice(7) || root);
const out = path.join(root, '.tmp', 'probe-browser-human', path.basename(appRoot));
const userData = path.join(out, 'user-data');
const projectDir = path.join(out, 'project');
const PORT = Number(process.argv.find((a) => a.startsWith('--port='))?.slice(7) || 9368);
await rm(out, { recursive: true, force: true }).catch(() => {});
mkdirSync(userData, { recursive: true });
mkdirSync(path.join(projectDir, '.finalcheck', 'sessions'), { recursive: true });

const lms = await startLms();
// 0.40.1：永远加载不完的页面（x.com 直连那种）——主体出来但有个脚本永不返回 / 整个地址都没响应
const { createServer } = await import('node:http');
const hangSrv = createServer((req, res) => {
  if (req.url === '/hang-sub') { res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }); return res.end('<title>半加载</title><h1>主体出来了</h1><script src="/never"></script>'); }
  /* /never：不回应，挂着 */
});
await new Promise((r) => hangSrv.listen(0, '127.0.0.1', r));
const HANG = 'http://127.0.0.1:' + hangSrv.address().port;
const SITE = lms.base;
const results = [];
const record = (n, ok, d) => { results.push({ n, ok, d: String(d ?? '').slice(0, 600) }); console.log(`${ok ? 'PASS' : 'FAIL'}  ${n}  ${String(d ?? '').slice(0, 260)}`); };
const targets = async () => { try { return await (await fetch(`http://127.0.0.1:${PORT}/json/list`)).json(); } catch { return []; } };
function connect(wsUrl) {
  const ws = new WebSocket(wsUrl); let seq = 0; const pending = new Map();
  const ready = new Promise((r, j) => { ws.onopen = r; ws.onerror = () => j(new Error('ws')); });
  ws.onmessage = (m) => { const g = JSON.parse(m.data); const p = pending.get(g.id); if (!p) return; pending.delete(g.id); g.error ? p.rej(new Error(JSON.stringify(g.error))) : p.res(g.result); };
  const cdp = (method, params = {}) => new Promise((res, rej) => {
    const id = ++seq; pending.set(id, { res, rej }); ws.send(JSON.stringify({ id, method, params }));
    setTimeout(() => { if (pending.has(id)) { pending.delete(id); rej(new Error('timeout ' + method)); } }, 30000);
  });
  const ev = async (x) => (await cdp('Runtime.evaluate', { expression: x, returnByValue: true, awaitPromise: true }))?.result?.value;
  return { ready, cdp, ev, close: () => ws.close() };
}
const railShot = async (urlPart, name) => {
  const t = (await targets()).find((x) => x.type === 'page' && String(x.url).includes(urlPart));
  if (!t) return null;
  const c = connect(t.webSocketDebuggerUrl); await c.ready;
  try {
    const r = await c.cdp('Page.captureScreenshot', { format: 'png' });
    writeFileSync(path.join(out, name), Buffer.from(r.data, 'base64'));
    // 鼠标元素在不在、显不显示（closed shadow root 里的内容看不到，只看宿主）
    return await c.ev(`(() => { const h = document.querySelector('fc-ai-cursor'); return h ? h.style.display || 'block' : 'none-element'; })()`);
  } finally { c.close(); }
};

// ---- 模拟模型：按「最后一条用户消息之后已有几次工具结果」推进剧本 ----
const seen = {};
const toolResults = (msgs) => { const k = msgs.findIndex((m) => m.role === 'user' && String(m.content).includes('我登录好了')); const i = k >= 0 ? k : msgs.map((m) => m.role).lastIndexOf('user'); return msgs.slice(i + 1).filter((m) => m.role === 'tool').map((m) => { try { return JSON.parse(m.content); } catch { return { raw: m.content }; } }); };
const refOf = (tree, name) => (String(tree || '').match(new RegExp(`${name}[^\\n]*\\[ref=([^\\]]+)\\]`)) || String(tree || '').match(new RegExp(`\\[ref=([^\\]]+)\\][^\\n]*${name}`)) || [])[1];
const gw = await startGateway({
  mode: 'script',
  respond: async (body, { kind }) => {
    if (kind !== 'main') return null;
    const msgs = body.messages;
    const lastUser = msgs.some((m) => m.role === 'user' && String(m.content).includes('我登录好了')) ? '我登录好了' : String([...msgs].reverse().find((m) => m.role === 'user')?.content || '');
    const done = toolResults(msgs);
    if (lastUser.includes('我先在右边登录')) {
      if (!done.length) return { toolCalls: [{ name: 'browser_navigate', args: { url: `${SITE}/` } }] };
      return { content: '已打开，等你登录。' };
    }
    // 第二句：用户自己开好了作业页
    const step = done.length;
    const last = done.at(-1);
    if (step === 0) return { toolCalls: [{ name: 'browser_read_text', args: {} }] };
    if (step === 1) { seen.read = last; return { toolCalls: [{ name: 'browser_snapshot', args: {} }] }; }
    if (step === 2) {
      seen.listSnap = last;
      const ref = refOf(last?.tree, '第二章作业');
      seen.ref2 = ref; seen.ref3 = refOf(last?.tree, '第三章作业');
      return { toolCalls: [{ name: 'browser_click', args: { ref, action_summary: '点开第二章作业' } }] };
    }
    if (step === 3) {
      seen.click2 = last;
      seen.cursorDisplay = await railShot('workId=41002', 'cursor-newtab.png');
      seen.cursorList = await railShot('mycourse/stu', 'cursor-click-list.png');
      return { toolCalls: [{ name: 'browser_click', args: { ref: seen.ref3, action_summary: '点开第三章作业' } }] };
    }
    if (step === 4) { seen.click3 = last; return { toolCalls: [{ name: 'browser_tabs', args: { action: 'list' } }] }; }
    if (step === 5) { seen.tabs = last; return { toolCalls: [{ name: 'browser_navigate', args: { url: `${SITE}/` } }] }; }
    if (step === 6) { seen.home = last; return { toolCalls: [{ name: 'browser_back', args: {} }] }; }
    if (step === 7) { seen.back = last; return { toolCalls: [{ name: 'browser_scroll', args: { direction: 'down' } }] }; }
    if (step === 8) {
      seen.scroll = last;
      seen.cursorScroll = await railShot('workId=41003', 'cursor-scroll.png');
      return { toolCalls: [{ name: 'browser_press', args: { key: 'Escape' } }] };
    }
    if (step === 9) { seen.press = last; return { toolCalls: [{ name: 'browser_screenshot', args: {} }] }; }
    if (step === 10) {
      const t = (await targets()).find((x) => x.type === 'page' && String(x.url).includes('workId=41003'));
      if (t) { const c = connect(t.webSocketDebuggerUrl); await c.ready; seen.afterShot = await c.ev(`(() => { const h = document.querySelector('fc-ai-cursor'); return h ? h.style.display : 'none-element'; })()`); c.close(); }
      seen.t11 = Date.now();
      return { toolCalls: [{ name: 'browser_navigate', args: { url: HANG + '/hang-sub' } }] };
    }
    if (step === 11) {
      seen.hangSub = last; seen.hangSubMs = Date.now() - seen.t11; seen.t12 = Date.now();
      return { toolCalls: [{ name: 'browser_navigate', args: { url: HANG + '/never' } }] };
    }
    if (step === 12) {
      seen.never = last; seen.neverMs = Date.now() - seen.t12;
      return { content: '作业都看完了：PROBE-DONE' };
    }
    return { content: 'PROBE-DONE' };
  }
});

writeFileSync(path.join(userData, 'config.json'), JSON.stringify({
  providers: [{ id: 'p-ui', name: 'Probe', baseUrl: gw.url, apiFormat: 'chat-completions', apiKey: 'k', models: [{ id: 'ui-model', contextWindow: 200000 }], enabled: true }],
  activeProviderId: 'p-ui', activeModel: 'ui-model', language: 'zh', theme: 'dark', permissionMode: 'full'
}, null, 2), 'utf8');
writeFileSync(path.join(userData, 'projects.json'), JSON.stringify({ projects: [{ id: 'p', name: 'p', path: projectDir }], activeId: 'p' }));

const electronExe = path.join(appRoot, 'desktop', 'node_modules', 'electron', 'dist', 'electron.exe');
void pathToFileURL;
const { ELECTRON_RUN_AS_NODE: _n, ...env } = process.env;
const child = spawn(electronExe, [path.join(appRoot, 'desktop'), `--remote-debugging-port=${PORT}`, `--user-data-dir=${userData}`, '--no-first-run'], {
  env: { ...env, FINALCHECK_UI_SELFCHECK: '1', FINALCHECK_CONFIG_FILE: path.join(userData, 'config.json'),
    FINALCHECK_PROJECTS_FILE: path.join(userData, 'projects.json'), FINALCHECK_HOOKS_FILE: path.join(userData, 'hooks.json'),
    FINALCHECK_SESSIONS_DIR: path.join(projectDir, '.finalcheck', 'sessions'), FINALCHECK_DEFAULT_PROJECT: projectDir },
  stdio: 'ignore'
});

let ui = null;
try {
  let page = null;
  for (let i = 0; i < 90 && !page; i++) { await sleep(500); page = (await targets()).find((t) => t.type === 'page' && String(t.url).startsWith('file:')); }
  if (!page) throw new Error('CDP 没起来');
  ui = connect(page.webSocketDebuggerUrl); await ui.ready;
  for (let i = 0; i < 40 && !(await ui.ev(`!!document.querySelector('textarea')`)); i++) await sleep(500);
  const send = async (text) => {
    await ui.ev(`(() => { const ta = document.querySelector('textarea'); ta.focus();
      const set = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set;
      set.call(ta, ${JSON.stringify(text)}); ta.dispatchEvent(new Event('input', { bubbles: true })); })()`);
    await sleep(250);
    await ui.ev(`document.querySelector('textarea').dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }))`);
  };
  const waitText = async (s, ms = 60000) => { const end = Date.now() + ms; while (Date.now() < end) { if (await ui.ev(`document.body.innerText.includes(${JSON.stringify(s)})`)) return true; await sleep(300); } return false; };
  await send('打开 ' + SITE + '/ ，我先在右边登录');
  if (!(await waitText('已打开，等你登录'))) throw new Error('第一句没跑完');
  // 用户：在右栏点「＋」开一个新标签，登录后打开作业页（AI 原来那个标签还停在登录页）
  const opened = await ui.ev(`window.finalcheck.browserTabOpen(${JSON.stringify(SITE + '/dev-login?to=' + encodeURIComponent(listUrl('')))})`);
  for (let i = 0; i < 30; i++) { await sleep(300); if ((await targets()).some((t) => String(t.url).includes('/mooc2-ans/mycourse/stu'))) break; }
  record('H0 用户在右栏自己开了作业页（新标签）', !!opened?.ok, JSON.stringify(opened).slice(0, 200));
  await sleep(800);
  await send('我登录好了，作业页面也打开好了，你看一下');
  const finished = await waitText('PROBE-DONE', 180000);
  record('H1 AI 不 navigate，直接读到用户开好的作业页（自动跟随用户正看着的标签）',
    seen.read?.ok && seen.read.title === '作业' && /第二章作业/.test(seen.read.text || ''), `title=${seen.read?.title} followed=${seen.read?.followed}`);
  record('H2 点作业 → 自动切到新标签，并附上新页面正文（题眼在 160 字之后）',
    !!seen.click2?.newTab && /HW2-MARLIN/.test(seen.click2?.page?.text || ''), `newTab=${JSON.stringify(seen.click2?.newTab)?.slice(0, 120)} note=${seen.click2?.note}`);
  record('H3 拿列表页的 ref 点下一项 → 自动切回列表标签执行，再开新标签',
    !!seen.click3?.newTab && /HW3-OSPREY/.test(seen.click3?.page?.text || '') && /切回/.test(seen.click3?.followed || ''), `followed=${seen.click3?.followed}`);
  const tabs = seen.tabs?.tabs || [];
  record('H4 browser_tabs 列出标签、标出 AI 在操作哪个', tabs.length >= 4 && tabs.some((t) => t.ai && /41003/.test(t.url)), JSON.stringify(tabs.map((t) => [t.title, t.viewing, t.ai])));
  const hrefs = String(seen.home?.snapshot?.tree || '').match(/href="([^"]+)"/g) || [];
  const courseHref = hrefs.find((h) => h.includes('mycourse/stu')) || '';
  record('H5 快照里的链接是完整的（不再截成 80 字）', courseHref.length > 120 && courseHref.includes('pageHeader=8&v=2'), `${courseHref.length} 字：${courseHref.slice(0, 160)}`);
  record('H6 browser_back 回到上一页', seen.back?.ok && /41003/.test(seen.back?.url || ''), JSON.stringify(seen.back).slice(0, 200));
  record('H7 browser_scroll / browser_press 正常', seen.scroll?.ok === true && seen.press?.ok === true, `scroll=${JSON.stringify(seen.scroll)?.slice(0, 120)} press=${JSON.stringify(seen.press)?.slice(0, 80)}`);
  record('H8 点击时页面里出现给人看的鼠标（截图：cursor-click-list.png / cursor-newtab.png）', seen.cursorDisplay === 'block' && seen.cursorList === 'block', `newTab=${seen.cursorDisplay} list=${seen.cursorList}`);
  record('H9 截图前鼠标自动藏起来（不干扰 AI 判断页面）', seen.afterShot === 'none', `display=${seen.afterShot}`);
  record('H11 有资源永远不返回的页面：主体出来后不再死等（约 8 秒内返回并说明）', seen.hangSub?.ok === true && seen.hangSubMs < 20000 && /资源 8 秒还没加载完/.test(seen.hangSub?.note || ''), `${seen.hangSubMs}ms ${JSON.stringify(seen.hangSub)?.slice(0, 160)}`);
  record('H12 完全没响应的地址：约 30 秒报超时，不再卡住整个回合', seen.never?.ok === false && seen.neverMs < 45000 && /没有任何响应/.test(seen.never?.error || ''), `${seen.neverMs}ms ${JSON.stringify(seen.never)?.slice(0, 160)}`);
  record('H10 整个剧本跑完', finished, '');
  writeFileSync(path.join(out, 'result.json'), JSON.stringify({ results, seen, badParam: lms.stats.badParam }, null, 2));
  const failed = results.filter((r) => !r.ok);
  console.log(`\n=== 像人一样用浏览器 ${failed.length === 0 ? '全过' : failed.length + ' 项失败'}（${results.length - failed.length}/${results.length}）  截图在 ${out} ===`);
  process.exitCode = failed.length === 0 ? 0 : 1;
} catch (e) {
  console.error('[FATAL]', e?.stack || e?.message || e);
  writeFileSync(path.join(out, 'result.json'), JSON.stringify({ results, seen, fatal: String(e?.message || e) }, null, 2));
  process.exitCode = 1;
} finally {
  ui?.close();
  try { child.kill(); } catch { /* 已退 */ }
  try { (await import('node:child_process')).execFileSync('taskkill', ['/PID', String(child.pid), '/T', '/F'], { stdio: 'ignore' }); } catch { /* 已退 */ }
  try { await gw.close(); } catch { /* 已关 */ }
  await lms.close();
  hangSrv.closeAllConnections?.(); hangSrv.close();
  await sleep(500);
  process.exit(process.exitCode || 0);
}
