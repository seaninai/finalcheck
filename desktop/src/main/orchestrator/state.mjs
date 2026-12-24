// Super-Agent 状态汇总（只读，不改任何会话/审批状态）。
// 全部依赖注入：{ sessions, projects, listForProject, liveRuns, askUsers, permissions, bgTasks, readRunState? }
// 不直接 import ipc-agent / electron —— 可被 node:test 直测（假 deps 即可）。
// 口径：
//  - overview(deps)：每项目每会话一行；**默认不读会话正文**（lastAnswer 留 null，贵）；
//  - sessionDetail(deps, sessionId, lastN)：按需 loadSession 取最近消息（截断 1500 字，不带 trace）。
export const DETAIL_CONTENT_MAX = 1500;
export const LAST_ANSWER_MAX = 400;
export const DETAIL_MAX_MESSAGES = 20;

/** 从 liveRuns Map 里那条 run 取运行快照（缺 snapshot 就当没在跑） */
function snapshotOf(run, readRunState) {
  if (!run) return null;
  if (typeof readRunState === 'function') {
    try { return readRunState(run) || null; } catch { return null; }
  }
  if (!run.snapshot) return null;
  const s = run.snapshot;
  return {
    runId: s.runId, seq: s.seq, startedAt: s.startedAt,
    events: Array.isArray(s.events) ? s.events : [],
    content: typeof s.content === 'string' ? s.content : '',
    activityLabel: typeof s.activityLabel === 'string' ? s.activityLabel : '',
    userMessage: typeof s.userMessage === 'string' ? s.userMessage : '',
    stopping: !!run.signal?.aborted
  };
}

/** 最后一个 status==='running' 的工具事件名（没有 = null） */
export function currentToolOf(snapshot) {
  const evs = snapshot?.events;
  if (!Array.isArray(evs)) return null;
  for (let i = evs.length - 1; i >= 0; i -= 1) {
    const e = evs[i];
    if (e && e.status === 'running' && (e.name || e.tool)) return String(e.name || e.tool);
  }
  return null;
}

/** 统计当前回合工具调用总数与最近一次工具名 */
export function toolStatsOf(snapshot) {
  const evs = snapshot?.events;
  if (!Array.isArray(evs)) return { toolCount: 0, lastTool: null };
  let toolCount = 0;
  let lastTool = null;
  for (const e of evs) {
    if (e && (e.type === 'tool' || e.kind === 'tool-start')) {
      toolCount += 1;
      if (e.name || e.tool) lastTool = String(e.name || e.tool);
    }
  }
  return { toolCount, lastTool };
}

const safeList = (fn, ...args) => {
  try {
    const v = fn(...args);
    if (Array.isArray(v)) return v;
    return [];
  } catch { return []; }
};

const safeAwait = async (fn, ...args) => {
  try {
    const v = await fn(...args);
    return Array.isArray(v) ? v : [];
  } catch { return []; }
};

/** 该会话的运行中状态（liveRuns 有 = 在跑） */
export function liveOf(deps, sessionId) {
  const run = deps?.liveRuns?.get?.(sessionId) || null;
  const snap = snapshotOf(run, deps?.readRunState);
  if (!snap && !run) {
    return {
      running: false, stopping: false, currentTool: null, lastTool: null,
      toolCount: 0, activityLabel: '', userMessage: '', runId: null, startedAt: null
    };
  }
  const { toolCount, lastTool } = toolStatsOf(snap);
  return {
    running: true,
    stopping: !!snap?.stopping,
    currentTool: currentToolOf(snap),
    lastTool,
    toolCount,
    activityLabel: typeof snap?.activityLabel === 'string' ? snap.activityLabel : '',
    userMessage: typeof snap?.userMessage === 'string' ? snap.userMessage : '',
    runId: snap?.runId ?? null,
    startedAt: snap?.startedAt ?? null,
    seq: snap?.seq ?? null,
    content: snap?.content ?? '',
    events: snap?.events ?? []
  };
}

/** 纯内存读取当前所有活跃会话（正在跑 或 有挂起提问/审批），零磁盘扫描 */
export function activeRuntimeSessions(deps = {}, { excludeSessionId = null } = {}) {
  const exclude = excludeSessionId ? String(excludeSessionId) : '';
  const ids = new Set();
  if (deps?.liveRuns && typeof deps.liveRuns.keys === 'function') {
    for (const sid of deps.liveRuns.keys()) {
      if (typeof sid === 'string' && sid && sid !== exclude) ids.add(sid);
    }
  }
  for (const q of safeList(deps?.askUsers?.listPending)) {
    const sid = typeof q?.sessionId === 'string' ? q.sessionId : '';
    if (sid && sid !== exclude) ids.add(sid);
  }
  for (const a of safeList(deps?.permissions?.listPending)) {
    const sid = typeof a?.sessionId === 'string' ? a.sessionId : '';
    if (sid && sid !== exclude) ids.add(sid);
  }
  const out = [];
  for (const sid of ids) {
    const live = liveOf(deps, sid);
    const { questions, approvals } = pendingCounts(deps, sid);
    out.push({
      sessionId: sid,
      running: live.running,
      stopping: live.stopping,
      currentTool: live.currentTool,
      lastTool: live.lastTool,
      toolCount: live.toolCount,
      activityLabel: live.activityLabel,
      userMessage: live.userMessage ? live.userMessage.slice(0, 120) : '',
      startedAt: live.startedAt,
      waitingQuestions: questions.length,
      waitingApprovals: approvals.length,
      pendingApprovalSummary: approvals[0] ? String(approvals[0].summary || approvals[0].tool || '').slice(0, 160) : '',
      pendingQuestionText: questions[0] ? String(questions[0].question || '').slice(0, 160) : '',
      bgRunning: bgRunningOf(deps, sid)
    });
  }
  return out;
}

