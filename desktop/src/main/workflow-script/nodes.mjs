// 受限脚本 DSL 节点工厂、职位标题、fanout 限额/截断辅助与输出契约。
// 零环叶子模块：只依赖 i18n、agent-titles、workflow-script-consts 与 workflow-script-interp，
// 不 import workflow.mjs 或 workflow-script.mjs。
import { t } from '../../renderer/i18n/core.mjs';
import { agentTitleFor, agentTitleForFanout, isRoleLikeName } from '../agent-titles.mjs';
import {
  MAX_PROMPT_CHARS,
  SCRIPT_DEFAULT_FANOUT_LIMIT,
  SCRIPT_FANOUT_PROMPT_PREVIEW,
  SCRIPT_FANOUT_SKIP_PREVIEW,
  SCRIPT_MAX_FANOUT,
} from '../workflow-script-consts.mjs';
import { interpolateScriptText } from '../workflow-script-interp.mjs';

// 程序/调度节点的职位名：它们不调模型，但卡片上同样要像人（不出现「程序 1」「循环 2」）
export const PROGRAM_NODE_TITLES = Object.freeze({
  gate: '程序校验员',
  aggregate: '程序校验员',
  if: '分支调度员',
  loop: '轮次调度员',
  recurse: '递归调度员',
});

// 被 fanout/recurse 当 over 消费的节点，必须在 prompt 里就写死输出形状。
// 2026-11-11 实测：recon 交了一段人话 → fanout 按数组解析失败 → 整条 DSL 停机。
// 模板字符串里是真实换行（不是转义），保证提示词里就是两行空行 + 一行硬要求。
export const OVER_ARRAY_CONTRACT = `

【输出契约·硬要求】你的正文会被下一步 fanout 当作列表逐项执行。正文最后必须是一个 JSON 字符串数组（例：["a.php","b.js"]），数组外不要写解释，也不要加「共 N 项」之类的收尾句；宁可直接给数组，也不要只写自然语言总结。`;

/** 脚本节点展示名：模型给了像样的职位名就原样用，否则按 op/关键词生成（绝不拼「步骤 N」「验证 N」） */
export function scriptNodeTitle(op, { name = '', prompt = '', role = '', index = null } = {}) {
  const given = String(name || '').trim();
  if (isRoleLikeName(given)) return given.slice(0, 60);
  if (PROGRAM_NODE_TITLES[op]) return PROGRAM_NODE_TITLES[op];
  const kind = op === 'verify' ? 'verify' : op === 'report' ? 'report' : null;
  return agentTitleFor({ name: given, kind, prompt, role, index }).slice(0, 60);
}

export function makeFanoutChild(container, item, index) {
  const sub = container.step;
  const asVars = { [container.as]: String(item) };
  // 卡片上显示的名字也要插值（否则会看到「审查 ${file} 1」这种原文模板）
  const subGiven = sub.name ? interpolateScriptText(sub.name, asVars) : '';
  const subPrompt = sub.prompt ? interpolateScriptText(String(sub.prompt), asVars) : '';
  // 子节点名 = 扇出项 + 容器职位名（「/api/login 鉴权与越权审查员」），读得出「这是在审哪一项」
  const derived = agentTitleFor({ name: subGiven, kind: null, prompt: subPrompt, role: sub.role });
  // 子步骤自己推不出职位名（纯兜底「审查员」）时，用模型给 fanout 容器起的名字兜住
  const containerTitle = isRoleLikeName(container.name) ? String(container.name).trim() : '';
  const baseTitle = isRoleLikeName(subGiven)
    ? String(subGiven).trim()
    : (derived === '审查员' && containerTitle ? containerTitle : derived);
  const name = agentTitleForFanout({ baseTitle, item, index });
  const rawOp = { op: 'step', id: `${container.id}#${index}`, name: sub.name || null, role: sub.role || null, prompt: sub.prompt };
  return {
    id: `${container.id}#${index}`,
    name: String(name).slice(0, 60),
    originalName: String(sub.name || '').trim(), // 取证判定只看模型原始 name（空串=没给）
    role: String(sub.role || '').slice(0, 80),
    prompt: sub.prompt,
    template: sub.prompt,
    depends_on: [],
    kind: null,
    opType: 'step',
    fanoutOf: container.id,
    as: container.as,
    index,
    item,
    scriptOp: `${JSON.stringify(rawOp)}|[]`,
  };
}

