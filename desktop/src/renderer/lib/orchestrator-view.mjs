// 0.42.0 Super-Agent（总控）看板的纯逻辑：无 React、无 DOM、无副作用，便于单测。
//
// 数据来自主进程的 window.finalcheck.superAgent.dashboard()：
//   { settings:{enabled,name,avatarDataUrl}, at:number,
//     projects:[ { projectId, project, path, state:{state,note,updatedAt},
//                  sessions:[ { id,title,updatedAt,turns,unread,archived,running,stopping,
//                               waitingQuestions,waitingApprovals,bgRunning,currentTool,lastAnswer:{at,text}|null } ] } ],
//     plans:[ { id,title,goal,status,createdAt,tasks:[ {id,sessionId,projectId,label,prompt,status,resultSummary,updatedAt} ] } ] }
//
// 这里输出的文案都是**中文原文**（i18n 的 key）：渲染层统一用 t(x) 包一层（中文原样返回、英文查词典），
// 与 RightRail.jsx 里 t(railTabLabel(tab)) 的用法一致。

import { timelineEntries } from './process-events.mjs';
import { t } from '../i18n/core.mjs';

/** 会话状态判定用到的中文文案（i18n key） */
export const SESSION_STATUS_LABEL = Object.freeze({
  running: '在跑',
  stopping: '停止中',
  question: '等待回答',
  approval: '等待审批',
  idle: '空闲'
});

export const PROJECT_STATE_LABEL = Object.freeze({
  idle: '空闲',
  working: '在工作',
  waiting: '等待中',
  done: '已完成',
  blocked: '受阻'
});

export const PLAN_STATUS_LABEL = Object.freeze({
  active: '进行中',
  done: '已完成',
  dropped: '已放弃'
});

export const TASK_STATUS_LABEL = Object.freeze({
  pending: '待办',
  running: '进行中',
  done: '已完成',
  'needs-review': '待复核',
  failed: '失败',
  cancelled: '已取消'
});

// 看板 / 开关块的界面文案（中文原文 = i18n key）。
// 放在这里而不是 JSX 里的 t('中文') 字面量：
//   · i18n 闸门扫的是渲染层源码里 t('字面量') 的中文 key；这里的文案是「动态 key」，
//     和上面的状态表同一条路子（英文词典没收录时 t() 自动回退中文原文，不会渲染成空白）。
//   · 渲染层统一写 t(SA_TEXT.xxx) / t(SA_TEXT.xxx, { n }) 即居中英。
export const SA_TEXT = Object.freeze({
  // 看板头部
  title: 'Super-Agent',
  enabled: '已开启',
  disabled: '已关闭',
  counts: '在跑 {r} · 等待 {w} / 共 {n}',
  dashboardUnavailable: '浏览器直开不可用：Super-Agent 需要 Electron 里的主进程。',
  dashboardLoadFailed: '读取看板失败：{msg}',
  dashboardFoot: '每 5 秒自动刷新；主进程有变更时立即刷新。',
  // 会话行
  unread: '有未读',
  askChip: '等回答 {n}',
  askChipTitle: '有 {n} 个问题等你回答',
  approvalChip: '等审批 {n}',
  approvalChipTitle: '有 {n} 个操作等你审批',
  bgChip: '后台 {n}',
  bgChipTitle: '后台任务 / 子代理在跑',
  archived: '已归档',
  // 空态
  noSessions: '现在没有会话。',
  noSessionsHint: '在任一会话里跟 Super-Agent 说一句，它派出去的任务会出现在这里。',
  projectNoSessions: '这个项目没有会话',
  plansTitle: '计划',
  planCount: '{n} 个',
  noPlans: '还没有计划',
  noTasks: '还没有任务',
  // 0.42.1 独立页面（整页，不再是右栏 tab）
  back: '返回会话',
  workspaces: '统管 {n} 个工作区',
  autoWatch: '自动监听',
  progressTitle: '任务进度',
  tabActive: '活跃',
  tabAll: '全部会话',
  groupApproval: '待审批',
  groupReview: '待核对',
  groupRunning: '运行中',
  groupCompleted: '最近完成',
  clearCompleted: '清空已完成',
  hideCard: '隐藏这条',
  groupArchived: '已归档会话',
  groupSessions: '会话',
  approve: '批准继续',
  approveSay: '批准继续：{title}',
  markDone: '标为完成',
  retryCheck: '重试',
  completedLine: '{project}，用时 {d}',
  openSession: '进入会话查看',
  stepsText: '{done}/{total} 步',
  durationText: '用时 {d}',
  reportLine: '来自 {project}「{label}」的自动汇报',
  reportLineHint: '自动汇报只在这里留一行，不铺进对话里',
  reportWithProject: '来自 {project}「{label}」的自动汇报',
  placeholder: '交代任务，或问进度…',
  send: '发送',
  stop: '停止',
  emptyProgress: '还没有派出去的任务',
  emptyProgressHint: '跟 Super-Agent 说一句要它办的事，进度会出现在这里。',
  emptyChat: '还没有对话。在下面交代一个任务开始。',
  noSessionHint: '打开「自动监听」后会自动建一个总控会话。',
  awaitingApproval: '{title}等你批准',
  awaitingReview: '{title}待核对',
  runningNow: '正在处理 {n} 个任务',
  unreadNow: '有 {n} 条新进展',
  idleNow: '待命中',
  approveSent: '已发出批准，等 Super-Agent 继续',
  markedDoneSent: '已标为完成',
  retrySent: '已重新派发核对',
  // 左栏开关块
  blockLabel: 'Super-Agent 总控',
  turnOn: '开启 Super-Agent',
  turnOff: '关闭 Super-Agent',
  settingsToggle: '改名 / 换头像',
  nameLabel: '名字',
  save: '保存',
  pickAvatar: '选头像…',
  changeAvatar: '更换头像',
  editName: '编辑名称',
  avatarLimit: '图片 ≤ {k}KB',
  avatarTooBig: '图片太大：请选 {k}KB 以内的图片',
  avatarReadFailed: '读取图片失败',
  avatarSaved: '头像已更新',
  nameSaved: '已改名',
  nameEmpty: '名字不能为空',
  saveFailed: '保存失败：{msg}',
  // 0.42.6 实时会话进度 / 工具折叠条 / 附件预览
  liveSessionLabel: '进行中的会话',
  callingTool: '正在调用 {tool}…',
  toolsCalled: '已调 {n} 次工具',
  liveThinking: '思考中…',
  liveStepCount: '{n} 步',
  liveStepsDone: '已执行 {n} 步',
  wakeBusyHint: '正在处理后台汇报，新消息将自动排队',
  waitingApprovalSession: '等待权限审批',
  waitingQuestionSession: '等待回答提问',
  clickZoom: '点击查看大图',
  hideSteps: '收起过程',
  attachmentCount: '[{n} 个附件]',
  autoReportTag: '自动汇报',
  checkingResult: '正在查看任务结果…',
  queuedStep: '排队等待中…'
});

