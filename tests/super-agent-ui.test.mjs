// 0.42.0 Super-Agent（总控）渲染层纯逻辑测试：
//   · orchestrator-view.mjs：会话状态判定 / 排序 / plans 映射 / 空输入与缺字段容错
//   · rail-tabs.mjs：openSuperAgentTab（单例 tab）/ railTabLabel('superagent')
import test from 'node:test';
import assert from 'node:assert/strict';

import {
  buildDashboardModel, relTimeText, sessionStatusOf,
  SESSION_STATUS_LABEL, TASK_STATUS_LABEL
} from '../desktop/src/renderer/lib/orchestrator-view.mjs';
import {
  emptyRail, openRailTab, openSuperAgentTab, railTabLabel, activeRailTab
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

test('rail-tabs: superagent 是单例 kind，重复打开不堆 tab 且切过去', () => {
  let rail = openSuperAgentTab(emptyRail());
  assert.equal(rail.tabs.length, 1);
  assert.equal(rail.tabs[0].kind, 'superagent');
  assert.equal(rail.tabs[0].key, 'superagent');
  assert.equal(rail.activeKey, 'superagent');

  // 先切到别的 tab，再开一次 superagent → 复用已有的、只是切回去
  rail = openRailTab(rail, { kind: 'browser' }).rail;
  assert.equal(rail.activeKey, 'browser');
  rail = openSuperAgentTab(rail);
  assert.equal(rail.tabs.filter((t) => t.kind === 'superagent').length, 1);
  assert.equal(rail.activeKey, 'superagent');
  assert.equal(activeRailTab(rail).kind, 'superagent');
});

test('rail-tabs: railTabLabel 给 superagent 中文/英文原文 Super-Agent', () => {
  assert.equal(railTabLabel({ kind: 'superagent' }), 'Super-Agent');
  assert.equal(railTabLabel({ kind: 'superagent', title: '随便写' }), 'Super-Agent', '固定文案，不跟 title');
  // 有 title 的其它 kind 保持原行为（不被这次改动影响）
  assert.equal(railTabLabel({ kind: 'subagent', title: '审查员' }), '审查员');
});
