// 0.40「像人一样用内置浏览器」。
//
// 起因：用户在 0.38.5 让 AI 复习学习通作业——用户已经在右栏登录、打开好了作业页，AI 却自己重新拼网址，
// 拼出来的地址打开是「无效的参数」，又据此认定用户没登录、让用户截图。真机数据查下来：
//   ① 快照里 href 一律截成 80 字，学习通带 enc 校验的地址正好被截断——AI 照着半截网址去开；
//   ② AI 的工作标签和用户正看着的标签各管各的，用户自己开的页面 AI 看不见，点作业开的新标签也不跟过去；
//   ③ 题干长，快照每段只给一小截，没有「读全文 / 滚动 / 按键 / 后退」这些人会做的动作。
// 这里在真 Edge（无头）里把注入页面的 createPageState 原样取出来跑，再钉住工具表 / 提示词 / 子代理白名单。
// 端到端（真 Electron 右栏、多标签跟随、鼠标）在 scripts/probe-browser-human.mjs；真模型 A/B 在 scripts/bench-browser.mjs。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { chromium } from 'playwright-core';

const repoRoot = path.resolve(import.meta.dirname, '..');
const read = (p) => readFileSync(path.join(repoRoot, p), 'utf8').replace(/\r\n/g, '\n');
const source = read('desktop/src/main/browser-use.mjs');
const pageState = source.slice(source.indexOf('function createPageState(salt)'), source.indexOf('\nconst pageStateSource')).trim();

let browser = null;
try { browser = await chromium.launch({ channel: 'msedge', headless: true }); } catch { /* 没有 Edge 的环境跳过 */ }
const skip = browser ? false : '本机没有可用的 Edge';
test.after(async () => { await browser?.close(); });

async function inPage(html, fn, arg) {
  const page = await browser.newPage({ viewport: { width: 1000, height: 700 } });
  try {
    await page.setContent(html);
    return await page.evaluate(([src, body, a]) => {
      const state = (0, eval)(`(${src})`)('test');
      return (0, eval)(`(${body})`)(state, a);
    }, [pageState, fn.toString(), arg]);
  } finally { await page.close(); }
}

const LONG = '/mooc-ans/mooc2/work/dowork?courseId=225329350&classId=152223361&cpi=404722142&workId=41002&answerId=0&enc=71cea362368dd0f0b310818a1941867d&standardEnc=da909821342e1801104af479e9fb5be8&ut=s';

test('快照里的链接给全（学习通 189 字的 enc 地址不再被截成 80 字）', { skip }, async () => {
  const { tree } = await inPage(`<body><a href="${LONG}">第二章作业</a></body>`, (s) => s.snapshot({ maxNodes: 220, includeText: true, query: '' }));
  const href = (tree.match(/href="([^"]+)"/) || [])[1] || '';
  assert.ok(href.endsWith('&ut=s'), tree);
  assert.ok(href.length > 180, `href 只有 ${href.length} 字`);
});

