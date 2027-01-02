// 对话历史配对修补、网关文本清洗与错误原因解析（纯函数，从 agent-service.mjs 抽离）
import { sanitizeForGateway, safeHead, hasLoneSurrogate } from '../../../src/text-safe.mjs';

// 真机现象：某个对话每次请求都 400（6~11 秒失败），新开对话正常——因为历史整段重发，
// 历史里只要有一条网关不接受的内容，这个对话就永久坏掉。三类已知成因在这里做成确定性修复：
//   ① assistant.tool_calls 缺 tool 结果（网关校验配对）
//   ② tool 消息找不到对应调用（孤立结果）
//   ③ 控制字符 / 落单的半个字符（截断切在代理对中间）
export const TOOL_LOST_PLACEHOLDER = '[该工具调用未完成，结果丢失]';

/**
 * 修补工具调用的配对：缺结果的补一条占位 tool 消息，孤立的 tool 消息删掉。
 * 每次发请求前都跑（历史可能来自旧版本库、中断回合、压缩边界），不只在出错后跑。
 * @param {any[]} list chat/completions 消息数组（不修改原数组）
 * @returns {{messages:any[], added:number, removed:number, changed:boolean}}
 */
export function repairToolHistory(list, { placeholder = TOOL_LOST_PLACEHOLDER } = {}) {
  const src = Array.isArray(list) ? list : [];
  const out = [];
  let pending = []; // 最近一条 assistant 消息里还没拿到结果的 tool_call id
  let added = 0;
  let removed = 0;
  const flush = () => {
    for (const id of pending) { out.push({ role: 'tool', tool_call_id: id, content: placeholder }); added += 1; }
    pending = [];
  };
  for (const m of src) {
    if (m && m.role === 'tool') {
      const id = String(m.tool_call_id ?? '');
      const hit = id ? pending.indexOf(id) : -1;
      if (hit < 0) { removed += 1; continue; } // 找不到调用：网关会拒绝整条请求
      pending.splice(hit, 1);
      out.push(m);
      continue;
    }
    flush(); // 不是 tool 消息 = 上一条 assistant 的结果窗口已经结束
    out.push(m);
    if (m && m.role === 'assistant' && Array.isArray(m.tool_calls) && m.tool_calls.length) {
      pending = m.tool_calls.map((tc) => String(tc?.id ?? '')).filter(Boolean);
    }
  }
  flush();
  return { messages: out, added, removed, changed: added > 0 || removed > 0 };
}

const GATEWAY_DIRTY_RE = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F-\u009F\uFFFE\uFFFF]/;

/**
 * 把整段对话里的控制字符与落单代理就地清掉（保留 \\t \\n \\r）。
 * 正常历史只做一次线性扫描，没脏东西就零改动（每次发请求前都可安全调用）。
 * @param {any[]} list
 * @returns {number} 改动的条数
 */
export function sanitizeConvo(list) {
  let changed = 0;
  const fix = (text) => {
    if (typeof text !== 'string') return null;
    if (!GATEWAY_DIRTY_RE.test(text) && !hasLoneSurrogate(text)) return null;
    const next = sanitizeForGateway(text);
    return next === text ? null : next;
  };
  for (const m of Array.isArray(list) ? list : []) {
    if (!m || typeof m !== 'object') continue;
    if (typeof m.content === 'string') {
      const next = fix(m.content);
      if (next != null) { m.content = next; changed += 1; }
    } else if (Array.isArray(m.content)) {
      for (const part of m.content) {
        if (!part || typeof part !== 'object' || typeof part.text !== 'string') continue;
        const next = fix(part.text);
        if (next != null) { part.text = next; changed += 1; }
      }
    }
    if (typeof m.reasoning_content === 'string') {
      const next = fix(m.reasoning_content);
      if (next != null) { m.reasoning_content = next; changed += 1; }
    }
    if (Array.isArray(m.tool_calls)) {
      for (const tc of m.tool_calls) {
        const args = tc?.function?.arguments;
        const next = fix(args);
        if (next != null) { tc.function.arguments = next; changed += 1; }
      }
    }
  }
  return changed;
}

