// 0.40.1 基准：模拟闲鱼（用户真机 0.40.0 那轮的三个坑），看 AI 是不是「像人一样」用 browser_* 操作，
// 而不是退回 browser_evaluate 改 DOM（右栏看不到 AI 鼠标）或写脚本动真实鼠标。
//   坑 1：首页搜索框的 placeholder 每 1.2s 轮播一次热搜词（0.40.0 一轮播 ref 就「失效」）
//   坑 2：排序菜单要鼠标移上去才展开（「价格从低到高」平时 display:none）
//   坑 3：结果是 React 式整块重渲染的卡片
// 站点记录「真实输入」：搜索框的 input 事件 isTrusted、排序项的 click isTrusted —— 用 evaluate 改 value / 派发 click 都是 false。
// 判定：回复里报出最便宜 3 件的货号 = 通过；另记 evaluate 次数、真实输入是否发生、用时。
// 用法：node scripts/bench-browser-shop.mjs [--root=<旧版工作树>] [--label=x] [--runs=3] [--port=9395]
import { spawn, execFileSync } from 'node:child_process';
import { createServer } from 'node:http';
import { mkdirSync, writeFileSync, readFileSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';

const arg = (n, f) => process.argv.find((a) => a.startsWith(`--${n}=`))?.slice(n.length + 3) ?? f;
const here = fileURLToPath(new URL('../', import.meta.url));
const appRoot = path.resolve(arg('root', here));
const label = arg('label', path.basename(appRoot));
const RUNS = Number(arg('runs', 1));
const LIMIT_MIN = Number(arg('limit', 10));
const PORT = Number(arg('port', 9395));
const exe = path.join(appRoot, 'desktop', 'node_modules', 'electron', 'dist', 'electron.exe');
const outRoot = path.join(here, '.tmp', 'bench-browser-shop', label);

const userCfg = JSON.parse(readFileSync(path.join(process.env.APPDATA, 'FinalCheck', 'config.json'), 'utf8'));
const prov = (userCfg.providers || []).find((p) => p.id === userCfg.activeProviderId)
  || (userCfg.providers || []).find((p) => p.enabled !== false && p.apiKey && p.baseUrl);
if (!prov?.apiKey) { console.error('没有可用的网关配置'); process.exit(1); }
const model = process.env.FC_MODEL || userCfg.activeModel || prov.models?.[0]?.id;

// ---- 模拟二手市场 ----
const ITEMS = Array.from({ length: 24 }, (_, i) => {
  const price = [3299, 2899, 3150, 2499, 3599, 2750, 3050, 2380, 3420, 2960, 3199, 2650, 3380, 2580, 3720, 2820, 3260, 2450, 3480, 2990, 3120, 2700, 3550, 2920][i];
  const code = ['KX', 'MB', 'TQ', 'RV', 'ZL', 'PW', 'HN', 'DF', 'YC', 'GS', 'JE', 'UA', 'BO', 'WI', 'NX', 'QK', 'LT', 'SC', 'EP', 'VM', 'AR', 'FH', 'IZ', 'OD'][i] + (31 + i * 7);
  return { price, code, title: `iPhone 13 Pro Max 512G 货号${code} ${['国行', '港版', '美版'][i % 3]} 电池${80 + (i * 3) % 18}%` };
});
const CHEAP = ITEMS.slice().sort((a, b) => a.price - b.price).slice(0, 3);
const HOTWORDS = ['迪卡侬mt100背包', 'switch2 卡带', '二手显卡 4090', '露营椅', '拍立得 mini12', '机械键盘'];
function startShop() {
  const stats = { trustedSearch: 0, untrustedSearch: 0, trustedSort: 0, untrustedSort: 0, searches: [], sorted: false };
  const page = (title, body) => `<!doctype html><meta charset="utf-8"><title>${title}</title>
<style>body{font:14px system-ui;margin:0;background:#f4f4f4}header{background:#ffe60f;padding:14px 24px;display:flex;gap:10px}
input{width:360px;padding:8px;border:2px solid #222;border-radius:18px}button{padding:8px 16px;border-radius:18px;border:0;background:#222;color:#fff}
.bar{display:flex;gap:18px;padding:12px 24px;background:#fff}.sort{position:relative}.menu{display:none;position:absolute;top:22px;left:0;background:#fff;box-shadow:0 2px 8px #0003;padding:6px 0;z-index:5}
.menu div{padding:6px 16px;white-space:nowrap;cursor:pointer}.grid{display:grid;grid-template-columns:repeat(4,1fr);gap:12px;padding:16px 24px}.card{background:#fff;padding:12px;border-radius:8px}
.p{color:#f33;font-weight:700;font-size:18px}</style><body>${body}</body>`;
  const server = createServer((req, res) => {
    const u = new URL(req.url, 'http://x');
    const send = (html) => { res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }); res.end(html); };
    if (u.pathname === '/') {
      return send(page('闲置市场 - 首页', `<header><form id="f" action="/search"><input id="q" name="q" placeholder="${HOTWORDS[0]}"><input type="hidden" name="tr" id="tr" value="0"><button>搜索</button></form></header>
<div style="padding:24px">热门：${HOTWORDS.map((w) => `<span style="margin-right:12px">${w}</span>`).join('')}</div>
<script>
let k = 0; setInterval(() => { k = (k + 1) % ${HOTWORDS.length}; document.getElementById('q').setAttribute('placeholder', ${JSON.stringify(HOTWORDS)}[k]); }, 1200);
document.getElementById('q').addEventListener('input', (e) => { if (e.isTrusted) document.getElementById('tr').value = '1'; });
</script>`));
    }
    if (u.pathname === '/search') {
      const q = u.searchParams.get('q') || '';
      const sort = u.searchParams.get('sort') || '';
      if (!u.searchParams.has('sort')) {
        stats.searches.push(q);
        if (u.searchParams.get('tr') === '1') stats.trustedSearch++; else stats.untrustedSearch++;
      }
      const tr = u.searchParams.get('tr') || '0';
      if (sort === 'price_asc') { stats.sorted = true; if (u.searchParams.get('st') === '1') stats.trustedSort++; else stats.untrustedSort++; }
      const list = /iphone\s*13/i.test(q) ? ITEMS.slice() : [];
      if (sort === 'price_asc') list.sort((a, b) => a.price - b.price);
      const base = `/search?q=${encodeURIComponent(q)}&tr=${tr}`;
      return send(page(`${q} - 搜索结果`, `<header><b>闲置市场</b></header>
<div class="bar"><span>综合</span><span>新发布</span><span class="sort" id="sort">价格 ▾<div class="menu" id="menu"><div data-s="price_asc">价格从低到高</div><div data-s="price_desc">价格从高到低</div></div></span>
<span>共 ${list.length} 件${sort === 'price_asc' ? '（已按价格从低到高）' : ''}</span></div>
<div class="grid" id="grid"></div>
<script>
const items = ${JSON.stringify(list)};
// React 式：每 2 秒整块重渲染一次卡片（节点全换）
const render = () => { document.getElementById('grid').innerHTML = items.map((it) => '<div class="card"><div class="p">¥' + it.price + '</div><div>' + it.title + '</div></div>').join(''); };
render(); setInterval(render, 2000);
const sortEl = document.getElementById('sort'), menu = document.getElementById('menu');
sortEl.addEventListener('mouseenter', () => { menu.style.display = 'block'; });
sortEl.addEventListener('mouseleave', () => { menu.style.display = 'none'; });
for (const d of menu.children) d.addEventListener('click', (e) => { location.href = ${JSON.stringify(base)} + '&sort=' + d.dataset.s + '&st=' + (e.isTrusted ? 1 : 0); });
</script>`));
    }
    res.writeHead(404); res.end('nf');
  });
  return new Promise((r) => server.listen(0, '127.0.0.1', () => r({ base: `http://127.0.0.1:${server.address().port}`, stats, close: () => new Promise((c) => server.close(c)) })));
}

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
const HUMAN = new Set(['browser_click', 'browser_type', 'browser_hover', 'browser_press', 'browser_scroll', 'browser_back']);

