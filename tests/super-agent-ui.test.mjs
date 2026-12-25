// 0.42.1 Super-Agent（总控）渲染层纯逻辑测试：
//   · orchestrator-view.mjs：会话状态判定 / 排序 / plans 映射 / 空输入与缺字段容错
//   · orchestrator-view.mjs（0.42.1 新增）：总控会话过滤 / 对话过滤 / 任务进度模型 / 左栏行摘要
//   · rail-tabs.mjs：superagent 已从右栏 kind 里撕掉（恢复 0.41.3 的 6 个 kind）
import test from 'node:test';
import assert from 'node:assert/strict';

import {
  buildDashboardModel, relTimeText, sessionStatusOf,
  SESSION_STATUS_LABEL, PROJECT_STATE_LABEL, PLAN_STATUS_LABEL, TASK_STATUS_LABEL,
  SA_TEXT, buildTaskProgressModel, buildSuperAgentRowSummary, summarizeAgentActivity,
  filterSuperAgentChat, isAutoWakeMessage, mergeLiveStreamIntoChat, withoutSuperAgentSessions,
  durationTextOf, WAKE_MESSAGE_PREFIX
} from '../desktop/src/renderer/lib/orchestrator-view.mjs';
import { setLanguage, hasTranslation, t } from '../desktop/src/renderer/i18n/core.mjs';
import {
  RAIL_KINDS, emptyRail, openRailTab, railTabLabel, activeRailTab, openLauncherTab
} from '../desktop/src/renderer/lib/rail-tabs.mjs';

const NOW = 1_700_000_000_000;

function snap(projects, plans = []) {
  return { settings: { enabled: true, name: '小总' , avatarDataUrl: '' }, at: NOW, projects, plans };
}

test('orchestrator-view: 分类 running / waitingQuestions / waitingApprovals / idle', () => {
  assert.equal(sessionStatusOf({ running: true }), 'running');
  assert.equal(sessionStatusOf({ running: true, waitingApprovals: 2 }), 'running', 'running 优先级最高');
  assert.equal(sessionStatusOf({ waitingQuestions: 1 }), 'question');
  assert.equal(sessionStatusOf({ waitingApprovals: 3 }), 'approval');
  assert.equal(sessionStatusOf({ waitingQuestions: 1, waitingApprovals: 3 }), 'question', '提问优先于审批');
  assert.equal(sessionStatusOf({}), 'idle');
  assert.equal(sessionStatusOf(null), 'idle', '空会话不崩');

  const m = buildDashboardModel(snap([{
    projectId: 'p1', project: 'A', path: 'D:/A',
    state: { state: 'working', note: '在跑任务', updatedAt: NOW - 5000 },
    sessions: [
      { id: 's-idle', title: '空闲会话', updatedAt: NOW - 1000, running: false },
      { id: 's-run', title: '在跑会话', updatedAt: NOW - 9000, running: true, currentTool: 'read_file',
        lastAnswer: { at: NOW - 9500, text: '  上一句  回答  ' } },
      { id: 's-ask', title: '等回答', updatedAt: NOW - 2000, waitingQuestions: 1 },
      { id: 's-appr', title: '等审批', updatedAt: NOW - 3000, waitingApprovals: 1 }
    ]
  }]), NOW);

  assert.equal(m.projects.length, 1);
  const p = m.projects[0];
  assert.equal(p.name, 'A');
  assert.equal(p.stateLabel, '在工作');
  assert.equal(p.stateNote, '在跑任务');
  const byId = Object.fromEntries(p.sessions.map((s) => [s.id, s]));
  assert.equal(byId['s-run'].statusKey, 'running');
  assert.equal(byId['s-run'].statusLabel, '在跑');
  assert.equal(byId['s-run'].tool, 'read_file');
  assert.equal(byId['s-run'].lastText, '上一句 回答', '空白折叠');
  assert.equal(byId['s-ask'].statusKey, 'question');
  assert.equal(byId['s-ask'].statusLabel, '等待回答');
  assert.equal(byId['s-appr'].statusKey, 'approval');
  assert.equal(byId['s-appr'].statusLabel, '等待审批');
  assert.equal(byId['s-idle'].statusKey, 'idle');
  assert.equal(byId['s-idle'].statusLabel, '空闲');
  // counts：在跑 1 / 等待 2 / 总共 4
  assert.deepEqual(m.counts, { running: 1, waiting: 2, total: 4 });
  // 设置默认值
  assert.equal(m.settings.enabled, true);
  assert.equal(m.settings.name, '小总');
});

test('orchestrator-view: 排序 running → waiting → idle，同组按 updatedAt 降序', () => {
  const m = buildDashboardModel(snap([{
    projectId: 'p1', project: 'A', path: '',
    sessions: [
      { id: 'idle-old', updatedAt: NOW - 60_000 },
      { id: 'idle-new', updatedAt: NOW - 1_000 },
      { id: 'ask-old', updatedAt: NOW - 50_000, waitingQuestions: 1 },
      { id: 'appr-new', updatedAt: NOW - 4_000, waitingApprovals: 1 },
      { id: 'run-old', updatedAt: NOW - 90_000, running: true },
      { id: 'run-new', updatedAt: NOW - 2_000, running: true }
    ]
  }]), NOW);
  assert.deepEqual(m.projects[0].sessions.map((s) => s.id),
    ['run-new', 'run-old', 'appr-new', 'ask-old', 'idle-new', 'idle-old']);
});

