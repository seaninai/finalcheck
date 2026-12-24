// 0.41.3：上下文用量按会话缓存（纯函数，可单测）。
// 用户反馈：「上下文使用量，切换会话希望直接跟着会话一起出来，而不是卡一会才更新」。
// 以前 ctxStats 是 App 全局一份：切会话后在 500ms 防抖 + IPC 往返期间还显示上一个会话的数字；
// 现在按会话 id 存一份（删掉旧会话后迟到的响应也只写回它自己的格子），切回看过的会话当场就有值。

export const ctxStatsKey = (sessionId) => (sessionId == null || sessionId === '' ? 'draft' : String(sessionId));

/** 取某会话缓存的统计；没有返回 null。 */
export function getCtxStats(map, sessionId) {
  const key = ctxStatsKey(sessionId);
  return (map && Object.prototype.hasOwnProperty.call(map, key) ? map[key] : null) || null;
}

/** 写入某会话的统计。相同引用/相同对象返回原 map（零重渲染）。 */
export function putCtxStats(map, sessionId, stats) {
  const base = map && typeof map === 'object' ? map : {};
  const key = ctxStatsKey(sessionId);
  if (base[key] === stats) return base;
  return { ...base, [key]: stats };
}

/**
 * 拉统计前的防抖延迟：同一会话内消息变化用 500ms 防抖（保持原来的省 CPU 逻辑）；
 * 切会话（前后 sessionId 不同）立刻拉，不等那 500ms。
 */
export function ctxRefreshDelay(prevSessionId, nextSessionId, base = 500) {
  const a = prevSessionId == null ? null : String(prevSessionId);
  const b = nextSessionId == null ? null : String(nextSessionId);
  return a === b ? base : 0;
}

/** 删除会话时清掉它的缓存。 */
export function dropCtxStats(map, sessionId) {
  const base = map && typeof map === 'object' ? map : {};
  const key = ctxStatsKey(sessionId);
  if (!Object.prototype.hasOwnProperty.call(base, key)) return base;
  const next = { ...base };
  delete next[key];
  return next;
}
