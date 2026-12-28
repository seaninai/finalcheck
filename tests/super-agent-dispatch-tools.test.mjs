// Super-Agent 调度工具增强单测：steer_session / stop_session / create_session + 联动校验
// 纯 node:test + 隔离临时目录，兼容 Windows / Linux，不依赖 Electron。
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, mkdir } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { createOrchestratorStore } from '../desktop/src/main/orchestrator/store.mjs';
import { createOrchestratorTools, TOOL_SCHEMAS, ORCHESTRATOR_TOOL_NAMES } from '../desktop/src/main/orchestrator/tools.mjs';
import { createOrchestrator } from '../desktop/src/main/orchestrator/service.mjs';
import { SUPER_AGENT_PROMPT } from '../desktop/src/main/orchestrator/prompt.mjs';
import { createDurableRuns } from '../desktop/src/main/durable-runs.mjs';
import { registerAgentIpc } from '../desktop/src/main/ipc/ipc-agent.mjs';
import { registerSystemIpc } from '../desktop/src/main/ipc/ipc-system.mjs';
import * as sessions from '../desktop/src/main/sessions.mjs';
import * as projects from '../desktop/src/main/projects.mjs';
import { listForProject } from '../desktop/src/main/project-sessions.mjs';
import { registerSessionDir, getSessionDir, resetSessionDirs, projectRootOfSessionsDir } from '../desktop/src/main/session-projects.mjs';
import { formatToolAction } from '../desktop/src/renderer/lib/orchestrator-view.mjs';
import { setLanguage, hasTranslation } from '../desktop/src/renderer/i18n/core.mjs';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const engineUrl = (rel) => pathToFileURL(path.join(REPO_ROOT, rel)).href;
const tmpDir = (tag) => mkdtemp(path.join(os.tmpdir(), `fc-sa-enh-${tag}-`));

const makeLiveRun = (runId = 'r-1') => ({
  snapshot: { runId, seq: 1, startedAt: Date.now() - 5000, events: [{ type: 'tool', name: 'run_command', status: 'running' }], content: 'running' },
  signal: { aborted: false }
});

test('tools: ORCHESTRATOR_TOOL_NAMES 与 TOOL_SCHEMAS 包含全部 14 个工具且一一对应', () => {
  assert.equal(ORCHESTRATOR_TOOL_NAMES.length, 14);
  assert.deepEqual(TOOL_SCHEMAS.map((s) => s.function.name), ORCHESTRATOR_TOOL_NAMES);
  for (const name of ['steer_session', 'stop_session', 'create_session']) {
    assert.ok(ORCHESTRATOR_TOOL_NAMES.includes(name), `缺少工具 ${name}`);
    const schema = TOOL_SCHEMAS.find((s) => s.function.name === name);
    assert.equal(schema.type, 'function');
    assert.equal(schema.function.parameters.type, 'object');
    assert.ok(schema.function.description.length > 10);
  }
  assert.deepEqual(TOOL_SCHEMAS.find((s) => s.function.name === 'steer_session').function.parameters.required, ['sessionId', 'message']);
  assert.deepEqual(TOOL_SCHEMAS.find((s) => s.function.name === 'stop_session').function.parameters.required, ['sessionId']);
  assert.deepEqual(TOOL_SCHEMAS.find((s) => s.function.name === 'create_session').function.parameters.required, ['projectId']);
});

