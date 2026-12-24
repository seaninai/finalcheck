// 0.41.2：点评框选「快速松手就整窗黑」的根因修复回归。
// 真机日志（0.41.1 ErrorBoundary）抓到：
//   Minified React error #185 → at RegionComment → setPopPos({left, top}) in useLayoutEffect(..., [box, targetRef])
// → 每次都是新对象字面量，effect 反复触发导致同一轮同步提交里嵌套更新 50+ 层，React 卸载整棵界面树。
// 修法：位置改成渲染期纯函数计算（regionPopoverPos），不再在 layout effect 里 setState；写框加等值守卫。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';

import { sameBox, regionPopoverPos } from '../desktop/src/renderer/lib/region-comment.mjs';

const repoRoot = path.resolve(import.meta.dirname, '..');
const read = (p) => readFileSync(path.join(repoRoot, p), 'utf8');
const stripComments = (s) => s.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\{\/\*[\s\S]*?\*\/\}/g, '').replace(/^\s*\/\/.*$/gm, '');

test('sameBox：同值（含 dragging 变化）判断正确', () => {
  const a = { x: 1, y: 2, w: 30, h: 40, dragging: true };
  assert.equal(sameBox(a, { ...a }), true);
  assert.equal(sameBox(a, { ...a, dragging: false }), false);
  assert.equal(sameBox(a, { ...a, x: 2 }), false);
  assert.equal(sameBox(null, null), true);
  assert.equal(sameBox(null, a), false);
  assert.equal(sameBox(a, null), false);
});

test('regionPopoverPos：默认在选区右侧；右边放不下翻到左侧；夹在视口内', () => {
  const right = regionPopoverPos({ rect: { left: 100, top: 80 }, box: { x: 0, y: 0, w: 60, h: 30 }, innerWidth: 1200, innerHeight: 800 });
  assert.deepEqual(right, { left: 172, top: 80 });
  const flipped = regionPopoverPos({ rect: { left: 800, top: 80 }, box: { x: 0, y: 0, w: 360, h: 30 }, innerWidth: 1200, innerHeight: 800 });
  assert.deepEqual(flipped, { left: 488, top: 80 });
  const clamped = regionPopoverPos({ rect: { left: 5, top: 790 }, box: { x: 0, y: 0, w: 10, h: 10 }, innerWidth: 1200, innerHeight: 800 });
  assert.deepEqual(clamped, { left: 27, top: 612 });
});

test('regionPopoverPos：缺 rect / 缺 box / NaN 时返回 null（不产出 NaN 位置去 setState）', () => {
  assert.equal(regionPopoverPos({ rect: null, box: { x: 0, y: 0, w: 1, h: 1 } }), null);
  assert.equal(regionPopoverPos({ rect: { left: 1, top: 1 }, box: null }), null);
  assert.equal(regionPopoverPos({ rect: { left: NaN, top: 1 }, box: { x: 0, y: 0, w: 1, h: 1 } }), null);
  assert.equal(regionPopoverPos({}), null);
});

test('源码守卫：RegionComment 不再在 useLayoutEffect 里 setState（#185 的循环源）', () => {
  const src = stripComments(read('desktop/src/renderer/chat/RegionComment.jsx'));
  assert.equal(/setPopPos/.test(src), false, '不能再有 setPopPos state');
  assert.equal(/useLayoutEffect/.test(src), false, '不能再有 useLayoutEffect');
  assert.match(src, /regionPopoverPos\(/, '位置改为渲染期纯函数计算');
  assert.match(src, /writeBox\(/, '写框走等值守卫');
});
