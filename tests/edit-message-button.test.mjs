// 回归测试：历史消息下方「编辑并从这条重开」（IconEdit）完整链路
// 覆盖：MessageList → App.jsx → use-queue-and-rewind → Composer → App.sendOnce/use-chat-send
//
// 0.45.9 真实故障根因：
//   1. use-queue-and-rewind.mjs 的 startEdit 读取 `prevInput: input`，但 useQueueAndRewind 形参
//      与 App.jsx 调用处都漏传了 `input`，点击铅笔图标直接抛 ReferenceError: input is not defined。
//   2. MessageList 渲染的是 withModelDividers(messages) 插入模型切换分隔线后的 `shown`，
//      直接把 `shown` 下标 `i` 传给 onEditMessage 会在发生过模型切换的会话里导致
//      App.jsx `messages.slice(0, editing.index)` 错位多保留旧消息。

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { useQueueAndRewind } from '../desktop/src/renderer/lib/use-queue-and-rewind.mjs';
import { withModelDividers } from '../desktop/src/renderer/lib/model-switch.mjs';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (rel) => readFileSync(path.join(repoRoot, rel), 'utf8');

function createHarness(initial = {}) {
  let input = initial.input ?? 'draft before edit';
  let attachments = initial.attachments ?? [{ path: '/tmp/draft.png', name: 'draft.png', preview: 'data:draft' }];
  let pastedBlocks = initial.pastedBlocks ?? [{ id: 'p-old', text: 'old paste', lines: 1, expanded: false }];
  let editing = initial.editing ?? null;
  let menu = initial.menu ?? 'model';
  let focused = 0;

  const activeId = initial.activeId ?? 'sess-1';
  const activeIdRef = { current: activeId };
  const inputRef = { current: { focus: () => { focused += 1; } } };

  const setInput = (v) => { input = typeof v === 'function' ? v(input) : v; };
  const setAttachments = (v) => { attachments = typeof v === 'function' ? v(attachments) : v; };
  const setPastedBlocks = (v) => { pastedBlocks = typeof v === 'function' ? v(pastedBlocks) : v; };
  const setEditing = (v) => { editing = typeof v === 'function' ? v(editing) : v; };
  const setMenu = (v) => { menu = typeof v === 'function' ? v(menu) : v; };

  const buildHook = () => useQueueAndRewind({
    y: initial.y ?? {
      checkpointPlan: async () => ({
        files: [{ action: 'restore' }, { action: 'delete' }, { action: 'skip' }]
      })
    },
    activeId,
    activeIdRef,
    queueBySession: {},
    setQueueBySession: () => {},
    messages: [],
    setMessages: () => {},
    runningIds: {},
    stoppingIds: {},
    setSteeringIds: () => {},
    inflightRef: { current: new Set() },
    stoppingRef: { current: new Set() },
    runsRef: { current: new Map() },
    pumpingRef: { current: false },
    steerRef: { current: new Set() },
    sendRef: { current: null },
    inputRef,
    input,
    setInput,
    attachments,
    setAttachments,
    pastedBlocks,
    setPastedBlocks,
    editing,
    setEditing,
    rewindBox: null,
    setRewindBox: () => {},
    setMenu,
    scrollDown: () => {},
    pushNotice: () => {},
    stop: async () => {}
  });

  return {
    hook: buildHook,
    state: () => ({ input, attachments, pastedBlocks, editing, menu, focused }),
    activeIdRef
  };
}

test('editMessage / startEdit 正常回填正文、附件与粘贴块，并保存原草稿供 cancelEdit 恢复', async () => {
  const prevRaf = globalThis.requestAnimationFrame;
  globalThis.requestAnimationFrame = (fn) => { fn(); return 1; };
  try {
    const h = createHarness();
    const { editMessage } = h.hook();

    assert.doesNotThrow(() => {
      editMessage(2, 'historical user message', 1, ['/work/a.txt', '/work/b.png'], ['line1\nline2']);
    });

    await Promise.resolve();
    await Promise.resolve();

    const s1 = h.state();
    assert.equal(s1.input, 'historical user message');
    assert.deepEqual(s1.attachments, [
      { path: '/work/a.txt', name: 'a.txt', preview: null },
      { path: '/work/b.png', name: 'b.png', preview: null }
    ]);
    assert.equal(s1.pastedBlocks.length, 1);
    assert.equal(s1.pastedBlocks[0].text, 'line1\nline2');
    assert.equal(s1.pastedBlocks[0].lines, 2);
    assert.equal(s1.menu, null);
    assert.equal(s1.focused, 1);
    assert.equal(s1.editing.index, 2);
    assert.equal(s1.editing.keepTurns, 1);
    assert.equal(s1.editing.prevInput, 'draft before edit');
    assert.deepEqual(s1.editing.prevAttachments, [{ path: '/tmp/draft.png', name: 'draft.png', preview: 'data:draft' }]);
    assert.deepEqual(s1.editing.prevPasted, [{ id: 'p-old', text: 'old paste', lines: 1, expanded: false }]);
    assert.equal(s1.editing.restorable, 2);

    const { cancelEdit } = h.hook();
    cancelEdit();
    const s2 = h.state();
    assert.equal(s2.editing, null);
    assert.equal(s2.input, 'draft before edit');
    assert.deepEqual(s2.attachments, [{ path: '/tmp/draft.png', name: 'draft.png', preview: 'data:draft' }]);
    assert.deepEqual(s2.pastedBlocks, [{ id: 'p-old', text: 'old paste', lines: 1, expanded: false }]);
  } finally {
    if (prevRaf === undefined) delete globalThis.requestAnimationFrame;
    else globalThis.requestAnimationFrame = prevRaf;
  }
});