test('steer_session: 正常纠偏 + notify、自调用拦截、参数校验、不存在与非运行态 hint', async () => {
  const root = await tmpDir('steer');
  const store = await createOrchestratorStore({ getDataRoot: () => root });
  await store.patchSettings({ enabled: true, sessionId: 'sess-sa' });

  const liveRuns = new Map([['s-running', makeLiveRun('r-run')]]);
  const steered = [];
  let mutated = 0;

  const { handlers } = createOrchestratorTools({
    store,
    deps: {
      liveRuns,
      sessions: {
        loadSession: async (id) => {
          if (id === 's-idle' || id === 's-running') return { id, title: '测试会话', messages: [] };
          throw new Error('会话不存在');
        }
      },
      projects: { listProjects: async () => [] },
      listForProject: async () => [],
      askUsers: { listPending: () => [] },
      permissions: { listPending: () => [] }
    },
    dispatch: async () => ({ ok: true, item: { id: 'long-1' } }),
    cancelTask: async () => null,
    steerSession: async (sessionId, message) => {
      steered.push({ sessionId, message });
      return { ok: true, queued: steered.length };
    },
    getSelfSessionId: () => 'sess-sa',
    onMutated: () => { mutated += 1; }
  });

  assert.equal((await handlers.steer_session({ message: 'hi' })).ok, false);
  assert.equal((await handlers.steer_session({ sessionId: 's-running', message: '   ' })).ok, false);
  const tooLong = await handlers.steer_session({ sessionId: 's-running', message: 'a'.repeat(4001) });
  assert.equal(tooLong.ok, false);
  assert.match(tooLong.error, /4000/);

  const selfRes = await handlers.steer_session({ sessionId: 'sess-sa', message: '改方向' });
  assert.equal(selfRes.ok, false);
  assert.match(selfRes.error, /总控自己/);

  const missing = await handlers.steer_session({ sessionId: 's-ghost', message: '改方向' });
  assert.equal(missing.ok, false);
  assert.match(missing.error, /会话不存在/);

  const idle = await handlers.steer_session({ sessionId: 's-idle', message: '改方向' });
  assert.equal(idle.ok, false);
  assert.match(idle.error, /未在运行/);
  assert.match(idle.hint, /dispatch_task/);
  assert.equal(steered.length, 0);

  const ok = await handlers.steer_session({ sessionId: 's-running', message: '先读 web-vuln 手册再继续' });
  assert.deepEqual(ok, { ok: true, sessionId: 's-running', queued: 1 });
  assert.deepEqual(steered, [{ sessionId: 's-running', message: '先读 web-vuln 手册再继续' }]);
  assert.equal(mutated, 1);

  await rm(root, { recursive: true, force: true });
});

test('stop_session: 正常强停 + notify、自调用拦截、非运行态 hint', async () => {
  const root = await tmpDir('stop-unit');
  const store = await createOrchestratorStore({ getDataRoot: () => root });
  await store.patchSettings({ enabled: true, sessionId: 'sess-sa' });

  const liveRuns = new Map([['s-stuck', makeLiveRun('r-stuck')]]);
  const stoppedCalls = [];
  let mutated = 0;

  const { handlers } = createOrchestratorTools({
    store,
    deps: {
      liveRuns,
      projects: { listProjects: async () => [] },
      listForProject: async () => [],
      askUsers: { listPending: () => [] },
      permissions: { listPending: () => [] }
    },
    dispatch: async () => ({ ok: true, item: { id: 'long-1' } }),
    cancelTask: async () => null,
    stopSession: async (sessionId, reason) => {
      stoppedCalls.push({ sessionId, reason });
      liveRuns.delete(sessionId);
      return { ok: true, sessionId, stopped: true, reason };
    },
    getSelfSessionId: () => 'sess-sa',
    onMutated: () => { mutated += 1; }
  });

  assert.equal((await handlers.stop_session({})).ok, false);
  const selfRes = await handlers.stop_session({ sessionId: 'sess-sa', reason: 'test' });
  assert.equal(selfRes.ok, false);
  assert.match(selfRes.error, /总控自己/);

  const idle = await handlers.stop_session({ sessionId: 's-idle' });
  assert.equal(idle.ok, false);
  assert.match(idle.error, /未在运行/);
  assert.match(idle.hint, /dispatch_task/);

  const ok = await handlers.stop_session({ sessionId: 's-stuck', reason: '用户同意中止：已卡死 46 分钟' });
  assert.equal(ok.ok, true);
  assert.equal(ok.sessionId, 's-stuck');
  assert.equal(ok.stopped, true);
  assert.equal(ok.reason, '用户同意中止：已卡死 46 分钟');
  assert.equal(stoppedCalls.length, 1);
  assert.equal(mutated, 1);

  await rm(root, { recursive: true, force: true });
});