test('orchestrator-view: archived 会话照样显示，但同组内排到活会话后面', () => {
  const m = buildDashboardModel(snap([{
    projectId: 'p1', project: 'A', path: '',
    sessions: [
      { id: 'archived-new', updatedAt: NOW - 100, archived: true, running: true },
      { id: 'live-old', updatedAt: NOW - 90_000, running: true }
    ]
  }]), NOW);
  assert.deepEqual(m.projects[0].sessions.map((s) => s.id), ['live-old', 'archived-new']);
  assert.equal(m.projects[0].sessions[1].archived, true);
});

test('orchestrator-view: 空输入 / null / 缺字段全部容错不抛', () => {
  for (const input of [undefined, null, {}, { projects: null, plans: 'x' }, { projects: [null, {}] }]) {
    const m = buildDashboardModel(input, NOW);
    assert.ok(Array.isArray(m.projects) && Array.isArray(m.plans));
    assert.deepEqual(m.counts, { running: 0, waiting: 0, total: 0 });
    assert.equal(m.settings.enabled, false);
    assert.equal(m.settings.name, 'Super-Agent', '缺名字用默认名');
  }
  // 项目缺 name / path → 用路径末段兜底；会话缺 title → 兜底文案
  const m = buildDashboardModel(snap([{ projectId: 'p9', path: 'D:/work/demo', sessions: [{}] }]), NOW);
  assert.equal(m.projects[0].name, 'demo');
  assert.equal(m.projects[0].sessions[0].title, '未命名会话');
  assert.equal(m.projects[0].sessions[0].statusKey, 'idle');
  // 未知的 project state → 落回 idle
  const m2 = buildDashboardModel(snap([{ projectId: 'p8', project: 'B', state: { state: '???' } }]), NOW);
  assert.equal(m2.projects[0].stateKey, 'idle');
  assert.equal(m2.projects[0].stateLabel, '空闲');
});

test('orchestrator-view: 兼容主进程字段名差一（projectState / at / summary）与 stopping', () => {
  const m = buildDashboardModel(snap([{
    projectId: 'p1', project: 'A',
    // 主进程 dashboard() 目前塞的是 projectState（不是 state），时间戳叫 at（不是 updatedAt）
    projectState: { state: 'waiting', note: '等人答', at: NOW - 30_000 },
    sessions: [{ id: 's1', title: '在停', updatedAt: NOW - 1000, running: false, stopping: true }]
  }], [{ id: 'pl', title: 'p', status: 'active', tasks: [{ id: 't', label: 't', status: 'done', summary: '旧字段名' }] }]), NOW);
  const p = m.projects[0];
  assert.equal(p.stateKey, 'waiting');
  assert.equal(p.stateLabel, '等待中');
  assert.equal(p.stateNote, '等人答');
  assert.equal(p.stateTimeText, '刚刚');
  assert.equal(p.sessions[0].statusKey, 'stopping');
  assert.equal(p.sessions[0].statusLabel, '停止中');
  assert.deepEqual(m.counts, { running: 1, waiting: 0, total: 1 });
  assert.equal(m.plans[0].tasks[0].summary, '旧字段名', 'summary 与 resultSummary 都认');
});

test('orchestrator-view: plans / tasks 渲染映射（含未知状态兜底）', () => {
  const m = buildDashboardModel(snap([], [
    {
      id: 'pl1', title: '上线前自查', goal: '把三个仓都过一遍', status: 'active', createdAt: NOW - 100,
      tasks: [
        { id: 't1', sessionId: 's1', projectId: 'p1', label: '跑单测', prompt: '...', status: 'done',
          resultSummary: '全部通过', updatedAt: NOW - 10 },
        { id: 't2', sessionId: 's2', projectId: 'p1', label: '', prompt: '补 一个 用例', status: 'needs-review',
          resultSummary: '   ', updatedAt: NOW - 20 },
        { id: 't3', status: 'weird' }
      ]
    },
    { id: 'pl2', title: '', status: 'weird', tasks: null }
  ]), NOW);

  assert.equal(m.plans.length, 2);
  const [p1, p2] = m.plans;
  assert.equal(p1.title, '上线前自查');
  assert.equal(p1.goal, '把三个仓都过一遍');
  assert.equal(p1.statusLabel, '进行中');
  assert.equal(p1.tasks.length, 3);
  assert.equal(p1.tasks[0].statusLabel, TASK_STATUS_LABEL.done);
  assert.equal(p1.tasks[0].summary, '全部通过');
  assert.equal(p1.tasks[1].label, '补 一个 用例', '缺 label 用 prompt 前 80 字');
  assert.equal(p1.tasks[1].statusLabel, '待复核');
  assert.equal(p1.tasks[1].summary, '', '空 summary 不显示占位字符');
  assert.equal(p1.tasks[2].status, 'pending', '未知任务状态兜底 pending');
  assert.equal(p1.tasks[2].label, '未命名任务');
  assert.equal(p2.title, '未命名计划');
  assert.equal(p2.statusLabel, '进行中');
  assert.deepEqual(p2.tasks, []);
});

