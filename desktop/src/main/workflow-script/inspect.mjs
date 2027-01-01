// 受限脚本 DSL 结构巡检、模式描述与自动注入（终局 report / 对抗复核 verify / overRef 收集）。
// 零环子模块：不 import workflow.mjs 或 workflow-script.mjs；对抗复核的常量与 needsEvidence 通过参数注入。
import { t } from '../../renderer/i18n/core.mjs';
import { SCRIPT_AUTO_REPORT_ID, SCRIPT_MAX_NODES } from '../workflow-script-consts.mjs';
import { makeSimpleNode } from './nodes.mjs';

/** 收集脚本里所有 LLM 取证节点的引用（report 的 from）：step / fanout / recurse / loop / verify */
export function collectScriptEvidenceRefs(items) {
  const refs = [];
  const walk = (list) => {
    for (const item of Array.isArray(list) ? list : []) {
      if (!item) continue;
      if (item.kind === 'node') {
        const node = item.node;
        if (!node) continue;
        const op = String(node.opType || '');
        if (op === 'step' && !node.program) refs.push(node.id);
        else if (op === 'verify') refs.push(node.id);
        else if (op === 'recurse' || node.programType === 'loop') refs.push(node.id);
      } else if (item.kind === 'fanout') {
        refs.push(item.id);
      } else if (item.kind === 'if') {
        walk(item.then);
        walk(item.else);
      }
    }
  };
  walk(items);
  return [...new Set(refs.filter(Boolean))];
}

/** 脚本里是否已有终局（report / aggregate），递归看 if 分支、loop 每轮与 recurse 第一层 */
export function hasScriptTerminal(items, { reportOnly = false } = {}) {
  for (const item of Array.isArray(items) ? items : []) {
    if (!item) continue;
    if (item.kind === 'node' && item.node) {
      const node = item.node;
      if (String(node.opType || '') === 'report' || String(node.kind || '').toLowerCase() === 'report') return true;
      if (!reportOnly && node.programType === 'aggregate') return true;
      for (const round of Array.isArray(node.rounds) ? node.rounds : []) {
        if (hasScriptTerminal(round?.items, { reportOnly })) return true;
      }
      for (const branch of Array.isArray(node.level1) ? node.level1 : []) {
        if (hasScriptTerminal(branch?.items, { reportOnly })) return true;
      }
    } else if (item.kind === 'if') {
      if (hasScriptTerminal(item.then, { reportOnly }) || hasScriptTerminal(item.else, { reportOnly })) return true;
    }
  }
  return false;
}

/**
 * 默认强制终局：脚本里有 LLM 取证节点（step/fanout/recurse/loop）却没有 report 时，
 * 在末尾补一个 report，from 指向全部 LLM 节点（含自动补的 verify）。
 * 幂等：已有任何 report（脚本里任何位置）就不动；aggregate 是程序终局，
 * 但不能代替交付报告——有 LLM 节点时仍补 report（验证分支由 hasScriptTerminal 负责）。
 * @returns {object} 同一个 norm（就地追加；节点超限时返回 {error}）
 */
export function injectScriptFinalReport(norm) {
  if (!norm || norm.error || !Array.isArray(norm.items) || !Array.isArray(norm.nodes)) return norm;
  if (hasScriptTerminal(norm.items, { reportOnly: true })) return norm;
  const from = collectScriptEvidenceRefs(norm.items);
  if (!from.length) return norm;
  const taken = new Set(norm.nodes.map((n) => n && n.id).filter(Boolean));
  let id = SCRIPT_AUTO_REPORT_ID;
  if (taken.has(id)) {
    let n = 2;
    while (taken.has(`${SCRIPT_AUTO_REPORT_ID}${n}`)) n += 1;
    id = `${SCRIPT_AUTO_REPORT_ID}${n}`;
  }
  if (norm.nodes.length + 1 > SCRIPT_MAX_NODES) {
    return { error: t('脚本节点最多 {max} 个（自动补 report 后会超限）', { max: SCRIPT_MAX_NODES }) };
  }
  const ask = [
    '把上游所有取证节点的结果汇总成一份最终交付报告，不得新增未经验证的结论。',
    '必须且只能使用五段（标题一字不差）：## Conclusion / ## Findings / ## Verified / ## Not covered / ## Skipped；没有内容的段落写 None。',
    '按 ## Not covered 点名未完成项：凡是失败、被跳过、被截断、未覆盖或未经对抗复核的节点/条目，都要按 id 或条目名逐条写出来，不许只写数量或含糊带过；并写明未覆盖原因（失败/中断/截断/超轮次/未执行）。',
    '## Verified 只写有独立复核证据的条目（claimId + 证据指针）；没有独立复核的一律写「疑似/未复核」。',
  ].join('\n');
  const rawOp = { op: 'report', id, from, ask, auto: true };
  const node = makeSimpleNode({
    id,
    name: '交付报告主编',
    role: t('汇总'),
    prompt: ask,
    depends_on: from,
    kind: 'report',
    opType: 'report',
    extra: { delivered: false, autoInserted: true, fromRefs: from, autoReport: true },
    rawOp,
  });
  norm.items.push({ kind: 'node', node });
  norm.nodes.push(node);
  norm.nodeCount = norm.nodes.length;
  return norm;
}

