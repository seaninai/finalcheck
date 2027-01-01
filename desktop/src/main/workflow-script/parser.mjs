// 受限脚本 DSL 解析器与静态校验器：展开 step / fanout / if / gate / verify / report / loop / recurse / aggregate。
// 零环子模块：只依赖 i18n、workflow-script-consts 与 ./nodes.mjs，不 import workflow.mjs 或 workflow-script.mjs。
import { t } from '../../renderer/i18n/core.mjs';
import {
  AGGREGATE_KEYS,
  GATE_TOOL_NAMES,
  ID_RE,
  MAX_PROMPT_CHARS,
  OP_KINDS,
  SCRIPT_AGGREGATE_BY,
  SCRIPT_AGGREGATE_TOP_DEFAULT,
  SCRIPT_AGGREGATE_TOP_MAX,
  SCRIPT_GATE_TOOLS,
  SCRIPT_LOOP_MAX_ROUNDS,
  SCRIPT_MAX_DEPTH,
  SCRIPT_MAX_FANOUT,
  SCRIPT_MAX_IF_FANOUT_DEPTH,
  SCRIPT_MAX_NODES,
  SCRIPT_OPS,
  SCRIPT_RECURSE_MAX_DEPTH,
  VAR_RE,
  isObj,
  text,
} from '../workflow-script-consts.mjs';
import {
  makeFanoutChild,
  makeFanoutTruncation,
  makeProgramNode,
  makeSimpleNode,
  parseFanoutLimit,
  scriptNodeTitle,
} from './nodes.mjs';

function refArray(value, field, opId) {
  if (typeof value === 'string' && value.trim()) return { refs: [value.trim()] };
  if (Array.isArray(value) && value.length) {
    const refs = [];
    for (const item of value) {
      if (typeof item !== 'string' || !item.trim()) {
        return { error: t('{opId} 的 {field} 必须是字符串或非空字符串数组', { opId, field }) };
      }
      refs.push(item.trim());
    }
    return { refs };
  }
  return { error: t('{opId} 缺少 {field}（上游节点引用）', { opId, field }) };
}

function validateWhen(value, label) {
  if (!isObj(value)) return { error: t('{label} 必须是对象', { label }) };
  const ref = text(value.ref);
  if (!ref) return { error: t('{label}.ref 不能为空', { label }) };
  if (!isObj(value.test)) return { error: t('{label}.test 必须是对象', { label }) };
  const keys = Object.keys(value.test);
  if (!keys.length) return { error: t('{label}.test 至少要有 contains / equals / notEmpty 之一', { label }) };
  for (const key of keys) {
    if (!['contains', 'equals', 'notEmpty'].includes(key)) return { error: t('{label}.test 含未知字段：{key}', { label, key }) };
    const item = value.test[key];
    if (key === 'notEmpty') {
      if (typeof item !== 'boolean') return { error: t('{label}.test.notEmpty 必须是布尔值', { label }) };
    } else if (!['string', 'number', 'boolean'].includes(typeof item)) {
      return { error: t('{label}.test.{key} 必须是字符串/数字/布尔值', { label, key }) };
    }
  }
  return { when: { ref, test: { ...value.test } } };
}

