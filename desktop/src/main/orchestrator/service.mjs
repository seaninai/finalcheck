// Super-Agent（总控）主进程服务：存储 + 状态汇总 + 工具 + 唤醒策略 + IPC 接线。
// 依赖全部注入（不直接 import electron / ipc-agent），可被 node:test 用假依赖直测。
import { randomUUID } from 'node:crypto';
import { createSerializer } from '../async-utils.mjs';
import { createOrchestratorStore, MAX_WAKES_PER_PLAN } from './store.mjs';
import { overview, sessionDetail, liveOf, activeRuntimeSessions } from './state.mjs';
import { createOrchestratorTools } from './tools.mjs';
import { createWakeBatcher, settlementEvent, summarizePlan, composeWakePrompt, normalizeTaskStatus, wakeQuota } from './policy.mjs';

const LABEL = 'Super-Agent 唤醒';

/**
 * @param {object} deps
 * @param {()=>string|Promise<string>} deps.getDataRoot
 * @param {()=>any} deps.getWin
 * @param {object} deps.sessions      sessions.mjs（newSession / loadSession）
 * @param {object} deps.projects      projects.mjs（listProjects）
 * @param {(projectId:string)=>Promise<any[]>} deps.listForProject
 * @param {Map<string, any>} deps.liveRuns
 * @param {{listPending:()=>any[], answer?:Function}} deps.askUsers
 * @param {{listPending:()=>any[], decide:Function}} deps.permissions
 * @param {{list:(sid:string)=>any[]}|null} [deps.bgTasks]
 * @param {(input:{sessionId:string,prompt:string,label?:string})=>Promise<any>} deps.enqueueWake
 * @param {(input:object)=>Promise<any>} [deps.dispatch]
 * @param {(taskId:string)=>Promise<any>} [deps.cancelTask]
 * @param {(run:any)=>any} [deps.readRunState]
 * @param {(...a:any[])=>void} [deps.log]
 */
