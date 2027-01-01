// Super-Agent 状态同步、会话变动监听与已读标记（从 ../App.jsx 拆出）
import { useEffect, useState } from 'react';
import { useSuperAgentModel } from '../lib/use-super-agent-model.mjs';

export function useSuperAgentSync({ y, page, refreshSessionsRef, refreshProjectSessionsRef }) {
  const [superAgent, setSuperAgent] = useState(null);
  const [superAgentSeenAt, setSuperAgentSeenAt] = useState(() => {
    try { return Number(localStorage.getItem('fc.superAgentSeenAt')) || 0; } catch { return 0; }
  });

  useEffect(() => {
    if (!y?.sessions?.onChanged) return undefined;
    return y.sessions.onChanged((p) => {
      try {
        if (p?.projectId) void refreshProjectSessionsRef.current?.(p.projectId);
        else void refreshSessionsRef.current?.();
      } catch { /* 刷新失败不阻断 */ }
    });
  }, [y, refreshSessionsRef, refreshProjectSessionsRef]);

  useEffect(() => {
    if (!y?.superAgent?.get) return undefined;
    let alive = true;
    const prevSessionId = { current: null };
    Promise.resolve(y.superAgent.get()).then((r) => {
      if (!alive || !r || typeof r !== 'object') return;
      prevSessionId.current = r.sessionId || null;
      setSuperAgent(r);
    }).catch(() => {});
    const off = y.superAgent.onChanged?.((p) => {
      if (!alive || !p || typeof p !== 'object') return;
      setSuperAgent(p);
      if (p.sessionId && p.sessionId !== prevSessionId.current) {
        prevSessionId.current = p.sessionId;
        try { refreshSessionsRef.current?.(); } catch { /* 刷新失败不阻断 */ }
      }
    });
    return () => { alive = false; try { off?.(); } catch { /* 取消订阅失败不影响卸载 */ } };
  }, [y, refreshSessionsRef]);

  const superAgentModel = useSuperAgentModel(y, superAgent?.sessionId || null, {
    lastSeenReportAt: superAgentSeenAt,
    detailed: page === 'superagent'
  });

  useEffect(() => {
    if (page !== 'superagent') return;
    const latest = (superAgentModel.model?.reports || []).reduce((m, r) => Math.max(m, Number(r?.at) || 0), 0);
    const mark = Math.max(Date.now(), latest);
    if (mark > superAgentSeenAt) {
      setSuperAgentSeenAt(mark);
      try { localStorage.setItem('fc.superAgentSeenAt', String(mark)); } catch { /* 忽略 */ }
    }
  }, [page, superAgentModel.model?.reports, superAgentSeenAt]);

  return { superAgent, setSuperAgent, superAgentModel };
}
