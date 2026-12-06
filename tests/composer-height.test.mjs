// 0.36.4 用户实测：会话 A 的输入框打了几行没发，切到会话 B 发一条消息，再切回 A——草稿文字回来了，
// 输入框却被压回一行高，多行字挤在框里滚动。
// 根因：高度只在 onChange（敲键盘）时重算；恢复草稿 / 回填旧消息 / 取回排队消息是程序改值，没人重算。
//
// 这里测三层：
//   ① lib/composer-size.mjs 的行为（假元素）
//   ② 接线：Composer 在「值一变」和「宽度一变」时都调它；onChange 和 App 都不许再自己改高度
//   ③ 连带修的第二个问题：跨项目点会话不许提前清空输入框（否则刚离开那个会话的草稿会丢）
// 真实行为（真 Electron、真实鼠标点侧栏）由 scripts/probe-composer-height.mjs 对照验证。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import {
  fitComposerHeight, keepComposerEndInView, refitComposerValue, refitComposerWidth, COMPOSER_MAX_HEIGHT
} from '../desktop/src/renderer/lib/composer-size.mjs';

// 只留代码：整行注释去掉——断言针对的是代码，注释里提到「style.height」「setInput('')」不算违规
const read = (rel) => readFileSync(path.resolve(import.meta.dirname, '..', rel), 'utf8').replace(/\r\n/g, '\n').replace(/^[ \t]*\/\/.*$/gm, '');
const app = read('desktop/src/renderer/App.jsx');
const composer = read('desktop/src/renderer/components/Composer.jsx');

// 假 textarea：content = 文字需要的高度；没写行内高度（或写的是 auto）时框就是内容那么高，
// 写了固定高度就以它为准；scrollHeight 取两者较大，scrollTop 夹在 0 到最大可滚动距离之间——和真 textarea 一致。
// 记下每次写进 style.height 的值。
function fakeEl({ value = '', content = 24, width = 600, focused = false, caret = null } = {}) {
  const writes = [];
  let height = '';
  let scrolled = 0;
  const el = {
    value, content, clientWidth: width,
    selectionStart: caret ?? value.length, selectionEnd: caret ?? value.length,
    writes,
    ownerDocument: {}, getBoundingClientRect: () => ({ width }),
  };
  el.setSelectionRange = (s, e) => { el.selectionStart = s; el.selectionEnd = e; };
  Object.defineProperty(el, 'clientHeight', { get: () => (height && height !== 'auto' ? parseFloat(height) : el.content) });
  Object.defineProperty(el, 'scrollHeight', { get: () => Math.max(el.content, el.clientHeight) });
  Object.defineProperty(el, 'scrollTop', {
    get: () => scrolled,
    set: (v) => { scrolled = Math.max(0, Math.min(v, el.scrollHeight - el.clientHeight)); },
  });
  const style = {};
  Object.defineProperty(style, 'height', { get: () => height, set: (v) => { height = v; writes.push(v); } });
  el.style = style;
  el.ownerDocument.activeElement = focused ? el : null;
  return el;
}
const atEnd = (el) => el.scrollTop + el.clientHeight >= el.scrollHeight - 1;
const caretAt = (el) => [el.selectionStart, el.selectionEnd];

test('多行草稿：先回 auto 再量，写到刚好装下（三行 = 72）', () => {
  const el = fakeEl({ value: 'A-1\nA-2\nA-3', content: 72 });
  assert.equal(fitComposerHeight(el), false);
  assert.deepEqual(el.writes, ['auto', '72px']);
});

test('内容变少会缩回去：上一版写死的 160 不会留着', () => {
  const el = fakeEl({ content: 24 });
  el.style.height = '160px'; // 切到空草稿的会话之前，框是高的
  assert.equal(fitComposerHeight(el), false);
  assert.equal(el.style.height, '24px');
});

test('超过上限：停在 160，并告诉调用方「装不下、框里可以滚动」', () => {
  assert.equal(COMPOSER_MAX_HEIGHT, 160);
  const el = fakeEl({ content: 288 });
  assert.equal(fitComposerHeight(el), true);
  assert.equal(el.style.height, '160px');
});

