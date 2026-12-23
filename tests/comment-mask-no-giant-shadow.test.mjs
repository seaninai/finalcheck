// 0.40.9：右侧栏 PDF / 图片点评拖框后整窗变黑（GPU 要光栅化 9999px 扩散阴影的巨型图层）。
// 回归：框外压暗改用四块半透明遮罩围出「洞」，点评相关代码里不再出现 9999px 的 box-shadow。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';

const repoRoot = path.resolve(import.meta.dirname, '..');
const read = (p) => readFileSync(path.join(repoRoot, p), 'utf8');

test('点评框外压暗不用 9999px 巨型阴影（会要求 GPU 光栅化上万像素图层）', () => {
  // 只查代码本体（注释里提到旧写法是说明，不算违规）：不能出现 9999px 阴影类名 / 9999px_rgba 值
  const stripComments = (s) => s.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\{\/\*[\s\S]*?\*\/\}/g, '').replace(/^\s*\/\/.*$/gm, '');
  const region = stripComments(read('desktop/src/renderer/chat/RegionComment.jsx'));
  const pane = stripComments(read('desktop/src/renderer/chat/BrowserPane.jsx'));
  assert.equal(/9999px/.test(region), false, 'RegionComment 不能再有 9999px 阴影');
  assert.equal(/9999px/.test(pane), false, 'BrowserPane 选区也不能再有 9999px 阴影');
  assert.equal(/shadow-\[0_0_0_9999px/.test(region + pane), false);
});

test('RegionComment：四块遮罩围洞 + 选区框保留；拖框层自身裁剪，遮罩不会溢出到画布外', () => {
  const region = read('desktop/src/renderer/chat/RegionComment.jsx');
  assert.match(region, /data-testid="region-comment"/);
  assert.match(region, /overflow-hidden/, '框选层要裁剪遮罩');
  assert.equal((region.match(/bg-black\/\[0\.18\]/g) || []).length, 4, '上下左右四块遮罩');
  assert.match(region, /data-testid="region-comment-box"/);
  assert.match(region, /pointer-events-none absolute border-2 border-gold bg-gold\/15/);
});

test('BrowserPane：冻结截图上的选区同样用四块遮罩（百分比定位），保留 browser-pick-box', () => {
  const pane = read('desktop/src/renderer/chat/BrowserPane.jsx');
  assert.equal((pane.match(/bg-black\/\[0\.22\]/g) || []).length, 4, '上下左右四块遮罩');
  assert.match(pane, /data-testid="browser-pick-box"/);
  assert.match(pane, /pointer-events-none absolute border-2 border-gold bg-gold\/15/);
  assert.match(pane, /calc\(\$\{T\} \+ \$\{H\}\)/, '下遮罩从选区底边开始');
});