/**
 * 默认强制对抗复核（带依赖注入版）：脚本里有 LLM 取证节点（step/fanout/recurse）且没有 verify 时，
 * 在第一个 report 之前（没有 report 则末尾）补一个盲验节点，from 指向证据节点。
 * 只有 report/aggregate/gate 的脚本不补。幂等：已有任何 verify 节点则不动。
 * @returns {object} 同一个 norm（就地插入；节点超限时返回 {error}）
 */
export function injectScriptAdversarialVerifyWith(
  norm,
  { needsEvidence, verifyId, verifyName, verifyRole, verifyPrompt }
) {
  if (!norm || norm.error || !Array.isArray(norm.items) || !Array.isArray(norm.nodes)) return norm;
  if (norm.nodes.some((n) => n && String(n.kind || '').toLowerCase() === 'verify')) return norm;
  const evidence = [];
  const collect = (items) => {
    for (const item of Array.isArray(items) ? items : []) {
      if (!item) continue;
      if (item.kind === 'node') {
        const node = item.node;
        if (!node || node.program) continue;
        if (String(node.opType || '') === 'recurse') evidence.push(node.id);
        else if (String(node.opType || '') === 'step' && needsEvidence(node)) evidence.push(node.id);
      } else if (item.kind === 'fanout') {
        evidence.push(item.id);
      } else if (item.kind === 'if') {
        collect(item.then);
        collect(item.else);
      }
    }
  };
  collect(norm.items);
  const from = [...new Set(evidence.filter(Boolean))];
  if (!from.length) return norm;
  const taken = new Set(norm.nodes.map((n) => n && n.id).filter(Boolean));
  let id = verifyId;
  if (taken.has(id)) {
    let n = 2;
    while (taken.has(`${verifyId}${n}`)) n += 1;
    id = `${verifyId}${n}`;
  }
  if (norm.nodes.length + 1 > SCRIPT_MAX_NODES) {
    return { error: t('脚本节点最多 {max} 个（自动补验后会超限）', { max: SCRIPT_MAX_NODES }) };
  }
  const rawOp = { op: 'verify', id, from, auto: true };
  const node = makeSimpleNode({
    id,
    name: verifyName,
    role: verifyRole,
    prompt: verifyPrompt,
    depends_on: from,
    kind: 'verify',
    opType: 'verify',
    extra: { blind: true, autoInserted: true, fromRefs: from },
    rawOp,
  });
  // report 必须把 verify 当作上游：否则红队结论不会进入 report 的 prompt。
  // 同步 node.depends_on 与 rawOp.depends_on，并重建 scriptOp（resume 的步骤指纹保持一致）。
  const reports = [];
  const collectReports = (items) => {
    for (const item of Array.isArray(items) ? items : []) {
      if (!item) continue;
      if (item.kind === 'node') {
        if (item.node && String(item.node.opType || '') === 'report') reports.push(item.node);
      } else if (item.kind === 'if') {
        collectReports(item.then);
        collectReports(item.else);
      }
    }
  };
  collectReports(norm.items);
  for (const report of reports) {
    if (Array.isArray(report.depends_on) && report.depends_on.includes(id)) continue;
    report.depends_on = [...(Array.isArray(report.depends_on) ? report.depends_on : []), id];
    // 不改调用方传入的原始 script 对象：在副本上同步 rawOp.depends_on
    if (report.rawOp && typeof report.rawOp === 'object') {
      report.rawOp = { ...report.rawOp, depends_on: report.depends_on.slice() };
    }
    report.scriptOp = `${JSON.stringify(report.rawOp || {})}|${JSON.stringify(report.depends_on.map(String))}`;
  }
  const reportIndex = norm.items.findIndex((item) => item?.kind === 'node' && item?.node?.opType === 'report');
  if (reportIndex >= 0) norm.items.splice(reportIndex, 0, { kind: 'node', node });
  else norm.items.push({ kind: 'node', node });
  norm.nodes.push(node);
  norm.nodeCount = norm.nodes.length;
  return norm;
}