export function makeSimpleNode({ id, name, role, prompt, depends_on, kind = null, opType, extra = {}, rawOp, originalName = '' }) {
  return {
    id,
    // 兜底也不再是「步骤 <id>」：按 kind + prompt 生成职位名
    name: String(name || agentTitleFor({ kind, prompt, role })).slice(0, 60),
    originalName: String(originalName || '').trim(),
    role: String(role || '').slice(0, 80),
    prompt: String(prompt || ''),
    depends_on: depends_on.map(String),
    kind,
    opType,
    ...extra,
    rawOp, // 原始 op 引用：自动补验后同步 depends_on 时用来重建 scriptOp
    scriptOp: `${JSON.stringify(rawOp)}|${JSON.stringify(depends_on.map(String))}`,
  };
}

export function makeProgramNode({ id, name, role, depends_on, programType, extra = {}, rawOp, prompt = '' }) {
  return {
    id,
    name: String(name || PROGRAM_NODE_TITLES[programType] || '程序校验员').slice(0, 60),
    originalName: '', // 程序节点本来就没有模型给的 name
    role: String(role || '程序检查').slice(0, 80),
    prompt: String(prompt || JSON.stringify(rawOp).slice(0, MAX_PROMPT_CHARS)),
    depends_on: depends_on.map(String),
    kind: null,
    opType: programType,
    program: true,
    programType,
    ...extra,
    rawOp,
    scriptOp: `${JSON.stringify(rawOp)}|${JSON.stringify(depends_on.map(String))}`,
  };
}

/**
 * fanout 的 limit：没写 → 默认 20；写了必须是 1..SCRIPT_MAX_FANOUT 的整数。
 * @returns {{limit:number}|{error:string}}
 */
export function parseFanoutLimit(raw, opId) {
  if (raw.limit === undefined || raw.limit === null) return { limit: SCRIPT_DEFAULT_FANOUT_LIMIT };
  const n = Number(raw.limit);
  if (!Number.isInteger(n) || n < 1 || n > SCRIPT_MAX_FANOUT) {
    return { error: t('fanout {id} 的 limit 必须是 1..{max} 的整数', { id: opId, max: SCRIPT_MAX_FANOUT }) };
  }
  return { limit: n };
}

/** 截断记录：让「跑了哪些、没跑哪些」成为可下发到报告的结构化数据 */
export function makeFanoutTruncation({ id, total, limit, skippedItems }) {
  const skipped = Array.isArray(skippedItems) ? skippedItems.map(String) : [];
  return { id: String(id), total: Number(total) || 0, limit: Number(limit) || 0, skipped: skipped.length, skippedItems: skipped };
}

function skippedPreview(skippedItems) {
  const list = Array.isArray(skippedItems) ? skippedItems : [];
  const head = list.slice(0, SCRIPT_FANOUT_SKIP_PREVIEW).join('、');
  return list.length > SCRIPT_FANOUT_SKIP_PREVIEW ? t('{head} 等', { head }) : head;
}

export function fanoutTruncationWarning(rec) {
  return t('fanout {id}：按 {n} 项扇出，已截断到 {max}；其余 {rest} 项记入 Not covered（{preview}）', {
    id: rec.id,
    n: rec.total,
    max: rec.limit,
    rest: rec.skipped,
    preview: skippedPreview(rec.skippedItems),
  });
}

/**
 * 截断信息进入 report prompt：未执行的条目必须被报告点名，否则「只跑了 20 项」
 * 会被写成「已全面覆盖」。没有截断时返回空串（prompt 不变）。
 */
export function buildTruncationPromptSection(truncations) {
  const list = Array.isArray(truncations) ? truncations.filter((rec) => rec && rec.skipped > 0) : [];
  if (!list.length) return '';
  const lines = list.map((rec) => {
    const preview = rec.skippedItems.slice(0, SCRIPT_FANOUT_PROMPT_PREVIEW).join('、');
    const more = rec.skippedItems.length > SCRIPT_FANOUT_PROMPT_PREVIEW
      ? t('……等共 {n} 项', { n: rec.skippedItems.length })
      : '';
    return t('- {id}：共 {total} 项，只执行前 {limit} 项；未覆盖 {rest} 项：{items}', {
      id: rec.id, total: rec.total, limit: rec.limit, rest: rec.skipped, items: `${preview}${more}`,
    });
  });
  return [
    t('扇出截断（硬事实，不得隐瞒）：'),
    ...lines,
    t('上面这些未执行条目必须在 ## Not covered 里逐条点名（写清条目名，不要只写数量）。'),
  ].join('\n');
}
