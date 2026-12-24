// 0.42.1 Super-Agent 独立整页（page === 'superagent'）：不再是右栏 tab，也不出现在任何会话列表里。
// 0.42.6 深度修复：
//   · 流式期间禁止 15s 轮询覆盖气泡；接入 onAgentEvent 实时工具/思考流与 agentRunState 恢复
//   · 单行可展开的实时状态条（每次工具调用同步刷新当前动作，默认折叠）
//   · 用户消息附件走 composeFinalText + splitAttachmentBlock + 缩略图预览与大图灯箱
//   · 思考中/后台唤醒期间发消息自动入队，回合结束后自动续发，不再卡死或撞「还在运行」报错
//   · 右侧「任务进度」同时展示计划进度（剔除 cancelled 分母 + 实时工具名）与进行中的普通会话
import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { t } from '../i18n/core.mjs';
import { SA_TEXT, filterSuperAgentChat, summarizeAgentActivity } from '../lib/orchestrator-view.mjs';
import { buildSendHistory } from '../lib/interrupted-digest.mjs';
import { splitAttachmentBlock, baseName, IMG_EXT_RE, previewFromPath } from '../lib/app-helpers.mjs';
import { composeFinalText, hasSendableContent } from '../lib/send-gate.mjs';
import { openLightbox } from '../lib/lightbox.mjs';
import { applyAgentEvent, mergeTraceIntoEvents } from '../lib/process-events.mjs';
import { AssistantMarkdown } from '../chat/md.jsx';
import Composer from '../components/Composer.jsx';

const REFRESH_MS = 15000;

/** 进度条（x/y 步）：done / total 都算好在上游，这里只画 */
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

