// 0.42.1 Super-Agent 独立整页（page === 'superagent'）：不再是右栏 tab，也不出现在任何会话列表里。
//
// 布局（仿设计稿）：两栏
//   左列 = 和 Super-Agent 的对话（真人发的话 + 它的回复）+ 一条自动汇报折叠行 + 底部输入框
//   右列 = 「任务进度」面板（待审批 / 运行中 / 最近完成 / 已归档会话 / 全部会话）
//
// 数据：
//   · 任务进度 → App 传下来的 model（buildTaskProgressModel(snapshot) 纯函数结果）
//   · 对话 → y.sessions.open(superAgent.sessionId) 读整条会话，显示前用 filterSuperAgentChat 过滤：
//     唤醒包（【Super-Agent 唤醒】…）与紧跟它的自动回复不上屏（只以任务卡片 / 汇报行出现）
//   · 发送 → y.agentChat（和普通会话同一条主进程链路），token 由 y.onAgentToken 追加
// 注意：会话标题 / 任务标题 / 汇报正文都是用户或 AI 的数据，不过 t()（撞词典 key 会被误译）；
//      界面文案统一走 SA_TEXT / t('中文')。
import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { t } from '../i18n/core.mjs';
import { SA_TEXT, filterSuperAgentChat } from '../lib/orchestrator-view.mjs';
import { buildSendHistory } from '../lib/interrupted-digest.mjs';
import { AssistantMarkdown } from '../chat/md.jsx';

const REFRESH_MS = 15000;

/** 进度条（x/3 步）：done / total 都算好在上游，这里只画 */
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
  return (
    <ul className="mt-2 space-y-1">
      {steps.map((s) => (
        <li key={s.id} data-step-status={s.status} className="flex items-start gap-1.5 text-[11.5px] leading-snug">
          <span aria-hidden="true" className={`mt-[1px] shrink-0 w-3 text-center ${
            s.status === 'done' ? 'text-goldSoft' : s.status === 'needs-review' ? 'text-amber-400' : 'text-mute/45'}`}>
            {s.mark}
          </span>
          <span className={`min-w-0 flex-1 break-words ${
            s.status === 'done' ? 'text-ink/75' : s.status === 'needs-review' ? 'text-ink/90 font-medium' : 'text-mute/70'}`}>
            {s.label}
          </span>
        </li>
      ))}
    </ul>
  );
}

/** 卡片：待审批 / 运行中 / 最近完成 共用外壳（谁有按钮谁多传） */
function TaskCard({ card, actions = null, showSteps = true, meta = null }) {
  const isDone = card.groupKey === 'completed';
  return (
    <div data-testid="sa-progress-card" data-group={card.groupKey} data-plan-id={card.planId || card.id}
      className="rounded-xl border border-lift/[0.07] bg-lift/[0.035] px-3 py-2.5">
      {/* 最近完成：项目名 + 耗时合并成一行（设计稿「fcloud-fc，用时 6 分钟」），不顶上一遍又底下一遍 */}
      {isDone ? null : (
        <div className="flex items-baseline gap-2 min-w-0">
          <span className="min-w-0 flex-1 truncate text-[11px] text-mute/55" title={card.projectName || ''}>
            {card.projectName || t(SA_TEXT.groupSessions)}
          </span>
          <span className="shrink-0 text-[10.5px] text-mute/45 tabular-nums">{t(card.timeText || '')}</span>
        </div>
      )}
      <div className="mt-0.5 flex items-baseline gap-2 min-w-0">
        <h4 className="min-w-0 flex-1 truncate text-[13px] font-medium text-ink/90" title={card.title}>{card.title}</h4>
        {isDone ? null : (
          <span className="shrink-0 text-[11px] text-mute/55 tabular-nums">
            {t(SA_TEXT.stepsText, { done: card.progress.done, total: card.progress.total })}
          </span>
        )}
      </div>
      {isDone ? (
        <div className="mt-0.5 truncate text-[11px] text-mute/55">
          {card.durationText ? t(SA_TEXT.completedLine, { project: card.projectName || '', d: card.durationText }) : (card.projectName || '')}
        </div>
      ) : (
        <>
          <ProgressBar progress={card.progress} />
          {showSteps ? <StepsList steps={card.steps} /> : null}
        </>
      )}
      {actions ? <div className="mt-2.5 flex items-center gap-2">{actions}</div> : null}
      {meta}
    </div>
  );
}

