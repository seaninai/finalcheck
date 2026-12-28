// Super-Agent 右侧「任务进度」看板：待审批 / 运行中 / 最近完成 / 已归档
// 纯展示组件：数据由 buildTaskProgressModel 算好，这里只负责渲染和事件回调。
// 0.43.0：最近完成默认折叠 + 可逐条隐藏（用户反馈「做完的任务堆在右栏」）。
//        隐藏只影响看板显示，不动 plan 本身；记在本机 localStorage，重启后仍生效。
import React, { useState } from 'react';
import { t } from '../i18n/core.mjs';
import { useLanguage } from '../i18n/index.jsx';
import { SA_TEXT, completedDismissKey, pruneDismissedKeys } from '../lib/orchestrator-view.mjs';

const DISMISS_KEY = 'fc.superAgent.dismissedPlans';

function readDismissed() {
  try {
    const raw = globalThis.localStorage?.getItem(DISMISS_KEY);
    const arr = raw ? JSON.parse(raw) : [];
    return new Set(Array.isArray(arr) ? arr.map(String) : []);
  } catch { return new Set(); }
}

function writeDismissed(set) {
  try { globalThis.localStorage?.setItem(DISMISS_KEY, JSON.stringify([...set])); } catch { /* 隐私模式/测试环境：本次会话内仍生效 */ }
}

function ProgressBar({ progress }) {
  const total = Math.max(0, Number(progress?.total) || 0);
  const done = Math.max(0, Number(progress?.done) || 0);
  const pct = total > 0 ? Math.min(100, Math.round((done / total) * 100)) : 0;
  return (
    <div className="mt-2 h-1 w-full overflow-hidden rounded-full bg-lift/[0.09]" role="presentation">
      <div className="h-1 rounded-full bg-gold/70 transition-[width] duration-300" style={{ width: `${pct}%` }} />
    </div>
  );
}

function StepsList({ steps }) {
  if (!Array.isArray(steps) || steps.length === 0) return null;
  const active = steps.filter((s) => s.status !== 'cancelled');
  const shown = active.length > 0 ? active : steps;
  return (
    <ul className="mt-2 space-y-1.5">
      {shown.map((s) => (
        <li key={s.id} data-step-status={s.status} className="flex items-start gap-1.5 text-[11.5px] leading-snug">
          <span aria-hidden="true" className={`mt-[1px] shrink-0 w-3 text-center ${
            s.status === 'done' ? 'text-goldSoft' : s.status === 'needs-review' ? 'text-amber-400' : s.status === 'running' ? 'text-emerald-400' : 'text-mute/45'}`}>
            {s.mark}
          </span>
          <div className="min-w-0 flex-1">
            <div className={`break-words ${
              s.status === 'done' ? 'text-ink/75' : s.status === 'needs-review' ? 'text-ink/90 font-medium' : s.status === 'running' ? 'text-ink/90' : 'text-mute/70'}`}>
              {s.label}
            </div>
            {s.liveText ? (
              <div data-testid="sa-step-live" className="mt-0.5 truncate text-[10.5px] text-goldSoft/80">
                {s.liveText}
              </div>
            ) : (s.summary && s.status !== 'done' ? (
              <div className="mt-0.5 truncate text-[10.5px] text-mute/55" title={s.summary}>
                {s.summary}
              </div>
            ) : null)}
          </div>
        </li>
      ))}
    </ul>
  );
}

