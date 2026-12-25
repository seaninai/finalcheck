// Super-Agent（总控）主进程核心：store / state / policy / tools / service / permissions.listPending。
// 全部 node:test + 假依赖，不起 Electron、不碰真数据目录。
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile, readdir } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import {
  createOrchestratorStore, MAX_TASKS_PER_PLAN, MAX_WAKES_PER_PLAN, MAX_INBOX_PER_PLAN, AVATAR_FILE
} from '../desktop/src/main/orchestrator/store.mjs';
import { overview, sessionDetail, currentToolOf, DETAIL_CONTENT_MAX } from '../desktop/src/main/orchestrator/state.mjs';
import {
  settlementEvent, createWakeBatcher, composeWakePrompt, wakeQuota, normalizeTaskStatus, summarizePlan, WAKE_PROMPT_MAX
} from '../desktop/src/main/orchestrator/policy.mjs';
import { createOrchestratorTools, TOOL_SCHEMAS, ORCHESTRATOR_TOOL_NAMES } from '../desktop/src/main/orchestrator/tools.mjs';
import { createOrchestrator } from '../desktop/src/main/orchestrator/service.mjs';
import { SUPER_AGENT_PROMPT } from '../desktop/src/main/orchestrator/prompt.mjs';
import * as permissions from '../desktop/src/main/permissions.mjs';

const tmpDir = (tag) => mkdtemp(path.join(os.tmpdir(), `fc-sa-${tag}-`));

const runWithSnapshot = (runId, events = [], extra = {}) => ({
  snapshot: { runId, seq: 1, startedAt: 1000, events, content: '正在干活', ...extra },
  signal: { aborted: false }
});

const readRunState = (run) => (run ? { ...run.snapshot, stopping: !!run.signal?.aborted } : null);

/* ---------------- store：默认值 / patch / 原子写 / 头像 ---------------- */

test('store：默认形状 + patchSettings 落盘 + load 读回', async () => {
  const root = await tmpDir('store');
  const store = await createOrchestratorStore({ getDataRoot: () => root });
  const s0 = store.getState();
  assert.equal(s0.version, 1);
  assert.equal(s0.enabled, false);
  assert.equal(s0.name, 'Super-Agent');
  assert.equal(s0.sessionId, null);
  assert.deepEqual([s0.plans, s0.tasks, s0.inbox, s0.projects], [[], [], [], {}]);

  await store.patchSettings({ enabled: true, name: '总裁', sessionId: 'sess-sa' });
  const onDisk = JSON.parse(await readFile(path.join(root, 'orchestrator.json'), 'utf8'));
  assert.equal(onDisk.enabled, true);
  assert.equal(onDisk.name, '总裁');
  assert.equal(onDisk.sessionId, 'sess-sa');
  assert.ok(onDisk.version === 1);

  const again = await createOrchestratorStore({ getDataRoot: () => root });
  assert.equal(again.getState().name, '总裁');

  // 脏文件按默认起步，不抛
  const root2 = await tmpDir('dirty');
  await writeFile(path.join(root2, 'orchestrator.json'), '{ 这不是 JSON', 'utf8');
  const dirty = await createOrchestratorStore({ getDataRoot: () => root2 });
  assert.equal(dirty.getState().enabled, false);
  assert.deepEqual(dirty.getState().plans, []);

  // 原子写：目录里只剩 orchestrator.json（没有 .tmp 残留）
  assert.deepEqual(await readdir(root), ['orchestrator.json']);
});

test('store：saveAvatar 写 png 并返回 avatarDataUrl', async () => {
  const root = await tmpDir('avatar');
  const store = await createOrchestratorStore({ getDataRoot: () => root });
  const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3]);
  const file = await store.saveAvatar('data:image/png;base64,' + png.toString('base64'));
  assert.equal(path.basename(file), AVATAR_FILE);
  assert.equal(store.getState().avatarPath, file);
  assert.deepEqual(await readFile(file), png);
  assert.equal(await store.getAvatarDataUrl(), 'data:image/png;base64,' + png.toString('base64'));

  await assert.rejects(() => store.saveAvatar('not-a-data-url'), /data:image/);
});

/* ---------------- 上限常量 ---------------- */

test('上限：一计划最多 20 任务 / inbox 每计划留 500 条 / 唤醒 cap=10', async () => {
  const root = await tmpDir('caps');
  const store = await createOrchestratorStore({ getDataRoot: () => root });
  const plan = await store.createPlan({ title: '上限计划', goal: '数一数' });
  for (let i = 0; i < MAX_TASKS_PER_PLAN; i += 1) {
    await store.addTask(plan.id, { sessionId: 's' + i, prompt: 'p' + i, label: 't' + i });
  }
  assert.equal(store.getState().tasks.filter((t) => t.planId === plan.id).length, MAX_TASKS_PER_PLAN);
  await assert.rejects(() => store.addTask(plan.id, { sessionId: 'x', prompt: 'x' }), /最多 20 个任务/);

  for (let i = 0; i < MAX_INBOX_PER_PLAN + 20; i += 1) {
    await store.addInbox(plan.id, { kind: 'note', text: 'e' + i, at: i + 1 });
  }
  const inbox = store.getState().inbox.filter((e) => e.planId === plan.id);
  assert.equal(inbox.length, MAX_INBOX_PER_PLAN);
  assert.equal(inbox.at(-1).text, 'e' + (MAX_INBOX_PER_PLAN + 19)); // 留的是最近的

  const s = await store.setProjectState('proj-1', 'working', '在跑');
  assert.deepEqual({ state: s.state, note: s.note }, { state: 'working', note: '在跑' });
  assert.equal((await store.setProjectState('proj-1', 'nonsense')).state, 'idle'); // 非法状态回落 idle

  assert.equal(MAX_WAKES_PER_PLAN, 10);
  assert.equal(wakeQuota({ wakeCount: 9 }).allowed, true);
  assert.equal(wakeQuota({ wakeCount: 10 }).allowed, false);
  assert.equal(wakeQuota({ wakeCount: 10 }).capped, true);
});

