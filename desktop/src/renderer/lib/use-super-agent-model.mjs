// 0.42.1 Super-Agent 独立整页 / 左栏那一行的数据源（App 拉一份，两边共用）。
//   · dashboard() 快照 → buildTaskProgressModel（右侧「任务进度」面板 + 左栏副标题/徽标）
//   · 主进程 onChanged 立刻重拉；另有 5 秒兜底轮询（有些变更没有推事件）
// 组件本身只负责画；判定与映射在 orchestrator-view.mjs（纯函数，已被单测钉住）。
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { buildTaskProgressModel, buildSuperAgentRowSummary } from './orchestrator-view.mjs';

const POLL_MS = 5000;

export function useSuperAgentModel(y, superAgentSessionId, { pollMs = POLL_MS } = {}) {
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
    // 主进程推变更 → 立刻重拉（节流：同一 tick 内多次触发只拉一次）
    let pending = false;
    const off = y.superAgent.onChanged?.(() => {
      if (pending) return;
      pending = true;
      setTimeout(() => { pending = false; void pull(); }, 60);
    });
    const timer = setInterval(() => { void pull(); }, pollMs);
    return () => {
      aliveRef.current = false;
      clearInterval(timer);
      try { off?.(); } catch { /* 取消订阅失败不影响卸载 */ }
    };
  }, [y, hasApi, pull, pollMs]);

  const model = useMemo(
    () => buildTaskProgressModel(snapshot, { superAgentSessionId }),
    [snapshot, superAgentSessionId]
  );
  const summary = useMemo(() => buildSuperAgentRowSummary(model), [model]);

  return { snapshot, model, summary, error, hasApi, refresh: pull };
}

export default useSuperAgentModel;
