// 0.39.0 P0 回归：AI 调用 browser_navigate 返回 {ok:true, embedded:true, shownInRail:true, tabId:'bt-2'}，
// 但用户屏幕上根本没有右栏（真机截图确认右栏没打开；用户说「经常需要我提醒，提醒了也不一定弄好」）。
//
// 根因（静态取证，两处都在 App.jsx）：
//   ① 两条 browser-rail-open 通道（agent-event / onBrowserRailOpen）都只
//      setRail((cur) => ensureBrowserRailTab(cur))，**没有 setRailCollapsed(false)**。
//      而右栏折叠态是 38px 窄条（localStorage fc.railCollapsed='1'，重启保持）——
//      tab 在 rail 里，用户看见的还是一根窄条。同文件的 artifact-present 通道一直有
//      setRailCollapsed(false)，只有浏览器这两条漏了。
//   ② 主进程 browser-use.mjs 里 `result.shownInRail = true;` 是写死的常量，
//      从没问过宿主「是不是真的显示出来了」。所以模型永远被告知成功，用户却什么都看不到。
//
// 这个文件把三件事钉住：
//   A. 纯函数 browserRailOpen：折叠时必须要求展开，且不抢用户正在看的产物/图片 tab
//   B. App.jsx 两条通道都真的会展开折叠的右栏（并在会话未认领时先认领）
//   C. browser-use.mjs 的 shownInRail 不再是常量，而是取自宿主真值（hostInfo().visible）
import { test as namedTest } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  emptyRail, openRailTab, activateRailTab, ensureBrowserRailTab, browserRailOpen, shouldShowRail
} from '../desktop/src/renderer/lib/rail-tabs.mjs';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const appSrc = readFileSync(path.join(repoRoot, 'desktop/src/renderer/App.jsx'), 'utf8');
const useSrc = readFileSync(path.join(repoRoot, 'desktop/src/main/browser-use.mjs'), 'utf8');

/* ---------------- A. 纯函数：折叠的右栏必须展开 ---------------- */

namedTest('A1 browserRailOpen：右栏折叠着 → expand=true，并且浏览器 tab 真的进了 rail', () => {
  const r = browserRailOpen(emptyRail(), { collapsed: true, payload: { tabId: 'bt-2' } });
  assert.equal(r.expand, true, '折叠态必须要求调用方 setRailCollapsed(false)（否则用户只看到 38px 窄条）');
  assert.equal(r.rail.activeKey, 'browser', '第一次开网页要切到浏览器 tab');
  assert.equal(r.rail.tabs.length, 1);
  assert.equal(r.rail.tabs[0].payload.tabId, 'bt-2');
});

namedTest('A2 browserRailOpen：右栏本来就展开着 → expand=false（不制造多余的状态写入）', () => {
  const r = browserRailOpen(emptyRail(), { collapsed: false });
  assert.equal(r.expand, false);
  assert.equal(shouldShowRail(r.rail), true);
});

namedTest('A3 browserRailOpen：右栏已有浏览器 tab、用户正停在产物 tab 上 → 不抢焦点（0.32.6 语义不回归）', () => {
  // 注意：rail 里**还没有**浏览器 tab 时，第一次开网页必须切到浏览器（既有 0.32.6 语义，见 A1）。
  // 这里构造的是「之前已经开过浏览器，用户后来点开了一张图」——后续通知不得把他拽走。
  let rail = ensureBrowserRailTab(emptyRail(), { tabId: 'bt-1' });
  rail = openRailTab(rail, { kind: 'artifact', artifactPath: 'D:/x/n1.png', title: 'n1.png' }).rail;
  rail = activateRailTab(rail, 'artifact:D:/x/n1.png').rail;
  const before = rail;
  const r = browserRailOpen(rail, { collapsed: true, payload: { tabId: 'bt-2' } });
  assert.equal(r.rail.activeKey, 'artifact:D:/x/n1.png', '不得把用户的产物 tab 切走');
  assert.equal(r.rail.tabs.some((t) => t.kind === 'browser'), true, '但浏览器 tab 要加进去');
  assert.equal(r.expand, true, '折叠着就还是得展开（用户要看得到右栏）');
  assert.notEqual(r.rail, before, '加了 tab 必须是新对象（否则 React 不重渲染）');
});

namedTest('A4 browserRailOpen：重复通知（同 payload）→ rail 同一引用，零重渲染', () => {
  const first = browserRailOpen(emptyRail(), { collapsed: false, payload: { tabId: 'bt-1' } }).rail;
  const again = browserRailOpen(first, { collapsed: false, payload: { tabId: 'bt-1' } }).rail;
  assert.equal(again, first, '同 payload 重复通知不得造新对象（防渲染死循环）');
  // 与既有 ensureBrowserRailTab 语义一致
  assert.equal(again, ensureBrowserRailTab(first, { tabId: 'bt-1' }));
});

/* ---------------- B. App.jsx：两条通道都必须展开折叠的右栏 ---------------- */