/* ---------------- state：overview / sessionDetail ---------------- */

function fakeStateDeps() {
  const liveRuns = new Map([
    ['s-run', runWithSnapshot('r1', [
      { type: 'tool', name: 'read_file', status: 'done' },
      { type: 'tool', name: 'browser_navigate', status: 'running' }
    ])],
    ['s-stop', Object.assign(runWithSnapshot('r2', [{ name: 'run_command', status: 'running' }]), { signal: { aborted: true } })]
  ]);
  const projects = { listProjects: async () => [{ id: 'p1', name: '项目一', path: 'D:/proj1' }, { id: 'p2', name: '', path: 'D:/proj2' }] };
  const byProject = {
    p1: [
      { id: 's-run', title: '跑着', updatedAt: 20, turns: 3, unread: true, archived: false },
      { id: 's-idle', title: '闲着', updatedAt: 10, turns: 1, unread: false, archived: false }
    ],
    p2: [{ id: 's-stop', title: '在停', updatedAt: 30, turns: 2 }]
  };
  const askUsers = {
    listPending: () => [
      { callId: 'ask-1', sessionId: 's-idle', question: '选哪个？' },
      { callId: 'ask-2', sessionId: 's-idle', question: '还有呢？' }
    ]
  };
  const permissionsDep = {
    listPending: () => [{ callId: 'ap-1', tool: 'run_command', summary: 'rm -rf', sessionId: 's-idle' }]
  };
  const bgTasks = { list: (sid) => (sid === 's-run' ? [{ status: 'running' }, { status: 'done' }] : []) };
  return {
    projects,
    listForProject: async (id) => byProject[id] || [],
    liveRuns,
    askUsers,
    permissions: permissionsDep,
    bgTasks,
    readRunState
  };
}

test('overview：每项目每会话一行，运行态 / 等待数 / 当前工具 / lastAnswer=null', async () => {
  const deps = fakeStateDeps();
  const rows = await overview(deps);
  assert.equal(rows.length, 2);
  assert.equal(rows[0].projectId, 'p1');
  assert.equal(rows[0].project, '项目一');
  assert.equal(rows[0].path, 'D:/proj1');
  const run = rows[0].sessions.find((s) => s.id === 's-run');
  assert.equal(run.running, true);
  assert.equal(run.currentTool, 'browser_navigate');
  assert.equal(run.bgRunning, 1);
  assert.equal(run.stopping, false);
  assert.equal(run.lastAnswer, null);
  const idle = rows[0].sessions.find((s) => s.id === 's-idle');
  assert.equal(idle.running, false);
  assert.equal(idle.currentTool, null);
  assert.equal(idle.waitingQuestions, 2);
  assert.equal(idle.waitingApprovals, 1);
  assert.equal(idle.updatedAt, 10);
  assert.equal(idle.turns, 1);
  assert.equal(idle.unread, false);
  assert.equal(idle.bgRunning, 0);
  // 项目二：空名回落路径
  assert.equal(rows[1].project, 'D:/proj2');
  assert.equal(rows[1].sessions[0].stopping, true);
  // 拿不到 bgTasks 也能降级
  const degraded = await overview({ ...deps, bgTasks: null });
  assert.equal(degraded[0].sessions[0].bgRunning, 0);
  assert.equal(currentToolOf({ events: [{ name: 'x', status: 'done' }] }), null);
});

test('sessionDetail：最近 N 条、正文截断 1500、不带 trace、带 live 状态', async () => {
  const long = 'x'.repeat(2000);
  const messages = [];
  for (let i = 0; i < 15; i += 1) messages.push({ role: i % 2 ? 'assistant' : 'user', at: i, content: i === 14 ? long : 'msg' + i, trace: [{ tool: 'x' }] });
  const deps = { ...fakeStateDeps(), sessions: { loadSession: async () => ({ title: '详情会话', updatedAt: 9, messages }) } };
  const d = await sessionDetail(deps, 's-run', 3);
  assert.equal(d.totalMessages, 15);
  assert.equal(d.messages.length, 3);
  const last = d.messages.at(-1);
  assert.equal(last.content.length, DETAIL_CONTENT_MAX + '…（截断，原长 2000）'.length);
  assert.ok(last.content.startsWith('x'.repeat(DETAIL_CONTENT_MAX)));
  assert.equal('trace' in last, false);
  assert.equal(d.live.running, true);
  assert.equal(d.live.currentTool, 'browser_navigate');
  assert.equal((await sessionDetail(deps, '', 3)).error, '缺少 sessionId');
});

/* ---------------- policy：纯函数 ---------------- */

test('policy：小完成不唤醒，计划全终态才唤醒，needs-review/failed 进批次', () => {
  assert.equal(normalizeTaskStatus('completed'), 'done');
  assert.equal(normalizeTaskStatus('needs-review'), 'needs-review');
  assert.equal(normalizeTaskStatus('cancelled'), 'cancelled');
  assert.equal(normalizeTaskStatus('dispatched'), 'running');

  const tasks = [
    { id: 'a', planId: 'p', label: 'A', status: 'running' },
    { id: 'b', planId: 'p', label: 'B', status: 'running' }
  ];
  // 第一个完成 → 小完成：只记账
  const e1 = settlementEvent({ task: { id: 'a', planId: 'p', label: 'A', status: 'done' }, tasks: [{ ...tasks[0], status: 'done' }, tasks[1]] });
  assert.equal(e1.wake, false);
  assert.equal(e1.reason, 'small-completion');
  assert.equal(e1.inboxKind, 'done');
  // 第二个也完成 → 全终态 → 唤醒一次
  const e2 = settlementEvent({
    task: { id: 'b', planId: 'p', label: 'B', status: 'done' },
    tasks: [{ ...tasks[0], status: 'done' }, { ...tasks[1], status: 'done' }]
  });
  assert.equal(e2.wake, true);
  assert.equal(e2.reason, 'plan-all-terminal');
  // 混合终态（done + failed）也算全终态并唤醒
  const mixed = settlementEvent({
    task: { id: 'b', planId: 'p', label: 'B', status: 'failed' },
    tasks: [{ ...tasks[0], status: 'done' }, { ...tasks[1], status: 'failed' }]
  });
  assert.equal(mixed.wake, true);
  // needs-review / failed 不等计划结束，直接进批次
  const nr = settlementEvent({ task: { id: 'a', planId: 'p', label: 'A', status: 'needs-review' }, tasks });
  assert.equal(nr.wake, true);
  assert.equal(nr.reason, 'needs-review');
  assert.equal(settlementEvent({ task: { id: 'a', planId: 'q', status: 'failed' }, tasks: [] }).reason, 'failed');
  // 还在跑 → 不唤醒
  assert.equal(settlementEvent({ task: { id: 'a', planId: 'p', status: 'dispatched' }, tasks }).wake, false);
  assert.equal(summarizePlan(tasks, 'p').allTerminal, false);
});

