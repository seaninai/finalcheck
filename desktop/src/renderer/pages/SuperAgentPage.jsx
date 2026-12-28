// Super-Agent 独立整页（page === 'superagent'）：
//   左列 = 仿 Muse 顶中悬浮头像 + 居中宽栏对话（无每条消息左侧重复头像）+ Composer
//   右列 = 原生 RightRail（「任务进度」作为固定默认 Tab，与内置浏览器 / 产物 / 文件共用，可拖宽可收起，零原生视图穿透）
import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { t } from '../i18n/core.mjs';
import { useLanguage } from '../i18n/index.jsx';
import { SA_TEXT, filterSuperAgentChat, isAutoWakeMessage, mergeLiveStreamIntoChat, shouldHoldOnRunSettled, summarizeAgentActivity } from '../lib/orchestrator-view.mjs';
import { buildSendHistory } from '../lib/interrupted-digest.mjs';
import { composeFinalText, hasSendableContent } from '../lib/send-gate.mjs';
import { applyAgentEvent, mergeTraceIntoEvents } from '../lib/process-events.mjs';
import { IDLE as COMPACTION_IDLE, reduce as reduceCompaction } from '../lib/compaction.mjs';
import { baseName } from '../lib/app-helpers.mjs';
import {
  emptyRail, openRailTab, activateRailTab, closeRailTab, patchRailTab,
  ensureBrowserRailTab, browserRailOpen, openLauncherTab, chooseFromLauncher
} from '../lib/rail-tabs.mjs';
import Composer from '../components/Composer.jsx';
import CompactionStatus from '../components/CompactionStatus.jsx';
import SuperAgentBoard from '../components/SuperAgentBoard.jsx';
import { SuperAgentBubble } from '../components/SuperAgentBubble.jsx';
import SuperAgentAvatarMenu from '../components/SuperAgentAvatarMenu.jsx';
import { RightRail } from '../chat/RightRail.jsx';

const REFRESH_MS = 15000;
const SA_PROGRESS_TAB_KEY = 'sa-progress';

function messagesSignature(list) {
  if (!Array.isArray(list) || !list.length) return '0';
  const last = list[list.length - 1];
  const lastContent = typeof last?.content === 'string' ? last.content : '';
  return `${list.length}|${last?.id || ''}|${last?.role || ''}|${lastContent.length}|${lastContent.slice(-64)}|${last?.trace?.length || 0}|${last?.error || ''}`;
}

/** 主进程 readAgentRunState 返回 { runId, seq, ... }（无 .running 字段），同时兼容 unwrapIpc / 测试假值 */
function readRunSnapshot(rs) {
  if (!rs || typeof rs !== 'object') return null;
  const inner = rs.data && typeof rs.data === 'object' ? rs.data : rs;
  return (inner.runId || inner.running === true) ? inner : null;
}

function isRunActive(rs) {
  return Boolean(readRunSnapshot(rs));
}

function isSessionRunningError(r) {
  if (!r || typeof r !== 'object') return false;
  if (r.code === 'SESSION_RUNNING') return true;
  return /还在运行|still running/i.test(String(r.error || ''));
}

