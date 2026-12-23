// 工具参数 JSON 的校验 / 保守修复（从 agent-service.mjs 原样搬出；纯搬迁 + re-export）。
// 只放不依赖闭包的纯函数与常量 —— 本模块不得 import './agent-service.mjs'（会成环）。
// agent-service.mjs 仍按老路径导出同名符号。

import { t } from '../renderer/i18n/core.mjs';

/** Windows 路径写法的提示语：schema 描述与失败回执共用同一句，避免多处漂移 */
export const PATH_JSON_HINT = 'Windows 路径请用正斜杠（D:/Projects/demo），或把反斜杠写成双反斜杠（D:\\\\Projects\\\\demo）；JSON 字符串里不要写单反斜杠。';

/* ---------- tool_call 参数完整性闸（截断 / 非法 JSON） ----------
 * 用户实测（会话 ed8bc5d3，run_workflow）：模型把 4222 字符的 steps JSON 写成
 * `{"id":"s6","summary","name":...}`（键后缺冒号），旧逻辑把 JSON.parse 的异常直接当工具结果，
 * 卡片立刻变成红色错误条 —— 一个内部可自愈的 hiccup 被用户读成「回合跑到一半突然中断」。
 * 两条规则：
 *  1. finish_reason=length 且带 tool_calls：参数可能半截 → 一律不执行，整轮重发一次；
 *  2. 参数 parse 失败：不执行那一个调用，把「错误码 + 位置 + 前后各 80 字符（脱敏）」当工具结果回给模型，
 *     要求它只重发这一个调用；再失败才向用户报错。
 * 两个原因码同时用于「不发车」与「不留 running part」。 */
export const ARGS_TRUNCATED_CODE = 'ARGS_TRUNCATED';
export const ARGS_INVALID_JSON_CODE = 'ARGS_INVALID_JSON';
const ARGS_EXCERPT_RADIUS = 80;

/** 脱敏：疑似密钥（sk-xxx / Bearer xxx / key/token/password 字段值）在回显给模型/卡片前一律打码 */
export function redactArgSecrets(text) {
  return String(text ?? '')
    .replace(/\b(sk|pk|rk)-[A-Za-z0-9_-]{8,}/g, '$1-***')
    .replace(/(Bearer\s+)[A-Za-z0-9._~+/-]{8,}/gi, '$1***')
    .replace(/("(?:api[_-]?key|apikey|token|access[_-]?token|refresh[_-]?token|secret|password|passwd|authorization)"\s*:\s*")[^"]*(")/gi, '$1***$2');
}

/** 解析错误的字符位置：V8 的 "at position N" / 新版 "at line X column Y" 都认 */
export function jsonErrorPosition(message) {
  const m = String(message || '').match(/at position\s+(\d+)/i);
  return m ? Number(m[1]) : null;
}

/* ---------- 参数自动修复（只做两类能确定语义的保守修复） ----------
 * 1) Windows 路径字符串：`"D:\Projects\demo"` / `"src\app.js"` 里的单反斜杠是分隔符，
 *    不是 JSON 转义 → 把该字符串里的反斜杠全部换成正斜杠；
 * 2) 对象/数组尾逗号：`{"dir":"D:/x",}` / `["a",]` → 删掉。
 * 不 eval、不猜缺失括号/引号；修完必须能 JSON.parse，否则原样失败（fail-closed）。 */
const JSON_VALID_ESCAPES = new Set(['"', '\\', '/', 'b', 'f', 'n', 'r', 't', 'u']);

function hasInvalidJsonEscape(raw) {
  for (let i = 0; i < raw.length; i += 1) {
    if (raw[i] !== '\\') continue;
    const next = raw[i + 1];
    if (next == null || !JSON_VALID_ESCAPES.has(next)) return true;
    if (next === 'u' && !/^[0-9A-Fa-f]{4}$/.test(raw.slice(i + 2, i + 6))) return true;
    i += 1;
  }
  return false;
}

/** 只认「像路径」且确实含非法转义的字符串：盘符路径、.\ ..\ 相对路径、无空白的多段相对路径 */
function looksLikePathLiteral(raw) {
  if (!raw.includes('\\') || !hasInvalidJsonEscape(raw)) return false;
  if (/^[A-Za-z]:\\/.test(raw)) return true; // D:\...
  if (/^\.\.?[\\/]/.test(raw)) return true; // .\  ..\  ./
  return !/[\s:]/.test(raw) && /^[^\\]+(?:\\[^\\]+)+$/.test(raw); // src\app.js（不是 URL/散文）
}

/** 扫描 JSON 文本里的字符串字面量，仅把「像路径且含非法转义」的值改成正斜杠 */
function fixPathStringLiterals(text) {
  let out = '';
  let i = 0;
  let changed = false;
  while (i < text.length) {
    if (text[i] !== '"') { out += text[i]; i += 1; continue; }
    let j = i + 1;
    while (j < text.length) {
      if (text[j] === '\\') { j += 2; continue; }
      if (text[j] === '"') break;
      j += 1;
    }
    if (j >= text.length) { out += text.slice(i); break; }
    const raw = text.slice(i + 1, j);
    if (looksLikePathLiteral(raw)) {
      out += JSON.stringify(raw.replace(/\\+/g, '/'));
      changed = true;
    } else {
      out += text.slice(i, j + 1);
    }
    i = j + 1;
  }
  return { text: out, changed };
}

/** 去掉对象/数组之后的尾逗号（字符串内部不动） */
function removeTrailingCommas(text) {
  let out = '';
  let inString = false;
  let escaped = false;
  let changed = false;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (inString) {
      out += ch;
      if (escaped) escaped = false;
      else if (ch === '\\') escaped = true;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') { inString = true; out += ch; continue; }
    if (ch === ',') {
      let j = i + 1;
      while (j < text.length && /\s/.test(text[j])) j += 1;
      if (j < text.length && (text[j] === '}' || text[j] === ']')) { changed = true; continue; }
    }
    out += ch;
  }
  return { text: out, changed };
}

/** 去掉对象/数组之后多余的尾括号（模型偶尔多吐一个 `}`）；只在前缀本身是合法 JSON 时移除 */
function removeExtraClosingDelimiters(text) {
  let current = text;
  let changed = false;
  for (let i = 0; i < 8; i += 1) {
    try {
      JSON.parse(current);
      return { text: current, changed };
    } catch (e) {
      const pos = jsonErrorPosition(e?.message || String(e));
      if (pos == null) return { text, changed: false };
      const head = current.slice(0, pos).replace(/\s+$/, '');
      const tail = current.slice(pos).trim();
      if (!/^[\]\}]+$/.test(tail)) return { text, changed: false };
      try {
        JSON.parse(head);
        current = head;
        changed = true;
      } catch {
        return { text, changed: false };
      }
    }
  }
  return { text: current, changed };
}