test('orchestrator-view: relTimeText 文案与边界', () => {
  assert.equal(relTimeText(NOW, NOW - 5_000), '刚刚');
  assert.equal(relTimeText(NOW, NOW - 59_000), '刚刚');
  assert.equal(relTimeText(NOW, NOW - 60_000), '1 分钟前');
  assert.equal(relTimeText(NOW, NOW - 3 * 60_000), '3 分钟前');
  assert.equal(relTimeText(NOW, NOW - 2 * 3600_000), '2 小时前');
  assert.equal(relTimeText(NOW, NOW - 25 * 3600_000), '1 天前');
  assert.equal(relTimeText(NOW, NOW - 45 * 86400_000), '1 个月前');
  assert.equal(relTimeText(NOW, NOW - 400 * 86400_000), '1 年前');
  assert.equal(relTimeText(NOW, NOW + 100_000), '刚刚', '时钟偏差不显示负数');
  assert.equal(relTimeText(NOW, 0), '', '无时间戳返回空串');
  assert.equal(relTimeText(NOW, undefined), '');
  assert.equal(relTimeText(undefined, NOW), '');
  // 会话行的 timeText 用同样的 relative 文案
  const m = buildDashboardModel(snap([{ projectId: 'p', project: 'A', sessions: [{ id: 's', updatedAt: NOW - 120_000 }] }]), NOW);
  assert.equal(m.projects[0].sessions[0].timeText, '2 分钟前');
});

test('orchestrator-view: 状态文案表齐全（中文 key 供 t() 翻译）', () => {
  assert.equal(SESSION_STATUS_LABEL.running, '在跑');
  assert.equal(SESSION_STATUS_LABEL.question, '等待回答');
  assert.equal(SESSION_STATUS_LABEL.approval, '等待审批');
  assert.equal(SESSION_STATUS_LABEL.idle, '空闲');
});

test('0.42.1：Super-Agent 不再是右栏 kind，RAIL_KINDS 回到 6 个（0.41.3 口径）', () => {
  assert.deepEqual(RAIL_KINDS, ['artifact', 'browser', 'subagent', 'launcher', 'files', 'tasks']);
  assert.equal(RAIL_KINDS.includes('superagent'), false, 'superagent 不得再当右栏 kind');
  // 右栏归约层直接拒：拿 superagent 开 tab 不生成任何 tab
  const r = openRailTab(emptyRail(), { kind: 'superagent' });
  assert.equal(r.ok, false);
  assert.equal(r.rail.tabs.length, 0);
  // railTabLabel 不再有 superagent 专属分支：走「没标题的面板」兜底文案
  assert.equal(railTabLabel({ kind: 'superagent' }), '面板');
  assert.equal(railTabLabel({ kind: 'superagent', title: '随便写' }), '随便写');
  // 其它 kind 不受影响
  assert.equal(railTabLabel({ kind: 'subagent', title: '审查员' }), '审查员');
  const launched = openLauncherTab(emptyRail());
  assert.equal(activeRailTab(launched).kind, 'launcher');
});

/* ---------- 0.42.1 独立整页：总控会话过滤 / 对话过滤 / 任务进度模型 ---------- */

const SA_SID = 'sa-session-1';

function saSnap(projects, plans = []) {
  return {
    settings: { enabled: true, name: '小总', avatarDataUrl: '' },
    at: NOW,
    projects,
    plans
  };
}

test('0.42.1：总控会话从会话列表 / 缓存里彻底过滤掉（包括 dashboard 里那一份）', () => {
  const list = [
    { id: 's1', title: '部署接口服务' },
    { id: SA_SID, title: 'Super-Agent' },
    { id: 's2', title: '批量抓取' }
  ];
  assert.deepEqual(withoutSuperAgentSessions(list, SA_SID).map((s) => s.id), ['s1', 's2']);
  // 传 null / 空串 → 原样返回（没开关时不能误删）
  assert.deepEqual(withoutSuperAgentSessions(list, null).map((s) => s.id), ['s1', SA_SID, 's2']);
  assert.deepEqual(withoutSuperAgentSessions(list, '').map((s) => s.id), ['s1', SA_SID, 's2']);
  assert.deepEqual(withoutSuperAgentSessions(null, SA_SID), [], '空列表不报错');
  // 新数组，不共享调用方的 list
  const out = withoutSuperAgentSessions(list, SA_SID);
  out.push({ id: 'x' });
  assert.equal(list.length, 3);

  // 任务进度模型内部的 sessions 也照滤（「全部会话」tab 用），并记住总控会话挂在哪个项目下
  const m = buildTaskProgressModel(saSnap([
    { projectId: 'p1', project: 'fcloud-fc', sessions: [{ id: 's1' }, { id: SA_SID }] },
    { projectId: 'p2', project: 'rcw-geo', sessions: [{ id: 's2' }] }
  ]), { superAgentSessionId: SA_SID, now: NOW });
  assert.deepEqual(m.projects[0].sessions.map((s) => s.id), ['s1']);
  assert.deepEqual(m.projects[1].sessions.map((s) => s.id), ['s2']);
  assert.equal(m.superAgentSessionId, SA_SID);
  assert.equal(m.superAgentProjectId, 'p1', '侧栏未展开项目靠它把 sessionCount 多出来的 1 减掉');
  assert.equal(m.workspaceCount, 2, '顶部「统管 N 个工作区」');
  assert.equal(m.counts.sessions, 2);
});

