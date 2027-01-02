import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (rel) => readFileSync(path.join(ROOT, rel), 'utf8');

test('styles.css 定义 .fc-chat-col（居中 800px）并在 CU 迷你窗下回落为 100% 宽度', () => {
  const css = read('desktop/src/renderer/styles.css');
  assert.match(
    css,
    /\.fc-chat-col\s*\{[^}]*width:\s*100%;[^}]*max-width:\s*800px;[^}]*margin-inline:\s*auto;/s,
    'styles.css 必须定义 .fc-chat-col（width: 100%; max-width: 800px; margin-inline: auto;）'
  );
  assert.match(
    css,
    /body\.fc-cu-mini\s+\.fc-chat-col\s*\{\s*max-width:\s*100%;\s*\}/,
    'CU 迷你窗下必须通过 body.fc-cu-mini .fc-chat-col { max-width: 100%; } 释放全宽'
  );
});

test('MessageList.jsx 使用 .fc-chat-col 且不再使用 max-w-[96%]', () => {
  const ml = read('desktop/src/renderer/components/MessageList.jsx');
  assert.match(ml, /className="fc-chat-col space-y-5"/, 'MessageList 内容容器应使用 fc-chat-col space-y-5');
  assert.ok(!ml.includes('max-w-[96%]'), 'MessageList.jsx 不应再包含 max-w-[96%]');
  assert.match(ml, /pb-6/, 'MessageList 滚动容器应保留底部呼吸留白 pb-6');
  assert.match(ml, /glass-bubble max-w-\[82%\]/, '用户气泡最大宽度应限制为 max-w-[82%]');
});

test('EmptyState / ChatStatusBanners / FirstRunCard 与 .fc-chat-col 对齐', () => {
  assert.match(read('desktop/src/renderer/components/EmptyState.jsx'), /\bfc-chat-col\b/);
  assert.match(read('desktop/src/renderer/components/ChatStatusBanners.jsx'), /\bfc-chat-col\b/);
  assert.match(read('desktop/src/renderer/components/FirstRunCard.jsx'), /\bfc-chat-col\b/);
});