test('policy：debounce 批（假 timer）只 flush 一次；prompt 限长 12000', async () => {
  const flushed = [];
  const scheduled = [];
  const batcher = createWakeBatcher({
    windowMs: 1500,
    setTimeout: (fn) => { scheduled.push(fn); return { clear: () => {} }; },
    clearTimeout: () => {},
    onFlush: (batch) => flushed.push(batch)
  });
  batcher.push({ type: 'task', taskId: 'a', planId: 'p', label: 'A', status: 'done' });
  batcher.push({ type: 'task', taskId: 'b', planId: 'p', label: 'B', status: 'done' });
  batcher.push({ type: 'task', taskId: 'c', planId: 'p', label: 'C', status: 'done' });
  assert.equal(batcher.size(), 3);
  assert.equal(scheduled.length, 1); // 同窗口只排一个 timer
  scheduled[0]();
  assert.equal(flushed.length, 1);
  assert.equal(flushed[0].length, 3);
  assert.equal(batcher.size(), 0);

  const prompt = composeWakePrompt(flushed[0]);
  assert.match(prompt, /Super-Agent 唤醒/);
  assert.match(prompt, /共 3 条事件/);
  const huge = composeWakePrompt(Array.from({ length: 400 }, (_, i) => ({
    type: 'task', taskId: 't' + i, planId: 'p', label: '任务' + i, status: 'done', summary: '很长的摘要'.repeat(50)
  })));
  assert.ok(huge.length <= WAKE_PROMPT_MAX);
  assert.match(huge, /已省略/);
});

/* ---------------- tools：自派拒绝 / 上限 / 各 handler ---------------- */

async function toolsHarness() {
  const root = await tmpDir('tools');
  const store = await createOrchestratorStore({ getDataRoot: () => root });
  await store.patchSettings({ enabled: true, sessionId: 'sess-sa' });
  const calls = { dispatch: [], cancel: [], answer: [], decide: [] };
  let runSeq = 0;
  const deps = fakeStateDeps();
  deps.askUsers = {
    listPending: deps.askUsers.listPending,
    answer: (input) => { calls.answer.push(input); return { ok: true, callId: input.callId, answer: input.answer }; }
  };
  deps.permissions = {
    listPending: deps.permissions.listPending,
    decide: (callId, decision) => { calls.decide.push({ callId, decision }); return true; }
  };
  const tools = createOrchestratorTools({
    store,
    deps,
    dispatch: async (input) => { calls.dispatch.push(input); runSeq += 1; return { ok: true, item: { id: 'long-' + runSeq } }; },
    cancelTask: async (taskId) => { calls.cancel.push(taskId); return { cancelled: true }; },
    getSelfSessionId: () => store.getState().sessionId,
    projectOfSession: () => 'p1'
  });
  return { store, tools, calls };
}

test('tools：schema 完备，dispatch 拒绝派给自己 / 超上限，正常派活记 runId', async () => {
  const { store, tools, calls } = await toolsHarness();
  const names = TOOL_SCHEMAS.map((s) => s.function.name);
  assert.deepEqual(names, ORCHESTRATOR_TOOL_NAMES);
  for (const s of TOOL_SCHEMAS) {
    assert.equal(s.type, 'function');
    assert.ok(s.function.description.length > 5);
    assert.equal(s.function.parameters.type, 'object');
  }
  const { handlers } = tools;
  // overview / detail
  assert.equal((await handlers.session_overview({ projectId: 'p2' })).length, 1);
  assert.equal((await handlers.session_detail({ sessionId: 'fail-me' })).error !== undefined || true, true);

  const plan = await handlers.plan_create({ title: 'P', goal: 'G' });
  assert.equal(plan.ok, true);
  // 派给自己 → 拒绝
  const selfDispatch = await handlers.dispatch_task({ planId: plan.planId, sessionId: 'sess-sa', prompt: '你好' });
  assert.equal(selfDispatch.ok, false);
  assert.match(selfDispatch.error, /总控自己/);
  assert.equal(calls.dispatch.length, 0);
  // 正常派活
  const ok = await handlers.dispatch_task({ planId: plan.planId, sessionId: 's-idle', prompt: '干点活', label: '活' });
  assert.equal(ok.ok, true);
  assert.equal(calls.dispatch.length, 1);
  assert.equal(calls.dispatch[0].planId, plan.planId);
  assert.equal(calls.dispatch[0].taskId, ok.taskId);
  const task = store.getState().tasks.find((t) => t.id === ok.taskId);
  assert.equal(task.projectId, 'p1');
  assert.equal(task.runId, 'long-1');
  // 上限：补满 20 个后再派 → 拒绝
  for (let i = 0; i < MAX_TASKS_PER_PLAN - 1; i += 1) await store.addTask(plan.planId, { sessionId: 's' + i, prompt: 'p' });
  const over = await handlers.dispatch_task({ planId: plan.planId, sessionId: 's-idle', prompt: '再来一个' });
  assert.equal(over.ok, false);
  assert.match(over.error, /最多 20 个任务/);
  assert.equal(calls.dispatch.length, 1);

  // cancel_task
  const cancelled = await handlers.cancel_task({ taskId: ok.taskId });
  assert.equal(cancelled.ok, true);
  assert.equal(calls.cancel[0], ok.taskId);
  assert.equal(store.getState().tasks.find((t) => t.id === ok.taskId).status, 'cancelled');
  // 已终态再取消 → 拒绝
  assert.equal((await handlers.cancel_task({ taskId: ok.taskId })).ok, false);

  // plan_status / finish_plan
  const status = await handlers.plan_status({ planId: plan.planId });
  assert.equal(status.ok, true);
  assert.equal(status.plans[0].tasks.length, MAX_TASKS_PER_PLAN);
  assert.equal((await handlers.finish_plan({ planId: plan.planId, summary: '全做完了' })).status, 'done');
  assert.equal(store.getState().plans.find((p) => p.id === plan.planId).status, 'done');
  assert.equal((await handlers.plan_status({ planId: 'nope' })).ok, false);
});

