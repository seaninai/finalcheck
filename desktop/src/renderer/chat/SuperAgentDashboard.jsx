// 0.42.0 Super-Agent（总控）右栏看板：一眼看清「哪些项目 / 哪些会话在跑、在等谁、干到哪了」。
//
// 数据通道（主进程提供，见 preload 的 superAgent）：
//   y.superAgent.dashboard() → { settings, at, projects:[...], plans:[...] }
//   y.superAgent.onChanged(cb) → 主进程推变更（取消函数）
// 这里只读不写（没有写文件/系统调用）；纯逻辑（状态判定 / 排序 / 文案）在
// lib/orchestrator-view.mjs 里，已被单测钉住，这个组件只负责画。
// 注意：会话标题 / 最后一句 / 任务 summary 都是 AI 或用户的数据，不过 t()（它们不是界面文案，
// 碰巧和词典 key 撞上会被误译）；要 t() 的只有 lib 里的状态标签表和 SA_TEXT。
import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { t } from '../i18n/core.mjs';
import { buildDashboardModel, SA_TEXT } from '../lib/orchestrator-view.mjs';

const POLL_MS = 5000;

// 状态色点：在跑=金色转圈 / 等待=琥珀 / 空闲=灰
const DOT_TONE = {
  running: 'bg-goldSoft',
  stopping: 'bg-goldSoft/60',
  question: 'bg-amber-400',
  approval: 'bg-sky-400',
  idle: 'bg-mute/35'
};
const BADGE_TONE = {
  pending: 'bg-lift/[0.06] text-mute/70',
  running: 'bg-gold/[0.14] text-goldSoft',
  done: 'bg-jade/[0.14] text-jade',
  'needs-review': 'bg-amber-500/15 text-amber-400',
  failed: 'bg-red-500/15 text-red-400',
  cancelled: 'bg-lift/[0.06] text-mute/50'
};
const PLAN_TONE = {
  active: 'bg-gold/[0.14] text-goldSoft',
  done: 'bg-jade/[0.14] text-jade',
  dropped: 'bg-lift/[0.06] text-mute/50'
};

function SpinDot({ tone = 'bg-goldSoft' }) {
  return (
    <svg width="11" height="11" viewBox="0 0 24 24" aria-hidden="true" className="shrink-0 animate-spin motion-reduce:animate-none">
      <circle cx="12" cy="12" r="9" fill="none" stroke="currentColor" strokeOpacity="0.25" strokeWidth="3" />
      <path d="M21 12a9 9 0 0 0-9-9" fill="none" stroke="currentColor" strokeWidth="3" strokeLinecap="round" />
    </svg>
  );
}

/** 小徽标（等回答 / 等审批 / 后台任务）—— 0 不画 */
function Chip({ tone, children, title }) {
  return (
    <span title={title}
      className={`shrink-0 rounded px-1.5 py-0.5 text-[10px] leading-none tabular-nums ${tone}`}>
      {children}
    </span>
  );
}

function SessionRow({ session }) {
  const running = session.statusKey === 'running' || session.statusKey === 'stopping';
  return (
    <div data-testid="sa-session" data-session-id={session.id} data-status={session.statusKey}
      className={`flex items-start gap-2 rounded-lg px-2 py-1.5 transition-colors hover:bg-lift/[0.045] ${
        session.archived ? 'opacity-50' : ''}`}>
      {/* 状态槽：在跑转圈，其余用色点 */}
      <span className="mt-1 w-3 shrink-0 flex items-center justify-center text-goldSoft">
        {running
          ? <SpinDot />
          : <span title={t(session.statusLabel)} className={`block w-1.5 h-1.5 rounded-full ${DOT_TONE[session.statusKey] || DOT_TONE.idle}`} />}
      </span>
      <div className="min-w-0 flex-1">
        <div className="flex items-center gap-1.5 min-w-0">
          <span className="min-w-0 flex-1 truncate text-[12px] text-ink/85">{session.title}</span>
          {session.unread ? <span title={t(SA_TEXT.unread)} className="shrink-0 w-1.5 h-1.5 rounded-full bg-jade" /> : null}
          {session.timeText ? <span className="shrink-0 text-[10px] text-mute/45 tabular-nums">{t(session.timeText)}</span> : null}
        </div>
        <div className="mt-0.5 flex flex-wrap items-center gap-1">
          <span className={`text-[10.5px] ${running ? 'text-goldSoft' : 'text-mute/55'}`}>{t(session.statusLabel)}</span>
          {session.tool ? (
            <span className="min-w-0 max-w-[160px] truncate font-mono text-[10.5px] text-mute/50" title={session.tool}>{session.tool}</span>
          ) : null}
          {session.waitingQuestions > 0 ? (
            <Chip tone="bg-amber-500/15 text-amber-400" title={t(SA_TEXT.askChipTitle, { n: session.waitingQuestions })}>
              {t(SA_TEXT.askChip, { n: session.waitingQuestions })}
            </Chip>
          ) : null}
          {session.waitingApprovals > 0 ? (
            <Chip tone="bg-sky-500/15 text-sky-300" title={t(SA_TEXT.approvalChipTitle, { n: session.waitingApprovals })}>
              {t(SA_TEXT.approvalChip, { n: session.waitingApprovals })}
            </Chip>
          ) : null}
          {session.bgRunning > 0 ? (
            <Chip tone="bg-lift/[0.06] text-mute/65" title={t(SA_TEXT.bgChipTitle)}>
              {t(SA_TEXT.bgChip, { n: session.bgRunning })}
            </Chip>
          ) : null}
          {session.archived ? <span className="text-[10px] text-mute/40">{t(SA_TEXT.archived)}</span> : null}
        </div>
        {session.lastText ? (
          <div className="mt-0.5 line-clamp-2 text-[11px] leading-snug text-mute/65" title={session.lastText}>
            {session.lastText}
          </div>
        ) : null}
      </div>
    </div>
  );
}