test('超长链接（>400 字）明确标出被截断，叫 AI 用 ref 点，不让它照着半截去开', { skip }, async () => {
  const huge = '/x?' + 'a=1&'.repeat(150);
  const { tree } = await inPage(`<body><a href="${huge}">很长</a></body>`, (s) => s.snapshot({ maxNodes: 220, includeText: true, query: '' }));
  assert.match(tree, /…" \[链接过长已截断：用 ref 点击打开\]/);
});

test('快照里的长段文字封顶 300 字并指路 browser_read_text；read_text 读得到全文并能分页', { skip }, async () => {
  const stem = '题干'.repeat(200) + ' 本题题眼编号 HW2-MARLIN ' + '尾巴'.repeat(5000);
  const html = `<body><p>${stem}</p></body>`;
  const { tree } = await inPage(html, (s) => s.snapshot({ maxNodes: 220, includeText: true, query: '' }));
  assert.match(tree, /…（更多用 browser_read_text）/);
  assert.doesNotMatch(tree, /HW2-MARLIN/, '题眼在 400 字之后，快照不该带出（所以才需要 read_text）');
  const first = await inPage(html, (s) => s.readText({ offset: 0, limit: 8000 }));
  assert.equal(first.ok, true);
  assert.match(first.text, /HW2-MARLIN/);
  assert.equal(first.more, true);
  assert.equal(first.nextOffset, 8000);
  const second = await inPage(html, (s, a) => s.readText(a), { offset: first.nextOffset, limit: 8000 });
  assert.equal(second.offset, 8000);
  assert.equal(second.more, false);
  assert.equal(first.text.length + second.text.length, first.total);
});

test('read_text 的 limit 有上下限（500 ~ 30000），乱传不会读爆也不会只读几个字', { skip }, async () => {
  const html = `<body><p>${'字'.repeat(40000)}</p></body>`;
  const tiny = await inPage(html, (s) => s.readText({ limit: 3 }));
  assert.equal(tiny.text.length, 500);
  const huge = await inPage(html, (s) => s.readText({ limit: 999999 }));
  assert.equal(huge.text.length, 30000);
});

test('给人看的鼠标：只有一个、不挡点击、不进快照和正文；能藏起来', { skip }, async () => {
  const r = await inPage('<body><button onclick="this.textContent=\'点到了\'">按钮</button></body>', async (s) => {
    s.cursor(100, 100, '点「按钮」', 'click');
    s.cursor(120, 120, '第二次', 'move');
    const hosts = document.querySelectorAll('fc-ai-cursor');
    const host = hosts[0];
    const style = getComputedStyle(host);
    const btn = document.querySelector('button');
    const b = btn.getBoundingClientRect();
    s.cursor(b.left + 5, b.top + 5, '压在按钮上');
    const hit = document.elementFromPoint(b.left + 5, b.top + 5);
    const tree = s.snapshot({ maxNodes: 220, includeText: true, query: '' }).tree;
    const text = s.readText({}).text;
    s.hideCursor();
    return { count: hosts.length, pe: style.pointerEvents, hitIsButton: hit === btn, tree, text, hidden: host.style.display };
  });
  assert.equal(r.count, 1);
  assert.equal(r.pe, 'none');
  assert.equal(r.hitIsButton, true, '鼠标盖在按钮上时，点击仍然落到按钮');
  assert.doesNotMatch(r.tree, /压在按钮上|fc-ai-cursor/);
  assert.doesNotMatch(r.text, /压在按钮上/);
  assert.equal(r.hidden, 'none');
});

test('滚动兜底和视口信息', { skip }, async () => {
  const r = await inPage(`<body style="margin:0"><div style="height:5000px">长页</div></body>`, (s) => {
    const before = s.viewport();
    const after = s.scrollFallback(600);
    return { before, after };
  });
  assert.equal(r.before.scrollY, 0);
  assert.equal(r.after.scrollY, 600);
  assert.ok(r.after.maxY > 4000);
});

// ---------- 接线：工具表 / 实现 / 子代理白名单 / 提示词 ----------
const service = read('desktop/src/main/agent-service.mjs');
const tools = read('desktop/src/main/agent-tools.mjs');
const ipc = read('desktop/src/main/ipc/ipc-agent.mjs');
const NEW_TOOLS = ['browser_read_text', 'browser_scroll', 'browser_press', 'browser_back', 'browser_tabs'];

test('五个新工具都有 schema 和实现；浏览器子代理拿得到（tabs 管右栏，只给主 agent）', () => {
  for (const name of NEW_TOOLS) {
    assert.match(service, new RegExp(`name: '${name}'`), `${name} 缺 schema`);
    assert.match(tools, new RegExp(`tools\\.${name} = `), `${name} 缺实现`);
  }
  const spawnList = ipc.match(/const SPAWN_BROWSER_TOOLS = \[([^\]]+)\]/)[1];
  for (const name of ['browser_read_text', 'browser_scroll', 'browser_press', 'browser_back']) assert.ok(spawnList.includes(`'${name}'`), name);
});

test('提示词：用户说打开好了就读当前页；进下一页点入口不拼网址；报错页不等于没登录', () => {
  const nav = service.match(/name: 'browser_navigate', description: '([^']+)'/)[1];
  assert.match(nav, /用户说页面已经在右栏打开好了.*不要 navigate/);
  assert.match(nav, /browser_click 点页面上的入口/);
  assert.match(nav, /不要自己拼网址、也不要从截图里抄地址/);
  assert.match(nav, /不要据此判断用户没登录/);
  const click = service.match(/name: 'browser_click', description: '([^']+)'/)[1];
  assert.match(click, /自动切过去/);
  assert.match(click, /自动切回原标签/);
  assert.match(tools, /label: typeof a\?\.action_summary === 'string'/, '点击的 action_summary 要传给鼠标标签');
});