/** 卡片：待审批 / 运行中 / 最近完成 共用外壳（支持 plan 卡和实时 live-session 卡） */
function TaskCard({ card, actions = null, showSteps = true, meta = null }) {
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

/** 用户消息里的图片/文件附件（复用普通会话的缩略图 + 灯箱体验） */
function SuperAgentAttachments({ y, files }) {
  const [loaded, setLoaded] = useState({});
  const key = (files || []).join('|');
  useEffect(() => {
    let alive = true;
    (async () => {
      for (const p of (files || []).filter((f) => IMG_EXT_RE.test(f))) {
        const url = await previewFromPath(y, p);
        if (alive && url) setLoaded((s) => ({ ...s, [p]: url }));
      }
    })();
    return () => { alive = false; };
  }, [y, key]);
  if (!files?.length) return null;
  const images = files.filter((p) => loaded[p]);
  const zoom = (p) => openLightbox({
    items: images.map((x) => ({ src: loaded[x], name: baseName(x), path: x })),
    index: images.indexOf(p)
  });
  return (
    <div className="mt-1.5 flex flex-wrap justify-end gap-1.5">
      {files.map((p) => loaded[p] ? (
        <button key={p} type="button" data-testid="sa-message-image" onClick={() => zoom(p)}
          title={`${baseName(p)} · ${t(SA_TEXT.clickZoom)}`}
          className="w-28 h-20 rounded-lg overflow-hidden border border-gold/30 hover:border-gold/70 bg-sunken transition-colors cursor-zoom-in">
          <img src={loaded[p]} alt={baseName(p)} className="w-full h-full object-cover" />
        </button>
      ) : (
        <span key={p} title={p}
          className="inline-flex items-center gap-1 rounded-md border border-gold/30 bg-gold/10 px-2 py-1 text-[10px] font-mono text-goldSoft/90">
          <span>▤</span><span className="max-w-[180px] truncate">{baseName(p)}</span>
        </span>
      ))}
    </div>
  );
}

/** 单行可展开的思考/工具状态条：默认折叠，每次工具调用实时更新当前动作 */
function ActivityFold({ message }) {
  const [open, setOpen] = useState(false);
  const act = useMemo(() => summarizeAgentActivity(message), [message]);
  if (!act.visible) return null;
  const hasDetails = act.entries.length > 0 || !!message?.reasoning;
  return (
    <div data-testid="sa-activity-fold" className="mb-1.5">
      <button type="button" onClick={() => hasDetails && setOpen((v) => !v)}
        aria-expanded={open}
        className={`inline-flex items-center gap-1.5 text-[11.5px] text-mute/65 ${hasDetails ? 'hover:text-ink/85 cursor-pointer' : 'cursor-default'} transition-colors`}>
        <span aria-hidden="true" className="text-[10px] text-mute/45">{hasDetails ? (open ? '▾' : '▸') : '•'}</span>
        {act.running ? <span aria-hidden="true" className="w-1.5 h-1.5 rounded-full bg-goldSoft animate-pulse" /> : null}
        <span className="truncate max-w-[420px]">{act.label}</span>
        {act.running && act.stepCount > 0 ? (
          <span className="text-[10.5px] text-mute/45 tabular-nums">({t(SA_TEXT.liveStepCount, { n: act.stepCount })})</span>
        ) : null}
      </button>
      {open && hasDetails ? (
        <div className="mt-1.5 ml-1 border-l border-edge/60 pl-2.5 space-y-1 text-[11px] text-mute/65">
          {act.entries.map((e, idx) => (
            <div key={e.id || `${e.type}-${idx}`} className="flex items-baseline gap-1.5 min-w-0">
              {e.type === 'tool' ? (
                <>
                  <span className={`shrink-0 ${e.status === 'fail' ? 'text-red-400' : e.status === 'running' ? 'text-goldSoft' : 'text-emerald-400/80'}`}>
                    {e.status === 'fail' ? '✗' : e.status === 'running' ? '•' : '✓'}
                  </span>
                  <span className="font-mono text-ink/75 truncate">{e.name}</span>
                  {Number.isFinite(e.ms) ? <span className="shrink-0 text-[10px] text-mute/40 tabular-nums">{e.ms >= 1000 ? `${(e.ms / 1000).toFixed(1)}s` : `${e.ms}ms`}</span> : null}
                </>
              ) : e.type === 'retry' ? (
                <span className="text-amber-300/80 truncate">{`重试 ${e.attempt || ''}/${e.max || ''} ${e.reason || ''}`}</span>
              ) : (
                <span className="text-mute/55 truncate">{String(e.text || '').replace(/\s+/g, ' ').slice(0, 140) || 'Thought'}</span>
              )}
            </div>
          ))}
          {act.entries.length === 0 && message?.reasoning ? (
            <div className="text-mute/55 whitespace-pre-wrap break-words max-h-28 overflow-y-auto">
              {String(message.reasoning).slice(0, 400)}
            </div>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}

/** 对话里的一个气泡（user 右、assistant 左） */
function Bubble({ y, message, avatar = '' }) {
  const isUser = message.role === 'user';
  if (isUser) {
    const u = splitAttachmentBlock(message.content || '');
    return (
      <div data-testid="sa-chat-user" className="flex flex-col items-end">
        {u.text ? (
          <div className="glass-bubble max-w-[80%] rounded-2xl rounded-br-md px-3.5 py-2 text-sm break-words leading-relaxed whitespace-pre-wrap">
            {u.text}
          </div>
        ) : null}
        <SuperAgentAttachments y={y} files={u.files} />
      </div>
    );
  }
  return (
    <div data-testid="sa-chat-assistant" className="relative flex items-start gap-2">
      {avatar
        ? <img data-testid="sa-chat-avatar" src={avatar} alt="" className="mt-0.5 w-5 h-5 shrink-0 rounded-full object-cover" />
        : <span aria-hidden="true" className="mt-0.5 w-5 h-5 shrink-0 rounded-full flex items-center justify-center bg-gold/[0.14] text-[11px] text-goldSoft">◎</span>}
      <div className="min-w-0 flex-1 text-[13px] leading-relaxed text-ink/85">
        <ActivityFold message={message} />
        {message.error
          ? <div role="alert" className="text-[12px] text-red-300">{message.error}</div>
          : (message.content
            ? <AssistantMarkdown text={message.content} />
            : (!message.streaming ? <span className="text-mute/45 text-[12px]">{t(SA_TEXT.liveThinking)}</span> : null))}
      </div>
    </div>
  );
}

export default function SuperAgentPage({
  y, superAgent = null, model, error = '', hasApi = false,
  onToggleListen, onOpenTaskSession,
  cfg = null, setCfg = null, permMode = 'ask', setPermMode = null, skills = [], onGoSettings = null
}) {
  const sessionId = String(superAgent?.sessionId || '');
  const [messages, setMessages] = useState([]);
  const [input, setInput] = useState('');
  const [attachments, setAttachments] = useState([]);
  const [pastedBlocks, setPastedBlocks] = useState([]);
  const [sessCfg, setSessCfg] = useState({ providerId: '', model: '', effort: '' });
  const [planMode, setPlanMode] = useState(false);
  const [menu, setMenu] = useState(null);
  const [providerMenu, setProviderMenu] = useState(false);
  const [effortPos, setEffortPos] = useState(null);
  const [slashIndex, setSlashIndex] = useState(0);
  const [dragging, setDragging] = useState(false);
  const [queueItems, setQueueItems] = useState([]);
  const saInputRef = useRef(null);
  const saModelMenuRef = useRef(null);
  const [pending, setPending] = useState(false);
  const [wakeBusy, setWakeBusy] = useState(false);
  const [note, setNote] = useState('');
  const [archivedOpen, setArchivedOpen] = useState(false);
  const aliveRef = useRef(true);
  const pendingRef = useRef(false);
  const wakeBusyRef = useRef(false);
  const messagesRef = useRef([]);
  const queueRef = useRef([]);
  const sendNowRef = useRef(null);
  const ledRef = useRef(null);

  useEffect(() => { messagesRef.current = messages; }, [messages]);
  useEffect(() => { queueRef.current = queueItems; }, [queueItems]);

  const load = useCallback(async ({ force = false } = {}) => {
    if (!y?.sessions?.open || !sessionId) { setMessages([]); return; }
    // 正在流式输出时绝不拿磁盘快照覆盖界面（否则 Thinking… 与实时工具进度会被 15s 轮询抹掉）
    if (!force && pendingRef.current) return;
    try {
      const s = await y.sessions.open(sessionId);
      if (!aliveRef.current || (!force && pendingRef.current)) return;
      const mc = s?.modelConfig || {};
      if (mc.providerId || mc.model || mc.effort) {
        setSessCfg((prev) => (prev.providerId || prev.model
          ? prev
          : { providerId: mc.providerId || '', model: mc.model || '', effort: mc.effort || '' }));
      }
      const raw = Array.isArray(s?.messages) ? s.messages : [];
      const mapped = raw.map((m) => ({
        role: m.role, id: m.id ?? null, content: m.content ?? '',
        error: m.error ?? null, interrupted: !!m.interrupted,
        trace: Array.isArray(m.trace) ? m.trace : [], workedMs: m.workedMs ?? null,
        reasoning: m.reasoning ?? '', source: m.source
      }));
      setMessages(mapped);
    } catch { /* 读档失败：空对话 + 下面给提示 */ }
  }, [y, sessionId]);

  const pumpQueue = useCallback(() => {
    if (!aliveRef.current || pendingRef.current || wakeBusyRef.current) return;
    const list = queueRef.current;
    if (!list.length) return;
    const [head, ...rest] = list;
    queueRef.current = rest;
    setQueueItems(rest);
    if (head && typeof sendNowRef.current === 'function') {
      void sendNowRef.current(head);
    }
  }, []);

  // 初次进入或切换 sessionId：读历史 + 检查主进程里是否已有进行中的回合（比如唤醒正在跑，或切页回来）
  useEffect(() => {
    aliveRef.current = true;
    setMessages([]);
    setNote('');
    void (async () => {
      await load({ force: true });
      if (!aliveRef.current || !sessionId || !y?.agentRunState) return;
      try {
        const rs = await y.agentRunState(sessionId);
        if (!aliveRef.current || pendingRef.current) return;
        const active = rs?.running || rs?.data?.running;
        if (active) {
          wakeBusyRef.current = true;
          setWakeBusy(true);
        }
      } catch { /* 忽略 */ }
    })();
    const timer = setInterval(() => {
      if (!pendingRef.current && !wakeBusyRef.current) void load();
    }, REFRESH_MS);
    return () => { aliveRef.current = false; clearInterval(timer); };
  }, [load, y, sessionId]);

  // 兜底检查：若处于 wakeBusy（等后台唤醒回合结束），每 1.5s 查一次 agentRunState 防止漏掉 run-settled
  useEffect(() => {
    if (!wakeBusy || !sessionId || !y?.agentRunState) return undefined;
    const tmr = setInterval(() => {
      void (async () => {
        try {
          const rs = await y.agentRunState(sessionId);
          const active = rs?.running || rs?.data?.running;
          if (!active && aliveRef.current && wakeBusyRef.current) {
            wakeBusyRef.current = false;
            setWakeBusy(false);
            await load();
            pumpQueue();
          }
        } catch { /* 忽略 */ }
      })();
    }, 1500);
    return () => clearInterval(tmr);
  }, [wakeBusy, sessionId, y, load, pumpQueue]);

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

  // 实时事件流：思考 / 工具开始与结束 / 后台唤醒开始与结束
  useEffect(() => {
    if (!y?.onAgentEvent || !sessionId) return undefined;
    return y.onAgentEvent((p) => {
      const sid = p && typeof p === 'object' ? p.sessionId : null;
      const ev = p && typeof p === 'object' ? p.ev : p;
      if (!sid || sid !== sessionId || !ev?.kind) return;
      if (ev.kind === 'run-started') {
        if (!pendingRef.current) {
          wakeBusyRef.current = true;
          setWakeBusy(true);
        }
        return;
      }
      if (ev.kind === 'run-settled') {
        if (!pendingRef.current) {
          wakeBusyRef.current = false;
          setWakeBusy(false);
          void load().then(() => pumpQueue());
        }
        return;
      }
      if (!pendingRef.current) return;
      setMessages((prev) => {
        const next = [...prev];
        const last = next[next.length - 1];
        if (!last || last.role !== 'assistant' || !last.streaming) return prev;
        next[next.length - 1] = applyAgentEvent(last, ev);
        return next;
      });
    });
  }, [y, sessionId, load, pumpQueue]);

  const sendNow = useCallback(async (payload) => {
    if (!payload?.finalText || !y?.agentChat || !sessionId) return;
    if (pendingRef.current || wakeBusyRef.current) {
      setQueueItems((prev) => [...prev, payload]);
      return;
    }
    setNote('');
    pendingRef.current = true;
    setPending(true);
    try {
      if (y.sessions?.setModel && (sessCfg.providerId || sessCfg.model || sessCfg.effort)) {
        await y.sessions.setModel(sessionId, sessCfg).catch(() => {});
      }
      const history = buildSendHistory(messagesRef.current);
      const wire = [...history.wire, { role: 'user', content: payload.finalText }];
      const startedAt = Date.now();
      setMessages((prev) => [
        ...prev,
        { role: 'user', content: payload.finalText },
        { role: 'assistant', content: '', streaming: true, events: [], startedAt }
      ]);
      const r = await y.agentChat(wire, [], sessionId, { planMode });
      if (!aliveRef.current) return;
      // 毫秒级竞态：后台唤醒恰好先抢占了 liveRuns → 不丢消息也不报错，自动入队等它跑完立刻发
      if (r?.error && /还在运行/.test(String(r.error))) {
        setMessages((prev) => prev.slice(0, -2));
        wakeBusyRef.current = true;
        setWakeBusy(true);
        setQueueItems((prev) => [payload, ...prev]);
        return;
      }
      if (r?.error && !r.cancelled) setNote(String(r.error));
      setMessages((prev) => {
        const next = [...prev];
        const last = next[next.length - 1];
        if (!last || last.role !== 'assistant' || !last.streaming) return prev;
        const events = mergeTraceIntoEvents(last.events || [], r?.trace || [], r?.workedMs, { interrupted: !!(r?.cancelled || r?.error) });
        next[next.length - 1] = {
          ...last,
          streaming: false,
          content: r?.cancelled ? (r.partialContent || last.content || '') : (r?.answer || last.content || ''),
          error: r?.error && !r?.cancelled ? String(r.error) : null,
          interrupted: !!r?.cancelled,
          trace: r?.trace || [],
          events,
          workedMs: r?.workedMs ?? (Date.now() - startedAt),
          reasoning: r?.reasoning || ''
        };
        return next;
      });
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
        if (last?.role === 'assistant' && last.streaming) {
          next[next.length - 1] = {
            ...last, streaming: false,
            error: t('发送失败：{msg}（消息未发出，可直接重试）', { msg: String(e?.message || e) })
          };
        }
        return next;
      });
    } finally {
      pendingRef.current = false;
      if (aliveRef.current) {
        setPending(false);
        setTimeout(() => pumpQueue(), 20);
      }
    }
  }, [y, sessionId, sessCfg, planMode, load, pumpQueue]);

  useEffect(() => { sendNowRef.current = sendNow; }, [sendNow]);

  const send = async () => {
    const typed = String(input || '').trim();
    const pasted = pastedBlocks.map((b) => String(b?.text || '')).filter((x) => x.trim());
    const text = [typed, ...pasted].filter((x) => String(x || '').trim()).join('\n\n');
    if (!hasSendableContent({ text, files: attachments }) || !y?.agentChat || !sessionId) return;
    const finalText = composeFinalText(text, attachments);
    const payload = {
      id: `q-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
      text: typed || (attachments.length ? `[${attachments.length} 个附件]` : text.slice(0, 60)),
      rawText: typed,
      previews: attachments,
      finalText
    };
    setInput('');
    setAttachments([]);
    setPastedBlocks([]);
    if (pendingRef.current || wakeBusyRef.current) {
      setQueueItems((prev) => [...prev, payload]);
      return;
    }
    await sendNow(payload);
  };

  const stop = async () => { try { await y?.cancelChat?.(sessionId); } catch { /* 忽略 */ } };

  const removeQueueItem = (id) => setQueueItems((prev) => prev.filter((it) => it.id !== id));
  const moveQueueItemToInput = (id) => {
    const hit = queueRef.current.find((it) => it.id === id);
    if (!hit) return;
    setQueueItems((prev) => prev.filter((it) => it.id !== id));
    setInput((cur) => (cur ? `${cur}\n${hit.rawText || hit.text}` : (hit.rawText || hit.text)));
    if (hit.previews?.length) setAttachments((prev) => [...prev, ...hit.previews]);
  };
  const sendQueueItemNow = (id) => {
    if (pendingRef.current || wakeBusyRef.current) return;
    const hit = queueRef.current.find((it) => it.id === id);
    if (!hit) return;
    setQueueItems((prev) => prev.filter((it) => it.id !== id));
    void sendNow(hit);
  };

  const [approvingId, setApprovingId] = useState('');
  const approve = async (card) => {
    const planId = card?.planId || card?.id || '';
    if (!planId || !y?.superAgent?.approve || approvingId) return;
    setNote('');
    setApprovingId(planId);
    try {
      const r = await y.superAgent.approve(planId);
      if (!aliveRef.current) return;
      if (r && r.ok) setNote(t(SA_TEXT.approveSent));
      else setNote(String(r?.error || t(SA_TEXT.saveFailed, { msg: 'approve' })));
    } catch (e) {
      if (aliveRef.current) setNote(t(SA_TEXT.saveFailed, { msg: e?.message || e }));
    } finally {
      if (aliveRef.current) setApprovingId('');
    }
  };

  const shown = useMemo(() => filterSuperAgentChat(messages), [messages]);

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
  const anyBusy = pending || wakeBusy;

  return (
    <div data-testid="sa-page" className="flex-1 min-h-0 flex flex-col overflow-hidden">
      {/* 顶部：头像 + 名字 + 「统管 N 个工作区」+ 右侧「自动监听」开关 */}
      <div className="shrink-0 flex items-center gap-2.5 px-5 h-14 border-b border-edge/60">
        {avatar
          ? <img src={avatar} alt="" className="w-8 h-8 shrink-0 rounded-full object-cover" />
          : <span aria-hidden="true" className="w-8 h-8 shrink-0 rounded-full flex items-center justify-center bg-gold/[0.14] text-[13px] text-goldSoft">◎</span>}
        <div className="min-w-0 flex-1">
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
          <section className="flex-1 min-w-0 min-h-0 flex flex-col border-r border-edge/60">
            <div ref={ledRef} data-testid="sa-chat" className="flex-1 min-h-0 overflow-y-auto px-5 py-4 space-y-4">
              {shown.length === 0 ? (
                <div className="py-10 text-center text-[12px] leading-relaxed text-mute/50">
                  {sessionId ? t(SA_TEXT.emptyChat) : t(SA_TEXT.noSessionHint)}
                </div>
              ) : shown.map((m, i) => <Bubble key={`${m.id || m.role}-${i}`} y={y} message={m} avatar={avatar} />)}
            </div>

            {wakeBusy && !pending ? (
              <div data-testid="sa-wake-busy" className="shrink-0 px-5 pb-1 flex items-center gap-1.5 text-[11px] text-goldSoft/80">
                <span aria-hidden="true" className="w-1.5 h-1.5 rounded-full bg-goldSoft animate-pulse" />
                <span>{t(SA_TEXT.wakeBusyHint)}</span>
              </div>
            ) : null}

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

            <Composer
              y={y} input={input} setInput={setInput} attachments={attachments} setAttachments={setAttachments}
              comments={[]} onRemoveComment={null}
              pastedBlocks={pastedBlocks} setPastedBlocks={setPastedBlocks}
              editing={null} dragging={dragging} busy={anyBusy} stopping={false} steering={false} compacting={false}
              onToggleEditRestore={() => {}}
              planMode={planMode} onTogglePlan={() => setPlanMode((v) => !v)}
              approval={null} approvalSessionTitle="" queueItems={queueItems} menu={menu} providerMenu={providerMenu}
              permMode={permMode} ctxStats={null} skills={skills} cfg={cfg} sessCfg={sessCfg}
              effortPos={effortPos} activeId={sessionId} slashIndex={slashIndex} setSlashIndex={setSlashIndex}
              onNotice={(msg) => setNote(String(msg || ''))}
              inputRef={saInputRef} modelMenuRef={saModelMenuRef}
              setDragging={setDragging} setMenu={setMenu} setProviderMenu={setProviderMenu} setEffortPos={setEffortPos}
              setSessCfg={setSessCfg} setCfg={setCfg || (() => {})} setPermMode={setPermMode || (() => {})}
              cancelEdit={() => {}} chooseSlash={() => {}} decideApproval={() => {}}
              steerQueueItem={() => {}} moveQueueItemToInput={moveQueueItemToInput}
              removeQueueItem={removeQueueItem} sendQueueItemNow={sendQueueItemNow}
              queueHeld={false}
              send={() => void send()} stop={stop}
              onGoSettings={onGoSettings || (() => {})}
            />
          </section>

          {/* ---- 右列：任务进度 ---- */}
          <aside className="w-[340px] shrink-0 flex flex-col min-h-0">
            <div className="shrink-0 flex items-center gap-2 px-4 pt-4 pb-2">
              <h3 className="min-w-0 flex-1 truncate text-[13px] font-medium text-ink/90">{t(SA_TEXT.progressTitle)}</h3>
            </div>

            <div data-testid="sa-progress" className="flex-1 min-h-0 overflow-y-auto px-4 pb-4">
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
                          <TaskCard key={card.id} card={card} actions={(
                            <>
                              {card.kind !== 'live-session' ? (
                                <button type="button" data-testid="sa-approve" onClick={() => approve(card)}
                                  className="rounded-lg bg-gold/[0.16] px-2.5 py-1.5 text-[11.5px] text-goldSoft hover:bg-gold/[0.26] transition-colors">
                                  {t(SA_TEXT.approve)}
                                </button>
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