/**
 * 右栏的 Super-Agent 面板。
 * y = window.finalcheck（浏览器直开时为 undefined → 出降级文案）。
 */
export function SuperAgentDashboard({ y }) {
  const [snapshot, setSnapshot] = useState(null);
  const [error, setError] = useState('');
  const aliveRef = useRef(true);
  const hasApi = !!(y && y.superAgent && typeof y.superAgent.dashboard === 'function');

  const pull = useCallback(async () => {
    if (!hasApi) return;
    try {
      const r = await y.superAgent.dashboard();
      if (!aliveRef.current) return;
      setSnapshot(r && typeof r === 'object' ? r : {});
      setError('');
    } catch (e) {
      if (aliveRef.current) setError(String(e?.message || e));
    }
  }, [y, hasApi]);

  useEffect(() => {
    aliveRef.current = true;
    if (!hasApi) return undefined;
    void pull();
    // 主进程推变更 → 立刻重拉（自己有节流：同一 tick 内多次触发只拉一次）
    let pending = false;
    const off = y.superAgent.onChanged?.(() => {
      if (pending) return;
      pending = true;
      setTimeout(() => { pending = false; void pull(); }, 60);
    });
    // 兜底轮询：有些变更（后台任务结束等）没有推事件，5 秒兜一拍
    const timer = setInterval(() => { void pull(); }, POLL_MS);
    return () => {
      aliveRef.current = false;
      clearInterval(timer);
      try { off?.(); } catch { /* 取消订阅失败不影响卸载 */ }
    };
  }, [y, hasApi, pull]);

  const model = useMemo(() => buildDashboardModel(snapshot), [snapshot]);

  if (!hasApi) {
    return (
      <div data-testid="sa-dashboard" data-sa-unavailable="1"
        className="flex-1 px-6 py-10 text-center text-[12px] leading-relaxed text-mute/50">
        {t(SA_TEXT.dashboardUnavailable)}
      </div>
    );
  }

  const { projects, plans, counts } = model;
  const noProjects = projects.length === 0;
  const noSessions = noProjects || projects.every((p) => p.sessions.length === 0);

  return (
    <div data-testid="sa-dashboard" className="flex-1 min-h-0 overflow-y-auto px-2.5 py-2">
      {/* 顶部：头像 + 名字 + 开关状态 + 计数 */}
      <div className="mb-2 flex items-center gap-2 rounded-xl bg-lift/[0.035] px-2.5 py-2">
        {model.settings.avatarDataUrl
          ? <img src={model.settings.avatarDataUrl} alt="" className="w-8 h-8 shrink-0 rounded-full object-cover" />
          : <span aria-hidden="true" className="w-8 h-8 shrink-0 rounded-full flex items-center justify-center bg-gold/[0.14] text-[14px] text-goldSoft">◎</span>}
        <div className="min-w-0 flex-1">
          <div className="truncate text-[13px] font-medium text-ink/90">{model.settings.name}</div>
          <div className="mt-0.5 flex items-center gap-1.5 text-[10.5px] text-mute/55">
            <span className={`w-1.5 h-1.5 rounded-full ${model.settings.enabled ? 'bg-jade' : 'bg-mute/40'}`} />
            <span>{model.settings.enabled ? t(SA_TEXT.enabled) : t(SA_TEXT.disabled)}</span>
            {counts.total > 0 ? (
              <span className="tabular-nums">{t(SA_TEXT.counts, { r: counts.running, w: counts.waiting, n: counts.total })}</span>
            ) : null}
          </div>
        </div>
      </div>

      {error ? (
        <div role="alert" className="mb-2 rounded-lg bg-red-500/10 border border-red-500/30 px-2.5 py-1.5 text-[11px] text-red-300">
          {t(SA_TEXT.dashboardLoadFailed, { msg: error })}
        </div>
      ) : null}

      {/* 项目 → 会话 */}
      {noSessions ? (
        <div className="px-3 py-8 text-center text-[12px] leading-relaxed text-mute/50">
          {t(SA_TEXT.noSessions)}<br />{t(SA_TEXT.noSessionsHint)}
        </div>
      ) : (
        projects.map((p) => (
          <div key={p.projectId || p.name} data-testid="sa-project" className="mb-2">
            <div className="flex items-center gap-1.5 px-1.5 py-1 min-w-0">
              <span className="min-w-0 flex-1 truncate text-[11px] font-medium uppercase tracking-[0.06em] text-mute/60" title={p.path || p.name}>
                {p.name}
              </span>
              <span className="shrink-0 text-[10.5px] text-mute/45">{t(p.stateLabel)}</span>
              {p.stateTimeText ? <span className="shrink-0 text-[10px] text-mute/35 tabular-nums">{t(p.stateTimeText)}</span> : null}
            </div>
            {p.stateNote ? (
              <div className="px-1.5 pb-1 line-clamp-2 text-[10.5px] leading-snug text-mute/50">{p.stateNote}</div>
            ) : null}
            {p.sessions.length === 0 ? (
              <div className="px-2 py-1 text-[10px] text-mute/35">{t(SA_TEXT.projectNoSessions)}</div>
            ) : (
              <div className="ml-1 border-l border-lift/[0.07] pl-1">
                {p.sessions.map((s) => <SessionRow key={s.id} session={s} />)}
              </div>
            )}
          </div>
        ))
      )}

      {/* 计划 / 任务 */}
      <div className="mt-3 mb-1 flex items-center justify-between px-1.5">
        <span className="text-[11px] font-medium uppercase tracking-[0.06em] text-mute/60">{t(SA_TEXT.plansTitle)}</span>
        <span className="text-[10.5px] text-mute/40 tabular-nums">{plans.length ? t(SA_TEXT.planCount, { n: plans.length }) : ''}</span>
      </div>
      {plans.length === 0 ? (
        <div className="px-2 py-3 text-center text-[11.5px] text-mute/40">{t(SA_TEXT.noPlans)}</div>
      ) : (
        plans.map((plan) => (
          <div key={plan.id || plan.title} data-testid="sa-plan" className="mb-2 rounded-xl border border-lift/[0.07] bg-lift/[0.02] px-2 py-1.5">
            <div className="flex items-center gap-1.5 min-w-0">
              <span className="min-w-0 flex-1 truncate text-[12px] text-ink/85">{plan.title}</span>
              <span className={`shrink-0 rounded px-1.5 py-0.5 text-[10px] leading-none ${PLAN_TONE[plan.status] || PLAN_TONE.active}`}>
                {t(plan.statusLabel)}
              </span>
            </div>
            {plan.goal ? <div className="mt-0.5 line-clamp-2 text-[10.5px] leading-snug text-mute/55">{plan.goal}</div> : null}
            {plan.tasks.length === 0 ? (
              <div className="mt-1 text-[10.5px] text-mute/35">{t(SA_TEXT.noTasks)}</div>
            ) : (
              <ul className="mt-1 space-y-0.5">
                {plan.tasks.map((task) => (
                  <li key={task.id || task.label} data-testid="sa-task" data-status={task.status}
                    className="flex items-start gap-1.5 rounded-lg px-1 py-0.5">
                    <span className={`mt-[3px] shrink-0 rounded px-1.5 py-0.5 text-[10px] leading-none ${BADGE_TONE[task.status] || BADGE_TONE.pending}`}>
                      {t(task.statusLabel)}
                    </span>
                    <div className="min-w-0 flex-1">
                      <div className="truncate text-[11.5px] text-ink/80">{task.label}</div>
                      {task.summary ? (
                        <div className="line-clamp-2 text-[10.5px] leading-snug text-mute/55">{task.summary}</div>
                      ) : null}
                    </div>
                  </li>
                ))}
              </ul>
            )}
          </div>
        ))
      )}

      <div className="px-1.5 pb-1 pt-2 text-[10px] text-mute/35">
        {t(SA_TEXT.dashboardFoot)}
      </div>
    </div>
  );
}

export default SuperAgentDashboard;
