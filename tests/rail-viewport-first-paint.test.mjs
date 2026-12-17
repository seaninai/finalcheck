// 0.38.3：右栏内置浏览器首帧只画上半页（缩放整个窗口才刷新）的回归。
//
// 根因：内置视图在隐藏时被设成 1280×800 的视口；显示时 clear 覆盖后，页面退回 webContents
// 的窗口尺寸（1280×800），而右栏视图只有 619×680——页面只画上半页，下面一片黑。
// 修法：显示时把设备视口显式设成「原生视图的尺寸」，并在渲染层补两次强制 rect 上报。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const read = (rel) => readFileSync(new URL(`../${rel}`, import.meta.url), 'utf8');

test('显示中的标签：设备视口显式等于原生视图尺寸，不再 clear 后依赖 webContents 尺寸', () => {
  const src = read('desktop/src/main/browser-view-host.mjs');
  assert.match(src, /shown:\$\{size\.width\}x\$\{size\.height\}/, '视口 key 要带尺寸，右栏变宽变窄时重设');
  assert.match(src, /key === 'idle'[\s\S]{0,120}clearDeviceMetricsOverride/, '只有 idle 才 clear');
  assert.match(src, /Emulation\.setDeviceMetricsOverride/, '显示/隐藏都要显式给尺寸');
  assert.match(src, /0\.38\.3/, '留一条根因注释，避免以后有人改回 clear');
});

test('显示瞬间：先 visible 再强制 setBounds，并补一次 80ms relayout', () => {
  const src = read('desktop/src/main/browser-view-host.mjs');
  assert.match(src, /const justShown = !entry\.showing/);
  assert.match(src, /entry\.view\.setVisible\(true\)[\s\S]{0,200}entry\.boundsKey = null/);
  assert.match(src, /relayoutTimer = setTimeout\(\(\) =>/, '80ms 后要再设一次 bounds');
  assert.match(src, /entry\.viewportKey = null;[\s\S]{0,120}syncHiddenViewport\(entry, true\)/);
});

test('渲染层：首帧后补两次强制 rect 上报（150/500ms）+ 右栏宽度动画结束再报', () => {
  const pane = read('desktop/src/renderer/chat/BrowserPane.jsx');
  assert.match(pane, /setTimeout\(\(\) => reportRect\(true\), 150\)/);
  assert.match(pane, /setTimeout\(\(\) => reportRect\(true\), 500\)/);
  assert.match(pane, /addEventListener\?\.\('transitionend', onTransitionEnd\)/);
  assert.match(pane, /if \(!force && key === previous\) return/);
});
