// MCP 工具注册 + 计划模式护栏 + 持久权限规则 + Hooks(Pre/PostToolUse) 统一包装器
// 从 ../agent-tools.mjs 拆出，零环子模块。
import { toToolResult as toMcpToolResult } from '../mcp-client.mjs';
import { PLAN_MODE_TOOLS } from './search-schemas.mjs';
import { evaluateRules as evaluatePermissionRules } from '../permission-rules.mjs';

export function applyMcpAndPolicyWrappers({
  tools,
  mcp,
  planMode,
  permissionRules,
  evaluateRule,
  projectPath,
  cwd,
  permissions,
  approvalScope,
  approvalTarget,
  preApproved,
  needsApproval,
  signal
}) {
  // ---- 0.33.0 MCP 工具：按回合开始时的快照注册（schema 同一快照，模型看到的和能调的一致） ----
  if (mcp && typeof mcp.schemas === 'function') {
    for (const s of mcp.schemas()) {
      const qname = s?.function?.name;
      if (!qname || tools[qname]) continue;
      tools[qname] = async (args, ctx) => {
        const hit = mcp.resolve(qname);
        if (!hit) return { error: `MCP 工具 ${qname} 已不可用（服务器断开或配置已改），可在设置 → MCP 里查看状态` };
        if (!hit.autoApprove && !preApproved(qname, qname) && !permissions?.sessionAllowed?.(qname, qname, approvalScope)) {
          let argText = '';
          try { argText = JSON.stringify(args ?? {}); } catch { argText = '(参数无法序列化)'; }
          const decision = await permissions?.requestApproval?.({
            tool: qname, target: qname,
            summary: `调用 MCP 服务器「${hit.server}」的工具 ${hit.tool}\n参数：${argText.slice(0, 360)}`,
            ...approvalScope
          });
          if (decision !== 'allowed-once' && decision !== 'always-session') return { error: '用户拒绝了这次 MCP 工具调用' };
        }
        try {
          return toMcpToolResult(await hit.client.callTool(hit.tool, args && typeof args === 'object' ? args : {}, { signal: ctx?.signal || signal }));
        } catch (e) {
          return { error: `MCP ${hit.server}/${hit.tool}：${String(e?.message || e).slice(0, 500)}` };
        }
      };
    }
  }

  // ---- 0.33.1 计划模式：计划被批准前只放只读工具（schema 已经收窄，这里是工具层兜底，模型硬调也调不到） ----
  if (planMode && typeof planMode.isActive === 'function' && typeof planMode.exit === 'function') {
    tools.exit_plan_mode = async (args, ctx) => {
      if (!planMode.isActive()) return { error: '现在不在计划模式，直接按已批准的计划执行即可' };
      const plan = String(args?.plan ?? '').trim();
      if (plan.length < 20) return { error: 'plan 必填：写清要改哪些文件、每一步做什么、怎么验证' };
      return planMode.exit(plan.slice(0, 20000), ctx);
    };
    for (const [name, fn] of Object.entries(tools)) {
      tools[name] = async (args, ctx) => {
        if (planMode.isActive()) {
          if (!PLAN_MODE_TOOLS.has(name)) {
            return { error: `计划模式下不能用 ${name}（现在只能读、查、问）。先用 exit_plan_mode 把计划交给用户批准，批准后才能改文件 / 跑命令。`, deniedBy: 'plan-mode' };
          }
          if (name === 'spawn_agent' && args && typeof args === 'object' && args.type === 'general') args = { ...args, type: 'explore' };
        }
        return fn(args, ctx);
      };
    }
  }

  // ---- 0.33.0 持久权限规则（config.permissionRules，对齐 Claude Code permissions.allow / deny） ----
  if (permissionRules && ((permissionRules.allow || []).length || (permissionRules.deny || []).length)) {
    for (const [name, fn] of Object.entries(tools)) {
      tools[name] = async (args, ctx) => {
        const a = args && typeof args === 'object' ? args : {};
        const verdict = evaluateRule
          ? evaluateRule(name, a)
          : evaluatePermissionRules(permissionRules, name, a, { projectPath: projectPath || cwd || null });
        if (verdict.decision === 'deny') {
          return { error: `被权限规则拒绝（${verdict.rule}）。这是用户在设置 → 权限规则里定的，不要换个写法绕过；确实需要就请用户修改规则。`, deniedBy: 'rule', rule: verdict.rule };
        }
        if (verdict.decision !== 'allow' || !needsApproval(name)) return fn(args, ctx);
        const target = approvalTarget(name, a);
        permissions?.grantOnce?.(name, target, approvalScope);
        try { return await fn(args, ctx); }
        finally { try { permissions?.consumeGrant?.(name, target, approvalScope); } catch { /* 忽略 */ } }
      };
    }
  }

  return tools;
}

export function applyHooksWrapper({
  tools,
  runHook,
  hookCwd,
  sessionId,
  permissions,
  approvalScope,
  approvalTarget,
  needsApproval
}) {
  // ---- Hooks 接线：所有工具调用统一经过 PreToolUse / PostToolUse(Failure) ----
  const wrapped = {};
  for (const [name, fn] of Object.entries(tools)) {
    wrapped[name] = async (args, ctx) => {
      let callArgs = args && typeof args === 'object' ? args : {};
      const payload = (extra) => ({ tool: name, args: callArgs, sessionId, cwd: hookCwd, ...extra });

      let pre;
      try {
        pre = await runHook('PreToolUse', payload());
      } catch (e) {
        const reason = e?.message || String(e);
        return { error: '被 hook 拦截：' + reason, deniedBy: 'hook', reason };
      }
      if (pre.decision === 'deny') {
        const reason = pre.messages.join('；') || 'PreToolUse hook 拒绝该工具调用';
        return { error: '被 hook 拦截：' + reason, deniedBy: 'hook', reason };
      }
      if (pre.args && typeof pre.args === 'object') callArgs = { ...callArgs, ...pre.args };
      if (pre.decision === 'ask') {
        const reason = pre.messages.join('；') || 'PreToolUse hook 要求人工确认';
        if (!needsApproval(name) || typeof permissions?.requestApproval !== 'function') {
          return { error: 'hook 要求人工确认，但当前工具无审批通道', deniedBy: 'hook', reason };
        }
        const decision = await permissions.requestApproval({ tool: name, summary: `Hook 要求确认（${name}）：${reason}`, ...approvalScope });
        if (decision !== 'allowed-once' && decision !== 'always-session') {
          return { error: '用户拒绝了 hook 要求的人工确认', deniedBy: 'hook', reason };
        }
        permissions?.grantOnce?.(name, approvalTarget(name, callArgs), approvalScope);
      }

      let result;
      try {
        result = await fn(callArgs, ctx);
      } catch (e) {
        result = { error: e?.message || String(e) };
      }
      if (needsApproval(name)) {
        try { permissions?.consumeGrant?.(name, approvalTarget(name, callArgs), approvalScope); } catch { /* 忽略 */ }
      }
      try {
        const failed = !!result?.error;
        const post = await runHook(failed ? 'PostToolUseFailure' : 'PostToolUse', payload(
          failed ? { error: String(result.error).slice(0, 2000) } : {}
        ));
        for (const w of [...(post.warnings || []), ...(post.errors || [])]) console.warn('[hooks] ' + w);
      } catch (e) {
        console.warn('[hooks] PostToolUse 事件异常（已放行）：' + (e?.message || e));
      }
      return result;
    };
  }
  return wrapped;
}