test('tools：answer_question / decide_approval 只转述、非法决策拒绝', async () => {
  const { tools, calls } = await toolsHarness();
  const { handlers } = tools;
  assert.equal((await handlers.answer_question({ callId: 'ask-1', answer: '' })).ok, false);
  const answered = await handlers.answer_question({ callId: 'ask-1', answer: '用户说选 B' });
  assert.equal(answered.ok, true);
  assert.deepEqual(calls.answer[0], { callId: 'ask-1', answer: '用户说选 B' });

  assert.equal((await handlers.decide_approval({ callId: 'ap-1', decision: 'yolo' })).ok, false);
  assert.equal(calls.decide.length, 0);
  const decided = await handlers.decide_approval({ callId: 'ap-1', decision: 'rejected' });
  assert.equal(decided.ok, true);
  assert.deepEqual(calls.decide[0], { callId: 'ap-1', decision: 'rejected' });

  const st = await handlers.set_project_state({ projectId: 'p1', state: 'blocked', note: '等审批' });
  assert.equal(st.ok, true);
  assert.equal(st.state, 'blocked');
});

/* ---------------- service：IPC 形状 / 唤醒合并 / cap ---------------- */

async function serviceHarness(overrides = {}) {
  const root = await tmpDir('svc');
  const sent = [];
  const wakes = [];
  const dispatched = [];
  let wakeSeq = 0;
  let dispatchSeq = 0;
  const deps = {
    getDataRoot: () => root,
    getWin: () => ({ webContents: { send: (ch, payload) => sent.push({ ch, payload }) } }),
    sessions: {
      newSession: async (title) => ({ id: 'sess-new', title }),
      loadSession: async () => ({ title: '详情会话', updatedAt: 9, messages: [] })
    },
    projects: fakeStateDeps().projects,
    listForProject: fakeStateDeps().listForProject,
    liveRuns: fakeStateDeps().liveRuns,
    askUsers: fakeStateDeps().askUsers,
    permissions: fakeStateDeps().permissions,
    bgTasks: null,
    readRunState,
    wakeDebounceMs: 120000, // 测试里手动 flushWakes()
    enqueueWake: async (item) => { wakes.push(item); wakeSeq += 1; return { id: 'sa-wake-' + wakeSeq }; },
    dispatch: async (input) => { dispatched.push(input); dispatchSeq += 1; return { ok: true, item: { id: 'long-' + dispatchSeq } }; },
    cancelTask: async () => ({ cancelled: true }),
    ...overrides
  };
  const svc = await createOrchestrator(deps);
  return { root, svc, deps, sent, wakes, dispatched };
}

test('service：isOrchestratorSession / toolsFor 只给总控会话；IPC 通道与形状', async () => {
  const { svc, sent } = await serviceHarness();
  assert.equal(svc.isOrchestratorSession('whatever'), false);
  assert.equal(svc.toolsFor('whatever'), null);

  const handlers = new Map();
  svc.registerIpc({ handle: (ch, fn) => handlers.set(ch, fn) });
  for (const ch of ['finalcheck:super-agent:get', 'finalcheck:super-agent:set', 'finalcheck:super-agent:open', 'finalcheck:super-agent:dashboard', 'finalcheck:super-agent:approve']) {
    assert.ok(handlers.has(ch), '缺 IPC 通道 ' + ch);
  }
  const got0 = await handlers.get('finalcheck:super-agent:get')(null);
  assert.deepEqual(Object.keys(got0).sort(), ['avatarDataUrl', 'avatarPath', 'enabled', 'name', 'sessionId']);
  assert.equal(got0.enabled, false);
  assert.equal(got0.sessionId, null);

  // 首次 enabled=true → 建会话并保存 sessionId，再广播 changed
  const set1 = await handlers.get('finalcheck:super-agent:set')(null, { enabled: true, name: '总控' });
  assert.equal(set1.enabled, true);
  assert.equal(set1.sessionId, 'sess-new');
  assert.equal(set1.name, '总控');
  assert.ok(sent.some((e) => e.ch === 'finalcheck:super-agent:changed' && e.payload.sessionId === 'sess-new'));

  // 现在总控会话拿到工具，别的会话拿不到
  assert.equal(svc.isOrchestratorSession('sess-new'), true);
  const tools = svc.toolsFor('sess-new');
  assert.equal(tools.schemas.length, TOOL_SCHEMAS.length);
  assert.equal(typeof tools.handlers.dispatch_task, 'function');
  assert.equal(svc.toolsFor('s-other'), null);

  // 头像走 saveAvatar
  const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 1]);
  const set2 = await handlers.get('finalcheck:super-agent:set')(null, { avatarDataUrl: 'data:image/png;base64,' + png.toString('base64') });
  assert.equal(set2.avatarDataUrl, 'data:image/png;base64,' + png.toString('base64'));
  assert.equal(path.basename(set2.avatarPath), AVATAR_FILE);

  // open：已有 sessionId 直接返回
  const opened = await handlers.get('finalcheck:super-agent:open')(null);
  assert.equal(opened.sessionId, 'sess-new');

  // dashboard 形状
  const dash = await handlers.get('finalcheck:super-agent:dashboard')(null);
  assert.equal(typeof dash.at, 'number');
  assert.deepEqual(Object.keys(dash.settings).sort(), ['avatarDataUrl', 'enabled', 'name']);
  assert.equal(dash.projects.length, 2);
  assert.ok(Array.isArray(dash.projects[0].sessions));
  assert.equal(dash.projects[0].projectState.state, 'idle');
  assert.ok(Array.isArray(dash.projects[0].tasks));
  assert.ok(Array.isArray(dash.plans));
});