function TaskCard({ card, actions = null, showSteps = true }) {
  const isDone = card.groupKey === 'completed';
  const isLiveSession = card.kind === 'live-session';
  return (
    <div data-testid="sa-progress-card" data-group={card.groupKey} data-kind={card.kind || 'plan'} data-plan-id={card.planId || card.id}
      className="rounded-xl border border-lift/[0.07] bg-lift/[0.035] px-3 py-2.5">
      {isDone ? null : (
        <div className="flex items-baseline gap-2 min-w-0">
          <span className="min-w-0 flex-1 truncate text-[11px] text-mute/55" title={card.projectName || ''}>
            {card.projectName || t(SA_TEXT.groupSessions)}
          </span>
          <span className="shrink-0 text-[10.5px] text-mute/45 tabular-nums">{t(card.timeText || '')}</span>
        </div>
      )}
      <div className="mt-0.5 flex items-center gap-2 min-w-0">
        {isLiveSession && !isDone ? (
          <span aria-hidden="true" className={`w-1.5 h-1.5 shrink-0 rounded-full ${
            card.groupKey === 'approval' ? 'bg-amber-400' : 'bg-emerald-400 animate-pulse'}`} />
        ) : null}
        <h4 className="min-w-0 flex-1 truncate text-[13px] font-medium text-ink/90" title={card.title}>{card.title}</h4>
        {isDone || isLiveSession ? null : (
          <span className="shrink-0 text-[11px] text-mute/55 tabular-nums">
            {t(SA_TEXT.stepsText, { done: card.progress.done, total: card.progress.total })}
          </span>
        )}
      </div>
      {isDone ? (
        <div className="mt-0.5 truncate text-[11px] text-mute/55">
          {card.durationText ? t(SA_TEXT.completedLine, { project: card.projectName || '', d: card.durationText }) : (card.projectName || '')}
        </div>
      ) : isLiveSession ? (
        card.liveSummary ? (
          <div data-testid="sa-live-summary" className="mt-1 truncate text-[11.5px] text-mute/75" title={card.liveSummary}>
            {t(card.liveSummary)}
          </div>
        ) : null
      ) : (
        <>
          <ProgressBar progress={card.progress} />
          {showSteps ? <StepsList steps={card.steps} /> : null}
        </>
      )}
      {actions ? <div className="mt-2.5 flex items-center gap-2">{actions}</div> : null}
    </div>
  );
}

