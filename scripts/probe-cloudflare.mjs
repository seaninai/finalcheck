// Cloudflare 验证页能不能在内置浏览器里过（真 Electron + 模拟网关，隔离 userData）。
// 用户真机：x.com/account/access 的「正在进行安全验证」一直转圈。
// 做法：模拟模型只调一次 browser_navigate 打开目标；之后探针只读 /json/list（不 attach、不 Runtime.enable，
// 免得探针自己成了被检测的调试器）看标题 / 地址有没有离开验证页；最后才 attach 一次取页面指纹信号。
// 用法：node scripts/probe-cloudflare.mjs [--url=https://nowsecure.nl] [--wait=45] [--port=9371]
import { spawn, execFileSync } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { startGateway } from './sim/gateway.mjs';

const arg = (n, f) => process.argv.find((a) => a.startsWith(`--${n}=`))?.slice(n.length + 3) ?? f;
const root = fileURLToPath(new URL('../', import.meta.url));
const appRoot = path.resolve(arg('root', root));
const URL_ = arg('url', 'https://nowsecure.nl');
const WAIT = Number(arg('wait', 45));
const PORT = Number(arg('port', 9371));
const out = path.join(root, '.tmp', 'probe-cloudflare', arg('label', 'run'));
const userData = path.join(out, 'user-data');
const projectDir = path.join(out, 'project');
await rm(out, { recursive: true, force: true }).catch(() => {});
mkdirSync(userData, { recursive: true });
mkdirSync(path.join(projectDir, '.finalcheck', 'sessions'), { recursive: true });