test('没渲染出来（宽 0）的输入框量不准：不动它，也不报错', () => {
  const el = fakeEl({ content: 120, width: 0 });
  assert.equal(fitComposerHeight(el), false);
  assert.equal(fitComposerHeight(null), false);
  assert.deepEqual(el.writes, []);
});

test('装不下的长草稿：没聚焦且光标在末尾 → 滚到末尾', () => {
  const el = fakeEl({ content: 288 });
  fitComposerHeight(el); // 十二行装在 160 高的框里，可以滚动
  el.scrollTop = 0;
  assert.equal(keepComposerEndInView(el), true);
  assert.ok(atEnd(el), '要滚到底');
  assert.equal(el.scrollTop, 128);
});

test('人正在框里打字：浏览器自己跟着光标滚，这里不插手', () => {
  const el = fakeEl({ content: 288, focused: true });
  fitComposerHeight(el);
  el.scrollTop = 24;
  assert.equal(keepComposerEndInView(el), false);
  assert.equal(el.scrollTop, 24);
});

test('光标在中间（或有选区）→ 不动滚动位置', () => {
  const middle = fakeEl({ value: '一二三四五', content: 288, caret: 2 });
  fitComposerHeight(middle);
  middle.scrollTop = 24;
  assert.equal(keepComposerEndInView(middle), false);
  assert.equal(middle.scrollTop, 24);
  assert.equal(keepComposerEndInView(null), false);
});

test('值一变就重量：恢复出来的多行草稿装得下，装不下的长草稿停在末尾', () => {
  const three = fakeEl({ value: 'C-1\nC-2\nC-3\nC-4', content: 96, caret: 0 });
  assert.equal(refitComposerValue(three), false);
  assert.equal(three.style.height, '96px');
  const twelve = fakeEl({ value: 'B-1\nB-2', content: 288, caret: 0 });
  assert.equal(refitComposerValue(twelve), true);
  assert.equal(twelve.style.height, '160px');
  assert.ok(atEnd(twelve));
});

test('刚挂载就带着长草稿（从设置页回来）：输入框没被聚焦过、光标在开头 → 光标放到末尾，并显示末尾', () => {
  const el = fakeEl({ value: 'B-1\nB-2', content: 288, caret: 0 });
  assert.equal(refitComposerValue(el), true);
  assert.deepEqual(caretAt(el), [7, 7], "'B-1\\nB-2' 共 7 个字符：光标放到末尾");
  assert.equal(el.style.height, '160px');
  assert.ok(atEnd(el));
});

test('挂载之后再变值：不动光标；正在里面改中间某处时不拽到末尾', () => {
  const el = fakeEl({ value: '一二三四五', content: 288, caret: 0 });
  refitComposerValue(el); // 挂载
  el.value = '一二三四五六'; // 在开头补了一个字（光标还在开头）
  el.selectionStart = 1; el.selectionEnd = 1;
  el.scrollTop = 0;
  assert.equal(refitComposerValue(el), true);
  assert.deepEqual(caretAt(el), [1, 1], '光标不许被挪走');
  assert.equal(el.scrollTop, 0, '人在开头改字，不许滚到末尾');
});

test('refitComposerValue：输入框没挂载 / 没渲染出来 → false，不报错', () => {
  assert.equal(refitComposerValue(null), false);
  const el = fakeEl({ content: 120, width: 0 });
  assert.equal(refitComposerValue(el), false);
  assert.deepEqual(el.writes, []);
});

test('宽度变了、原来停在末尾：折行变多以后仍停在末尾', () => {
  const el = fakeEl({ content: 288 });
  fitComposerHeight(el);
  el.scrollTop = 1e9; // 滚到底（十二行装在 160 高的框里）
  el.content = 360; // 窗口变窄，同样的字折成了十五行；此时回调才跑，框里已经漂离原来的位置
  refitComposerWidth(el);
  assert.equal(el.style.height, '160px');
  assert.ok(atEnd(el), '要跟着挪到新的底');
});

test('宽度变了、原来翻上去看：滚动位置保持原样，不把人拽回末尾', () => {
  const el = fakeEl({ content: 288 });
  fitComposerHeight(el);
  el.scrollTop = 24; // 在看中间某一段
  el.content = 360;
  refitComposerWidth(el);
  assert.equal(el.scrollTop, 24);
  assert.equal(atEnd(el), false);
});