namedTest('B1 App：两条 browser-rail-open 通道都能把折叠的右栏展开', () => {
  // 0.43.0：两条通道合到一个入口 showBrowserInRail（tab 落在事件自己那条会话的右栏），
  // 入口里仍然按「折叠了就展开」处理。
  assert.match(appSrc,
    /const showBrowserInRail = \(sid, payload = \{\}\) => \{[\s\S]{0,700}?setRailCollapsedFor\(sid, false\)/,
    'showBrowserInRail 里必须有「折叠了就展开」');
  // 通道 ①：agent-event
  assert.match(appSrc,
    /if \(ev\.kind === 'browser-rail-open'\) \{\s*showBrowserInRail\(sid,/,
    'agent-event 的 browser-rail-open 要走这个入口');
  // 通道 ②：onBrowserRailOpen（用户输网址 / 独立入口）
  assert.match(appSrc,
    /onBrowserRailOpen\(\(p\) => \{\s*showBrowserInRail\(p\?\.sessionId/,
    'onBrowserRailOpen 也要走这个入口');
});

namedTest('B2 App：展开判定走 browserRailOpen 纯函数，折叠状态从 ref 读（不是凭感觉展开）', () => {
  const needle = 'browserRailOpen(railNow, { collapsed: collapsedNow }).expand) setRailCollapsedFor(sid, false)';
  let n = 0;
  for (let i = appSrc.indexOf(needle); i >= 0; i = appSrc.indexOf(needle, i + 1)) n++;
  assert.equal(n, 1, `两条通道共用一个入口，判定只写一次，实际 ${n} 处`);
  assert.match(appSrc, /const collapsedNow = collapsedInMap\(railCollapsedRef\.current, sid\);/,
    '事件回调读折叠状态必须走 ref（闭包里拿到的是旧值）');
  assert.match(appSrc, /const railCollapsedRef = useRef\(railCollapsedBy\);/);
  assert.match(appSrc, /railCollapsedRef\.current = railCollapsedBy;/);
});

namedTest('B3 App：browser-rail-open 只认「界面上真的显示着的会话」，tab 落进它自己那份右栏', () => {
  // 0.43.0：右栏按会话存（railStoreRef），不再需要「切会话前先认领」——事件按 sessionId 直接写入对应的那一份，
  // 不存在「新 tab 被当成旧会话的存档收走」。这里钉住等价的保护：事件会话必须显示在某一栏（主对话 / 分屏）。
  assert.match(appSrc, /const paneOf = \(sid\) => \{[\s\S]{0,260}?activeIdRef\.current[\s\S]{0,160}?splitIdRef\.current/,
    '要能判断会话显示在哪一栏');
  assert.match(appSrc, /const showBrowserInRail = \(sid, payload = \{\}\) => \{\s*\n\s*if \(sid == null \|\| !paneOf\(sid\)\) return;/,
    '后台会话不抢右栏');
  assert.match(appSrc, /railUpdate\(sid, \(cur\) => ensureBrowserRailTab\(cur, payload\)\);/,
    'tab 落进事件会话自己那份（不是当前挂着的那份）');
});

namedTest('B4 App：有浏览器 tab 才会渲染那一栏；不在显示浏览器页时把原生画面收掉', () => {
  assert.match(appSrc, /\{mainRailSlot && !mainRailSlot\.hidden \? railView\(mainRailSlot\) : null\}/, '主对话那栏的渲染条件');
  assert.match(appSrc, /\{splitRailSlot && !splitRailSlot\.hidden \? railView\(splitRailSlot\) : null\}/, '分屏那栏的渲染条件');
  assert.match(appSrc, /const mainRailShown = page === 'chat' && activeId != null && shouldShowRail\(mainRail\);/);
  assert.match(appSrc, /const mainBrowserShowing = page === 'chat' && mainRailTab\?\.kind === 'browser';/);
  assert.match(appSrc, /const splitBrowserShowing = page === 'chat' && splitRailTab\?\.kind === 'browser';/);
});

/* ---------------- C. browser-use.mjs：shownInRail 必须是真值 ---------------- */

namedTest('C1 browser-use：shownInRail 不再写死 true', () => {
  assert.equal(useSrc.includes('result.shownInRail = true;'), false,
    '写死的 shownInRail=true 就是「AI 说打开了、用户却看不到」的直接原因');
  assert.match(useSrc, /result\.shownInRail = Boolean\(railShowing\(state\)\);/);
});

namedTest('C2 browser-use：railShowing 取的是宿主自己记的可见性（折叠/无 rect/遮罩都是 false）', () => {
  assert.match(useSrc, /function railShowing\(state\) \{\s*\n\s*try \{ return Boolean\(state\?\.host\?\.hostInfo\?\.\(\)\?\.visible\); \} catch \{ return false; \}\s*\n\}/,
    'railShowing 必须读 hostInfo().visible，读不到就当 false（不能乐观报 true）');
  // hostInfo().visible 的定义：想显示 && 没被全屏遮罩盖住（browser-view-host.mjs）
  const hostSrc = readFileSync(path.join(repoRoot, 'desktop/src/main/browser-view-host.mjs'), 'utf8');
  assert.match(hostSrc, /visible: Boolean\(host\.visible\) && !overlayOpen,/);
  assert.match(hostSrc, /const shouldShow = host\.visible && !overlayOpen && Boolean\(host\.rect\) && id === active;/);
});

namedTest('C3 端到端（纯逻辑串联）：折叠 → 展开 → rail 有 tab 且活动 = 浏览器', () => {
  // 模拟真机链路：fc.railCollapsed='1'（折叠），AI 调 browser_navigate
  let collapsed = true;
  let rail = emptyRail();
  const open = browserRailOpen(rail, { collapsed, payload: { tabId: 'bt-2', url: 'https://www.douyin.com/' } });
  if (open.expand) collapsed = false;
  rail = open.rail;
  // 渲染条件（B4）：有 tab && 展开 → 右栏渲染
  assert.equal(shouldShowRail(rail) && !collapsed, true, '用户必须真的看到右栏');
  assert.equal(rail.activeKey, 'browser');
  assert.equal(rail.tabs.find((t) => t.kind === 'browser').payload.tabId, 'bt-2');
});