test('ipc-agent + durableRuns 集成: stopSession 中止前台卡死轮次后释放 liveRuns，排队的 pending 任务自动接棒；steerSession 共用 steerBuffers', async () => {
  const root = await tmpDir('stop-ipc');
  const durableRuns = await createDurableRuns({ getDataRoot: () => root });
  const ipcHandlers = new Map();
  const ipcMain = { handle: (ch, fn) => ipcHandlers.set(ch, fn) };
  const state = {
    activeChats: new Map(),
    workflowControls: new Map(),
    workflowTranscripts: new Map(),
    sessionUsage: new Map(),
    steerBuffers: new Map(),
    browserChoices: new Map(),
    hookSessionContext: new Map(),
    mcp: null
  };

  const durableAgent = registerAgentIpc({
    ipcMain,
    getWin: () => null,
    getHooksConfig: () => null,
    getDataRoot: () => root,
    engineUrl,
    repoRoot: REPO_ROOT,
    imageMime: {},
    sessionProjectPathOf: () => root,
    store: { loadConfig: async () => ({}), sandboxModeOf: () => 'workspace' },
    state,
    durableRuns,
    registeredSessionProjectPathOf: async () => root
  });

  const sid = '11111111-1111-1111-1111-111111111111';
  const stuckAbort = new AbortController();
  stuckAbort.snapshot = { runId: 'fg-1', seq: 1, startedAt: Date.now() - 46 * 60_000, events: [], content: '' };
  durableAgent.liveRuns.set(sid, stuckAbort);
  state.activeChats.set(sid, stuckAbort);
  stuckAbort.signal.addEventListener('abort', () => {
    if (durableAgent.liveRuns.get(sid) === stuckAbort) durableAgent.liveRuns.delete(sid);
    durableAgent.scheduleDurablePump();
  }, { once: true });

  const steerViaTool = durableAgent.steerSession(sid, '第一条来自 Super-Agent 的纠偏');
  assert.deepEqual(steerViaTool, { ok: true, queued: 1 });
  const steerViaIpc = ipcHandlers.get('finalcheck:agent-steer')(null, sid, '第二条来自聊天栏的 Steer');
  assert.deepEqual(steerViaIpc, { ok: true, queued: 2 });
  assert.deepEqual(state.steerBuffers.get(sid), ['第一条来自 Super-Agent 的纠偏', '第二条来自聊天栏的 Steer']);

  const queued = await durableAgent.enqueueLongTask({
    sessionId: sid,
    prompt: '接棒执行下一个任务',
    label: '接棒任务',
    projectPath: root
  });
  assert.equal(queued.status, 'pending');

  const blockedClaim = await durableRuns.claim({ busySessionIds: [...durableAgent.liveRuns.keys()] });
  assert.equal(blockedClaim, null, '卡死轮次占着 liveRuns 时，队列中的 pending 任务不能提前抢跑');

  const stopped = await durableAgent.stopSession(sid, '用户同意中止卡死轮次');
  assert.equal(stopped.ok, true);
  assert.equal(stopped.stopped, true);
  assert.equal(stuckAbort.signal.aborted, true);
  assert.equal(durableAgent.liveRuns.has(sid), false);
  assert.equal(state.activeChats.has(sid), false);
  assert.equal(state.steerBuffers.has(sid), false);

  const rowsAfterStop = await durableRuns.list();
  const stillPending = rowsAfterStop.find((r) => r.id === queued.id);
  assert.equal(stillPending?.status, 'pending', 'stopSession 不得取消排在后面的 pending 任务');

  const claimedNext = await durableRuns.claim({ busySessionIds: [...durableAgent.liveRuns.keys()] });
  assert.ok(claimedNext, 'liveRuns 释放后，下一个 pending 任务应立即被调度器接棒 claim');
  assert.equal(claimedNext.id, queued.id);
  assert.equal(claimedNext.status, 'running');

  durableAgent.stop();
  await rm(root, { recursive: true, force: true });
});