test('editMessage 无粘贴块时清空 pastedBlocks，且未传 input 时安全兜底为空串', () => {
  const prevRaf = globalThis.requestAnimationFrame;
  globalThis.requestAnimationFrame = (fn) => { fn(); return 1; };
  try {
    let editing = null;
    let currentInput = '';
    let pasted = [{ id: 'p-1', text: 'stale', lines: 1, expanded: false }];
    const { editMessage } = useQueueAndRewind({
      y: null,
      activeId: 'sess-2',
      activeIdRef: { current: 'sess-2' },
      queueBySession: {},
      setQueueBySession: () => {},
      messages: [],
      setMessages: () => {},
      runningIds: {},
      stoppingIds: {},
      setSteeringIds: () => {},
      inflightRef: { current: new Set() },
      stoppingRef: { current: new Set() },
      runsRef: { current: new Map() },
      pumpingRef: { current: false },
      steerRef: { current: new Set() },
      sendRef: { current: null },
      inputRef: { current: { focus: () => {} } },
      setInput: (v) => { currentInput = v; },
      attachments: [],
      setAttachments: () => {},
      pastedBlocks: pasted,
      setPastedBlocks: (v) => { pasted = v; },
      editing,
      setEditing: (v) => { editing = v; },
      rewindBox: null,
      setRewindBox: () => {},
      setMenu: () => {},
      scrollDown: () => {},
      pushNotice: () => {},
      stop: async () => {}
    });

    editMessage(0, 'clean msg', 0, [], null);
    assert.equal(currentInput, 'clean msg');
    assert.deepEqual(pasted, []);
    assert.equal(editing.prevInput, '');
  } finally {
    if (prevRaf === undefined) delete globalThis.requestAnimationFrame;
    else globalThis.requestAnimationFrame = prevRaf;
  }
});

test('模型切换分隔线存在时，messages.indexOf(m) 与 shown 下标不同，切片应使用原始消息下标', () => {
  const u0 = { role: 'user', content: 'turn 1' };
  const a0 = { role: 'assistant', content: 'reply 1', model: 'provA/m1' };
  const u1 = { role: 'user', content: 'turn 2' };
  const a1 = { role: 'assistant', content: 'reply 2', model: 'provB/m2' };
  const u2 = { role: 'user', content: 'turn 3' };
  const a2 = { role: 'assistant', content: 'reply 3', model: 'provB/m2' };
  const rawMessages = [u0, a0, u1, a1, u2, a2];
  const shown = withModelDividers(rawMessages);

  const shownIdx = shown.indexOf(u2);
  const rawIdx = rawMessages.indexOf(u2);
  assert.equal(shownIdx, 5, 'withModelDividers 插入 1 条分隔线后 shown 中 u2 下标右移为 5');
  assert.equal(rawIdx, 4, '原始 messages 中 u2 下标应为 4');
  assert.deepEqual(rawMessages.slice(0, rawIdx), [u0, a0, u1, a1]);
});

test('全链路静态接线：MessageList → App.jsx → use-queue-and-rewind → Composer → sendOnce/use-chat-send', () => {
  const ml = read('desktop/src/renderer/components/MessageList.jsx');
  const app = read('desktop/src/renderer/App.jsx');
  const qr = read('desktop/src/renderer/lib/use-queue-and-rewind.mjs');
  const composer = read('desktop/src/renderer/components/Composer.jsx');
  const sendHook = read('desktop/src/renderer/app/use-chat-send.mjs');

  const qrHeader = qr.slice(qr.indexOf('export function useQueueAndRewind('), qr.indexOf('const removeQueueItem'));
  assert.match(qrHeader, /\binput\b/, 'useQueueAndRewind 必须解构 input 参数');
  assert.match(qr, /prevInput: input/, 'startEdit 必须保存进入编辑前的草稿 input');

  const qrCall = app.slice(app.indexOf('useQueueAndRewind({'), app.indexOf('const anyRunning'));
  assert.match(qrCall, /\binput\b/, 'App.jsx 调用 useQueueAndRewind 必须传入 input');
  assert.match(app, /onEditMessage:\s*\(\.\.\.a\)\s*=>\s*msgApiRef\.current\?\.editMessage\(\.\.\.a\)/);
  assert.match(app, /<MessageList[\s\S]*?onEditMessage=\{msgApi\.onEditMessage\}/);
  assert.match(app, /<Composer[\s\S]*?editing=\{editing\}[\s\S]*?cancelEdit=\{cancelEdit\}/);

  const editBtn = ml.slice(ml.indexOf("title={t('编辑并从这条重开')}"), ml.indexOf('<IconEdit />'));
  assert.match(editBtn, /jumpToMessage\(i\)/);
  assert.match(editBtn, /messages\.indexOf\(m\)/);
  assert.match(editBtn, /onEditMessage\(editIdx,/);

  assert.match(composer, /\{editing && \(/);
  assert.match(composer, /onClick=\{cancelEdit\}/);
  assert.match(composer, /value=\{input\}/);
  assert.match(composer, /onChange=\{\(e\) => setInput\(e\.target\.value\)\}/);
  assert.match(composer, /if \(e\.key === 'Enter' && !e\.shiftKey && !imeComposing\) \{ e\.preventDefault\(\); send\(\); \}/);

  assert.match(app, /if \(!queued && editing\) \{[\s\S]*?baseMessages = messages\.slice\(0, editing\.index\);[\s\S]*?y\.sessions\.rewind\(activeId, editing\.keepTurns\)[\s\S]*?setEditing\(null\);/);
  assert.match(sendHook, /const executeAgentTurn = async \(\{ sid, sendProjectId, baseMessages, finalText/);
});
