// 0.37.0 监听器：AI 工具（listener）的接线。直接调 createAgentTools 里的处理函数，不经过模型。
//
// 这里专门抓「参数口径」和「审批」两类错——它们不会让功能不可用，只会让它悄悄用错：
//   every_minutes 是分钟数（不是 '10m' 字符串）；命令监听器必须审批；含模拟键鼠的命令连审批都不弹直接拒。
import test from 'node:test';
import assert from 'node:assert/strict';
import { createAgentTools } from '../desktop/src/main/agent-tools.mjs';

function makeTools({ approve = 'allowed-once', sessionAllowed = false, grantOnce = false } = {}) {
  const calls = { approvals: [], adds: [], removes: [], lists: 0, denied: [] };
  const listeners = {
    add: async (input) => { calls.adds.push(input); return { ok: true, item: { id: 'lis-1', ...input, everyMs: input.everyMs, name: input.name || 'n' }, baseline: 3 }; },
    list: async () => { calls.lists += 1; return [{ id: 'lis-1', name: 'n' }]; },
    remove: async (id) => { calls.removes.push(id); return { ok: true, id }; }
  };
  const permissions = {
    requestApproval: async (input) => { calls.approvals.push(input); return approve; },
    sessionAllowed: () => sessionAllowed,
    consumeGrant: () => grantOnce,
    approvalPatternFor: (cmd) => cmd,
    commandPrefix: (cmd) => cmd
  };
  const tools = createAgentTools({
    repoRoot: process.cwd(), permissions, projectPath: 'D:/proj', policy: null, listeners,
    getDesktopToolsAsync: null
  });
  return { tools, calls };
}

test('listener 工具：every_minutes 是分钟数，换算成毫秒传给调度器（不要求带单位）', async () => {
  const { tools, calls } = makeTools();
  const r = await tools.listener({ action: 'add', type: 'github-issues', repo: 'o/r', every_minutes: 10, labels: ['bug'] });
  assert.equal(r.ok, true);
  assert.equal(calls.adds.length, 1);
  assert.equal(calls.adds[0].everyMs, 10 * 60_000);
  assert.equal(calls.adds[0].type, 'github-issues');
  assert.equal(calls.adds[0].repo, 'o/r');
  assert.deepEqual(calls.adds[0].labels, ['bug']);
  assert.equal(calls.approvals.length, 0, 'issue 监听器不需要审批');
  assert.equal(r.baseline, 3);
  // 不写间隔 → 默认 5 分钟
  const r2 = await tools.listener({ action: 'add', type: 'github-issues', repo: 'o/r' });
  assert.equal(r2.ok, true);
  assert.equal(calls.adds[1].everyMs, 5 * 60_000);
});

test('listener 工具：命令监听器必须审批，写明「每 N 分钟在后台执行」；拒绝就不建', async () => {
  const { tools, calls } = makeTools({ approve: 'rejected' });
  const r = await tools.listener({ action: 'add', type: 'command', command: 'git fetch --dry-run', every_minutes: 30 });
  assert.match(String(r.error), /没有批准/);
  assert.equal(calls.approvals.length, 1);
  assert.equal(calls.approvals[0].tool, 'listener');
  assert.match(calls.approvals[0].summary, /每 30 分钟在后台执行/);
  assert.match(calls.approvals[0].summary, /git fetch --dry-run/);
  assert.equal(calls.adds.length, 0, '拒绝后不能落档');
});

test('listener 工具：批了才建；同一条命令已「本会话总是允许」时不再弹卡', async () => {
  const { tools, calls } = makeTools({ approve: 'allowed-once' });
  const ok = await tools.listener({ action: 'add', type: 'command', command: 'git fetch', every_minutes: 5 });
  assert.equal(ok.ok, true);
  assert.equal(calls.adds.length, 1);
  assert.equal(calls.adds[0].command, 'git fetch');

  const { tools: tools2, calls: calls2 } = makeTools({ sessionAllowed: true });
  const r2 = await tools2.listener({ action: 'add', type: 'command', command: 'git fetch', every_minutes: 5 });
  assert.equal(r2.ok, true);
  assert.equal(calls2.approvals.length, 0, '同一命令已授权过就不再弹');

  // hook 批准后下发的一次性免审券：命中即免审（并且会被消费掉）
  const { tools: tools3, calls: calls3 } = makeTools({ grantOnce: true });
  const r3 = await tools3.listener({ action: 'add', type: 'command', command: 'git fetch', every_minutes: 5 });
  assert.equal(r3.ok, true);
  assert.equal(calls3.approvals.length, 0, '一次性免审券命中就不再弹');
});

test('listener 工具：模拟键鼠 / 改窗口状态的命令连审批都不弹，直接拒（strict）', async () => {
  const { tools, calls } = makeTools();
  const r = await tools.listener({ action: 'add', type: 'command', command: 'powershell -File click.ps1 && echo SendInput', every_minutes: 5 });
  assert.match(String(r.error), /模拟键鼠/);
  assert.equal(r.deniedBy, 'policy');
  assert.equal(calls.approvals.length, 0, '这类命令不该给审批机会');
  assert.equal(calls.adds.length, 0);
});

test('listener 工具：list / cancel / 未知 action', async () => {
  const { tools, calls } = makeTools();
  const list = await tools.listener({ action: 'list' });
  assert.equal(calls.lists, 1);
  assert.ok(Array.isArray(list.listeners));
  const cancel = await tools.listener({ action: 'cancel', id: 'lis-1' });
  assert.equal(cancel.ok, true);
  assert.deepEqual(calls.removes, ['lis-1']);
  assert.equal((await tools.listener({ action: 'cancel' })).error.includes('id'), true);
  assert.equal((await tools.listener({ action: 'nope' })).error.includes('未知 action'), true);
});