export default function SuperAgentPage({
  hidden = false,
  y, superAgent = null, model, error = '', hasApi = false,
  onToggleListen, onOpenTaskSession, onRefresh = null, railSidebarWidth = 212,
  approval = null, approvalSessionTitle = '', decideApproval = null,
  cfg = null, setCfg = null, permMode = 'ask', setPermMode = null, skills = [], onGoSettings = null
}) {
  const language = useLanguage();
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
  const [pending, setPending] = useState(false);
  const [stopping, setStopping] = useState(false);
  const [steering, setSteering] = useState(false);
  const [compacting, setCompacting] = useState(false);
  const [compaction, setCompaction] = useState(COMPACTION_IDLE);
  const [wakeBusy, setWakeBusy] = useState(false);
  const [wakeStream, setWakeStream] = useState(null);
  const [note, setNote] = useState('');
  const [held, setHeld] = useState(false); // 队列被扣住（停止 / 报错后不自动发）
  const [approvingId, setApprovingId] = useState('');
  const [ctxStats, setCtxStats] = useState(null);
  // 手机网页：对话全屏，任务看板按需从右侧拉出（0.43.0；以前两栏并排把对话挤成一条）
  const [boardOpen, setBoardOpen] = useState(false);
  const phone = typeof window !== 'undefined' && !!window.__FC_MOBILE__;
  const [saRail, setSaRail] = useState(() => ({ ...emptyRail(), activeKey: SA_PROGRESS_TAB_KEY }));
  const [saRailCollapsed, setSaRailCollapsed] = useState(() => {
    try { return localStorage.getItem('fc.saRailCollapsed') === '1'; } catch { return false; }
  });
  const saRailRef = useRef(saRail);
  saRailRef.current = saRail;
  const saRailCollapsedRef = useRef(saRailCollapsed);
  saRailCollapsedRef.current = saRailCollapsed;
  useEffect(() => {
    try { localStorage.setItem('fc.saRailCollapsed', saRailCollapsed ? '1' : '0'); } catch { /* 忽略 */ }
  }, [saRailCollapsed]);

  const saInputRef = useRef(null);
  const saModelMenuRef = useRef(null);
  const aliveRef = useRef(true);
  const pendingRef = useRef(false);
  const stoppingRef = useRef(false);
  const steeringRef = useRef(false);
  const compactionRef = useRef(COMPACTION_IDLE);
  const wakeBusyRef = useRef(false);
  // 0.43.0：停止 / 报错收尾后把队列扣住，不再自动发下一条（和主对话同一规矩；以前点停止，排队的下一条立刻又起一轮）
  const heldRef = useRef(false);
  const messagesRef = useRef([]);
  const lastMsgSigRef = useRef('');
  const queueRef = useRef([]);
  const sendNowRef = useRef(null);
  const ledRef = useRef(null);
  const nearBottomRef = useRef(true);

  useEffect(() => { messagesRef.current = messages; }, [messages]);
  useEffect(() => { queueRef.current = queueItems; }, [queueItems]);
  useEffect(() => { heldRef.current = held; }, [held]);
  // 轻提示（如「已改名 / 头像已更新 / 已标为完成」）3 秒后自动消散，不常驻在输入框上方
  useEffect(() => {
    if (!note) return undefined;
    const tmr = setTimeout(() => setNote(''), 3000);
    return () => clearTimeout(tmr);
  }, [note]);

  const load = useCallback(async ({ force = false } = {}) => {
    if (!y?.sessions?.open || !sessionId) { setMessages([]); return; }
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
      const sig = messagesSignature(mapped);
      if (!force && sig === lastMsgSigRef.current) return;
      lastMsgSigRef.current = sig;
      messagesRef.current = mapped;
      setMessages(mapped);
    } catch { /* 读档失败：保留空态 */ }
  }, [y, sessionId]);

  const pumpQueue = useCallback(() => {
    if (!aliveRef.current || pendingRef.current || wakeBusyRef.current || heldRef.current) return;
    const list = queueRef.current;
    if (!list.length) return;
    const [head, ...rest] = list;
    queueRef.current = rest;
    setQueueItems(rest);
    if (head && typeof sendNowRef.current === 'function') void sendNowRef.current(head);
  }, []);

  // 初次进入或切换 sessionId：读历史 + 检查主进程里是否已有进行中的回合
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
        const snap = readRunSnapshot(rs);
        if (snap) {
          const isWake = !snap.userMessage || isAutoWakeMessage({ role: 'user', content: snap.userMessage });
          wakeBusyRef.current = true;
          setWakeBusy(true);
          setWakeStream({
            role: 'assistant',
            content: typeof snap.content === 'string' ? snap.content : '',
            streaming: true,
            autoReport: isWake,
            events: Array.isArray(snap.events) ? snap.events : [],
            startedAt: Number(snap.startedAt) || Date.now(),
            activityLabel: typeof snap.activityLabel === 'string' && snap.activityLabel.trim()
              ? snap.activityLabel.trim()
              : (isWake ? t(SA_TEXT.checkingResult) : '')
          });
        }
      } catch { /* 忽略 */ }
    })();
    const timer = setInterval(() => {
      if (!pendingRef.current && !wakeBusyRef.current) void load();
    }, REFRESH_MS);
    return () => { aliveRef.current = false; clearInterval(timer); };
  }, [load, y, sessionId]);

  // 从其他页面切回 Super-Agent 时刷新一次最新消息（空闲时）
  useEffect(() => {
    if (!hidden && sessionId && !pendingRef.current && !wakeBusyRef.current) void load();
  }, [hidden, sessionId, load]);

  // 上下文用量统计：与普通会话共用 finalcheck:context:stats（含唤醒历史、总控提示词、总控工具与网关实测）
  useEffect(() => {
    if (hidden) return undefined;
    if (!y?.contextStats || !sessionId) { setCtxStats(null); return undefined; }
    let cancelled = false;
    const run = () => {
      y.contextStats({ messages: messages.filter((m) => !m.steer), sessionId })
        .then((s) => { if (!cancelled && s && typeof s === 'object') setCtxStats(s); })
        .catch(() => {});
    };
    const timer = setTimeout(run, 300);
    return () => { cancelled = true; clearTimeout(timer); };
  }, [hidden, y, sessionId, messages, cfg, sessCfg]);
  useEffect(() => {
    if (!wakeBusy || !sessionId || !y?.agentRunState) return undefined;
    const tmr = setInterval(() => {
      void (async () => {
        try {
          const rs = await y.agentRunState(sessionId);
          if (!isRunActive(rs) && aliveRef.current && wakeBusyRef.current) {
            wakeBusyRef.current = false;
            setWakeBusy(false);
            setWakeStream(null);
            await load();
            onRefresh?.();
            pumpQueue();
          }
        } catch { /* 忽略 */ }
      })();
    }, 1500);
    return () => clearInterval(tmr);
  }, [wakeBusy, sessionId, y, load, onRefresh, pumpQueue]);

  // 流式 token（同时覆盖用户主动发消息与后台唤醒验收汇报）
  useEffect(() => {
    if (!y?.onAgentToken || !sessionId) return undefined;
    return y.onAgentToken((p) => {
      const sid = p && typeof p === 'object' ? p.sessionId : null;
      if (!sid || sid !== sessionId) return;
      const txt = typeof p.text === 'string' ? p.text : '';
      if (!txt) return;
      if (pendingRef.current) {
        setMessages((prev) => {
          const next = [...prev];
          const last = next[next.length - 1];
          if (!last || last.role !== 'assistant' || !last.streaming) return prev;
          next[next.length - 1] = { ...last, content: (last.content || '') + txt };
          return next;
        });
      } else if (wakeBusyRef.current) {
        setWakeStream((prev) => (prev
          ? { ...prev, content: (prev.content || '') + txt }
          : { role: 'assistant', content: txt, streaming: true, autoReport: true, events: [], startedAt: Date.now(), activityLabel: t(SA_TEXT.checkingResult) }));
      }
    });
  }, [y, sessionId]);

  // 实时事件流（思考 / 工具调用 / 后台唤醒起止 / Super-Agent 自己打开内置浏览器或产物）
  useEffect(() => {
    if (!y?.onAgentEvent || !sessionId) return undefined;
    return y.onAgentEvent((p) => {
      const sid = p && typeof p === 'object' ? p.sessionId : null;
      const ev = p && typeof p === 'object' ? p.ev : p;
      if (!sid || sid !== sessionId || !ev?.kind) return;
      if (ev.kind === 'browser-rail-open') {
        if (browserRailOpen(saRailRef.current, { collapsed: saRailCollapsedRef.current }).expand) setSaRailCollapsed(false);
        setSaRail((cur) => ensureBrowserRailTab(cur, { tabId: ev.tabId || '', url: ev.url || '' }));
        return;
      }
      if (ev.kind === 'artifact-present' && ev.path) {
        setSaRailCollapsed(false);
        setSaRail((cur) => openRailTab(cur, { kind: 'artifact', title: baseName(ev.path), payload: { path: ev.path } }).rail);
        return;
      }
      if (ev.kind === 'compact-start' || ev.kind === 'compact-end') {
        const next = reduceCompaction(compactionRef.current, ev);
        compactionRef.current = next;
        setCompaction(next);
        return;
      }
      if (ev.kind === 'run-started') {
        if (!pendingRef.current) {
          wakeBusyRef.current = true;
          setWakeBusy(true);
          setWakeStream({
            role: 'assistant', content: '', streaming: true, autoReport: true,
            events: [], startedAt: Date.now(), activityLabel: t(SA_TEXT.checkingResult)
          });
        }
        return;
      }
      if (ev.kind === 'run-settled') {
        if (compactionRef.current.phase === 'running') {
          const next = reduceCompaction(compactionRef.current, { kind: 'compact-end', scope: compactionRef.current.scope, cancelled: true });
          compactionRef.current = next;
          setCompaction(next);
        }
        if (!pendingRef.current) {
          const failed = shouldHoldOnRunSettled(ev);
          wakeBusyRef.current = false;
          setWakeBusy(false);
          setWakeStream(null);
          if (failed) {
            heldRef.current = true;
            setHeld(true);
          }
          void load({ force: true }).then(() => { onRefresh?.(); if (!failed) pumpQueue(); });
        }
        return;
      }
      if (pendingRef.current) {
        setMessages((prev) => {
          const next = [...prev];
          const last = next[next.length - 1];
          if (!last || last.role !== 'assistant' || !last.streaming) return prev;
          next[next.length - 1] = applyAgentEvent(last, ev);
          return next;
        });
      } else if (wakeBusyRef.current) {
        setWakeStream((prev) => {
          const base = prev || {
            role: 'assistant', content: '', streaming: true, autoReport: true,
            events: [], startedAt: Date.now(), activityLabel: t(SA_TEXT.checkingResult)
          };
          return applyAgentEvent(base, ev);
        });
      }
    });
  }, [y, sessionId, load, onRefresh, pumpQueue]);

  const sendNow = useCallback(async (payload) => {
    if (!payload?.finalText || !y?.agentChat || !sessionId) return;
    if (pendingRef.current || wakeBusyRef.current) {
      queueRef.current = [...queueRef.current, payload];
      setQueueItems(queueRef.current);
      return;
    }
    setNote('');
    heldRef.current = false;
    setHeld(false);
    nearBottomRef.current = true;
    const outcome = { held: false };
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
      if (isSessionRunningError(r)) {
        setMessages((prev) => prev.slice(0, -2));
        wakeBusyRef.current = true;
        setWakeBusy(true);
        setWakeStream((prev) => prev || {
          role: 'assistant', content: '', streaming: true, autoReport: true,
          events: [], startedAt: Date.now(), activityLabel: t(SA_TEXT.checkingResult)
        });
        queueRef.current = [payload, ...queueRef.current];
        setQueueItems(queueRef.current);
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
      outcome.held = !!(r?.cancelled || r?.error);
      pendingRef.current = false;
      setPending(false);
      await load({ force: true });
    } catch (e) {
      if (!aliveRef.current) return;
      outcome.held = true;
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
        heldRef.current = outcome.held;
        setHeld(outcome.held);
        if (!outcome.held) setTimeout(() => pumpQueue(), 20);
      }
    }
  }, [y, sessionId, sessCfg, planMode, load, pumpQueue]);

  useEffect(() => { sendNowRef.current = sendNow; }, [sendNow]);

  const runCompact = useCallback(async () => {
    if (!y?.compactSession || !sessionId || pendingRef.current || wakeBusyRef.current || compacting) return;
    const mark = (ev) => {
      const next = reduceCompaction(compactionRef.current, { at: Date.now(), ...ev });
      compactionRef.current = next;
      setCompaction(next);
    };
    setCompacting(true);
    mark({ kind: 'compact-start', scope: 'manual' });
    try {
      const r = await y.compactSession(sessionId);
      if (!aliveRef.current) return;
      if (r?.cancelled) mark({ kind: 'compact-end', scope: 'manual', cancelled: true });
      else if (r?.error) mark({ kind: 'compact-end', scope: 'manual', error: r.reason || r.error });
      else {
        compactionRef.current = COMPACTION_IDLE;
        setCompaction(COMPACTION_IDLE);
        await load({ force: true });
      }
    } catch (e) {
      if (aliveRef.current) mark({ kind: 'compact-end', scope: 'manual', error: e?.message || String(e) });
    } finally {
      if (aliveRef.current) {
        setCompacting(false);
        setMenu(null);
      }
    }
  }, [y, sessionId, compacting, load]);

  const send = async () => {
    const typed = String(input || '').trim();
    const pasted = pastedBlocks.map((b) => String(b?.text || '')).filter((x) => x.trim());
    if (!attachments.length && !pasted.length && /^\/compact$/i.test(typed)) {
      setInput('');
      setMenu(null);
      await runCompact();
      return;
    }
    const text = [typed, ...pasted].filter((x) => String(x || '').trim()).join('\n\n');
    if (!hasSendableContent({ text, files: attachments }) || !y?.agentChat || !sessionId) return;
    const finalText = composeFinalText(text, attachments);
    const payload = {
      id: `q-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
      text: typed || (attachments.length ? t(SA_TEXT.attachmentCount, { n: attachments.length }) : text.slice(0, 60)),
      rawText: typed,
      previews: attachments,
      finalText
    };
    setInput('');
    setAttachments([]);
    setPastedBlocks([]);
    if (pendingRef.current || wakeBusyRef.current) {
      queueRef.current = [...queueRef.current, payload];
      setQueueItems(queueRef.current);
      return;
    }
    await sendNow(payload);
  };

  const stop = async () => {
    if (!sessionId || stoppingRef.current) return;
    stoppingRef.current = true;
    setStopping(true);
    try {
      if (compactionRef.current.phase === 'running') {
        const next = reduceCompaction(compactionRef.current, { kind: 'compact-end', scope: compactionRef.current.scope, cancelled: true });
        compactionRef.current = next;
        setCompaction(next);
      }
      await y?.cancelChat?.(sessionId);
    } catch { /* 忽略 */ } finally {
      stoppingRef.current = false;
      if (aliveRef.current) setStopping(false);
    }
  };

  const chooseSlash = (item) => {
    if (!item) { setMenu(null); return; }
    if (item.cmd) setInput(`${item.cmd} `);
    else if (item.name) setInput(`/${item.name} `);
    setMenu(null);
    saInputRef.current?.focus?.();
  };

  const removeQueueItem = (id) => {
    queueRef.current = queueRef.current.filter((it) => it.id !== id);
    setQueueItems(queueRef.current);
  };
  const moveQueueItemToInput = (id) => {
    const hit = queueRef.current.find((it) => it.id === id);
    if (!hit) return;
    queueRef.current = queueRef.current.filter((it) => it.id !== id);
    setQueueItems(queueRef.current);
    setInput((cur) => (cur ? `${cur}\n${hit.rawText || hit.text}` : (hit.rawText || hit.text)));
    if (hit.previews?.length) setAttachments((prev) => [...prev, ...hit.previews]);
  };
  const sendQueueItemNow = (id) => {
    if (pendingRef.current || wakeBusyRef.current) return;
    const hit = queueRef.current.find((it) => it.id === id);
    if (!hit) return;
    queueRef.current = queueRef.current.filter((it) => it.id !== id);
    setQueueItems(queueRef.current);
    void sendNow(hit);
  };
  const steerQueueItem = async (item) => {
    const targetId = typeof item === 'string' ? item : item?.id;
    const hit = queueRef.current.find((it) => it.id === targetId);
    if (!hit || !sessionId || steeringRef.current) return;
    steeringRef.current = true;
    setSteering(true);
    queueRef.current = queueRef.current.filter((it) => it.id !== hit.id);
    setQueueItems(queueRef.current);
    try {
      if (pendingRef.current || wakeBusyRef.current) {
        await stop();
        const deadline = Date.now() + 8000;
        while (aliveRef.current && Date.now() < deadline && (pendingRef.current || wakeBusyRef.current)) {
          await new Promise((r) => setTimeout(r, 120));
        }
      }
      if (!aliveRef.current) return;
      if (pendingRef.current || wakeBusyRef.current) {
        queueRef.current = [hit, ...queueRef.current];
        setQueueItems(queueRef.current);
        setNote(t('旧回合没有及时停止，这条消息已保留在排队区；等它停下来后请手动重发'));
        return;
      }
      await sendNow(hit);
    } finally {
      steeringRef.current = false;
      if (aliveRef.current) setSteering(false);
    }
  };

  // 独立的浏览器入口打开网页（归属 Super-Agent 会话时自动在它的右栏里开浏览器 Tab）
  useEffect(() => {
    if (!y?.onBrowserRailOpen || !sessionId) return undefined;
    return y.onBrowserRailOpen((p) => {
      if ((p?.sessionId ?? null) !== sessionId) return;
      if (browserRailOpen(saRailRef.current, { collapsed: saRailCollapsedRef.current }).expand) setSaRailCollapsed(false);
      setSaRail((cur) => ensureBrowserRailTab(cur, { tabId: p?.tabId || '', url: p?.url || '' }));
    });
  }, [y, sessionId]);

  const approve = useCallback(async (card) => {
    const planId = card?.planId || card?.id || '';
    if (!planId || !y?.superAgent?.approve || approvingId) return;
    setNote('');
    setApprovingId(planId);
    try {
      const r = await y.superAgent.approve(planId);
      if (!aliveRef.current) return;
      if (r && r.ok) {
        setNote(t(SA_TEXT.retrySent));
        onRefresh?.();
      } else {
        setNote(String(r?.error || t(SA_TEXT.saveFailed, { msg: 'retry' })));
      }
    } catch (e) {
      if (aliveRef.current) setNote(t(SA_TEXT.saveFailed, { msg: e?.message || e }));
    } finally {
      if (aliveRef.current) setApprovingId('');
    }
  }, [y, approvingId, onRefresh]);

  const complete = useCallback(async (card) => {
    const planId = card?.planId || card?.id || '';
    if (!planId || !y?.superAgent?.complete || approvingId) return;
    setNote('');
    setApprovingId(planId);
    try {
      const r = await y.superAgent.complete(planId);
      if (!aliveRef.current) return;
      if (r && r.ok) {
        setNote(t(SA_TEXT.markedDoneSent));
        onRefresh?.();
      } else {
        setNote(String(r?.error || t(SA_TEXT.saveFailed, { msg: 'complete' })));
      }
    } catch (e) {
      if (aliveRef.current) setNote(t(SA_TEXT.saveFailed, { msg: e?.message || e }));
    } finally {
      if (aliveRef.current) setApprovingId('');
    }
  }, [y, approvingId, onRefresh]);

  const openSaArtifact = useCallback((filePath) => {
    if (!filePath) return;
    setSaRailCollapsed(false);
    setSaRail((cur) => openRailTab(cur, { kind: 'artifact', title: baseName(filePath), payload: { path: filePath } }).rail);
  }, []);

  const activateSaRailTab = useCallback((key) => {
    if (key === SA_PROGRESS_TAB_KEY) {
      setSaRail((cur) => (cur.activeKey === SA_PROGRESS_TAB_KEY ? cur : { ...cur, activeKey: SA_PROGRESS_TAB_KEY }));
      return;
    }
    setSaRail((cur) => activateRailTab(cur, key).rail);
  }, []);

  const closeSaRailTab = useCallback((key) => {
    if (key == null) {
      setSaRail({ ...emptyRail(), activeKey: SA_PROGRESS_TAB_KEY });
      return;
    }
    setSaRail((cur) => {
      const next = closeRailTab(cur, key).rail;
      return next.activeKey ? next : { ...next, activeKey: SA_PROGRESS_TAB_KEY };
    });
  }, []);

  const updateSaBrowserTitle = useCallback((pageTitle, ownerSessionId = null) => {
    if (ownerSessionId && ownerSessionId !== sessionId) return;
    setSaRail((cur) => patchRailTab(cur, 'browser', { payload: { pageTitle } }).rail);
  }, [sessionId]);

  const handleSaArtifactPage = useCallback((key, n) => {
    setSaRail((cur) => patchRailTab(cur, key, { payload: { pdfPage: n } }).rail);
  }, []);

  const saPendingBadge = (model?.counts?.approval || 0) + (model?.counts?.review || 0);
  const pinnedProgressTab = useMemo(() => ({
    key: SA_PROGRESS_TAB_KEY,
    icon: '◎',
    label: t(SA_TEXT.progressTitle),
    badge: saPendingBadge,
    render: () => (
      <SuperAgentBoard
        embedded
        model={model} error={error} approvingId={approvingId}
        onApprove={approve} onComplete={complete} onOpenTaskSession={onOpenTaskSession}
      />
    )
  }), [model, error, approvingId, approve, complete, onOpenTaskSession, saPendingBadge]);

  const shown = useMemo(() => filterSuperAgentChat(messages), [messages]);
  const displayMessages = useMemo(
    () => (wakeStream && !pending ? mergeLiveStreamIntoChat(shown, wakeStream) : shown),
    [shown, wakeStream, pending]
  );
  const activeStreamingMsg = useMemo(() => {
    const last = displayMessages[displayMessages.length - 1];
    return last && last.role === 'assistant' && last.streaming ? last : null;
  }, [displayMessages]);
  const topLiveStatus = useMemo(
    () => (activeStreamingMsg ? summarizeAgentActivity(activeStreamingMsg).workingLabel : ''),
    [activeStreamingMsg, language]
  );

  const handleChatScroll = useCallback(() => {
    const el = ledRef.current;
    if (!el) return;
    nearBottomRef.current = el.scrollHeight - el.scrollTop - el.clientHeight < 80;
  }, []);

  useEffect(() => {
    const el = ledRef.current;
    if (!el || typeof el.scrollTo !== 'function' || !nearBottomRef.current) return;
    el.scrollTo({ top: el.scrollHeight });
  }, [displayMessages.length, pending, activeStreamingMsg?.content?.length]);

  const workspaces = model?.workspaceCount || 0;
  const enabled = superAgent?.enabled === true;
  const name = String(superAgent?.name || '').trim() || 'Super-Agent';
  const avatar = typeof superAgent?.avatarDataUrl === 'string' ? superAgent.avatarDataUrl : '';
  const anyBusy = pending || wakeBusy || compacting;

  return (
    <div data-testid="sa-page" aria-hidden={hidden || undefined} className={`relative flex-1 min-h-0 flex overflow-hidden${hidden ? ' hidden' : ''}`}>
      {!hasApi ? (
        <div className="flex-1 min-h-0 flex items-center justify-center px-6 text-center text-[12px] leading-relaxed text-mute/50">
          {t(SA_TEXT.dashboardUnavailable)}
        </div>
      ) : (
        <>
          <section className="flex-1 min-w-0 min-h-0 flex flex-col relative">
            {/* 仿 Muse 极简顶栏：左侧极淡工作区数，正中悬浮圆形头像 + 名字 + 实时动作，右侧自动监听开关 */}
            <header className="shrink-0 relative min-h-[72px] flex items-center justify-between px-5 py-2 border-b border-edge/35">
              <div className="min-w-0 text-[11px] text-mute/45 truncate">
                {t(SA_TEXT.workspaces, { n: workspaces })}
              </div>

              <SuperAgentAvatarMenu y={y} name={name} avatar={avatar} liveStatus={topLiveStatus} onNotice={setNote} />

              <div className="shrink-0 flex items-center gap-2.5">
                {phone ? (
                  <button type="button" data-testid="sa-mobile-board-open" onClick={() => setBoardOpen(true)}
                    title={t(SA_TEXT.progressTitle)}
                    className="shrink-0 rounded-lg border border-lift/[0.1] px-2.5 py-1.5 text-[11.5px] text-mute/75 hover:text-ink/90 hover:border-lift/[0.18] transition-colors">
                    ☰ {t(SA_TEXT.progressTitle)}
                  </button>
                ) : null}
                <label className="shrink-0 flex items-center gap-2 text-[11.5px] text-mute/65 cursor-pointer">
                  <span>{t(SA_TEXT.autoWatch)}</span>
                  <button type="button" role="switch" aria-checked={enabled}
                    data-testid="sa-page-switch" onClick={() => onToggleListen?.(!enabled)}
                    title={enabled ? t(SA_TEXT.turnOff) : t(SA_TEXT.turnOn)}
                    className={`relative w-8 h-4 rounded-full transition-colors ${enabled ? 'bg-gold/70' : 'bg-lift/[0.12]'}`}>
                    <span className={`absolute top-0.5 w-3 h-3 rounded-full bg-ink/90 transition-all ${enabled ? 'left-[18px]' : 'left-0.5'}`} />
                  </button>
                </label>
              </div>
            </header>

            <div ref={ledRef} data-testid="sa-chat" onScroll={handleChatScroll} className="flex-1 min-h-0 overflow-y-auto px-5 pt-5 pb-6">
              <div className="max-w-[780px] mx-auto w-full space-y-5">
                {displayMessages.length === 0 ? (
                  <div className="py-12 text-center text-[12px] leading-relaxed text-mute/50">
                    {sessionId ? t(SA_TEXT.emptyChat) : t(SA_TEXT.noSessionHint)}
                  </div>
                ) : displayMessages.map((m, i) => <SuperAgentBubble key={`${m.id || m.role}-${i}`} y={y} message={m} />)}
                <CompactionStatus state={compaction} lang={language} />
              </div>
            </div>

            {wakeBusy && !pending && wakeStream?.autoReport ? (
              <div data-testid="sa-wake-busy" className="shrink-0 px-5 pb-1">
                <div className="max-w-[780px] mx-auto flex items-center gap-1.5 text-[11px] text-goldSoft/80">
                  <span aria-hidden="true" className="w-1.5 h-1.5 rounded-full bg-goldSoft animate-pulse" />
                  <span>{t(SA_TEXT.wakeBusyHint)}</span>
                </div>
              </div>
            ) : null}

            {note ? (
              <div role="status" className="shrink-0 px-5 pb-1">
                <div className="max-w-[780px] mx-auto text-[11px] text-goldSoft">{note}</div>
              </div>
            ) : null}

            <div className="shrink-0 max-w-[820px] mx-auto w-full">
              <Composer
                y={y} input={input} setInput={setInput} attachments={attachments} setAttachments={setAttachments}
                comments={[]} onRemoveComment={null}
                pastedBlocks={pastedBlocks} setPastedBlocks={setPastedBlocks}
                editing={null} dragging={dragging} busy={anyBusy} stopping={stopping} steering={steering} compacting={compacting}
                onToggleEditRestore={() => {}}
                planMode={planMode} onTogglePlan={() => setPlanMode((v) => !v)}
                approval={approval} approvalSessionTitle={approvalSessionTitle} queueItems={queueItems} menu={menu} providerMenu={providerMenu}
                permMode={permMode} ctxStats={ctxStats} skills={skills} cfg={cfg} sessCfg={sessCfg}
                effortPos={effortPos} activeId={sessionId} slashIndex={slashIndex} setSlashIndex={setSlashIndex}
                onNotice={(msg) => setNote(String(msg || ''))}
                inputRef={saInputRef} modelMenuRef={saModelMenuRef}
                setDragging={setDragging} setMenu={setMenu} setProviderMenu={setProviderMenu} setEffortPos={setEffortPos}
                setSessCfg={setSessCfg} setCfg={setCfg || (() => {})} setPermMode={setPermMode || (() => {})}
                cancelEdit={() => {}} chooseSlash={chooseSlash} decideApproval={decideApproval || (() => {})}
                steerQueueItem={steerQueueItem} moveQueueItemToInput={moveQueueItemToInput}
                removeQueueItem={removeQueueItem} sendQueueItemNow={sendQueueItemNow}
                queueHeld={queueItems.length > 0 && held}
                send={() => void send()} stop={stop}
                onGoSettings={onGoSettings || (() => {})}
              />
            </div>
          </section>

          {!phone ? (
            <RightRail
              rail={saRail}
              pinnedTab={pinnedProgressTab}
              defaultWidth={380}
              widthStorageKey="fc.saRailWidth"
              collapsed={saRailCollapsed || hidden}
              onToggleCollapsed={setSaRailCollapsed}
              sidebarWidth={railSidebarWidth}
              y={y}
              sessionId={sessionId}
              isPanelOwner={!hidden}
              onActivate={activateSaRailTab}
              onBrowserTitle={updateSaBrowserTitle}
              onCloseTab={closeSaRailTab}
              onClose={() => closeSaRailTab(null)}
              onNewTab={() => setSaRail((cur) => openLauncherTab(cur))}
              onChooseLaunch={(kind) => setSaRail((cur) => chooseFromLauncher(cur, { kind }))}
              onOpenFile={openSaArtifact}
              onArtifactPage={handleSaArtifactPage}
            />
          ) : null}
        </>
      )}

      {/* 手机：看板按需盖住**整页**（含顶栏）。以前只盖正文区，顶栏还露在上面，
          手机上就变成两条标题栏上下叠着，白占一截屏幕（真机自检量出来的）。 */}
      {phone && boardOpen ? (
        <div data-testid="sa-mobile-board" className="absolute inset-0 z-30 flex flex-col bg-base">
          <div className="shrink-0 flex items-center gap-2 px-3 h-12 border-b border-edge/60">
            <button type="button" data-testid="sa-mobile-board-close" onClick={() => setBoardOpen(false)}
              aria-label={t(SA_TEXT.back)}
              className="p-1.5 rounded-lg text-mute/70 hover:text-ink hover:bg-lift/[0.06] transition-colors">←</button>
            <span className="text-[13px] font-medium text-ink/90">{t(SA_TEXT.progressTitle)}</span>
          </div>
          <SuperAgentBoard
            fullWidth hideTitle
            model={model} error={error} approvingId={approvingId}
            onApprove={approve} onComplete={complete}
            onOpenTaskSession={(sid, pid) => { setBoardOpen(false); onOpenTaskSession?.(sid, pid); }}
          />
        </div>
      ) : null}
    </div>
  );
}
