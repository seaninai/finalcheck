import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const messageListSrc = fs.readFileSync(path.join(ROOT, 'desktop/src/renderer/components/MessageList.jsx'), 'utf8');
const sidebarSrc = fs.readFileSync(path.join(ROOT, 'desktop/src/renderer/components/Sidebar.jsx'), 'utf8');

test('MessageList: scroll containers enforce overscroll-contain to prevent scroll chaining', () => {
  assert.match(messageListSrc, /data-testid="message-scroll"[^>]*overscroll-contain/);
  assert.match(messageListSrc, /data-testid="pasted-text-block"[\s\S]{0,180}overscroll-contain/);
});

test('MessageList: streaming assistant messages avoid transition-all and animate-bounce jitter', () => {
  assert.doesNotMatch(messageListSrc, /className=\{`w-full border-l-2 pl-4 transition-all/);
  assert.match(messageListSrc, /className=\{`w-full border-l-2 pl-4 transition-colors duration-200 cv-auto/);
  assert.doesNotMatch(messageListSrc, /animate-bounce/);
  assert.match(messageListSrc, /fc-compact-dot/);
});

test('MessageList: user action bar and JumpToBottom support keyboard focus-within and crisp press feedback', () => {
  assert.match(messageListSrc, /group-hover:opacity-100 group-focus-within:opacity-100/);
  const jumpIdx = messageListSrc.indexOf('data-testid="scroll-bottom"');
  assert.ok(jumpIdx > 0);
  const jumpSnippet = messageListSrc.slice(jumpIdx, jumpIdx + 560);
  assert.doesNotMatch(jumpSnippet, /transition-all/);
  assert.match(jumpSnippet, /aria-label=/);
  assert.match(jumpSnippet, /active:scale-95/);
  assert.match(jumpSnippet, /focus-visible:ring-1/);
});

test('Sidebar: scroll container enforces overscroll-contain and rows expose keyboard focus-within actions', () => {
  assert.match(sidebarSrc, /data-sidebar-scroll[^>]*overscroll-contain/);
  const focusHideMatches = sidebarSrc.match(/group-hover:opacity-0 group-focus-within:opacity-0/g) || [];
  const focusShowMatches = sidebarSrc.match(/group-hover:opacity-100 group-focus-within:opacity-100/g) || [];
  assert.equal(focusHideMatches.length, 2, 'both session timestamp and project count hide on focus-within');
  assert.equal(focusShowMatches.length, 2, 'both session and project hover action bars reveal on focus-within');
  assert.match(sidebarSrc, /active:scale-\[0\.99\]/);
  assert.match(sidebarSrc, /active:scale-95/);
  assert.match(sidebarSrc, /transition-transform duration-200/);
});