/**
 * 相对时间文案（纯函数）。now / at 都是毫秒时间戳。
 * ・拿不到有效时间戳 → ''（调用方决定显示什么）
 * ・未来时间（时钟偏差）当「刚刚」处理，不显示负数
 */
export function relTimeText(now, at) {
  const n = Number(now);
  const a = Number(at);
  if (!Number.isFinite(n) || !Number.isFinite(a) || a <= 0) return '';
  const diff = Math.max(0, n - a);
  const sec = Math.floor(diff / 1000);
  if (sec < 60) return t('刚刚');
  const min = Math.floor(sec / 60);
  if (min < 60) return t('{n} 分钟前', { n: min });
  const hour = Math.floor(min / 60);
  if (hour < 24) return t('{n} 小时前', { n: hour });
  const day = Math.floor(hour / 24);
  if (day < 30) return t('{n} 天前', { n: day });
  const month = Math.floor(day / 30);
  if (month < 12) return t('{n} 个月前', { n: month });
  return t('{n} 年前', { n: Math.floor(month / 12) });
}

/** 单行摘要：折叠空白 + 截断（超长不把整行撑爆，完整内容留在 title 里由 UI 决定） */
function clampText(value, max = 240) {
  const s = String(value == null ? '' : value).replace(/\s+/g, ' ').trim();
  if (s.length <= max) return s;
  return `${s.slice(0, max - 1)}…`;
}

/**
 * 会话状态判定（优先级从高到低，只取一个主状态）：
 *   ① running → 'running'（stopping 时细分 'stopping'，仍算「在跑」组）
 *   ② waitingQuestions > 0 → 'question'
 *   ③ waitingApprovals > 0 → 'approval'
 *   ④ 否则 'idle'
 * waiting 是「在等用户」，优先级高过「空闲」；running 时等待计数仍会带出去（徽标照显）。
 */
export function sessionStatusOf(session = {}) {
  const s = session && typeof session === 'object' ? session : {};
  const running = s.running === true;
  const stopping = s.stopping === true;
  const waitingQuestions = Math.max(0, Number(s.waitingQuestions) || 0);
  const waitingApprovals = Math.max(0, Number(s.waitingApprovals) || 0);
  if (running) return stopping ? 'stopping' : 'running';
  // stopping 单独置位（已经让停、但回合已结束）也算在跑组：停止中，不归为闲置
  if (stopping) return 'stopping';
  if (waitingQuestions > 0) return 'question';
  if (waitingApprovals > 0) return 'approval';
  return 'idle';
}

// 排序分组：running/stopping(0) → waiting(1) → idle(2)
function priorityOf(statusKey) {
  if (statusKey === 'running' || statusKey === 'stopping') return 0;
  if (statusKey === 'question' || statusKey === 'approval') return 1;
  return 2;
}

function sortSessions(list) {
  return [...list].sort((a, b) => {
    const pa = priorityOf(a.statusKey);
    const pb = priorityOf(b.statusKey);
    if (pa !== pb) return pa - pb;
    // 归档的会话照样显示（置灰），但同一优先级组里排到后面——「在跑/在等」的活会话永远先看到
    const aa = a.archived ? 1 : 0;
    const ab = b.archived ? 1 : 0;
    if (aa !== ab) return aa - ab;
    const ua = Number(a.updatedAt) || 0;
    const ub = Number(b.updatedAt) || 0;
    if (ua !== ub) return ub - ua;                          // updatedAt 降序
    return String(a.id || '').localeCompare(String(b.id || ''));
  });
}

function buildSession(session, now) {
  const s = session && typeof session === 'object' ? session : {};
  const statusKey = sessionStatusOf(s);
  const lastText = clampText(s.lastAnswer?.text);
  const updatedAt = Number(s.updatedAt) || 0;
  return {
    id: String(s.id ?? ''),
    title: String(s.title ?? '').trim() || '未命名会话',
    statusKey,
    statusLabel: SESSION_STATUS_LABEL[statusKey] || SESSION_STATUS_LABEL.idle,
    tool: String(s.currentTool ?? '').trim(),
    lastText,
    lastAt: Number(s.lastAnswer?.at) || 0,
    timeText: relTimeText(now, updatedAt),
    updatedAt,
    turns: Math.max(0, Number(s.turns) || 0),
    unread: s.unread === true || Number(s.unread) > 0,
    archived: s.archived === true,
    running: s.running === true,
    stopping: s.stopping === true,
    waitingQuestions: Math.max(0, Number(s.waitingQuestions) || 0),
    waitingApprovals: Math.max(0, Number(s.waitingApprovals) || 0),
    bgRunning: Math.max(0, Number(s.bgRunning) || 0),
    // 有等待 / 背景任务时 UI 才画小徽标（算好，别让渲染层各写一遍）
    hasWaiting: (Math.max(0, Number(s.waitingQuestions) || 0) + Math.max(0, Number(s.waitingApprovals) || 0)) > 0
  };
}

