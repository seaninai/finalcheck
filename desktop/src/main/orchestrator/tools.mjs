// Super-Agent 专属工具：只给总控会话（toolsFor 判断）。
// schema 形状照 agent-service 的 TOOLS_SCHEMA：{ type:'function', function:{ name, description, parameters } }。
// handlers 直接挂到 createAgentTools 的返回对象上（ipc-agent 里 Object.assign）。
import { overview, sessionDetail, liveOf } from './state.mjs';
import { MAX_TASKS_PER_PLAN, MAX_INBOX_PER_PLAN } from './store.mjs';

export const ORCHESTRATOR_TOOL_NAMES = [
  'session_overview', 'session_detail', 'plan_create', 'plan_status', 'finish_plan',
  'dispatch_task', 'cancel_task', 'resolve_task', 'answer_question', 'decide_approval', 'set_project_state',
  'steer_session', 'stop_session', 'create_session'
];

const DECISIONS = ['allowed-once', 'always-session', 'rejected'];

export const TOOL_SCHEMAS = [
  {
    type: 'function',
    function: {
      name: 'session_overview',
      description: '列出所有项目的每个会话当前状态（是否在跑、在用什么工具、挂起的提问/审批数、后台任务数）。传 projectId 只看一个项目。',
      parameters: {
        type: 'object',
        properties: { projectId: { type: 'string', description: '可选：只看这个项目' } }
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'session_detail',
      description: '读某个会话最近的若干条消息（正文截断 1500 字，不含 trace）和它的运行中状态、挂起的提问/审批。',
      parameters: {
        type: 'object',
        properties: {
          sessionId: { type: 'string', description: '会话 id' },
          lastN: { type: 'number', description: '可选：最近几条消息，默认 10，上限 20' }
        },
        required: ['sessionId']
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'plan_create',
      description: '新建一个计划（一组要派给各会话的任务的总目标）。返回 planId。',
      parameters: {
        type: 'object',
        properties: {
          title: { type: 'string', description: '计划标题（一句话）' },
          goal: { type: 'string', description: '计划目标与验收口径' }
        },
        required: ['title', 'goal']
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'plan_status',
      description: '查计划进度：每个计划的任务（含状态/摘要）与最近收件箱记录。不传 planId 返回全部计划。',
      parameters: {
        type: 'object',
        properties: { planId: { type: 'string', description: '可选：只看这个计划' } }
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'finish_plan',
      description: '把一个计划标为完成并写下总结（只在任务都已处理或明确放弃时调用）。',
      parameters: {
        type: 'object',
        properties: {
          planId: { type: 'string' },
          summary: { type: 'string', description: '给人看的结论摘要' }
        },
        required: ['planId', 'summary']
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'dispatch_task',
      description: '把一个任务派给某个会话（走持久任务队列，由那个会话自己去执行）。不要派给总控自己这个会话。一个计划最多 20 个任务。',
      parameters: {
        type: 'object',
        properties: {
          planId: { type: 'string', description: '所属计划 id' },
          sessionId: { type: 'string', description: '执行任务的会话 id（不能是总控自己的会话）' },
          prompt: { type: 'string', description: '交给那个会话的完整任务说明（自足：背景 + 要做什么 + 验收口径）' },
          label: { type: 'string', description: '可选：任务短名（列表/唤醒批次里显示）' }
        },
        required: ['planId', 'sessionId', 'prompt']
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'cancel_task',
      description: '取消一个已派出的任务（同时取消它对应的持久任务排队/运行）。',
      parameters: {
        type: 'object',
        properties: { taskId: { type: 'string' } },
        required: ['taskId']
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'resolve_task',
      description: '把一个待核对（needs-review）或进行中的任务显式结案（例如用 session_detail 核实产物已齐全后标为 done，或确认无法完成标为 failed / cancelled）。',
      parameters: {
        type: 'object',
        properties: {
          taskId: { type: 'string', description: '任务 id' },
          status: { type: 'string', enum: ['done', 'failed', 'cancelled'], description: '结案状态' },
          summary: { type: 'string', description: '可选：简短核验说明' }
        },
        required: ['taskId', 'status']
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'answer_question',
      description: '把一个挂起的 ask_user 提问用用户明确说出的答案回答。绝不替用户编答案——只能转述用户的原话。',
      parameters: {
        type: 'object',
        properties: {
          callId: { type: 'string', description: '提问的 callId（来自 session_overview / 唤醒事件）' },
          answer: { type: 'string', description: '用户明确说出的话（原意转述）' }
        },
        required: ['callId', 'answer']
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'decide_approval',
      description: '把一个挂起的审批条按用户明确说出的决定回填。绝不替用户做权限决定：用户没说就留给人。',
      parameters: {
        type: 'object',
        properties: {
          callId: { type: 'string', description: '审批的 callId' },
          decision: { type: 'string', enum: DECISIONS, description: 'allowed-once | always-session | rejected' }
        },
        required: ['callId', 'decision']
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'set_project_state',
      description: '给某个项目打一个状态标签（给用户看的看板口径）。',
      parameters: {
        type: 'object',
        properties: {
          projectId: { type: 'string' },
          state: { type: 'string', enum: ['idle', 'working', 'waiting', 'done', 'blocked'] },
          note: { type: 'string', description: '可选：一句话说明' }
        },
        required: ['projectId', 'state']
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'steer_session',
      description: '向正在运行中的目标会话注入中途纠偏指令（不中断进程、不丢失上下文，走与聊天栏 Steer 相同的通道）。目标会话未在运行时请改用 dispatch_task。禁止对总控自己调用。',
      parameters: {
        type: 'object',
        properties: {
          sessionId: { type: 'string', description: '正在运行中的目标会话 id（不能是总控自己的会话）' },
          message: { type: 'string', description: '中途纠偏指令（非空，上限 4000 字）' }
        },
        required: ['sessionId', 'message']
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'stop_session',
      description: '强行中止某个运行中会话的当前轮次（释放运行占位，让该会话队列里排队的下一个任务自动接棒）。严禁未经用户明确同意擅自调用；禁止对总控自己调用。',
      parameters: {
        type: 'object',
        properties: {
          sessionId: { type: 'string', description: '正在运行中的目标会话 id（不能是总控自己的会话）' },
          reason: { type: 'string', description: '可选：中止原因说明' }
        },
        required: ['sessionId']
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'create_session',
      description: '在指定工作区新开一个干净会话，用于多路并行派活（返回新 sessionId，可紧接着配合 dispatch_task 使用）。',
      parameters: {
        type: 'object',
        properties: {
          projectId: { type: 'string', description: '目标工作区（项目）id' },
          title: { type: 'string', description: '可选：新会话标题（默认「新会话」，上限 60 字）' }
        },
        required: ['projectId']
      }
    }
  }
];

const err = (message) => ({ ok: false, error: message });

/**
 * @param {object} o
 * @param {object} o.store          createOrchestratorStore() 的返回
 * @param {object} o.deps           state.mjs 需要的依赖
 * @param {(input:{sessionId:string, prompt:string, label?:string, planId:string, taskId:string, projectId?:string|null}) => Promise<any>} o.dispatch
 * @param {(taskId:string) => Promise<any>} o.cancelTask
 * @param {() => (string|null)} o.getSelfSessionId  总控自己的会话 id（禁止派给自己）
 * @param {(projectId:string) => (string|null)} [o.projectOfSession]  会话 → 项目 id（dashboard 归类用）
 */
export function createOrchestratorTools({ store, deps, dispatch, cancelTask, steerSession = null, stopSession = null, createSession = null, getSelfSessionId, projectOfSession = null, onMutated = null }) {
  const notify = () => { try { onMutated?.(); } catch { /* 通知失败不影响工具返回 */ } };
  const handlers = {
    async session_overview(args = {}) {
      const pid = typeof args?.projectId === 'string' && args.projectId.trim() ? args.projectId.trim() : null;
      const rows = await overview(deps);
      return pid ? rows.filter((r) => r.projectId === pid) : rows;
    },

    async session_detail(args = {}) {
      if (!args?.sessionId) return err('缺少 sessionId');
      return sessionDetail(deps, String(args.sessionId), args?.lastN);
    },

    async plan_create(args = {}) {
      const title = String(args?.title || '').trim();
      const goal = String(args?.goal || '').trim();
      if (!title) return err('缺少 title');
      if (!goal) return err('缺少 goal');
      const plan = await store.createPlan({ title, goal });
      notify();
      return { ok: true, planId: plan.id, plan };
    },

    async plan_status(args = {}) {
      const state = store.getState();
      const planId = typeof args?.planId === 'string' && args.planId.trim() ? args.planId.trim() : null;
      const plans = (planId ? state.plans.filter((p) => p.id === planId) : state.plans).map((p) => ({
        ...p,
        tasks: state.tasks.filter((t) => t.planId === p.id).map((t) => ({
          id: t.id, sessionId: t.sessionId, projectId: t.projectId, label: t.label,
          status: t.status, summary: t.summary, resultSummary: t.resultSummary, updatedAt: t.updatedAt
        })),
        inbox: state.inbox.filter((e) => e.planId === p.id)
          .slice(-MAX_INBOX_PER_PLAN).slice(-30)
      }));
      if (planId && !plans.length) return err('没有这个计划：' + planId);
      return { ok: true, plans };
    },

    async finish_plan(args = {}) {
      const planId = String(args?.planId || '').trim();
      if (!planId) return err('缺少 planId');
      const summary = String(args?.summary || '').trim();
      try {
        // 计划完结时，把其下仍滞留在 needs-review 的步骤一并闭环，避免右栏继续卡在「待核对」
        const before = store.getState();
        const staleReviews = before.tasks.filter((t) => t && t.planId === planId && t.status === 'needs-review');
        for (const t of staleReviews) {
          await store.updateTask(t.id, { status: 'done', ...(t.resultSummary ? {} : summary ? { resultSummary: summary } : {}) }).catch(() => {});
        }
        const plan = await store.updatePlan(planId, { status: 'done', summary });
        await store.prunePlans(20);
        notify();
        return { ok: true, planId: plan.id, status: plan.status, summary: plan.summary };
      } catch (e) { return err(String(e?.message || e)); }
    },

    async dispatch_task(args = {}) {
      const planId = String(args?.planId || '').trim();
      const sessionId = String(args?.sessionId || '').trim();
      const prompt = String(args?.prompt || '').trim();
      if (!planId) return err('缺少 planId');
      if (!sessionId) return err('缺少 sessionId');
      if (!prompt) return err('缺少 prompt');
      if (prompt.length > 8000) return err(`prompt 过长（上限 8000 字，当前 ${prompt.length}）`);
      const self = typeof getSelfSessionId === 'function' ? getSelfSessionId() : null;
      if (self && sessionId === String(self)) return err('不要把任务派给总控自己这个会话：总控只负责分派与汇总');
      const state = store.getState();
      if (!state.plans.some((p) => p.id === planId)) return err('没有这个计划：' + planId);
      const plan = state.plans.find((p) => p.id === planId);
      if (plan.status !== 'active') return err('这个计划已经结束了，请先新建计划');
      const count = state.tasks.filter((t) => t.planId === planId).length;
      if (count >= MAX_TASKS_PER_PLAN) return err(`一个计划最多 ${MAX_TASKS_PER_PLAN} 个任务（当前 ${count}）`);
      if (typeof dispatch !== 'function') return err('派活通道不可用');
      let task = null;
      let projectId = null;
      try {
        if (typeof projectOfSession === 'function') projectId = (await Promise.resolve(projectOfSession(sessionId))) ?? null;
        task = await store.addTask(planId, {
          sessionId, prompt, label: String(args?.label || '').trim() || prompt.slice(0, 60),
          projectId: typeof projectId === 'string' ? projectId : null,
          status: 'dispatched'
        });
      } catch (e) { return err(String(e?.message || e)); }
      let sent = null;
      try {
        sent = await dispatch({
          sessionId, prompt, label: task.label, planId, taskId: task.id, projectId: task.projectId
        });
      } catch (e) {
        await store.updateTask(task.id, { status: 'failed', resultSummary: '派活失败：' + String(e?.message || e).slice(0, 300) }).catch(() => {});
        return { ok: false, taskId: task.id, error: '派活失败：' + String(e?.message || e) };
      }
      const runId = sent?.item?.id ?? sent?.id ?? sent?.row?.id ?? null;
      const updated = await store.updateTask(task.id, { runId, status: 'dispatched' }).catch(() => task);
      notify();
      return { ok: true, taskId: task.id, planId, sessionId, runId: updated?.runId ?? runId };
    },

    async cancel_task(args = {}) {
      const taskId = String(args?.taskId || '').trim();
      if (!taskId) return err('缺少 taskId');
      const state = store.getState();
      const task = state.tasks.find((t) => t.id === taskId);
      if (!task) return err('没有这个任务：' + taskId);
      if (['done', 'failed', 'needs-review', 'cancelled'].includes(task.status)) return err('这个任务已经结束了');
      let r = null;
      try { r = typeof cancelTask === 'function' ? await cancelTask(taskId) : null; }
      catch (e) { return err(String(e?.message || e)); }
      const updated = await store.updateTask(taskId, { status: 'cancelled' }).catch(() => task);
      notify();
      return { ok: true, taskId, status: updated?.status || 'cancelled', ...(r ? { cancelled: r } : {}) };
    },

    async resolve_task(args = {}) {
      const taskId = String(args?.taskId || '').trim();
      const status = String(args?.status || '').trim();
      if (!taskId) return err('缺少 taskId');
      if (!['done', 'failed', 'cancelled'].includes(status)) return err('status 只能是 done / failed / cancelled');
      const state = store.getState();
      const task = state.tasks.find((t) => t.id === taskId);
      if (!task) return err('没有这个任务：' + taskId);
      const summary = String(args?.summary || '').trim();
      const patch = { status, ...(summary ? { resultSummary: summary } : {}) };
      const updated = await store.updateTask(taskId, patch).catch(() => task);
      notify();
      return { ok: true, taskId, status: updated?.status || status, summary: updated?.resultSummary || summary };
    },

    async answer_question(args = {}) {
      const callId = String(args?.callId || '').trim();
      const answer = String(args?.answer || '').trim();
      if (!callId) return err('缺少 callId');
      if (!answer) return err('缺少 answer（只能是用户明确说出的话）');
      if (typeof deps?.askUsers?.answer !== 'function') return err('提问台账不可用');
      let r = null;
      try { r = deps.askUsers.answer({ callId, answer }); }
      catch (e) { return err(String(e?.message || e)); }
      if (!r || r.ok === false) return err(String(r?.error || '回答失败（该提问可能已失效）'));
      notify();
      return { ok: true, callId, answer: r.answer ?? answer };
    },

    async decide_approval(args = {}) {
      const callId = String(args?.callId || '').trim();
      const decision = String(args?.decision || '').trim();
      if (!callId) return err('缺少 callId');
      if (!DECISIONS.includes(decision)) return err('decision 只能是 allowed-once / always-session / rejected');
      if (typeof deps?.permissions?.decide !== 'function') return err('审批台账不可用');
      let delivered = false;
      try { delivered = deps.permissions.decide(callId, decision) === true; }
      catch (e) { return err(String(e?.message || e)); }
      if (!delivered) return err('审批条已失效或已被处理（callId 不在台账里）');
      notify();
      return { ok: true, callId, decision };
    },

    async set_project_state(args = {}) {
      const projectId = String(args?.projectId || '').trim();
      if (!projectId) return err('缺少 projectId');
      try {
        const saved = await store.setProjectState(projectId, String(args?.state || 'idle'), String(args?.note || ''));
        notify();
        return { ok: true, projectId, ...saved };
      } catch (e) { return err(String(e?.message || e)); }
    },

    async steer_session(args = {}) {
      const sessionId = String(args?.sessionId || '').trim();
      const message = String(args?.message || '').trim();
      if (!sessionId) return err('缺少 sessionId');
      if (!message) return err('缺少 message');
      if (message.length > 4000) return err(`message 过长（上限 4000 字，当前 ${message.length}）`);
      const self = typeof getSelfSessionId === 'function' ? getSelfSessionId() : null;
      if (self && sessionId === String(self)) return err('不要对总控自己这个会话调用 steer_session');
      const live = liveOf(deps, sessionId);
      if (!live.running) {
        if (typeof deps?.sessions?.loadSession === 'function') {
          try {
            const rec = await deps.sessions.loadSession(sessionId);
            if (!rec) return err('会话不存在：' + sessionId);
          } catch (e) {
            return err('会话不存在或不可用：' + String(e?.message || e));
          }
        }
        return {
          ok: false,
          error: '目标会话当前未在运行，无法中途纠偏',
          hint: '请改用 dispatch_task 向该会话派发新任务。'
        };
      }
      if (typeof steerSession !== 'function') return err('中途纠偏通道不可用');
      let r = null;
      try { r = await steerSession(sessionId, message); }
      catch (e) { return err(String(e?.message || e)); }
      if (!r || r.ok === false || r.error) {
        if (r?.code === 'NOT_RUNNING') {
          return {
            ok: false,
            error: String(r.error || '目标会话当前未在运行，无法中途纠偏'),
            hint: '请改用 dispatch_task 向该会话派发新任务。'
          };
        }
        return err(String(r?.error || '中途纠偏失败'));
      }
      notify();
      return { ok: true, sessionId, queued: Number(r.queued) || 1 };
    },

    async stop_session(args = {}) {
      const sessionId = String(args?.sessionId || '').trim();
      if (!sessionId) return err('缺少 sessionId');
      const self = typeof getSelfSessionId === 'function' ? getSelfSessionId() : null;
      if (self && sessionId === String(self)) return err('不要对总控自己这个会话调用 stop_session');
      const live = liveOf(deps, sessionId);
      if (!live.running) {
        return {
          ok: false,
          error: '目标会话当前未在运行，无需中止',
          hint: '会话已处于空闲状态，如需继续执行任务请改用 dispatch_task。'
        };
      }
      if (typeof stopSession !== 'function') return err('中止会话通道不可用');
      const reason = String(args?.reason || '').trim().slice(0, 300);
      let r = null;
      try { r = await stopSession(sessionId, reason); }
      catch (e) { return err(String(e?.message || e)); }
      if (!r || r.ok === false || r.error) {
        if (r?.code === 'NOT_RUNNING') {
          return {
            ok: false,
            error: String(r.error || '目标会话当前未在运行，无需中止'),
            hint: '会话已处于空闲状态，如需继续执行任务请改用 dispatch_task。'
          };
        }
        return err(String(r?.error || '中止会话失败'));
      }
      notify();
      return { ok: true, sessionId, stopped: true, ...(reason ? { reason } : {}) };
    },

    async create_session(args = {}) {
      const projectId = String(args?.projectId || '').trim();
      if (!projectId) return err('缺少 projectId');
      let knownProjects = [];
      if (typeof deps?.projects?.listProjects === 'function') {
        try { knownProjects = (await deps.projects.listProjects()) || []; } catch { knownProjects = []; }
      }
      const project = knownProjects.find((p) => p && p.id === projectId);
      if (!project) return err('未知工作区：' + projectId);
      const rawTitle = typeof args?.title === 'string' ? args.title.trim() : '';
      const title = (rawTitle || '新会话').slice(0, 60);
      if (typeof createSession !== 'function') return err('新建会话通道不可用');
      let created = null;
      try { created = await createSession({ projectId, title, project }); }
      catch (e) { return err('新建会话失败：' + String(e?.message || e)); }
      if (!created || created.ok === false || !created.sessionId) {
        return err(String(created?.error || '新建会话失败'));
      }
      notify();
      return {
        ok: true,
        projectId: String(created.projectId || projectId),
        sessionId: String(created.sessionId),
        title: String(created.title || title)
      };
    }
  };

  return { schemas: TOOL_SCHEMAS, handlers, names: ORCHESTRATOR_TOOL_NAMES };
}