/**
 * 尝试把工具参数字符串修成合法 JSON。
 * @param {string} raw 模型给出的 arguments 原文
 * @returns {{ok:true,value:any,repairs:string[]}|{ok:false,value:null,repairs:string[]}}
 */
export function repairToolArgsJson(raw) {
  const text = String(raw ?? '');
  try {
    return { ok: true, value: JSON.parse(text || '{}'), repairs: [] };
  } catch { /* 落到下面的保守修复 */ }
  const repairs = [];
  let current = text;
  const fixedPaths = fixPathStringLiterals(current);
  if (fixedPaths.changed) {
    repairs.push('Windows 路径反斜杠→正斜杠');
    current = fixedPaths.text;
  }
  const fixedCommas = removeTrailingCommas(current);
  if (fixedCommas.changed) {
    repairs.push('移除尾逗号');
    current = fixedCommas.text;
  }
  const fixedClosers = removeExtraClosingDelimiters(current);
  if (fixedClosers.changed) {
    repairs.push('移除多余尾括号');
    current = fixedClosers.text;
  }
  if (!repairs.length) return { ok: false, value: null, repairs: [] };
  try {
    return { ok: true, value: JSON.parse(current), repairs };
  } catch {
    return { ok: false, value: null, repairs: [] };
  }
}

/** 错误是否像「Windows 路径写成单反斜杠」：非法转义错误，或参数/片段里出现盘符路径 */
export function looksLikeWindowsPathJson(message, text = '') {
  return /bad escaped character/i.test(String(message || ''))
    || /[A-Za-z]:\\/.test(String(text || ''));
}

/**
 * 错误位置前后各 radius 字符（脱敏、压成一行）——回给模型足够定位，又不把整段参数/密钥塞回上下文。
 * @param {string} argsText
 * @param {number|null} [position] 缺省取末尾（截断场景）
 * @param {number} [radius]
 * @returns {string}
 */
export function argsErrorExcerpt(argsText, position = null, radius = ARGS_EXCERPT_RADIUS) {
  const text = String(argsText ?? '');
  if (!text) return '';
  const raw = Number(position);
  const pos = Number.isFinite(raw) ? Math.min(Math.max(0, Math.trunc(raw)), text.length) : text.length;
  const head = text.slice(Math.max(0, pos - radius), pos);
  const tail = text.slice(pos, Math.min(text.length, pos + radius));
  const snippet = `${pos > radius ? '…' : ''}${head}⟪错误位置⟫${tail}${pos + radius < text.length ? '…' : ''}`;
  return redactArgSecrets(snippet.replace(/\s+/g, ' ').trim());
}