function buildProject(project, now) {
  const p = project && typeof project === 'object' ? project : {};
  // 主进程给的字段名可能叫 state（契约）也可能叫 projectState（dashboard 现在就是这么塞的）；
  // 时间戳可能是 updatedAt 或 at——两处都认，避免字段名差一个字就整块显示不出来。
  const state = (p.state && typeof p.state === 'object') ? p.state
    : (p.projectState && typeof p.projectState === 'object' ? p.projectState : {});
  const stateKey = Object.prototype.hasOwnProperty.call(PROJECT_STATE_LABEL, state.state) ? state.state : 'idle';
  const rawSessions = Array.isArray(p.sessions) ? p.sessions : [];
  const sessions = sortSessions(rawSessions.map((s) => buildSession(s, now)));
  return {
    projectId: String(p.projectId ?? ''),
    name: String(p.project ?? '').trim() || String(p.path ?? '').trim().split(/[\\/]+/).filter(Boolean).pop() || '未命名项目',
    path: String(p.path ?? ''),
    stateKey,
    stateLabel: PROJECT_STATE_LABEL[stateKey],
    stateNote: clampText(state.note, 160),
    stateTimeText: relTimeText(now, Number(state.updatedAt ?? state.at) || 0),
    sessions
  };
}

function buildPlan(plan) {
  const p = plan && typeof plan === 'object' ? plan : {};
  const status = String(p.status || 'active');
  const tasks = (Array.isArray(p.tasks) ? p.tasks : []).map((task) => {
    const x = task && typeof task === 'object' ? task : {};
    const tStatus = Object.prototype.hasOwnProperty.call(TASK_STATUS_LABEL, x.status) ? x.status : 'pending';
    return {
      id: String(x.id ?? ''),
      sessionId: String(x.sessionId ?? ''),
      projectId: String(x.projectId ?? ''),
      label: String(x.label ?? '').trim() || String(x.prompt ?? '').trim().slice(0, 80) || '未命名任务',
      status: tStatus,
      statusLabel: TASK_STATUS_LABEL[tStatus],
      summary: clampText(x.resultSummary ?? x.summary, 200),
      updatedAt: Number(x.updatedAt) || 0
    };
  });
  return {
    id: String(p.id ?? ''),
    title: String(p.title ?? '').trim() || '未命名计划',
    goal: clampText(p.goal, 200),
    status,
    statusLabel: PLAN_STATUS_LABEL[status] || PLAN_STATUS_LABEL.active,
    createdAt: Number(p.createdAt) || 0,
    tasks
  };
}

/**
 * dashboard 快照 → 渲染模型。**对缺字段/空输入全程容错**（主进程字段没齐也不能把面板炸掉）。
 * @param {object|null} snapshot dashboard() 的返回值
 * @param {number|null} now 参考时间（默认用 snapshot.at，再退到 Date.now()）
 * @returns {{projects:Array, plans:Array, counts:{running:number, waiting:number, total:number}, at:number, settings:{enabled:boolean,name:string,avatarDataUrl:string}}}
 */
export function buildDashboardModel(snapshot, now = null) {
  const snap = snapshot && typeof snapshot === 'object' ? snapshot : {};
  const at = Number(snap.at) || 0;
  const ref = Number.isFinite(Number(now)) && Number(now) > 0 ? Number(now) : (at || Date.now());
  const settings = snap.settings && typeof snap.settings === 'object' ? snap.settings : {};

  const projects = (Array.isArray(snap.projects) ? snap.projects : []).map((p) => buildProject(p, ref));
  const plans = (Array.isArray(snap.plans) ? snap.plans : []).map(buildPlan);

  let running = 0;
  let waiting = 0;
  let total = 0;
  for (const p of projects) {
    for (const s of p.sessions) {
      total += 1;
      if (s.statusKey === 'running' || s.statusKey === 'stopping') running += 1;
      else if (s.statusKey === 'question' || s.statusKey === 'approval') waiting += 1;
    }
  }

  return {
    projects,
    plans,
    counts: { running, waiting, total },
    at,
    settings: {
      enabled: settings.enabled === true,
      name: String(settings.name ?? '').trim() || 'Super-Agent',
      avatarDataUrl: typeof settings.avatarDataUrl === 'string' ? settings.avatarDataUrl : ''
    },
    refTime: ref
  };
}

/* ======================================================================
 * 0.42.1：Super-Agent 独立整页（不再挂在右栏 tab 上）的纯逻辑
 *   ① 总控会话要从会话列表里彻底消失     → withoutSuperAgentSessions
 *   ② 唤醒包 / 自动回复不进对话区         → filterSuperAgentChat
 *   ③ plans/tasks → 右栏「任务进度」卡片  → buildTaskProgressModel
 *   ④ 左栏那一行的副标题 / 未读数字       → buildSuperAgentRowSummary
 * ====================================================================== */

/** 唤醒事件注入的 user 消息前缀（主进程 orchestrator/policy.mjs 的 composeWakePrompt 开头） */
export const WAKE_MESSAGE_PREFIX = '【Super-Agent 唤醒】';