test('主进程：跟随用户的标签、点开新标签自动跟过去、旧 ref 自动切回原标签、截图前藏鼠标', () => {
  assert.match(source, /function syncWithUser\(\)/);
  assert.match(source, /已接管你在右栏打开的页面/);
  assert.match(source, /async function followNewTab\(/);
  assert.match(source, /function routeRefToTab\(state, ref\)/);
  assert.match(source, /export async function screenshot[\s\S]{0,600}hideCursor/);
  assert.match(source, /无效\|参数错误\|非法/, 'navigate 打开报错页时给提示');
});

// ---------- 0.40.1：用户真机（闲鱼）暴露的三件事 ----------
test('搜索框轮播提示词（placeholder）不让 ref 失效——闲鱼首页 browser_type 连续两次「引用已失效」', { skip }, async () => {
  const r = await inPage('<body><form><input placeholder="迪卡侬mt100背包"><button>搜索</button></form></body>', async (s) => {
    const tree = s.snapshot({ maxNodes: 220, includeText: true, query: '' }).tree;
    const ref = (tree.match(/textbox "迪卡侬mt100背包" \[ref=([^\]]+)\]/) || [])[1];
    document.querySelector('input').setAttribute('placeholder', 'iPhone 16 Pro');
    const typed = await s.prepareType(ref);
    return { ref, typedOk: typed?.ok !== false, error: typed?.error };
  });
  assert.ok(r.ref);
  assert.equal(r.typedOk, true, r.error);
});

test('换了真正的名字（按钮文字变了）仍然判失效，不会点错', { skip }, async () => {
  const r = await inPage('<body><button>保存</button></body>', async (s) => {
    const tree = s.snapshot({ maxNodes: 220, includeText: true, query: '' }).tree;
    const ref = (tree.match(/button "保存" \[ref=([^\]]+)\]/) || [])[1];
    document.querySelector('button').textContent = '删除';
    return await s.prepareClick(ref);
  });
  assert.equal(r.ok, false);
});

test('browser_hover 接好了；browser_evaluate 说明里明确不用来点和填；提示词禁止动真实键鼠', () => {
  assert.match(service, /name: 'browser_hover'/);
  assert.match(tools, /tools\.browser_hover = /);
  assert.match(source, /export async function hover\(ref/);
  const ev = service.match(/name: 'browser_evaluate', description: '([^']+)'/)[1];
  assert.match(ev, /^只用来读和算/);
  assert.match(ev, /不要用它点击、填表/);
  const nav = service.match(/name: 'browser_navigate', description: '([^']+)'/)[1];
  assert.match(nav, /操作网页不动用户的真实鼠标键盘/);
});

test('挂了脚本的 div / span（鼠标是手指）也有 ref；里面的字不重复出 ref；CSS 选择器能换成 ref', { skip }, async () => {
  const r = await inPage(`<body><div class="bar"><span id="sort" style="cursor:pointer">价格 <b>▾</b></span><span>共 24 件</span></div>
    <div class="card" style="cursor:pointer"><div>¥2380</div><div>货号 DF80</div></div></body>`, async (s) => {
    const tree = s.snapshot({ maxNodes: 220, includeText: true, query: '' }).tree;
    const bySel = s.refBySelector('#sort');
    const many = s.refBySelector('span');
    const prepared = await s.prepareClick(bySel.ref);
    return { tree, bySel, many, prepared };
  });
  assert.match(r.tree, /- clickable "价格 ▾" \[ref=/);
  assert.match(r.tree, /- clickable "¥2380 货号 DF80" \[ref=/);
  assert.equal((r.tree.match(/\[ref=/g) || []).length, 2, r.tree);
  assert.doesNotMatch(r.tree, /clickable "共 24 件"/);
  assert.equal(r.bySel.ok, true);
  assert.equal(r.prepared.ok, true);
  assert.equal(r.many.ok, false);
  assert.match(r.many.error, /匹配到 \d+ 个元素/);
});
