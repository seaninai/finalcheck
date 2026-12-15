// 0.38.1：看图去重 / 单条消息图片上限 / 视频联系图。
//
// 真机证据（D:\fcloud-fc 视频会话 9966ffa6）：一个回合 31 次 view_image、68 张图，
// 其中 stills/t24_40.png 被看了 17 次、t19_60.png 12 次；每次都要重新上传、重新计费。
// 这里锁住三条：同像素图不再重复附、单条消息最多 8 张、视频能用 times 拼联系图。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { appendToolImages } from '../desktop/src/main/agent-service.mjs';

const repoRoot = new URL('..', import.meta.url);
const read = (rel) => readFileSync(new URL(rel, repoRoot), 'utf8');

const batch = (images) => [{ trace: { tool: 'view_image' }, images }];
const img = (hash, label = 'frame.png', force = false) => ({ mime: 'image/png', base64: 'AAAA', label, hash, force });
const imageCount = (msg) => (Array.isArray(msg.content) ? msg.content.filter((p) => p.type === 'image_url').length : 0);
const textOf = (msg) => (typeof msg.content === 'string' ? msg.content : msg.content.map((p) => p.text || '').join(''));

test('同一张图（hash 相同）本轮只附一次，第二次只回文字说明', () => {
  const convo = [];
  appendToolImages(convo, batch([img('h1', 'a.png')]));
  assert.equal(imageCount(convo[0]), 1);

  appendToolImages(convo, batch([img('h1', 'a.png')]));
  assert.equal(convo.length, 2);
  assert.equal(imageCount(convo[1]), 0, '重复图不能再附');
  assert.match(textOf(convo[1]), /像素完全相同/);
  assert.match(textOf(convo[1]), /不会得到新信息/);
});

test('同一批里出现两次同一张图也只附一次', () => {
  const convo = [];
  appendToolImages(convo, batch([img('h1', 'a.png'), img('h1', 'a-copy.png')]));
  assert.equal(imageCount(convo[0]), 1);
  assert.match(textOf(convo[0]), /其中 1 张与本轮已经看过的像素完全相同/);
});

test('force:true 可以绕过去重（确实需要重看未变化的图）', () => {
  const convo = [];
  appendToolImages(convo, batch([img('h1', 'a.png')]));
  appendToolImages(convo, batch([img('h1', 'a.png', true)]));
  assert.equal(imageCount(convo[1]), 1);
});

test('不同内容（hash 不同）照常附上', () => {
  const convo = [];
  appendToolImages(convo, batch([img('h1'), img('h2')]));
  assert.equal(imageCount(convo[0]), 2);
});

test('一条消息最多 8 张，超出只列名字、下一批还能再附', () => {
  const convo = [];
  const ten = Array.from({ length: 10 }, (_, i) => img(`h${i}`, `f${i}.png`));
  appendToolImages(convo, batch(ten));
  assert.equal(imageCount(convo[0]), 8);
  assert.match(textOf(convo[0]), /另有 2 张本次未附上/);

  appendToolImages(convo, batch([img('h8', 'f8.png'), img('h9', 'f9.png')]));
  assert.equal(imageCount(convo[1]), 2, '被截断的图不能记成已看过');
  assert.doesNotMatch(textOf(convo[1]), /像素完全相同/);
});

test('连续看同一张 20 次只附 1 张（真机 t24_40.png 被看 17 次的回归）', () => {
  const convo = [];
  for (let i = 0; i < 20; i++) appendToolImages(convo, batch([img('same', 't24_40.png')]));
  assert.equal(convo.reduce((n, m) => n + imageCount(m), 0), 1, '20 次里只允许 1 次带图');
  assert.equal(convo.filter((m) => textOf(m).includes('像素完全相同')).length, 19);
});

test('老的图片消息仍然只保留 4 条、超了回收到 2 条（原行为不变）', () => {
  const convo = [];
  for (let i = 0; i < 5; i++) appendToolImages(convo, batch([img(`h${i}`, `f${i}.png`)]));
  const live = convo.filter((m) => m.__fcImages);
  assert.equal(live.length, 2, '第 5 批到来时应回收到 2 条带图消息');
  const placeholders = convo.flatMap((m) => (Array.isArray(m.content) ? m.content : [])).filter((p) => p.type === 'text' && p.text.includes('较早的图片已从上下文移除'));
  assert.equal(placeholders.length, 3);
});

test('没开视觉时只发文字，不发图', () => {
  const convo = [];
  appendToolImages(convo, batch([img('h1')]), { vision: false });
  assert.equal(imageCount(convo[0]), 0);
  assert.match(textOf(convo[0]), /没有开启视觉能力/);
});

test('视频联系图：capture_screenshot 接受 times，截图页真的拼格子', () => {
  const tools = read('desktop/src/main/agent-tools.mjs');
  assert.match(tools, /times: times\.join\(','\)/, '视频分支要把 times 传给截图通道');
  assert.match(tools, /times\.length > 1/, '多帧走联系图，单帧保持原行为');
  const page = read('desktop/src/renderer/SnapshotPage.jsx');
  assert.match(page, /params\.times/, '截图页要读取 times');
  assert.match(page, /filter\(\(x\) => x !== ''\)/, 'times 为空时不能把空串变成 0 秒');
  assert.match(page, /drawImage\(v, left, top, cellW, cellH\)/, '联系图要按格子画');
  assert.match(page, /联系图/);
  const schema = read('desktop/src/main/agent-service.mjs');
  assert.match(schema, /times: \{type: 'array',items: \{type: 'number'\}/);
});

test('每回合看图预算 24 张，到顶给替代办法', () => {
  const src = read('desktop/src/main/agent-tools.mjs');
  assert.match(src, /const VIEW_IMAGES_PER_TURN = 24;/);
  assert.match(src, /本轮看图已达上限/);
  assert.match(src, /capture_screenshot 传 times/);
});

test('ffmpeg 快速通道：联系图布局 + 失败回退到渲染层', async () => {
  const { videoGridLayout } = await import('../desktop/src/main/capture.mjs');
  assert.deepEqual(videoGridLayout(4, 1280), { count: 4, cols: 2, rows: 2, cellW: 640 });
  assert.deepEqual(videoGridLayout(5, 1280), { count: 5, cols: 3, rows: 2, cellW: 426 });
  assert.equal(videoGridLayout(9, 1280).rows, 3, '9 帧应是 3×3');
  assert.equal(videoGridLayout(12, 1280).count, 9, '最多 9 帧');
  const tools = read('desktop/src/main/agent-tools.mjs');
  assert.match(tools, /cap\.captureVideoFrames\(\{ file: abs, times: wanted, width, outDir \}\)/, '视频优先走 ffmpeg 直出');
  assert.match(tools, /\} else if \(times\.length > 1\) \{/, 'ffmpeg 不可用时回退隐藏窗口联系图');
  assert.match(tools, /shot = await cap\.captureSnapshot\(\{ kind: 'video', url, time: String\(wanted\[0\]\)/, '单帧也要回退');
});

test('打包版两个 capture 模块实例共享截图通道状态（否则视频/PDF 截图永远未初始化）', async () => {
  const a = await import('../desktop/src/main/capture.mjs?instance=bundled');
  const b = await import('../desktop/src/main/capture.mjs?instance=src');
  a.setSnapshotRenderer({ file: 'D:/x/renderer/index.html', preload: 'D:/x/preload.mjs' });
  assert.equal(b.getSnapshotRenderer().file, 'D:/x/renderer/index.html');
  assert.equal(b.getSnapshotRenderer().preload, 'D:/x/preload.mjs');
});