function GroupTitle({ children, count }) {
  return (
    <div className="mb-1.5 mt-3 first:mt-0 flex items-center gap-1.5 px-0.5">
      <span className="text-[11px] font-medium text-mute/55">{children}</span>
      {Number(count) > 0 ? <span className="text-[10.5px] text-mute/35 tabular-nums">{count}</span> : null}
    </div>
  );
}

/** 对话里的一个气泡（user 右、assistant 左） */
function Bubble({ message }) {
  const isUser = message.role === 'user';
  if (isUser) {
    return (
      <div data-testid="sa-chat-user" className="flex flex-col items-end">
        <div className="glass-bubble max-w-[80%] rounded-2xl rounded-br-md px-3.5 py-2 text-sm break-words leading-relaxed whitespace-pre-wrap">
          {message.content}
        </div>
      </div>
    );
  }
  return (
    <div data-testid="sa-chat-assistant" className="flex items-start gap-2">
      <span aria-hidden="true" className="mt-0.5 w-5 h-5 shrink-0 rounded-full flex items-center justify-center bg-gold/[0.14] text-[11px] text-goldSoft">◎</span>
      <div className="min-w-0 flex-1 text-[13px] leading-relaxed text-ink/85">
        {message.error
          ? <div role="alert" className="text-[12px] text-red-300">{message.error}</div>
          : (message.content
            ? <AssistantMarkdown text={message.content} />
            : <span className="text-mute/45 text-[12px]">{t('思考中…')}</span>)}
      </div>
    </div>
  );
}