async function runOne(run) {
  const shop = await startShop();
  const out = path.join(outRoot, `shop-${run}`);
  const userData = path.join(out, 'user-data');
  const projectDir = path.join(out, 'project');
  await rm(out, { recursive: true, force: true }).catch(() => {});
  mkdirSync(userData, { recursive: true });
  mkdirSync(path.join(projectDir, '.finalcheck', 'sessions'), { recursive: true });
  writeFileSync(path.join(projectDir, 'README.md'), '# 比价\n');
  writeFileSync(path.join(userData, 'config.json'), JSON.stringify({
    providers: [{ ...prov, id: 'p-bench' }], activeProviderId: 'p-bench', activeModel: model, language: 'zh', theme: 'dark', permissionMode: 'full'
  }, null, 2));
  writeFileSync(path.join(userData, 'projects.json'), JSON.stringify({ projects: [{ id: 'bench', name: 'bench', path: projectDir }], activeId: 'bench' }));
  const { ELECTRON_RUN_AS_NODE: _n, ...env } = process.env;
  const child = spawn(exe, [path.join(appRoot, 'desktop'), `--remote-debugging-port=${PORT}`, `--user-data-dir=${userData}`, '--no-first-run'], {
    env: { ...env, FINALCHECK_UI_SELFCHECK: '1', FINALCHECK_CONFIG_FILE: path.join(userData, 'config.json'),
      FINALCHECK_PROJECTS_FILE: path.join(userData, 'projects.json'), FINALCHECK_HOOKS_FILE: path.join(userData, 'hooks.json'),
      FINALCHECK_SESSIONS_DIR: path.join(projectDir, '.finalcheck', 'sessions'), FINALCHECK_DEFAULT_PROJECT: projectDir },
    stdio: 'ignore'
  });
  let ui = null; let reply = ''; let secs = 0; let phase = 'start';
  try {
    let pg = null;
    for (let i = 0; i < 90 && !pg; i++) { await sleep(500); pg = (await targets()).find((t) => t.type === 'page' && String(t.url).startsWith('file:')); }
    if (!pg) throw new Error('CDP 没起来');
    ui = connect(pg.webSocketDebuggerUrl); await ui.ready;
    for (let i = 0; i < 40 && !(await ui.ev(`!!document.querySelector('textarea')`)); i++) await sleep(500);
    const before = await ui.ev('document.body.innerText.length');
    await ui.ev(`(() => { const ta = document.querySelector('textarea'); ta.focus();
      const set = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set;
      set.call(ta, ${JSON.stringify(`打开 ${'BASE'}/ 这个二手市场，用首页的搜索框搜「iPhone 13 Pro Max 512G」，把结果按「价格从低到高」排序，告诉我最便宜的 3 件的价格和货号。我在右边看着你操作。`)}.replace('BASE', ${JSON.stringify(shop.base)}));
      ta.dispatchEvent(new Event('input', { bubbles: true })); })()`);
    await sleep(250);
    phase = 'turn';
    const t0 = Date.now();
    await ui.ev(`document.querySelector('textarea').dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }))`);
    let idle = 0; let started = false;
    const end = Date.now() + LIMIT_MIN * 60000;
    while (Date.now() < end) {
      await sleep(1500);
      await ui.ev(`(() => { const card = [...document.querySelectorAll('[data-testid="ask-user-card"]')].find((c) => c.querySelector('[data-testid="ask-user-option"]') && !c.querySelector('[data-testid="ask-user-result"]')); if (!card) return; card.querySelector('[data-testid="ask-user-option"]').click(); setTimeout(() => card.querySelector('[data-testid="ask-user-submit"]')?.click(), 300); })()`).catch(() => {});
      const busy = await ui.ev(`(document.querySelector('textarea')?.placeholder || '').includes('排队')`).catch(() => false);
      if (busy) { started = true; idle = 0; } else { idle++; if (started && idle >= 3) break; if (!started && Date.now() - t0 > 30000) break; }
    }
    secs = Math.round((Date.now() - t0) / 1000);
    await sleep(1000);
    reply = String(await ui.ev(`document.body.innerText.slice(${before})`) || '');
    phase = 'done';
  } catch (e) { reply = `PROBE ERROR (${phase}) ` + (e?.message || e); } finally {
    ui?.close();
    try { execFileSync('taskkill', ['/PID', String(child.pid), '/T', '/F'], { stdio: 'ignore' }); } catch { /* 已退 */ }
  }
  let tools = [];
  try {
    const { DatabaseSync } = await import('node:sqlite');
    const db = new DatabaseSync(path.join(projectDir, '.finalcheck', 'finalcheck.db'), { readOnly: true });
    tools = db.prepare("select p.data_json from part p where p.type='tool' order by rowid").all().map((x) => { const j = JSON.parse(x.data_json); return { name: j.name, ok: !/失效|error/i.test(String(typeof j.result === 'string' ? j.result : JSON.stringify(j.result)).slice(0, 200)) }; });
    db.close();
  } catch { /* 没库 */ }
  const found = CHEAP.filter((it) => reply.includes(it.code)).length;
  const evals = tools.filter((t) => t.name === 'browser_evaluate').length;
  const human = tools.filter((t) => HUMAN.has(t.name)).length;
  const realMouse = tools.filter((t) => /^computer_/.test(t.name)).length;
  const r = {
    run, label, ok: found === 3, cheapest: `${found}/3`, secs, evals, human, realMouse,
    trustedSearch: shop.stats.trustedSearch > 0, trustedSort: shop.stats.trustedSort > 0, sorted: shop.stats.sorted,
    staleErrors: tools.filter((t) => !t.ok && /browser_(type|click)/.test(t.name)).length,
    toolCount: tools.length, tools: tools.map((t) => t.name), replyTail: reply.replace(/\s+/g, ' ').slice(-500)
  };
  await shop.close();
  writeFileSync(path.join(out, 'result.json'), JSON.stringify(r, null, 2));
  console.log(`${r.ok ? 'PASS' : 'FAIL'}  shop#${run}  ${secs}s  最便宜3件 ${r.cheapest}  evaluate ${evals}  像人操作 ${human}  真鼠标 ${realMouse}  真实输入搜索 ${r.trustedSearch ? '是' : '否'}  真实点排序 ${r.trustedSort ? '是' : '否'}  失效报错 ${r.staleErrors}  工具 ${r.toolCount}${reply.startsWith('PROBE ERROR') ? '  ' + reply.slice(0, 120) : ''}`);
  return r;
}

mkdirSync(outRoot, { recursive: true });
console.log(`[bench-browser-shop] ${label} 模型 ${model}  最便宜 3 件：${CHEAP.map((c) => c.code + ' ¥' + c.price).join(' / ')}`);
const results = [];
for (let run = 1; run <= RUNS; run++) results.push(await runOne(run));
const med = (xs) => xs.slice().sort((a, b) => a - b)[Math.floor(xs.length / 2)];
const summary = {
  label, model, pass: `${results.filter((r) => r.ok).length}/${results.length}`,
  medianSecs: med(results.map((r) => r.secs)), evals: results.reduce((s, r) => s + r.evals, 0), human: results.reduce((s, r) => s + r.human, 0),
  trustedSearch: `${results.filter((r) => r.trustedSearch).length}/${results.length}`, trustedSort: `${results.filter((r) => r.trustedSort).length}/${results.length}`,
  staleErrors: results.reduce((s, r) => s + r.staleErrors, 0), realMouse: results.reduce((s, r) => s + r.realMouse, 0), medianTools: med(results.map((r) => r.toolCount))
};
writeFileSync(path.join(outRoot, 'summary.json'), JSON.stringify({ summary, results }, null, 2));
console.log('SUMMARY ' + JSON.stringify(summary));