function pendingCounts(deps, sessionId) {
  const questions = safeList(deps?.askUsers?.listPending).filter((p) => (p?.sessionId ?? null) === sessionId);
  const approvals = safeList(deps?.permissions?.listPending).filter((p) => (p?.sessionId ?? null) === sessionId);
  return { questions, approvals };
}

function bgRunningOf(deps, sessionId) {
  const mgr = deps?.bgTasks;
  if (!mgr || typeof mgr.list !== 'function') return 0;
  try {
    const list = mgr.list(sessionId);
    return Array.isArray(list) ? list.filter((x) => x?.status === 'running').length : 0;
  } catch { return 0; }
}

/**
 * 每项目每会话一行。等待项 / 运行态是会话级事实；项目级只列该项目的所有会话。
 * @param {object} deps
 * @returns {Promise<Array<{projectId:string, project:string, path:string, sessions:object[]}>>}
 */
export async function overview(deps = {}) {
  const projects = await safeAwait(deps.projects?.listProjects);
  const out = [];
  for (const p of projects) {
    if (!p || typeof p.id !== 'string') continue;
    const list = typeof deps.listForProject === 'function'
      ? await safeAwait(deps.listForProject, p.id)
      : [];
    const sessions = list.filter((s) => s && typeof s.id === 'string').map((s) => {
      const live = liveOf(deps, s.id);
      const { questions, approvals } = pendingCounts(deps, s.id);
      return {
        id: s.id,
        title: typeof s.title === 'string' ? s.title : '',
        updatedAt: Number(s.updatedAt) || 0,
        turns: Number(s.turns) || 0,
        unread: s.unread === true,
        archived: s.archived === true,
        running: live.running,
        stopping: live.stopping,
        waitingQuestions: questions.length,
        waitingApprovals: approvals.length,
        bgRunning: bgRunningOf(deps, s.id),
        currentTool: live.currentTool,
        lastAnswer: null // 概览不读正文（loadSession 太贵）；需要正文用 session_detail
      };
    });
    out.push({
      projectId: p.id,
      project: typeof p.name === 'string' && p.name ? p.name : String(p.path || p.id),
      path: typeof p.path === 'string' ? p.path : '',
      sessions
    });
  }
  return out;
}

/**
 * 某会话详情：最近 lastN 条消息（role + content 截断 1500 字，不带 trace，不带 reasoning）+ 运行状态。
 * @param {object} deps
 * @param {string} sessionId
 * @param {number} [lastN]
 */
export async function sessionDetail(deps = {}, sessionId, lastN = 10) {
  const id = String(sessionId || '').trim();
  if (!id) return { error: '缺少 sessionId' };
  const n = Math.min(DETAIL_MAX_MESSAGES, Math.max(1, Math.floor(Number(lastN) || 10)));
  let record = null;
  try {
    record = await deps.sessions.loadSession(id);
  } catch (e) {
    return { error: String(e?.message || e).slice(0, 300) };
  }
  const all = Array.isArray(record?.messages) ? record.messages : [];
  const messages = all.slice(-n).map((m) => {
    const raw = typeof m?.content === 'string' ? m.content : JSON.stringify(m?.content ?? '');
    return {
      role: String(m?.role || ''),
      at: Number(m?.at) || 0,
      content: raw.length > DETAIL_CONTENT_MAX ? `${raw.slice(0, DETAIL_CONTENT_MAX)}…（截断，原长 ${raw.length}）` : raw,
      ...(m?.error ? { error: String(m.error).slice(0, 300) } : {}),
      ...(m?.interrupted ? { interrupted: true } : {}),
      ...(m?.kind ? { kind: String(m.kind) } : {})
    };
  });
  const live = liveOf(deps, id);
  const { questions, approvals } = pendingCounts(deps, id);
  return {
    sessionId: id,
    title: typeof record?.title === 'string' ? record.title : '',
    updatedAt: Number(record?.updatedAt) || 0,
    totalMessages: all.length,
    messages,
    live: {
      running: live.running,
      stopping: live.stopping,
      currentTool: live.currentTool,
      startedAt: live.startedAt,
      contentTail: typeof live.content === 'string' ? live.content.slice(-LAST_ANSWER_MAX) : ''
    },
    waitingQuestions: questions.map((q) => ({ callId: q.callId, question: String(q.question || '').slice(0, 600), options: q.options || [] })),
    waitingApprovals: approvals.map((a) => ({ callId: a.callId, tool: a.tool, summary: String(a.summary || '').slice(0, 300) }))
  };
}

/** 等待项汇总（给唤醒批次用）：全应用的挂起提问 / 审批，带会话与所属项目（项目由调用方补） */
export function pendingWaits(deps = {}) {
  const questions = safeList(deps?.askUsers?.listPending).map((q) => ({
    kind: 'question', callId: q.callId, sessionId: q.sessionId ?? null,
    question: String(q.question || '').slice(0, 600), options: q.options || []
  }));
  const approvals = safeList(deps?.permissions?.listPending).map((a) => ({
    kind: 'approval', callId: a.callId, sessionId: a.sessionId ?? null,
    tool: String(a.tool || ''), summary: String(a.summary || '').slice(0, 300)
  }));
  return [...questions, ...approvals];
}