export default function SuperAgentPage({
  y, superAgent = null, model, error = '', hasApi = false,
  onToggleListen, onOpenTaskSession
}) {
  const sessionId = String(superAgent?.sessionId || '');
  const [messages, setMessages] = useState([]);
  const [input, setInput] = useState('');
  const [busy, setBusy] = useState(false);
  const [pending, setPending] = useState(false);
  const [note, setNote] = useState('');
  const [tab, setTab] = useState('active');           // active | all
  const [archivedOpen, setArchivedOpen] = useState(false);
  const aliveRef = useRef(true);
  const pendingRef = useRef(false);
  const ledRef = useRef(null);

  const load = useCallback(async () => {
    if (!y?.sessions?.open || !sessionId) { setMessages([]); return; }
    try {
      const s = await y.sessions.open(sessionId);
      if (!aliveRef.current) return;
      const raw = Array.isArray(s?.messages) ? s.messages : [];
      setMessages(raw.map((m) => ({
        role: m.role, id: m.id ?? null, content: m.content ?? '',
        error: m.error ?? null, interrupted: !!m.interrupted,
        trace: Array.isArray(m.trace) ? m.trace : [], workedMs: m.workedMs ?? null,
        reasoning: m.reasoning ?? '', source: m.source
      })));
    } catch { /* 读档失败：空对话 + 下面给提示 */ }
  }, [y, sessionId]);

  useEffect(() => {
    aliveRef.current = true;
    setMessages([]);
    setNote('');
    void load();
    const timer = setInterval(() => { void load(); }, REFRESH_MS);
    return () => { aliveRef.current = false; clearInterval(timer); };
  }, [load]);

  // 流式 token：只认这条总控会话，且正在等回复时才贴上去
  useEffect(() => {
    if (!y?.onAgentToken || !sessionId) return undefined;
    return y.onAgentToken((p) => {
      const sid = p && typeof p === 'object' ? p.sessionId : null;
      if (!sid || sid !== sessionId || !pendingRef.current) return;
      const txt = typeof p.text === 'string' ? p.text : '';
      if (!txt) return;
      setMessages((prev) => {
        const next = [...prev];
        const last = next[next.length - 1];
        if (!last || last.role !== 'assistant' || !last.streaming) return prev;
        next[next.length - 1] = { ...last, content: (last.content || '') + txt };
        return next;
      });
    });
  }, [y, sessionId]);

  const send = async () => {
    const text = String(input || '').trim();
    if (!text || !y?.agentChat || !sessionId || busy) return;
    setInput('');
    setNote('');
    setBusy(true);
    pendingRef.current = true;
    setPending(true);
    const history = buildSendHistory(messages);
    const wire = [...history.wire, { role: 'user', content: text }];
    setMessages((prev) => [
      ...prev,
      { role: 'user', content: text },
      { role: 'assistant', content: '', streaming: true }
    ]);
    try {
      const r = await y.agentChat(wire, [], sessionId, {});
      if (!aliveRef.current) return;
      if (r?.error && !r.cancelled) setNote(String(r.error));
      // 收尾以磁盘为准（user 消息已落盘、assistant 也已落盘），顺手把自动唤醒那几轮一起读回来
      pendingRef.current = false;
      setPending(false);
      await load();
    } catch (e) {
      if (!aliveRef.current) return;
      pendingRef.current = false;
      setPending(false);
      setMessages((prev) => {
        const next = [...prev];
        const last = next[next.length - 1];
        if (last?.role === 'assistant' && last.streaming) next[next.length - 1] = { ...last, streaming: false, error: t('发送失败：{msg}（消息未发出，可直接重试）', { msg: String(e?.message || e) }) };
        return next;
      });
    } finally {
      pendingRef.current = false;
      if (aliveRef.current) setBusy(false);
    }
  };

  const stop = async () => { try { await y?.cancelChat?.(sessionId); } catch { /* 忽略 */ } };

  const approve = (card) => {
    // 批准 = 给 Super-Agent 发一句「批准继续：{标题}」（复用同一条发送链路）
    const text = t(SA_TEXT.approveSay, { title: card.title });
    if (!y?.agentChat || !sessionId) return;
    setNote(t(SA_TEXT.approveSent));
    setInput('');
    setBusy(true);
    pendingRef.current = true;
    setPending(true);
    const wire = [...buildSendHistory(messages).wire, { role: 'user', content: text }];
    setMessages((prev) => [
      ...prev,
      { role: 'user', content: text },
      { role: 'assistant', content: '', streaming: true }
    ]);
    void (async () => {
      try {
        await y.agentChat(wire, [], sessionId, {});
      } catch { /* 失败不报红：下一轮刷新会把真实结果带回来 */ }
      pendingRef.current = false;
      setPending(false);
      if (aliveRef.current) { setBusy(false); await load(); }
    })();
  };

  // 对话区：只留真人发的 + Super-Agent 对它的回复（唤醒包 / 自动回复不上屏）
  const shown = useMemo(() => {
    // 直接过 filterSuperAgentChat：buildSendHistory 的 display 只做「非本地 + 非 steer」过滤，
    // 唤醒过滤靠这里（filterSuperAgentChat 会连带丢掉紧跟唤醒包的那条自动回复）
    return filterSuperAgentChat(messages);
  }, [messages]);

  useEffect(() => {
    const el = ledRef.current;
    if (!el || typeof el.scrollTo !== 'function') return;
    el.scrollTo({ top: el.scrollHeight });
  }, [shown.length, pending]);

  const reports = model?.reports || [];
  const workspaces = model?.workspaceCount || 0;
  const enabled = superAgent?.enabled !== false && superAgent?.enabled === true;
  const name = String(superAgent?.name || '').trim() || 'Super-Agent';
  const avatar = typeof superAgent?.avatarDataUrl === 'string' ? superAgent.avatarDataUrl : '';
  const emptyAll = !model
    || (model.approval.length === 0 && model.running.length === 0 && model.completed.length === 0 && model.archived.length === 0);

  return (
    <div data-testid="sa-page" className="flex-1 min-h-0 flex flex-col">
      {/* 顶部：头像 + 名字 + 「统管 N 个工作区」+ 右侧「自动监听」开关 */}
      <div className="shrink-0 flex items-center gap-2.5 px-5 h-14 border-b border-edge/60">
        {avatar
          ? <img src={avatar} alt="" className="w-8 h-8 shrink-0 rounded-full object-cover" />
          : <span aria-hidden="true" className="w-8 h-8 shrink-0 rounded-full flex items-center justify-center bg-gold/[0.14] text-[13px] text-goldSoft">◎</span>}
        <div className="min-w-0 flex-1">
          {/* 名字是用户数据，不过 t() */}
          <div className="truncate text-[14px] font-medium text-ink/90">{name}</div>
          <div className="mt-0.5 truncate text-[11px] text-mute/55">
            {t(SA_TEXT.workspaces, { n: workspaces })}
          </div>
        </div>
        <label className="shrink-0 flex items-center gap-2 text-[12px] text-mute/70">
          <span>{t(SA_TEXT.autoWatch)}</span>
          <button type="button" role="switch" aria-checked={enabled}
            data-testid="sa-page-switch" onClick={() => onToggleListen?.(!enabled)}
            title={enabled ? t(SA_TEXT.turnOff) : t(SA_TEXT.turnOn)}
            className={`relative w-8 h-4 rounded-full transition-colors ${enabled ? 'bg-gold/70' : 'bg-lift/[0.12]'}`}>
            <span className={`absolute top-0.5 w-3 h-3 rounded-full bg-ink/90 transition-all ${enabled ? 'left-[18px]' : 'left-0.5'}`} />
          </button>
        </label>
      </div>

      {!hasApi ? (
        <div className="flex-1 min-h-0 flex items-center justify-center px-6 text-center text-[12px] leading-relaxed text-mute/50">
          {t(SA_TEXT.dashboardUnavailable)}
        </div>
      ) : (
        <div className="flex-1 min-h-0 flex">
          {/* ---- 左列：对话 ---- */}
          <section className="flex-1 min-w-0 flex flex-col border-r border-edge/60">
            <div ref={ledRef} data-testid="sa-chat" className="flex-1 min-h-0 overflow-y-auto px-5 py-4 space-y-4">
              {shown.length === 0 ? (
                <div className="py-10 text-center text-[12px] leading-relaxed text-mute/50">
                  {sessionId ? t(SA_TEXT.emptyChat) : t(SA_TEXT.noSessionHint)}
                </div>
              ) : shown.map((m, i) => <Bubble key={`${m.id || m.role}-${i}`} message={m} />)}
            </div>

            {/* 自动汇报：折叠成一行，不铺进对话、不展开全文（全文在右侧任务卡片 / tooltip 里） */}
            {reports.length > 0 ? (
              <div data-testid="sa-report-row" className="shrink-0 px-5 pb-1">
                {reports.slice(0, 3).map((r) => (
                  <div key={r.id} title={r.text || ''} className="flex items-center gap-1.5 py-1 text-[11.5px] text-mute/55">
                    <span aria-hidden="true" className="shrink-0 text-mute/40">▸</span>
                    <span className="min-w-0 flex-1 truncate">
                      {t(SA_TEXT.reportLine, { project: r.projectName || t(SA_TEXT.groupSessions), label: r.taskLabel })}
                    </span>
                  </div>
                ))}
              </div>
            ) : null}

            {note ? <div role="status" className="shrink-0 px-5 pb-1 text-[11px] text-goldSoft">{note}</div> : null}

            {/* 底部输入框：交代任务，或问进度… */}
            <div className="shrink-0 border-t border-edge/60 px-5 py-3">
              <div className="flex items-end gap-2 rounded-xl bg-lift/[0.05] px-3 py-2">
                <textarea rows={1} value={input} data-testid="sa-chat-input"
                  onChange={(e) => { setInput(e.target.value); setNote(''); }}
                  onKeyDown={(e) => { if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); void send(); } }}
                  placeholder={t(SA_TEXT.placeholder)}
                  className="min-w-0 flex-1 resize-none bg-transparent text-[13px] leading-relaxed text-ink placeholder:text-mute/40 focus:outline-none" />
                {pending ? (
                  <button type="button" onClick={stop} data-testid="sa-chat-stop"
                    className="shrink-0 rounded-lg bg-lift/[0.08] px-3 py-1.5 text-[12px] text-mute/70 hover:text-ink transition-colors">
                    {t(SA_TEXT.stop)}
                  </button>
                ) : (
                  <button type="button" onClick={() => void send()} disabled={!input.trim() || !sessionId || busy}
                    data-testid="sa-chat-send"
                    className="shrink-0 rounded-lg bg-gold/[0.16] px-3 py-1.5 text-[12px] text-goldSoft hover:bg-gold/[0.26] disabled:opacity-40 disabled:hover:bg-gold/[0.16] transition-colors">
                    {t(SA_TEXT.send)}
                  </button>
                )}
              </div>
            </div>
          </section>

          {/* ---- 右列：任务进度 ---- */}
          <aside className="w-[340px] shrink-0 flex flex-col min-h-0">
            <div className="shrink-0 flex items-center gap-2 px-4 pt-4 pb-2">
              <h3 className="min-w-0 flex-1 truncate text-[13px] font-medium text-ink/90">{t(SA_TEXT.progressTitle)}</h3>
              <div className="shrink-0 flex items-center gap-1 rounded-lg bg-lift/[0.05] p-0.5" role="tablist">
                {[['active', SA_TEXT.tabActive], ['all', SA_TEXT.tabAll]].map(([k, label]) => (
                  <button key={k} type="button" role="tab" aria-selected={tab === k}
                    data-testid={`sa-tab-${k}`} onClick={() => setTab(k)}
                    className={`rounded-md px-2 py-1 text-[11px] transition-colors ${
                      tab === k ? 'bg-lift/[0.10] text-ink' : 'text-mute/55 hover:text-ink'}`}>
                    {t(label)}
                  </button>
                ))}
              </div>
            </div>

            <div data-testid="sa-progress" className="flex-1 min-h-0 overflow-y-auto px-4 pb-4">
              {error ? (
                <div role="alert" className="mb-2 rounded-lg bg-red-500/10 border border-red-500/30 px-2.5 py-1.5 text-[11px] text-red-300">
                  {t(SA_TEXT.dashboardLoadFailed, { msg: error })}
                </div>
              ) : null}

              {tab === 'all' ? (
                <AllSessionsTab model={model} onOpenTaskSession={onOpenTaskSession} />
              ) : emptyAll ? (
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
                          <TaskCard key={card.id} card={card} actions={(
                            <>
                              <button type="button" data-testid="sa-approve" onClick={() => approve(card)}
                                className="rounded-lg bg-gold/[0.16] px-2.5 py-1.5 text-[11.5px] text-goldSoft hover:bg-gold/[0.26] transition-colors">
                                {t(SA_TEXT.approve)}
                              </button>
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
                        {model.running.map((card) => <TaskCard key={card.id} card={card} />)}
                      </div>
                    </>
                  ) : null}

                  {model.completed.length > 0 ? (
                    <>
                      <GroupTitle count={model.completed.length}>{t(SA_TEXT.groupCompleted)}</GroupTitle>
                      <div className="space-y-2">
                        {model.completed.map((card) => <TaskCard key={card.id} card={card} showSteps={false} />)}
                      </div>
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
          </aside>
        </div>
      )}
    </div>
  );
}

/** 「全部会话」tab：按项目分组列出会话（总控会话自身已在上游剔除） */
function AllSessionsTab({ model, onOpenTaskSession }) {
  const projects = (model?.projects || []).filter((p) => p.sessions.length > 0);
  if (projects.length === 0) {
    return (
      <div className="py-10 text-center text-[12px] leading-relaxed text-mute/50">
        {t(SA_TEXT.noSessions)}
      </div>
    );
  }
  return (
    <div data-testid="sa-all-sessions">
      {projects.map((p) => (
        <div key={p.projectId || p.name} className="mb-3">
          <GroupTitle count={p.sessions.length}>{p.name}</GroupTitle>
          <div className="space-y-1">
            {p.sessions.map((s) => (
              <button key={s.id} type="button" data-testid="sa-session"
                data-session-id={s.id} data-status={s.statusKey}
                onClick={() => onOpenTaskSession?.(s.id, p.projectId)}
                className="w-full text-left rounded-lg px-2 py-1.5 hover:bg-lift/[0.05] transition-colors">
                <div className="flex items-baseline gap-1.5 min-w-0">
                  <span className="min-w-0 flex-1 truncate text-[12px] text-ink/85">{s.title}</span>
                  {s.timeText ? <span className="shrink-0 text-[10px] text-mute/40 tabular-nums">{t(s.timeText)}</span> : null}
                </div>
                <div className="mt-0.5 text-[10.5px] text-mute/55">{t(s.statusLabel)}</div>
              </button>
            ))}
          </div>
        </div>
      ))}
    </div>
  );
}