export function hasReasoningContent(list) {
  return Array.isArray(list) && list.some((m) => m && typeof m === 'object' && Object.prototype.hasOwnProperty.call(m, 'reasoning_content'));
}

export function stripReasoningContent(list) {
  let removed = 0;
  if (!Array.isArray(list)) return removed;
  for (const m of list) {
    if (m && typeof m === 'object' && Object.prototype.hasOwnProperty.call(m, 'reasoning_content')) {
      delete m.reasoning_content;
      removed += 1;
    }
  }
  return removed;
}

const ERROR_BODY_MAX_CHARS = 2000;
const ERROR_BODY_TIMEOUT_MS = 5000;

/**
 * 从网关的错误正文里取出能直接给用户看的原因：优先 error.message，其次 message / detail / 原文。
 * 以前非 2xx 只记 `HTTP 400 Bad Request`，网关给的真实原因被丢掉，界面上还附「检查 Base URL / 网络 / 代理」，
 * 方向完全是错的（400 是请求内容被拒，不是网络问题）。
 * @param {unknown} text 响应正文（JSON 或纯文本）
 * @param {{maxChars?:number}} [opts]
 * @returns {string} 空串表示没拿到原因
 */
export function gatewayErrorReason(text, { maxChars = ERROR_BODY_MAX_CHARS } = {}) {
  const raw = sanitizeForGateway(String(text ?? '')).trim();
  if (!raw) return '';
  const clip = (value) => {
    const v = sanitizeForGateway(String(value ?? '')).trim();
    return v.length > maxChars ? `${safeHead(v, maxChars)}…` : v;
  };
  try {
    const j = JSON.parse(raw);
    const e = j?.error;
    const cand = (e && typeof e === 'object' ? (e.message ?? e.detail ?? e.type) : e)
      ?? j?.message ?? j?.detail ?? j?.error_description;
    if (typeof cand === 'string' && cand.trim()) return clip(cand);
    if (cand && typeof cand === 'object') return clip(JSON.stringify(cand));
  } catch { /* 非 JSON：按原文给 */ }
  return clip(raw);
}

/** 读网关错误正文（最多 2000 字）；读取失败或超时一律返回空串，不影响后续重试/报错。 */
export async function readGatewayReason(res, { timeoutMs = ERROR_BODY_TIMEOUT_MS } = {}) {
  try {
    if (!res || typeof res.text !== 'function') return '';
    const ms = Math.max(1000, Number(timeoutMs) || ERROR_BODY_TIMEOUT_MS);
    const text = await Promise.race([
      res.text(),
      new Promise((resolve) => {
        const timer = setTimeout(() => resolve(''), ms);
        timer?.unref?.();
      })
    ]);
    return gatewayErrorReason(text);
  } catch {
    return '';
  }
}

/** 网关原因是否在说「上下文超长」（命中就压缩后重发一次，而不是把原因原样丢给用户） */
export function isContextOverflowReason(reason) {
  const s = String(reason || '');
  if (!s) return false;
  return /context\s*length|maximum\s*context|context\s*window|max(?:imum)?\s*tokens?\s*exceeded|too\s*many\s*tokens|prompt\s*is\s*too\s*long|reduce\s*the\s*length|超出上下文|上下文(?:长度|超长|过长|太大|超限)|超过(?:最大)?上下文|token\s*(?:数|量)?(?:超|过多|太长)/i.test(s);
}

/** 网关错误正文是否疑似拒绝 assistant.reasoning_content 字段（严格第三方网关降级用） */
export function isReasoningContentRejectReason(reason) {
  const s = String(reason || '');
  if (!s) return false;
  return /reasoning_content|unknown\s+field|extra_forbidden|unrecognized|additional\s+properties/i.test(s);
}
