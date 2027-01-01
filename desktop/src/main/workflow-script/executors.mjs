// 受限脚本 DSL 内置执行器：默认程序闸（gate）+ 控制流与程序节点执行器（fanout / loop / recurse / aggregate / if）。
// 零环子模块：不 import workflow.mjs 或 workflow-script.mjs。
import path from 'node:path';
import { audit } from '../../../../src/audit.mjs';
import { checkQuality } from '../../../../src/checks/quality.mjs';
import { reviewDiff } from '../../../../src/review-diff.mjs';
import { t } from '../../renderer/i18n/core.mjs';
import {
  EMPTY_STATE,
  SCRIPT_AGGREGATE_TOP_DEFAULT,
  SCRIPT_DEFAULT_FANOUT_LIMIT,
  SCRIPT_MAX_FANOUT,
  SCRIPT_MAX_NODES,
  abortScript,
} from '../workflow-script-consts.mjs';
import { interpolateScriptText, matchScriptCondition } from '../workflow-script-interp.mjs';
import {
  aggregateGroups,
  aggregateItemsOf,
  extractOverItemsFromText,
  parseOverJsonItems,
  parseStringList,
} from '../workflow-script-over.mjs';
import { fanoutTruncationWarning, makeFanoutChild, makeFanoutTruncation } from './nodes.mjs';
import { walkOps } from './parser.mjs';

/**
 * 默认 gate 执行器：直接走现有引擎。
 * - audit_project → src/audit.mjs（runTests=false，不执行项目测试命令）
 * - review_diff  → src/review-diff.mjs（只读 git diff）
 * - quality_gate → src/checks/quality.mjs（默认 run=false，只读配置与覆盖缺口；
 *   真正执行项目命令要走 quality_gate 工具的用户审批通道）
 */
export async function runGateDefault(tool, args = {}, { projectPath = null } = {}) {
  const dir = path.resolve(String(args?.dir || projectPath || process.cwd()));
  if (tool === 'audit_project') {
    const result = await audit(dir, { tier: args?.tier ?? null, interactive: true, runTests: false });
    return {
      verdict: result?.conclusion?.verdict ?? null,
      reason: result?.conclusion?.reason ?? null,
      gates: result?.gates ?? null,
      findings: Array.isArray(result?.findings) ? result.findings.slice(0, 30) : [],
      dir,
    };
  }
  if (tool === 'quality_gate') {
    const result = await checkQuality(dir, { tier: args?.tier || 'L2', run: false });
    return {
      dir,
      executed: false,
      runs: result?.runs || [],
      findings: Array.isArray(result?.findings) ? result.findings.slice(0, 30) : [],
      warnings: result?.warnings || [],
      coverageGap: result?.coverageGap || null,
    };
  }
  if (tool === 'review_diff') {
    const result = await reviewDiff(dir, { base: args?.base });
    return { dir, ...result };
  }
  return { error: t('不支持的程序闸工具：{tool}', { tool }) };
}

/**
 * 组装单次 runScriptWorkflow 的控制流与程序节点执行器（fanout / loop / recurse / aggregate / if）。
 * 通过回调访问运行期状态，保持与 runScriptWorkflow 闭包语义 100% 一致。
 */
