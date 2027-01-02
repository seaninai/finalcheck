// CU 迷你模式会话自动贴底 + 360px 顶部停止条单行不换行防遮挡回归测试。
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (p) => readFileSync(path.join(repoRoot, p), 'utf8');
const indexSrc = read('desktop/src/main/index.mjs');
const messageList = read('desktop/src/renderer/components/MessageList.jsx');
const css = read('desktop/src/renderer/styles.css');

function bodyOf(src, marker) {
  const at = src.indexOf(marker);
  assert.ok(at >= 0, `源码里找不到 ${marker}`);
  const start = src.indexOf('{', at + marker.length);
  assert.ok(start > at, `${marker} 后面没有代码块`);
  let depth = 0;
  for (let i = start; i < src.length; i += 1) {
    if (src[i] === '{') depth += 1;
    else if (src[i] === '}') {
      depth -= 1;
      if (depth === 0) return src.slice(start + 1, i);
    }
  }
  assert.fail(`${marker} 的花括号没有闭合`);
}

test('index.mjs: injectCuBanner 顶部停止条单行不换行，且派发 fc-cu-mini-enter 事件并兜底滚底', () => {
  const inject = bodyOf(indexSrc, 'function injectCuBanner()');
  assert.match(inject, /white-space:nowrap/, '停止条必须设置 white-space:nowrap 防止 360px 下换行');
  assert.match(inject, /overflow:hidden;text-overflow:ellipsis/, '停止条必须设置溢出省略保护');
  assert.match(inject, /display:flex;align-items:center;justify-content:center/, '停止条应使用 flex 单行居中');
  assert.match(inject, /● 操控中 · 点此停止（动鼠标 \/ 按 ESC）/, '停止条文案必须精简以适配 360px 宽度');
  assert.match(
    inject,
    /window\.dispatchEvent\(new CustomEvent\('fc-cu-mini-enter'\)\)/,
    '挂完 fc-cu-mini 后必须派发 fc-cu-mini-enter 自定义事件通知渲染层贴底'
  );
  assert.ok(
    inject.indexOf("classList.add('fc-cu-mini')") < inject.indexOf("new CustomEvent('fc-cu-mini-enter')"),
    '必须先加 fc-cu-mini 类再派发 fc-cu-mini-enter 事件'
  );
  assert.match(inject, /querySelector\('\[data-testid="message-scroll"\]'\)/, '应包含兜底滚动查询');
  assert.match(inject, /sc\.scrollTop = sc\.scrollHeight/, '应包含兜底瞬时滚底');
  assert.ok(indexSrc.includes('按 ESC 或点右上角小窗'), '全屏遮罩的既有提示文案必须原样保留');
});

test('MessageList.jsx: 监听并清理 fc-cu-mini-enter，瞬时贴底临时开关 .cv-off 并在卸载时清理定时器', () => {
  const snap = bodyOf(messageList, 'const snapToBottomInstant = () =>');
  assert.match(snap, /classList\.add\('cv-off'\)/, 'snapToBottomInstant 必须临时挂 .cv-off');
  assert.match(snap, /requestAnimationFrame\(/, 'snapToBottomInstant 必须等一帧按真实高度重排');
  assert.match(snap, /el\.scrollTop = el\.scrollHeight/, 'snapToBottomInstant 必须滚到真实底部');
  assert.match(snap, /classList\.remove\('cv-off'\)/, 'snapToBottomInstant 收尾必须摘掉 .cv-off');
  assert.match(snap, /stickRef\.current = true;/, 'snapToBottomInstant 必须置 stickRef.current = true');
  assert.match(snap, /setShowJump\(false\);/, 'snapToBottomInstant 必须隐藏回到底部箭头');

  assert.match(
    messageList,
    /window\.addEventListener\('fc-cu-mini-enter',\s*onCuMiniEnter\)/,
    '必须监听 window 上的 fc-cu-mini-enter 事件'
  );
  assert.match(
    messageList,
    /window\.removeEventListener\('fc-cu-mini-enter',\s*onCuMiniEnter\)/,
    '卸载时必须移除 fc-cu-mini-enter 监听'
  );
  assert.match(messageList, /setTimeout\(\(\) => \{ snapToBottomInstant\(\); \},\s*140\)/, '收到事件后需补一次 ~140ms 后的二次贴底');
  assert.match(messageList, /clearTimeout\(cuTimer\)/, '卸载或重复触发时必须清理二次贴底定时器');
});

test('MessageList.jsx: 挂载并清理 ResizeObserver，尺寸变化时若 stickRef 为真且未在跳转则保持贴底', () => {
  assert.match(messageList, /new ResizeObserver\(\(\) =>/, '必须给滚动容器挂 ResizeObserver');
  assert.match(messageList, /if \(stickRef\.current && !jumpingRef\.current\)/, '仅当用户原本贴底且未在跳转动画中时才自动贴底');
  assert.match(messageList, /ro\.observe\(el\)/, '必须观察 scrollRef.current');
  assert.match(messageList, /ro\.disconnect\(\)/, '卸载时必须断开 ResizeObserver');
});

test('styles.css: CU 迷你模式下为 28px 固定顶部停止条预留 padding-top', () => {
  assert.match(
    css,
    /body\.fc-cu-mini main\.chat-veil\s*\{\s*padding-top:\s*28px;/,
    'body.fc-cu-mini main.chat-veil 必须留出 28px 顶部内边距避免首行消息被 #fc-cu-stop 遮挡'
  );
});
