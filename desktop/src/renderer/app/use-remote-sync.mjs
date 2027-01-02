import { useEffect, useRef } from 'react';
import { mergeRunningRun } from '../lib/session-restore.mjs';
import { acceptRunPacket, createReattachPoller } from '../lib/agent-resume.mjs';
import { isOwnSync, sameQueue, selfOrigin } from '../lib/remote-sync.mjs';
import { STOPPING_WATCHDOG_MS, expiredStopping } from '../lib/queue-steer.mjs';
import { reduce as reduceCompaction } from '../lib/compaction.mjs';
import { unwrapIpc } from '../lib/app-runtime-helpers.mjs';
import { resolveLanguage, setLanguage, t } from '../i18n/core.mjs';
import { normalizeTheme } from '../lib/theme.mjs';
import { applyStreamTokenToMessages, renameSessionInCache } from './app-helpers.mjs';

export function useRemoteSync({
  y,
  activeId,
  activeIdRef,
  activeProjectIdRef,
  pageRef,
  runsRef,
  inflightRef,
  stoppingRef,
  stoppedRef,
  turnOutcomeRef,
  compactionRef,
  askCardsRef,
  projectSessionsRef,
  openSessionRef,
  browserFirstUseShownRef,
  queueBySession,
  stoppingIds,
  setMessages,
  setSessions,
  setProjectSessions,
  setRunningIds,
  setStoppingIds,
  setCompaction,
  setCompacting,
  setAskCards,
  setQueueBySession,
  setCfg,
  setPermMode,
  setThemeState,
  setBrowserFirstUseNote,
  patchAskCard,
  pushNotice,
  refreshProjects,
  refreshSessions,
  loadProjectSessions
}) {
  const attachingRef = useRef(new Set());
  const syncPendingRef = useRef({ timer: 0, scopes: new Set(), sessions: new Set() });
  const queueSavedRef = useRef(new Map());

  const attachRemoteRun = (sid) => {
    if (!sid || attachingRef.current.has(sid) || pageRef.current !== 'chat') return;
    attachingRef.current.add(sid);
    void openSessionRef.current?.(sid, null, { stayOnCurrent: true }).finally(() => {
      attachingRef.current.delete(sid);
    });
  };

  const settleReattachedRun = async (sid, runId, outcome = 'error') => {
    const run = runsRef.current.get(sid);
    if (!run?.reattached || run.runId !== runId || run.settling) return;
    run.settling = true;
    runsRef.current.delete(sid);
    inflightRef.current.delete(sid);
    turnOutcomeRef.current.set(sid, outcome);
    stoppingRef.current.delete(sid);
    stoppedRef.current.delete(sid);
    setStoppingIds((prev) => { const next = { ...prev }; delete next[sid]; return next; });
    askCardsRef.current = askCardsRef.current.filter((c) => c.sessionId !== sid);
    setAskCards(askCardsRef.current);
    try {
      if (activeIdRef.current === sid) await openSessionRef.current?.(sid, null, { stayOnCurrent: true });
    } finally {
      if (!runsRef.current.has(sid) && !inflightRef.current.has(sid)) {
        setRunningIds((prev) => { const next = { ...prev }; delete next[sid]; return next; });
      }
    }
  };

  useEffect(() => {
    if (!y?.agentRunState) return undefined;
    const poller = createReattachPoller({
      runs: runsRef.current,
      read: async (sid, cursor) => unwrapIpc(await y.agentRunState(sid, cursor)),
      onSettle: settleReattachedRun,
      onChange: (sid, run, startedStopping) => {
        if (startedStopping && !stoppedRef.current.has(sid)) {
          stoppedRef.current.add(sid);
          stoppingRef.current.add(sid);
          setStoppingIds((prev) => ({ ...prev, [sid]: Date.now() }));
        }
        if (activeIdRef.current !== sid) return;
        const revision = { ...run };
        const stopped = stoppedRef.current.has(sid);
        setMessages((prev) => mergeRunningRun(prev, revision, { stopped }).messages);
      }
    });
    const timer = setInterval(() => {
      for (const [sid, run] of runsRef.current) void poller.poll(sid, run);
    }, 1000);
    return () => { poller.dispose(); clearInterval(timer); };
  }, [y]);

  useEffect(() => {
    if (!y?.onAgentToken) return undefined;
    let bufSid = null;
    let bufText = '';
    let rafId = null;
    const flush = () => {
      rafId = null;
      const sid = bufSid;
      const txt = bufText;
      bufSid = null;
      bufText = '';
      if (!sid || !txt || activeIdRef.current !== sid) return;
      setMessages((prev) => applyStreamTokenToMessages(prev, txt, stoppedRef.current.has(sid)));
    };
    const off = y.onAgentToken((p) => {
      try {
        const sid = p && typeof p === 'object' ? p.sessionId : null;
        const txt = p && typeof p === 'object' ? p.text : '';
        if (!sid || typeof txt !== 'string' || !txt) return;
        const run = runsRef.current.get(sid);
        if (p.runId && !acceptRunPacket(run, p)) return;
        if (run) run.content += txt;
        if (activeIdRef.current !== sid) return;
        if (bufSid && bufSid !== sid) bufText = '';
        bufSid = sid;
        bufText += txt;
        if (rafId == null) {
          rafId = typeof requestAnimationFrame === 'function'
            ? requestAnimationFrame(flush)
            : setTimeout(flush, 16);
        }
      } catch { /* 单个 token 异常不能让后续 token 全部丢失 */ }
    });
    return () => {
      if (rafId != null) {
        if (typeof cancelAnimationFrame === 'function') cancelAnimationFrame(rafId);
        else clearTimeout(rafId);
        rafId = null;
      }
      bufSid = null;
      bufText = '';
      try { off?.(); } catch { /* 忽略 */ }
    };
  }, [y]);

  useEffect(() => {
    return y?.onWakeupDue?.(({ sessionId }) => {
      if (sessionId && !inflightRef.current.has(sessionId)) {
        void openSessionRef.current?.(sessionId, null, { stayOnCurrent: true });
      }
    });
  }, [y]);

  useEffect(() => {
    if (!y?.onBrowserFirstUse) return undefined;
    return y.onBrowserFirstUse((p) => {
      if (!p || browserFirstUseShownRef.current) return;
      browserFirstUseShownRef.current = true;
      setBrowserFirstUseNote(true);
    });
  }, [y]);

  useEffect(() => {
    if (!y?.onSessionTitle) return undefined;
    return y.onSessionTitle((p) => {
      if (!p?.sessionId || !p?.title) return;
      const { touched, next } = renameSessionInCache(projectSessionsRef.current, p.sessionId, p.title);
      if (touched) {
        projectSessionsRef.current = next;
        setProjectSessions(next);
      }
      setSessions((prev) => prev.map((s) => (s.id === p.sessionId ? { ...s, title: p.title } : s)));
    });
  }, [y]);

  useEffect(() => {
    if (!y?.onSync) return undefined;
    const me = selfOrigin();
    const flush = async () => {
      const pend = syncPendingRef.current;
      const scopes = new Set(pend.scopes);
      const touched = new Set(pend.sessions);
      pend.scopes.clear();
      pend.sessions.clear();
      pend.timer = 0;
      if (scopes.has('projects')) await refreshProjects();
      if (scopes.has('sessions') || scopes.has('session') || scopes.has('projects')) {
        await refreshSessions();
        for (const pid of Object.keys(projectSessionsRef.current)) {
          if (pid !== activeProjectIdRef.current) void loadProjectSessions(pid, { force: true });
        }
      }
      if (scopes.has('config')) {
        y.getConfig?.().then((c) => {
          setCfg(c);
          setPermMode(c?.permissionMode === 'full' ? 'full' : 'ask');
          setLanguage(resolveLanguage(c?.language, navigator.language));
          setThemeState(normalizeTheme(c?.theme));
        }).catch(() => {});
      }
      const sid = activeIdRef.current;
      if (sid && scopes.has('session') && touched.has(sid) && !inflightRef.current.has(sid) && pageRef.current === 'chat') {
        void openSessionRef.current?.(sid);
      }
    };
    const unsub = y.onSync((p) => {
      if (!p || isOwnSync(p, me)) return;
      if (p.scope === 'queue') {
        const sid = String(p.sessionId || '');
        if (!sid || !y.sessions?.queueGet) return;
        void Promise.resolve(y.sessions.queueGet(sid)).then((stored) => {
          const list = Array.isArray(stored) ? stored : [];
          setQueueBySession((prev) => {
            if (sameQueue(prev[sid], list)) return prev;
            const next = list.map((it) => ({ ...it, hold: true }));
            queueSavedRef.current.set(sid, JSON.stringify(next));
            return { ...prev, [sid]: next };
          });
        }).catch(() => {});
        return;
      }
      const pend = syncPendingRef.current;
      pend.scopes.add(p.scope);
      if (p.sessionId) pend.sessions.add(String(p.sessionId));
      if (!pend.timer) pend.timer = window.setTimeout(() => { void flush(); }, 250);
    });
    return () => {
      unsub?.();
      const pend = syncPendingRef.current;
      if (pend.timer) { clearTimeout(pend.timer); pend.timer = null; }
    };
  }, [y]);

  useEffect(() => {
    if (!y?.onAskUserResolved) return undefined;
    const me = selfOrigin();
    return y.onAskUserResolved((p) => {
      if (!p?.callId || isOwnSync(p, me)) return;
      const card = askCardsRef.current.find((c) => c.callId === p.callId);
      if (!card || card.status !== 'pending') return;
      patchAskCard(
        p.callId,
        p.ok
          ? { status: 'answered', answer: p.answer || '' }
          : { status: 'expired', answer: '', error: t('该提问已在另一台设备上处理') }
      );
    });
  }, [y]);

  useEffect(() => {
    const save = y?.sessions?.queueSave;
    if (!save) return;
    for (const [sid, list] of Object.entries(queueBySession)) {
      if (!sid || sid === 'draft') continue;
      const sig = JSON.stringify(list || []);
      if (queueSavedRef.current.get(sid) === sig) continue;
      queueSavedRef.current.set(sid, sig);
      try {
        Promise.resolve(save(sid, list || [])).catch(() => { queueSavedRef.current.delete(sid); });
      } catch {
        queueSavedRef.current.delete(sid);
      }
    }
  }, [queueBySession, y]);

  useEffect(() => {
    if (!Object.keys(stoppingIds).length) return undefined;
    const timer = setInterval(() => {
      const expired = expiredStopping(stoppingIds, Date.now());
      if (!expired.length) return;
      for (const id of expired) stoppingRef.current.delete(id);
      setStoppingIds((prev) => {
        const next = { ...prev };
        for (const id of expired) delete next[id];
        return next;
      });
      pushNotice(t('等待回合收尾超过 {n}s，已恢复可发送（若刚才的回合仍在后台运行，它的结果仍会落库）', { n: STOPPING_WATCHDOG_MS / 1000 }));
    }, 1000);
    return () => clearInterval(timer);
  }, [stoppingIds]);

  const stop = async () => {
    const sid = activeIdRef.current ?? activeId;
    if (!sid || stoppingRef.current.has(sid)) return;
    if (compactionRef.current.phase === 'running' && !inflightRef.current.has(sid)) {
      stoppingRef.current.add(sid);
      const next = reduceCompaction(compactionRef.current, { kind: 'compact-end', scope: compactionRef.current.scope, cancelled: true });
      compactionRef.current = next;
      setCompaction(next);
      setCompacting(false);
      setRunningIds((prev) => { if (!prev[sid]) return prev; const n = { ...prev }; delete n[sid]; return n; });
      try { await y?.compactCancel?.(sid); } catch { /* 取消失败：主进程最多 30s 超时自行收尾 */ }
      stoppingRef.current.delete(sid);
      return;
    }
    stoppingRef.current.add(sid);
    stoppedRef.current.add(sid);
    if (compactionRef.current.phase === 'running') {
      const next = reduceCompaction(compactionRef.current, { kind: 'compact-end', scope: compactionRef.current.scope, cancelled: true });
      compactionRef.current = next;
      setCompaction(next);
    }
    setStoppingIds((prev) => ({ ...prev, [sid]: Date.now() }));
    setMessages((prev) => {
      const next = [...prev];
      const last = next[next.length - 1];
      if (last?.role === 'assistant' && last.streaming) {
        next[next.length - 1] = { ...last, streaming: false, interrupted: true };
      }
      return next;
    });
    setRunningIds((prev) => { const n = { ...prev }; delete n[sid]; return n; });
    askCardsRef.current = askCardsRef.current.map((c) => (
      c.sessionId === sid && c.status === 'pending' ? { ...c, status: 'cancelled', error: t('用户取消') } : c
    ));
    setAskCards(askCardsRef.current);
    try { await y?.cancelChat(sid); } catch { /* 忽略 */ }
  };

  return { attachRemoteRun, settleReattachedRun, stop };
}