export function createFlowExecutors({
  ctl,
  isStopped,
  markStopped,
  results,
  state,
  allNodes,
  aliasNodes,
  executionOrder,
  resolveSingle,
  upstreamOf,
  noteOverParsedFromText,
  recordTruncation,
  knownNode,
  limitOf,
  setState,
  notify,
  executeNode,
}) {
  const resolveOverList = (label, rawRef) => {
    const resolveFromContent = (content) => {
      const json = parseOverJsonItems(content, label);
      if (json) return { items: json, parsedFrom: 'json' };
      const extracted = extractOverItemsFromText(content);
      if (extracted.items.length) {
        return { items: extracted.items, parsedFrom: 'text', declaredCount: extracted.declaredCount };
      }
      return null;
    };
    const raw = String(rawRef ?? '');
    let target = resolveSingle(raw);
    if (!target && raw.includes('${')) {
      const interpolated = interpolateScriptText(raw, {}, results);
      const direct = resolveFromContent(interpolated);
      if (direct) return { ...direct, ref: raw };
      target = resolveSingle(interpolated);
      if (!target) throw abortScript(t('{label} 的 over 引用不存在：{ref}', { label, ref: interpolated }));
    }
    if (!target) throw abortScript(t('{label} 的 over 引用不存在：{ref}', { label, ref: raw }));
    const resolved = resolveFromContent(target.content);
    if (!resolved) {
      const op = String(label).trim().split(/\s+/)[0] || 'fanout';
      throw abortScript(t('over 引用 {ref} 没有解析出列表：让 {ref} 输出 JSON 字符串数组（或每行一项），或在 {op} 里直接写 over:[...]', {
        ref: raw, op,
      }));
    }
    return { ...resolved, ref: raw };
  };

  const runFanout = async (container, phaseIds, vars) => {
    if (ctl.aborted) {
      markStopped();
      return;
    }
    const overResolution = container.overRef
      ? resolveOverList(`fanout ${container.id}`, container.overRef)
      : { items: container.overItems || [], parsedFrom: 'script' };
    const allItems = overResolution.items;
    const overTextWarning = noteOverParsedFromText(`fanout ${container.id}`, overResolution);
    const overParsedFrom = overResolution.parsedFrom === 'text' ? 'text' : null;
    if (allItems.length > SCRIPT_MAX_FANOUT) {
      throw abortScript(t('fanout {id} 的 over 最多 {max} 项（当前 {n}）', { id: container.id, max: SCRIPT_MAX_FANOUT, n: allItems.length }));
    }
    // 字面列表已在静态展开阶段截断；over 引用只能在运行时知道长度，这里同样按 limit 截断。
    const limit = Number.isInteger(container.limit) && container.limit > 0 ? container.limit : SCRIPT_DEFAULT_FANOUT_LIMIT;
    const items = allItems.slice(0, Math.min(limit, allItems.length));
    let truncation = container.truncation || null;
    if (!truncation && allItems.length > items.length) {
      truncation = makeFanoutTruncation({
        id: container.id,
        total: allItems.length,
        limit: items.length,
        skippedItems: allItems.slice(items.length),
      });
    }
    recordTruncation(truncation);
    let children;
    if (container.overItems) {
      children = container.children;
    } else {
      const existingIds = new Set(allNodes.map((x) => x.id));
      children = items.map((item, index) => {
        const child = makeFanoutChild(container, item, index);
        if (existingIds.has(child.id)) throw abortScript(t('节点 id 重复：{id}', { id: child.id }));
        existingIds.add(child.id);
        knownNode(child);
        return child;
      });
    }
    if (allNodes.length > SCRIPT_MAX_NODES) {
      throw abortScript(t('脚本节点最多 {max} 个（当前 {n}）', { max: SCRIPT_MAX_NODES, n: allNodes.length }));
    }
    // 子节点之间互不依赖：并发跑（秒级池），别把每个子代理的 2-6 分钟串行相加。
    // phaseIds 在「起跑时」按 index 顺序占位，所以阶段轨道顺序稳定、alias 仍取最后一个子节点；
    // 单个子节点失败不影响兄弟节点（和原来串行语义一致：只有停止/中断才不再起新的）。
    const childIds = [];
    const childVars = (child) => ({ ...vars, [container.as]: child.item });
    const parallelism = Math.min(children.length, limitOf());
    if (parallelism <= 1) {
      for (const child of children) {
        const ran = await executeNode(child, { vars: childVars(child), phaseIds });
        if (!ran) break;
        childIds.push(child.id);
        phaseIds.push(child.id);
      }
    } else {
      const slots = new Array(children.length);
      let cursor = 0;
      const worker = async () => {
        while (!isStopped() && !ctl.aborted) {
          const index = cursor;
          cursor += 1;
          if (index >= children.length) return;
          const child = children[index];
          phaseIds.push(child.id);
          const ran = await executeNode(child, { vars: childVars(child), phaseIds, deferOrder: true });
          if (!ran) return;
          slots[index] = child.id;
        }
      };
      await Promise.all(Array.from({ length: parallelism }, () => worker()));
      // 并发完成的先后不确定：结果序按 index 落回 executionOrder（嵌套分支节点保持原位）
      for (const id of slots) {
        if (!id) continue;
        childIds.push(id);
        if (!executionOrder.includes(id)) executionOrder.push(id);
      }
    }
    aliasNodes.set(container.id, childIds);
    // over 是文本解析出来的：每个子节点结果/快照都带 overParsedFrom，UI/主 agent 能看出
    // 「这些条目不是上游给的 JSON」，同时把「解析出 N 项」的 warning 挂到子节点上。
    if (overParsedFrom) {
      for (const id of childIds) {
        const row = results.get(id);
        if (row && !row.overParsedFrom) row.overParsedFrom = overParsedFrom;
        const st = state.get(id) || EMPTY_STATE;
        const list = Array.isArray(st.warnings) ? st.warnings : [];
        setState(id, {
          overParsedFrom,
          ...(overTextWarning && !list.includes(overTextWarning) ? { warnings: [...list, overTextWarning] } : {}),
        });
      }
    }
    // 截断事实同时挂到每个子节点结果与快照上：UI 卡片就能看到「共 32、只跑 20」，
    // 不必等整轮结束去翻 out.warnings。
    if (truncation) {
      const compact = { id: truncation.id, total: truncation.total, limit: truncation.limit, skipped: truncation.skipped };
      const warning = fanoutTruncationWarning(truncation);
      for (const id of childIds) {
        const row = results.get(id);
        if (row && !row.fanoutTruncated) row.fanoutTruncated = { ...compact };
        const st = state.get(id) || EMPTY_STATE;
        const list = Array.isArray(st.warnings) ? st.warnings : [];
        if (!list.includes(warning)) setState(id, { warnings: [...list, warning] });
      }
    }
  };

  const resolveBranchTarget = (ref, aliases, branchPhase) => {
    const mapped = aliases && aliases.has(ref) ? aliases.get(ref) : ref;
    const direct = resolveSingle(mapped);
    if (direct) return direct;
    return branchPhase.length ? results.get(branchPhase[branchPhase.length - 1]) : null;
  };

  const compileRecurseBody = (node, depth, index) => {
    const prefix = `${node.id}.d${depth}.i${index}`;
    const ctx = {
      topLevel: false,
      forceDerived: true,
      prefix,
      depth: node.baseDepth,
      label: prefix,
      scope: new Set(node.outerScope),
      aliases: new Set(node.outerAliases),
      fanoutBases: new Set(node.outerFanoutBases),
      allIds: new Set(allNodes.map((x) => x.id)),
      nodesCounted: { n: allNodes.length },
      bodyAliases: new Map(),
      bodyNodeIds: new Set(),
      containerDeps: new Set(),
    };
    const items = [];
    const nodes = [];
    const error = walkOps(node.bodyOp, ctx, items, nodes);
    if (error) throw abortScript(error);
    if (ctx.nodesCounted.n > SCRIPT_MAX_NODES) {
      throw abortScript(t('脚本节点最多 {max} 个（当前 {n}）', { max: SCRIPT_MAX_NODES, n: ctx.nodesCounted.n }));
    }
    for (const child of nodes) allNodes.push(child);
    return { items, aliases: ctx.bodyAliases };
  };

  const runRecurseBranch = async (node, depth, index, item, phaseIds, vars, summary, seqOfDepth) => {
    if (isStopped() || ctl.aborted) {
      markStopped();
      return;
    }
    summary.branches += 1;
    let spec = null;
    if (depth === 1 && node.level1 && node.level1[index]) {
      spec = node.level1[index];
    } else {
      spec = compileRecurseBody(node, depth, index);
    }
    const branchVars = { ...vars, [node.as]: item };
    const start = phaseIds.length;
    for (const bodyItem of spec.items) {
      await runItem(bodyItem, phaseIds, branchVars);
      if (isStopped() || ctl.aborted) break;
    }
    if (isStopped() || ctl.aborted) return;
    const branchPhase = phaseIds.slice(start);
    const last = branchPhase.length ? results.get(branchPhase[branchPhase.length - 1]) : null;
    if (node.stopWhen) {
      const target = resolveBranchTarget(node.stopWhen.ref, spec.aliases, branchPhase);
      if (matchScriptCondition(node.stopWhen, target)) {
        summary.stopWhenMatched += 1;
        return;
      }
    }
    if (!last || !last.ok) return;
    const next = parseStringList(last.content);
    if (!next || !next.length) return;
    if (depth >= node.maxDepth) {
      summary.depthLimited += 1;
      return;
    }
    for (const nextItem of next) {
      const childIndex = seqOfDepth(depth + 1);
      await runRecurseBranch(node, depth + 1, childIndex, nextItem, phaseIds, vars, summary, seqOfDepth);
      if (isStopped() || ctl.aborted) break;
    }
  };

  const runRecurseNode = async (node, phaseIds, vars) => {
    const summary = { branches: 0, stopWhenMatched: 0, depthLimited: 0, maxDepth: node.maxDepth };
    const overResolution = node.overRef
      ? resolveOverList(`recurse ${node.id}`, node.overRef)
      : { items: node.overItems || [], parsedFrom: 'script' };
    noteOverParsedFromText(`recurse ${node.id}`, overResolution);
    const items = overResolution.items;
    const seq = new Map();
    seq.set(1, items.length);
    const seqOfDepth = (depth) => {
      const n = seq.get(depth) || 0;
      seq.set(depth, n + 1);
      return n;
    };
    for (let index = 0; index < items.length; index += 1) {
      await runRecurseBranch(node, 1, index, items[index], phaseIds, vars, summary, seqOfDepth);
      if (isStopped() || ctl.aborted) break;
    }
    return summary;
  };

  const runLoopNode = async (node, phaseIds, vars) => {
    let roundsRun = 0;
    let matched = false;
    for (const spec of node.rounds) {
      if (isStopped() || ctl.aborted) {
        markStopped();
        break;
      }
      roundsRun += 1;
      const start = phaseIds.length;
      for (const bodyItem of spec.items) {
        await runItem(bodyItem, phaseIds, vars);
        if (isStopped() || ctl.aborted) break;
      }
      if (isStopped() || ctl.aborted) break;
      const target = resolveBranchTarget(node.until.ref, spec.aliases, phaseIds.slice(start));
      if (matchScriptCondition(node.until, target)) {
        matched = true;
        break;
      }
    }
    if (isStopped() || ctl.aborted) {
      return { error: t('工作流已停止'), rounds: roundsRun, matched: false, maxRounds: node.maxRounds };
    }
    if (!matched) {
      return { error: t('循环达到上限仍不满足条件'), rounds: roundsRun, matched: false, maxRounds: node.maxRounds };
    }
    return { rounds: roundsRun, matched: true, maxRounds: node.maxRounds };
  };

  const runProgramNode = async (node, { phaseIds = [], vars = {} } = {}) => {
    if (node.programType === 'aggregate') {
      const items = [];
      for (const result of upstreamOf(node.depends_on)) items.push(...aggregateItemsOf(result));
      const groups = aggregateGroups(items, node.by);
      const top = groups.slice(0, node.top || SCRIPT_AGGREGATE_TOP_DEFAULT);
      return { groups, top, total: items.length };
    }
    if (node.programType === 'loop') return runLoopNode(node, phaseIds, vars);
    if (node.programType === 'recurse') return runRecurseNode(node, phaseIds, vars);
    return { error: t('未知程序节点类型：{type}', { type: node.programType }) };
  };

  const runItem = async (item, phaseIds, vars = {}) => {
    if (isStopped() || ctl.aborted) {
      markStopped();
      return;
    }
    if (item.kind === 'node') {
      if (ctl.aborted) {
        markStopped();
        return;
      }
      const autoVerify = item.node.autoInserted && String(item.node.kind || '').toLowerCase() === 'verify';
      // 自动补验被跳过（无可复核 claim）时不占用阶段轨道
      if (!autoVerify) phaseIds.push(item.node.id);
      const ran = await executeNode(item.node, { phaseIds, vars });
      if (autoVerify && ran && !ran.skipped) phaseIds.push(item.node.id);
      return;
    }
    if (item.kind === 'fanout') {
      await runFanout(item, phaseIds, vars);
      return;
    }
    if (item.kind === 'if') {
      const target = resolveSingle(item.when.ref);
      const matched = matchScriptCondition(item.when, target);
      const branch = matched ? item.then : item.else;
      const branchIds = [];
      for (const branchItem of Array.isArray(branch) ? branch : []) {
        await runItem(branchItem, branchIds, vars);
        if (isStopped() || ctl.aborted) break;
      }
      aliasNodes.set(item.id, branchIds);
      phaseIds.push(...branchIds);
      notify(true);
    }
  };

  return { runProgramNode, runItem };
}
