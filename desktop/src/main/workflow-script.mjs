// 受限脚本 DSL 解释器：模型只产出 JSON 指令，本文件只做解释执行。
//
// 安全边界：
//  - 不执行任何模型提供的代码；插值只做 ${name}（当前 fanout/loop/recurse 变量）与 ${nodeId.content}（取节点文本）。
//  - 其他 ${...} 语法一律原样保留，不做表达式求值。
//  - 本文件只使用静态模块引用与固定白名单工具，没有动态代码加载，也没有命令执行入口。
//
// 复用（与 steps 模式保持一致）：
//  - 节点指纹走 workflow.mjs 的 stepHash，脚本节点的原始 JSON 放在 scriptOp 字段里参与 hash；
//  - 可复用判定走 workflow.mjs 的 computeReuse；
//  - 空转/截断判定走 workflow.mjs 的 needsEvidence + judgeSubagentOutcome，不在本文件另写规则。
//
// 脚本语义：
//  - 顶层 op 按数组顺序执行，一个顶层 op = 一个阶段；
//  - depends_on 只影响上游结果注入，不改变执行顺序；
//  - fanout 子节点 id = `${id}#${index}`，if 分支节点 id = `${ifId}.then.${i}` / `.else.${i}`；
//  - loop 每轮 body 节点 id = `${loopId}.r${round}.${i}`；
//  - recurse 每个分支 body 节点 id = `${recurseId}.d${depth}.i${index}.${i}`；
//  - gate / aggregate 是程序节点（不调模型，source='program'，视为 verified）；
//  - report 成功即写入 journal 与 delivered，后续节点失败也不撤销。
import fs from 'node:fs/promises';
import path from 'node:path';
import { recordStep, runIdOf, saveJournal } from './workflow-journal.mjs';
import { ADVERSARIAL_VERIFY_ID, ADVERSARIAL_VERIFY_NAME, ADVERSARIAL_VERIFY_PROMPT, ADVERSARIAL_VERIFY_ROLE, applyAdversarialGate, appendAdversarialReportNote, buildPrompt, computeReuse, judgeSubagentOutcome, needsEvidence, resolveVerifyTimeoutMs, stepHash } from './workflow.mjs';
import { DELIVERY_DISCIPLINE, REPORT_ADVERSARIAL_RULE, applyVerdicts, buildSwarmPrompt, claimsToJsonl, collectClaims, deriveNodeErrorCode, errorCodeLabel, lintClaims, lintReport, parseAgentJson } from './swarm.mjs';
import { buildHolesPromptSection, collectHoles, isSalvageText, salvageSubagentContent } from './subagent-salvage.mjs';
import { appendVerifyConclusions, buildUpstreamOnlyVerifyPrompt, clipStoredContent, existingNodeOutputPath, writeNodeOutput } from './workflow-outputs.mjs';
import { t } from '../renderer/i18n/core.mjs';
// 叶子模块（无环）：常量/正则/基础助手、纯插值/条件判定、over 列表解析与聚合。
// 本文件对其中原本导出的名字保持同名 re-export（见下方 export { ... } from）。
import {
  EMPTY_STATE,
  SCRIPT_DEFAULT_CONCURRENCY,
  SCRIPT_MAX_CONCURRENCY,
  isObj,
  text,
} from './workflow-script-consts.mjs';
import { interpolateScriptText } from './workflow-script-interp.mjs';
import { isStrictOverArray } from './workflow-script-over.mjs';
// 拆分出的高内聚子模块（均不 import workflow.mjs / workflow-script.mjs）：
// - workflow-script/nodes.mjs：节点构造、职位标题、扇出限额与截断、OVER_ARRAY_CONTRACT
// - workflow-script/parser.mjs：脚本 AST 静态校验与展开（walkOps）
// - workflow-script/inspect.mjs：结构巡检、模式描述、自动补 report / verify 与 overRef 收集
// - workflow-script/executors.mjs：默认 gate 执行器 + 控制流/程序节点执行器工厂
import {
  OVER_ARRAY_CONTRACT,
  buildTruncationPromptSection,
  fanoutTruncationWarning,
} from './workflow-script/nodes.mjs';
import { walkOps } from './workflow-script/parser.mjs';
import {
  collectOverRefIds,
  describeScriptMode,
  hasScriptTerminal,
  injectScriptAdversarialVerifyWith,
  injectScriptFinalReport,
} from './workflow-script/inspect.mjs';
import { createFlowExecutors, runGateDefault } from './workflow-script/executors.mjs';

// 常量 / 正则 / 基础助手已搬到叶子模块（见文件顶部 import）：
// - workflow-script-consts.mjs：SCRIPT_* 上限与默认值、OP_KINDS / ID_RE / VAR_RE / EMPTY_STATE 等
//   + isObj / text / abortScript；下面这 17 个常量保持同名 re-export，对外导出名不变。
export {
  SCRIPT_MAX_NODES,
  SCRIPT_MAX_FANOUT,
  SCRIPT_DEFAULT_FANOUT_LIMIT,
  SCRIPT_FANOUT_SKIP_PREVIEW,
  SCRIPT_FANOUT_PROMPT_PREVIEW,
  SCRIPT_AUTO_REPORT_ID,
  SCRIPT_DEFAULT_CONCURRENCY,
  SCRIPT_MAX_CONCURRENCY,
  SCRIPT_MAX_DEPTH,
  SCRIPT_MAX_IF_FANOUT_DEPTH,
  SCRIPT_LOOP_MAX_ROUNDS,
  SCRIPT_RECURSE_MAX_DEPTH,
  SCRIPT_AGGREGATE_TOP_MAX,
  SCRIPT_AGGREGATE_TOP_DEFAULT,
  SCRIPT_OPS,
  SCRIPT_GATE_TOOLS,
  SCRIPT_AGGREGATE_BY,
} from './workflow-script-consts.mjs';