function CompletedCard({ card, onOpenTaskSession, onDismiss = null }) {
  const [open, setOpen] = useState(false);
  const canExpand = (Array.isArray(card.steps) && card.steps.length > 0) || Boolean(card.sessionId);
  return (
    <div data-testid="sa-progress-card" data-group={card.groupKey} data-kind={card.kind || 'plan'} data-plan-id={card.planId || card.id}
      className="relative rounded-xl border border-lift/[0.07] bg-lift/[0.035] px-3 py-2.5 transition-colors hover:border-lift/[0.12]">
      <button type="button" onClick={() => canExpand && setOpen((v) => !v)} aria-expanded={open}
        className={`w-full text-left pr-5 ${canExpand ? 'cursor-pointer' : 'cursor-default'}`}>
        <div className="flex items-center gap-2 min-w-0">
          <h4 className="min-w-0 flex-1 truncate text-[13px] font-medium text-ink/85" title={card.title}>{card.title}</h4>
          {canExpand ? (
            <span aria-hidden="true" className={`shrink-0 text-[10px] text-mute/40 transition-transform duration-150 ${open ? 'rotate-180' : ''}`}>▾</span>
          ) : null}
        </div>
        <div className="mt-0.5 truncate text-[11px] text-mute/55">
          {card.durationText ? t(SA_TEXT.completedLine, { project: card.projectName || '', d: card.durationText }) : (card.projectName || '')}
        </div>
      </button>
      {onDismiss ? (
        <button type="button" data-testid="sa-dismiss" title={t(SA_TEXT.hideCard)} aria-label={t(SA_TEXT.hideCard)}
          onClick={(e) => { e.stopPropagation(); onDismiss(card); }}
          className="absolute right-1.5 top-1.5 p-1 rounded-md text-mute/35 hover:text-red-300 hover:bg-red-500/10 transition-colors">
          ×
        </button>
      ) : null}
      {open ? (
        <div className="mt-2 pt-2 border-t border-lift/[0.06]">
          <StepsList steps={card.steps} />
          {card.sessionId ? (
            <div className="mt-2 flex items-center">
              <button type="button" data-testid="sa-open-session"
                onClick={() => onOpenTaskSession?.(card.sessionId, card.projectId)}
                className="text-[11.5px] text-mute/60 hover:text-goldSoft transition-colors">
                {t(SA_TEXT.openSession)}
              </button>
            </div>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}

function GroupTitle({ children, count, onClick = null, expanded = false, action = null }) {
  return (
    <div className="mb-1.5 mt-3 first:mt-0 flex items-center gap-1.5 px-0.5">
      {onClick ? (
        <button type="button" onClick={onClick} aria-expanded={expanded} data-testid="sa-group-toggle"
          className="flex items-center gap-1.5 text-[11px] font-medium text-mute/55 hover:text-ink/80 transition-colors">
          <span aria-hidden="true" className="text-[9px]">{expanded ? '▾' : '▸'}</span>
          <span>{children}</span>
          {Number(count) > 0 ? <span className="text-[10.5px] text-mute/35 tabular-nums">{count}</span> : null}
        </button>
      ) : (
        <>
          <span className="text-[11px] font-medium text-mute/55">{children}</span>
          {Number(count) > 0 ? <span className="text-[10.5px] text-mute/35 tabular-nums">{count}</span> : null}
        </>
      )}
      {action ? <div className="ml-auto">{action}</div> : null}
    </div>
  );
}

function SuperAgentBoard({ model, error = '', approvingId = '', onApprove, onComplete, onOpenTaskSession, fullWidth = false, hideTitle = false, embedded = false }) {
  useLanguage();
  const [archivedOpen, setArchivedOpen] = useState(false);
  const [completedOpen, setCompletedOpen] = useState(false); // 最近完成默认折叠，不堆在右栏
  const [dismissed, setDismissed] = useState(readDismissed);
  const reviewList = Array.isArray(model?.review) ? model.review : [];
  // 「删掉」只隐藏这一条完成记录（记本机）；plan 重新跑过（updatedAt 变了）会再次出现
  const allCompleted = Array.isArray(model?.completed) ? model.completed : [];
  const completed = allCompleted.filter((c) => !dismissed.has(completedDismissKey(c)));
  const emptyAll = !model
    || (model.approval.length === 0 && reviewList.length === 0 && model.running.length === 0 && completed.length === 0 && model.archived.length === 0);

  const dismiss = (card) => {
    const key = completedDismissKey(card);
    if (!key) return;
    const next = pruneDismissedKeys(new Set([...dismissed, key]), allCompleted);
    setDismissed(next);
    writeDismissed(next);
  };
  const dismissAll = () => {
    const next = pruneDismissedKeys(new Set([...dismissed, ...completed.map(completedDismissKey)]), allCompleted);
    setDismissed(next);
    writeDismissed(next);
    setCompletedOpen(false);
  };

  const body = (
    <div data-testid="sa-progress" className={`flex-1 min-h-0 overflow-y-auto px-4 pb-4 ${embedded ? 'pt-3' : ''}`}>
        {error ? (
          <div role="alert" className="mb-2 rounded-lg bg-red-500/10 border border-red-500/30 px-2.5 py-1.5 text-[11px] text-red-300">
            {t(SA_TEXT.dashboardLoadFailed, { msg: error })}
          </div>
        ) : null}

        {emptyAll ? (
          <div className="py-10 text-center text-[12px] leading-relaxed text-mute/50">
            {t(SA_TEXT.emptyProgress)}<br />{t(SA_TEXT.emptyProgressHint)}
          </div>
        ) : (
          <>
            {model.approval.length > 0 ? (
              <>
                <GroupTitle count={model.approval.length}>{t(SA_TEXT.groupApproval)}</GroupTitle>
                <div className="space-y-2">
                  {model.approval.map((card) => (
                    <TaskCard key={card.id} card={card} actions={card.sessionId ? (
                      <button type="button" data-testid="sa-open-session"
                        onClick={() => onOpenTaskSession?.(card.sessionId, card.projectId)}
                        className="rounded-lg bg-gold/[0.16] px-2.5 py-1.5 text-[11.5px] text-goldSoft hover:bg-gold/[0.26] transition-colors">
                        {t(SA_TEXT.openSession)}
                      </button>
                    ) : null} />
                  ))}
                </div>
              </>
            ) : null}

            {reviewList.length > 0 ? (
              <>
                <GroupTitle count={reviewList.length}>{t(SA_TEXT.groupReview)}</GroupTitle>
                <div className="space-y-2">
                  {reviewList.map((card) => (
                    <TaskCard key={card.id} card={card} actions={(
                      <>
                        {card.kind !== 'live-session' ? (
                          <>
                            <button type="button" data-testid="sa-complete"
                              disabled={approvingId === (card.planId || card.id)}
                              onClick={() => onComplete?.(card)}
                              className="rounded-lg bg-gold/[0.16] px-2.5 py-1.5 text-[11.5px] text-goldSoft hover:bg-gold/[0.26] disabled:opacity-50 transition-colors">
                              {t(SA_TEXT.markDone)}
                            </button>
                            <button type="button" data-testid="sa-approve"
                              disabled={approvingId === (card.planId || card.id)}
                              onClick={() => onApprove?.(card)}
                              className="rounded-lg border border-lift/[0.1] px-2.5 py-1.5 text-[11.5px] text-mute/75 hover:text-ink/90 hover:border-lift/[0.18] disabled:opacity-50 transition-colors">
                              {t(SA_TEXT.retryCheck)}
                            </button>
                          </>
                        ) : null}
                        {card.sessionId ? (
                          <button type="button" data-testid="sa-open-session"
                            onClick={() => onOpenTaskSession?.(card.sessionId, card.projectId)}
                            className="text-[11.5px] text-mute/60 hover:text-goldSoft transition-colors">
                            {t(SA_TEXT.openSession)}
                          </button>
                        ) : null}
                      </>
                    )} />
                  ))}
                </div>
              </>
            ) : null}

            {model.running.length > 0 ? (
              <>
                <GroupTitle count={model.running.length}>{t(SA_TEXT.groupRunning)}</GroupTitle>
                <div className="space-y-2">
                  {model.running.map((card) => (
                    <TaskCard key={card.id} card={card} actions={card.sessionId ? (
                      <button type="button" data-testid="sa-open-session"
                        onClick={() => onOpenTaskSession?.(card.sessionId, card.projectId)}
                        className="text-[11.5px] text-mute/60 hover:text-goldSoft transition-colors">
                        {t(SA_TEXT.openSession)}
                      </button>
                    ) : null} />
                  ))}
                </div>
              </>
            ) : null}

            {completed.length > 0 ? (
              <>
                <GroupTitle count={completed.length} onClick={() => setCompletedOpen((v) => !v)} expanded={completedOpen}
                  action={completedOpen ? (
                    <button type="button" data-testid="sa-clear-completed" onClick={dismissAll}
                      className="text-[10.5px] text-mute/45 hover:text-ink/80 transition-colors">
                      {t(SA_TEXT.clearCompleted)}
                    </button>
                  ) : null}>
                  {t(SA_TEXT.groupCompleted)}
                </GroupTitle>
                {completedOpen ? (
                  <div className="space-y-2" data-testid="sa-completed-list">
                    {completed.map((card) => (
                      <CompletedCard key={card.id} card={card} onOpenTaskSession={onOpenTaskSession} onDismiss={dismiss} />
                    ))}
                  </div>
                ) : null}
              </>
            ) : null}

            {model.archived.length > 0 ? (
              <div className="mt-3">
                <button type="button" onClick={() => setArchivedOpen((v) => !v)} aria-expanded={archivedOpen}
                  data-testid="sa-archived-toggle"
                  className="flex items-center gap-1.5 px-0.5 text-[11px] text-mute/45 hover:text-ink transition-colors">
                  <span aria-hidden="true" className="inline-block text-[9px]">{archivedOpen ? '▾' : '▸'}</span>
                  {t(SA_TEXT.groupArchived)} <span className="tabular-nums text-mute/30">{model.archived.length}</span>
                </button>
                {archivedOpen ? (
                  <div className="mt-1.5 space-y-2">
                    {model.archived.map((card) => <TaskCard key={card.id} card={card} showSteps={false} />)}
                  </div>
                ) : null}
              </div>
            ) : null}
          </>
        )}
      </div>
  );

  if (embedded) return <div className="flex-1 min-h-0 flex flex-col">{body}</div>;

  return (
    <aside className={`${fullWidth ? 'w-full' : 'w-[340px] shrink-0'} flex flex-col min-h-0`}>
      {hideTitle ? null : (
        <div className="shrink-0 flex items-center gap-2 px-4 pt-4 pb-2">
          <h3 className="min-w-0 flex-1 truncate text-[13px] font-medium text-ink/90">{t(SA_TEXT.progressTitle)}</h3>
        </div>
      )}
      {body}
    </aside>
  );
}

export default React.memo(SuperAgentBoard);