test('create_session: 持久化进指定工作区、立即被 session_overview 与 dispatch_task 识别、标题截断与非法工作区拦截', async () => {
  const root = await tmpDir('create-sess');
  const prevProjectsFile = process.env.FINALCHECK_PROJECTS_FILE;
  const prevSessionsDir = process.env.FINALCHECK_SESSIONS_DIR;
  const prevStoreMode = process.env.FINALCHECK_SESSION_STORE;
  resetSessionDirs();

  try {
    process.env.FINALCHECK_PROJECTS_FILE = path.join(root, 'projects.json');
    process.env.FINALCHECK_SESSION_STORE = 'json';
    const projA = path.join(root, 'proj-a');
    const projB = path.join(root, 'proj-b');
    await mkdir(projA, { recursive: true });
    await mkdir(projB, { recursive: true });
    process.env.FINALCHECK_SESSIONS_DIR = projects.sessionDirOf(projA);

    await projects.addProject(projA, '工作区 A');
    const pB = await projects.addProject(projB, '工作区 B');

    sessions.setSessionDirResolver((id) => getSessionDir(id));

    const winEvents = [];
    const dispatched = [];
    const liveRuns = new Map();

    const svc = await createOrchestrator({
      getDataRoot: () => root,
      getWin: () => ({ webContents: { send: (ch, payload) => winEvents.push({ ch, payload }) } }),
      sessions,
      projects,
      listForProject,
      liveRuns,
      askUsers: { listPending: () => [] },
      permissions: { listPending: () => [] },
      enqueueWake: async () => ({ id: 'w-1' }),
      dispatch: async (input) => {
        dispatched.push(input);
        return { ok: true, item: { id: 'long-' + dispatched.length } };
      },
      cancelTask: async () => null,
      projectIdOfSession: async (sid) => {
        const dir = getSessionDir(sid);
        const pp = projectRootOfSessionsDir(dir);
        const list = await projects.listProjects();
        return list.find((x) => path.resolve(x.path) === path.resolve(pp || ''))?.id || null;
      },
      createSession: async ({ projectId, title }) => {
        const p = await projects.getProject(projectId);
        if (!p) return { ok: false, error: '未知工作区：' + projectId };
        const sessionsDir = projects.sessionDirOf(path.resolve(p.path));
        const created = await sessions.newSessionIn(sessionsDir, title);
        registerSessionDir(created.id, sessionsDir);
        winEvents.push({ ch: 'finalcheck:sessions:changed', payload: { projectId: p.id, sessionId: created.id, title: created.title } });
        return { ok: true, projectId: p.id, sessionId: created.id, title: created.title };
      }
    });

    await svc.setSettings({ enabled: true });
    const saId = svc.store.getState().sessionId;
    const { handlers } = svc.toolsFor(saId);

    assert.equal((await handlers.create_session({})).ok, false);
    const badProj = await handlers.create_session({ projectId: 'proj-nonexistent', title: '测试' });
    assert.equal(badProj.ok, false);
    assert.match(badProj.error, /未知工作区/);

    const longTitle = '  ' + '并'.repeat(80) + '  ';
    const created1 = await handlers.create_session({ projectId: pB.id, title: longTitle });
    assert.equal(created1.ok, true);
    assert.equal(created1.projectId, pB.id);
    assert.ok(created1.sessionId);
    assert.equal(created1.title.length, 60);

    const created2 = await handlers.create_session({ projectId: pB.id });
    assert.equal(created2.ok, true);
    assert.equal(created2.title, '新会话');

    assert.ok(winEvents.some((e) => e.ch === 'finalcheck:sessions:changed' && e.payload.sessionId === created1.sessionId));

    const ov = await handlers.session_overview({ projectId: pB.id });
    assert.equal(ov.length, 1);
    const idsInB = ov[0].sessions.map((s) => s.id);
    assert.ok(idsInB.includes(created1.sessionId));
    assert.ok(idsInB.includes(created2.sessionId));

    const { planId } = await handlers.plan_create({ title: '并行分流计划', goal: '两个会话并行跑' });
    const d1 = await handlers.dispatch_task({ planId, sessionId: created1.sessionId, prompt: '子任务 1', label: '子任务 1' });
    const d2 = await handlers.dispatch_task({ planId, sessionId: created2.sessionId, prompt: '子任务 2', label: '子任务 2' });
    assert.equal(d1.ok, true);
    assert.equal(d2.ok, true);
    assert.equal(dispatched.length, 2);
    assert.equal(dispatched[0].projectId, pB.id);
    assert.equal(dispatched[1].projectId, pB.id);
  } finally {
    if (prevProjectsFile === undefined) delete process.env.FINALCHECK_PROJECTS_FILE;
    else process.env.FINALCHECK_PROJECTS_FILE = prevProjectsFile;
    if (prevSessionsDir === undefined) delete process.env.FINALCHECK_SESSIONS_DIR;
    else process.env.FINALCHECK_SESSIONS_DIR = prevSessionsDir;
    if (prevStoreMode === undefined) delete process.env.FINALCHECK_SESSION_STORE;
    else process.env.FINALCHECK_SESSION_STORE = prevStoreMode;
    resetSessionDirs();
    await rm(root, { recursive: true, force: true });
  }
});