test('宽度变了、内容本来装得下：折行后超过上限，就挪到末尾（之前看到的就是末尾）', () => {
  const el = fakeEl({ content: 120 });
  fitComposerHeight(el);
  el.content = 240;
  refitComposerWidth(el);
  assert.equal(el.style.height, '160px');
  assert.ok(atEnd(el));
});

test('从没量过（比如挂载时宽度是 0）：宽度变化时只重量，不猜滚动位置', () => {
  const el = fakeEl({ content: 240 });
  refitComposerWidth(el);
  assert.equal(el.style.height, '160px');
  assert.equal(el.scrollTop, 0);
});

test('接线：输入框高度只由 Composer 的 layout effect 管，值一变就重量', () => {
  assert.match(composer, /import React, \{ useEffect, useLayoutEffect, useRef, useState \} from 'react';/);
  assert.match(composer, /import \{ refitComposerValue, refitComposerWidth \} from '\.\.\/lib\/composer-size\.mjs';/);
  assert.match(composer, /useLayoutEffect\(\(\) => \{\n\s+refitComposerValue\(inputRef\.current\);\n\s+\}, \[input, inputRef\]\);/);
});

test('接线：onChange 与 App.jsx 都不再直接改 textarea 的高度', () => {
  assert.match(composer, /onChange=\{\(e\) => setInput\(e\.target\.value\)\}/);
  assert.doesNotMatch(composer, /style\.height/, 'Composer 里只允许 composer-size.mjs 写高度');
  assert.doesNotMatch(app, /style\.height/, 'App 里不许再改输入框高度（发送 / 入队后的 style.height=auto 已交给 Composer）');
});

test('接线：宽度变了（右栏开合 / 窗口缩放）推到下一帧再重量，且只认宽度', () => {
  const i = composer.indexOf('const observer = new ResizeObserver(() => {');
  assert.ok(i > 0, '找不到输入框的 ResizeObserver');
  const block = composer.slice(composer.lastIndexOf('useEffect(() => {', i), composer.indexOf('}, [inputRef]);', i));
  assert.match(block, /let width = el\.getBoundingClientRect\(\)\.width;/);
  // 在 ResizeObserver 回调里直接改尺寸，页面会报「ResizeObserver loop completed with undelivered notifications」
  assert.match(block, /frame = requestAnimationFrame\(\(\) => \{\n\s+frame = 0;\n\s+const next = el\.getBoundingClientRect\(\)\.width;\n\s+if \(next === width\) return;\n\s+width = next;\n\s+refitComposerWidth\(el\);\n\s+\}\);/,
    '必须在 requestAnimationFrame 里比宽度并重量；直接在回调里改会来回抖');
  assert.match(block, /observer\.observe\(el\);/);
  assert.match(block, /return \(\) => \{ observer\.disconnect\(\); cancelAnimationFrame\(frame\); \};/);
});

// 从函数开头截到第一行顶格两格的「};」
const bodyOf = (src, start) => {
  const i = src.indexOf(start);
  assert.ok(i >= 0, '找不到：' + start);
  return src.slice(i, src.indexOf('\n  };', i));
};

test('跨项目点会话 / 切项目：不许提前清空输入框（草稿的存取交给 activeId 那个 layout effect）', () => {
  // 0.36.3 加了草稿按会话存取之后，这里的 setInput('') 发生在 activeId 还是旧会话的时候，
  // 草稿记录会把旧会话记成「空的」→ 跨项目点会话，刚离开那个会话的草稿就丢了（0.36.4 实测）。
  for (const start of ['const openProjectSession = async (p, s) => {', 'const switchProject = async (p) => {']) {
    const body = bodyOf(app, start);
    assert.ok(body.includes('openSession('), start + ' 里应该切会话');
    assert.doesNotMatch(body, /setInput\(''\)|setAttachments\(\[\]\)/, start + ' 不许在切会话之前清空输入框');
  }
  // 草稿按会话存取的那段还在（存下 → 恢复 → 作废编辑态）
  assert.match(app, /composerDraftsRef\.current\.set\(prev\.key,/);
  assert.match(app, /setInput\(next\.input\);/);
});