// 纯函数与内置执行器同名 re-export，保持对外导出名/签名零变化。
export { interpolateScriptText, matchScriptCondition } from './workflow-script-interp.mjs';
export { isStrictOverArray } from './workflow-script-over.mjs';
export {
  collectScriptEvidenceRefs,
  describeScriptMode,
  hasScriptTerminal,
  injectScriptFinalReport,
} from './workflow-script/inspect.mjs';
export { runGateDefault } from './workflow-script/executors.mjs';

/**
 * 默认强制对抗复核：脚本里有 LLM 取证节点（step/fanout/recurse）且没有 verify 时，
 * 在第一个 report 之前（没有 report 则末尾）补一个盲验节点，from 指向证据节点。
 * 只有 report/aggregate/gate 的脚本不补。幂等：已有任何 verify 节点则不动。
 * @returns {object} 同一个 norm（就地插入；节点超限时返回 {error}）
 */
export function injectScriptAdversarialVerify(norm) {
  return injectScriptAdversarialVerifyWith(norm, {
    needsEvidence,
    verifyId: ADVERSARIAL_VERIFY_ID,
    verifyName: ADVERSARIAL_VERIFY_NAME,
    verifyRole: ADVERSARIAL_VERIFY_ROLE,
    verifyPrompt: ADVERSARIAL_VERIFY_PROMPT,
  });
}

/**
 * 校验并展开脚本（不执行）。
 * @returns {{error:string}|{items:Array, nodes:Array, nodeCount:number}}
 */
export function normalizeScript(script) {
  if (!Array.isArray(script) || script.length === 0) {
    return { error: t('script 不能为空：至少 1 条 op') };
  }
  const ctx = {
    topLevel: true,
    forceDerived: false,
    prefix: '',
    depth: 0,
    label: 'script',
    scope: new Set(),
    aliases: new Set(),
    fanoutBases: new Set(),
    allIds: new Set(),
    nodesCounted: { n: 0 },
    bodyAliases: null,
    bodyNodeIds: null,
    containerDeps: null,
  };
  const items = [];
  const nodes = [];
  const error = walkOps(script, ctx, items, nodes);
  if (error) return { error };
  // 先补对抗复核（report 必须把 verify 当上游），再补终局 report（from 会带上 verify）。
  const norm = injectScriptFinalReport(injectScriptAdversarialVerify({ items, nodes, nodeCount: ctx.nodesCounted.n }));
  if (norm.error) return norm;
  // 终局校验：只有 gate / if 这种没有 LLM 节点的边角脚本不会触发自动补 report，
  // 这里明确报错，避免「跑了半天没有任何交付物」再次发生。
  if (!hasScriptTerminal(norm.items)) {
    return { error: t('脚本没有终局（report/aggregate），无法产出交付物；请在末尾加 report') };
  }
  return norm;
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));


/**
 * 执行脚本模式工作流。
 * @param {object} opts
 * @param {string} opts.goal
 * @param {Array} opts.script 原始 script 数组
 * @param {Function} opts.callStep 子代理调用（与 steps 模式同一注入点）
 * @param {Function} [opts.runGate] 程序闸执行器 (tool,args,{projectPath}) => result
 * @param {object|null} [opts.journal] 已创建的 journal（不落盘时为 null）
 * @param {object|null} [opts.resumeJournal] 断点 journal（复用判定用）
 * @param {string|null} [opts.dir] journal 落盘目录
 * @param {object} [opts.control] {paused,aborted,maxConcurrency}
 * @param {number} [opts.concurrency] fanout 子节点并发上限（默认 4，clamp 1..14）
 * @param {Function} [opts.onUpdate] 快照推送
 * @returns {Promise<object>} 与 runWorkflow 相同的结果形状（额外带 phases/delivered）
 */
