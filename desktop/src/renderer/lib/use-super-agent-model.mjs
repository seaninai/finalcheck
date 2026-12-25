// 0.42.1 Super-Agent 独立整页 / 左栏那一行的数据源（App 拉一份，两边共用）。
//   · dashboard() 快照 → buildTaskProgressModel（右侧「任务进度」面板 + 左栏副标题/徽标）
//   · 主进程 onChanged 立刻重拉；另有 5 秒兜底轮询（有些变更没有推事件）
// 组件本身只负责画；判定与映射在 orchestrator-view.mjs（纯函数，已被单测钉住）。
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { buildTaskProgressModel, buildSuperAgentRowSummary } from './orchestrator-view.mjs';
import { useLanguage } from '../i18n/index.jsx';

const POLL_MS = 5000;

// 0.42.2：轮询结果只在「真变了」时才写 state（去掉秒级变化的 at 字段再比），
// 否则每 5 秒一次 setState 会把整个 App（包括消息列表）重渲一遍 → 切会话/打字都卡。
function snapshotSignature(s) {
  if (!s || typeof s !== 'object') return '';
  try { const { at: _at, ...rest } = s; return JSON.stringify(rest); } catch { return ''; }
}

export function useSuperAgentModel(y, superAgentSessionId, { pollMs = POLL_MS, lastSeenReportAt = 0 } = {}) {
  const language = useLanguage();
  const [snapshot, setSnapshot] = useState(null);
  const [error, setError] = useState('');
  const aliveRef = useRef(true);
  const sigRef = useRef('');
  const hasApi = !!(y && y.superAgent && typeof y.superAgent.dashboard === 'function');

  const pull = useCallback(async () => {
    if (!hasApi) return;
    try {
      const r = await y.superAgent.dashboard();
      if (!aliveRef.current) return;
      const next = r && typeof r === 'object' ? r : {};
      const sig = snapshotSignature(next);
      if (sig !== sigRef.current) {
        sigRef.current = sig;
        setSnapshot(next);
      }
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
    const schedulePull = (delayMs = 60) => {
      if (pending) return;
      pending = true;
      setTimeout(() => { pending = false; void pull(); }, delayMs);
    };
    const off = y.superAgent.onChanged?.(() => schedulePull(60));
    // 任意会话启动/结束/切换工具 → 600ms 节流刷新右侧任务进度（零磁盘扫描，仅内存 liveRuns）
    const offEv = y.onAgentEvent?.((p) => {
      const k = p?.ev?.kind || p?.kind;
      if (k === 'run-started' || k === 'run-settled' || k === 'tool-start' || k === 'tool-end' || k === 'turn-start' || k === 'turn-end') {
        schedulePull(k === 'run-started' || k === 'run-settled' ? 120 : 700);
      }
    });
    const timer = setInterval(() => { void pull(); }, pollMs);
    return () => {
      aliveRef.current = false;
      clearInterval(timer);
      try { off?.(); } catch { /* 取消订阅失败不影响卸载 */ }
      try { offEv?.(); } catch { /* 取消订阅失败不影响卸载 */ }
    };
  }, [y, hasApi, pull, pollMs]);

  const model = useMemo(
    () => buildTaskProgressModel(snapshot, { superAgentSessionId }),
    [snapshot, superAgentSessionId, language]
  );
  const summary = useMemo(
    () => buildSuperAgentRowSummary(model, { lastSeenReportAt }),
    [model, lastSeenReportAt, language]
  );

  return { snapshot, model, summary, error, hasApi, refresh: pull };
}

export default useSuperAgentModel;
