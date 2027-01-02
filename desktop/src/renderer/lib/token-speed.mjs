// Token 生成速度（tok/s）纯逻辑辅助：格式化、Tooltip 拼装与按会话不可变缓存。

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

/** 构造 hover Tooltip：实测/估算、输出 tokens、生成耗时、TTFT。 */
export function buildTokenSpeedTooltip(speed, t = defaultTranslate) {
  if (!speed || typeof speed !== 'object') return '';
  const formatted = formatTokPerSec(speed.tokPerSec);
  if (!formatted) return '';
  const tr = typeof t === 'function' ? t : defaultTranslate;
  const modeLabel = speed.live
    ? tr('生成速度（实时估算）')
    : speed.estimated
      ? tr('生成速度（估算）')
      : tr('生成速度（实测）');
  const parts = [tr('{label}：{speed}', { label: modeLabel, speed: formatted })];
  const outTokens = Number(speed.outputTokens);
  if (Number.isFinite(outTokens) && outTokens > 0) {
    parts.push(tr('输出 {n} tokens', { n: Math.round(outTokens) }));
  }
  const elapsed = formatMs(speed.elapsedMs);
  if (elapsed && Number(speed.elapsedMs) > 0) {
    parts.push(tr('耗时 {d}', { d: elapsed }));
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

/** 写入某会话的 token 速度状态（不可变更新；值相同返回原引用，避免无意义重渲染）。 */
export function setTokenSpeed(map, sid, next) {
  const base = map && typeof map === 'object' ? map : {};
  if (next == null) return dropTokenSpeed(base, sid);
  const tokPerSec = Number(next.tokPerSec);
  if (!Number.isFinite(tokPerSec) || tokPerSec <= 0) return base;
  const key = tokenSpeedKey(sid);
  const entry = {
    tokPerSec,
    outputTokens: Number.isFinite(Number(next.outputTokens)) ? Math.max(0, Math.round(Number(next.outputTokens))) : 0,
    elapsedMs: Number.isFinite(Number(next.elapsedMs)) ? Math.max(0, Math.round(Number(next.elapsedMs))) : 0,
    ttftMs: Number.isFinite(Number(next.ttftMs)) ? Math.max(0, Math.round(Number(next.ttftMs))) : 0,
    live: !!next.live,
    estimated: !!next.estimated
  };
  const prev = base[key];
  if (
    prev &&
    prev.tokPerSec === entry.tokPerSec &&
    prev.outputTokens === entry.outputTokens &&
    prev.elapsedMs === entry.elapsedMs &&
    prev.ttftMs === entry.ttftMs &&
    prev.live === entry.live &&
    prev.estimated === entry.estimated
  ) {
    return base;
  }
  return { ...base, [key]: entry };
}

/** 回合结束时将某会话的速度状态置为终态（live: false），保留最终速度供查看。 */
export function settleTokenSpeed(map, sid) {
  const base = map && typeof map === 'object' ? map : {};
  const key = tokenSpeedKey(sid);
  const cur = base[key];
  if (!cur || !cur.live) return base;
  return { ...base, [key]: { ...cur, live: false } };
}
