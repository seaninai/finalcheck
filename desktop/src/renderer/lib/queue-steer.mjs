// 排队 + Steer + 队列泵闸门 / 停止看门狗（从 App.jsx 抽离的纯函数模块，无副作用、无 React/JSX）

// ---- 排队（AI 回合进行中还能继续发消息） ----

export const enqueue = (list, item) => [...(Array.isArray(list) ? list : []), item];

export const takeNext = (list) => {
  const l = Array.isArray(list) ? list : [];
  return l.length ? { item: l[0], rest: l.slice(1) } : { item: null, rest: l };
};

export const removeById = (list, id) => {
  const l = Array.isArray(list) ? list : [];
  return l.some((x) => x && x.id === id) ? l.filter((x) => x && x.id !== id) : l;
};

export const moveToInput = (list, id) => {
  const l = Array.isArray(list) ? list : [];
  const item = l.find((x) => x && x.id === id) || null;
  return { item, rest: item ? l.filter((x) => x && x.id !== id) : l };
};

// ---- Steer（消息立刻上屏 + 中断当前回合 + 用这条消息重开一回合） ----

// 排队项 → 真正发出去的正文（与 sendOnce 的组装顺序一致：正文 → 粘贴块 → 附件清单）
export const steerMessageText = (item) => {
  const typed = String((item && item.text) || '').trim();
  const pasted = ((item && item.pasted) || []).filter((x) => String(x || '').trim());
  const previews = (item && item.previews) || [];
  const attach = previews.length ? '[附件]\n' + previews.map((a) => `- ${a.path}`).join('\n') : '';
  return [typed, ...pasted, attach].filter((x) => String(x || '').trim()).join('\n\n');
};

// 乐观上屏：插在「正在流式的助手气泡」之前（保持「最后一条是 assistant」的归约约定），
// local:true 表示只是本地占位——sendOnce 组织 wire history 时会过滤掉它，
// 真实消息随后由 sendOnce 自己入列，避免同一条消息出现两条。
export const insertUserBubble = (messages, text) => {
  const list = Array.isArray(messages) ? messages : [];
  const bubble = { role: 'user', content: String(text || ''), local: true };
  const i = list.length - 1;
  if (i >= 0 && list[i] && list[i].role === 'assistant' && list[i].streaming) {
    return [...list.slice(0, i), bubble, list[i]];
  }
  return [...list, bubble];
};

// Steer 的一次原子状态迁移：取排队项 → 出队 + 上屏。item=null 表示这条已经不在了（幂等）。
export const planSteer = (queue, messages, id) => {
  const list = Array.isArray(queue) ? queue : [];
  const item = list.find((x) => x && x.id === id) || null;
  if (!item) return { item: null, queue: list, messages: Array.isArray(messages) ? messages : [], text: '' };
  const text = steerMessageText(item);
  return { item, queue: list.filter((x) => x && x.id !== id), messages: insertUserBubble(messages, text), text };
};

// ---- 队列泵闸门 / 停止看门狗 ----

// 回合收尾类型：'ok' 正常结束 / 'stopped' 用户停止 / 'error' 失败收尾
export const turnOutcomeOf = (r) => {
  if (!r || typeof r !== 'object') return 'ok';
  if (r.cancelled || r.error === '已取消') return 'stopped';
  if (r.error) return 'error';
  return 'ok';
};

// 是否允许自动发队首（用户没在看时也不抢跑）：stopped / error 收尾必须由用户手动点发送
export const holdsQueue = (outcome) => outcome === 'stopped' || outcome === 'error';

export const canAutoPump = ({ sid, busy, stopping, pumping, inflight, steering, outcome, headHeld } = {}) => {
  if (!sid || busy || stopping || pumping || inflight || steering) return false;
  if (headHeld) return false; // 重启后恢复的「待发送」：必须用户点发送，不能自己跑
  return !holdsQueue(outcome);
};

// 「停止中…」看门狗：超过 timeoutMs 还没等到 turn-end 的会话 id
export const STOPPING_WATCHDOG_MS = 15000;

export const expiredStopping = (stoppingAt, now, timeoutMs = STOPPING_WATCHDOG_MS) => {
  const map = stoppingAt && typeof stoppingAt === 'object' ? stoppingAt : {};
  const at = Number(now) || 0;
  return Object.keys(map).filter((id) => at - Number(map[id] || 0) >= timeoutMs);
};