test('0.42.3：唤醒包（系统指令）不上屏，非空唤醒总结回复标记 autoReport 保留上屏', () => {
  const wake = `${WAKE_MESSAGE_PREFIX}本批共 3 条事件：任务 t1 已完成`;
  assert.equal(isAutoWakeMessage({ role: 'user', content: wake }), true);
  assert.equal(isAutoWakeMessage({ role: 'user', content: '现在进度怎么样？' }), false);
  assert.equal(isAutoWakeMessage({ role: 'assistant', content: wake }), false, '只看 user 行');
  assert.equal(isAutoWakeMessage(null), false);

  const messages = [
    { role: 'user', content: '现在各个项目进展怎么样？' },
    { role: 'assistant', content: '两个任务在运行，一个等你审批。' },
    { role: 'user', content: wake },
    { role: 'assistant', content: 'fcloud-fc 部署完成，全部校验通过。' },
    { role: 'notice', content: '提示类不进气泡' },
    { role: 'user', content: '再帮我盯一下 rcw-geo' },
    { role: 'assistant', content: '好。' }
  ];
  const shown = filterSuperAgentChat(messages);
  assert.deepEqual(shown.map((m) => m.role), ['user', 'assistant', 'assistant', 'user', 'assistant']);
  assert.equal(shown[2].content, 'fcloud-fc 部署完成，全部校验通过。');
  assert.equal(shown[2].autoReport, true, '唤醒总结标记 autoReport');
  assert.equal(shown.some((m) => String(m.content).includes(WAKE_MESSAGE_PREFIX)), false, '系统唤醒包不上屏');
  assert.deepEqual(filterSuperAgentChat(undefined), []);
  assert.deepEqual(filterSuperAgentChat(null), []);

  // 空唤醒助手消息（仅静默记账）与「（内部记录：…）」不上屏，非空总结保留
  const multi = [
    { role: 'user', content: '帮我盯着' },
    { role: 'assistant', content: '好。' },
    { role: 'user', content: '唤醒事件正文…', source: 'super-agent-wake' },
    { role: 'assistant', content: '   ' },
    { role: 'assistant', content: '（内部记录：重复复核，跳过）' },
    { role: 'assistant', content: '实验报告已核对完成。' },
    { role: 'user', content: '再问一句' },
    { role: 'assistant', content: '真人这轮的回复。' }
  ];
  const shown2 = filterSuperAgentChat(multi);
  assert.deepEqual(shown2.map((m) => m.content), ['帮我盯着', '好。', '实验报告已核对完成。', '再问一句', '真人这轮的回复。']);
  assert.equal(shown2[2].autoReport, true);
  assert.equal(shown2[4].autoReport, undefined);
  assert.equal(isAutoWakeMessage({ role: 'user', content: 'x', source: 'super-agent-wake' }), true, 'source 字段也识别');

  // 切回页面重接正在跑的回合：磁盘末尾未落定空占位被实时流原位替换，绝不渲染出两个头像
  const reattached = mergeLiveStreamIntoChat(
    [
      { role: 'user', content: '现在看看' },
      { role: 'assistant', content: '', interrupted: true, trace: [{ tool: 'session_overview', status: 'ok' }] }
    ],
    { role: 'assistant', content: '', streaming: true, events: [{ type: 'tool', id: 'c2', name: 'plan_status', status: 'running' }] }
  );
  assert.equal(reattached.length, 2, '原位替换末尾占位，不会多出第二个助手头像');
  assert.equal(reattached[1].streaming, true);
  assert.equal(reattached[1].trace.length, 1);

  // 末尾是已完成的正常回复时，新来的后台唤醒流追加为一条新气泡
  const appended = mergeLiveStreamIntoChat(
    [{ role: 'user', content: 'hi' }, { role: 'assistant', content: '已完成。', interrupted: false }],
    { role: 'assistant', content: '', streaming: true, autoReport: true, events: [] }
  );
  assert.equal(appended.length, 3);
  assert.equal(appended[2].streaming, true);

  // 左栏那一行的副标题 / 未读数字徽标（审批 > 待核对 > 运行中 > 未读汇报 > 待命）
  assert.equal(SA_TEXT.awaitingApproval, '{title}等你批准');
  const summary = buildSuperAgentRowSummary({
    approval: [{ id: 'c1', title: '修复总控派发任务的权限问题' }, { id: 'c2', title: '另一个' }],
    review: [{ id: 'rv1', title: '核对卡' }],
    running: [], reports: []
  });
  assert.equal(summary.subtitleKey, SA_TEXT.awaitingApproval);
  assert.deepEqual(summary.subtitleVars, { title: '修复总控派发任务的权限问题' });
  assert.equal(summary.badgeCount, 2, '待审批数当徽标');
  // 无审批有待核对 → 待核对优先于运行中
  const sRev = buildSuperAgentRowSummary({ approval: [], review: [{ id: 'rv1', title: 'Java 实验报告' }], running: [{ id: 'r1' }], reports: [] });
  assert.equal(sRev.subtitleKey, SA_TEXT.awaitingReview);
  assert.deepEqual(sRev.subtitleVars, { title: 'Java 实验报告' });
  assert.equal(sRev.badgeCount, 1);
  // 没审批/待核对有在跑 → 正在处理 N 个任务，不给徽标
  const s2 = buildSuperAgentRowSummary({ approval: [], review: [], running: [{ id: 'r1' }], reports: [] });
  assert.equal(s2.subtitleKey, SA_TEXT.runningNow);
  assert.deepEqual(s2.subtitleVars, { n: 1 });
  assert.equal(s2.badgeCount, 0);
  // 只有自动汇报 → 新进展数字；什么都没有 → 待命中
  const s3 = buildSuperAgentRowSummary({ approval: [], review: [], running: [], reports: [{ id: 'a' }, { id: 'b' }] });
  assert.equal(s3.subtitleKey, SA_TEXT.unreadNow);
  assert.equal(s3.badgeCount, 2);
  assert.equal(buildSuperAgentRowSummary({}).subtitleKey, SA_TEXT.idleNow);
});

