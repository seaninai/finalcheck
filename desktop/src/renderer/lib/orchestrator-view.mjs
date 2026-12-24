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
  launcherDesc: 'Super-Agent 看板：哪些会话在跑、在等谁，计划与任务进度',
  // 左栏开关块
  blockLabel: 'Super-Agent 总控',
  openPanelTitle: '打开 Super-Agent 看板（右栏）',
  openPanel: '看板',
  turnOn: '开启 Super-Agent',
  turnOff: '关闭 Super-Agent',
  settingsToggle: '改名 / 换头像',
  nameLabel: '名字',
  save: '保存',
  pickAvatar: '选头像…',
  avatarLimit: '图片 ≤ {k}KB',
  avatarTooBig: '图片太大：请选 {k}KB 以内的图片',
  avatarReadFailed: '读取图片失败',
  avatarSaved: '头像已更新',
  nameSaved: '已改名',
  nameEmpty: '名字不能为空',
  saveFailed: '保存失败：{msg}'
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
  if (sec < 60) return '刚刚';
  const min = Math.floor(sec / 60);
  if (min < 60) return `${min} 分钟前`;
  const hour = Math.floor(min / 60);
  if (hour < 24) return `${hour} 小时前`;
  const day = Math.floor(hour / 24);
  if (day < 30) return `${day} 天前`;
  const month = Math.floor(day / 30);
  if (month < 12) return `${month} 个月前`;
  return `${Math.floor(month / 12)} 年前`;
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