/**
 * 从已校验的脚本结构生成一句人话（工作流卡「本次用了哪种、为什么」的 why）。
 * 只读结构，不猜任务语义：fanout 字面列表长度 / 引用型扇出、loop 轮次上限、
 * recurse 深度与列表长度、条件分支、纯计算聚合。
 * @param {{items?: any[], nodes?: any[]}|null} norm normalizeScript() 的输出
 * @returns {string}
 */
export function describeScriptMode(norm) {
  const traits = { fanoutItems: 0, fanoutRefs: 0, fanoutTruncatedFrom: 0, recurseItems: 0, loopRounds: 0, recurseDepth: 0, hasIf: false, hasAggregate: false };
  const walk = (items) => {
    for (const item of Array.isArray(items) ? items : []) {
      if (!item) continue;
      if (item.kind === 'fanout') {
        if (Array.isArray(item.overItems)) traits.fanoutItems += item.overItems.length;
        else if (item.overRef) traits.fanoutRefs += 1;
        if (item.truncation) traits.fanoutTruncatedFrom = Math.max(traits.fanoutTruncatedFrom, item.truncation.total);
      } else if (item.kind === 'if') {
        traits.hasIf = true;
        walk(item.then);
        walk(item.else);
      } else if (item.kind === 'node' && item.node) {
        const node = item.node;
        if (node.programType === 'loop') {
          traits.loopRounds = Math.max(traits.loopRounds, Number(node.maxRounds) || 0);
        } else if (node.programType === 'recurse') {
          traits.recurseDepth = Math.max(traits.recurseDepth, Number(node.maxDepth) || 0);
          if (Array.isArray(node.overItems)) traits.recurseItems += node.overItems.length;
        } else if (node.programType === 'aggregate') {
          traits.hasAggregate = true;
        }
      }
    }
  };
  walk(norm?.items);
  const parts = [];
  if (traits.fanoutItems > 0) {
    parts.push(traits.fanoutTruncatedFrom > traits.fanoutItems
      ? t('按 {n} 项扇出（原 {total} 项，已截断）', { n: traits.fanoutItems, total: traits.fanoutTruncatedFrom })
      : t('按 {n} 项扇出', { n: traits.fanoutItems }));
  } else if (traits.fanoutRefs > 0) parts.push(t('扇出数量由上游结果决定'));
  if (traits.recurseItems > 0) parts.push(t('按 {n} 项递归', { n: traits.recurseItems }));
  if (traits.loopRounds > 0) parts.push(t('最多 {n} 轮循环', { n: traits.loopRounds }));
  if (traits.recurseDepth > 0) parts.push(t('最多 {n} 层递归', { n: traits.recurseDepth }));
  if (traits.hasIf) parts.push(t('含条件分支'));
  if (traits.hasAggregate) parts.push(t('含纯计算汇总'));
  if (!parts.length) parts.push(t('{n} 个脚本节点按指令顺序执行', { n: (norm?.nodes || []).length }));
  return parts.join(' · ');
}

/** 递归收集整棵规范化树里被 fanout/recurse 当 overRef 消费的节点 id */
export function collectOverRefIds(norm) {
  const overRefIds = new Set();
  const walk = (v, depth = 0) => {
    if (!v || typeof v !== 'object' || depth > 12) return;
    if (Array.isArray(v)) {
      for (const x of v) walk(x, depth + 1);
      return;
    }
    const ref = String(v.overRef || '').trim();
    if (ref) overRefIds.add(ref);
    for (const k of Object.keys(v)) walk(v[k], depth + 1);
  };
  walk(norm);
  return overRefIds;
}