test('0.42.3：plans → 任务进度模型（待审批 / 待核对 / 运行中 / 最近完成 / 已归档）', () => {
  const snapshot = saSnap(
    [{ projectId: 'p1', project: 'fcloud-fc', sessions: [{ id: 's1' }, { id: 's2' }, { id: SA_SID }] }],
    [
      // 待核对：有 needs-review 步（非真实权限/提问审批）
      { id: 'pl1', title: '修复总控派发任务的权限问题', status: 'active',
        createdAt: NOW - 12 * 60_000, updatedAt: NOW - 60_000,
        tasks: [
          { id: 't1', sessionId: 's1', projectId: 'p1', label: '定位根因', status: 'done', updatedAt: NOW - 400_000 },
          { id: 't2', sessionId: 's1', projectId: 'p1', label: '修改权限与审批归属', status: 'done', updatedAt: NOW - 300_000 },
          { id: 't3', sessionId: 's1', projectId: 'p1', label: '运行测试', status: 'done', updatedAt: NOW - 200_000 },
          { id: 't4', sessionId: 's1', projectId: 'p1', label: '提交并发布', status: 'needs-review',
            resultSummary: '聊好了等你核对', updatedAt: NOW - 60_000 }
        ],
        inbox: [
          { id: 'i1', taskId: 't4', sessionId: 's1', kind: 'needs-review', text: '需要核对提交', at: NOW - 60_000 },
          { id: 'i2', taskId: 't1', sessionId: 's1', kind: 'intake', text: '派活记录', at: NOW - 500_000 }
        ] },
      // 运行中：pending / running 混合
      { id: 'pl2', title: '批量抓取地区页面数据', status: 'active',
        createdAt: NOW - 26 * 60_000, updatedAt: NOW - 30_000,
        tasks: [
          { id: 'a', sessionId: 's2', label: '生成地区清单', status: 'done', updatedAt: NOW - 900_000 },
          { id: 'b', sessionId: 's2', label: '抓取页面', status: 'running', updatedAt: NOW - 30_000 },
          { id: 'c', sessionId: 's2', label: '汇总报告', status: 'pending' }
        ] },
      // 运行中（另一条）：只有 dispatched / 未知 → 也算在跑
      { id: 'pl2b', title: '制作本周短视频', status: 'active', createdAt: NOW - 8 * 60_000,
        updatedAt: NOW - 10_000,
        tasks: [
          { id: 'x1', sessionId: 's2', label: '选题与脚本', status: 'dispatched', updatedAt: NOW - 10_000 },
          { id: 'x2', sessionId: 's2', prompt: '合成视频', status: 'weird' }
        ] },
      // 最近完成：全部终态且至少一个 done
      { id: 'pl3', title: '部署接口服务', status: 'active', createdAt: NOW - 6 * 60_000,
        updatedAt: NOW - 20_000, tasks: [{ id: 'd', projectId: 'p1', label: '跑完', status: 'done', updatedAt: NOW - 20_000 }] },
      // 最近完成（finish_plan 标为 done，即使历史步骤残留 needs-review 也归入最近完成）
      { id: 'pl3b', title: '已完结计划', status: 'done', createdAt: NOW - 9 * 60_000,
        updatedAt: NOW - 15_000, tasks: [{ id: 'd2', projectId: 'p1', label: '旧步骤', status: 'needs-review', updatedAt: NOW - 15_000 }] },
      // 已归档：plan 被取消
      { id: 'pl4', title: '被取消的计划', status: 'cancelled',
        tasks: [{ id: 'e', label: 'a', status: 'done' }] },
      // 已归档：全失败 / 全取消
      { id: 'pl5', title: '全失败的', status: 'active',
        tasks: [{ id: 'f', label: 'a', status: 'failed' }, { id: 'g', label: 'b', status: 'cancelled' }] },
      // 整张卡都是总控自己的会话 → 不显示
      { id: 'pl6', title: '脏数据', status: 'active',
        tasks: [{ id: 'h', sessionId: SA_SID, label: 'x', status: 'running' }] }
    ]
  );
  const m = buildTaskProgressModel(snapshot, { superAgentSessionId: SA_SID, now: NOW });

  assert.deepEqual(m.approval, [], '没有真实权限/提问审批时待审批为空');
  assert.deepEqual(m.review.map((c) => c.id), ['pl1']);
  const rev = m.review[0];
  assert.equal(rev.title, '修复总控派发任务的权限问题');
  assert.equal(rev.projectName, 'fcloud-fc');
  assert.equal(rev.projectId, 'p1');
  assert.equal(rev.sessionId, 's1');
  assert.equal(rev.groupKey, 'review');
  assert.deepEqual(rev.progress, { done: 3, total: 4, text: '3/4 步' }, '进度 = done/total 步');
  assert.deepEqual(rev.steps.map((s) => s.mark), ['✓', '✓', '✓', '•'], '步骤清单 ✓ / • / ○');
  assert.deepEqual(rev.steps.map((s) => s.status), ['done', 'done', 'done', 'needs-review']);
  assert.equal(rev.steps[3].label, '提交并发布');
  assert.equal(rev.steps[3].summary, '聊好了等你核对');
  assert.equal(rev.timeText, '1 分钟前', '卡片右上角是相对时间');
  assert.ok(rev.durationMs > 0);

  assert.deepEqual(m.running.map((c) => c.id), ['pl2b', 'pl2'], '同组按 updatedAt 降序');
  const runA = m.running.find((c) => c.id === 'pl2');
  assert.equal(runA.projectName, 'fcloud-fc', 'projectId 缺时靠 sessionId 反查项目名');
  assert.deepEqual(runA.progress, { done: 1, total: 3, text: '1/3 步' });
  assert.deepEqual(runA.steps.map((s) => s.mark), ['✓', '•', '○'], 'done ✓ / 运行中 • / 待做 ○');
  assert.deepEqual(runA.steps.map((s) => s.status), ['done', 'running', 'pending']);
  const runB = m.running.find((c) => c.id === 'pl2b');
  assert.deepEqual(runB.steps.map((s) => s.status), ['running', 'pending'], 'dispatched 当 running、未知当 pending');
  assert.equal(runB.steps[1].label, '合成视频', '缺 label 用 prompt 兜底');

  assert.deepEqual(m.completed.map((c) => c.id), ['pl3b', 'pl3']);
  assert.equal(m.completed.find((c) => c.id === 'pl3').durationText, '5 分钟', 'createdAt → updatedAt 的跨度');
  assert.equal(m.completed.find((c) => c.id === 'pl3').progress.done, 1);

  assert.deepEqual(m.archived.map((c) => c.id).sort(), ['pl4', 'pl5']);
  assert.equal([...m.approval, ...m.review, ...m.running, ...m.completed, ...m.archived].some((c) => c.id === 'pl6'), false,
    '整张卡都是总控会话的脏数据不显示');

  // inbox → 自动汇报（只留终态 / 待核对类事件；intake 不进）
  assert.equal(m.reports.length, 1);
  assert.equal(m.reports[0].projectName, 'fcloud-fc');
  assert.equal(m.reports[0].taskLabel, '提交并发布');
  assert.equal(m.reports[0].kind, 'needs-review');
  assert.equal(m.reports[0].text, '需要核对提交');

  // 计数
  assert.equal(m.counts.approval, 0);
  assert.equal(m.counts.review, 1);
  assert.equal(m.counts.running, 2);
  assert.equal(m.counts.completed, 2);
  assert.equal(m.counts.archived, 2);
  assert.equal(m.counts.projects, 1);
  assert.equal(m.counts.sessions, 2, '总控会话不算在会话计数里');
});