export async function createOrchestrator(deps = {}) {
  const log = typeof deps.log === 'function' ? deps.log : () => {};
  const store = await createOrchestratorStore({ getDataRoot: deps.getDataRoot });

  const stateDeps = () => ({
    sessions: deps.sessions,
    projects: deps.projects,
    listForProject: deps.listForProject,
    liveRuns: deps.liveRuns,
    askUsers: deps.askUsers,
    permissions: deps.permissions,
    bgTasks: deps.bgTasks || null,
    readRunState: deps.readRunState
  });

  const selfSessionId = () => store.getState().sessionId || null;

  /** 轻量缓存（只查当下活跃的那几条会话，绝不扫全库；已确定非默认标题缓存 10 分钟，避免频繁 loadSession） */
  const sessionMetaCache = new Map();
  const SESSION_META_SHORT_TTL_MS = 30000;
  const SESSION_META_LONG_TTL_MS = 10 * 60_000;
  const isGenericTitle = (title) => !title || title === '新会话' || title === 'New Session';
  async function resolveActiveSessionMeta(sessionId, fallbackProjectId = '') {
    const sid = String(sessionId || '').trim();
    if (!sid) return { title: '', projectId: fallbackProjectId || '' };
    const hit = sessionMetaCache.get(sid);
    const now = nowMs();
    const ttl = hit && !isGenericTitle(hit.title) ? SESSION_META_LONG_TTL_MS : SESSION_META_SHORT_TTL_MS;
    if (hit && now - hit.at < ttl) {
      return { title: hit.title, projectId: hit.projectId || fallbackProjectId || '' };
    }
    let projectId = fallbackProjectId || projectOfSession(sid) || '';
    if (!projectId && typeof deps.projectIdOfSession === 'function') {
      try { projectId = (await deps.projectIdOfSession(sid)) || ''; } catch { /* 忽略 */ }
    }
    let title = '';
    if (typeof deps.sessions?.loadSession === 'function') {
      try {
        const rec = await deps.sessions.loadSession(sid);
        if (typeof rec?.title === 'string' && rec.title.trim()) title = rec.title.trim();
      } catch { /* 忽略 */ }
    }
    sessionMetaCache.set(sid, { title, projectId, at: now });
    if (sessionMetaCache.size > 100) {
      const first = sessionMetaCache.keys().next().value;
      if (first !== undefined) sessionMetaCache.delete(first);
    }
    return { title, projectId };
  }

  /** 给某个 task 补内存里的实时运行状态（不扫磁盘）；仅在任务本身运行/派发中时绑定，防止旧步骤串台 */
  function liveInfoForTask(sDeps, task) {
    if (!task?.sessionId) return null;
    if (task.status !== 'running' && task.status !== 'dispatched') return null;
    const live = liveOf(sDeps, task.sessionId);
    if (!live.running) return null;
    return {
      running: true,
      stopping: live.stopping,
      currentTool: live.currentTool,
      lastTool: live.lastTool,
      toolCount: live.toolCount,
      activityLabel: live.activityLabel,
      startedAt: live.startedAt
    };
  }
  function notifyChanged() {
    void api.payload().then((out) => {
      try { deps.getWin?.()?.webContents?.send('finalcheck:super-agent:changed', out); } catch { /* 窗口未就绪 */ }
    }).catch(() => {});
  }
  function projectOfSession(sessionId) {
    const s = store.getState();
    const hit = s.tasks.find((t) => t.sessionId === sessionId && t.projectId);
    return hit?.projectId ?? null;
  }

  // ---- 工具（只给总控会话） ----
  let tools = null;
  function buildTools() {
    if (tools) return tools;
    tools = createOrchestratorTools({
      store,
      deps: stateDeps(),
      dispatch: async (input) => {
        if (typeof deps.dispatch === 'function') return deps.dispatch(input);
        return { error: '派活通道不可用' };
      },
      cancelTask: async (taskId) => {
        if (typeof deps.cancelTask !== 'function') return null;
        return deps.cancelTask(taskId);
      },
      steerSession: async (sessionId, message) => {
        if (typeof deps.steerSession !== 'function') return { ok: false, error: '中途纠偏通道不可用' };
        return deps.steerSession(sessionId, message);
      },
      stopSession: async (sessionId, reason) => {
        if (typeof deps.stopSession !== 'function') return { ok: false, error: '中止会话通道不可用' };
        return deps.stopSession(sessionId, reason);
      },
      createSession: async (input) => {
        if (typeof deps.createSession !== 'function') return { ok: false, error: '新建会话通道不可用' };
        return deps.createSession(input);
      },
      getSelfSessionId: selfSessionId,
      // 优先用 backend 给的「会话 → 项目」解析（异步）；拿不到就回落到任务记录里的缓存
      projectOfSession: async (sessionId) => {
        if (typeof deps.projectIdOfSession === 'function') {
          try {
            const pid = await deps.projectIdOfSession(sessionId);
            if (pid) return pid;
          } catch { /* 解析失败回落 */ }
        }
        return projectOfSession(sessionId);
      },
      onMutated: notifyChanged
    });
    return tools;
  }

  // ---- 唤醒：debounce 批次 ----
  // 等待类（审批/提问）事件只在「总控派出去、还在跑」的任务会话上才唤醒总控：
  // 普通会话自己的审批/提问走它自己的 UI 提醒，绝不能唤醒总控（审计：一个普通会话 12 分钟叫醒总控 32 次）。
  const notifiedCallIds = new Set();        // 同一 callId 只进批一次
  const notifiedAtBySession = new Map();    // sessionId → 上次为其入队等待类唤醒的时间
  const waitCooldownMs = Number.isFinite(Number(deps.waitWakeCooldownMs))
    ? Math.max(0, Number(deps.waitWakeCooldownMs))
    : 60000;                                // 一个会话的一串审批最多 60s 唤醒一次
  const nowMs = typeof deps.now === 'function' ? deps.now : () => Date.now();

  /** 该会话当前是否有未终态（running / dispatched）的 task → 有才允许把它的审批/提问进唤醒批次 */
  function activeTaskForSession(sessionId) {
    const sid = typeof sessionId === 'string' && sessionId ? sessionId : null;
    if (!sid) return null;
    const state = store.getState();
    return state.tasks.find((t) => t && t.sessionId === sid
      && (t.status === 'running' || t.status === 'dispatched')) || null;
  }

  /** 等待类事件准入：callId 去重 + 同会话冷却（连续多条审批只唤醒一次） */
  function admitWait(sessionId, callId) {
    const cid = String(callId || '');
    if (!cid || notifiedCallIds.has(cid)) return false;
    const key = String(sessionId ?? '');
    const at = nowMs();
    const last = notifiedAtBySession.get(key) || 0;
    notifiedCallIds.add(cid);
    if (notifiedCallIds.size > 500) {
      // 只记最近 500 个 callId「已通知过」，内存不无限涨
      const first = notifiedCallIds.values().next().value;
      if (first !== undefined) notifiedCallIds.delete(first);
    }
    if (at - last < waitCooldownMs) return false; // 冷却中：确认条用户自己看得到，不再唤醒总控
    notifiedAtBySession.set(key, at);
    return true;
  }

  const serializeWake = createSerializer();
  function handleBatch(events = []) {
    return serializeWake(() => handleBatchLocked(events));
  }

  async function handleBatchLocked(events = []) {
    const settings = store.getState();
    if (!settings.enabled || !settings.sessionId) return;
    if (typeof deps.enqueueWake !== 'function') {
      log('[super-agent] 唤醒通道不可用，本批只记收件箱');
      return;
    }
    const planIds = [...new Set(events.filter((e) => e?.planId).map((e) => e.planId))];
    const allowed = [];
    const cappedPlans = new Set();
    const state = store.getState();
    for (const pid of planIds) {
      const plan = state.plans.find((p) => p.id === pid);
      const q = wakeQuota(plan || {}, MAX_WAKES_PER_PLAN);
      if (q.allowed) allowed.push(pid);
      else cappedPlans.add(pid);
    }
    // 计划被 cap 的事件只记账（收件箱已带 capped 标记），不进唤醒 prompt
    const sendable = events.filter((e) => !e?.planId || allowed.includes(e.planId));
    for (const e of events.filter((x) => x?.planId && cappedPlans.has(x.planId))) {
      await store.addInbox(e.planId, { kind: 'capped', taskId: e.taskId || null, sessionId: e.sessionId || null, text: `唤醒次数已到上限（${MAX_WAKES_PER_PLAN}）：${String(e.label || e.taskId || e.callId || '').slice(0, 120)}`, capped: true }).catch(() => {});
    }
    // 同一批里同一会话的等待类事件只留一条（onApproval 侧已有 60s 冷却，这里再兜一层）
    const seenWaitSessions = new Set();
    const waitsKept = sendable.filter((e) => {
      if (e?.type !== 'question' && e?.type !== 'approval') return true;
      const key = String(e.sessionId ?? '') || `call:${e.callId || ''}`;
      if (seenWaitSessions.has(key)) return false;
      seenWaitSessions.add(key);
      return true;
    });
    const pendingWaits = waitsKept.filter((e) => e.type === 'question' || e.type === 'approval');
    const tasks = waitsKept.filter((e) => e.type !== 'question' && e.type !== 'approval');
    if (!pendingWaits.length && !tasks.length) return;
    for (const pid of allowed) {
      // 只给真正进了这批 prompt 的计划记一次唤醒（等待类事件带 planId，同样吃这个配额）
      const plan = state.plans.find((p) => p.id === pid);
      if (plan) await store.updatePlan(pid, { wakeCount: (plan.wakeCount || 0) + 1 }).catch(() => {});
    }
    const prompt = composeWakePrompt(waitsKept);
    try {
      await deps.enqueueWake({ sessionId: settings.sessionId, prompt, label: LABEL });
    } catch (e) {
      log('[super-agent] 唤醒入队失败：' + (e?.message || e));
    }
  }

  const batcher = createWakeBatcher({
    windowMs: Number.isFinite(Number(deps.wakeDebounceMs)) ? Number(deps.wakeDebounceMs) : 1500,
    onFlush: (batch) => { void handleBatch(batch).catch((e) => log('[super-agent] ' + (e?.message || e))); }
  });

  /** 手动 flush（测试/退出时用）：只取一批，不重复触发 onFlush */
  async function flushWakes() {
    const batch = batcher.flush({ silent: true });
    if (batch.length) await handleBatch(batch);
    return batch.length;
  }

  // ---- 任务落定 → 记账 +（可能）进唤醒批次 ----
  async function settleTask(taskId, { status, summary = '' }) {
    const state = store.getState();
    const task = state.tasks.find((t) => t.id === taskId);
    if (!task) return null;
    const st = normalizeTaskStatus(status);
    const patch = { status: st };
    if (summary) patch.resultSummary = String(summary).slice(0, 2000);
    const updated = await store.updateTask(taskId, patch).catch(() => null);
    const after = store.getState();
    const ev = settlementEvent({ task: updated || task, tasks: after.tasks, status: st, summary });
    await store.addInbox(task.planId, {
      kind: ev.inboxKind, taskId: task.id, sessionId: task.sessionId, text: ev.inboxText
    }).catch(() => {});
    if (ev.wake) {
      const plan = after.plans.find((p) => p.id === task.planId);
      batcher.push({
        type: 'task', taskId: task.id, planId: task.planId, sessionId: task.sessionId,
        label: task.label, status: st, summary: summary.slice(0, 400),
        ...(ev.reason === 'plan-all-terminal' && plan ? { planTitle: plan.title } : {})
      });
    }
    notifyChanged();
    return { task: updated || task, event: ev };
  }

  const api = {
    store,
    /** 总控自己的会话 id 是否就是它 */
    isOrchestratorSession(sessionId) {
      const sid = selfSessionId();
      return !!sid && typeof sessionId === 'string' && sessionId === sid;
    },
    /** 只有总控会话拿到工具；其它会话返回 null */
    toolsFor(sessionId) {
      if (!api.isOrchestratorSession(sessionId)) return null;
      const { schemas, handlers } = buildTools();
      return { schemas, handlers };
    },
    flushWakes,
    wakeBatchSize: () => batcher.size(),
    overview: () => overview(stateDeps()),
    sessionDetail: (sessionId, lastN) => sessionDetail(stateDeps(), sessionId, lastN),

    /** 前台回合结束回调：只认本服务派出去、且没有持久任务 runId 的任务（有 runId 的走 onDurableFinished） */
    async onRunSettled(sessionId, outcome) {
      try {
        const state = store.getState();
        const mine = state.tasks.filter((t) => t.sessionId === sessionId
          && !t.runId && (t.status === 'running' || t.status === 'dispatched'));
        if (!mine.length) return; // 普通会话：不关心
        const status = outcome === 'ok' ? 'done' : outcome === 'stopped' ? 'cancelled' : 'failed';
        for (const t of mine) await settleTask(t.id, { status });
      } catch (e) { log('[super-agent] onRunSettled 失败：' + (e?.message || e)); }
    },

    /** executeDurable 的 finally 回调：row.kind==='long' 且有 task 对应 row.id → 落定 */
    async onDurableFinished(row, status, errorText, finished = null) {
      try {
        if (!row || !(row.kind === 'long' || row.kind === 'long-plan' || row.kind === 'orchestrator-task')) return;
        const state = store.getState();
        const task = state.tasks.find((t) => t.runId === row.id);
        if (!task) return;
        const st = status === 'completed' ? 'done' : status === 'needs-review' ? 'needs-review' : status === 'cancelled' ? 'cancelled' : 'needs-review';
        const answer = finished?.result?.answer;
        const summary = (typeof answer === 'string' && answer.trim()
          ? answer.trim()
          : String(errorText || '任务没有正常跑完')).slice(0, 2000);
        await settleTask(task.id, { status: st, summary });
      } catch (e) { log('[super-agent] onDurableFinished 失败：' + (e?.message || e)); }
    },

    /** 有人提问 → 等回答事件进唤醒批次（只有总控派出去、还在跑的任务才进） */
    onAskUser(payload) {
      try {
        if (!payload?.callId) return;
        const task = activeTaskForSession(payload.sessionId);
        if (!task) return; // 普通会话自己的提问：走它自己的 UI 提醒，不唤醒总控
        if (!admitWait(payload.sessionId, payload.callId)) return;
        batcher.push({
          type: 'question', callId: payload.callId, sessionId: payload.sessionId ?? null,
          planId: task.planId || null, taskId: task.id,
          question: String(payload.question || '').slice(0, 600)
        });
        notifyChanged();
      } catch (e) { log('[super-agent] onAskUser 失败：' + (e?.message || e)); }
    },

    /** 有人要审批 → 等审批事件进唤醒批次（只有总控派出去、还在跑的任务才进） */
    onApproval(payload) {
      try {
        if (!payload?.callId) return;
        const task = activeTaskForSession(payload.sessionId);
        if (!task) return; // 普通会话自己的审批：走它自己的 UI 提醒，绝不能再唤醒总控
        if (!admitWait(payload.sessionId, payload.callId)) return;
        batcher.push({
          type: 'approval', callId: payload.callId, sessionId: payload.sessionId ?? null,
          planId: task.planId || null, taskId: task.id,
          tool: String(payload.tool || ''), summary: String(payload.summary || '').slice(0, 300)
        });
        notifyChanged();
      } catch (e) { log('[super-agent] onApproval 失败：' + (e?.message || e)); }
    },

    /** 给前端的 get/set 返回形状 */
    async payload() {
      const s = store.getState();
      return {
        enabled: s.enabled,
        name: s.name,
        avatarPath: s.avatarPath,
        avatarDataUrl: await store.getAvatarDataUrl(),
        sessionId: s.sessionId
      };
    },

    async setSettings(patch = {}) {
      const cur = store.getState();
      if (patch?.enabled === true && !cur.sessionId) {
        // 首次启用：建一个普通会话当总控会话（写进当前项目；不搞复杂）
        try {
          const created = await deps.sessions.newSession(cur.name || 'Super-Agent');
          if (created?.id) await store.patchSettings({ sessionId: String(created.id) });
        } catch (e) { log('[super-agent] 建总控会话失败：' + (e?.message || e)); }
      }
      const next = {};
      if (typeof patch?.enabled === 'boolean') next.enabled = patch.enabled;
      if (typeof patch?.name === 'string' && patch.name.trim()) next.name = patch.name.trim();
      if (Object.keys(next).length) await store.patchSettings(next);
      if (typeof patch?.avatarDataUrl === 'string' && patch.avatarDataUrl.trim()) {
        await store.saveAvatar(patch.avatarDataUrl.trim());
      }
      const out = await api.payload();
      try { deps.getWin?.()?.webContents?.send('finalcheck:super-agent:changed', out); } catch { /* 窗口未就绪 */ }
      return out;
    },

    async open() {
      let s = store.getState();
      if (!s.sessionId) {
        try {
          const created = await deps.sessions.newSession(s.name || 'Super-Agent');
          if (created?.id) await store.patchSettings({ sessionId: String(created.id) });
        } catch (e) { log('[super-agent] 建总控会话失败：' + (e?.message || e)); }
      }
      s = store.getState();
      if (s.enabled !== true) {
        await store.patchSettings({ enabled: true });
        try { deps.getWin?.()?.webContents?.send('finalcheck:super-agent:changed', await api.payload()); } catch { /* 窗口未就绪 */ }
      }
      return { sessionId: store.getState().sessionId };
    },

    async dashboard() {
      const s = store.getState();
      // 0.42.2：不再扫全部会话（overview 要逐个项目开 SQLite 列会话，13 个工作区 × 几十个会话 每 5 秒扫一次 → 切会话卡死）。
      // 看板只显示派出去的任务（plans/tasks），只需要项目名 + 排班项目 id，都是内存/小文件。
      let projectList = [];
      try { projectList = (await deps.projects?.listProjects?.()) || []; } catch { projectList = []; }
      const sDeps = stateDeps();
      const ownSid = s.sessionId || '';
      const rawLive = activeRuntimeSessions(sDeps, { excludeSessionId: ownSid });
      const liveSessions = [];
      for (const item of rawLive) {
        const meta = await resolveActiveSessionMeta(item.sessionId);
        const fallbackTitle = item.userMessage
          ? item.userMessage.replace(/\s+/g, ' ').trim().slice(0, 48)
          : '';
        liveSessions.push({
          ...item,
          projectId: meta.projectId || '',
          title: meta.title || fallbackTitle || item.sessionId
        });
      }
      const projects = projectList.filter((p) => p && typeof p.id === 'string').map((p) => ({
        projectId: p.id,
        project: typeof p.name === 'string' && p.name ? p.name : String(p.path || p.id),
        path: typeof p.path === 'string' ? p.path : '',
        sessions: [],
        tasks: s.tasks.filter((t) => t.projectId === p.id).map((t) => ({
          id: t.id, planId: t.planId, sessionId: t.sessionId, label: t.label,
          status: t.status, resultSummary: t.resultSummary, updatedAt: t.updatedAt,
          live: liveInfoForTask(sDeps, t)
        })),
        projectState: s.projects[p.id] || { state: 'idle', note: '', at: 0 }
      }));
      let superAgentProjectId = '';
      if (ownSid && typeof deps.projectIdOfSession === 'function') {
        try { superAgentProjectId = (await deps.projectIdOfSession(ownSid)) || ''; } catch { superAgentProjectId = ''; }
      }
      const plans = s.plans.map((p) => ({
        ...p,
        tasks: s.tasks.filter((t) => t.planId === p.id).map((t) => ({
          id: t.id, planId: t.planId, sessionId: t.sessionId, projectId: t.projectId,
          label: t.label, status: t.status, summary: t.summary, resultSummary: t.resultSummary,
          updatedAt: t.updatedAt,
          live: liveInfoForTask(sDeps, t)
        })),
        inbox: s.inbox.filter((e) => e.planId === p.id).slice(-50)
      }));
      return {
        settings: { enabled: s.enabled, name: s.name, avatarDataUrl: await store.getAvatarDataUrl() },
        at: Date.now(),
        projects,
        superAgentProjectId,
        liveSessions,
        // 扁平版（前端要按项目分组时可用）：plans 里的 tasks 带 projectId / sessionId
        plans
      };
    },

    /**
     * 0.42.1：「批准继续」——把这个计划里 needs-review 的任务重新派给原会话继续干。
     * 不做权限决定，只是重新发起一个回合（和 dispatch_task 同一条持久任务链路）。
     */
    async approveTask(planId) {
      const pid = String(planId || '').trim();
      if (!pid) return { ok: false, error: '缺少 planId' };
      const state = store.getState();
      const tasks = state.tasks.filter((t) => t && t.planId === pid && t.status === 'needs-review');
      if (!tasks.length) return { ok: false, error: '这个计划里没有待批准的任务' };
      if (typeof deps.dispatch !== 'function') return { ok: false, error: '派活通道不可用' };
      let count = 0;
      for (const t of tasks) {
        if (!t.sessionId) continue;
        const prompt = `用户已批准继续。先核对当前进度（会话历史与当前文件状态），再执行未完成的步骤；避免重复有副作用的操作。\n原任务：${String(t.prompt || '').slice(0, 6000)}`;
        const prevRunId = t.runId ?? null;
        const prevSummary = t.resultSummary || '';
        const preRunId = 'long-' + randomUUID();
        try {
          // 先落库 preRunId，再入队派活，避免任务极快结束触发 onDurableFinished 时查不到 runId 导致终态丢失
          await store.updateTask(t.id, { status: 'dispatched', runId: preRunId, resultSummary: '' }).catch(() => {});
          const sent = await deps.dispatch({ id: preRunId, sessionId: t.sessionId, prompt, label: t.label, planId: pid, taskId: t.id });
          const actualRunId = sent?.id ?? sent?.row?.id ?? sent?.item?.id ?? preRunId;
          if (actualRunId && actualRunId !== preRunId) {
            const cur = store.getState().tasks.find((x) => x.id === t.id);
            if (cur && cur.status === 'dispatched') {
              await store.updateTask(t.id, { runId: actualRunId }).catch(() => {});
            }
          }
          count += 1;
        } catch (e) {
          await store.updateTask(t.id, { status: 'needs-review', runId: prevRunId, resultSummary: prevSummary }).catch(() => {});
          log('[super-agent] approveTask 派活失败：' + (e?.message || e));
        }
      }
      if (!count) return { ok: false, error: '重新派活失败（通道不可用或会话不存在）' };
      await store.addInbox(pid, { kind: 'approve', text: `用户重新派发核对：${count} 个待核对任务已重新派发`, at: nowMs() }).catch(() => {});
      notifyChanged();
      return { ok: true, planId: pid, count };
    },

    /**
     * 0.42.3：「标为完成」——把该计划里 needs-review 的任务直接结案为 done（不再重跑）；
     * 若全部任务都已到终态且至少一个 done，顺带把计划标为 done。
     */
    async completePlan(planId) {
      const pid = String(planId || '').trim();
      if (!pid) return { ok: false, error: '缺少 planId' };
      const state = store.getState();
      const plan = state.plans.find((p) => p && p.id === pid);
      if (!plan) return { ok: false, error: '没有这个计划' };
      const tasks = state.tasks.filter((t) => t && t.planId === pid && t.status === 'needs-review');
      if (!tasks.length) return { ok: false, error: '这个计划里没有待核对的任务' };
      for (const t of tasks) {
        await store.updateTask(t.id, {
          status: 'done',
          ...(t.resultSummary ? {} : { resultSummary: '已人工确认完成' })
        }).catch(() => {});
      }
      const after = store.getState();
      const sum = summarizePlan(after.tasks, pid);
      if (sum.allTerminal && sum.counts.done > 0 && plan.status === 'active') {
        await store.updatePlan(pid, { status: 'done' }).catch(() => {});
      }
      await store.addInbox(pid, { kind: 'done', text: `用户确认完成：${tasks.length} 个待核对任务已结案`, at: nowMs() }).catch(() => {});
      notifyChanged();
      return { ok: true, planId: pid, count: tasks.length };
    },

    registerIpc(ipcMain) {
      if (!ipcMain?.handle) return;
      ipcMain.handle('finalcheck:super-agent:get', () => api.payload());
      ipcMain.handle('finalcheck:super-agent:set', (_e, patch = {}) => api.setSettings(patch || {}));
      ipcMain.handle('finalcheck:super-agent:open', () => api.open());
      ipcMain.handle('finalcheck:super-agent:dashboard', () => api.dashboard());
      ipcMain.handle('finalcheck:super-agent:approve', (_e, planId) => api.approveTask(planId));
      ipcMain.handle('finalcheck:super-agent:complete', (_e, planId) => api.completePlan(planId));
    },

    /** 测试/诊断用：计划终态汇总 */
    planSummary: (planId) => summarizePlan(store.getState().tasks, planId)
  };

  return api;
}