/** 唤醒事件注入的 user 消息来源（主进程 sessions.mjs 的 AUTOMATIC_SOURCES 之一） */
export const WAKE_MESSAGE_SOURCE = 'super-agent-wake';

/** 是不是主进程唤醒 Super-Agent 时塞进去的 user 消息（不是人发的） */
export function isAutoWakeMessage(message) {
  const m = message && typeof message === 'object' ? message : {};
  if (m.role !== 'user') return false;
  if (m.source === WAKE_MESSAGE_SOURCE) return true;
  return String(m.content ?? '').trim().startsWith(WAKE_MESSAGE_PREFIX);
}

const INTERNAL_WAKE_NOTE_RE = /^\s*[（(]?\s*(?:内部记录|仅内部记账|内部记账|internal note)\s*[：:]/i;

/**
 * 对话区显示「人发的 + Super-Agent 的回复」：
 *   · 隐藏系统注入的唤醒包（【Super-Agent 唤醒】… / source='super-agent-wake'）与 notice，不让子会话原始事件刷屏；
 *   · 隐藏仅内部记账的唤醒回复（如「（内部记录：…）」）和空白回复；
 *   · 保留 Super-Agent 唤醒验收后写给用户的非空总结回复（标记 autoReport: true），让用户能看到它看完结果的汇报。
 */
export function filterSuperAgentChat(messages) {
  const list = Array.isArray(messages) ? messages : [];
  const out = [];
  let inAutoTurn = false;
  for (const raw of list) {
    const m = raw && typeof raw === 'object' ? raw : null;
    if (!m) continue;
    if (isAutoWakeMessage(m)) { inAutoTurn = true; continue; }
    if (m.role !== 'user' && m.role !== 'assistant') continue;
    if (m.role === 'user') { inAutoTurn = false; out.push(m); continue; }
    if (inAutoTurn) {
      const text = String(m.content ?? '').trim();
      if (m.streaming || (text && !INTERNAL_WAKE_NOTE_RE.test(text))) {
        out.push({ ...m, autoReport: true });
      }
      continue;
    }
    out.push(m);
  }
  return out;
}

/**
 * 把进行中的实时流（后台唤醒或切回页面重接上的活跃回合）合并进对话列表：
 * 若末尾已是磁盘读回的本回合未落定占位气泡（interrupted 或空正文无报错），原位替换，绝不渲染出两个头像。
 */
export function mergeLiveStreamIntoChat(shown, liveStream) {
  const list = Array.isArray(shown) ? shown.slice() : [];
  if (!liveStream || typeof liveStream !== 'object') return list;
  const last = list[list.length - 1];
  const isPendingTail = last && last.role === 'assistant'
    && (last.interrupted === true || (!String(last.content || '').trim() && !last.error));
  if (isPendingTail) {
    list[list.length - 1] = {
      ...liveStream,
      content: liveStream.content || last.content || '',
      trace: Array.isArray(last.trace) && last.trace.length ? last.trace : (liveStream.trace || [])
    };
    return list;
  }
  list.push(liveStream);
  return list;
}

/** 侧栏 / 顶部计数要去掉的：总控会话本身（它只在左栏顶部那一行 + 独立页面里） */
export function withoutSuperAgentSessions(list, superAgentSessionId) {
  const rows = Array.isArray(list) ? list : [];
  const sid = String(superAgentSessionId ?? '').trim();
  if (!sid) return rows.slice();
  return rows.filter((s) => String(s?.id ?? '') !== sid);
}

/**
 * 「最近完成」里一条记录的隐藏键（0.43.0）：以「这张卡的内容」为身份——各步骤的 id + 状态 + 更新时间。
 * 不能用 plan.updatedAt：任何一次给计划打补丁都会刷新它（每批唤醒把 wakeCount +1、结案时写 status），
 * 隐藏掉的卡会自己冒回来。任务重新跑过（新任务 / 状态或时间变了）键才会变，卡片才再出现。
 * 没有步骤时退回计划的完成时间；没有身份（id 为空）返回 ''，调用方不当键用。
 * @param {{planId?: string|null, id?: string|null, finishedAt?: number|string|null, steps?: Array<{id?: string, status?: string, updatedAt?: number|string}>}} card
 * @returns {string}
 */
export function completedDismissKey(card) {
  const id = String(card?.planId || card?.id || '').trim();
  if (!id) return '';
  const steps = Array.isArray(card?.steps) ? card.steps : [];
  const body = steps.length
    ? steps.map((s) => `${String(s?.id ?? '')}:${String(s?.status ?? '')}:${Number(s?.updatedAt) || 0}`).join(',')
    : `f${Number(card?.finishedAt) || 0}`;
  return `${id}@${body}`;
}

/**
 * 把隐藏键集合收窄到「当前还在最近完成里的记录」：被删掉 / 归档的 plan 不再占着 localStorage。
 * 当前列表为空（模型还没加载）时原样返回，不误清。
 * @param {Iterable<string>} keys
 * @param {Array<object>} completed
 * @returns {Set<string>}
 */
export function pruneDismissedKeys(keys, completed) {
  const list = Array.isArray(completed) ? completed : [];
  if (!list.length) return new Set(keys || []);
  const live = new Set(list.map(completedDismissKey));
  return new Set([...(keys || [])].filter((k) => live.has(k)));
}

/** 耗时文案（纯函数）：卡片上的「6 分钟」/「6m」这类 */
export function durationTextOf(ms) {
  const n = Number(ms);
  if (!Number.isFinite(n) || n <= 0) return '';
  const sec = Math.floor(n / 1000);
  if (sec < 60) return t('刚刚');
  const min = Math.floor(sec / 60);
  if (min < 60) return t('{n} 分钟', { n: min });
  const hour = Math.floor(min / 60);
  if (hour < 24) return t('{n} 小时', { n: hour });
  return t('{n} 天', { n: Math.floor(hour / 24) });
}

const TASK_STEP_MARK = Object.freeze({ done: '✓', pending: '○', failed: '✗', cancelled: '✗' });
const TASK_GROUP_KEYS = Object.freeze(['approval', 'review', 'running', 'completed', 'archived']);
/** 任务状态兜底：主进程 policy.normalizeTaskStatus 会给 done / needs-review / failed / cancelled / running；dispatched / 未知按「进行中」看 */
function stepStatusOf(status) {
  const s = String(status ?? '');
  if (Object.prototype.hasOwnProperty.call(TASK_STATUS_LABEL, s)) return s;
  if (s === 'dispatched' || s === 'completed') return 'running';
  return 'pending';
}
const stepMarkOf = (status) => TASK_STEP_MARK[status] || '•';
const REPORT_KINDS = new Set(['done', 'needs-review', 'failed', 'cancelled']);

const ORCH_TOOL_LABEL = Object.freeze({
  session_overview: '总览会话',
  session_detail: '查看会话',
  plan_create: '新建计划',
  plan_status: '查看计划',
  finish_plan: '完成计划',
  dispatch_task: '派发任务',
  cancel_task: '取消任务',
  resolve_task: '结案任务',
  answer_question: '转达回答',
  decide_approval: '转达审批',
  set_project_state: '更新项目状态',
  steer_session: '中途纠偏',
  stop_session: '中止会话',
  create_session: '新建会话'
});

function parseToolArgsSafe(args) {
  if (!args) return {};
  if (typeof args === 'object') return args;
  try { return JSON.parse(String(args)); } catch { return {}; }
}

function baseOfPath(p) {
  const s = String(p || '').replace(/\\/g, '/');
  const i = s.lastIndexOf('/');
  return i >= 0 ? s.slice(i + 1) : s;
}

/** 工具事件 → 人话动作文案（用于底部单行 WorkingStatus，中英双语） */
export function formatToolAction(e) {
  const name = String(e?.name || 'tool');
  const a = parseToolArgsSafe(e?.args);
  if (Object.prototype.hasOwnProperty.call(ORCH_TOOL_LABEL, name)) {
    const head = t(ORCH_TOOL_LABEL[name]);
    const rawDetail = name === 'session_overview' ? (a.projectId || t('全部工作区'))
      : name === 'dispatch_task' ? (a.label || a.prompt || '')
      : name === 'plan_create' ? (a.title || a.goal || '')
      : name === 'finish_plan' ? (a.summary || a.planId || '')
      : name === 'resolve_task' ? (a.summary || a.status || a.taskId || '')
      : name === 'session_detail' ? (a.sessionId || '')
      : name === 'answer_question' ? (a.answer || '')
      : name === 'decide_approval' ? (a.decision || '')
      : name === 'steer_session' ? (a.message || a.sessionId || '')
      : name === 'stop_session' ? (a.reason || a.sessionId || '')
      : name === 'create_session' ? (a.title || a.projectId || '')
      : (a.note || a.state || a.taskId || a.planId || '');
    const detail = clampText(rawDetail, 56);
    return detail ? `${head} · ${detail}` : head;
  }
  if (name === 'run_command') {
    const purpose = clampText(a.label || a.description || a.command || '', 56);
    return purpose ? `Terminal · ${purpose}` : 'Terminal';
  }
  if (name === 'read_file') return a.path ? `Read · ${baseOfPath(a.path)}` : 'Read';
  if (name === 'edit_file') return a.path ? `Edit · ${baseOfPath(a.path)}` : 'Edit';
  if (name === 'write_file') return a.path ? `Write · ${baseOfPath(a.path)}` : 'Write';
  const summary = clampText(a.action_summary || '', 48);
  return summary ? `${name} · ${summary}` : t('正在调用 {tool}…', { tool: name });
}

function liveTextOf(live) {
  if (!live || typeof live !== 'object') return '';
  if (live.stopping) return t('停止中…');
  if (live.currentTool) {
    const toolName = Object.prototype.hasOwnProperty.call(ORCH_TOOL_LABEL, live.currentTool)
      ? t(ORCH_TOOL_LABEL[live.currentTool])
      : live.currentTool;
    return live.toolCount > 1
      ? t('正在调用 {tool}… · 已调 {n} 次', { tool: toolName, n: live.toolCount })
      : t('正在调用 {tool}…', { tool: toolName });
  }
  const act = typeof live.activityLabel === 'string' ? live.activityLabel.trim() : '';
  if (act) return live.toolCount > 0 ? t('{act} · 已调 {n} 次', { act, n: live.toolCount }) : act;
  if (live.toolCount > 0) {
    return live.lastTool
      ? t('已调 {n} 次工具（{tool}）', { n: live.toolCount, tool: live.lastTool })
      : t('已调 {n} 次工具', { n: live.toolCount });
  }
  if (live.running) return t('思考中…');
  return '';
}

/**
 * 对话气泡单行实时状态汇总（纯函数）：
 * 复用 timelineEntries 统一解析实时 events 与磁盘 trace/reasoning，压成「当前动作 + 总步数 + 展开明细」。
 */
export function summarizeAgentActivity(msg) {
  if (!msg || typeof msg !== 'object') return { visible: false, label: '', workingLabel: '', stepCount: 0, entries: [], running: false };
  const entries = timelineEntries(msg);
  const toolEntries = entries.filter((e) => e.type === 'tool');
  const runningTool = [...toolEntries].reverse().find((e) => e.status === 'running') || null;
  const lastTool = toolEntries[toolEntries.length - 1] || null;
  const liveThought = [...entries].reverse().find((e) => e.type === 'thought' && e.live) || null;
  const streaming = !!msg.streaming;

  let label = '';
  if (streaming) {
    if (runningTool) label = formatToolAction(runningTool);
    else if (typeof msg.activityLabel === 'string' && msg.activityLabel.trim()) label = msg.activityLabel.trim();
    else if (liveThought) label = t('思考中…');
    else if (lastTool) label = t('已完成 {tool}', { tool: formatToolAction(lastTool) });
    else label = t('思考中…');
  } else if (toolEntries.length > 0) {
    const dur = durationTextOf(msg.workedMs);
    label = dur ? t('已处理 {n} 步 · {d}', { n: toolEntries.length, d: dur }) : t('已处理 {n} 步', { n: toolEntries.length });
  } else if (entries.some((e) => e.type === 'thought') || msg.reasoning) {
    const dur = durationTextOf(msg.workedMs);
    label = dur ? t('思考完成 · {d}', { d: dur }) : t('思考完成');
  }

  return {
    visible: streaming || entries.length > 0 || !!msg.reasoning,
    label,
    workingLabel: label,
    stepCount: toolEntries.length,
    entries,
    running: streaming
  };
}

/**
 * dashboard 快照 → 右栏「任务进度」面板模型。
 *
 * 映射规则（用户口径）：plan 的 tasks 是「步骤」，一个 plan 一张卡：
 *   · 关联会话真正在等权限审批 / ask_user 提问 → 待审批（approval）
 *   · 有 needs-review（执行中断/校验存疑）→ 待核对（review，支持「标为完成 / 重试」）
 *   · plan.status === 'done' 或全部任务到终态（且至少一个 done）→ 最近完成（completed）
 *   · pending / running（含 dispatched / 未知）→ 运行中（running）
 *   · plan 被取消 / dropped、或全失败 / 全取消 → 已归档（archived）
 * 进度 = done 步数 / 有效总步数（剔除 cancelled，避免取消项永久占分母）；每步带 mark（✓ / • / ○ / ✗）与实时工具状态。
 * 实时状态只挂给当前正在运行的步骤（同会话多步排队时只挂第一条），绝不串台贴到旧的 needs-review / done 步骤上。
 * 同时并入内存态 liveSessions 里未归属任何活跃计划的正在运行/待审批会话，避免「嘴上说 3 个在跑、右栏空着」。
 *
 * @param {object|null} snapshot dashboard() 的返回值（可缺字段）
 * @param {{superAgentSessionId?: string|null, now?: number|null}} [opts]
 */
export function buildTaskProgressModel(snapshot, { superAgentSessionId = null, now = null } = {}) {
  const snap = snapshot && typeof snapshot === 'object' ? snapshot : {};
  const at = Number(snap.at) || 0;
  const ref = Number.isFinite(Number(now)) && Number(now) > 0 ? Number(now) : (at || Date.now());
  const sid = String(superAgentSessionId ?? '').trim();
  const rawProjects = Array.isArray(snap.projects) ? snap.projects : [];

  const projectNames = new Map();
  const projectIdBySession = new Map();
  rawProjects.forEach((p, i) => {
    if (!p || typeof p !== 'object') return;
    const pid = String(p.projectId ?? '').trim() || `project-${i}`;
    const name = String(p.project ?? '').trim()
      || String(p.path ?? '').trim().split(/[\\/]+/).filter(Boolean).pop() || '未命名项目';
    projectNames.set(pid, name);
    for (const s of (Array.isArray(p.sessions) ? p.sessions : [])) {
      if (s && s.id) projectIdBySession.set(String(s.id), pid);
    }
  });

  const liveBySession = new Map();
  for (const ls of (Array.isArray(snap.liveSessions) ? snap.liveSessions : [])) {
    if (!ls || typeof ls !== 'object') continue;
    const lsid = String(ls.sessionId ?? '').trim();
    if (!lsid || (sid && lsid === sid)) continue;
    liveBySession.set(lsid, ls);
    if (ls.projectId && !projectIdBySession.has(lsid)) projectIdBySession.set(lsid, String(ls.projectId));
  }

  const groups = { approval: [], review: [], running: [], completed: [], archived: [] };
  const reports = [];
  const coveredLiveSessions = new Set();
  const rawPlans = Array.isArray(snap.plans) ? snap.plans : [];
  // 总控会话挂在哪个项目下（侧栏未展开的项目只能用主进程的 sessionCount，得减掉这一条）
  let superAgentProjectId = '';
  if (sid) {
    for (const p of rawProjects) {
      const list = p && Array.isArray(p.sessions) ? p.sessions : [];
      if (list.some((s) => String(s?.id ?? '') === sid)) { superAgentProjectId = String(p?.projectId ?? ''); break; }
    }
  }

  const formatWaitSummary = (ls) => {
    if (!ls) return '';
    if (ls.pendingApprovalSummary) return t('等待审批：{text}', { text: clampText(ls.pendingApprovalSummary, 100) });
    if (ls.pendingQuestionText) return t('等待回答：{text}', { text: clampText(ls.pendingQuestionText, 100) });
    if ((Number(ls.waitingApprovals) || 0) > 0) return t(SA_TEXT.waitingApprovalSession);
    if ((Number(ls.waitingQuestions) || 0) > 0) return t(SA_TEXT.waitingQuestionSession);
    return '';
  };

  for (const rawPlan of rawPlans) {
    const plan = rawPlan && typeof rawPlan === 'object' ? rawPlan : null;
    if (!plan) continue;
    const rawTasks = Array.isArray(plan.tasks) ? plan.tasks : [];
    // 总控自己的会话不派活（主进程也挡了）：脏数据里出现就剔掉；整张卡都是自己的就不显示
    const tasks = rawTasks.filter((x) => x && typeof x === 'object' && !(sid && String(x.sessionId ?? '') === sid));
    if (rawTasks.length > 0 && tasks.length === 0) continue;

    let updatedAt = Number(plan.updatedAt) || 0;
    const claimedSessions = new Set();
    let waitingSessionInfo = null;
    const steps = tasks.map((x, i) => {
      const status = stepStatusOf(x.status);
      updatedAt = Math.max(updatedAt, Number(x.updatedAt) || 0);
      const label = String(x.label ?? '').trim()
        || String(x.prompt ?? '').trim().slice(0, 80) || '未命名任务';
      const stepSid = String(x.sessionId ?? '');
      const ls = stepSid ? liveBySession.get(stepSid) : null;
      const isStepActive = status === 'running' || status === 'pending';
      if (isStepActive && ls && ((Number(ls.waitingApprovals) || 0) > 0 || (Number(ls.waitingQuestions) || 0) > 0) && !waitingSessionInfo) {
        waitingSessionInfo = ls;
      }
      let liveText = '';
      if (status === 'running') {
        const live = x.live || ls || null;
        if (stepSid && claimedSessions.has(stepSid)) {
          liveText = t(SA_TEXT.queuedStep);
        } else if (live) {
          if (stepSid) claimedSessions.add(stepSid);
          liveText = ((Number(ls?.waitingApprovals) || 0) > 0 || (Number(ls?.waitingQuestions) || 0) > 0)
            ? formatWaitSummary(ls)
            : liveTextOf(live);
        }
      }
      return {
        id: String(x.id ?? `step-${i}`),
        label,
        status,
        statusLabel: TASK_STATUS_LABEL[status],
        mark: stepMarkOf(status),
        summary: clampText(x.resultSummary ?? x.summary, 160),
        liveText,
        sessionId: stepSid,
        projectId: String(x.projectId ?? ''),
        updatedAt: Number(x.updatedAt) || 0
      };
    });

    const activeSteps = steps.filter((s) => s.status !== 'cancelled');
    const total = activeSteps.length;
    const doneCount = activeSteps.filter((s) => s.status === 'done').length;
    const terminal = steps.length > 0 && steps.every((s) => s.status === 'done' || s.status === 'failed' || s.status === 'cancelled');
    const planStatus = String(plan.status || 'active');

    let groupKey = 'running';
    if (planStatus === 'cancelled' || planStatus === 'dropped') groupKey = 'archived';
    else if (planStatus === 'done') groupKey = 'completed';
    else if (waitingSessionInfo) groupKey = 'approval';
    else if (steps.some((s) => s.status === 'needs-review')) groupKey = 'review';
    else if (terminal) groupKey = doneCount > 0 ? 'completed' : 'archived';
    if (!TASK_GROUP_KEYS.includes(groupKey)) groupKey = 'running';

    if (groupKey === 'running' || groupKey === 'approval') {
      for (const st of steps) {
        if (st.sessionId && (st.status === 'running' || st.status === 'pending')) {
          coveredLiveSessions.add(st.sessionId);
        }
      }
    }

    const firstWithProject = steps.find((s) => s.projectId) || null;
    const firstWithSession = steps.find((s) => s.status !== 'cancelled' && s.sessionId) || steps.find((s) => s.sessionId) || null;
    const projectId = firstWithProject?.projectId
      || (firstWithSession ? projectIdBySession.get(firstWithSession.sessionId) : '')
      || '';
    const projectName = projectNames.get(projectId) || '';
    const createdAt = Number(plan.createdAt) || 0;
    const durationMs = (createdAt > 0 && updatedAt > 0) ? Math.max(0, updatedAt - createdAt) : 0;
    const liveSummary = waitingSessionInfo
      ? formatWaitSummary(waitingSessionInfo)
      : (steps.find((s) => s.liveText)?.liveText || '');

    const card = {
      id: String(plan.id ?? `plan-${groups.approval.length + groups.review.length + groups.running.length + groups.completed.length + groups.archived.length}`),
      kind: 'plan',
      planId: String(plan.id ?? ''),
      title: String(plan.title ?? '').trim() || '未命名计划',
      goal: clampText(plan.goal, 200),
      groupKey,
      status: planStatus,
      projectId,
      projectName,
      sessionId: firstWithSession?.sessionId || '',
      steps,
      progress: { done: doneCount, total, text: `${doneCount}/${total} 步` },
      liveSummary,
      timeText: relTimeText(ref, updatedAt),
      updatedAt,
      createdAt,
      durationMs,
      durationText: durationTextOf(durationMs)
    };
    groups[groupKey].push(card);

    for (const entry of (Array.isArray(plan.inbox) ? plan.inbox : [])) {
      if (!entry || typeof entry !== 'object') continue;
      const kind = String(entry.kind || '');
      if (!REPORT_KINDS.has(kind)) continue;
      const task = tasks.find((x) => String(x.id ?? '') === String(entry.taskId ?? '')) || null;
      const taskLabel = String(task?.label ?? '').trim()
        || clampText(task?.prompt, 60) || card.title;
      const pid = String(task?.projectId ?? '') || projectId;
      const entryProjectName = projectNames.get(pid) || card.projectName;
      const entryAt = Number(entry.at) || 0;
      reports.push({
        id: String(entry.id ?? `report-${reports.length}`),
        planId: card.id,
        taskId: String(entry.taskId ?? ''),
        taskLabel,
        projectName: entryProjectName,
        kind,
        text: clampText(entry.text, 300),
        sessionId: String(entry.sessionId ?? task?.sessionId ?? ''),
        at: entryAt,
        timeText: relTimeText(ref, entryAt)
      });
    }
  }

  // 并入当前内存里正在跑 / 待审批的普通会话（不被活跃计划覆盖的）
  for (const [lsid, ls] of liveBySession) {
    if (coveredLiveSessions.has(lsid)) continue;
    const waiting = (Number(ls.waitingApprovals) || 0) > 0 || (Number(ls.waitingQuestions) || 0) > 0;
    if (!waiting && !ls.running) continue;
    const pid = String(ls.projectId ?? '') || projectIdBySession.get(lsid) || '';
    const projectName = projectNames.get(pid) || '';
    const startedAt = Number(ls.startedAt) || ref;
    const groupKey = waiting ? 'approval' : 'running';
    const liveSummary = waiting ? formatWaitSummary(ls) : liveTextOf(ls);
    groups[groupKey].push({
      id: `live-${lsid}`,
      kind: 'live-session',
      planId: '',
      title: String(ls.title || '').trim() || lsid,
      goal: '',
      groupKey,
      status: waiting ? 'waiting' : 'running',
      projectId: pid,
      projectName,
      sessionId: lsid,
      steps: [],
      progress: { done: 0, total: 0, text: '' },
      liveSummary,
      timeText: relTimeText(ref, startedAt),
      updatedAt: startedAt,
      createdAt: startedAt,
      durationMs: Math.max(0, ref - startedAt),
      durationText: durationTextOf(Math.max(0, ref - startedAt))
    });
  }

  const byRecent = (a, b) => (b.updatedAt || 0) - (a.updatedAt || 0) || String(a.id).localeCompare(String(b.id));
  for (const key of TASK_GROUP_KEYS) groups[key].sort(byRecent);
  reports.sort((a, b) => (b.at || 0) - (a.at || 0) || String(a.id).localeCompare(String(b.id)));

  // 项目与会话摘要直接从 snap 提取，不再重复跑整套已废弃的 buildDashboardModel
  const projects = rawProjects
    .filter((p) => p && typeof p === 'object')
    .map((p, i) => {
      const pid = String(p.projectId ?? '').trim() || `project-${i}`;
      const sessions = withoutSuperAgentSessions(Array.isArray(p.sessions) ? p.sessions : [], sid);
      return {
        projectId: pid,
        project: projectNames.get(pid) || '未命名项目',
        path: typeof p.path === 'string' ? p.path : '',
        sessions
      };
    });
  const rawSettings = snap.settings && typeof snap.settings === 'object' ? snap.settings : {};
  const settings = {
    enabled: rawSettings.enabled === true,
    name: String(rawSettings.name ?? '').trim() || 'Super-Agent',
    avatarDataUrl: typeof rawSettings.avatarDataUrl === 'string' ? rawSettings.avatarDataUrl : ''
  };
  const workspaceCount = rawProjects.length || projects.length;
  const superAgentProjectFromSnapshot = String(snap.superAgentProjectId ?? '') || superAgentProjectId;

  return {
    approval: groups.approval,
    review: groups.review,
    running: groups.running,
    completed: groups.completed,
    archived: groups.archived,
    reports: reports.slice(0, 8),
    projects,
    counts: {
      approval: groups.approval.length,
      review: groups.review.length,
      running: groups.running.length,
      completed: groups.completed.length,
      archived: groups.archived.length,
      projects: projects.length,
      sessions: projects.reduce((n, p) => n + p.sessions.length, 0)
    },
    workspaceCount,
    settings,
    at,
    refTime: ref,
    superAgentSessionId: sid || null,
    superAgentProjectId: superAgentProjectFromSnapshot
  };
}

/**
 * 左栏顶部那一行的副标题 + 未读数字徽标（纯函数）。
 * 优先级：真正在等审批/回答 → 待核对 → 在跑 → 有未读自动汇报 → 待命。
 */
export function buildSuperAgentRowSummary(model, { lastSeenReportAt = 0 } = {}) {
  const m = model && typeof model === 'object' ? model : {};
  const approval = Array.isArray(m.approval) ? m.approval : [];
  const review = Array.isArray(m.review) ? m.review : [];
  const running = Array.isArray(m.running) ? m.running : [];
  const seenAt = Number(lastSeenReportAt) || 0;
  const reports = (Array.isArray(m.reports) ? m.reports : []).filter((r) => seenAt <= 0 || (Number(r?.at) || 0) > seenAt);
  if (approval.length > 0) {
    return { subtitleKey: SA_TEXT.awaitingApproval, subtitleVars: { title: approval[0].title }, badgeCount: approval.length };
  }
  if (review.length > 0) {
    return { subtitleKey: SA_TEXT.awaitingReview, subtitleVars: { title: review[0].title }, badgeCount: review.length };
  }
  if (running.length > 0) {
    return { subtitleKey: SA_TEXT.runningNow, subtitleVars: { n: running.length }, badgeCount: 0 };
  }
  if (reports.length > 0) {
    return { subtitleKey: SA_TEXT.unreadNow, subtitleVars: { n: reports.length }, badgeCount: reports.length };
  }
  return { subtitleKey: SA_TEXT.idleNow, subtitleVars: {}, badgeCount: 0 };
}

/**
 * Super-Agent 后台回合结束（run-settled）时，判断是否应该扣住队列不自动发：
 * 只有明确带非 ok outcome（如 cancelled / error）时才扣住；正常 ok 或未带 outcome 时允许自动发下一条。
 */
export function shouldHoldOnRunSettled(ev) {
  const outcome = ev && typeof ev === 'object' ? ev.outcome : null;
  return typeof outcome === 'string' && outcome.length > 0 && outcome !== 'ok';
}