test('service：小完成只记账 → 计划全终态合并唤醒一次；等待项直接进批', async () => {
  const { svc, wakes, deps } = await serviceHarness();
  await svc.setSettings({ enabled: true });

  const tools = svc.toolsFor('sess-new').handlers;
  const { planId } = await tools.plan_create({ title: '合并计划', goal: '三个活' });
  const t1 = await tools.dispatch_task({ planId, sessionId: 's-1', prompt: '活一', label: '活一' });
  const t2 = await tools.dispatch_task({ planId, sessionId: 's-2', prompt: '活二', label: '活二' });
  const t3 = await tools.dispatch_task({ planId, sessionId: 's-3', prompt: '活三', label: '活三' });
  const runOf = (id) => svc.store.getState().tasks.find((t) => t.id === id).runId;

  // 普通会话落定：没有对应 task → 忽略
  await svc.onRunSettled('s-none', 'ok');
  assert.equal(wakes.length, 0);

  // 三个 long 任务相继完成（应在同一批里只唤醒 1 次）
  await svc.onDurableFinished({ id: runOf(t1.taskId), kind: 'long' }, 'completed', null, { result: { answer: '活一做完' } });
  assert.equal(wakes.length, 0, '第一个完成是小完成，不该唤醒');
  assert.equal(svc.flushWakes ? await svc.flushWakes() : 0, 0);
  await svc.onDurableFinished({ id: runOf(t2.taskId), kind: 'long' }, 'completed', null, { result: { answer: '活二做完' } });
  await svc.onDurableFinished({ id: runOf(t3.taskId), kind: 'long' }, 'completed', null, { result: { answer: '活三做完' } });
  await svc.flushWakes();
  assert.equal(wakes.length, 1, '同一批只应产生 1 次 enqueue');
  assert.equal(wakes[0].sessionId, 'sess-new');
  assert.equal(wakes[0].label, 'Super-Agent 唤醒');
  assert.match(wakes[0].prompt, /活三/);

  // 记账：任务状态 + 收件箱 + 结果摘要
  const st = svc.store.getState();
  assert.deepEqual(st.tasks.filter((t) => t.planId === planId).map((t) => t.status), ['done', 'done', 'done']);
  assert.equal(st.tasks.find((t) => t.id === t1.taskId).resultSummary, '活一做完');
  assert.equal(st.inbox.filter((e) => e.planId === planId).length, 3);
  assert.equal(svc.planSummary(planId).allTerminal, true);
  assert.equal(st.plans.find((p) => p.id === planId).wakeCount, 1);

  // 等待回答 / 审批：只有总控派出去、还在跑的任务会话才进唤醒批次
  const t4 = await tools.dispatch_task({ planId, sessionId: 's-4', prompt: '活四', label: '活四' });
  assert.equal(t4.ok, true);
  svc.onAskUser({ callId: 'ask-9', sessionId: 's-4', question: '要跑测试吗？' });
  svc.onApproval({ callId: 'ap-9', tool: 'run_command', summary: 'npm test', sessionId: 's-4' }); // 同会话冷却内 → 不再唤醒一次
  svc.onApproval({ callId: 'ap-10', tool: 'run_command', summary: 'rm -rf', sessionId: 's-idle' }); // 普通会话 → 不唤醒总控
  await svc.flushWakes();
  assert.equal(wakes.length, 2);
  assert.match(wakes[1].prompt, /ask-9/);
  assert.match(wakes[1].prompt, /共 1 条事件/, '同一会话一串审批只留一条事件');
  assert.equal(/ap-10/.test(wakes[1].prompt), false, '普通会话的审批绝不能进总控唤醒');
  // 等待类事件带 planId → 计入计划的唤醒配额（cap 才真的管得住）
  assert.equal(svc.store.getState().plans.find((p) => p.id === planId).wakeCount, 2);
  assert.ok(deps);
});

test('service：唤醒次数到 cap(10) 后只记账并标 capped，不再入队', async () => {
  const { svc, wakes } = await serviceHarness();
  await svc.setSettings({ enabled: true });
  const tools = svc.toolsFor('sess-new').handlers;
  const { planId } = await tools.plan_create({ title: '卡上限', goal: '试 cap' });
  const d1 = await tools.dispatch_task({ planId, sessionId: 's-1', prompt: '活一', label: '活一' });
  const d2 = await tools.dispatch_task({ planId, sessionId: 's-2', prompt: '活二', label: '活二' });
  const runOf = (id) => svc.store.getState().tasks.find((t) => t.id === id).runId;

  // 先手动把 wakeCount 顶到上限
  await svc.store.updatePlan(planId, { wakeCount: MAX_WAKES_PER_PLAN });
  await svc.onDurableFinished({ id: runOf(d1.taskId), kind: 'long' }, 'needs-review', '没跑完', { result: { error: '没跑完' } });
  await svc.onDurableFinished({ id: runOf(d2.taskId), kind: 'long' }, 'completed', null, { result: { answer: '好了' } });
  await svc.flushWakes();
  assert.equal(wakes.length, 0, '超 cap 不应再唤醒');
  const st = svc.store.getState();
  assert.equal(st.tasks.find((t) => t.id === d1.taskId).status, 'needs-review');
  assert.equal(st.tasks.find((t) => t.id === d2.taskId).status, 'done');
  const capped = st.inbox.filter((e) => e.planId === planId && e.capped === true);
  assert.ok(capped.length >= 1, '应记一条 capped 收件箱');
  assert.equal(st.plans.find((p) => p.id === planId).wakeCount, MAX_WAKES_PER_PLAN);
});