test('ipc-system: finalcheck:context:stats 自动计入全部 14 个 Super-Agent 工具 schema', async () => {
  const ipcHandlers = new Map();
  const ipcMain = { handle: (ch, fn) => ipcHandlers.set(ch, fn) };
  const fakeOrch = {
    isOrchestratorSession: (sid) => sid === 'sess-sa',
    toolsFor: (sid) => (sid === 'sess-sa' ? { schemas: TOOL_SCHEMAS } : null)
  };
  registerSystemIpc({
    ipcMain,
    getWin: () => null,
    engineUrl,
    store: {
      loadConfig: async () => ({ providers: [] }),
      pickActiveProvider: () => ({ id: 'p', model: 'gpt-4o', contextWindow: 128000 })
    },
    getHooksConfig: () => null,
    sessionProjectPathOf: () => REPO_ROOT,
    sessionUsage: new Map(),
    getOrchestrator: () => fakeOrch
  });

  const statsHandler = ipcHandlers.get('finalcheck:context:stats');
  const normalStats = await statsHandler(null, { sessionId: 'sess-normal', messages: [] });
  const orchStats = await statsHandler(null, { sessionId: 'sess-sa', messages: [] });
  assert.ok(orchStats.breakdown.systemTools > normalStats.breakdown.systemTools);
  assert.ok(orchStats.breakdown.systemPrompt > normalStats.breakdown.systemPrompt);
});

test('prompt & UI i18n: SUPER_AGENT_PROMPT 明确四档调度与 stop_session 强红线，工具标签含中英双语', () => {
  assert.match(SUPER_AGENT_PROMPT, /dispatch_task/);
  assert.match(SUPER_AGENT_PROMPT, /steer_session/);
  assert.match(SUPER_AGENT_PROMPT, /create_session/);
  assert.match(SUPER_AGENT_PROMPT, /严禁未经用户明确同意擅自调用 stop_session/);
  assert.match(SUPER_AGENT_PROMPT, /sleep/);

  setLanguage('zh');
  assert.match(formatToolAction({ name: 'steer_session', args: { message: '先读手册' } }), /中途纠偏 · 先读手册/);
  assert.match(formatToolAction({ name: 'stop_session', args: { reason: '卡死 46 分钟' } }), /中止会话 · 卡死 46 分钟/);
  assert.match(formatToolAction({ name: 'create_session', args: { title: '逻辑漏洞专线' } }), /新建会话 · 逻辑漏洞专线/);

  setLanguage('en');
  for (const key of ['中途纠偏', '中止会话', '新建会话']) {
    assert.equal(hasTranslation(key), true, `缺少英文翻译：${key}`);
  }
  assert.match(formatToolAction({ name: 'steer_session', args: { message: 'read playbook' } }), /Steer session · read playbook/);
  assert.match(formatToolAction({ name: 'stop_session', args: { reason: 'stuck' } }), /Stop session · stuck/);
  assert.match(formatToolAction({ name: 'create_session', args: { title: 'Logic track' } }), /Create session · Logic track/);
  setLanguage('zh');
});