test('0.42.1：buildTaskProgressModel 空输入 / 缺字段容错；durationTextOf 文案', () => {
  for (const input of [undefined, null, {}, { plans: 'x' }, { plans: [null] }]) {
    const m = buildTaskProgressModel(input, { superAgentSessionId: SA_SID });
    assert.deepEqual([m.approval.length, m.running.length, m.completed.length, m.archived.length], [0, 0, 0, 0]);
    assert.equal(m.workspaceCount, 0);
    assert.equal(m.superAgentProjectId, '');
  }
  // 项目 / plan 里缺字段、null 不报错
  const junk = buildTaskProgressModel({ projects: [null, { sessions: null }], plans: [{}, null] }, { superAgentSessionId: SA_SID, now: NOW });
  assert.ok(junk.workspaceCount >= 1);
  assert.equal(junk.running.length, 1, '空 plan 当运行中 0/0 步');
  assert.equal(junk.running[0].title, '未命名计划');
  // 一个 plan 没任务 → 当运行中（0/0 步），不报错也不掉
  const m = buildTaskProgressModel({ plans: [{ id: 'pl', title: '', status: 'active' }] }, { now: NOW });
  assert.equal(m.running.length, 1);
  assert.equal(m.running[0].title, '未命名计划');
  assert.deepEqual(m.running[0].progress, { done: 0, total: 0, text: '0/0 步' });
  assert.deepEqual(m.running[0].steps, []);
  // 耗时文案
  assert.equal(durationTextOf(0), '');
  assert.equal(durationTextOf(-1), '');
  assert.equal(durationTextOf(undefined), '');
  assert.equal(durationTextOf(30_000), '刚刚');
  assert.equal(durationTextOf(6 * 60_000), '6 分钟');
  assert.equal(durationTextOf(2 * 3600_000), '2 小时');
  assert.equal(durationTextOf(3 * 86400_000), '3 天');
});