/**
 * 逐个检查 tool_call 的参数是不是合法 JSON；非法的先尝试保守自动修复（修复成功则改写
 * tc.function.arguments 并从 invalid 移出，调用照常执行）。
 * @param {any[]} toolCalls
 * @returns {{total:number, invalid:Array<{index:number,id:string|null,name:string,message:string,position:number|null,excerpt:string,chars:number,windowsPath:boolean}>, repaired:Array<{index:number,id:string|null,name:string,repairs:string[]}>}}
 */
export function inspectToolCallArgs(toolCalls) {
  const list = Array.isArray(toolCalls) ? toolCalls : [];
  const invalid = [];
  const repaired = [];
  list.forEach((tc, index) => {
    const argsText = String(tc?.function?.arguments ?? '');
    try {
      JSON.parse(argsText || '{}');
    } catch (e) {
      const message = e?.message || String(e);
      const fix = repairToolArgsJson(argsText);
      if (fix.ok && tc?.function && typeof tc.function === 'object') {
        tc.function.arguments = JSON.stringify(fix.value);
        repaired.push({
          index,
          id: tc?.id == null ? null : String(tc.id),
          name: String(tc?.function?.name || 'unknown'),
          repairs: fix.repairs
        });
        return;
      }
      const position = jsonErrorPosition(message);
      invalid.push({
        index,
        id: tc?.id == null ? null : String(tc.id),
        name: String(tc?.function?.name || 'unknown'),
        message,
        position,
        excerpt: argsErrorExcerpt(argsText, position),
        chars: argsText.length,
        windowsPath: looksLikeWindowsPathJson(message, argsText)
      });
    }
  });
  return { total: list.length, invalid, repaired };
}

/** 未执行调用的可读文案（卡片 + 返回值共用；不含 "in JSON at position" 字样，避免被 humanize 二次改写） */
export function toolArgsFailurePayload(bad, { truncated = false } = {}) {
  const code = truncated ? ARGS_TRUNCATED_CODE : ARGS_INVALID_JSON_CODE;
  const posHint = bad?.position == null ? '' : t('（第 {pos} 字符附近）', { pos: bad.position });
  const error = truncated
    ? t('工具参数被输出长度上限截断{posHint}，本次调用未执行', { posHint })
    : t('工具参数不是合法 JSON{posHint}，本次调用未执行', { posHint });
  const pathHint = !truncated && (bad?.windowsPath === true || looksLikeWindowsPathJson(bad?.message, bad?.excerpt));
  return {
    error,
    code,
    ...(bad?.position == null ? {} : { position: bad.position }),
    ...(Number.isFinite(Number(bad?.chars)) ? { chars: Number(bad.chars) } : {}),
    ...(bad?.excerpt ? { excerpt: bad.excerpt } : {}),
    ...(bad?.message ? { detail: redactArgSecrets(bad.message) } : {}),
    ...(pathHint ? { hint: PATH_JSON_HINT } : {})
  };
}

/**
 * 给模型的纠错/缩短提示（作为 tool 结果内容或 [系统] 消息）。
 * @param {string} toolName
 * @param {{truncated?:boolean, position?:number|null, chars?:number, excerpt?:string}} [info]
 * @returns {string}
 */
export function buildArgsRepairNotice(toolName, info = {}) {
  const truncated = !!info.truncated;
  const name = String(toolName || 'unknown');
  const head = truncated
    ? t('你上一次的工具调用「{name}」参数被输出长度上限截断了（{code}），这些调用没有执行。', { name, code: ARGS_TRUNCATED_CODE })
    : t('你上一次的工具调用「{name}」参数不是合法 JSON（{code}），这个调用没有执行。', { name, code: ARGS_INVALID_JSON_CODE });
  const where = info.position == null && !Number.isFinite(Number(info.chars))
    ? ''
    : t('解析失败位置：{pos}；参数总长：{chars} 字符。', {
      pos: info.position == null ? t('未知') : t('第 {n} 个字符', { n: info.position }),
      chars: Number.isFinite(Number(info.chars)) ? Number(info.chars) : t('未知')
    });
  const snippet = info.excerpt ? t('错误位置附近片段：{snippet}', { snippet: info.excerpt }) : '';
  const ask = truncated
    ? t('请把参数拆小/缩短后重新发起这一个工具调用（例如减少 steps、精简 prompt、改成分步调用）。')
    : t('请只重新发起这一个工具调用，参数必须是合法 JSON：键值之间必须有冒号，字段之间必须有逗号，字符串里的引号要转义；参数太长时请拆小。');
  return [head, where, snippet, ask].filter(Boolean).join('\n');
}