export async function runScriptWorkflow({
  goal = '',
  script,
  callStep,
  runGate = null,
  projectPath = null,
  journal = null,
  resumeJournal = null,
  dir = null,
  control = null,
  concurrency = SCRIPT_DEFAULT_CONCURRENCY,
  onUpdate = null,
  runId = null,
  startedAt = Date.now(),
  verifyTimeoutMs = null,
  dag = null,
} = {}) {
  const goalText = text(goal);
  if (!goalText) return { error: t('goal 不能为空（整个工作流要达成的目标）') };
  const norm = normalizeScript(script);
  if (norm.error) return { error: norm.error };
  // dag 模式（统一 nodes 写法）：顶层按依赖并行，说明里不能再写「按指令顺序执行」
  const modeReason = dag
    ? [describeScriptMode(norm).replace(t('{n} 个脚本节点按指令顺序执行', { n: (norm?.nodes || []).length }), '').trim(), t('按依赖并行')].filter(Boolean).join(' · ')
    : describeScriptMode(norm);

  const ctl = control && typeof control === 'object' ? control : {};
  // 盲验节点的硬截止（默认 60 分钟；0 = 显式关闭）。其他节点仍不限时。
  const verifyCapMs = resolveVerifyTimeoutMs(verifyTimeoutMs);
  // 并发上限：运行中可改（卡片设置写 ctl.maxConcurrency），否则用传入的 concurrency。
  // 每次 fanout 开始时重新算一次，所以「跑着的时候把并发调高」对后面的 fanout 也生效。
  const limitOf = () => {
    const live = Number(ctl.maxConcurrency);
    const base = Number.isFinite(live) && live > 0 ? live : Number(concurrency);
    const n = Number.isFinite(base) && base > 0 ? Math.trunc(base) : SCRIPT_DEFAULT_CONCURRENCY;
    return Math.min(SCRIPT_MAX_CONCURRENCY, Math.max(1, n));
  };
  // dag 模式（0.26 统一 nodes 写法编译而来）：顶层节点按依赖图并行，所有子代理调用共用一个并发闸。
  // 扇出自己的并发上限照旧；每个子代理调用再占一个全局名额 → 同时在跑的子代理总数不超过上限。
  if (dag && typeof callStep === 'function') {
    const inner = callStep;
    let running = 0;
    const waiters = [];
    const release = () => {
      running--;
      const next = waiters.shift();
      if (next) next();
    };
    callStep = async (...a) => {
      while (running >= limitOf()) await new Promise((r) => waiters.push(r));
      running++;
      try { return await inner(...a); } finally { release(); }
    };
  }
  const allNodes = norm.nodes.slice();
  // 哪些节点的输出会被后面的 fanout/recurse 当 over 列表消费：这些节点的 prompt 要写清
  // 「必须只输出 JSON 字符串数组」，没做到时为它纠正重试一次（2026-11-11 实测的停机根因）。
  const overRefIds = collectOverRefIds(norm);
  const results = new Map();
  const state = new Map();
  const aliasNodes = new Map();
  const phases = [];
  const delivered = [];
  const claimsStore = [];
  const executionOrder = [];
  // 扇出截断：静态展开阶段（字面列表）与运行时（over 引用解析后）都记到这里。
  // 它是「报告必须点名未覆盖项」的数据源，随 out.fanoutTruncations 暴露给 UI/主 agent。
  const truncations = [];
  const truncationWarnings = [];
  // 运行期降级产生的洞（节点/扇出跑到一半出错，被记为 failed 后 run 继续）：
  // 这些必须在 out.warnings 里出现一次，不能只躺在结果行里。
  const runtimeHoleWarnings = [];
  // over 引用不是 JSON、靠文本逐行提取出来的：这是启发式，必须让用户看到「解析出几项」。
  const overWarnings = [];
  const noteOverParsedFromText = (label, resolution) => {
    if (!resolution || resolution.parsedFrom !== 'text') return null;
    const n = resolution.items.length;
    const declared = Number(resolution.declaredCount);
    const mismatch = Number.isFinite(declared) && declared > 0 && declared !== n
      ? t('；文本里写到 {declared} 项，数量对不上', { declared })
      : '';
    const warning = t('从 {ref} 的文本里解析出 {n} 项（{label} 的 over 不是 JSON 字符串数组，按项目符号/编号/表格首列提取，可能含误提取{extra}）', {
      ref: resolution.ref || '?', n, label, extra: mismatch,
    });
    if (!overWarnings.includes(warning)) overWarnings.push(warning);
    return warning;
  };
  const recordTruncation = (rec) => {
    if (!rec || !(rec.skipped > 0)) return;
    if (!truncations.some((x) => x.id === rec.id)) truncations.push(rec);
    const warning = fanoutTruncationWarning(rec);
    if (!truncationWarnings.includes(warning)) truncationWarnings.push(warning);
  };
  const fanoutTruncationsOut = () => truncations.map((rec) => ({ ...rec, skippedItems: rec.skippedItems.slice() }));
  let stopped = false;
  let finalized = false;
  let saveChain = Promise.resolve();
  const gate = typeof runGate === 'function' ? runGate : runGateDefault;
  const effectiveRunId = runId || (journal && journal.runId) || runIdOf();

  const warnJournal = (e) => {
    try { console.warn('[workflow-script] journal 写入失败：' + (e?.message || e)); } catch { /* 忽略 */ }
  };
  const queueJournalSave = () => {
    if (!journal || !dir) return;
    saveChain = saveChain.then(() => saveJournal(journal, { dir })).catch(warnJournal);
  };
  const setState = (id, patch) => {
    state.set(id, { ...(state.get(id) || EMPTY_STATE), ...patch });
  };
  const nodeState = (id) => state.get(id) || EMPTY_STATE;

  const snapshot = (running) => ({
    kind: 'workflow',
    script: true,
    mode: 'script',
    modeReason,
    runId: effectiveRunId,
    goal: goalText,
    running,
    paused: !!ctl.paused,
    startedAt,
    ms: Date.now() - startedAt,
    concurrency: limitOf(),
    phases: phases.map((phase) => phase.slice()),
    steps: allNodes.map((node) => {
      const mine = claimsStore.filter((c) => c.sourceStep === node.id);
      return {
        id: node.id,
        name: node.name,
        role: node.role,
        depends_on: node.depends_on,
        ...nodeState(node.id),
        kind: node.kind || null,
        op: node.opType,
        source: node.program ? 'program' : null,
        claims: mine.length,
        confirmed: mine.filter((c) => c.status === 'confirmed').length,
      };
    }),
  });
  const notify = (running) => { try { onUpdate?.(snapshot(running)); } catch { /* UI 推送失败不影响执行 */ } };

  const waitIfPaused = async () => {
    while (ctl.paused && !ctl.aborted) {
      notify(true);
      await sleep(200);
    }
  };

  const resolveRef = (ref) => {
    if (results.has(ref)) return [ref];
    if (aliasNodes.has(ref)) return aliasNodes.get(ref).filter((id) => results.has(id));
    return [];
  };
  const resolveRefs = (refs) => {
    const out = [];
    for (const ref of Array.isArray(refs) ? refs : [refs]) {
      for (const id of resolveRef(ref)) {
        if (!out.includes(id)) out.push(id);
      }
    }
    return out;
  };
  const resolveSingle = (ref) => {
    const ids = resolveRef(ref);
    return ids.length ? results.get(ids[0]) : null;
  };
  const upstreamOf = (refs) => resolveRefs(refs).map((id) => results.get(id)).filter(Boolean);

  const mergeClaims = (list) => {
    for (const claim of Array.isArray(list) ? list : []) {
      const idx = claimsStore.findIndex((x) => x.id === claim.id);
      if (idx >= 0) claimsStore[idx] = claim;
      else claimsStore.push(claim);
    }
  };

  const ingestVerify = (node, result, content, claimsInput) => {
    const claims = Array.isArray(claimsInput) ? claimsInput : collectClaims(upstreamOf(node.depends_on));
    const parsed = parseAgentJson(content);
    if (parsed?.error) {
      result.parseError = parsed.error;
      return;
    }
    const verdicts = Array.isArray(parsed?.verdicts) ? parsed.verdicts : [];
    result.verdicts = verdicts;
    const updated = applyVerdicts(claims, verdicts, {
      model: result.model || 'default',
      providerId: result.providerId || null,
      stepId: node.id,
    });
    mergeClaims(updated);
    result.claims = updated.map((c) => ({ ...c, verdicts: [...(c.verdicts || [])] }));
    if (!verdicts.length) result.verdictsEmpty = true;
  };

  const buildScriptPrompt = (node, vars) => {
    if (node.kind === 'verify') {
      const upstream = upstreamOf(node.depends_on);
      const claims = collectClaims(upstream);
      // 没有结构化 claims 但有上游正文：也必须盲验，把上游 name+content 拼进任务文本
      const prompt = claims.length
        ? buildSwarmPrompt({
          goal: goalText,
          step: {
            id: node.id,
            name: node.name,
            role: node.role,
            kind: 'verify',
            blind: true,
            prompt: node.prompt,
          },
          upstream,
          claims,
        })
        : buildUpstreamOnlyVerifyPrompt({
          goal: goalText,
          step: { id: node.id, name: node.name, role: node.role, prompt: node.prompt },
          upstream,
        });
      return { prompt, dependsOn: resolveRefs(node.depends_on), claims, upstream };
    }
    if (node.kind === 'report') {
      const dependsOn = resolveRefs(node.depends_on);
      // 自动补的 report 要汇总「本轮所有已执行的 LLM 节点」：loop/recurse 动态展开的子节点
      // 没有可静态引用的 id，但 executionOrder 里有结果，直接补进上游。
      if (node.autoInserted) {
        for (const id of executionOrder) {
          if (dependsOn.includes(id)) continue;
          const row = results.get(id);
          if (!row || row.program || id === node.id) continue;
          dependsOn.push(id);
        }
      }
      const ask = `${interpolateScriptText(node.prompt, vars, results)}\n\n硬规则：${REPORT_ADVERSARIAL_RULE}`;
      const upstream = dependsOn.map((id) => results.get(id)).filter(Boolean);
      let prompt = buildPrompt(
        goalText,
        { id: node.id, name: node.name, role: node.role, prompt: ask, depends_on: dependsOn },
        results
      );
      prompt = appendVerifyConclusions(prompt, upstream);
      // 失败/中断节点的洞清单必须进 report prompt：报告不能只汇总成功分支。
      const holesSection = buildHolesPromptSection(collectHoles(results));
      if (holesSection) prompt = `${prompt}\n\n${holesSection}`;
      // 扇出截断的未覆盖项也必须进 prompt：否则报告会把「只跑了 20 项」写成「全部覆盖」。
      const truncationSection = buildTruncationPromptSection(truncations);
      if (truncationSection) prompt = `${prompt}\n\n${truncationSection}`;
      prompt = `${prompt}\n\n${DELIVERY_DISCIPLINE}`;
      return { prompt, dependsOn };
    }
    const dependsOn = resolveRefs(node.depends_on);
    const promptText = interpolateScriptText(node.prompt, vars, results);
    // 输出契约：下游要按数组扇出，必须提前说清，不能让模型「交一段人话」再让引擎去猜
    const contract = overRefIds.has(node.id) ? OVER_ARRAY_CONTRACT : '';
    const prompt = `${buildPrompt(
      goalText,
      { id: node.id, name: node.name, role: node.role, prompt: promptText, depends_on: dependsOn },
      results
    )}\n\n${DELIVERY_DISCIPLINE}${contract}`;
    return { prompt, dependsOn };
  };

  const tryReuse = (node) => {
    if (!resumeJournal || !resumeJournal.steps || typeof resumeJournal.steps !== 'object') return null;
    const entry = resumeJournal.steps[node.id];
    if (!entry || entry.status !== 'success' || !String(entry.content || '').trim()) return null;
    // report 复用前必须按本次运行的洞重跑 lint：旧报告漏点本次失败节点时禁止复用，
    // 交给 executeNode 重跑（prompt 会带上完整洞清单），否则 resume 会绕过 report 闸。
    const accept = (candidate) => {
      if (node.kind !== 'report') return candidate;
      const holeList = collectHoles(results);
      const warnings = lintReport(clipStoredContent(String(candidate.content || '')), { holes: holeList });
      return warnings.length ? null : candidate;
    };
    // 依赖必须是本次运行已经执行/复用的节点；分支没走时旧记录不能拿来复用
    for (const dep of node.depends_on) {
      if (results.has(dep)) continue;
      if (aliasNodes.has(dep) && aliasNodes.get(dep).every((id) => results.has(id))) continue;
      return null;
    }
    const steps = allNodes.some((x) => x.id === node.id) ? allNodes.slice() : [...allNodes, node];
    const byId = new Map(steps.map((x) => [x.id, x]));
    // 别名依赖（fanout/if 的非节点 id）不在 byId 里：先按 hash + 展开后的子节点状态判定
    if (node.depends_on.some((dep) => !byId.has(dep))) {
      if (String(entry.hash || '') !== stepHash(goalText, node)) return null;
      for (const dep of node.depends_on) {
        if (results.get(dep)?.ok) continue;
        if (aliasNodes.has(dep) && aliasNodes.get(dep).every((id) => results.get(id)?.ok)) continue;
        return null;
      }
      return accept(entry);
    }
    const reuseInfo = computeReuse(resumeJournal, { steps, byId }, goalText);
    if (!reuseInfo.reusable.has(node.id)) return null;
    return accept(entry);
  };

  const restoreNode = async (node, entry) => {
    const content = clipStoredContent(String(entry.content || ''));
    const fullOutputPath = await existingNodeOutputPath(dir, effectiveRunId, node.id);
    const ms = Number.isFinite(Number(entry.ms)) ? Number(entry.ms) : 0;
    const tools = Number.isFinite(Number(entry.tools)) ? Number(entry.tools) : 0;
    const stepStartedAt = Number.isFinite(Number(entry.startedAt)) ? Number(entry.startedAt) : null;
    setState(node.id, { status: 'success', reused: true, startedAt: stepStartedAt, ms, error: null, tools });
    const result = {
      id: node.id,
      name: node.name,
      role: node.role,
      depends_on: node.depends_on,
      ok: true,
      error: null,
      content,
      ms,
      tools,
      truncated: false,
      warnings: [],
      reused: true,
      kind: node.kind || null,
      model: null,
      providerId: null,
      op: node.opType,
      ...(fullOutputPath ? { fullOutputPath } : {}),
      ...(node.program ? { source: 'program', verified: true, ...(node.tool ? { gate: node.tool } : {}) } : {}),
      ...(node.autoInserted ? { autoInserted: true } : {}),
    };
    if (node.kind === 'report') {
      // 复用也要重跑本次洞清单的 lint：不能靠旧 journal 把漏点的报告直接算交付。
      const holeList = collectHoles(results);
      result.holes = holeList.map((h) => h.id);
      result.reportWarnings = lintReport(content, { holes: holeList });
      result.reportLintOk = result.reportWarnings.length === 0;
      result.delivered = result.ok && result.reportLintOk;
    }
    if (node.programType === 'aggregate') {
      const parsed = parseAgentJson(content);
      if (!parsed?.error && isObj(parsed)) {
        result.groups = parsed.groups || [];
        result.top = parsed.top || [];
      }
    }
    if (node.programType === 'loop') {
      const parsed = parseAgentJson(content);
      if (!parsed?.error && isObj(parsed)) {
        result.rounds = parsed.rounds;
        result.matched = parsed.matched;
      }
    }
    if (node.programType === 'recurse') {
      const parsed = parseAgentJson(content);
      if (!parsed?.error && isObj(parsed)) Object.assign(result, parsed);
    }
    results.set(node.id, result);
    executionOrder.push(node.id);
    if (node.kind === 'verify') ingestVerify(node, result, content);
    if (node.kind === 'report' && result.delivered) delivered.push(node.id);
    notify(true);
    return result;
  };

  const recordNode = (node, result, startedAtMs) => {
    if (!journal || !dir || finalized) return;
    const status = result.ok ? 'success' : 'failed';
    recordStep(journal, node, {
      hash: stepHash(goalText, node),
      status,
      content: String(result.content || ''),
      error: result.error || null,
      errorCode: result.errorCode || null,
      ms: result.ms || 0,
      tools: result.tools || 0,
      startedAt: startedAtMs,
      finishedAt: Date.now(),
      depends_on: node.depends_on,
    });
    queueJournalSave();
  };

  // 运行期降级：某个节点/扇出出错时记成「洞」（failed + hole），让 run 继续跑完其余节点。
  // 之前的行为是 throw abortScript → 整条 run 立刻结束，用户只看到一句错误、前面的结果全白跑。
  // 洞会被 collectHoles 收进 report prompt，报告闸要求在 ## Not covered 点名，不会静默跳过。
  const degradeToHole = (node, { error, errorCode = 'STEP_FAIL', phaseIds = null } = {}) => {
    const id = String(node?.id || '').trim();
    if (!id) return null;
    const message = String(error || t('节点执行失败'));
    const known = allNodes.find((x) => x.id === id);
    if (!known) {
      // 容器（fanout/if）本身不是节点：补一条可见的失败条目，快照/报告里才看得到
      allNodes.push({
        id,
        name: node?.name || id,
        role: node?.role || '',
        prompt: '',
        depends_on: Array.isArray(node?.depends_on) ? node.depends_on.slice() : [],
        program: true, // 引擎降级：不再交给模型判定
        opType: node?.opType || node?.kind || null,
        programType: node?.programType || null,
      });
    }
    const startedAtMs = Date.now();
    const result = {
      id,
      name: (known || node)?.name || id,
      role: (known || node)?.role || '',
      depends_on: Array.isArray(node?.depends_on) ? node.depends_on.slice() : [],
      ok: false,
      error: message,
      errorCode,
      content: '',
      ms: 0,
      tools: 0,
      toolCount: 0,
      truncated: false,
      warnings: [message],
      reused: false,
      kind: (known || node)?.kind || null,
      model: null,
      providerId: null,
      op: (known || node)?.opType || node?.opType || null,
      hole: true,
      degraded: true, // 引擎侧降级（不是模型失败）：UI 可据此区分
    };
    results.set(id, result);
    if (!executionOrder.includes(id)) executionOrder.push(id);
    setState(id, {
      status: 'failed',
      reused: false,
      startedAt: startedAtMs,
      ms: 0,
      error: message,
      errorCode,
      tools: 0,
      toolCount: 0,
      warnings: [message],
      hole: true,
      degraded: true,
    });
    if (Array.isArray(phaseIds) && !phaseIds.includes(id)) phaseIds.push(id);
    if (!runtimeHoleWarnings.includes(message)) runtimeHoleWarnings.push(message);
    try { recordNode(known || node, result, startedAtMs); } catch { /* journal 记录失败不影响继续跑 */ }
    notify(true);
    return result;
  };

  const knownNode = (node) => {
    if (!allNodes.some((x) => x.id === node.id)) allNodes.push(node);
    return node;
  };

  const { runProgramNode, runItem } = createFlowExecutors({
    ctl,
    isStopped: () => stopped,
    markStopped: () => { stopped = true; },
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
    executeNode: (node, opts) => executeNode(node, opts),
  });

  const executeNode = async (node, { vars = {}, phaseIds = [], deferOrder = false } = {}) => {
    if (ctl.aborted) {
      stopped = true;
      return null;
    }
    const reused = tryReuse(node);
    if (reused) return restoreNode(node, reused);
    await waitIfPaused();
    if (ctl.aborted) {
      stopped = true;
      return null;
    }
    // 自动补验：没有结构化 claim 时，只要上游还有非空正文就必须跑盲验红队；
    // 只有「上游全空 + 无 claims」才允许跳过（不浪费一次调用）。
    if (node.autoInserted && String(node.kind || '').toLowerCase() === 'verify') {
      const sourceIds = resolveRefs(node.depends_on);
      const upstream = sourceIds.map((id) => results.get(id)).filter(Boolean);
      const claims = collectClaims(upstream);
      const swarmAware = sourceIds.some((id) => /#\d+$/.test(id) || /\.d\d+\.i\d+\./.test(id));
      // 旧式 step 虽然没走 verify，但产出了 findings：也要进 claim 池，让报告闸按「未复核」处理
      if (claims.length && !swarmAware) mergeClaims(claims);
      const hasUpstreamText = upstream.some((r) => String(r.content || '').trim() && !r.salvaged);
      if (!claims.length && !hasUpstreamText) {
        setState(node.id, { status: 'success', reused: false, skipped: true, startedAt: null, ms: 0, error: null, tools: 0 });
        notify(true);
        return { id: node.id, ok: true, skipped: true };
      }
    }

    const startedAtMs = Date.now();
    setState(node.id, { status: 'running', reused: false, startedAt: startedAtMs, ms: null, error: null, tools: 0 });
    notify(true);

    let out;
    let built = null;
    if (node.program) {
      try {
        if (node.programType === 'gate') {
          out = await gate(node.tool, node.args || {}, { projectPath });
        } else {
          out = await runProgramNode(node, { phaseIds, vars });
        }
      } catch (e) {
        if (e?.scriptAbort) throw e;
        out = { error: e?.message || t('程序节点执行失败') };
      }
    } else {
      built = buildScriptPrompt(node, vars);
      if (typeof callStep !== 'function') {
        out = { error: t('当前通道不支持子代理调用') };
      } else {
        try {
          out = await callStep({
            id: node.id,
            name: node.name,
            role: node.role,
            prompt: built.prompt,
            depends_on: built.dependsOn || node.depends_on,
            runId: effectiveRunId, // 子代理 transcript 按 run 落盘
            // 盲验节点默认 60 分钟硬截止（可配）；其余节点 budget=null → 不设墙钟
            budget: node.kind === 'verify' ? { maxStepMs: verifyCapMs } : null,
            kind: node.kind || null,
            model: null,
            providerId: null,
            blind: node.kind === 'verify' ? true : null,
          });
        } catch (e) {
          out = { error: e?.message || t('子代理调用失败') };
        }
      }
    }

    // over 引用节点的输出形状不对（交的是人话）→ 给一次「只输出 JSON 数组」的纠正重试。
    // 仍然不对时不动 content：下游 resolveOverList 会先尝试文本提取，再不行才降级成洞。
    if (!node.program && overRefIds.has(node.id) && typeof callStep === 'function') {
      const first = String(out?.content || '').trim();
      if (first && !isStrictOverArray(first)) {
        try {
          const retry = await callStep({
            id: node.id,
            name: node.name,
            role: node.role,
            prompt: `${built.prompt}

【上一次输出不合格】你的正文不是 JSON 字符串数组，下游无法扇出。现在只输出一个 JSON 字符串数组，不要任何解释或标题。`,
            depends_on: built.dependsOn || node.depends_on,
            runId: effectiveRunId,
            budget: null,
            kind: node.kind || null,
            model: null,
            providerId: null,
            blind: node.kind === 'verify' ? true : null,
          });
          const retryText = String(retry?.content || '').trim();
          if (isStrictOverArray(retryText)) {
            overWarnings.push(t('{id}：首次输出不是 JSON 数组，已用一次纠正重试拿到列表（{n} 项）', { id: node.id, n: retryText ? (JSON.parse(retryText).length || 0) : 0 }));
            out = {
              ...retry,
              toolCount: (Number(out?.toolCount) || 0) + (Number(retry?.toolCount) || 0),
              warnings: [
                ...(Array.isArray(out?.warnings) ? out.warnings : []),
                t('{id}：首次输出不是 JSON 数组，已用一次纠正重试拿到列表', { id: node.id }),
              ],
            };
          }
        } catch (e) {
          out = { ...(out || {}), warnings: [...(Array.isArray(out?.warnings) ? out.warnings : []), t('{id}：JSON 数组纠正重试失败（{error}）', { id: node.id, error: e?.message || e })] };
        }
      }
    }

    const rawContent = node.program
      ? (typeof out === 'string' ? out : JSON.stringify(out ?? null))
      : String(out?.content || '').trim();
    let content = String(rawContent || '').trim();
    const originalEmpty = !content;
    const ms = Date.now() - startedAtMs;
    const toolCountKnown = typeof out?.toolCount === 'number' && Number.isFinite(out.toolCount);
    const toolCount = toolCountKnown ? Math.max(0, Math.trunc(out.toolCount)) : 0;
    const warnings = Array.isArray(out?.warnings) ? out.warnings.map(String) : [];
    const truncated = !!out?.truncated;
    const aborted = !node.program && (!!out?.cancelled || !!out?.interrupted || String(out?.errorCode || '').trim() === 'INTERRUPTED');
    let salvaged = false;
    let salvageReason = null;
    // 失败节点不能只剩一个 error：中断/空回复用 transcript 做确定性 salvage（不调模型）。
    if (!node.program && (!content || isSalvageText(content) || out?.salvaged)) {
      const alreadySalvaged = isSalvageText(content);
      if (!alreadySalvaged) {
        content = salvageSubagentContent({
          transcript: out?.transcript,
          toolCount,
          reason: aborted ? 'aborted' : 'empty',
          partialContent: content,
          error: out?.error || '',
        });
      }
      salvaged = true;
      salvageReason = aborted ? 'aborted' : 'empty';
    }
    let ok;
    let error;
    let requiresTools = false;
    if (node.program) {
      ok = !out?.error && !!content;
      error = out?.error || (content ? null : t('程序节点没有返回结果'));
    } else {
      requiresTools = needsEvidence({
        kind: node.kind || null,
        name: node.name,
        // 展示名是引擎生成的职位名：取证判定只认模型原始 name（空串=没给）
        ...(Object.prototype.hasOwnProperty.call(node, 'originalName') ? { originalName: node.originalName } : {}),
        role: node.role,
        prompt: node.template || node.prompt,
      });
      const judged = judgeSubagentOutcome({
        kind: node.kind,
        content,
        toolCount,
        toolCountKnown,
        truncated,
        requiresTools,
      });
      // 中断/空回复即使 salvage 出了正文，也必须失败（ok 不能翻绿）
      ok = !out?.error && !originalEmpty && judged.ok && !aborted;
      error = out?.error || judged.error || (originalEmpty ? t('子代理没有返回内容') : null);
      if (aborted) error = out?.error || t('子代理被中断');
    }
    // 结构化错误码：只在失败节点上产出（成功节点为 null），随快照/结果行/报告透传给 UI 与主 agent
    const errorCode = ok ? null : (
      aborted
        ? 'INTERRUPTED'
        : (String(out?.errorCode || '').trim() || deriveNodeErrorCode({
          program: !!node.program,
          errorText: out?.error || '',
          // 用原始正文判定：salvage 正文不能让 EMPTY_CONTENT 变成 STEP_FAIL
          content: rawContent,
          toolCount,
          toolCountKnown,
          truncated,
          requiresTools,
        }))
    );
    // 完整正文先落盘（dir = workflow-runs 根；拿不到 runId/写盘失败静默跳过），
    // 内存只留 MAX_STORED_CONTENT 字并带截断标记；下游按 fullOutputPath 读全文。
    const fullOutputPath = await writeNodeOutput(dir, effectiveRunId, node.id, content);
    const storedContent = clipStoredContent(content);

    setState(node.id, {
      status: ok ? 'success' : 'failed',
      reused: false,
      startedAt: startedAtMs,
      ms,
      error,
      errorCode,
      tools: toolCount,
      toolCount,
      finishReason: out?.finishReason || null,
      roundsUsed: Number.isFinite(out?.roundsUsed) ? out.roundsUsed : null,
      truncated,
      warnings,
      ...(salvaged ? { salvaged: true, salvageReason } : {}),
      ...(ok ? {} : { hole: true }),
    });

    const result = {
      id: node.id,
      name: node.name,
      role: node.role,
      depends_on: node.depends_on,
      ok,
      error,
      errorCode,
      content: storedContent,
      ms,
      tools: toolCount,
      toolCount,
      finishReason: out?.finishReason || null,
      roundsUsed: Number.isFinite(out?.roundsUsed) ? out.roundsUsed : null,
      truncated: !!out?.truncated,
      warnings,
      reused: false,
      kind: node.kind || null,
      model: String(out?.model || '') || null,
      providerId: String(out?.providerId || '') || null,
      op: node.opType,
      ...(fullOutputPath ? { fullOutputPath } : {}),
      ...(salvaged ? { salvaged: true, salvageReason } : {}),
      ...(ok ? {} : { hole: true }),
      ...(node.program ? { source: 'program', verified: true, ...(node.tool ? { gate: node.tool } : {}) } : {}),
      ...(node.autoInserted ? { autoInserted: true } : {}),
    };
    if (node.programType === 'aggregate' && isObj(out)) {
      result.groups = out.groups || [];
      result.top = out.top || [];
      result.total = Number(out.total) || 0;
    }
    if (node.programType === 'loop' && isObj(out)) {
      result.rounds = out.rounds;
      result.matched = !!out.matched;
    }
    if (node.programType === 'recurse' && isObj(out)) {
      result.branches = out.branches;
      result.stopWhenMatched = out.stopWhenMatched;
      result.depthLimited = out.depthLimited;
    }
    if (node.kind === 'report') {
      const holeList = collectHoles(results);
      result.holes = holeList.map((h) => h.id);
      result.reportWarnings = lintReport(content, { holes: holeList });
      result.reportLintOk = result.reportWarnings.length === 0;
      // 报告正文即使 lint 不通过也保留（始终可读）；但 lint 失败不算交付成功。
      result.delivered = ok && result.reportLintOk;
    }
    if (node.kind === 'verify' && ok) ingestVerify(node, result, content, built?.claims);
    results.set(node.id, result);
    if (!deferOrder) executionOrder.push(node.id);
    if (node.kind === 'report' && result.delivered) delivered.push(node.id);
    recordNode(node, result, startedAtMs);
    notify(true);
    return result;
  };

  let fatal = null;
  notify(true);
  // 顶层一项（节点 / 扇出 / 分支）跑完整：失败降级为洞，不拖垮整条 run
  const runTopItem = async (item) => {
    const phaseIds = [];
    phases.push(phaseIds);
    try {
      await runItem(item, phaseIds, {});
    } catch (e) {
      // 与顺序模式一致：运行期错误一律降级为洞，其他分支照常跑
      const target = item.kind === 'node' ? item.node : item;
      degradeToHole(target, { error: e?.message || t('节点执行失败'), errorCode: 'STEP_FAIL', phaseIds });
    }
    if (!phaseIds.length) {
      const at = phases.indexOf(phaseIds);
      if (at >= 0) phases.splice(at, 1);
    }
  };
  // dag 模式：每个顶层项等它依赖的项跑完就开跑。依赖 = 编译期给的（depends_on / over / from / when 引用）
  // ∪ 节点自身 depends_on（含引擎自动补的复核 / 报告依赖）；引擎自动插入的项没有编译期依赖，等它前面所有项。
  const topIdOf = (item) => (item.kind === 'node' ? item.node.id : item.id);
  const runDagTop = async (items) => {
    const ids = items.map(topIdOf);
    const owner = (ref) => {
      const r = String(ref || '');
      const i = ids.findIndex((id) => r === id || r.startsWith(id + '#') || r.startsWith(id + '.'));
      return i;
    };
    const done = [];
    items.forEach((item, i) => {
      const deps = new Set();
      const given = dag.deps && Object.prototype.hasOwnProperty.call(dag.deps, ids[i]) ? dag.deps[ids[i]] : null;
      if (!given) { for (let k = 0; k < i; k++) deps.add(k); }
      else for (const d of given) { const k = owner(d); if (k >= 0 && k < i) deps.add(k); }
      if (item.kind === 'node') for (const d of item.node.depends_on || []) { const k = owner(d); if (k >= 0 && k < i) deps.add(k); }
      done[i] = Promise.all([...deps].map((k) => done[k])).then(async () => {
        if (stopped || ctl.aborted) { stopped = true; return; }
        await runTopItem(item);
      });
    });
    await Promise.all(done);
  };
  try {
    if (dag) await runDagTop(norm.items);
    else for (const item of norm.items) {
      if (ctl.aborted) {
        stopped = true;
        break;
      }
      const phaseIds = [];
      phases.push(phaseIds);
      try {
        await runItem(item, phaseIds, {});
      } catch (e) {
        // 结构性校验（未知 op / 缺 id / 终局缺失 / 字面列表超限）在 normalizeScript 阶段已拦；
        // 跑到这里的错误都是「运行期」的（上游数据形状不对、动态递归体、节点上限…），
        // 一律降级为洞并继续跑后面的 op —— 一条分支出问题不该让整条 run 白跑。
        const target = item.kind === 'node' ? item.node : item;
        degradeToHole(target, {
          error: e?.message || t('节点执行失败'),
          errorCode: 'STEP_FAIL',
          phaseIds,
        });
      }
      if (!phaseIds.length) phases.pop(); // 自动补验被跳过时不留下空阶段
      if (stopped) break;
    }
  } catch (e) {
    fatal = e?.scriptAbort ? String(e.message || e) : t('脚本执行失败：{message}', { message: e?.message || e });
    if (ctl.aborted) stopped = true;
  }
  // 用户点了停止就算「已停止」：即使中断发生在单个节点跑到一半（那一步会记 failed/已中断）
  if (ctl.aborted) stopped = true;

  // journal 收尾：即使后面有节点失败/脚本中止，已写记录的 report 也保留
  const finishedAt = Date.now();
  if (journal && dir) {
    finalized = true;
    journal.finishedAt = finishedAt;
    journal.stopped = !!stopped;
    await saveChain;
  }

  const linted = lintClaims(claimsStore);
  const adversarialGate = applyAdversarialGate({
    claims: linted.claims,
    results: executionOrder.map((id) => results.get(id)).filter(Boolean),
    verifySteps: allNodes.filter((node) => String(node.kind || '').toLowerCase() === 'verify'),
  });
  claimsStore.length = 0;
  claimsStore.push(...adversarialGate.claims);
  const claimWarnings = linted.warnings;
  const warnings = [...truncationWarnings, ...overWarnings, ...runtimeHoleWarnings, ...claimWarnings, ...adversarialGate.warnings];
  let claimsFile = null;
  if (dir && claimsStore.length) {
    try {
      await fs.mkdir(dir, { recursive: true });
      const target = path.join(dir, `${effectiveRunId}.claims.jsonl`);
      await fs.writeFile(target, claimsToJsonl(claimsStore), 'utf8');
      claimsFile = target;
    } catch (e) {
      warnJournal(e);
    }
  }

  notify(false);
  if (fatal) {
    return { error: fatal, runId: effectiveRunId, goal: goalText, stopped, warnings, fanoutTruncations: fanoutTruncationsOut() };
  }

  const ordered = executionOrder.map((id) => results.get(id)).filter(Boolean);
  for (const row of ordered) {
    if (String(row?.kind || row?.op || '').toLowerCase() !== 'report' || !row.ok || !row.content) continue;
    row.content = appendAdversarialReportNote(row.content, adversarialGate.unreviewed);
  }
  return {
    runId: effectiveRunId,
    goal: goalText,
    script: true,
    mode: 'script',
    modeReason,
    steps: allNodes.map((node) => ({
      id: node.id,
      name: node.name,
      role: node.role,
      depends_on: node.depends_on,
      op: node.opType,
      ...(node.kind ? { kind: node.kind } : {}),
      ...(node.program ? { source: 'program' } : {}),
      ...(node.autoInserted ? { autoInserted: true, ...(node.fromRefs ? { from: node.fromRefs.slice() } : {}) } : {}),
    })),
    results: ordered,
    ok: ordered.every((r) => r.ok),
    stopped,
    ms: Date.now() - startedAt,
    phases: phases.map((phase) => phase.slice()),
    claims: claimsStore.map((c) => ({ ...c, verdicts: [...(c.verdicts || [])] })),
    claimWarnings,
    warnings,
    fanoutTruncations: fanoutTruncationsOut(),
    claimsFile,
    delivered: delivered.slice(),
    summary: ordered.map((r) => {
      if (r.ok) return t('{id} {name}: 完成', { id: r.id, name: r.name });
      // 失败行带结构化错误码 + 一句人话（HTTP 429 · 网关限流…）；旧结果没有 errorCode 时回落到原始 error
      return r.errorCode
        ? t('{id} {name}: 失败（{code} · {label}）', { id: r.id, name: r.name, code: r.errorCode, label: errorCodeLabel(r.errorCode) })
        : t('{id} {name}: 失败（{error}）', { id: r.id, name: r.name, error: r.error });
    }).join('\n'),
  };
}