test('0.42.6：cancelled 步骤不占进度分母 + liveSessions 正在运行/待审批会话并入右栏且不重复', () => {
  const snapshot = {
    at: NOW,
    projects: [
      { projectId: 'p1', project: 'media-auto-fc', path: 'D:/media-auto-fc', sessions: [] },
      { projectId: 'p2', project: 'fc客户端-fc', path: 'D:/fc-client', sessions: [] }
    ],
    liveSessions: [
      {
        sessionId: 's-plan', projectId: 'p1', title: 'boss 直聘自动化',
        running: true, stopping: false, currentTool: 'browser_click', lastTool: 'browser_click',
        toolCount: 6, activityLabel: 'Calling browser_click…', startedAt: NOW - 120_000,
        waitingApprovals: 0, waitingQuestions: 0
      },
      {
        sessionId: 's-manual', projectId: 'p2', title: 'finalcheck 和 antigravity 嵌入',
        running: true, stopping: false, currentTool: 'grep_code', lastTool: 'grep_code',
        toolCount: 3, activityLabel: 'Calling grep_code…', startedAt: NOW - 60_000,
        waitingApprovals: 0, waitingQuestions: 0
      },
      {
        sessionId: 's-wait', projectId: 'p2', title: 'fc-1',
        running: true, stopping: false, currentTool: 'run_command', lastTool: 'run_command',
        toolCount: 2, activityLabel: '', startedAt: NOW - 90_000,
        waitingApprovals: 1, waitingQuestions: 0, pendingApprovalSummary: 'git push'
      },
      {
        sessionId: SA_SID, projectId: 'p2', title: 'Super-Agent',
        running: true, currentTool: 'session_overview', toolCount: 1, startedAt: NOW - 5_000,
        waitingApprovals: 0, waitingQuestions: 0
      }
    ],
    plans: [
      {
        id: 'pl1', title: 'BOSS 续投', status: 'active',
        createdAt: NOW - 300_000, updatedAt: NOW - 10_000,
        tasks: [
          { id: 't-old', sessionId: 's-plan', projectId: 'p1', label: '旧任务', status: 'cancelled', updatedAt: NOW - 200_000 },
          { id: 't-new', sessionId: 's-plan', projectId: 'p1', label: '把剩下的 30 个投完', status: 'running', updatedAt: NOW - 10_000 }
        ]
      }
    ]
  };
  const m = buildTaskProgressModel(snapshot, { superAgentSessionId: SA_SID, now: NOW });
  assert.equal(m.running.length, 2, '1 个计划卡 + 1 个未归属计划的手动运行会话（不重复、不含总控自己）');
  const planCard = m.running.find((c) => c.id === 'pl1');
  assert.deepEqual(planCard.progress, { done: 0, total: 1, text: '0/1 步' }, 'cancelled 步骤不再占分母');
  const activeStep = planCard.steps.find((s) => s.id === 't-new');
  assert.match(activeStep.liveText, /browser_click/, '计划步骤挂上内存态实时工具');
  assert.match(activeStep.liveText, /6/, '带工具调用次数');

  const manualCard = m.running.find((c) => c.id === 'live-s-manual');
  assert.ok(manualCard, '手动开的运行中会话出现在右栏');
  assert.equal(manualCard.kind, 'live-session');
  assert.equal(manualCard.projectName, 'fc客户端-fc');
  assert.match(manualCard.liveSummary, /grep_code/);

  assert.equal(m.approval.length, 1);
  assert.equal(m.approval[0].id, 'live-s-wait');
  assert.match(m.approval[0].liveSummary, /git push/);
});

test('0.42.6：summarizeAgentActivity 单行实时工具折叠状态随工具调用同步更新', () => {
  const s1 = summarizeAgentActivity({ streaming: true, events: [{ type: 'thought', text: '先查状态', live: true }] });
  assert.equal(s1.visible, true);
  assert.equal(s1.running, true);
  assert.equal(s1.label, '思考中…');
  assert.equal(s1.stepCount, 0);

  const s2 = summarizeAgentActivity({
    streaming: true,
    events: [
      { type: 'thought', text: '先查状态', live: false },
      { type: 'tool', id: 'c1', name: 'session_overview', status: 'running' }
    ]
  });
  assert.equal(s2.label, '总览会话 · 全部工作区');
  assert.equal(s2.stepCount, 1);

  const s3 = summarizeAgentActivity({
    streaming: true,
    events: [
      { type: 'tool', id: 'c1', name: 'session_overview', status: 'ok', ms: 120 },
      { type: 'tool', id: 'c2', name: 'dispatch_task', args: '{"label":"BOSS 续投 100 份"}', status: 'running' }
    ]
  });
  assert.equal(s3.label, '派发任务 · BOSS 续投 100 份');
  assert.equal(s3.stepCount, 2);

  const s4 = summarizeAgentActivity({
    streaming: false,
    workedMs: 65_000,
    trace: [{ tool: 'session_overview', status: 'ok', ms: 100 }, { tool: 'dispatch_task', status: 'ok', ms: 200 }]
  });
  assert.equal(s4.running, false);
  assert.equal(s4.stepCount, 2);
  assert.match(s4.label, /已处理 2 步/);
});

