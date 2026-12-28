// 0.32.1/0.32.3：内嵌浏览器的「画面必须跟着 UI 走」——这条约束是用户报的两个 bug 的同一根因。
//
// 用户实测两次：
//   ① 「我还不能点浏览器 tab 左边的这个图片了，就是我现在被锁住了一样」
//      → 切到产物 tab 后，网页那张 WebContentsView 仍盖在原位，下面的图片标签点不动。
//   ② 「你又犯错误了…页面不是只存在那个对话的」（截图：设置页右边压着小红书）
//      → 切到设置页时右栏卸载了，但 WebContentsView 画在主窗口上，不会随 React 卸载消失。
//
// 两个都是同一个物理事实：**WebContentsView 是主窗口上的原生视图，不是 DOM**。
// 所以任何「右栏不该显示浏览器」的状态，都必须显式通知主进程 setVisible(false)。
// 这个文件把三类触发点都钉住：面板卸载、切到其它 tab、切到其它视图（设置/用量）、折叠。
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const paneSrc = readFileSync(path.join(repoRoot, 'desktop/src/renderer/chat/BrowserPane.jsx'), 'utf8');
const railSrc = readFileSync(path.join(repoRoot, 'desktop/src/renderer/chat/RightRail.jsx'), 'utf8');
const appSrc = readFileSync(path.join(repoRoot, 'desktop/src/renderer/App.jsx'), 'utf8');
const hostSrc = readFileSync(path.join(repoRoot, 'desktop/src/main/browser-view-host.mjs'), 'utf8');

test('隐藏约束: BrowserPane 的不可见和卸载都按会话通知宿主，并取消排队的尺寸更新', () => {
  assert.match(paneSrc, /if \(!visible \|\| !box \|\| !y\?\.railRect\) \{\s*void y\?\.railVisible\?\.\(false, sessionId\)/);
  assert.match(paneSrc, /return \(\) => \{\s*if \(frame\) cancelAnimationFrame\(frame\);[\s\S]*?void y\.railVisible\?\.\(false, sessionId\)/);
});

test('隐藏约束: App 层兜底覆盖切会话、切视图和折叠', () => {
  // 0.43.0：两列右栏（主对话 / 分屏）各有一条兜底；哪一栏不显示浏览器页时都必须把原生画面收掉
  assert.match(appSrc, /const mainRailTab = mainRailSlot && !mainRailSlot\.hidden && !mainRailSlot\.collapsed \? activeRailTab\(mainRailSlot\.rail\) : null;/);
  assert.match(appSrc, /const mainBrowserShowing = page === 'chat' && mainRailTab\?\.kind === 'browser';/);
  assert.match(appSrc, /const splitBrowserShowing = page === 'chat' && splitRailTab\?\.kind === 'browser';/);
  assert.match(appSrc, /if \(mainBrowserShowing \|\| activeId == null\) return;\s*void y\?\.railVisible\?\.\(false, activeId\)/);
  assert.match(appSrc, /if \(splitBrowserShowing \|\| splitId == null\) return;\s*void y\?\.railVisible\?\.\(false, splitId\)/);
});

test('隐藏约束: 折叠态与动画期间画面都必须隐藏（不能留着网页盖住对话区）', () => {
  // 0.32.4：折叠改成"同一棵 DOM 变窄 + 过渡"，判据也要覆盖动画窗口——
  // 原生层跟不上逐帧动画，动画中必须藏起来，否则会看到画面抖动拖影。
  assert.match(railSrc, /const browserVisible = Boolean\(active && active\.kind === 'browser'\) && !collapsed && !animating;/,
    '折叠或被折叠/展开动画中，browserVisible 必须为 false');
  assert.match(railSrc, /const \[animating, setAnimating\] = useState\(false\);/,
    '必须有动画窗口状态');
});

test('宿主: rect 无效 / 不可见时宁可不显示（避免画到错位置）', () => {
  assert.match(hostSrc, /if \(width <= 0 \|\| height <= 0\) return null;/);
  assert.match(hostSrc, /if \(!r\) \{\s*\n\s*host\.rect = null;/,
    'rect 无效时要清空并隐藏');
  // 0.37.1：加了全屏遮罩条件——遮罩期间原生视图必须藏起来（DOM 遮罩盖不住它）
  assert.match(hostSrc, /const shouldShow = host\.visible && !overlayOpen && Boolean\(host\.rect\) && id === active;/,
    '四者同时成立才显示：面板想显示 + 没有全屏遮罩 + rect + 是活动标签');
  // 0.43.2：切会话 / 切进 Super-Agent / 切进设置页时，必须强制隐藏其它全部会话的原生 WebContentsView
  assert.match(hostSrc, /export function hideAllHosts\(/, 'browser-view-host 必须导出 hideAllHosts');
  assert.match(appSrc, /if \(page === 'superagent'\)/,
    'App 切到 Super-Agent 页时要把 browserPanelSession 切到总控会话（隐藏旧会话原生浏览器）');
});
