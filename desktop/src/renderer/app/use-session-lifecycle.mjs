// 会话打开收尾、草稿重置与排队恢复助手（从 ../App.jsx 拆出）
import { mergeRunningRun } from '../lib/session-restore.mjs';
import { t } from '../i18n/core.mjs';

export function useSessionLifecycle({
  y,
  activeIdRef,
  activeProjectIdRef,
  runsRef,
  stoppedRef,
  askCardsRef,
  stickRef,
  inputRef,
  queueBySession,
  setActiveId,
  setMessages,
  setEditing,
  setAttachments,
  setInput,
  setPastedBlocks,
  setStepView,
  setSessCfg,
  setPage,
  setQueueBySession,
  cfgDefaults,
  applySessionCfg,
  rememberSessionProject,
  projectIdOfSession,
  refreshSessions,
  resetDraftStateRef,
  mapLoadedMessage,
  filterRestoredQueue
}) {
  const resetDraftState = () => {
    setActiveId(null);
    activeIdRef.current = null;
    stickRef.current = true;
    setMessages([]);
    setEditing(null);
    setAttachments([]);
    setInput('');
    setPastedBlocks([]);
    setStepView(null);
    setSessCfg(cfgDefaults());
    setPage('chat');
    requestAnimationFrame(() => inputRef.current?.focus());
  };
  resetDraftStateRef.current = resetDraftState;

  const hydrateOpenedSession = async (s, id, projectId) => {
    rememberSessionProject(projectId || projectIdOfSession(s.id) || activeProjectIdRef.current);
    setActiveId(s.id);
    activeIdRef.current = s.id;
    applySessionCfg(s);
    stickRef.current = true;
    const hasLiveAsk = askCardsRef.current.some((c) => c.sessionId === s.id);
    const loaded = (s.messages || []).map((m) => mapLoadedMessage(m, hasLiveAsk));
    const run = runsRef.current.get(id);
    const merged = mergeRunningRun(loaded, run, { stopped: stoppedRef.current.has(id) });
    setMessages(merged.messages);
    setStepView(null);
    setPage('chat');
    try {
      const hadLocal = (queueBySession[s.id] || []).length > 0;
      if (!hadLocal && y.sessions?.queueGet) {
        const stored = await y.sessions.queueGet(s.id);
        const restored = filterRestoredQueue(stored);
        if (restored.length) {
          setQueueBySession((prev) => {
            if ((prev[s.id] || []).length) return prev;
            return { ...prev, [s.id]: restored.map((it) => ({ ...it, hold: true })) };
          });
          if (activeIdRef.current !== s.id) return;
          setMessages((prev) => [...prev, { role: 'notice', content: t('已恢复 {n} 条排队消息为「待发送」：点「发送」才会发出', { n: restored.length }) }]);
        }
      }
    } catch { /* 读档失败不阻断打开会话 */ }
    refreshSessions(projectId || activeProjectIdRef.current);
  };

  return { resetDraftState, hydrateOpenedSession };
}
