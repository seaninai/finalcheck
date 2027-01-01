// 发送管线辅助：新会话落盘、流式回合执行/收尾、手动压缩、队列自动泵（从 ../App.jsx 拆出）
import { useEffect } from 'react';
import { buildSendHistory } from '../lib/interrupted-digest.mjs';
import { nextQueueId } from '../lib/app-helpers.mjs';
import { unwrapIpc } from '../lib/app-runtime-helpers.mjs';
import { enqueue, turnOutcomeOf, canAutoPump } from '../lib/queue-steer.mjs';
import { t } from '../i18n/core.mjs';
import {
  buildSettledAssistantMessage,
  buildErrorAssistantMessage
} from './app-helpers.mjs';

export function useChatSend({
  y,
  activeId,
  activeIdRef,
  activeProjectIdRef,
  planModesRef,
  compactionRef,
  runsRef,
  inflightRef,
  stoppingRef,
  stoppedRef,
  turnOutcomeRef,
  pumpingRef,
  steerRef,
  ownRunIdsRef,
  askCardsRef,
  inputRef,
  sendRef,
  busy,
  stopping,
  compacting,
  input,
  attachments,
  pastedBlocks,
  commentsBySession,
  queueBySession,
  setActiveId,
  setSessions,
  setMessages,
  setInput,
  setPastedBlocks,
  setAttachments,
  setCommentsBySession,
  setEditing,
  setPlanModes,
  setRunningIds,
  setStoppingIds,
  setQueueBySession,
  setCompaction,
  setCompacting,
  setAskCards,
  setMenu,
  rememberSessionProject,
  patchSessionsOf,
  projectIdOfSession,
  refreshProjects,
  refreshProjectSessions,
  refreshSessions,
  openSession,
  scrollDown,
  onCompactReset,
  onTurnCleared
}) {
  const enqueueCurrent = () => {
    const key = activeId || 'draft';
    const typed = input.trim();
    const previews = attachments.map((a) => ({ ...a }));
    const comments = commentsBySession[key] || [];
    setQueueBySession((prev) => ({
      ...prev,
      [key]: enqueue(prev[key], { id: nextQueueId(), text: typed, pasted: pastedBlocks.map((b) => b.text), previews, comments })
    }));
    setInput('');
    setPastedBlocks([]);
    setAttachments([]);
    if (comments.length) setCommentsBySession((prev) => ({ ...prev, [key]: [] }));
    setEditing(null);
  };

  const createSessionForSend = async (sendProjectId, onlyIfDraft = false) => {
    const s = unwrapIpc(await y.sessions.create(t('新会话'), sendProjectId || activeProjectIdRef.current || undefined));
    const sid = s.id;
    if (planModesRef.current.__draft__) {
      const { __draft__: _d, ...rest } = planModesRef.current;
      planModesRef.current = { ...rest, [sid]: true };
      setPlanModes(planModesRef.current);
    }
    if (onlyIfDraft && (activeIdRef.current || activeProjectIdRef.current !== sendProjectId)) return sid;
    setActiveId(sid);
    activeIdRef.current = sid;
    if (sendProjectId) rememberSessionProject(sendProjectId);
    const fresh = { id: s.id, title: s.title, createdAt: s.createdAt, updatedAt: s.updatedAt, turns: 0 };
    if (sendProjectId) patchSessionsOf(sendProjectId, (list) => [fresh, ...list]);
    else setSessions((prev) => [fresh, ...prev]);
    setMessages([]);
    refreshProjects();
    return sid;
  };

  const executeAgentTurn = async ({ sid, sendProjectId, baseMessages, finalText, pastedTexts, typedText, callAgentChat }) => {
    const sendHistory = buildSendHistory(baseMessages);
    const wireHistory = [...sendHistory.wire, { role: 'user', content: finalText }];
    const displayUser = { role: 'user', content: finalText, ...(pastedTexts.length ? { pasted: pastedTexts, typed: typedText } : {}) };
    const history = [...sendHistory.display, displayUser];
    const startedAt = Date.now();
    inflightRef.current.add(sid);
    stoppedRef.current.delete(sid);
    turnOutcomeRef.current.delete(sid);
    stoppingRef.current.delete(sid);
    setStoppingIds((prev) => { if (!prev[sid]) return prev; const n = { ...prev }; delete n[sid]; return n; });
    runsRef.current.set(sid, { content: '', events: [], startedAt, userMessage: finalText, mid: 'live-' + sid + '-' + startedAt });
    setRunningIds((prev) => ({ ...prev, [sid]: true }));
    const isActive = () => activeIdRef.current === sid;
    if (isActive()) {
      setMessages([...history, { role: 'assistant', content: '', streaming: true, events: [], startedAt, mid: runsRef.current.get(sid).mid }]);
      scrollDown();
    }
    try {
      const r = await callAgentChat(wireHistory, sid);
      turnOutcomeRef.current.set(sid, turnOutcomeOf(r));
      if (isActive()) {
        setMessages((prev) => {
          const next = [...prev];
          const last = next.length - 1;
          next[last] = buildSettledAssistantMessage(next[last] || {}, r, t);
          return next;
        });
      }
      if (r.persisted) {
        patchSessionsOf(projectIdOfSession(sid) || sendProjectId, (list) => list
          .map((s) => (s.id === sid ? { ...s, title: r.persisted.title || s.title, updatedAt: r.persisted.updatedAt, turns: s.turns + 1 } : s))
          .sort((a, b) => (b.createdAt || b.updatedAt) - (a.createdAt || a.updatedAt)));
      }
    } catch (e) {
      turnOutcomeRef.current.set(sid, 'error');
      if (isActive()) {
        setMessages((prev) => {
          const next = [...prev];
          next[next.length - 1] = buildErrorAssistantMessage(next[next.length - 1] || {}, e, t);
          return next;
        });
      }
    } finally {
      { const rid = runsRef.current.get(sid)?.runId; if (rid) { ownRunIdsRef.current.add(rid); if (ownRunIdsRef.current.size > 200) ownRunIdsRef.current.delete(ownRunIdsRef.current.values().next().value); } }
      inflightRef.current.delete(sid);
      runsRef.current.delete(sid);
      setRunningIds((prev) => { const n = { ...prev }; delete n[sid]; return n; });
      if (askCardsRef.current.some((c) => c.sessionId === sid)) {
        askCardsRef.current = askCardsRef.current.filter((c) => c.sessionId !== sid);
        setAskCards(askCardsRef.current);
      }
      stoppingRef.current.delete(sid);
      stoppedRef.current.delete(sid);
      setStoppingIds((prev) => { if (!prev[sid]) return prev; const n = { ...prev }; delete n[sid]; return n; });
      pumpingRef.current = false;
      if (isActive()) onTurnCleared();
      if (!isActive()) {
        try { await y?.sessions?.flags?.(sid, { unread: true }); } catch { /* 忽略 */ }
        const pid = projectIdOfSession(sid) || sendProjectId;
        if (pid) refreshProjectSessions(pid); else refreshSessions();
      }
    }
  };

  useEffect(() => {
    const sid = activeId;
    if (!sid) return;
    const q = queueBySession[sid] || [];
    if (!q.length) return;
    const head = q[0];
    const ok = canAutoPump({
      sid,
      busy,
      stopping,
      pumping: pumpingRef.current,
      inflight: inflightRef.current.has(sid),
      steering: steerRef.current.has(sid),
      outcome: turnOutcomeRef.current.get(sid),
      headHeld: head?.hold === true
    });
    if (!ok) return;
    pumpingRef.current = true;
    setQueueBySession((prev) => {
      const cur = prev[sid] || [];
      if (cur[0]?.id !== head.id) return prev;
      return { ...prev, [sid]: cur.slice(1) };
    });
    Promise.resolve().then(() => sendRef.current?.(head));
  }, [activeId, busy, stopping, queueBySession]);

  return { enqueueCurrent, createSessionForSend, executeAgentTurn };
}