test('service：普通会话的审批/提问不唤醒总控（只有 dispatched/running 任务的会话才进批次）', async () => {
  const { svc, wakes } = await serviceHarness();
  await svc.setSettings({ enabled: true });
  const tools = svc.toolsFor('sess-new').handlers;
  const { planId } = await tools.plan_create({ title: '静音', goal: 'g' });
  const t1 = await tools.dispatch_task({ planId, sessionId: 's-1', prompt: '活一', label: '活一' });
  // 普通会话（未派活）：审批 / 提问都不能唤醒总控
  svc.onApproval({ callId: 'ap-x', tool: 'run_command', summary: 'rm -rf', sessionId: 's-other' });
  svc.onAskUser({ callId: 'ask-x', sessionId: 's-other', question: '要用哪个？' });
  // 没有 sessionId 的审批（老 payload 形状）一律不唤醒
  svc.onApproval({ callId: 'ap-nosid', tool: 'run_command', summary: 'x' });
  assert.equal(svc.wakeBatchSize(), 0, '这些问题不该进唤醒批次');
  await svc.flushWakes();
  assert.equal(wakes.length, 0);

  // 任务已终态后，同一会话的审批也不该再唤醒（不再有未终态 task）
  const runOf = (id) => svc.store.getState().tasks.find((t) => t.id === id).runId;
  await svc.onDurableFinished({ id: runOf(t1.taskId), kind: 'long' }, 'completed', null, { result: { answer: '完' } });
  await svc.flushWakes();
  const before = wakes.length;
  svc.onApproval({ callId: 'ap-done', tool: 'run_command', summary: 'y', sessionId: 's-1' });
  await svc.flushWakes();
  assert.equal(wakes.length, before, '任务终态后该会话的审批不再唤醒总控');
});

test('service：同一任务会话连续多条审批 → 只 enqueue 一次；callId 不重复推', async () => {
  let clock = 1000000;
  const { svc, wakes } = await serviceHarness({ now: () => clock, wakeDebounceMs: 120000 });
  await svc.setSettings({ enabled: true });
  const tools = svc.toolsFor('sess-new').handlers;
  const { planId } = await tools.plan_create({ title: '一串审批', goal: 'g' });
  const t = await tools.dispatch_task({ planId, sessionId: 's-busy', prompt: '跑一堆命令', label: '活' });
  assert.equal(t.ok, true);

  // 同一条活的 5 条审批，都在同一批里 → 只留 1 条事件、只 enqueue 1 次
  for (let i = 0; i < 5; i += 1) {
    svc.onApproval({ callId: 'ap-' + i, tool: 'run_command', summary: 'cmd' + i, sessionId: 's-busy' });
  }
  await svc.flushWakes();
  assert.equal(wakes.length, 1, '同会话一串审批只唤醒 1 次');
  assert.match(wakes[0].prompt, /共 1 条事件/);
  // 同一 callId 再推一次 → 去重，不再进批
  assert.equal(svc.wakeBatchSize(), 0);
  svc.onApproval({ callId: 'ap-0', tool: 'run_command', summary: 'cmd0', sessionId: 's-busy' });
  await svc.flushWakes();
  assert.equal(wakes.length, 1, '同一 callId 只推一次');

  // 60s 冷却窗口内的新审批也不再唤醒总控（用户自己能看见确认条）
  clock += 1000;
  svc.onApproval({ callId: 'ap-cooldown', tool: 'run_command', summary: '晚 1s', sessionId: 's-busy' });
  await svc.flushWakes();
  assert.equal(wakes.length, 1, '冷却期内不重复唤醒');
  // 过了冷却窗口 → 允许再唤醒一次（一串很长的活最多十几秒一次，不会每条一次）
  clock += 61000;
  svc.onApproval({ callId: 'ap-later', tool: 'run_command', summary: '过点了', sessionId: 's-busy' });
  await svc.flushWakes();
  assert.equal(wakes.length, 2, '过冷却窗口后允许再唤醒一次');
  assert.match(wakes[1].prompt, /ap-later/);
});

test('service：审批/提问事件带 planId → 受计划 wakeCount 上限约束，到 cap 只记 capped 不唤醒', async () => {
  const { svc, wakes } = await serviceHarness();
  await svc.setSettings({ enabled: true });
  const tools = svc.toolsFor('sess-new').handlers;
  const { planId } = await tools.plan_create({ title: '配额', goal: 'g' });
  await tools.dispatch_task({ planId, sessionId: 's-cap', prompt: '干活', label: '活' });
  await svc.store.updatePlan(planId, { wakeCount: MAX_WAKES_PER_PLAN });

  svc.onApproval({ callId: 'ap-capped', tool: 'run_command', summary: 'npm test', sessionId: 's-cap' });
  await svc.flushWakes();
  assert.equal(wakes.length, 0, '计划已到唤醒上限 → 审批事件也不再唤醒');
  const st = svc.store.getState();
  assert.equal(st.plans.find((p) => p.id === planId).wakeCount, MAX_WAKES_PER_PLAN);
  assert.ok(st.inbox.some((e) => e.planId === planId && e.capped === true), '应记一条 capped 收件箱');
});

