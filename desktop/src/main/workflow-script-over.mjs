// 脚本 DSL 的 over 列表解析与聚合（纯函数）。
//
// 整块由 workflow-script.mjs 第 1184–1362 行搬出（parseStringList + over 文本兜底解析
// + aggregate 的条目抽取/分组）。依赖只有三处：
//  - swarm.mjs 的 parseAgentJson（JSON 列表/围栏解析与聚合条目抽取）
//  - i18n 的 t()（文案）
//  - workflow-script-consts.mjs 的 isObj / text / abortScript
// 注意：本文件**不得** import './workflow.mjs'（避免把 workflow.mjs ↔ workflow-script.mjs
// 的既有依赖环织得更深）；swarm.mjs 只 import i18n，也不会回引脚本模块。
import { parseAgentJson } from './swarm.mjs';
import { t } from '../renderer/i18n/core.mjs';
import { abortScript, isObj, text } from './workflow-script-consts.mjs';

/** 上游节点正文必须是 JSON 字符串数组（parseStringList 返回 null 表示不是）。 */
export function parseStringList(content) {
  const parsed = parseAgentJson(String(content || ''));
  if (parsed?.error) return null;
  if (!Array.isArray(parsed)) return null;
  for (const item of parsed) {
    if (typeof item !== 'string') return null;
  }
  return parsed;
}

/* ---------- over 引用：JSON 之外的「文本列表」兜底解析 ----------
   子代理经常不按 JSON 输出：它写成「- 入口 /api/a.php」「1. 登录」「| 文件 | 说明 |」。
   引擎以前只认 JSON 字符串数组，直接中止整条工作流；现在按以下顺序解析：
   ① JSON（数组或 { items: [...] }）；② 代码块里的 JSON（parseAgentJson 已覆盖围栏）；
   ③ 逐行文本提取（项目符号 / 编号 / 表格首列 / 独立成行的 URL·路径）；④ 仍为空才报错。
   文本提取是启发式，必然有误提取风险：命中时带 overParsedFrom='text' 并写 warning。 */

const OVER_TEXT_EXTS = 'jsx|tsx|mjs|cjs|php|js|ts|py|rb|go|java|cs|html|json|md|yml|yaml|toml|sql|sh|vue|svelte|astro|css|scss|txt|xml';
const OVER_LEAD_TOKEN_RE = new RegExp(
  `^(?:\`([^\`\\n]+)\`|((?:https?:\\/\\/|\\.{0,2}\\/)?[^\\s\`，。；、：:（）()]+?\\.(?:${OVER_TEXT_EXTS})(?::\\d+)?))(?=$|[\\s，。；、：:（）(),*_~—–\\-])`,
  'i'
);
const OVER_TABLE_SEP_RE = /^\|?\s*:?-{2,}:?\s*(?:\|\s*:?-{2,}:?\s*)+\|?$/;

/** 严格模式：只认 JSON 字符串数组（或 {items:[...]}）。用来决定「要不要为 fanout.over 纠正重试一次」。 */
export function isStrictOverArray(content) {
  const parsed = parseAgentJson(String(content || ''));
  const arr = Array.isArray(parsed) ? parsed : (parsed && Array.isArray(parsed.items) ? parsed.items : null);
  if (!Array.isArray(arr) || !arr.length) return false;
  return arr.every((x) => typeof x === 'string' && x.trim());
}

