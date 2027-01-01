import { applyAgentEvent, mergeTraceIntoEvents } from '../lib/process-events.mjs';

export const CTX_REFRESH_MS = 5 * 60 * 1000;

export const DURABLE_STATUS_LABELS = {
  pending: '等待',
  running: '运行中',
  completed: '已完成',
  cancelled: '已取消',
  'needs-review': '待核对'
};

export function formatDurableRunList(items, labels = DURABLE_STATUS_LABELS) {
  return (Array.isArray(items) ? items : []).map((row) => {
    const details = [
      row.result?.error,
      row.lastError,
      row.checkpoint?.tool && [row.checkpoint.tool, row.checkpoint.phase].join(' ')
    ].filter(Boolean);
    return [`${labels[row.status] || row.status}  ${row.id}  ${row.label || ''}`, ...details].join('  ');
  }).join('\n');
}

export function formatWakeupNotice(item, parsed, t) {
  const it = item || {};
  return t('⏰ 已设定：{in}执行「{label}」{rep}（无人值守回合只做只读操作）', {
    in: String(it.humanIn || '') || t('稍后'),
    label: String(it.label || parsed.prompt).slice(0, 40),
    rep: parsed.repeat === -1
      ? t('，之后一直重复')
      : (parsed.repeat > 0 ? t('，共重复 {n} 次', { n: parsed.repeat }) : '')
  });
}

export function formatWatchListNotice(items, t, formatEvery) {
  const list = Array.isArray(items) ? items : [];
  if (!list.length) {
    return t('这个会话还没有监听器：/watch issues owner/repo 盯一个新 issue，或 /watch run 10m -- 命令');
  }
  return list.map((it) => t('· {name}（{every}，{state}）', {
    name: String(it.name || it.id),
    every: formatEvery(it.everyMs, t),
    state: it.enabled === false ? t('已暂停') : t('监听中')
  })).join('\n');
}

export function formatWatchStopNotice(parsed, removed, error, t) {
  if (error) return t('没有停掉：{msg}', { msg: error });
  return parsed.id === 'all'
    ? t('已停掉本会话的 {n} 个监听器', { n: removed })
    : t('已停掉监听器 {id}', { id: parsed.id });
}

export function formatWatchAddedNotice(item, parsed, baseline, t, formatEvery) {
  const it = item || {};
  return parsed.type === 'command'
    ? t('👂 已开始监听：{every}执行「{name}」。有新输出会自动在这个会话里告诉你', {
      every: formatEvery(it.everyMs, t),
      name: String(it.name || parsed.command).slice(0, 60)
    })
    : t('👂 已开始监听 {repo} 的新 issue：{every}查一次，现有 {n} 条已记为基线；有新 issue 会自动在这个会话里告诉你', {
      repo: String(it.repo || parsed.repo),
      every: formatEvery(it.everyMs, t),
      n: baseline ?? 0
    });
}

export function insertBeforeStreaming(prev, row) {
  const lastIndex = prev.length - 1;
  if (lastIndex >= 0 && prev[lastIndex]?.role === 'assistant' && prev[lastIndex]?.streaming) {
    return [...prev.slice(0, lastIndex), row, prev[lastIndex]];
  }
  return [...prev, row];
}

export function applyStreamTokenToMessages(prev, txt, isStopped) {
  const next = [...prev];
  const last = next[next.length - 1];
  if (last?.role !== 'assistant' || last.error) return prev;
  if (last.streaming) {
    next[next.length - 1] = { ...last, content: last.content + txt };
  } else if (isStopped && last.interrupted) {
    next[next.length - 1] = { ...last, content: (last.content || '') + txt, streaming: false };
  }
  return next;
}

export function applyAgentEventToMessages(prev, ev, isStopped) {
  const i = prev.length - 1;
  if (i < 0 || prev[i]?.role !== 'assistant') return prev;
  if (isStopped) {
    if (ev.kind !== 'turn-end') return prev;
    const next = [...prev];
    next[i] = { ...applyAgentEvent(prev[i], ev), streaming: false, interrupted: true };
    return next;
  }
  if (!prev[i].streaming) return prev;
  const next = [...prev];
  next[i] = applyAgentEvent(prev[i], ev);
  return next;
}

export function buildBgTaskNoticeText(ev, t) {
  const what = ev.taskKind === 'agent'
    ? t('后台子代理「{title}」', { title: String(ev.title || '') })
    : t('后台命令 {id}', { id: String(ev.id || '') });
  const status = ev.status === 'done'
    ? t('已完成')
    : ev.status === 'failed'
      ? t('失败')
      : t('已停止');
  return t('⚙ {what} {status}，结果已交给 AI', { what, status });
}

export function applySlashChoice(input, item) {
  const m = input.match(/(^|\s)\/([a-z0-9-]*)$/i);
  const head = m ? input.slice(0, m.index) + (m[1] || '') : input;
  return `${head}/${item.name} `;
}

export function buildSettledAssistantMessage(pm, r, t) {
  const fallbackMs = pm.startedAt ? Date.now() - pm.startedAt : undefined;
  const timeline = {
    events: mergeTraceIntoEvents(pm.events || [], r.trace || [], r.workedMs, { interrupted: !!(r.cancelled || r.error) }),
    startedAt: pm.startedAt,
    workedMs: r.workedMs ?? pm.workedMs ?? fallbackMs,
    reasoning: r.reasoning || undefined,
    model: r.model || undefined,
    mid: pm.mid || undefined
  };
  if (r.cancelled || r.error === '已取消') {
    return { role: 'assistant', content: r.partialContent || pm.content || '', interrupted: true, trace: r.trace || [], ...timeline };
  }
  if (r.error) {
    return { role: 'assistant', content: '', error: r.error, trace: r.trace || [], ...timeline };
  }
  return { role: 'assistant', content: r.answer || pm.content || t('(空回复)'), trace: r.trace || [], ...timeline };
}

export function buildErrorAssistantMessage(pm, err, t) {
  return {
    role: 'assistant',
    content: '',
    error: t('Agent 调用失败：{msg}', { msg: err.message }),
    trace: [],
    events: mergeTraceIntoEvents(pm.events, pm.trace, pm.workedMs, { interrupted: true }),
    startedAt: pm.startedAt,
    workedMs: pm.workedMs ?? (pm.startedAt ? Date.now() - pm.startedAt : undefined)
  };
}

export function resolveSubagentTarget(railTab, stepView, sessionId = null, matchSession = false) {
  if (railTab && railTab.kind === 'subagent') {
    return { ...(railTab.payload || {}), key: stepView?.key };
  }
  if (!matchSession) return stepView;
  return (stepView && sessionId != null && String(stepView.sessionId) === String(sessionId)) ? stepView : null;
}

export function renameSessionInCache(cache, sessionId, title) {
  let touched = false;
  const next = {};
  for (const [pid, list] of Object.entries(cache)) {
    if (!Array.isArray(list) || !list.some((s) => s.id === sessionId)) {
      next[pid] = list;
      continue;
    }
    touched = true;
    next[pid] = list.map((s) => (s.id === sessionId ? { ...s, title } : s));
  }
  return { touched, next };
}

export function resolveTargetProject(activeSessionProjectId, activeProjectId, projects) {
  return [activeSessionProjectId, activeProjectId]
    .map((id) => projects.find((p) => p.id === id))
    .find(Boolean) || projects[0] || null;
}