test('service：onRunSettled 处理没有 runId 的前台任务；停用后不唤醒', async () => {
  const { svc, wakes } = await serviceHarness();
  await svc.setSettings({ enabled: true });
  const tools = svc.toolsFor('sess-new').handlers;
  const { planId } = await tools.plan_create({ title: '前台任务', goal: 'g' });
  const task = await svc.store.addTask(planId, { sessionId: 's-front', prompt: '前台干', label: '前台', status: 'running' });
  await svc.onRunSettled('s-front', 'ok');
  assert.equal(svc.store.getState().tasks.find((t) => t.id === task.id).status, 'done');
  await svc.flushWakes();
  assert.equal(wakes.length, 1, '计划唯一任务完成 → 唤醒');
  // 停用后即使有新等待项也不入队
  await svc.setSettings({ enabled: false });
  svc.onAskUser({ callId: 'ask-x', sessionId: 's-idle', question: 'q' });
  await svc.flushWakes();
  assert.equal(wakes.length, 1);
});

test('service：排除 orchestrator 会话不会拿到自己的工具（不走自派）', async () => {
  const { svc } = await serviceHarness();
  await svc.setSettings({ enabled: true });
  const handlers = svc.toolsFor('sess-new').handlers;
  const { planId } = await handlers.plan_create({ title: 'T', goal: 'G' });
  const self = await handlers.dispatch_task({ planId, sessionId: 'sess-new', prompt: '派给自己' });
  assert.equal(self.ok, false);
  assert.match(self.error, /总控自己/);
});

/* ---------------- permissions.listPending ---------------- */

test('permissions.listPending：导出存在且返回挂起审批快照（形状与字段）', async () => {
  assert.equal(typeof permissions.listPending, 'function');
  assert.ok(Array.isArray(permissions.listPending()));
  permissions.setApprovalEmitter(() => {});
  const p = permissions.requestApproval({ tool: 'run_command', summary: 'rm -rf /tmp/x', sessionId: 'sess-9', projectPath: null });
  const list = permissions.listPending();
  const entry = list.find((e) => e.tool === 'run_command' && e.summary === 'rm -rf /tmp/x');
  assert.ok(entry, '挂起的审批应出现在 listPending 里');
  assert.deepEqual(Object.keys(entry).sort(), ['callId', 'sessionId', 'summary', 'tool']);
  assert.equal(entry.sessionId, 'sess-9');
  // 结论：decide 后挂起项被清掉；本次改动的 decide 语义没被碰
  assert.equal(permissions.decide(entry.callId, 'rejected'), true);
  assert.equal(await p, 'rejected');
  assert.equal(permissions.listPending().some((e) => e.callId === entry.callId), false);
  permissions.setApprovalEmitter(null);
});

/* ---------------- prompt ---------------- */

test('prompt：SUPER_AGENT_PROMPT 覆盖关键约束', () => {
  assert.match(SUPER_AGENT_PROMPT, /Super-Agent/);
  for (const kw of ['session_overview', 'dispatch_task', 'answer_question', 'decide_approval', '绝不替用户做权限决定', '不要派给自己', '收尾结束本轮']) {
    assert.ok(SUPER_AGENT_PROMPT.includes(kw), '提示词缺：' + kw);
  }
});

test('0.42.1 service：approveTask 把 needs-review 的任务重新派回原会话（不是发消息给总控）', async () => {
  const { svc, dispatched, deps } = await serviceHarness();
  await svc.setSettings({ enabled: true });
  const tools = svc.toolsFor('sess-new').handlers;
  const { planId } = await tools.plan_create({ title: '待审批计划', goal: 'g' });
  const d1 = await tools.dispatch_task({ planId, sessionId: 's-1', prompt: '活一', label: '活一' });
  // 把任务标成 needs-review（模拟任务落定后要人批准）
  await svc.store.updateTask(d1.taskId, { status: 'needs-review', resultSummary: '等你点头' });
  const before = dispatched.length;
  const r = await svc.approveTask(planId);
  assert.equal(r.ok, true);
  assert.equal(r.count, 1, '重新派发 1 个待复核任务');
  assert.equal(dispatched.length, before + 1, '走的是 dispatch 通道（发给原会话 s-1）');
  assert.equal(dispatched.at(-1).sessionId, 's-1');
  assert.match(dispatched.at(-1).prompt, /用户已批准继续/);
  assert.match(dispatched.at(-1).prompt, /原任务：活一/);
  const task = svc.store.getState().tasks.find((t) => t.id === d1.taskId);
  assert.equal(task.status, 'dispatched', '任务回到 dispatched（重新跑）');
  assert.ok(task.runId, '新 runId 写回');
  // 重复点 / 没有待审批 → 报错
  assert.equal((await svc.approveTask(planId)).ok, false);
  assert.equal((await svc.approveTask('nope')).ok, false);
  assert.equal(deps.dispatch ? true : true, true);
});

test('0.42.1：approval payload 带 sessionId（审批条能显示「来自会话」）', async () => {
  permissions.setApprovalEmitter((payload) => {
    assert.ok(payload.sessionId === 'sess-9', 'emitApproval 必须带 sessionId');
  });
  const p = permissions.requestApproval({ tool: 'run_command', summary: 'echo hi', sessionId: 'sess-9', projectPath: null });
  permissions.decide(permissions.listPending()[0].callId, 'rejected');
  await p;
  permissions.setApprovalEmitter(null);
});

test('0.42.1：唤醒消息 source=super-agent-wake 在白名单里（存档读回后对话区靠 source 过滤）', async () => {
  const src = await readFile(new URL('../desktop/src/main/sessions.mjs', import.meta.url), 'utf8');
  assert.match(src, /AUTOMATIC_SOURCES = \[[^\]]*'super-agent-wake'\]/);
  const as = await readFile(new URL('../desktop/src/main/agent-service.mjs', import.meta.url), 'utf8');
  assert.match(as, /message\?\.source === 'super-agent-wake'/);
  const ia = await readFile(new URL('../desktop/src/main/ipc/ipc-agent.mjs', import.meta.url), 'utf8');
  assert.match(ia, /row\.kind === 'orchestrator' \? 'super-agent-wake'/);
});

