// 网关安全文本（2026-12-18）：所有进入对话历史的工具输出都必须先过这里。
//
// 为什么：OpenAI 兼容网关对请求体是严格 JSON。历史里只要有一条消息带着
//   · U+0000 之类控制字符（NUL / BS / 其它 C0、C1），部分网关直接 400；
//   · 落单的半个字符（UTF-16 代理对只剩一半，例如截断正好切在 emoji 中间）——
//     JSON.stringify 会把它写成 `\ud83d` 这样的合法转义，但网关侧按 UTF-8 编码时会炸
//     （"unexpected end of JSON input" / "invalid unicode" 之类），而且这条坏消息会一直
//     留在历史里，每次重发都带着它 → 整个对话永久 400，新开对话却正常。
// 这两个纯函数被 agent-service（工具结果入库）和 fs-tools（read_file 输出）共用，
// 保证「进入上下文之前的最后一步」只有这一份实现。

const HIGH_MIN = 0xd800;
const HIGH_MAX = 0xdbff;
const LOW_MIN = 0xdc00;
const LOW_MAX = 0xdfff;
const REPLACEMENT = '\uFFFD';

const isHigh = (code) => code >= HIGH_MIN && code <= HIGH_MAX;
const isLow = (code) => code >= LOW_MIN && code <= LOW_MAX;

/**
 * 把落单的代理（半个字符）换成 U+FFFD；成对的保持不变。
 * 优先用原生的 String.prototype.toWellFormed（ES2024，Node 20+ 都有），
 * 没有时用同一语义的手写实现（落单高/低代理都替换成 U+FFFD）。
 * @param {unknown} text
 * @returns {string}
 */
export function toWellFormed(text) {
  const s = typeof text === 'string' ? text : String(text ?? '');
  if (typeof s.toWellFormed === 'function') return s.toWellFormed();
  let out = '';
  for (let i = 0; i < s.length; i++) {
    const code = s.charCodeAt(i);
    if (isHigh(code)) {
      const next = i + 1 < s.length ? s.charCodeAt(i + 1) : 0;
      if (isLow(next)) { out += s.slice(i, i + 2); i++; continue; }
      out += REPLACEMENT;
      continue;
    }
    out += isLow(code) ? REPLACEMENT : s[i];
  }
  return out;
}

// 控制字符：保留 \t(09) \n(0A) \r(0D)，其余 C0（00-1F）与 C1（7F-9F）一律去掉。
// 非字符 U+FFFE / U+FFFF 也去掉：有些网关/代理层的 JSON 校验会拒绝它们。
const CONTROL_RE = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F-\u009F]/g;
const NONCHAR_RE = /\uFFFE|\uFFFF/g;

/**
 * 进入对话历史前的统一清理：修落单代理 + 去控制字符（保留 \t \n \r）+ 去非字符。
 * 可选 maxChars：按「不切断代理对」的方式截断。
 * @param {unknown} text
 * @param {{maxChars?: number}} [opts]
 * @returns {string}
 */
export function sanitizeForGateway(text, { maxChars = 0 } = {}) {
  let s = toWellFormed(text);
  s = s.replace(CONTROL_RE, '');
  s = s.replace(NONCHAR_RE, '');
  if (maxChars > 0 && s.length > maxChars) {
    s = safeSlice(s, 0, maxChars) + '…[已截断]';
  }
  return s;
}

/**
 * 按 UTF-16 下标切片，但切点永远落在完整字符边界上（不会切出半个代理对）。
 * - 起点落在低代理上（说明正切在字符中间）→ 起点前进一位，让这个字符进下一段；
 * - 终点落在高代理之后（切点处是高代理）→ 终点后退一位，本段不含这半个字符。
 * 代价是边界处可能丢一个字符，换来的是「永远不发半个字符给网关」。
 * @param {unknown} text
 * @param {number} [start]
 * @param {number} [end]
 * @returns {string}
 */
export function safeSlice(text, start = 0, end = undefined) {
  const s = typeof text === 'string' ? text : String(text ?? '');
  const len = s.length;
  const rawStart = Number(start);
  let a = Number.isFinite(rawStart) ? Math.max(0, Math.trunc(rawStart)) : 0;
  if (a > len) a = len;
  const rawEnd = end === undefined || end === null ? len : Number(end);
  let b = Number.isFinite(rawEnd) ? Math.min(len, Math.max(a, Math.trunc(rawEnd))) : len;
  if (a > 0 && a < len && isLow(s.charCodeAt(a))) a += 1;
  if (b > a && b < len && isHigh(s.charCodeAt(b - 1))) b -= 1;
  return s.slice(a, b);
}

/** 取开头 n 个字符（不切半个代理对） */
export function safeHead(text, n) {
  return safeSlice(text, 0, n);
}

/** 取结尾 n 个字符（不切半个代理对） */
export function safeTail(text, n) {
  const s = typeof text === 'string' ? text : String(text ?? '');
  const count = Number(n);
  if (!Number.isFinite(count) || count <= 0) return '';
  return safeSlice(s, Math.max(0, s.length - Math.trunc(count)), s.length);
}

/**
 * 文本里是否有落单的代理（半个字符）。测试与自检用：
 * 网关会拒绝的正是这种文本，而不是合法的成对 emoji。
 * @param {unknown} text
 * @returns {boolean}
 */
export function hasLoneSurrogate(text) {
  const s = typeof text === 'string' ? text : String(text ?? '');
  for (let i = 0; i < s.length; i++) {
    const code = s.charCodeAt(i);
    if (isHigh(code)) {
      const next = i + 1 < s.length ? s.charCodeAt(i + 1) : 0;
      if (!isLow(next)) return true;
      i++;
      continue;
    }
    if (isLow(code)) return true;
  }
  return false;
}
