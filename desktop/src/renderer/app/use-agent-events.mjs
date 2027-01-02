// 主进程 agent 事件流通用分发逻辑（供 App.jsx 的 onAgentEvent 调用）
import { acceptRunPacket } from '../lib/agent-resume.mjs';
import { classifyPacket } from '../lib/remote-sync.mjs';
import { applyAgentEvent } from '../lib/process-events.mjs';
import { reduce as reduceCompaction } from '../lib/compaction.mjs';
import { resetTokenSpeed, setTokenSpeed, settleTokenSpeed } from '../lib/token-speed.mjs';
import { t } from '../i18n/core.mjs';
import {
  insertBeforeStreaming,
  applyAgentEventToMessages,
  buildBgTaskNoticeText
} from './app-helpers.mjs';

export function dispatchAgentEventRest({
  p,
  sid,
  ev,
  activeIdRef,
  runsRef,
  inflightRef,
  ownRunIdsRef,
  compactionRef,
  stoppingRef,
  stoppedRef,
  openSessionRef,
  attachRemoteRunRef,
  settleReattachedRunRef,
  setRunningIds,
  setStoppingIds,
  setCompaction,
  setPlanModes,
  setMessages,
  setTokenSpeedBySession,
  pushNoticeRef
}) {
  const who = classifyPacket({
    sid, runId: p.runId, kind: ev.kind, run: sid ? runsRef.current.get(sid) : null,
    inflight: sid ? inflightRef.current.has(sid) : false, active: !!sid && activeIdRef.current === sid,
    ownRunIds: ownRunIdsRef.current
  });
  if (who === 'settle-reattached') { void settleReattachedRunRef.current?.(sid, p.runId, ev.outcome); return; }
  if (who === 'remote-settled' || who === 'mark-idle') {
    setRunningIds((prev) => { if (!prev[sid]) return prev; const n = { ...prev }; delete n[sid]; return n; });
    if (who === 'remote-settled') void openSessionRef.current?.(sid, null, { stayOnCurrent: true });
    return;
  }
  if (who === 'attach') { attachRemoteRunRef.current?.(sid); return; }
  if (who === 'mark-running') { setRunningIds((prev) => (prev[sid] ? prev : { ...prev, [sid]: true })); return; }
  if (who === 'ignore' || ev.kind === 'run-settled') return;
  if (sid && p.runId && !acceptRunPacket(runsRef.current.get(sid), p)) return;
  if (ev.kind === 'token-speed') {
    if (sid) setTokenSpeedBySession?.((prev) => setTokenSpeed(prev, sid, ev));
    return;
  }
  if (ev.kind === 'mentions') {
    const skipped = Array.isArray(ev.skipped) ? ev.skipped : [];
    if (skipped.length && activeIdRef.current === sid) {
      pushNoticeRef.current?.(t('有 {n} 个 @ 引用没附上：{list}', { n: skipped.length, list: skipped.map((s) => `${s.path}（${s.reason}）`).join('；') }));
    }
    return;
  }
  if (ev.kind === 'plan-mode') {
    if (sid && ev.active === false) {
      setPlanModes((m) => ({ ...m, [sid]: false }));
      if (activeIdRef.current === sid) pushNoticeRef.current?.(t('计划已批准，开始执行'));
    }
    return;
  }
  if (ev.kind === 'notice' || ev.kind === 'warning') {
    const message = String(ev.message || (ev.kind === 'warning' ? ev.text : '') || '').trim();
    if (message && !ev.internal) pushNoticeRef.current?.(sid && activeIdRef.current !== sid ? t('（后台会话）{msg}', { msg: message }) : message);
    if (!sid) return;
  }
  if (!sid) return;
  try {
    const run = runsRef.current.get(sid);
    if (run) Object.assign(run, applyAgentEvent(run, ev));
    if (ev.kind === 'turn-start') setTokenSpeedBySession?.((prev) => resetTokenSpeed(prev, sid));
    if (ev.kind === 'turn-end') setTokenSpeedBySession?.((prev) => settleTokenSpeed(prev, sid));
    if (ev.kind === 'turn-end' && !run?.reattached) {
      setStoppingIds((prev) => { if (!prev[sid]) return prev; const n = { ...prev }; delete n[sid]; return n; });
      stoppingRef.current.delete(sid);
      if (activeIdRef.current === sid && compactionRef.current.phase === 'running') {
        const next = reduceCompaction(compactionRef.current, { kind: 'compact-end', scope: compactionRef.current.scope, cancelled: true });
        compactionRef.current = next;
        setCompaction(next);
      }
    }
    if (activeIdRef.current !== sid) return;
    if (ev.kind === 'bg-task-notice') {
      setMessages((prev) => insertBeforeStreaming(prev, { role: 'notice', content: buildBgTaskNoticeText(ev, t) }));
      return;
    }
    if (ev.kind === 'steer') {
      setMessages((prev) => insertBeforeStreaming(prev, { role: 'user', content: String(ev.text || ''), steer: true }));
      return;
    }
    setMessages((prev) => applyAgentEventToMessages(prev, ev, stoppedRef.current.has(sid)));
  } catch {
    pushNoticeRef.current?.(t('有一个过程事件渲染失败（已跳过，不影响本轮结果）'));
  }
}
