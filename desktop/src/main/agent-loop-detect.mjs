// 纯函数模块：从 agent-service.mjs 抽离的「思考复读检测」「失败指纹提取」「工具死循环签名」。
// 无外部状态依赖，便于独立单测与复用；agent-service.mjs 原样 re-export 保持对外接口不变。

export const REASONING_DUP_MIN = 3000;      // 低于此长度不做重复检测（太短的思考本来就没法判断周期）
export const REASONING_DUP_MAX_QUERIES = 60; // 单次检测最多查这么多个候选周期（防止长文本上 O(n²)）
export const STUCK_SIG_MAX = 120;

// 重叠计数：String.split 只数「不重叠」的出现——复读周期 < 尾窗长度（如 150 < 200）时，
// 5 次重复会被数成 3 次，检测因此漏报（round8 单测实测踩中）。indexOf 步进 1 数重叠出现。
export function countOverlapping(hay, needle, cap = 8) {
  let n = 0;
  let i = hay.indexOf(needle);
  while (i >= 0 && n < cap) { n++; i = hay.indexOf(needle, i + 1); }
  return n;
}

/** 这段文本像代码/结构化数据吗（{ } [ ] 密度高、或多数行以缩进开头） */
export function looksLikeCode(chunk) {
  const s = String(chunk || '');
  if (!s) return true;
  const braces = (s.match(/[{}[\]]/g) || []).length;
  if (braces * 20 >= s.length) return true; // 每 20 字就有一个括号 → 结构化
  const lines = s.split('\n').filter((l) => l.trim());
  if (!lines.length) return true;
  const indented = lines.filter((l) => /^\s{2,}/.test(l) || /[:;,{]\s*$/.test(l)).length;
  return indented * 2 > lines.length; // 过半行是缩进/以标点结尾 → 代码
}

/**
 * 从 seg 末尾往前数「紧挨着」出现了几次 probe（A A A A 而非 A x A x A）。
 * 只数连续的，散落各处的重复不算复读。
 */
export function countTrailingRepeats(seg, probe, cap = 8) {
  let n = 0;
  let end = seg.length;
  while (n < cap) {
    const start = end - probe.length;
    if (start < 0) break;
    if (seg.slice(start, end) !== probe) break;
    n++;
    end = start;
  }
  return n;
}

/**
 * 思考流「周期复读」检测。
 * @param {string} text 累积的思考文本
 * @param {{ window?: number, minRepeat?: number }} [opts]
 * @returns {boolean}
 */
export function detectReasoningLoop(text, { window = 6000, minRepeat = 4 } = {}) {
  const s = String(text || '');
  if (s.length < REASONING_DUP_MIN) return false;
  const seg = s.slice(-Math.min(window, s.length));
  if (seg.length < 900) return false;

  const candidates = new Set();

  // ① 固定网格（几何递增），兜住散文式复读
  const MIN_PERIOD = 40;
  const maxPeriod = Math.max(MIN_PERIOD, Math.floor(seg.length / (minRepeat + 1)));
  for (let p = MIN_PERIOD; p <= maxPeriod && candidates.size < REASONING_DUP_MAX_QUERIES; p = Math.max(p + 1, Math.floor(p * 1.26))) {
    candidates.add(p);
  }

  // ② 真实句子边界：从 seg 末尾往前找换行/句末标点，用它切出的每个前缀都试一遍
  const boundaries = [];
  for (let k = seg.length - 1; k > 0 && boundaries.length < 24; k--) {
    const ch = seg[k];
    if (ch === '\n' || ch === '。' || ch === '！' || ch === '？' || ch === '.' || ch === '；' || ch === ';') {
      const len = seg.length - (k + 1);
      if (len >= 20 && len <= maxPeriod) boundaries.push(len);
    }
  }
  for (const b of boundaries) candidates.add(b);
  for (const b of boundaries.slice(0, 6)) {
    for (const m of [2, 3]) {
      const p = b * m;
      if (p <= maxPeriod) candidates.add(p);
    }
  }

  for (const p of candidates) {
    if (p < 20 || p >= seg.length) continue;
    const probe = seg.slice(-p);
    if (!probe.trim()) continue;
    if (looksLikeCode(probe)) continue;
    if (countTrailingRepeats(seg, probe, minRepeat) >= minRepeat) return true;
  }
  return false;
}

/** 从多行输出里挑一行最像「错误本身」的（而不是调用栈/路径） */
export function pickErrorLine(text) {
  const lines = String(text || '').split('\n').map((l) => l.trim()).filter(Boolean);
  const KEY = /(error|exception|failed|failure|cannot|unable|not found|denied|invalid|unexpected|syntaxerror|traceback|EADDRINUSE|undefined)/i;
  const hit = lines.find((l) => KEY.test(l)) || lines[0] || '';
  return hit;
}

/** 归一化：去掉行号/列号/时间戳/路径里的随机部分，让「同一类错误」落到同一个指纹 */
export function normalizeErrLine(text) {
  return String(text || '')
    .replace(/[A-Za-z]:[\\/][^\s:'"]+/g, '<path>')
    .replace(/\/(?:[\w.-]+\/)+[\w.-]+/g, '<path>')
    .replace(/:\d+(?::\d+)?/g, ':<n>')
    .replace(/\b\d{4}-\d{2}-\d{2}[T ][\d:.]+Z?\b/g, '<ts>')
    .replace(/\b0x[0-9a-f]+\b/gi, '<hex>')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 100);
}

/** 从一轮工具结果里提取失败指纹；没有失败返回 null */
export function extractFailureSig(toolResults) {
  const list = Array.isArray(toolResults) ? toolResults : [];
  const parts = [];
  for (const r of list) {
    const payload = r?.trace?.result ?? r;
    if (!payload || typeof payload !== 'object') continue;
    if (typeof payload.error === 'string' && payload.error.trim()) {
      parts.push('err:' + normalizeErrLine(payload.error));
      continue;
    }
    const code = Number(payload.code);
    if (Number.isFinite(code) && code !== 0) {
      const text = String(payload.stderr || '').trim() || String(payload.stdout || '').trim();
      parts.push('exit' + code + ':' + normalizeErrLine(pickErrorLine(text)));
      continue;
    }
    const out = String(payload.stdout || '');
    const testFail = /(\d+)\s*(?:failed|failing)/i.exec(out) || /(\d+)\s*passed[^\n]*?(\d+)\s*failed/i.exec(out);
    if (testFail && Number(testFail[1]) > 0) parts.push('testsfail:' + testFail[1] + ':' + normalizeErrLine(pickErrorLine(out)));
  }
  if (!parts.length) return null;
  return parts[0].slice(0, STUCK_SIG_MAX);
}

function canonArgs(a) {
  const s = String(a || '');
  try {
    const sort = (v) => (Array.isArray(v) ? v.map(sort) : (v && typeof v === 'object'
      ? Object.fromEntries(Object.keys(v).sort().map((k) => [k, sort(v[k])]))
      : v));
    return JSON.stringify(sort(JSON.parse(s)));
  } catch {
    return s;
  }
}

// 一轮调用的签名：工具名 + 规范化参数；并行多调用排序后拼接（顺序抖动不算不同）
export function toolCallSig(calls) {
  if (!Array.isArray(calls) || !calls.length) return null;
  return calls
    .map((c) => `${String(c?.function?.name || '')}:${canonArgs(c?.function?.arguments)}`)
    .sort()
    .join(' | ');
}