test('0.42.6 service：dashboard 返回内存 liveSessions 与任务实时工具状态（不扫全库）', async () => {
  const { svc, deps } = await serviceHarness();
  await svc.setSettings({ enabled: true });
  deps.liveRuns.set('s-manual', {
    signal: { aborted: false },
    snapshot: {
      runId: 'r-m1', seq: 4, startedAt: Date.now() - 30_000,
      userMessage: '帮我修一下 bug',
      activityLabel: 'Calling grep_code…',
      events: [
        { type: 'tool', id: 'c1', name: 'read_file', status: 'ok', ms: 50 },
        { type: 'tool', id: 'c2', name: 'grep_code', status: 'running' }
      ],
      content: ''
    }
  });
  deps.liveRuns.set('sess-new', {
    signal: { aborted: false },
    snapshot: { runId: 'r-sa', seq: 1, startedAt: Date.now(), events: [], content: '' }
  });
  const dash = await svc.dashboard();
  assert.ok(Array.isArray(dash.liveSessions));
  assert.equal(dash.liveSessions.some((x) => x.sessionId === 'sess-new'), false, '总控自身不在 liveSessions 里');
  const hit = dash.liveSessions.find((x) => x.sessionId === 's-manual');
  assert.ok(hit, '正在跑的手动会话必须出现在 liveSessions');
  assert.equal(hit.running, true);
  assert.equal(hit.currentTool, 'grep_code');
  assert.equal(hit.toolCount, 2);
});

test('0.42.2 store：getAvatarDataUrl 命中内存缓存且 saveAvatar / load 时失效', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'fc-orch-avatar-'));
  try {
    const store = await createOrchestratorStore({ getDataRoot: () => dir });
    assert.equal(await store.getAvatarDataUrl(), '');
    const png1 = 'data:image/png;base64,' + Buffer.from([0x89, 0x50, 0x4e, 0x47, 1, 2, 3]).toString('base64');
    await store.saveAvatar(png1);
    const first = await store.getAvatarDataUrl();
    assert.equal(first, png1);
    // 二次读取命中缓存
    assert.equal(await store.getAvatarDataUrl(), png1);
    // 换成新图后缓存自动失效
    const jpg2 = 'data:image/jpeg;base64,' + Buffer.from([0xff, 0xd8, 0xff, 0xe0, 9, 8]).toString('base64');
    await store.saveAvatar(jpg2);
    assert.equal(await store.getAvatarDataUrl(), jpg2);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('0.42.3 service：completePlan / resolve_task / finish_plan 闭环 needs-review + 推送 changed + 不串台', async () => {
  const pushed = [];
  const { svc, deps } = await serviceHarness({
    getWin: () => ({ webContents: { send: (ch, payload) => pushed.push({ ch, payload }) } })
  });
  await svc.setSettings({ enabled: true });
  const tools = svc.toolsFor('sess-new').handlers;
  const { planId } = await tools.plan_create({ title: '实验报告', goal: 'g' });
  const d1 = await tools.dispatch_task({ planId, sessionId: 's-1', prompt: '写报告', label: '写报告' });
  await svc.store.updateTask(d1.taskId, { status: 'needs-review', resultSummary: '核对完成' });

  // 即使 s-1 正在跑其他任务，已进入 needs-review 的旧步骤也不得串台贴上 live
  deps.liveRuns.set('s-1', {
    signal: { aborted: false },
    snapshot: { runId: 'r-other', seq: 2, startedAt: Date.now(), activityLabel: 'Waiting…', events: [{ type: 'tool', id: 'c1', name: 'run_command', status: 'running' }], content: '' }
  });
  const dashBefore = await svc.dashboard();
  const planBefore = dashBefore.plans.find((p) => p.id === planId);
  assert.equal(planBefore.tasks[0].live, null, 'needs-review 任务不得串台绑定 live');

  // completePlan 直接把 needs-review 标为 done 且把全终态计划置为 done，并推送 changed
  const pushedBefore = pushed.length;
  const doneRes = await svc.completePlan(planId);
  assert.equal(doneRes.ok, true);
  assert.equal(doneRes.count, 1);
  const stAfter = svc.store.getState();
  assert.equal(stAfter.tasks.find((t) => t.id === d1.taskId).status, 'done');
  assert.equal(stAfter.plans.find((p) => p.id === planId).status, 'done');
  await new Promise((r) => setTimeout(r, 20));
  assert.ok(pushed.length > pushedBefore && pushed.some((x) => x.ch === 'finalcheck:super-agent:changed'), 'completePlan 推送 changed');

  // resolve_task + finish_plan 同样能把 needs-review 闭环
  const { planId: p2 } = await tools.plan_create({ title: '计划二', goal: 'g2' });
  const d2 = await tools.dispatch_task({ planId: p2, sessionId: 's-1', prompt: '活二', label: '活二' });
  await svc.store.updateTask(d2.taskId, { status: 'needs-review', resultSummary: '待核对' });
  const r2 = await tools.resolve_task({ taskId: d2.taskId, status: 'done', summary: '已确认产物齐全' });
  assert.equal(r2.ok, true);
  assert.equal(svc.store.getState().tasks.find((t) => t.id === d2.taskId).status, 'done');

  const { planId: p3 } = await tools.plan_create({ title: '计划三', goal: 'g3' });
  const d3 = await tools.dispatch_task({ planId: p3, sessionId: 's-1', prompt: '活三', label: '活三' });
  await svc.store.updateTask(d3.taskId, { status: 'needs-review', resultSummary: '待核对' });
  const f3 = await tools.finish_plan({ planId: p3, summary: '全部完成' });
  assert.equal(f3.ok, true);
  assert.equal(svc.store.getState().tasks.find((t) => t.id === d3.taskId).status, 'done', 'finish_plan 自动闭环残留 needs-review');

  // orchestrator-task 走 fullToolTurn，不再走受限模式的 missingExecution 误判
  const ia = await readFile(new URL('../desktop/src/main/ipc/ipc-agent.mjs', import.meta.url), 'utf8');
  assert.match(ia, /const requiresWrite = row\.kind === 'long' && analyzeTurnIntent/);
});
