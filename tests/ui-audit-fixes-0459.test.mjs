import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';

const ROOT = path.resolve(import.meta.dirname, '..');
const read = (rel) => readFileSync(path.join(ROOT, rel), 'utf8');

test('openSession 防并发切会话乱序覆盖 & queueGet 回写前校验活跃会话', () => {
  const app = read('desktop/src/renderer/App.jsx');
  assert.match(app, /const openSeqRef = useRef\(0\)/);
  assert.match(app, /if \(!stayOnCurrent && openSeqRef\.current !== seq\) return;/);

  const lifecycle = read('desktop/src/renderer/app/use-session-lifecycle.mjs');
  assert.match(lifecycle, /if \(activeIdRef\.current !== s\.id\) return;\s*setMessages/);
});

test('/compact 与 Steer 异步收尾防跨会话污染，编辑取消保留原草稿', () => {
  const app = read('desktop/src/renderer/App.jsx');
  const runCompact = app.slice(app.indexOf('const runCompact'), app.indexOf('const chooseSlash'));
  assert.match(runCompact, /if \(activeIdRef\.current !== sid\) return;/);
  assert.match(runCompact, /openSession\(sid, null, \{ stayOnCurrent: true \}\)/);

  const qr = read('desktop/src/renderer/lib/use-queue-and-rewind.mjs');
  assert.match(qr, /const note = \(content\) => \{\s*if \(activeIdRef\.current !== sid\) return;/);
  assert.match(qr, /prevInput: input/);
  assert.match(qr, /setInput\(editing\?\.prevInput \|\| ''\)/);
});

test('权限/上下文菜单点击外部可关闭，IME 229 防误发送，AI 回答提供一键复制', () => {
  const composer = read('desktop/src/renderer/components/Composer.jsx');
  assert.match(composer, /data-composer-menu="perm"/);
  assert.match(composer, /data-composer-menu="context"/);
  assert.match(composer, /e\.keyCode === 229 \|\| e\.key === 'Process'/);

  const shortcuts = read('desktop/src/renderer/app/use-app-shortcuts.mjs');
  assert.match(shortcuts, /\(menu === 'perm' \|\| menu === 'context'\) && !e\.target\?\.closest\?\.\('\[data-composer-menu\]'\)/);

  const ml = read('desktop/src/renderer/components/MessageList.jsx');
  assert.match(ml, /data-testid="assistant-copy-btn"/);
});

test('md.jsx 正确包裹 .sr-only，use-remote-sync 清理防抖 timer，agent-chat 冲突文案修正', () => {
  const md = read('desktop/src/renderer/chat/md.jsx');
  assert.match(md, /<div className="relative">[\s\S]*?<span role="status" className="sr-only">/);

  const sync = read('desktop/src/renderer/app/use-remote-sync.mjs');
  assert.match(sync, /if \(pend\.timer\) \{ clearTimeout\(pend\.timer\); pend\.timer = null; \}/);

  const ipc = read('desktop/src/main/ipc/ipc-agent.mjs');
  assert.match(ipc, /这个会话还在运行，请等待结束或先停止后再发送/);
});