function knownRef(ref, ctx) {
  if (ctx.scope.has(ref)) return true;
  if (ctx.aliases.has(ref)) return true;
  if (ctx.bodyAliases && ctx.bodyAliases.has(ref)) return true;
  const sharp = String(ref).match(/^(.+)#\d+$/);
  if (sharp && ctx.fanoutBases.has(sharp[1])) return true;
  return false;
}

function checkRefs(refs, ctx, opId, field) {
  for (const ref of refs) {
    if (!knownRef(ref, ctx)) return t('{opId} 的 {field} 指向不存在的节点：{ref}', { opId, field, ref });
  }
  return null;
}

function mapWalkRef(ref, ctx) {
  if (ctx.forceDerived && ctx.bodyAliases && ctx.bodyAliases.has(ref)) return ctx.bodyAliases.get(ref);
  return ref;
}

function noteExternalRefs(refs, ctx) {
  if (!ctx.containerDeps) return;
  for (const ref of Array.isArray(refs) ? refs : [refs]) {
    if (ctx.bodyAliases && ctx.bodyAliases.has(ref)) continue;
    if (ctx.bodyNodeIds && ctx.bodyNodeIds.has(ref)) continue;
    ctx.containerDeps.add(ref);
  }
}

function claimNodeId(ctx, id) {
  if (ctx.allIds.has(id)) return t('节点 id 重复：{id}', { id });
  ctx.allIds.add(id);
  return null;
}

function claimResultId(ctx, id, opId) {
  if (!ctx.forceDerived && id === opId) return null; // 顶层 id 已在 walkOps 入口登记
  return claimNodeId(ctx, id);
}

function countNode(ctx) {
  ctx.nodesCounted.n += 1;
  if (ctx.nodesCounted.n > SCRIPT_MAX_NODES) {
    return t('脚本节点最多 {max} 个（当前 {n}）', { max: SCRIPT_MAX_NODES, n: ctx.nodesCounted.n });
  }
  return null;
}

function setBodyAlias(ctx, opId, nodeId) {
  if (!ctx.forceDerived) return null;
  if (ctx.bodyAliases.has(opId)) return t('循环/递归 body 内 op id 重复：{opId}', { opId });
  ctx.bodyAliases.set(opId, nodeId);
  ctx.bodyNodeIds.add(nodeId);
  return null;
}

export function walkOps(ops, ctx, outItems, outNodes) {
  if (!Array.isArray(ops)) return t('{label} 必须是 op 数组', { label: ctx.label });
  for (let i = 0; i < ops.length; i += 1) {
    const raw = ops[i];
    if (!isObj(raw)) return t('{label}[{i}] 必须是对象', { label: ctx.label, i });
    const op = text(raw.op);
    if (!OP_KINDS.has(op)) {
      return t('未知脚本 op：{op}（只支持 {kinds}）', { op: op || t('(空)'), kinds: SCRIPT_OPS.join('/') });
    }
    const opId = text(raw.id);
    if (!opId) return t('{label}[{i}] 缺少 id', { label: ctx.label, i });
    if (!ID_RE.test(opId)) return t('脚本 id 非法（只允许字母数字-_，最长 32）：{opId}', { opId });
    if (ctx.forceDerived) {
      if (ctx.bodyAliases.has(opId)) return t('循环/递归 body 内 op id 重复：{opId}', { opId });
    } else {
      if (ctx.allIds.has(opId)) return t('脚本 id 重复：{opId}', { opId });
      ctx.allIds.add(opId);
    }
    // 分支/循环体节点 id 按规格派生；顶层节点用显式 id
    const baseId = ctx.topLevel && !ctx.forceDerived ? opId : `${ctx.prefix}.${i}`;
    // 展示名：模型给了像样的职位名就用；否则按 op + 关键词生成职位名（旧行为是「步骤/验证/汇总 <id>」）
    const name = scriptNodeTitle(op, {
      name: text(raw.name) || (isObj(raw.step) ? text(raw.step.name) : ''),
      prompt: text(raw.prompt) || (isObj(raw.step) ? text(raw.step.prompt) : ''),
      role: text(raw.role) || (isObj(raw.step) ? text(raw.step.role) : ''),
    });
    const role = text(raw.role);

    if (op === 'step') {
      const prompt = text(raw.prompt);
      if (!prompt) return t('节点 {id} 缺少 prompt', { id: baseId });
      if (prompt.length > MAX_PROMPT_CHARS) return t('节点 {id} 的 prompt 过长（>{max} 字符）', { id: baseId, max: MAX_PROMPT_CHARS });
      if (raw.depends_on !== undefined && raw.depends_on !== null && !Array.isArray(raw.depends_on)) {
        return t('节点 {id} 的 depends_on 必须是数组', { id: baseId });
      }
      const originalDeps = Array.isArray(raw.depends_on) ? raw.depends_on.map((d) => text(d)).filter(Boolean) : [];
      const refError = checkRefs(originalDeps, ctx, baseId, 'depends_on');
      if (refError) return refError;
      noteExternalRefs(originalDeps, ctx);
      const dependsOn = originalDeps.map((d) => mapWalkRef(d, ctx));
      if (dependsOn.includes(baseId)) return t('节点 {id} 不能依赖自己', { id: baseId });
      const node = makeSimpleNode({
        id: baseId, name, role, prompt, depends_on: dependsOn, opType: 'step', rawOp: raw,
        originalName: text(raw.name),
      });
      const claimError = claimResultId(ctx, baseId, opId);
      if (claimError) return claimError;
      const countError = countNode(ctx);
      if (countError) return countError;
      const aliasError = setBodyAlias(ctx, opId, baseId);
      if (aliasError) return aliasError;
      outNodes.push(node);
      outItems.push({ kind: 'node', node });
      ctx.scope.add(baseId);
      continue;
    }

    if (op === 'fanout') {
      const over = raw.over;
      const limitSpec = parseFanoutLimit(raw, baseId);
      if (limitSpec.error) return limitSpec.error;
      const limit = limitSpec.limit;
      let overItems = null;
      let originalOverRef = null;
      let truncation = null;
      if (Array.isArray(over)) {
        if (over.length > SCRIPT_MAX_FANOUT) {
          return t('fanout {id} 的 over 最多 {max} 项（当前 {n}）', { id: baseId, max: SCRIPT_MAX_FANOUT, n: over.length });
        }
        for (const entry of over) {
          if (typeof entry !== 'string') return t('fanout {id} 的 over 里每项必须是字符串', { id: baseId });
        }
        overItems = over.map((entry) => String(entry));
        // 字面列表在静态展开阶段就截断：节点数、阶段轨道、实际调用都以 limit 为准。
        const kept = Math.min(limit, overItems.length);
        if (overItems.length > kept) {
          truncation = makeFanoutTruncation({ id: baseId, total: overItems.length, limit: kept, skippedItems: overItems.slice(kept) });
          overItems = overItems.slice(0, kept);
        }
      } else if (typeof over === 'string' && over.trim()) {
        originalOverRef = over.trim();
        if (!originalOverRef.startsWith('${') && !knownRef(originalOverRef, ctx)) {
          return t('fanout {id} 的 over 指向不存在的节点：{ref}', { id: baseId, ref: originalOverRef });
        }
      } else if (isObj(over) && typeof over.ref === 'string' && over.ref.trim()) {
        originalOverRef = over.ref.trim();
        if (!knownRef(originalOverRef, ctx)) return t('fanout {id} 的 over 指向不存在的节点：{ref}', { id: baseId, ref: originalOverRef });
      } else {
        return t('fanout {id} 缺少 over（字符串数组或节点引用）', { id: baseId });
      }
      const asName = text(raw.as);
      if (!VAR_RE.test(asName)) return t('fanout {id} 的 as 非法（只允许字母数字_，且不能以数字开头）：{as}', { id: baseId, as: asName || t('(空)') });
      if (!isObj(raw.step)) return t('fanout {id} 缺少 step 对象', { id: baseId });
      const subPrompt = text(raw.step.prompt);
      if (!subPrompt) return t('fanout {id} 的子步骤缺少 prompt', { id: baseId });
      if (subPrompt.length > MAX_PROMPT_CHARS) return t('fanout {id} 的子步骤 prompt 过长（>{max} 字符）', { id: baseId, max: MAX_PROMPT_CHARS });
      if (ctx.depth > SCRIPT_MAX_IF_FANOUT_DEPTH) {
        return t('if 分支内套 fanout 最多 {max} 层（{id}）', { max: SCRIPT_MAX_IF_FANOUT_DEPTH, id: baseId });
      }
      const overRef = originalOverRef ? mapWalkRef(originalOverRef, ctx) : null;
      if (originalOverRef) noteExternalRefs([originalOverRef], ctx);
      const container = {
        kind: 'fanout',
        id: baseId,
        name: String(name).slice(0, 60),
        as: asName,
        overItems,
        overRef,
        limit,
        truncation,
        step: {
          name: text(raw.step.name).slice(0, 60),
          role: text(raw.step.role).slice(0, 80),
          prompt: subPrompt,
        },
        children: [],
      };
      const claimError = claimResultId(ctx, baseId, opId);
      if (claimError) return claimError;
      if (overItems) {
        for (let j = 0; j < overItems.length; j += 1) {
          const child = makeFanoutChild(container, overItems[j], j);
          const childClaim = claimNodeId(ctx, child.id);
          if (childClaim) return childClaim;
          const childCount = countNode(ctx);
          if (childCount) return childCount;
          if (ctx.forceDerived) ctx.bodyNodeIds.add(child.id);
          container.children.push(child);
          outNodes.push(child);
          ctx.scope.add(child.id);
        }
      }
      const aliasError = setBodyAlias(ctx, opId, baseId);
      if (aliasError) return aliasError;
      ctx.fanoutBases.add(baseId);
      ctx.aliases.add(baseId);
      ctx.scope.add(baseId);
      outItems.push(container);
      continue;
    }

    if (op === 'if') {
      const validated = validateWhen(raw.when, t('if {opId} 的 when', { opId }));
      if (validated.error) return validated.error;
      const originalRef = validated.when.ref;
      if (!knownRef(originalRef, ctx)) return t('if {opId} 的 when.ref 指向不存在的节点：{ref}', { opId, ref: originalRef });
      noteExternalRefs([originalRef], ctx);
      if (!Array.isArray(raw.then) || raw.then.length === 0) return t('if {opId} 的 then 必须是非空 op 数组', { opId });
      if (raw.else !== undefined && raw.else !== null && !Array.isArray(raw.else)) return t('if {opId} 的 else 必须是 op 数组', { opId });
      if (ctx.depth + 1 > SCRIPT_MAX_DEPTH) return t('if 嵌套超过 {max} 层（{id}）', { max: SCRIPT_MAX_DEPTH, id: opId });
      // 普通 if 分支沿用显式 ifId；循环/递归 body 里的 if 用派生 id 以隔离每一轮
      const containerId = ctx.forceDerived ? baseId : opId;
      if (ctx.forceDerived) {
        const claimError = claimNodeId(ctx, containerId);
        if (claimError) return claimError;
      }
      const container = {
        kind: 'if',
        id: containerId,
        name: String(name).slice(0, 60),
        when: { ref: mapWalkRef(originalRef, ctx), test: { ...validated.when.test } },
        then: [],
        else: [],
      };
      const thenCtx = {
        ...ctx,
        topLevel: false,
        prefix: `${containerId}.then`,
        depth: ctx.depth + 1,
        label: `${containerId}.then`,
        scope: new Set(ctx.scope),
      };
      const thenError = walkOps(raw.then, thenCtx, container.then, outNodes);
      if (thenError) return thenError;
      if (Array.isArray(raw.else)) {
        const elseCtx = {
          ...ctx,
          topLevel: false,
          prefix: `${containerId}.else`,
          depth: ctx.depth + 1,
          label: `${containerId}.else`,
          scope: new Set(ctx.scope),
        };
        const elseError = walkOps(raw.else, elseCtx, container.else, outNodes);
        if (elseError) return elseError;
      }
      const aliasError = setBodyAlias(ctx, opId, containerId);
      if (aliasError) return aliasError;
      ctx.aliases.add(containerId);
      ctx.scope.add(containerId);
      if (ctx.forceDerived) ctx.bodyNodeIds.add(containerId);
      outItems.push(container);
      continue;
    }

    if (op === 'gate') {
      const tool = text(raw.tool);
      if (!GATE_TOOL_NAMES.has(tool)) {
        return t('gate {id} 的 tool 不支持：{tool}（只支持 {tools}）', { id: baseId, tool: tool || t('(空)'), tools: SCRIPT_GATE_TOOLS.join('/') });
      }
      let args = {};
      if (raw.args !== undefined && raw.args !== null) {
        if (!isObj(raw.args)) return t('gate {id} 的 args 必须是对象', { id: baseId });
        args = { ...raw.args };
      }
      const serialized = JSON.stringify(args).slice(0, MAX_PROMPT_CHARS);
      const node = makeSimpleNode({
        id: baseId, name, role: role || '程序检查', prompt: serialized, depends_on: [], opType: 'gate',
        extra: { program: true, programType: 'gate', tool, args }, rawOp: raw,
      });
      const claimError = claimResultId(ctx, baseId, opId);
      if (claimError) return claimError;
      const countError = countNode(ctx);
      if (countError) return countError;
      const aliasError = setBodyAlias(ctx, opId, baseId);
      if (aliasError) return aliasError;
      outNodes.push(node);
      outItems.push({ kind: 'node', node });
      ctx.scope.add(baseId);
      continue;
    }

    if (op === 'verify') {
      const from = refArray(raw.from, 'from', baseId);
      if (from.error) return from.error;
      const refError = checkRefs(from.refs, ctx, baseId, 'from');
      if (refError) return refError;
      noteExternalRefs(from.refs, ctx);
      const dependsOn = from.refs.map((d) => mapWalkRef(d, ctx));
      const node = makeSimpleNode({
        id: baseId,
        name,
        role,
        prompt: text(raw.prompt) || `独立验证 ${baseId}`,
        depends_on: dependsOn,
        kind: 'verify',
        opType: 'verify',
        extra: { blind: true },
        originalName: text(raw.name),
        rawOp: raw,
      });
      const claimError = claimResultId(ctx, baseId, opId);
      if (claimError) return claimError;
      const countError = countNode(ctx);
      if (countError) return countError;
      const aliasError = setBodyAlias(ctx, opId, baseId);
      if (aliasError) return aliasError;
      outNodes.push(node);
      outItems.push({ kind: 'node', node });
      ctx.scope.add(baseId);
      continue;
    }

    if (op === 'report') {
      const from = refArray(raw.from, 'from', baseId);
      if (from.error) return from.error;
      const refError = checkRefs(from.refs, ctx, baseId, 'from');
      if (refError) return refError;
      noteExternalRefs(from.refs, ctx);
      const dependsOn = from.refs.map((d) => mapWalkRef(d, ctx));
      const ask = text(raw.ask) || '把上游结果汇总成一份最终交付报告（结论 / 发现 / 未验证 / 未覆盖）。';
      if (ask.length > MAX_PROMPT_CHARS) return t('report {id} 的 ask 过长（>{max} 字符）', { id: baseId, max: MAX_PROMPT_CHARS });
      const node = makeSimpleNode({
        id: baseId,
        name,
        role,
        prompt: ask,
        depends_on: dependsOn,
        kind: 'report',
        opType: 'report',
        extra: { delivered: false },
        originalName: text(raw.name),
        rawOp: raw,
      });
      const claimError = claimResultId(ctx, baseId, opId);
      if (claimError) return claimError;
      const countError = countNode(ctx);
      if (countError) return countError;
      const aliasError = setBodyAlias(ctx, opId, baseId);
      if (aliasError) return aliasError;
      outNodes.push(node);
      outItems.push({ kind: 'node', node });
      ctx.scope.add(baseId);
      continue;
    }

    if (op === 'loop') {
      const maxRounds = Number(raw.maxRounds);
      if (!Number.isInteger(maxRounds) || maxRounds < 1 || maxRounds > SCRIPT_LOOP_MAX_ROUNDS) {
        return t('loop {id} 的 maxRounds 必须是 1..{max} 的整数', { id: baseId, max: SCRIPT_LOOP_MAX_ROUNDS });
      }
      if (!Array.isArray(raw.body) || raw.body.length === 0) return t('loop {id} 的 body 必须是非空 op 数组', { id: baseId });
      const until = validateWhen(raw.until, t('loop {id} 的 until', { id: baseId }));
      if (until.error) return until.error;
      if (ctx.depth + 1 > SCRIPT_MAX_DEPTH) return t('嵌套超过 {max} 层（{id}）', { max: SCRIPT_MAX_DEPTH, id: baseId });
      const claimError = claimResultId(ctx, baseId, opId);
      if (claimError) return claimError;
      const countError = countNode(ctx);
      if (countError) return countError;
      const containerDeps = new Set();
      const rounds = [];
      for (let round = 1; round <= maxRounds; round += 1) {
        const roundCtx = {
          ...ctx,
          topLevel: false,
          forceDerived: true,
          prefix: `${baseId}.r${round}`,
          depth: ctx.depth + 1,
          label: `${baseId}.r${round}`,
          scope: new Set(ctx.scope),
          bodyAliases: new Map(),
          bodyNodeIds: new Set(),
          containerDeps,
        };
        const roundItems = [];
        const roundError = walkOps(raw.body, roundCtx, roundItems, outNodes);
        if (roundError) return roundError;
        const untilRef = until.when.ref;
        if (!roundCtx.bodyAliases.has(untilRef) && !knownRef(untilRef, roundCtx)) {
          return t('loop {id} 的 until.ref 指向不存在的节点：{ref}', { id: baseId, ref: untilRef });
        }
        noteExternalRefs([untilRef], roundCtx);
        rounds.push({ round, items: roundItems, aliases: roundCtx.bodyAliases });
      }
      const node = makeProgramNode({
        id: baseId,
        name,
        role,
        depends_on: [...containerDeps],
        programType: 'loop',
        extra: { maxRounds, rounds, bodyOp: raw.body, until: until.when },
        rawOp: raw,
        prompt: JSON.stringify({ maxRounds, until: until.when }),
      });
      const aliasError = setBodyAlias(ctx, opId, baseId);
      if (aliasError) return aliasError;
      noteExternalRefs(node.depends_on, ctx);
      ctx.aliases.add(baseId);
      ctx.scope.add(baseId);
      outNodes.push(node);
      outItems.push({ kind: 'node', node });
      continue;
    }

    if (op === 'recurse') {
      const maxDepth = Number(raw.maxDepth);
      if (!Number.isInteger(maxDepth) || maxDepth < 1 || maxDepth > SCRIPT_RECURSE_MAX_DEPTH) {
        return t('recurse {id} 的 maxDepth 必须是 1..{max} 的整数', { id: baseId, max: SCRIPT_RECURSE_MAX_DEPTH });
      }
      if (!Array.isArray(raw.body) || raw.body.length === 0) return t('recurse {id} 的 body 必须是非空 op 数组', { id: baseId });
      const over = raw.over;
      let overItems = null;
      let originalOverRef = null;
      if (Array.isArray(over)) {
        for (const entry of over) {
          if (typeof entry !== 'string') return t('recurse {id} 的 over 里每项必须是字符串', { id: baseId });
        }
        overItems = over.map((entry) => String(entry));
      } else if (typeof over === 'string' && over.trim()) {
        originalOverRef = over.trim();
        if (!originalOverRef.startsWith('${') && !knownRef(originalOverRef, ctx)) {
          return t('recurse {id} 的 over 指向不存在的节点：{ref}', { id: baseId, ref: originalOverRef });
        }
      } else if (isObj(over) && typeof over.ref === 'string' && over.ref.trim()) {
        originalOverRef = over.ref.trim();
        if (!knownRef(originalOverRef, ctx)) return t('recurse {id} 的 over 指向不存在的节点：{ref}', { id: baseId, ref: originalOverRef });
      } else {
        return t('recurse {id} 缺少 over（字符串数组或节点引用）', { id: baseId });
      }
      const asName = text(raw.as);
      if (!VAR_RE.test(asName)) return t('recurse {id} 的 as 非法（只允许字母数字_，且不能以数字开头）：{as}', { id: baseId, as: asName || t('(空)') });
      if (ctx.depth + 1 > SCRIPT_MAX_DEPTH) return t('嵌套超过 {max} 层（{id}）', { max: SCRIPT_MAX_DEPTH, id: baseId });
      const claimError = claimResultId(ctx, baseId, opId);
      if (claimError) return claimError;
      const countError = countNode(ctx);
      if (countError) return countError;
      const containerDeps = new Set();
      if (originalOverRef) noteExternalRefs([originalOverRef], ctx);
      if (originalOverRef) containerDeps.add(mapWalkRef(originalOverRef, ctx));
      // 先用探针编译一遍 body：校验引用、收集外部依赖（节点不进全局列表）
      const probeCtx = {
        ...ctx,
        topLevel: false,
        forceDerived: true,
        prefix: `${baseId}.probe`,
        depth: ctx.depth + 1,
        label: `${baseId}.probe`,
        scope: new Set(ctx.scope),
        aliases: new Set(ctx.aliases),
        fanoutBases: new Set(ctx.fanoutBases),
        allIds: new Set(ctx.allIds),
        nodesCounted: { n: 0 },
        bodyAliases: new Map(),
        bodyNodeIds: new Set(),
        containerDeps,
      };
      const probeItems = [];
      const probeNodes = [];
      const probeError = walkOps(raw.body, probeCtx, probeItems, probeNodes);
      if (probeError) return probeError;
      let stopWhen = null;
      if (raw.stopWhen !== undefined && raw.stopWhen !== null) {
        const validatedStop = validateWhen(raw.stopWhen, t('recurse {id} 的 stopWhen', { id: baseId }));
        if (validatedStop.error) return validatedStop.error;
        const stopRef = validatedStop.when.ref;
        if (!probeCtx.bodyAliases.has(stopRef) && !knownRef(stopRef, probeCtx)) {
          return t('recurse {id} 的 stopWhen.ref 指向不存在的节点：{ref}', { id: baseId, ref: stopRef });
        }
        noteExternalRefs([stopRef], probeCtx);
        stopWhen = { ref: stopRef, test: { ...validatedStop.when.test } };
      }
      const level1 = [];
      if (overItems) {
        for (let index = 0; index < overItems.length; index += 1) {
          const branchCtx = {
            ...ctx,
            topLevel: false,
            forceDerived: true,
            prefix: `${baseId}.d1.i${index}`,
            depth: ctx.depth + 1,
            label: `${baseId}.d1.i${index}`,
            scope: new Set(ctx.scope),
            bodyAliases: new Map(),
            bodyNodeIds: new Set(),
            containerDeps,
          };
          const branchItems = [];
          const branchError = walkOps(raw.body, branchCtx, branchItems, outNodes);
          if (branchError) return branchError;
          level1.push({ item: overItems[index], index, items: branchItems, aliases: branchCtx.bodyAliases });
        }
      }
      const node = makeProgramNode({
        id: baseId,
        name,
        role,
        depends_on: [...containerDeps],
        programType: 'recurse',
        extra: {
          overItems,
          overRef: originalOverRef ? mapWalkRef(originalOverRef, ctx) : null,
          as: asName,
          maxDepth,
          stopWhen,
          bodyOp: raw.body,
          level1,
          baseDepth: ctx.depth + 1,
          outerScope: new Set(ctx.scope),
          outerAliases: new Set(ctx.aliases),
          outerFanoutBases: new Set(ctx.fanoutBases),
        },
        rawOp: raw,
        prompt: JSON.stringify({ maxDepth, as: asName, over: overItems, ref: originalOverRef }),
      });
      const aliasError = setBodyAlias(ctx, opId, baseId);
      if (aliasError) return aliasError;
      noteExternalRefs(node.depends_on, ctx);
      ctx.aliases.add(baseId);
      ctx.scope.add(baseId);
      outNodes.push(node);
      outItems.push({ kind: 'node', node });
      continue;
    }

    if (op === 'aggregate') {
      const from = refArray(raw.from, 'from', baseId);
      if (from.error) return from.error;
      const refError = checkRefs(from.refs, ctx, baseId, 'from');
      if (refError) return refError;
      noteExternalRefs(from.refs, ctx);
      const by = text(raw.by);
      if (!AGGREGATE_KEYS.has(by)) {
        return t('aggregate {id} 的 by 不支持：{by}（只支持 {keys}）', { id: baseId, by: by || t('(空)'), keys: SCRIPT_AGGREGATE_BY.join('/') });
      }
      let top = SCRIPT_AGGREGATE_TOP_DEFAULT;
      if (raw.top !== undefined && raw.top !== null) {
        const n = Number(raw.top);
        if (!Number.isInteger(n) || n < 1 || n > SCRIPT_AGGREGATE_TOP_MAX) {
          return t('aggregate {id} 的 top 必须是 1..{max} 的整数', { id: baseId, max: SCRIPT_AGGREGATE_TOP_MAX });
        }
        top = n;
      }
      const dependsOn = from.refs.map((d) => mapWalkRef(d, ctx));
      const node = makeProgramNode({
        id: baseId,
        name,
        role,
        depends_on: dependsOn,
        programType: 'aggregate',
        extra: { by, top, fromRefs: dependsOn },
        rawOp: raw,
        prompt: JSON.stringify({ by, top, from: dependsOn }),
      });
      const claimError = claimResultId(ctx, baseId, opId);
      if (claimError) return claimError;
      const countError = countNode(ctx);
      if (countError) return countError;
      const aliasError = setBodyAlias(ctx, opId, baseId);
      if (aliasError) return aliasError;
      ctx.scope.add(baseId);
      outNodes.push(node);
      outItems.push({ kind: 'node', node });
      continue;
    }

    return t('未知脚本 op：{op}', { op });
  }
  return null;
}
