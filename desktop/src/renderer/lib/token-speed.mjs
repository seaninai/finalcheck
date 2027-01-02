// Token 生成速度（tok/s）纯逻辑辅助：整轮累计平均、格式化、Tooltip 拼装与按会话不可变缓存。

const defaultTranslate = (source, vars) => {
  const text = source == null ? '' : String(source);
  if (!vars || typeof vars !== 'object') return text;
  return text.replace(/\{([a-zA-Z0-9_]+)\}/g, (m, k) => (
    Object.prototype.hasOwnProperty.call(vars, k) ? String(vars[k]) : m
  ));
};

export const tokenSpeedKey = (sid) => (sid == null || sid === '' ? 'draft' : String(sid));

/** 格式化 tok/s：异常值返回 ''；>=1000 保留 0 位小数，其余保留 1 位小数。 */
export function formatTokPerSec(n) {
  const v = Number(n);
  if (!Number.isFinite(v) || v <= 0) return '';
  if (v >= 1000) return `${Math.round(v)} tok/s`;
  return `${v.toFixed(1)} tok/s`;
}

function formatMs(ms) {
  const v = Number(ms);
  if (!Number.isFinite(v) || v < 0) return '';
  if (v < 1000) return `${Math.round(v)}ms`;
  return `${(v / 1000).toFixed(2)}s`;
}

function computeTokPerSec(tokens, elapsedMs, fallback = 0) {
  if (tokens > 0 && elapsedMs > 0) return Math.round((tokens * 10000) / elapsedMs) / 10;
  const fb = Number(fallback);
  return Number.isFinite(fb) && fb > 0 ? fb : 0;
}

/** 构造 hover Tooltip：本轮平均速度（实测/估算）、累计输出 tokens、模型总耗时、请求次数与首字耗时。 */
export function buildTokenSpeedTooltip(speed, t = defaultTranslate) {
  if (!speed || typeof speed !== 'object') return '';
  const formatted = formatTokPerSec(speed.tokPerSec);
  if (!formatted) return '';
  const tr = typeof t === 'function' ? t : defaultTranslate;
  const modeLabel = speed.live
    ? tr('本轮平均速度（实时估算）')
    : speed.estimated
      ? tr('本轮平均速度（估算）')
      : tr('本轮平均速度（实测）');
  const parts = [tr('{label}：{speed}', { label: modeLabel, speed: formatted })];
  const outTokens = Number(speed.outputTokens);
  if (Number.isFinite(outTokens) && outTokens > 0) {
    parts.push(tr('累计输出 {n} tokens', { n: Math.round(outTokens) }));
  }
  const elapsed = formatMs(speed.elapsedMs);
  if (elapsed && Number(speed.elapsedMs) > 0) {
    parts.push(tr('模型耗时 {d}', { d: elapsed }));
  }
  const reqs = Number(speed.requests);
  if (Number.isFinite(reqs) && reqs > 0) {
    const n = Math.round(reqs);
    parts.push(n === 1 ? tr('1 次请求') : tr('{n} 次请求', { n }));
  }
  const ttft = formatMs(speed.ttftMs);
  if (ttft && Number.isFinite(Number(speed.ttftMs)) && Number(speed.ttftMs) >= 0) {
    parts.push(tr('首字 {d}', { d: ttft }));
  }
  return parts.join(' · ');
}

/** 读取某会话的 token 速度状态；不存在返回 null。 */
export function getTokenSpeed(map, sid) {
  const key = tokenSpeedKey(sid);
  return (map && Object.prototype.hasOwnProperty.call(map, key) ? map[key] : null) || null;
}

/** 删除某会话的 token 速度状态（不可变更新；键不存在时返回原引用）。 */
export function dropTokenSpeed(map, sid) {
  const base = map && typeof map === 'object' ? map : {};
  const key = tokenSpeedKey(sid);
  if (!Object.prototype.hasOwnProperty.call(base, key)) return base;
  const next = { ...base };
  delete next[key];
  return next;
}

/**
 * 新回合开始时锁定上一轮累计器（live: false, settled: true），不删除缓存条目：
 * - 等待首字（Waiting for gateway...）期间保留上一轮最终速度以静音态占位，避免徽章闪烁消失；
 * - 本轮首个 token-speed 到达时，setTokenSpeed 见 prev.settled === true 自动从 0 开启独立累计，不混入上一轮数值。
 */
