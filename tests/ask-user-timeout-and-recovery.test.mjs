import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createAskUserRegistry, DEFAULT_ASK_USER_TIMEOUT_MS } from '../desktop/src/main/ask-user.mjs';
import { createAgentTools } from '../desktop/src/main/agent-tools.mjs';
import { mergePendingAskCards } from '../desktop/src/renderer/lib/ask-cards.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');

test('ask-user defaults to 120s timeout and settles with timedOut error + onTimeout callback when unanswered', async () => {
  assert.equal(DEFAULT_ASK_USER_TIMEOUT_MS, 120 * 1000);
  const seen = [];
  const timeouts = [];
  const reg = createAskUserRegistry({
    emit: (p) => seen.push(p),
    timeoutMs: 35,
    onTimeout: (info) => timeouts.push(info)
  });
  reg.beginTurn('s-to');
  const res = await reg.ask({
    question: '允许操作应用吗？',
    options: [{ label: '同意' }, { label: '拒绝' }],
    sessionId: 's-to'
  });
  assert.equal(res.timedOut, true);
  assert.match(res.error, /超时/);
  assert.equal(reg.pendingCount('s-to'), 0);
  assert.equal(timeouts.length, 1);
  assert.equal(timeouts[0].callId, seen[0].callId);
  assert.equal(timeouts[0].sessionId, 's-to');
  assert.equal(timeouts[0].timedOut, true);
  // Late answer after timeout must fail cleanly
  assert.equal(reg.answer({ callId: seen[0].callId, answer: '同意' }).ok, false);
});

test('ask-user clears timeout timer when answered or cancelled before deadline', async () => {
  let timedOut = 0;
  const seen = [];
  const reg = createAskUserRegistry({
    emit: (p) => seen.push(p),
    timeoutMs: 50,
    onTimeout: () => { timedOut += 1; }
  });
  const p1 = reg.ask({ question: '确认 1', sessionId: 's-ok' });
  reg.answer({ callId: seen[0].callId, answer: '同意' });
  assert.deepEqual(await p1, { answer: '同意' });

  const p2 = reg.ask({ question: '确认 2', sessionId: 's-cancel' });
  reg.cancelSession('s-cancel');
  assert.equal((await p2).cancelled, true);

  await new Promise((r) => setTimeout(r, 80));
  assert.equal(timedOut, 0, 'answered/cancelled prompts must not trigger onTimeout');
});

test('ask-user listPending preserves kind=plan and supports per-call timeoutMs override', async () => {
  const seen = [];
  const reg = createAskUserRegistry({ emit: (p) => seen.push(p), timeoutMs: 5000 });
  const p = reg.ask({ question: '审批计划', kind: 'plan', sessionId: 's-plan', timeoutMs: 25 });
  const list = reg.listPending();
  assert.equal(list.length, 1);
  assert.equal(list[0].kind, 'plan');
  assert.equal(list[0].sessionId, 's-plan');
  const r = await p;
  assert.equal(r.timedOut, true);
});

test('computer_request_access does not hang forever when user confirmation times out', async () => {
  const reg = createAskUserRegistry({ emit: () => {}, timeoutMs: 30 });
  reg.beginTurn('s-cu');
  let grantedApps = null;
  const tools = createAgentTools({
    repoRoot: ROOT,
    permissions: { sessionAllowed: () => false },
    sessionId: 's-cu',
    askUser: (args, ctx) => reg.ask({ ...args, sessionId: 's-cu', signal: ctx?.signal }),
    getDesktopToolsAsync: async () => ({
      computerUse: {
        grantApps: (apps) => { grantedApps = apps; return apps; }
      }
    })
  });
  const res = await tools.computer_request_access({ apps: ['WINWORD'], reason: '整理文档' }, {});
  assert.equal(res.timedOut, true);
  assert.match(res.error, /超时/);
  assert.equal(grantedApps, null, 'timed-out confirmation must never grant access');
});

test('mergePendingAskCards deduplicates by callId, normalizes fields, and keeps reference stable when unchanged', () => {
  const existing = [{ callId: 'ask-1', sessionId: 's1', question: 'Q1', options: [], multiSelect: false, status: 'pending' }];
  assert.equal(mergePendingAskCards(existing, []), existing);
  assert.equal(mergePendingAskCards(existing, [{ callId: 'ask-1', sessionId: 's1', question: 'Q1' }]), existing);

  const merged = mergePendingAskCards(existing, [
    { callId: 'ask-1', sessionId: 's1', question: 'Q1' },
    { callId: 'ask-2', sessionId: 42, question: 'Q2', options: [{ label: '同意' }], kind: 'plan', askedAt: 123, meta: { source: 'exit_plan_mode' } },
    { callId: 'ask-3', sessionId: 's3', question: 'Q3', kind: '' }
  ]);
  assert.equal(merged.length, 3);
  assert.equal(merged[1].callId, 'ask-2');
  assert.equal(merged[1].sessionId, '42');
  assert.equal(merged[1].kind, 'plan');
  assert.deepEqual(merged[1].meta, { source: 'exit_plan_mode' });
  assert.equal(merged[1].status, 'pending');
  assert.equal('kind' in merged[2], false, 'empty kind should be omitted cleanly');
});

test('IPC, preload, mobile-access, App, and ChatStatusBanners wire pending hydration, timeout sync, and cross-session banner', () => {
  const ipcSrc = read('desktop/src/main/ipc/ipc-agent.mjs');
  assert.match(ipcSrc, /onTimeout:\s*\(\{\s*callId,\s*sessionId,\s*error\s*\}\)/);
  assert.match(ipcSrc, /finalcheck:ask-user-resolved/);
  assert.match(ipcSrc, /ipcMain\.handle\('finalcheck:ask-user-pending'/);

  const preloadSrc = read('desktop/src/preload/index.mjs');
  assert.match(preloadSrc, /askUserPending:\s*\(sessionId = null\) => ipcRenderer\.invoke\('finalcheck:ask-user-pending', sessionId\)/);

  const mobileSrc = read('desktop/src/main/mobile/mobile-access.mjs');
  assert.match(mobileSrc, /channel === 'finalcheck:ask-user-resolved' && payload\?\.callId\) prompts\.delete/);

  const appSrc = read('desktop/src/renderer/App.jsx');
  assert.match(appSrc, /hydratePendingAsks/);
  assert.match(appSrc, /void hydratePendingAsks\(s\.id\)/);
  assert.match(appSrc, /otherPendingAsks/);
  const onAskBlock = appSrc.slice(appSrc.indexOf('y.onAskUser((p)'), appSrc.indexOf('y.onAskUser((p)') + 1200);
  assert.match(onAskBlock, /kind: String\(p\.kind\)/);

  const bannerSrc = read('desktop/src/renderer/components/ChatStatusBanners.jsx');
  assert.match(bannerSrc, /data-testid="other-pending-ask-banner"/);
});