/** 清理单个文本条目：去 markdown 强调/反引号/复选框，行首是路径或行内代码时只取那个 token。 */
export function cleanOverTextItem(raw) {
  let s = String(raw == null ? '' : raw).trim();
  if (!s) return '';
  s = s.replace(/^\[[ xX]\]\s+/, '');
  s = s.replace(/^[*_~]+|[*_~]+$/g, '').trim();
  const lead = s.match(OVER_LEAD_TOKEN_RE);
  if (lead) s = String(lead[1] || lead[2] || '').trim();
  s = s.replace(/^[`"'“”‘’]+|[`"'“”‘’]+$/g, '').trim();
  s = s.replace(/[：:]+$/, '').trim();
  return s;
}

/** 文本里「明说的数量」（共 8 个 / 8 项 / total: 8）——用于判断提取数是否偏离意图。 */
export function declaredOverCount(source) {
  const src = String(source || '');
  const patterns = [
    /(?:共|总计|合计|一共|共计|总共)\s*[:：]?\s*(\d{1,4})/,
    /(\d{1,4})\s*(?:个|项|条|处|只|份)\s*(?:入口|文件|页面|接口|路由|端点|参数|漏洞|问题|目标|项)/,
    /\b(?:total|count)\b\s*[:：]?\s*(\d{1,4})/i,
  ];
  for (const re of patterns) {
    const m = src.match(re);
    if (m) {
      const n = Number(m[1]);
      if (Number.isFinite(n) && n > 0) return n;
    }
  }
  return null;
}

/**
 * 从人话正文里提取列表项：项目符号、编号、表格首列、独立成行的 URL/路径。
 * @returns {{items:string[], declaredCount:number|null}} items 已 trim/去重/丢弃 <2 字符
 */
export function extractOverItemsFromText(content) {
  const source = String(content == null ? '' : content).replace(/\r\n?/g, '\n');
  const found = [];
  let lastLineWasTableRow = false;
  let hasNumbered = false;
  let maxNumbered = 0;
  const pushRaw = (raw) => {
    const item = cleanOverTextItem(raw);
    if (item) found.push(item);
  };
  for (const line of source.split('\n')) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('```')) {
      lastLineWasTableRow = false;
      continue;
    }
    // 表格：首列才是条目；分隔行说明上一行是表头，丢掉那条
    if (trimmed.startsWith('|')) {
      if (OVER_TABLE_SEP_RE.test(trimmed)) {
        if (lastLineWasTableRow && found.length) found.pop();
        lastLineWasTableRow = false;
        continue;
      }
      const cells = trimmed.replace(/^\|/, '').replace(/\|$/, '').split('|');
      pushRaw(cells[0] || '');
      lastLineWasTableRow = true;
      continue;
    }
    lastLineWasTableRow = false;
    const bullet = trimmed.match(/^[-*+•·]\s+(.+)$/);
    if (bullet) {
      pushRaw(bullet[1]);
      continue;
    }
    const numbered = trimmed.match(/^(\d{1,3})[.)、]\s+(.+)$/);
    if (numbered) {
      hasNumbered = true;
      maxNumbered = Math.max(maxNumbered, Number(numbered[1]) || 0);
      pushRaw(numbered[2]);
      continue;
    }
    // 独立成行（整行没有空白）的 URL / 路径 / 带扩展名的文件
    if (!/\s/.test(trimmed)) {
      const bare = trimmed.replace(/^[`"'“”‘’]+|[`"'“”‘’]+$/g, '');
      const looksPath = /^https?:\/\//i.test(bare)
        || /^\/[^\s]*$/.test(bare)
        || /^\.{1,2}\//.test(bare)
        || new RegExp(`\\.(?:${OVER_TEXT_EXTS})$`, 'i').test(bare);
      if (looksPath) pushRaw(bare);
    }
  }
  const items = [];
  const seen = new Set();
  for (const item of found) {
    const s = item.trim();
    if (s.length < 2 || seen.has(s)) continue;
    seen.add(s);
    items.push(s);
  }
  let declared = declaredOverCount(source);
  // 编号列表本身就是「意图数量」：1..N 编了号却只提取到更少条目，说明有行没吃进来
  if (declared == null && hasNumbered && maxNumbered > items.length) declared = maxNumbered;
  return { items, declaredCount: declared };
}

/** ① JSON（数组 / {items:[...]}）② 代码块 JSON 统一走 parseAgentJson；返回 null 表示不是 JSON 列表。 */
export function parseOverJsonItems(value, label) {
  const parsed = parseAgentJson(String(value || ''));
  if (parsed?.error) return null;
  let list = null;
  if (Array.isArray(parsed)) list = parsed;
  else if (isObj(parsed) && Array.isArray(parsed.items)) list = parsed.items;
  if (!list) return null;
  for (const item of list) {
    if (typeof item !== 'string') {
      throw abortScript(t('{label} 的 over 里每项必须是字符串', { label }));
    }
  }
  return list;
}

/** 从上游结果里抽 findings / claims / results 数组（也识别 JSON 正文） */
export function aggregateItemsOf(result) {
  if (!result || typeof result !== 'object') return [];
  if (Array.isArray(result.claims) && result.claims.length) return result.claims;
  if (Array.isArray(result.findings) && result.findings.length) return result.findings;
  if (Array.isArray(result.results) && result.results.length) return result.results;
  if (typeof result.content === 'string' && result.content.trim()) {
    const parsed = parseAgentJson(result.content);
    if (!parsed?.error) {
      if (Array.isArray(parsed)) return parsed;
      if (isObj(parsed)) {
        for (const key of ['claims', 'findings', 'results']) {
          if (Array.isArray(parsed[key]) && parsed[key].length) return parsed[key];
        }
      }
    }
  }
  return [];
}

export function aggregateGroups(items, by) {
  const counts = new Map();
  for (const item of Array.isArray(items) ? items : []) {
    const raw = item && typeof item === 'object' ? text(item[by]) : '';
    const key = raw || 'unknown';
    counts.set(key, (counts.get(key) || 0) + 1);
  }
  return [...counts.entries()]
    .map(([key, count]) => ({ key, count }))
    .sort((a, b) => b.count - a.count || a.key.localeCompare(b.key));
}
