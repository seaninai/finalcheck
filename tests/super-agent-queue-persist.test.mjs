// Bug 1 回归测试：Super-Agent 切去其他会话再切回时保留队列/草稿/右栏 tab，
// 且后台回合正常结束（run-settled）后自动泵发未扣住的排队消息。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { shouldHoldOnRunSettled } from '../desktop/src/renderer/lib/orchestrator-view.mjs';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (rel) => readFileSync(path.join(repoRoot, rel), 'utf8');

test('shouldHoldOnRunSettled: 仅在明确非 ok outcome 时扣住队列', () => {
  assert.equal(shouldHoldOnRunSettled({ kind: 'run-settled', outcome: 'ok' }), false);
  assert.equal(shouldHoldOnRunSettled({ kind: 'run-settled' }), false);
  assert.equal(shouldHoldOnRunSettled(null), false);
  assert.equal(shouldHoldOnRunSettled({ kind: 'run-settled', outcome: 'cancelled' }), true);
  assert.equal(shouldHoldOnRunSettled({ kind: 'run-settled', outcome: 'error' }), true);
});

test('App.jsx: Super-Agent 访问过即保持挂载，切换页面时只通过 hidden 隐藏不卸载', () => {
  const app = read('desktop/src/renderer/App.jsx');
  assert.match(app, /const \[superAgentVisited, setSuperAgentVisited\] = useState\(false\);/);
  assert.match(app, /if \(page === 'superagent'\) setSuperAgentVisited\(true\);/);
  assert.match(app, /\(page === 'superagent' \|\| superAgentVisited\) \? \(\s*<SuperAgentPage\s+hidden=\{page !== 'superagent'\}/);
  assert.doesNotMatch(app, /\)\s*:\s*page === 'superagent'\s*\?\s*[\s\S]{0,160}<SuperAgentPage/);
});

test('SuperAgentPage.jsx: 隐藏时收起原生浏览器占位，后台 run-settled 按 outcome 决定泵发或扣住', () => {
  const page = read('desktop/src/renderer/pages/SuperAgentPage.jsx');
  assert.match(page, /hidden = false,/);
  assert.match(page, /data-testid="sa-page" aria-hidden=\{hidden \|\| undefined\} className=\{`relative flex-1 min-h-0 flex overflow-hidden\$\{hidden \? ' hidden' : ''\}`\}/);
  assert.match(page, /collapsed=\{saRailCollapsed \|\| hidden\}/);
  assert.match(page, /isPanelOwner=\{!hidden\}/);
  assert.match(page, /messagesRef\.current = mapped;\s*setMessages\(mapped\);/);
  assert.match(page, /queueRef\.current = \[\.\.\.queueRef\.current, payload\];\s*setQueueItems\(queueRef\.current\);/);
  assert.match(page, /if \(ev\.kind === 'run-settled'\)[\s\S]{0,520}const failed = shouldHoldOnRunSettled\(ev\);[\s\S]{0,300}if \(!failed\) pumpQueue\(\);/);
});