let navResult = null;
const gw = await startGateway({
  mode: 'script',
  respond: async (body, { kind }) => {
    if (kind !== 'main') return kind === 'title' ? { content: 'cf' } : null;
    const tools = body.messages.filter((m) => m.role === 'tool');
    if (!tools.length) return { toolCalls: [{ name: 'browser_navigate', args: { url: URL_, observe: false } }] };
    navResult = String(tools[0].content).slice(0, 400);
    return { content: 'PROBE-OPENED' };
  }
});
writeFileSync(path.join(userData, 'config.json'), JSON.stringify({
  providers: [{ id: 'p', name: 'P', baseUrl: gw.url, apiFormat: 'chat-completions', apiKey: 'k', models: [{ id: 'm', contextWindow: 200000 }], enabled: true }],
  activeProviderId: 'p', activeModel: 'm', language: 'zh', theme: 'dark', permissionMode: 'full'
}, null, 2));
writeFileSync(path.join(userData, 'projects.json'), JSON.stringify({ projects: [{ id: 'p', name: 'p', path: projectDir }], activeId: 'p' }));
const exe = path.join(appRoot, 'desktop', 'node_modules', 'electron', 'dist', 'electron.exe');
const { ELECTRON_RUN_AS_NODE: _n, ...env } = process.env;
const child = spawn(exe, [path.join(appRoot, 'desktop'), `--remote-debugging-port=${PORT}`, `--user-data-dir=${userData}`, '--no-first-run'], {
  env: { ...env, FINALCHECK_UI_SELFCHECK: '1', FINALCHECK_CONFIG_FILE: path.join(userData, 'config.json'),
    FINALCHECK_PROJECTS_FILE: path.join(userData, 'projects.json'), FINALCHECK_HOOKS_FILE: path.join(userData, 'hooks.json'),
    FINALCHECK_SESSIONS_DIR: path.join(projectDir, '.finalcheck', 'sessions'), FINALCHECK_DEFAULT_PROJECT: projectDir },
  stdio: 'ignore'
});
const targets = async () => { try { return await (await fetch(`http://127.0.0.1:${PORT}/json/list`)).json(); } catch { return []; } };
function connect(wsUrl) {
  const ws = new WebSocket(wsUrl); let seq = 0; const pending = new Map();
  const ready = new Promise((r, j) => { ws.onopen = r; ws.onerror = () => j(new Error('ws')); });
  ws.onmessage = (m) => { const g = JSON.parse(m.data); const p = pending.get(g.id); if (p) { pending.delete(g.id); p(g); } };
  const call = (method, params = {}) => new Promise((res) => { const id = ++seq; pending.set(id, res); ws.send(JSON.stringify({ id, method, params })); setTimeout(() => res({ error: 'timeout' }), 20000); });
  return { ready, call, close: () => ws.close() };
}
try {
  let ui = null;
  for (let i = 0; i < 90 && !ui; i++) { await sleep(500); ui = (await targets()).find((t) => t.type === 'page' && String(t.url).startsWith('file:')); }
  if (!ui) throw new Error('CDP 没起来');
  const c = connect(ui.webSocketDebuggerUrl); await c.ready;
  const ev = async (x) => (await c.call('Runtime.evaluate', { expression: x, returnByValue: true, awaitPromise: true }))?.result?.result?.value;
  for (let i = 0; i < 40 && !(await ev(`!!document.querySelector('textarea')`)); i++) await sleep(500);
  await ev(`(() => { const ta = document.querySelector('textarea'); ta.focus(); const set = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set; set.call(ta, '打开 ${URL_}'); ta.dispatchEvent(new Event('input', { bubbles: true })); })()`);
  await sleep(250);
  await ev(`document.querySelector('textarea').dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }))`);
  const t0 = Date.now(); const timeline = [];
  let last = '';
  const host = new URL(URL_).hostname;
  while (Date.now() - t0 < WAIT * 1000) {
    await sleep(1500);
    const tabs = (await targets()).filter((t) => t.type !== 'service_worker' && String(t.url).includes(host.replace(/^www\./, '')));
    const line = tabs.map((t) => `${t.type}:${t.title} | ${String(t.url).slice(0, 80)}`).join(' || ');
    if (line !== last) { timeline.push(`${Math.round((Date.now() - t0) / 1000)}s ${line}`); last = line; }
  }
  console.log('navigate =>', navResult);
  console.log(timeline.join('\n'));
  // 验证框是跨站 iframe（challenges.cloudflare.com，独立进程）：主页面上的伪装管不到它，单独取一份指纹对比
  const SIG = `JSON.stringify({ url: location.href.slice(0, 60), ua: navigator.userAgent.slice(-45), brands: navigator.userAgentData?.brands?.map(b => b.brand), chromeKeys: window.chrome ? Object.keys(window.chrome) : null, webdriver: navigator.webdriver, langs: navigator.languages, plugins: navigator.plugins.length })`;
  for (const t of (await targets()).filter((x) => /challenges\.cloudflare\.com/.test(String(x.url)))) {
    const fr = connect(t.webSocketDebuggerUrl); await fr.ready;
    const r = await fr.call('Runtime.evaluate', { returnByValue: true, expression: SIG });
    console.log(`[${t.type}] =>`, r?.result?.result?.value || JSON.stringify(r).slice(0, 200)); fr.close();
  }
  console.log('all targets:', (await targets()).map((t) => t.type + ':' + String(t.url).slice(0, 50)).join(' | '));
  const pageT = (await targets()).find((t) => t.type === 'page' && String(t.url).includes(host.replace(/^www\./, '')));
  if (pageT) {
    const p = connect(pageT.webSocketDebuggerUrl); await p.ready;
    const r = await p.call('Runtime.evaluate', { returnByValue: true, expression: `JSON.stringify({ title: document.title, text: document.body?.innerText?.slice(0, 200), ua: navigator.userAgent, brands: navigator.userAgentData?.brands, webdriver: navigator.webdriver, chrome: typeof window.chrome, chromeKeys: window.chrome ? Object.keys(window.chrome) : null, plugins: navigator.plugins.length, langs: navigator.languages, hw: navigator.hardwareConcurrency, vis: document.visibilityState, hasFocus: document.hasFocus(), iframes: [...document.querySelectorAll('iframe')].map(f => f.src.slice(0, 80)) })` });
    console.log('page =>', r?.result?.result?.value);
    const shot = await p.call('Page.captureScreenshot', { format: 'png' });
    if (shot?.result?.data) writeFileSync(path.join(out, 'page.png'), Buffer.from(shot.result.data, 'base64'));
    p.close();
  }
  c.close();
} catch (e) { console.error('[FATAL]', e?.message || e); process.exitCode = 1; } finally {
  try { execFileSync('taskkill', ['/PID', String(child.pid), '/T', '/F'], { stdio: 'ignore' }); } catch { /* 已退 */ }
  try { await gw.close(); } catch { /* 已关 */ }
  process.exit(process.exitCode || 0);
}