test('0.42.3：Super-Agent 全部文案与实时状态具备完整英文翻译', () => {
  const allTables = [SA_TEXT, SESSION_STATUS_LABEL, PROJECT_STATE_LABEL, PLAN_STATUS_LABEL, TASK_STATUS_LABEL];
  const missing = [];
  for (const tbl of allTables) {
    for (const v of Object.values(tbl)) {
      if (!hasTranslation(v)) missing.push(v);
    }
  }
  assert.deepEqual(missing, [], `以下 Super-Agent 文案缺少英文翻译：${missing.join(', ')}`);

  setLanguage('en');
  try {
    assert.equal(t(SA_TEXT.progressTitle), 'Task progress');
    assert.equal(t(SA_TEXT.workspaces, { n: 8 }), 'Managing 8 workspaces');
    assert.equal(relTimeText(NOW, NOW - 5 * 60_000), '5m ago');
    assert.equal(durationTextOf(6 * 60_000), '6m');
    const enRunning = summarizeAgentActivity({
      streaming: true,
      events: [{ type: 'tool', id: 'c1', name: 'dispatch_task', args: '{"label":"BOSS 100"}', status: 'running' }]
    });
    assert.equal(enRunning.label, 'Dispatch task · BOSS 100');
    const enDone = summarizeAgentActivity({
      streaming: false,
      workedMs: 120_000,
      trace: [{ tool: 'session_overview', status: 'ok' }, { tool: 'dispatch_task', status: 'ok' }]
    });
    assert.equal(enDone.label, 'Completed 2 steps · 2m');
  } finally {
    setLanguage('zh');
  }
});

test('0.42.2：buildSuperAgentRowSummary 按 lastSeenReportAt 清除已读汇报红点，但保留待审批计数', () => {
  const model = {
    approval: [],
    running: [],
    reports: [
      { id: 'r1', at: 1000, taskLabel: '旧汇报' },
      { id: 'r2', at: 2000, taskLabel: '新汇报' }
    ]
  };
  assert.equal(buildSuperAgentRowSummary(model).badgeCount, 2);
  assert.equal(buildSuperAgentRowSummary(model, { lastSeenReportAt: 1500 }).badgeCount, 1);
  const allRead = buildSuperAgentRowSummary(model, { lastSeenReportAt: 2000 });
  assert.equal(allRead.badgeCount, 0);
  assert.equal(allRead.subtitleKey, SA_TEXT.idleNow);
  // 待审批不因已读而被清掉
  const withApproval = buildSuperAgentRowSummary({ ...model, approval: [{ title: '发版' }] }, { lastSeenReportAt: 9999 });
  assert.equal(withApproval.badgeCount, 1);
  assert.equal(withApproval.subtitleKey, SA_TEXT.awaitingApproval);
});

test('0.42.3：旧 needs-review 步骤绝不串台贴上实时态；同会话双步骤不重复贴实时态；真实提问/审批进待审批', () => {
  const snapshot = {
    at: NOW,
    projects: [{ projectId: 'p1', project: '一堆实验报告', sessions: [] }],
    liveSessions: [
      {
        sessionId: 's-exp', projectId: 'p1', title: '实验报告',
        running: true, stopping: false, currentTool: 'run_command', toolCount: 2,
        activityLabel: 'Waiting for gateway…', startedAt: NOW - 20_000,
        waitingApprovals: 0, waitingQuestions: 0
      },
      {
        sessionId: 's-ask', projectId: 'p1', title: '确认方案',
        running: true, stopping: false, currentTool: 'ask_user', toolCount: 1,
        activityLabel: '', startedAt: NOW - 10_000,
        waitingApprovals: 0, waitingQuestions: 1, pendingQuestionText: '要不要改数据库？'
      }
    ],
    plans: [
      {
        id: 'pl-review', title: '旧核对卡', status: 'active',
        createdAt: NOW - 60_000, updatedAt: NOW - 50_000,
        tasks: [
          { id: 'r1', sessionId: 's-exp', projectId: 'p1', label: '旧任务', status: 'needs-review', resultSummary: '上次超时' }
        ]
      },
      {
        id: 'pl-queue', title: '同会话双步', status: 'active',
        createdAt: NOW - 30_000, updatedAt: NOW - 10_000,
        tasks: [
          { id: 'q1', sessionId: 's-exp', projectId: 'p1', label: '第一步', status: 'running' },
          { id: 'q2', sessionId: 's-exp', projectId: 'p1', label: '第二步', status: 'dispatched' }
        ]
      },
      {
        id: 'pl-ask', title: '真实提问计划', status: 'active',
        createdAt: NOW - 15_000, updatedAt: NOW - 5_000,
        tasks: [
          { id: 'a1', sessionId: 's-ask', projectId: 'p1', label: '修改迁移脚本', status: 'running' }
        ]
      }
    ]
  };
  const m = buildTaskProgressModel(snapshot, { superAgentSessionId: SA_SID, now: NOW });
  assert.equal(m.review.length, 1);
  assert.equal(m.review[0].id, 'pl-review');
  assert.equal(m.review[0].steps[0].liveText, '', 'needs-review 旧步骤绝不串台挂实时工具状态');

  assert.equal(m.running.length, 1);
  assert.equal(m.running[0].id, 'pl-queue');
  assert.match(m.running[0].steps[0].liveText, /run_command/, '同会话第一条运行步骤挂实时状态');
  assert.equal(m.running[0].steps[1].liveText, '排队等待中…', '同会话第二条排队步骤显示排队等待中');

  assert.equal(m.approval.length, 1, '只有真正在等 ask_user 提问 / 权限审批的计划才进待审批');
  assert.equal(m.approval[0].id, 'pl-ask');
  assert.match(m.approval[0].liveSummary, /要不要改数据库/);
});