export function resetTokenSpeed(map, sid) {
  return settleTokenSpeed(map, sid);
}

/**
 * 合并单次请求的 token-speed 事件到整轮累计平均速度（不可变更新）。
 * - 同一回合跨多次工具调用（多次 LLM 请求）：
 *   - 已完成请求（live: false）累加进 completedTokens / completedMs / completedRequests；
 *   - 流式进行中请求（live: true）实时与已完成部分合并计算 (completedTokens + curTokens) / (completedMs + curMs)；
 * - 上一轮已通过 settleTokenSpeed 锁定（settled: true）时，自动开启新一轮累计，不把上轮带入本轮。
 */
export function setTokenSpeed(map, sid, next) {
  const base = map && typeof map === 'object' ? map : {};
  if (next == null) return dropTokenSpeed(base, sid);
  const key = tokenSpeedKey(sid);
  const prev = base[key];
  const carry = prev && !prev.settled ? prev : null;

  const curTokens = Number.isFinite(Number(next.outputTokens)) ? Math.max(0, Math.round(Number(next.outputTokens))) : 0;
  const curMs = Number.isFinite(Number(next.elapsedMs)) ? Math.max(0, Math.round(Number(next.elapsedMs))) : 0;
  const curTtft = Number.isFinite(Number(next.ttftMs)) ? Math.max(0, Math.round(Number(next.ttftMs))) : 0;
  const isLive = !!next.live;
  const isEstimated = !!next.estimated;

  const prevCompletedTokens = carry ? Math.max(0, Math.round(Number(carry.completedTokens) || 0)) : 0;
  const prevCompletedMs = carry ? Math.max(0, Math.round(Number(carry.completedMs) || 0)) : 0;
  const prevCompletedRequests = carry ? Math.max(0, Math.round(Number(carry.completedRequests) || 0)) : 0;
  const prevCompletedEstimated = carry ? !!carry.completedEstimated : false;

  const totalTokens = prevCompletedTokens + curTokens;
  const totalMs = prevCompletedMs + curMs;
  const tokPerSec = computeTokPerSec(totalTokens, totalMs, next.tokPerSec);
  if (!Number.isFinite(tokPerSec) || tokPerSec <= 0) return base;

  const completedTokens = isLive ? prevCompletedTokens : totalTokens;
  const completedMs = isLive ? prevCompletedMs : totalMs;
  const completedRequests = isLive ? prevCompletedRequests : prevCompletedRequests + 1;
  const completedEstimated = isLive ? prevCompletedEstimated : (prevCompletedEstimated || isEstimated);
  const requests = prevCompletedRequests + 1;
  const ttftMs = prevCompletedRequests > 0 && carry ? Math.max(0, Math.round(Number(carry.ttftMs) || 0)) : curTtft;
  const estimated = isLive ? true : completedEstimated;

  const entry = {
    tokPerSec,
    outputTokens: totalTokens,
    elapsedMs: totalMs,
    ttftMs,
    requests,
    live: isLive,
    estimated,
    completedTokens,
    completedMs,
    completedRequests,
    completedEstimated,
    settled: false
  };

  if (
    prev &&
    prev.tokPerSec === entry.tokPerSec &&
    prev.outputTokens === entry.outputTokens &&
    prev.elapsedMs === entry.elapsedMs &&
    prev.ttftMs === entry.ttftMs &&
    prev.requests === entry.requests &&
    prev.live === entry.live &&
    prev.estimated === entry.estimated &&
    prev.completedTokens === entry.completedTokens &&
    prev.completedMs === entry.completedMs &&
    prev.completedRequests === entry.completedRequests &&
    prev.completedEstimated === entry.completedEstimated &&
    prev.settled === entry.settled
  ) {
    return base;
  }
  return { ...base, [key]: entry };
}

/** 回合结束时锁定本轮总平均速度（live: false, settled: true），保留在底栏显示。 */
export function settleTokenSpeed(map, sid) {
  const base = map && typeof map === 'object' ? map : {};
  const key = tokenSpeedKey(sid);
  const cur = base[key];
  if (!cur || (!cur.live && cur.settled)) return base;
  return { ...base, [key]: { ...cur, live: false, settled: true } };
}
