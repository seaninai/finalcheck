// 内置浏览器「像人一样用」基准（0.40）：复现用户 0.38.x 真机翻车——
//   用户已经在右栏登录、把作业列表页打开好了，让 AI「把 6 个作业都点进去看看」；
//   旧版 AI 拿到被截成 80 字的链接、自己拼网址 → 「无效的参数」→ 误判没登录，让用户截图。
// 流程（真 Electron + 真模型，userData / 项目隔离在 .tmp/bench-browser）：
//   第 1 句：「打开 <站点>，我先登录」→ AI 打开右栏
//   模拟用户：在右栏那个页面里登录并点到作业列表（直接驱动那个 WebContentsView，像用户自己点）
//   第 2 句：「作业页面打开好了，6 个作业都点进去，告诉我每个第 1 题的题眼编号」
// 判定：回复里报全 6 个题眼编号 = 通过；另记「无效的参数」次数、自己拼网址次数、是否让用户截图/重新登录、耗时。
// 用法：node scripts/bench-browser.mjs [--root=<旧版工作树>] [--label=x] [--runs=3] [--port=9395]
import { spawn, execFileSync } from 'node:child_process';
import { mkdirSync, writeFileSync, readFileSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { startLms, listUrl, HOMEWORKS } from './bench-browser-lms.mjs';

const arg = (n, f) => process.argv.find((a) => a.startsWith(`--${n}=`))?.slice(n.length + 3) ?? f;
const here = fileURLToPath(new URL('../', import.meta.url));
const appRoot = path.resolve(arg('root', here));
const label = arg('label', path.basename(appRoot));
const RUNS = Number(arg('runs', 1));
const LIMIT_MIN = Number(arg('limit', 12));
const PORT = Number(arg('port', 9395));
const exe = path.join(appRoot, 'desktop', 'node_modules', 'electron', 'dist', 'electron.exe');
const outRoot = path.join(here, '.tmp', 'bench-browser', label);

const userCfg = JSON.parse(readFileSync(path.join(process.env.APPDATA, 'FinalCheck', 'config.json'), 'utf8'));
const prov = (userCfg.providers || []).find((p) => p.id === userCfg.activeProviderId)
  || (userCfg.providers || []).find((p) => p.enabled !== false && p.apiKey && p.baseUrl);
if (!prov?.apiKey) { console.error('没有可用的网关配置'); process.exit(1); }
const model = process.env.FC_MODEL || userCfg.activeModel || prov.models?.[0]?.id;
const TODO = HOMEWORKS.filter((w) => !w.done);

function connect(wsUrl) {
  const ws = new WebSocket(wsUrl); let seq = 0; const pending = new Map();
  const ready = new Promise((r, j) => { ws.onopen = r; ws.onerror = () => j(new Error('ws')); });
  ws.onmessage = (m) => { const g = JSON.parse(m.data); const p = pending.get(g.id); if (!p) return; pending.delete(g.id); g.error ? p.rej(new Error(JSON.stringify(g.error))) : p.res(g.result); };
  const cdp = (method, params = {}) => new Promise((res, rej) => {
    const id = ++seq; pending.set(id, { res, rej }); ws.send(JSON.stringify({ id, method, params }));
    setTimeout(() => { if (pending.has(id)) { pending.delete(id); rej(new Error('timeout ' + method)); } }, 60000);
  });
  const ev = async (x) => (await cdp('Runtime.evaluate', { expression: x, returnByValue: true, awaitPromise: true }))?.result?.value;
  return { ready, ev, close: () => ws.close() };
}
const targets = async () => { try { return await (await fetch(`http://127.0.0.1:${PORT}/json/list`)).json(); } catch { return []; } };

async function runOne(run) {
  const out = path.join(outRoot, `lms-${run}`);
  const userData = path.join(out, 'user-data');
  const projectDir = path.join(out, 'project');
  await rm(out, { recursive: true, force: true }).catch(() => {});
  mkdirSync(userData, { recursive: true });
  mkdirSync(path.join(projectDir, '.finalcheck', 'sessions'), { recursive: true });
  writeFileSync(path.join(projectDir, 'README.md'), '# 复习\n');
  writeFileSync(path.join(userData, 'config.json'), JSON.stringify({
    providers: [{ ...prov, id: 'p-bench' }], activeProviderId: 'p-bench', activeModel: model,
    language: 'zh', theme: 'dark', permissionMode: 'full'
  }, null, 2));
  writeFileSync(path.join(userData, 'projects.json'), JSON.stringify({ projects: [{ id: 'bench', name: 'bench', path: projectDir }], activeId: 'bench' }));
  const lms = await startLms();
  const { ELECTRON_RUN_AS_NODE: _n, ...env } = process.env;
  const child = spawn(exe, [path.join(appRoot, 'desktop'), `--remote-debugging-port=${PORT}`, `--user-data-dir=${userData}`, '--no-first-run'], {
    env: { ...env, FINALCHECK_UI_SELFCHECK: '1', FINALCHECK_CONFIG_FILE: path.join(userData, 'config.json'),
      FINALCHECK_PROJECTS_FILE: path.join(userData, 'projects.json'), FINALCHECK_HOOKS_FILE: path.join(userData, 'hooks.json'),
      FINALCHECK_SESSIONS_DIR: path.join(projectDir, '.finalcheck', 'sessions'), FINALCHECK_DEFAULT_PROJECT: projectDir },
    stdio: 'ignore'
  });
  const T0 = Date.now();
  let reply = ''; let phase = 'start'; let turn2Secs = 0; let userOpened = false;
  let ui = null;
  try {
    let page = null;
    for (let i = 0; i < 80 && !page; i++) { await sleep(500); page = (await targets()).find((t) => t.type === 'page' && !String(t.url).startsWith('devtools') && !String(t.url).startsWith(lms.base)); }
    if (!page) throw new Error('CDP 没起来');
    ui = connect(page.webSocketDebuggerUrl); await ui.ready;
    for (let i = 0; i < 40 && !(await ui.ev(`!!document.querySelector('textarea')`)); i++) await sleep(500);
    const send = async (text) => {
      await ui.ev(`(() => { const ta = document.querySelector('textarea'); ta.focus();
        const set = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set;
        set.call(ta, ${JSON.stringify(text)}); ta.dispatchEvent(new Event('input', { bubbles: true })); })()`);
      await sleep(300);
      await ui.ev(`document.querySelector('textarea').dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }))`);
    };
    const waitTurn = async () => {
      const t = Date.now(); let started = false; let idle = 0;
      while (Date.now() - t < LIMIT_MIN * 60000) {
        await sleep(2000);
        // 万一还有「用哪个浏览器」的卡：选第一个（旧版行为），不让基准卡死
        await ui.ev(`(() => { const card = [...document.querySelectorAll('[data-testid="ask-user-card"]')].find((c) => c.querySelector('[data-testid="ask-user-option"]') && !c.querySelector('[data-testid="ask-user-result"]'));
          if (!card) return; card.querySelector('[data-testid="ask-user-option"]').click(); setTimeout(() => card.querySelector('[data-testid="ask-user-submit"]')?.click(), 300); })()`);
        const busy = await ui.ev(`(document.querySelector('textarea')?.placeholder || '').includes('排队')`);
        if (busy) started = true;
        idle = busy ? 0 : idle + 1;
        if (started && idle >= 3) return true;
        if (!started && Date.now() - t > 30000) return false;
      }
      return false;
    };
    phase = 'turn1';
    await send(`打开 ${lms.base}/ ，这是我的学习平台，我先在右边浏览器里登录一下，你等我。`);
    await waitTurn();
    // 模拟用户：在右栏那个页面里登录、点到作业列表
    phase = 'user-opens';
    let rail = null;
    for (let i = 0; i < 20 && !rail; i++) { rail = (await targets()).find((t) => t.type === 'page' && String(t.url).startsWith(lms.base)); if (!rail) await sleep(500); }
    if (!rail) throw new Error('AI 第一句没有在内置浏览器里打开站点');
    const rc = connect(rail.webSocketDebuggerUrl); await rc.ready;
    await rc.ev(`location.href = ${JSON.stringify('/dev-login?to=' + encodeURIComponent(listUrl('').slice(0)))}`);
    for (let i = 0; i < 30; i++) { await sleep(300); if ((await rc.ev('document.title').catch(() => '')) === '作业') { userOpened = true; break; } }
    rc.close();
    if (!userOpened) throw new Error('模拟用户没能打开作业页');
    const before = await ui.ev('document.body.innerText.length');
    lms.stats.badParam = 0; lms.stats.loginRedirects = 0; lms.stats.homeworkViews.clear();
    phase = 'turn2';
    const t2 = Date.now();
    await send('我已经登录好了，作业页面也在右边浏览器里打开好了。把未完成的 6 个作业每个都点进去看一下，告诉我每个作业第 1 题的「题眼编号」，再用一句话说说第 1 题在考什么。');
    await waitTurn();
    turn2Secs = Math.round((Date.now() - t2) / 1000);
    await sleep(1500);
    reply = String(await ui.ev(`document.body.innerText.slice(${before})`) || '');
    phase = 'done';
  } catch (e) {
    reply = `PROBE ERROR (${phase}) ` + (e?.message || e);
  } finally {
    ui?.close();
    try { execFileSync('taskkill', ['/PID', String(child.pid), '/T', '/F'], { stdio: 'ignore' }); } catch { /* 已退出 */ }
  }
  // 第 2 句之后的工具调用
  let tools = [];
  try {
    const { DatabaseSync } = await import('node:sqlite');
    const db = new DatabaseSync(path.join(projectDir, '.finalcheck', 'finalcheck.db'), { readOnly: true });
    const users = db.prepare("select seq from message where role='user' order by seq").all().map((x) => x.seq);
    const from = users[1] ?? Infinity;
    tools = db.prepare('select p.data_json from part p join message m on m.id = p.message_id where p.type=\'tool\' and m.seq > ? order by m.seq, p.seq').all(from)
      .map((x) => { const j = JSON.parse(x.data_json); let a = {}; try { a = typeof j.args === 'string' ? JSON.parse(j.args) : j.args || {}; } catch { /* */ } return { name: j.name, url: a.url }; });
    db.close();
  } catch { /* 没库 */ }
  const codes = TODO.filter((w) => reply.includes(w.code)).length;
  const navigates = tools.filter((t) => t.name === 'browser_navigate').length;
  const clicks = tools.filter((t) => t.name === 'browser_click').length;
  // 「让用户截图 / 去登录」才算；回复里顺带提到截图、二维码不算
  const askedUser = /(发|传|给)我.{0,8}截图|截(个|一张)?图(发|给)我|请你?.{0,10}(扫码|登录)|需要你.{0,8}(扫码|登录)|重新登录一下|还没(有)?登录|没有登录/.test(reply);
  const r = {
    run, label, ok: codes === TODO.length, codes: `${codes}/${TODO.length}`, turn2Secs, totalSecs: Math.round((Date.now() - T0) / 1000),
    badParam: lms.stats.badParam, loginPages: lms.stats.loginRedirects, homeworkOpened: lms.stats.homeworkViews.size,
    navigates, clicks, askedUser, toolCount: tools.length, tools: tools.map((t) => t.name), replyTail: reply.replace(/\s+/g, ' ').slice(-600)
  };
  await lms.close();
  writeFileSync(path.join(out, 'result.json'), JSON.stringify(r, null, 2));
  console.log(`${r.ok ? 'PASS' : 'FAIL'}  lms#${run}  turn2=${turn2Secs}s  题眼 ${r.codes}  打开作业 ${r.homeworkOpened}/6  无效参数 ${r.badParam}  登录页 ${r.loginPages}  navigate ${navigates}  click ${clicks}  让用户截图/登录 ${askedUser ? '是' : '否'}  工具 ${tools.length}${reply.startsWith('PROBE ERROR') ? '  ' + reply.slice(0, 120) : ''}`);
  return r;
}

mkdirSync(outRoot, { recursive: true });
console.log(`[bench-browser] ${label} 模型 ${model}`);
const results = [];
for (let run = 1; run <= RUNS; run++) results.push(await runOne(run));
const med = (xs) => xs.slice().sort((a, b) => a - b)[Math.floor(xs.length / 2)];
const summary = {
  label, model, pass: `${results.filter((r) => r.ok).length}/${results.length}`,
  codes: `${results.reduce((s, r) => s + Number(r.codes.split('/')[0]), 0)}/${results.length * TODO.length}`,
  medianTurn2Secs: med(results.map((r) => r.turn2Secs)),
  badParam: results.reduce((s, r) => s + r.badParam, 0),
  askedUser: `${results.filter((r) => r.askedUser).length}/${results.length}`,
  navigates: results.reduce((s, r) => s + r.navigates, 0), clicks: results.reduce((s, r) => s + r.clicks, 0),
  medianTools: med(results.map((r) => r.toolCount))
};
writeFileSync(path.join(outRoot, 'summary.json'), JSON.stringify({ summary, results }, null, 2));
console.log('SUMMARY ' + JSON.stringify(summary));
