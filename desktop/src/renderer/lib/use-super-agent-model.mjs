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
// detailed=false（不在 Super-Agent 页面时）进一步忽略会话运行中的高频 toolCount/currentTool/startedAt 抖动，
// 只保留左栏徽标/副标题需要的状态变化，避免后台工具步进拖慢主对话渲染。
function snapshotSignature(s, detailed = true) {
  if (!s || typeof s !== 'object') return '';
  try {
    const { at: _at, ...rest } = s;
    if (detailed) return JSON.stringify(rest);
    return JSON.stringify(rest, (key, value) => {
      if (key === 'toolCount' || key === 'currentTool' || key === 'activityLabel' || key === 'elapsedMs') return undefined;
      return value;
    });
  } catch { return ''; }
}

export function useSuperAgentModel(y, superAgentSessionId, { pollMs = POLL_MS, lastSeenReportAt = 0, detailed = true } = {}) {
  const language = useLanguage();
  const [snapshot, setSnapshot] = useState(null);
  const [error, setError] = useState('');
  const aliveRef = useRef(true);
  const sigRef = useRef('');
  const detailedRef = useRef(detailed);
  detailedRef.current = detailed;
  const hasApi = !!(y && y.superAgent && typeof y.superAgent.dashboard === 'function');

  const pull = useCallback(async () => {
    if (!hasApi) return;
    try {
      const r = await y.superAgent.dashboard();
      if (!aliveRef.current) return;
      const next = r && typeof r === 'object' ? r : {};
      const sig = snapshotSignature(next, detailedRef.current);
      if (sig !== sigRef.current) {
        sigRef.current = sig;
        setSnapshot(next);
      }
      setError('');
    } catch (e) {
      if (aliveRef.current) setError(String(e?.message || e));
    }
  }, [y, hasApi]);

  // 切到 Super-Agent 页面（detailed 从 false → true）时立即补拉一次完整细节
  useEffect(() => {
    if (detailed && hasApi) {
      sigRef.current = '';
      void pull();
    }
  }, [detailed, hasApi, pull]);

  useEffect(() => {
    aliveRef.current = true;
    if (!hasApi) return undefined;
    void pull();
    // 主进程推变更 → 立刻重拉（节流：同一 tick 内多次触发只拉一次）
    let scheduleTimer = null;
    const schedulePull = (delayMs = 60) => {
      if (scheduleTimer !== null) return;
      scheduleTimer = setTimeout(() => {
        scheduleTimer = null;
        if (aliveRef.current) void pull();
      }, delayMs);
    };
    const off = y.superAgent.onChanged?.(() => schedulePull(60));
    // 任意会话启动/结束/切换工具 → 节流刷新右侧任务进度（非 Super-Agent 页只响应 run-started/run-settled）
    const offEv = y.onAgentEvent?.((p) => {
      const k = p?.ev?.kind || p?.kind;
      if (k === 'run-started' || k === 'run-settled') {
        schedulePull(120);
      } else if (detailedRef.current && (k === 'tool-start' || k === 'tool-end' || k === 'turn-start' || k === 'turn-end')) {
        schedulePull(700);
      }
    });
    const timer = setInterval(() => { void pull(); }, pollMs);
    return () => {
      aliveRef.current = false;
      if (scheduleTimer !== null) { clearTimeout(scheduleTimer); scheduleTimer = null; }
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
