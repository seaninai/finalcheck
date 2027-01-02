import { readScopedProjectMemory } from './project-memory.mjs';
// Agent 工具实现（从 index.mjs 抽出：可单测、可替换权限台账）
// 只负责「工具做什么」；工具名/参数的模型可见 schema 在 agent-service.mjs（SSOT）
import path from 'node:path';
import os from 'node:os';
import { stat } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';
import { createHash } from 'node:crypto';
import { loadSkills, readPlaybook, catalogSummary } from '../../../src/playbooks.mjs';
import { readFileTool, editFileTool, writeFileTool } from '../../../src/fs-tools.mjs';
import { assertPathAllowed, checkFileName, assertCwd, checkCommand, checkDestructiveTargets, checkCommandPaths, scrubEnv } from './policy.mjs';
import { runHookEvent } from './hooks.mjs';
import { shellReadRedirect } from './shell-route.mjs';
import { auditNextSteps } from './next-steps.mjs';
import { dynamicRuntime, recordProbe, recordStress } from './dynamic-evidence.mjs';
import { assertArtifactPath } from './artifact-gate.mjs';
import { createSandboxedRun, sandboxAvailability, sandboxCompatible } from './sandbox.mjs';
// 工作流兜底提示走双语词典（zh 原样返回，en 查表）
import { t } from '../renderer/i18n/core.mjs';
import { checkProbeBudget, isProbeCommand, runsScriptFile, workflowBudgetFromEnv, WORKFLOW_BUDGET_INITIAL } from './cu-workflow-budget.mjs';
// 监听器的纯逻辑（间隔解析 / 间隔写法）：无状态，静态 import 即可
import { parseEveryMinutes, humanizeEvery } from './listeners.mjs';
import { desktopBypassVerdict } from './desktop-bypass.mjs';
import { buildRealConsentPrompt } from './browser-choice.mjs';
import { resolvePartition } from './browser-session.mjs';
import { evaluateRules as evaluatePermissionRules } from './permission-rules.mjs';
import { globFiles, listDir } from './fs-find.mjs';
import { webFetch, webSearch } from './web-tools.mjs';
// 越界「问用户」/ 会话级授权的纯逻辑（0.40.x 从本文件搬出，导出名不变；单例 Map 只在新模块里那一份）
import { isEscalatable, POLICY_SESSION_GRANTS, policyGrantKey, commandProgramKey, policyAskQuestion, POLICY_ASK_OPTIONS } from './agent-tool-policy.mjs';
export { ESCALATABLE_RULES, isEscalatable, policyGrantKey, commandProgramKey, resetPolicyGrants, policyAskQuestion } from './agent-tool-policy.mjs';
// run_command 的纯输出辅助（0.40.x 从本文件搬出，导出名不变）
export { RUN_COMMAND_BACKGROUND_HINT, RUNNING_PING_START_MS, RUNNING_PING_EVERY_MS, planRunningPings, COMMAND_STDOUT_CAP, COMMAND_STDERR_CAP, appendKeepEnds, markOmitted } from './agent-tool-output.mjs';
// 拆分后的子模块（保壳拆核：本文件原样 re-export 所有对外符号）
import { CANCELLED_RESULT, isDllInitFailure, sandboxEnabled, DEFAULT_COMMAND_IDLE_MS, DEFAULT_COMMAND_YIELD_MS, saveToolShotAsync, runCommandWithSignal } from './tools/shell-runner.mjs';
export { sandboxEnabled, DEFAULT_COMMAND_IDLE_MS, DEFAULT_COMMAND_YIELD_MS, saveToolShot, saveToolShotAsync, tailLogFile, runCommandWithSignal } from './tools/shell-runner.mjs';
import { GREP_DEFAULT_MAX_RESULTS, resolveRipgrepPath, spawnCapture, parseGrepRow, finishGrepResult, runGrepCodeFindstr } from './tools/search-schemas.mjs';
export { GREP_DEFAULT_MAX_RESULTS, GREP_OUTPUT_CAP, resolveRipgrepPath, GREP_CODE_SCHEMA, GLOB_FILES_SCHEMA, LIST_DIR_SCHEMA, WEB_FETCH_SCHEMA, WEB_SEARCH_SCHEMA, PLAN_MODE_TOOLS, PLAN_APPROVE_LABEL, PLAN_KEEP_LABEL, EXIT_PLAN_MODE_SCHEMA, TODO_CC_RULES_TEXT } from './tools/search-schemas.mjs';
import { registerComputerUseTools } from './tools/cu-tools.mjs';
import { registerBrowserTools } from './tools/browser-tools.mjs';
import { applyMcpAndPolicyWrappers, applyHooksWrapper } from './tools/tool-wrappers.mjs';

const PREVIEW_EXTS = new Set(['.png', '.jpg', '.jpeg', '.gif', '.webp', '.svg', '.bmp', '.html', '.htm', '.pdf', '.mp4', '.m4v', '.webm', '.mov', '.ogv', '.pptx', '.ppt', '.pps', '.ppsx', '.odp', '.key', '.docx', '.doc', '.odt', '.rtf', '.txt', '.md', '.json', '.js', '.mjs', '.css', '.csv', '.log', '.xml', '.yml', '.yaml']);

// hook 说 ask 时可以接上现有审批通道的工具（其余工具没有审批通道 → 明确报错，不静默执行）
const APPROVAL_TOOLS = new Set(['edit_file', 'write_file', 'run_command', 'quality_gate', 'browser_evaluate']);
// 0.33.0：MCP 工具（mcp__<server>__<tool>）同样走审批（服务器配置 autoApprove 的除外）
const needsApproval = (name) => APPROVAL_TOOLS.has(name) || String(name).startsWith('mcp__');

function policyDenyResult(check) {
  // 2026-11-17：沙箱默认关闭后这层是**应用层策略闸**（正则/路径白名单/黑名单），
  // 不是沙箱拒绝。旧文案写「被沙箱拒绝」会让人以为有 OS 级隔离，属误导，已改。
  return {
    error: '被策略闸拒绝：' + check.reason,
    deniedBy: 'policy',
    reason: check.reason,
    ...(check.matchedRule ? { matchedRule: check.matchedRule } : {})
  };
}

// 越界「问用户」与会话级授权的记账逻辑已搬到 ./agent-tool-policy.mjs（纯搬迁，导出名不变）

// run_command 可中断执行、工具截图落盘、后台日志 tail 与 ACL 沙箱开关已拆至 ./tools/shell-runner.mjs
// grep_code 搜索辅助、ripgrep 路径检测与工具 Schema 常量已拆至 ./tools/search-schemas.mjs
async function grepCodeFindstr({ target, glob, pattern, max }) {
  let st = null;
  try { st = await stat(target); } catch { /* 目标不存在时让 findstr 自己报错 */ }
  return runGrepCodeFindstr({ target, glob, pattern, max, isFile: !!st && st.isFile() });
}

// 0.37.0：注入闸脚本文件扫描 + 桌面操作绕路检测搬到了 desktop-bypass.mjs ——
// run_command 和「命令监听器」（创建时 + 每次执行前）共用同一份判定，监听器的来源模块不必依赖整个 agent-tools。
// 下面保留同名导出：已有的调用方 / 测试仍按老路径取 collectInjectedScriptBodies。
export { collectInjectedScriptBodies } from './desktop-bypass.mjs';

export function createAgentTools({ repoRoot, permissions, recordAudit = async () => {}, playbookRoot, runWorkflow = null, projectPath = null, policy = null, hooksConfig = null, hooksRunner = null, sessionId = null, cwd = null, signal = null, commandIdleMs = DEFAULT_COMMAND_IDLE_MS, askUser = null, todoWrite = null, spawnAgent = null, onActivity = null, requireAuditIntent = null, shellAppRoot = null, aclSandbox = undefined, userStatedTier = null, getDesktopToolsAsync = null, browserSessionPolicy = null, onBrowserFirstUse = null, getBrowserRealAsync = null, browserUserDataDir = null, browserChoice = null, ensureViewHostAsync = null, mcp = null, permissionRules = null, webSearchConfig = null, webFetchImpl = null, planMode = null, desktopGate = null, bgTasks = null, commandYieldMs = DEFAULT_COMMAND_YIELD_MS, wakeups = null, listeners = null } = {}) {
  let askedThisTurn = false; // 本回合已经通过 ask_user 问过用户（验收前置闸据此放行）
  // 0.31.1：本会话内用户已经选过的浏览器模式（主进程按 sessionId 存，跨回合有效）。
  // createAgentTools 每个回合重建一次——把记忆放在这里会让「同一任务里连续导航」每轮都弹卡。
  const choiceStore = browserChoice && typeof browserChoice === 'object'
    ? browserChoice
    : { get: () => '', set: () => {} };
  // 0.30.4 CU 工作流配额（引擎侧硬约束）：按一次 createAgentTools 实例（≈一个回合）计数。
  // 每秒 2 次全屏 / 2 次 region / 1 次窗口探测，超出直接拒绝并给替代动作——真机实证
  // 换模型后（flash 类）对长上下文里的软提示不敏感，一次任务曾拍 33 张图、21 次 run_command 查窗口。
  const cuWorkflowBudget = workflowBudgetFromEnv();
  const cuWorkflowUsed = { ...WORKFLOW_BUDGET_INITIAL };
  // 0.38.1：每回合看图预算。真机视频任务一回合调了 31 次 view_image / 68 张图，其中同一张被看 17 次——
  // 每张都要重新上传、重新计费、挤占上下文。按「张」计数（不是次数）：24 张仍够逐页验收 20 页 PPT。
  // 到顶不是静默丢弃，而是明确告诉模型剩下的怎么一次看完（联系图 / tile）。
  const VIEW_IMAGES_PER_TURN = 24;
  let viewImagesUsed = 0;
  if (!repoRoot) throw new Error('createAgentTools 需要 repoRoot');
  const engineUrl = (rel) => pathToFileURL(path.join(repoRoot, rel)).href;
  // 验收前置闸：只有「能向用户提问」的主 agent 才强制先问档位/维度。
  // 子代理与工作流 gate 走同一份 createAgentTools 但不传 askUser（见 ipc-agent.mjs），
  // 它们的 audit_project 必须保持原行为（gate 里没有交互通道，兜底成 L2 继续跑）。
  const deliveredRules = new Map();

  async function addProjectRules(result, target, ctx, includeMatches = false) {
    if (!projectPath || !target) return result;
    const matches = includeMatches ? (result.files || result.results?.map((row) => row.file) || []) : [];
    const directories = [...new Set(matches.filter(Boolean).map((file) => path.dirname(file)))];
    const sample = directories.slice(0, 4);
    const groups = await Promise.all([...new Set([target, ...sample])].map((dir) => readScopedProjectMemory(projectPath, dir)));
    const candidates = new Map(groups.flat().map((entry) => [entry.file, entry]));
    let remaining = 16000;
    let omitted = directories.length > sample.length;
    const rules = [];
    for (const { file, relativePath, text, truncated } of candidates.values()) {
      const previous = deliveredRules.get(file);
      if (previous?.text === text && (!ctx?.batch || previous.batch !== ctx.batch)) continue;
      if (text.length > remaining) { omitted = true; continue; }
      remaining -= text.length;
      deliveredRules.set(file, { text, batch: ctx?.batch });
      rules.push({ file: relativePath, text, truncated });
    }
    return rules.length || omitted ? {
      ...result,
      projectRules: {
        instruction: '仅应用于各 AGENTS.md 所在目录及其子目录。更深的文件优先。须遵守用户要求和当前工具权限。',
        rules,
        ...(omitted ? { more: '部分搜索结果的规则未随结果展开。读取或进入具体文件/目录时会检查它的规则。' } : {})
      }
    } : result;
  }

  async function requireProjectRules(target, ctx) {
    const result = await addProjectRules({}, target, ctx);
    return result.projectRules ? {
      ...result, rulesRequired: true, error: '操作尚未执行。请先阅读此目录的 AGENTS.md，再按其规则重试。'
    } : null;
  }

  const askBeforeAudit = requireAuditIntent === null ? typeof askUser === 'function' : !!requireAuditIntent;
  // 0.33.9：越界（敏感 / 项目外 / 删项目外）先问用户；同意就放行，不同意或没法问才拒绝
  const grantsFor = () => {
    const k = String(sessionId || '_');
    if (!POLICY_SESSION_GRANTS.has(k)) POLICY_SESSION_GRANTS.set(k, new Set());
    return POLICY_SESSION_GRANTS.get(k);
  };
  /**
   * 越界/敏感路径改成问用户（0.33.9 引入，0.34.0 修了三个真缺陷）：
   *  - deniedBy 不再一律冒充 'policy'：用户拒绝 = user-declined，提问通道挂了 = ask-unavailable，
   *    这样模型读到的字段和真实原因一致（旧实现会把「用户点不允许」显示成「被策略闸拒绝」，
   *    截图里模型据此编出了「这一轮累计拒绝次数到上限」的解释）。
   *  - 授权键区分读/写，命令类按「程序名 + 命中路径」记账（见 policyGrantKey）。
   * @returns {Promise<{ok:true}|{ok:false, result:object}>}
   */
  const askPolicyOverride = async (check, { tool, target, command = '', mode = null, ctx = {} } = {}) => {
    if (!isEscalatable(check)) return { ok: false, result: policyDenyResult(check) };
    const tgt = target || check.target || '';
    const program = command ? commandProgramKey(command) : '';

    // 0.34.1：**完全权限（full access）不再问越界**。
    // 用户原话：「full access 就不需要再让用户回答任何东西了，比如说私钥这些」——
    // 他喜欢自动化，选了 full 就是要一路跑到底。私钥 / 项目外 / 删项目外卖在 full 下直接放行。
    // 仍然必须问的（不在这里，各自有独立闸）：
    //   · CU 桌面操作授权（computer_request_access）
    //   · 浏览器「接我真 Edge」（browser_connect_real 的 consent）
    //   · 灾难命令黑名单（checkCommand，不可提问，永远直接拒）
    const fullAccess = typeof permissions?.getMode === 'function' && permissions.getMode() === 'full';
    if (fullAccess) return { ok: true };

    // 命令类按「程序名 + 命中的路径」记账；文件类按「路径（项目外退到目录）」记账
    // root 传项目根：让 policyGrantKey 能把 D:/proj/sub/a.js 归到 D:/proj/sub 这个目录级授权上
    const key = policyGrantKey(check.matchedRule, tgt, {
      mode: command ? 'exec' : mode,
      program,
      root: projectPath || cwd || repoRoot
    });
    if (grantsFor().has(key)) return { ok: true };
    if (typeof askUser !== 'function') {
      return { ok: false, result: { ...policyDenyResult(check), deniedBy: 'ask-unavailable', hint: '这一步需要用户同意，但子代理没法直接问用户：在报告里说明需要访问什么、为什么，由主对话去问用户。' } };
    }
    const r = await askUser({ question: policyAskQuestion({ rule: check.matchedRule, target: tgt, reason: check.reason, tool, command }), options: POLICY_ASK_OPTIONS }, ctx || {});
    if (r?.error) {
      // 提问通道不可用 / 用户取消：不要把原因说成「被策略闸拒绝」
      return { ok: false, result: { ...policyDenyResult(check), deniedBy: r.cancelled ? 'user-cancelled' : 'ask-unavailable', error: r.error } };
    }
    const answer = String(r?.answer || '').trim();
    if (/^(这个会话都允许|本会话都允许|always)/i.test(answer)) { grantsFor().add(key); return { ok: true }; }
    if (/^(允许这一次|允许|同意|yes|ok|可以)/i.test(answer)) return { ok: true };
    return {
      ok: false,
      result: { error: `用户不同意（${tool}：${String(command || tgt).slice(0, 120)}）。回答：${answer.slice(0, 120) || '空'}。原本拦下的原因：${check.reason || ''}。不要换个写法绕过，按用户的意思调整做法。`, deniedBy: 'user-declined', matchedRule: check.matchedRule }
    };
  };
  /** 文件类工具的路径闸：越界先问；同意后用解析后的绝对路径继续 */
  const gatePath = async (raw, { write, tool }, ctx) => {
    const check = assertPathAllowed(policy, raw, { write, tool });
    if (check.ok) return check;
    const abs = check.target || path.resolve(projectPath || cwd || repoRoot, String(raw || ''));
    const r = await askPolicyOverride(check, { tool, target: abs, mode: write ? 'write' : 'read', ctx });
    return r.ok ? { ok: true, path: abs, escalated: true } : { ok: false, result: r.result };
  };
  const note = (url) => permissions?.noteTarget?.(url);
  const hooksOn = !!(hooksConfig && hooksConfig.enabled === true);
  const hookCwd = cwd || projectPath || undefined;
  const runHook = (event, payload) => runHookEvent(event, payload, {
    cwd: hookCwd,
    config: hooksConfig,
    runner: hooksRunner || undefined
  });

  // hook ask 批准后下发的一次性免审券：target 必须与工具内部 requestApproval 前的免批键一致。
  // 文件类工具内部用的是 assertPathAllowed 返回的规范化真实路径，这里必须同样规范化；
  // 否则 Windows 8.3 短路径（C:\Users\RUNNER~1\...）会与真实路径不匹配，导致重复弹审批。
  const canonicalApprovalTarget = (raw, write, tool) => {
    const abs = path.resolve(String(raw || ''));
    if (!policy) return abs;
    // 和工具内部一样把原始参数交给 assertPathAllowed（相对路径按项目根解析），key 才对得上
    const check = assertPathAllowed(policy, raw, { write, tool });
    return check.ok ? path.resolve(check.path) : abs;
  };
  const approvalTarget = (name, args) => {
    if (name === 'edit_file' || name === 'write_file') return canonicalApprovalTarget(args?.path, true, name);
    if (name === 'quality_gate') return canonicalApprovalTarget(args?.dir || projectPath, false, name);
    if (name === 'run_command') {
      const cmd = String(args?.command ?? '');
      // 与 run_command 内部审批键一致：复合命令用整条，单段用前缀
      if (typeof permissions?.approvalPatternFor === 'function') return permissions.approvalPatternFor(cmd);
      return typeof permissions?.commandPrefix === 'function' ? permissions.commandPrefix(cmd) : cmd;
    }
    // 与 listener 工具内部的审批键一致（命令监听器按整条命令记）
    if (name === 'listener') return `listener:${String(args?.command ?? '').trim()}`;
    // hook ask 已人工批准 → 免审券的 key 要和工具内部 preApproved 查的一致
    if (name === 'browser_evaluate') return '*';
    if (String(name).startsWith('mcp__')) return name;
    return String(args?.path ?? '');
  };
  const approvalScope = { sessionId, projectPath };
  const evidenceSince = Date.now();
  const preApproved = (tool, target) => !!permissions?.consumeGrant?.(tool, target, approvalScope);
  const checkedDir = (raw, tool) => policy
    ? assertPathAllowed(policy, path.resolve(String(raw || projectPath || '')), { tool })
    : { ok: true, path: path.resolve(String(raw || projectPath || '')) };

  // 11 维计划解析（App 侧统一入口）：
  //   1) 项目根有 finalcheck.profile.json → 用它（每维档位 + sources）
  //   2) 没有 → 按请求档位合成 11 维同档（DIMENSIONS 的并集与老 GATES 一致，检查计划不变）
  //   3) 工具参数 sources 覆盖文件里的 sources（agent 明确说了「有源码/给 URL/已授权」时以它为准）
  // runtime 只取本轮真的跑过的 probe/stress（最近 2 小时、host 与声明 URL 一致）——声明不等于实测。
  const resolveAuditPlan = async (dir, args = {}) => {
    const { loadProfile, CORE_DIMENSION_NAMES, PROFILE_FILE } = await import(engineUrl('src/profile.mjs'));
    const file = await loadProfile(dir).catch(() => null);
    const tierArg = String(args?.tier || '').toUpperCase();
    const explicitTier = ['L1', 'L2', 'L3'].includes(tierArg) ? tierArg : null;
    const level = explicitTier || 'L2';
    // 项目根有 finalcheck.profile.json → 视为用户已声明档位与维度（不弹提问）
    const hasProfile = !!(file && file.source === PROFILE_FILE);
    const base = hasProfile
      ? file
      : {
        source: 'tier',
        dimensions: Object.fromEntries(CORE_DIMENSION_NAMES.map((n) => [n, level])),
        sources: { code: true },
        warnings: [],
      };
    const rawSources = args?.sources && typeof args.sources === 'object' && !Array.isArray(args.sources) ? args.sources : null;
    // sources.code 在工具参数里是布尔（有源码吗），profile 里要求非空字符串（声明的源码入口）→ 归一成 '.'
    const explicit = rawSources ? { ...rawSources, ...(rawSources.code === true ? { code: '.' } : {}) } : null;
    const profile = explicit ? { ...base, sources: { ...(base.sources || {}), ...explicit } } : base;
    const url = profile?.sources?.url || null;
    const runtime = dynamicRuntime({ sinceMs: evidenceSince, url, ...approvalScope });
    return { profile, runtime, profileSource: base.source, explicitTier, hasProfile };
  };

  const tools = {
    audit_project: async (args) => {
      const gate = checkedDir(args?.dir, 'audit_project');
      if (!gate.ok) return policyDenyResult(gate);
      const dir = gate.path;
      const { profile, runtime, profileSource, explicitTier, hasProfile } = await resolveAuditPlan(dir, args);
      // fail-closed：主 agent 没拿到显式档位、项目里也没有 profile → 不猜，退回让模型先问用户。
      // 返回结构化错误（而非抛异常），模型能直接看到 needAsk/dimensions/levels 去组织提问。
      // 2026-11-19 用户实测：模型自己往参数里填 tier:"L2" 就绕过了这道闸，一句没问直接跑。
      // 主 agent 场景（ipc 传了 userStatedTier）改为看「用户在对话里说没说档位」，模型自填的不算；
      // 本回合已经通过 ask_user 问过也放行。没传 userStatedTier 的调用方（测试 / 旧接口）保持原口径。
      const tierDecided = userStatedTier === null || userStatedTier === undefined
        ? !!explicitTier
        : (userStatedTier || askedThisTurn);
      if (askBeforeAudit && !tierDecided && !hasProfile) {
        const { CORE_DIMENSION_NAMES } = await import(engineUrl('src/profile.mjs'));
        return {
          error: explicitTier
            ? t('用户还没说要按哪个档位验收：你在参数里自己填的 tier 不算。先用 ask_user 问清 L1/L2/L3 与要覆盖的维度，再调用 audit_project')
            : t('先确认档位与维度：请用 ask_user 问清 L1/L2/L3 与要覆盖的维度，再调用 audit_project'),
          needAsk: true,
          dimensions: [...CORE_DIMENSION_NAMES],
          levels: ['L1', 'L2', 'L3']
        };
      }
      const { audit } = await import(engineUrl('src/audit.mjs'));
      const r = await audit(dir, { tier: explicitTier, interactive: true, runTests: false, profile, runtime });
      if (policy?.mode !== 'readonly') recordAudit(dir, r).catch(() => {});
      // 下一步建议写进结果本身（模型对工具结果的服从远高于系统提示；E2E 实测方法论库/工作流 0 次调用）
      let nextSteps = [];
      try {
        const { listTextFiles } = await import(engineUrl('src/walk.mjs'));
        const { hasQualityConfig } = await import(engineUrl('src/checks/quality.mjs'));
        const { files } = await listTextFiles(dir, [], { maxFiles: 8000 });
        const codeFiles = files.filter((f) => /\.(?:[cm]?[jt]sx?|py|go|java|kt|php|rb|rs|cs|vue|svelte|swift|c|cc|cpp|h)$/i.test(f)).length;
        nextSteps = auditNextSteps(r, { dir, codeFiles, hasQualityConfig: await hasQualityConfig(dir) });
      } catch { /* 建议生成失败不影响审计结果 */ }
      return {
        nextSteps,
        verdict: r.conclusion.verdict,
        reason: r.conclusion.reason,
        gates: r.gates,
        // 11 维结论 + 证据矩阵（每维：结论 / 证据等级 / 覆盖的检查项），与报告层同源
        dimensions: r.tier?.dimensions || null,
        evidence: r.evidence || null,
        planSource: profileSource, // finalcheck.profile.json / tier
        measured: { probe: runtime.probe.length, stress: runtime.stress.length },
        findings: r.findings.slice(0, 30),
        warnings: r.warnings,
        findingsTotal: r.findings.length,
        findingsTruncated: r.findings.length > 30,
      };
    },

    // 质量命令闸：按项目根 finalcheck.quality.json 跑 lint / typecheck / test / bench，
    // 执行前一次性授权（和 run_command 同一套审批），避免「体检时偷偷执行项目代码」
    quality_gate: async (args) => {
      const gate = checkedDir(args?.dir, 'quality_gate');
      if (!gate.ok) return policyDenyResult(gate);
      if (policy?.mode === 'readonly') return policyDenyResult({ reason: '只读模式禁止执行质量命令' });
      const { checkQuality, hasQualityConfig, loadQualityConfig, normalizeQualityConfig, QUALITY_FILE } = await import(engineUrl('src/checks/quality.mjs'));
      const dir = gate.path;
      if (!(await hasQualityConfig(dir))) {
        return { error: `项目根没有 ${QUALITY_FILE}：先声明要跑的命令与阈值（checks: [{id,command,maxMs,expect,minPercent}]）`, hint: '若只需单次跑测试/lint，可直接调用 run_command；若要走质量闸，先创建 finalcheck.quality.json' };
      }
      const cfg = await loadQualityConfig(dir);
      const checks = normalizeQualityConfig(cfg);
      if (!checks.length) return { error: `${QUALITY_FILE} 里没有可执行的 checks`, hint: '检查 finalcheck.quality.json 中的 checks 数组是否为空或字段缺失（需包含 id 与 command）' };
      if (policy) for (const check of checks) {
        const commandGate = checkCommand(policy, check.command);
        if (!commandGate.ok) return policyDenyResult(commandGate);
      }
      const summary = checks.map((c) => `· ${c.id}: ${c.command}${c.maxMs ? `（≤${c.maxMs}ms）` : ''}`).join('\n');
      if (summary.length + dir.length > 19000) return { error: '质量命令过长，无法完整展示审批内容，请减少单次检查项' };
      const target = `${dir}#${createHash('sha256').update(JSON.stringify(checks)).digest('hex')}`;
      if (!preApproved('quality_gate', target) && !permissions?.sessionAllowed?.('quality_gate', target, approvalScope)) {
        const decision = await permissions?.requestApproval?.({ tool: 'quality_gate', target, summary: `质量命令闸（${dir}）：\n${summary}`, ...approvalScope });
        if (decision !== 'allowed-once' && decision !== 'always-session') return { error: '用户拒绝了质量闸执行' };
      }
      const sandboxQualityRunner = async (command, projectDir, timeoutMs) => {
        // 沙箱默认关闭（见 sandboxEnabled 的注释）；显式 required 时才启用。
        const compat = sandboxCompatible(command);
        if (!compat.compatible && sandboxEnabled({ aclSandbox })) {
          return { code: 1, ms: 0, out: '', err: `沙箱不支持这条质量命令（${compat.reason}）；FINALCHECK_ACL_SANDBOX=on（或 config aclSandbox:true） 已拒绝在宿主机执行`, timedOut: false };
        }
        const sb = !sandboxEnabled({ aclSandbox }) || !compat.compatible ? null : createSandboxedRun({
          workspaceRoot: projectDir,
          policyMode: policy?.mode || 'off',
          command,
          cwd: projectDir,
          sandboxAppRoot: shellAppRoot
        });
        if (!sb && sandboxEnabled({ aclSandbox })) {
          return { code: 1, ms: 0, out: '', err: '沙箱不可用；FINALCHECK_ACL_SANDBOX=on（或 config aclSandbox:true） 已拒绝在宿主机执行', timedOut: false };
        }
        const t0 = Date.now();
        const run = await runCommandWithSignal(String(command), {
          cwd: projectDir,
          timeoutMs,
          sandbox: sb
        });
        return {
          code: run.code == null ? 1 : run.code,
          ms: Date.now() - t0,
          out: run.stdout || '',
          err: run.stderr || '',
          timedOut: run.code === 124
        };
      };
      const r = await checkQuality(dir, {
        tier: args?.tier || 'L2',
        run: true,
        repeat: args?.repeat,
        config: cfg,
        runner: sandboxQualityRunner
      });
      const qualitySandbox = policy?.mode === 'off' || !sandboxAvailability().available
        ? (policy?.mode === 'off' ? 'none' : 'unavailable')
        : 'per-command';
      return { dir, runs: r.runs, findings: r.findings.slice(0, 30), warnings: r.warnings, coverageGap: r.coverageGap, sandbox: qualitySandbox };
    },

    // 只读 git 改动审查：路径走策略边界；不弹审批（不执行、不写盘）
    review_diff: async (args) => {
      const rawDir = String(args?.dir || projectPath || '').trim();
      if (!rawDir) return { error: '缺少 dir（项目绝对路径）' };
      let dir = path.resolve(rawDir);
      if (policy) {
        const check = assertPathAllowed(policy, dir, { write: false, tool: 'review_diff' });
        if (!check.ok) return policyDenyResult(check);
        dir = check.path;
      }
      const { reviewDiff } = await import(engineUrl('src/review-diff.mjs'));
      return reviewDiff(dir, { base: args?.base });
    },

    download_gate: async (args) => {
      const gate = checkedDir(args?.dir, 'download_gate');
      if (!gate.ok) return policyDenyResult(gate);
      const { scanDownload } = await import(engineUrl('src/download-gate.mjs'));
      return scanDownload(gate.path, { excludes: [] });
    },

    probe_target: async (args) => {
      // 执行前授权闸：localhost 直放；已确认 host 直放；外部 host 必须过审批卡
      if (typeof permissions?.ensureHostAuthorized === 'function') {
        const auth = await permissions.ensureHostAuthorized(args?.url, {
          approvalFn: permissions?.requestApproval,
          scope: approvalScope,
          tool: 'probe_target'
        });
        if (!auth.ok) return { error: auth.error, deniedBy: 'policy' };
      }
      note(args.url); // 记账：证据等级要能区分「声明了授权」和「本轮真的跑过」
      const { probeTarget } = await import(engineUrl('src/dynamic/probe.mjs'));
      const t0 = Date.now();
      const out = await probeTarget(args.url, { requests: args?.requests });
      try { recordProbe(args.url, { ...approvalScope, ms: Date.now() - t0, ok: Number(out?.samples) > 0, samples: Number(out?.samples) || 0 }); } catch { /* 记账失败不影响探测 */ }
      return out;
    },

    stress_target: async (args) => {
      if (typeof permissions?.ensureHostAuthorized === 'function') {
        const auth = await permissions.ensureHostAuthorized(args?.url, {
          approvalFn: permissions?.requestApproval,
          scope: approvalScope,
          tool: 'stress_target'
        });
        if (!auth.ok) return { error: auth.error, deniedBy: 'policy' };
      }
      note(args.url);
      if ((args.duration ?? 10) > 60 || (args.connections ?? 10) > 50) throw new Error('超过温和上限');
      const { stressTarget } = await import(engineUrl('src/dynamic/stress.mjs'));
      const t0 = Date.now();
      const out = await stressTarget(args.url, { duration: args.duration ?? 10, connections: args.connections ?? 10 });
      try { recordStress(args.url, { ...approvalScope, ms: Date.now() - t0, ok: Number(out?.samples) > 0 && !out?.errors, samples: Number(out?.samples) || 0 }); } catch { /* 记账失败不影响压测 */ }
      return out;
    },

    get_report: async (args) => {
      const gate = checkedDir(args?.dir, 'get_report');
      if (!gate.ok) return policyDenyResult(gate);
      const { renderReport } = await import(engineUrl('src/report.mjs'));
      const { audit } = await import(engineUrl('src/audit.mjs'));
      const dir = gate.path;
      const { profile, runtime } = await resolveAuditPlan(dir, args);
      const r = await audit(dir, { tier: args.tier ?? null, interactive: true, runTests: false, profile, runtime });
      if (policy?.mode !== 'readonly') recordAudit(dir, r).catch(() => {});
      return renderReport(r);
    },

    list_playbooks: async () => {
      const catalog = await loadSkills({ projectDir: projectPath });
      return { total: catalog.length, categories: catalogSummary(catalog) };
    },

    read_playbook: async (args) => readPlaybook({
      topic: args?.topic,
      file: args?.file,
      offset: args?.offset,
      limit: args?.limit,
      root: playbookRoot,
      // 三级合并目录：内置 + 用户级 + 项目级（project > user > builtin），条目自带 __root
      catalog: await loadSkills({ projectDir: projectPath })
    }),

    // 修复回路（③）：回滚到 edit/write 前的快照（主 agent 专属；快照由 fs-tools 写盘前自动留）
    repair_rollback: async (args) => {
      let a = args || {};
      if (!a.path || typeof a.path !== 'string') return { error: 'path 必填', hint: '传文件绝对路径（正斜杠如 D:/project/file.mjs）；若不确定路径先用 glob_files 或 list_dir 查找' };
      if (policy) {
        const check = assertPathAllowed(policy, a.path, { write: true, tool: 'repair_rollback' });
        if (!check.ok) return policyDenyResult(check);
        // 和 edit_file / write_file 留快照时同一个真实路径：模型给的写法（8.3 短文件名、目录联接）不同也能找到快照
        a = { ...a, path: check.path };
      }
      const { rollbackFile, listSnapshots } = await import('../../../src/repair-loop.mjs');
      if (a.list) return { snapshots: await listSnapshots(path.resolve(a.path)) };
      return rollbackFile(a.path, a.snapshotId || null);
    },

    read_file: async (args, ctx) => {
      let a = args || {};
      if (policy) {
        const check = await gatePath(a.path, { write: false, tool: 'read_file' }, ctx);
        if (!check.ok) return check.result;
        a = { ...a, path: check.path };
      }
      const result = await readFileTool({ path: a?.path, offset: a?.offset, limit: a?.limit });
      return addProjectRules(result, a.path, ctx);
    },

    // 专用代码搜索：只读工具，与 read_file 同级（不进 APPROVAL_TOOLS、不弹审批）。
    // ripgrep 优先（捆绑路径 → PATH），找不到 rg 自动回退 findstr 字面量，不报错。
    // 路径闸与 read_file 同一道 assertPathAllowed；默认 repoRoot（搜本应用源码），搜用户项目显式传 path。
    grep_code: async (args, ctx) => {
      const pattern = args?.pattern == null ? '' : String(args.pattern);
      if (!pattern.trim()) return { error: 'pattern 必填：要搜的关键词/函数名/报错文本', hint: '传具体的符号名、报错关键词或正则表达式；要按文件名查找请用 glob_files' };
      const max = Math.max(1, Math.min(500, Math.floor(Number(args?.maxResults) || GREP_DEFAULT_MAX_RESULTS)));
      const glob = String(args?.glob || '').trim();
      let target = path.resolve(String(args?.path || '').trim() || repoRoot);
      if (policy) {
        const check = await gatePath(target, { write: false, tool: 'grep_code' }, ctx);
        if (!check.ok) return check.result;
        target = check.path;
      }
      const rg = resolveRipgrepPath({ repoRoot });
      if (rg) {
        // 模式参数原样传 rg（-- 分隔符防 pattern 以 - 开头被当 flag）；argv 数组直传不经 shell
        // -H（--with-filename）必须带：rg 搜**单个文件**时默认不输出文件名，行变成
        // `12:text`，parseGrepRow 解析不出 → 命中全被丢掉，模型看到「0 处命中」（2026-11-17 修复）。
        const argv = ['-n', '-H', '--no-heading', '--max-count', String(max)];
        if (glob) argv.push('-g', glob);
        argv.push('--', pattern, target);
        const r = await spawnCapture(rg, argv);
        if (r.spawnFailed) {
          // 检测到的 rg 启动失败（坏二进制/权限）：按「找不到 rg」处理，回退 findstr 不报错
          return addProjectRules(await grepCodeFindstr({ target, glob, pattern, max }), target, ctx, true);
        }
        if (r.code !== 0 && r.code !== 1) {
          // rg 退出码 2 = 用法/正则错误：语义不同，不静默降级成 findstr 字面量
          return { error: `ripgrep 退出码 ${r.code}：${(r.stderr || '未知错误').slice(0, 500)}`, engine: 'ripgrep', pattern, path: target, hint: '若 pattern 含正则特殊字符（如 ( [ * ?），请转义或传 literal:true 按字面量搜索' };
        }
        const rows = r.stdout.split(/\r?\n/).filter(Boolean).map(parseGrepRow).filter(Boolean)
          .map((m) => ({ ...m, file: path.resolve(target, m.file) }));
        return addProjectRules(finishGrepResult(rows, { max, target, glob, pattern, engine: 'ripgrep', truncatedOut: !!r.outTruncated }), target, ctx, true);
      }
      if (process.platform === 'win32') return addProjectRules(await grepCodeFindstr({ target, glob, pattern, max }), target, ctx, true);
      return { error: '未找到 ripgrep（rg）：当前平台没有 findstr 兜底，请安装 ripgrep 后重试', pattern, path: target };
    },

    // 0.33.1 文件查找：只读，路径闸与 read_file 同一道；默认在当前项目根（不是应用源码目录）
    glob_files: async (args, ctx) => {
      let root = path.resolve(String(args?.path || '').trim() || projectPath || cwd || repoRoot);
      if (policy) {
        const check = await gatePath(root, { write: false, tool: 'glob_files' }, ctx);
        if (!check.ok) return check.result;
        root = check.path;
      }
      const result = await globFiles({ root, pattern: args?.pattern, max: args?.maxResults, rgPath: resolveRipgrepPath({ repoRoot }) });
      return addProjectRules(result, root, ctx, true);
    },
    list_dir: async (args, ctx) => {
      let dir = path.resolve(String(args?.path || '').trim() || projectPath || cwd || repoRoot);
      if (policy) {
        const check = await gatePath(dir, { write: false, tool: 'list_dir' }, ctx);
        if (!check.ok) return check.result;
        dir = check.path;
      }
      const result = await listDir({ dir, showHidden: args?.show_hidden === true });
      return addProjectRules(result, dir, ctx);
    },

    // 0.33.1 联网：只读、不弹审批（和 CC 一样）；可以用权限规则 deny web_fetch(https://x.com/*) 封站点。
    // 本机 / 内网地址不抓，动态测试里确认过的主机例外（用户已经明确授权测它）。
    web_fetch: async (args, ctx) => webFetch({
      url: args?.url, offset: args?.offset, maxChars: args?.max_chars,
      fetchImpl: webFetchImpl || fetch,
      signal: ctx?.signal || signal,
      allowHost: (h) => {
        if (/^(localhost|127\.0\.0\.1|\[::1\]|::1)$/i.test(h)) return false;
        try { permissions?.assertHost?.(h); return typeof permissions?.assertHost === 'function'; } catch { return false; }
      }
    }),
    web_search: async (args, ctx) => webSearch({
      query: args?.query, count: args?.count,
      allowedDomains: args?.allowed_domains, blockedDomains: args?.blocked_domains,
      cfg: webSearchConfig || {},
      fetchImpl: webFetchImpl || fetch,
      signal: ctx?.signal || signal
    }),

    edit_file: async (args, ctx) => {
      let a = args || {};
      // 0.38.0 批量模式：edits:[{path,old_string,new_string,replace_all}] 一次改多个文件。
      // 每个目标文件都要过同一套闸（路径白名单 + 文件名合法性 + 项目规则 + 审批），
      // 但审批按「批」问一次（摘要里列出所有文件），否则 5 个文件要弹 5 次。
      if (Array.isArray(a.edits) && a.edits.length) {
        if (a.edits.length > 200) return { error: `一次最多改 200 处（收到 ${a.edits.length}）`, hint: '请按文件或模块拆分为多次 edit_file 批量调用（每批 ≤200 处）' };
        const gated = [];
        const seen = new Set();
        for (let i = 0; i < a.edits.length; i++) {
          const e = a.edits[i] || {};
          if (typeof e.path !== 'string' || !e.path.trim()) return { error: `第 ${i + 1} 处缺少 path`, index: i, hint: '批量模式 edits 数组的每一项都必须提供 path、old_string、new_string' };
          let abs = path.resolve(e.path);
          if (policy) {
            const check = await gatePath(abs, { write: true, tool: 'edit_file' }, ctx);
            if (!check.ok) return { ...check.result, index: i };
            abs = check.path;
            const nameCheck = checkFileName(abs);
            if (!nameCheck.ok) return { ...policyDenyResult(nameCheck), index: i };
          }
          const rules = await requireProjectRules(abs, ctx);
          if (rules) return rules;
          gated.push({ ...e, path: abs });
          seen.add(abs);
        }
        const files = [...seen];
        const summary = files.length === 1 ? files[0] : `${files.length} 个文件：${files.slice(0, 6).join('、')}${files.length > 6 ? ` 等 ${files.length} 个` : ''}`;
        const needApprove = files.some((f) => !preApproved('edit_file', f) && !permissions?.sessionAllowed?.('edit_file', f, approvalScope));
        if (needApprove) {
          const decision = await permissions?.requestApproval?.({ tool: 'edit_file', summary, target: files.join(',').slice(0, 500), ...approvalScope });
          if (decision !== 'allowed-once' && decision !== 'always-session') return { error: '用户拒绝了本次文件修改' };
        }
        return editFileTool({ edits: gated });
      }
      if (policy) {
        const check = await gatePath(a.path, { write: true, tool: 'edit_file' }, ctx);
        if (!check.ok) return check.result;
        a = { ...a, path: check.path };
        // 2026-11-17（规格 §3.3）：文件名合法性。D:inalcheck 里出现过名叫
        // `ids.indexOf(v)!` 的 0 字节文件——模型把代码片段当 path 传进来的结果。
        const nameCheck = checkFileName(a.path);
        if (!nameCheck.ok) return policyDenyResult(nameCheck);
      }
      const abs = path.resolve(String(a?.path || ''));
      const rules = await requireProjectRules(abs, ctx);
      if (rules) return rules;
      if (!preApproved('edit_file', abs) && !permissions?.sessionAllowed?.('edit_file', abs, approvalScope)) {
        const decision = await permissions?.requestApproval?.({ tool: 'edit_file', summary: abs, ...approvalScope });
        if (decision !== 'allowed-once' && decision !== 'always-session') return { error: '用户拒绝了本次文件修改' };
      }
      return editFileTool(a);
    },

    write_file: async (args, ctx) => {
      let a = args || {};
      if (policy) {
        const check = await gatePath(a.path, { write: true, tool: 'write_file' }, ctx);
        if (!check.ok) return check.result;
        a = { ...a, path: check.path };
        const nameCheck = checkFileName(a.path);
        if (!nameCheck.ok) return policyDenyResult(nameCheck);
      }
      const abs = path.resolve(String(a?.path || ''));
      const rules = await requireProjectRules(abs, ctx);
      if (rules) return rules;
      if (!preApproved('write_file', abs) && !permissions?.sessionAllowed?.('write_file', abs, approvalScope)) {
        const decision = await permissions?.requestApproval?.({ tool: 'write_file', summary: abs, ...approvalScope });
        if (decision !== 'allowed-once' && decision !== 'always-session') return { error: '用户拒绝了本次文件写入' };
      }
      return writeFileTool(a);
    },

    present_artifact: async (args) => {
      // 唯一没做路径校验的文件类工具（lane A 实测：可把 config.json / ~/.ssh/id_rsa 登记成产物，
      // 用户点开就经 artifact:read 读出来）→ 与读文件工具同一道敏感路径闸
      const gate = assertArtifactPath(args?.path, { policy });
      if (!gate.ok) return { error: gate.reason, path: gate.path };
      const abs = gate.path;
      let st;
      try { st = await stat(abs); } catch { return { error: '文件不存在：' + abs, hint: '先确认产物已成功生成且路径拼写正确（可用 list_dir / glob_files 核对实际输出路径）' }; }
      if (!st.isFile()) return { error: '不是文件', hint: 'present_artifact 只接受单个文件路径，不能传目录路径' };
      const ext = path.extname(abs).toLowerCase();
      if (!PREVIEW_EXTS.has(ext)) return { error: '不支持预览的类型：' + ext, hint: '可预览扩展名包含 html/png/jpg/pdf/mp4/webm/pptx/docx/md/txt/json 等；不支持的二进制文件可直接给出路径' };
      const title = String(args?.title || path.basename(abs)).slice(0, 120);
      // 0.37.6：登记的同时让右栏真的显示出来。真机：AI 说「视频好了」、也调了 present_artifact，
      // 但只在消息底部留一个 chip，用户以为它没发过来。渲染层自己判断该不该抢当前右栏
      // （后台会话不抢；同一回合已打开过产物就不再抢，免得一批交付把用户正在看的图顶掉）。
      try { onActivity?.({ kind: 'artifact-present', path: abs, title }); } catch { /* 事件失败不影响登记 */ }
      return { path: abs, name: path.basename(abs), title, size: st.size };
    },

    // ---- AI 的眼睛（2026-11-18）：看图 / 截图。图片经 __images 带出，由 agent-service 作为多模态消息发给模型 ----
    view_image: async (args) => {
      const list = (Array.isArray(args?.paths) ? args.paths : [args?.path]).filter(Boolean).slice(0, 4);
      if (!list.length) return { error: '缺少 path（要看的图片绝对路径；最多 4 张可用 paths 数组）', hint: '传入本地图片绝对路径，或传 paths 数组（≤4 张）批量查看' };
      const room = VIEW_IMAGES_PER_TURN - viewImagesUsed;
      if (room <= 0) {
        return {
          error: `本轮看图已达上限（${VIEW_IMAGES_PER_TURN} 张），这张不再附上`,
          hint: '同一产物的图不要反复看：视频先用 capture_screenshot 传 times（最多 9 个时间点）一次生成联系图看整体，只在定位到问题处看单帧；也可以直接基于已经看到的图下结论、去改代码。'
        };
      }
      const { loadImageForModel } = await import('./capture.mjs');
      const images = [];
      const meta = [];
      for (const p of list.slice(0, room)) {
        const gate = assertArtifactPath(p, { policy });
        if (!gate.ok) return { error: gate.reason, path: gate.path };
        const ext = path.extname(gate.path).toLowerCase();
        if (ext === '.svg') return { error: 'SVG 是矢量文本：用 capture_screenshot(target=该 svg 路径) 渲染成图再看', hint: '改调 capture_screenshot({ target: gate.path })，或用 read_file 读 SVG 源码' };
        try {
          const im = await loadImageForModel(gate.path);
          // 按内容 hash 去重：重抽帧/重新下载的同像素图不再重复附上（见 appendToolImages）。
          const hash = createHash('sha1').update(im.buf).digest('hex').slice(0, 16);
          const st = await stat(gate.path).catch(() => null);
          images.push({ mime: im.mime, base64: im.buf.toString('base64'), label: path.basename(gate.path), hash, path: gate.path, mtimeMs: st?.mtimeMs || 0, force: !!args?.force });
          meta.push({ path: gate.path, width: im.width, height: im.height, ...(im.original && im.original.width !== im.width ? { scaledFrom: im.original } : {}) });
        } catch (e) {
          return { error: `读不了图片 ${gate.path}：${e.message}` };
        }
      }
      viewImagesUsed += images.length;
      const clipped = list.length > images.length
        ? `本轮已达 ${VIEW_IMAGES_PER_TURN} 张上限，本次只附上 ${images.length}/${list.length} 张；剩下的拼成联系图或下轮再看。`
        : '';
      return { ok: true, images: meta, note: ['图片已附在下一条消息里，请直接看图下结论', clipped].filter(Boolean).join('；'), __images: images };
    },

    capture_screenshot: async (args) => {
      const target = String(args?.target || args?.path || args?.url || '').trim();
      if (!target) return { error: '缺少 target：本地文件路径（html/svg/pdf/pptx/docx/mp4/图片）或 http(s) 网址', hint: '传绝对路径或 http(s) URL；若要截当前内置浏览器交互页请改用 browser_screenshot' };
      const cap = await import('./capture.mjs');
      const headless = await import('./capture-headless.mjs');
      // 可用性判定（2026-11-20 改）：以前只认 Electron 主进程，纯 Node（sim / CLI / CI）下模型被告知
      // 「截图只在桌面端可用」→ 它在盲写 UI，页面 JS 崩了、无障碍文本没隐藏都看不见。
      // 现在桌面端用 BrowserWindow，其余环境自动起一个独立渲染子进程（electron 二进制 / 系统 Chrome）。
      const desktopOk = await cap.captureAvailable();
      if (!desktopOk) {
        const hn = await headless.probeCaptureBackend();
        if (!hn.ok) return { error: await headless.captureUnavailableReason() };
      }
      const width = Math.max(320, Math.min(2400, Number(args?.width) || 1280));
      const height = Math.max(240, Math.min(4000, Number(args?.height) || 800));
      // 截图存进项目的 .finalcheck/captures（%APPDATA%\FinalCheck 下的 spill 目录会被产物闸拒绝，用户点不开）
      const outDir = projectPath ? path.join(projectPath, '.finalcheck', 'captures') : path.join(os.tmpdir(), 'fc-captures');
      const captureWeb = async (target2, opts) => {
        // 桌面端优先（隐藏 BrowserWindow，快且能等 fullPage）；否则起独立渲染子进程
        if (desktopOk) return cap.captureUrl(target2, opts);
        return headless.captureBySubprocess(target2, { width: opts.width, height: opts.height, waitMs: opts.waitMs, outDir: opts.outDir });
      };
      let shot;
      let what;
      try {
        if (/^https?:\/\//i.test(target)) {
          shot = await captureWeb(target, { width, height, waitMs: Number(args?.wait_ms) || 1200, fullPage: !!args?.full_page, outDir });
          what = target;
        } else {
          const gate = assertArtifactPath(target, { policy });
          if (!gate.ok) return { error: gate.reason, path: gate.path };
          const abs = gate.path;
          const ext = path.extname(abs).toLowerCase();
          const { OFFICE_EXTS, VIDEO_EXTS, officeToPdf } = await import('./preview-convert.mjs');
          const { allowPreviewFile } = await import('./preview-allow.mjs');
          if (['.png', '.jpg', '.jpeg', '.gif', '.webp', '.bmp'].includes(ext)) {
            return tools.view_image({ path: abs });
          } else if (['.html', '.htm', '.svg'].includes(ext)) {
            shot = await captureWeb(abs, { width, height, waitMs: Number(args?.wait_ms) || 800, fullPage: !!args?.full_page, outDir });
            what = path.basename(abs);
          } else if (ext === '.pdf' || OFFICE_EXTS.has(ext)) {
            if (!desktopOk) return { error: '截 PDF / PPT / Word 需要 FinalCheck 桌面端（无界面模式没有 pdf.js 渲染层）。网页和 html/svg 截图可用，图片可以用 view_image 直接看' };
            let pdf = abs;
            if (ext !== '.pdf') {
              const cacheDir = path.join(path.dirname(process.env.FINALCHECK_CONFIG_FILE || path.join(os.tmpdir(), 'x')), 'preview-cache');
              const r = await officeToPdf(abs, { cacheDir });
              if (!r.ok) return { error: r.reason === 'no-libreoffice' ? '截 PPT/Word 需要本机安装 LibreOffice（免费）；也可以先导出成 PDF 再截' : `转换失败：${r.reason}` };
              pdf = r.pdfPath;
            }
            shot = await cap.captureSnapshot({ kind: 'pdf', pdfPath: allowPreviewFile(pdf), page: String(Number(args?.page) || 1), width: String(width) }, { outDir });
            const [n, total] = String(shot.info).split('/');
            what = `${path.basename(abs)} 第 ${n}/${total} 页`;
          } else if (VIDEO_EXTS.has(ext)) {
            const url = `fc-media://local/${encodeURIComponent(abs)}`;
            const num = (x) => { const s = String(x).trim(); return s ? Number(s) : NaN; };
            const times = (Array.isArray(args?.times) ? args.times : String(args?.times ?? '').split(','))
              .map(num).filter((n) => Number.isFinite(n) && n >= 0).slice(0, 9);
            const wanted = times.length ? times : [Number(args?.time) || 0];
            // 0.38.1：有 ffmpeg 就直出（抽帧/拼图亚秒级），没有或失败再回退隐藏窗口渲染。
            const fast = await cap.captureVideoFrames({ file: abs, times: wanted, width, outDir });
            if (fast) {
              shot = fast;
              const [nframes, dur] = String(shot.info).split('/');
              if (fast.grid) {
                what = `${path.basename(abs)} 联系图 ${nframes}（${fast.grid.cols} 列 × ${fast.grid.rows} 行，按行依次 ${fast.grid.times.join('/')}s）/ 共 ${dur}s`;
              } else {
                what = `${path.basename(abs)} @ ${wanted[0]}s / 共 ${dur}s`;
              }
            } else if (times.length > 1) {
              // 一次多帧拼一张联系图：先整体看节奏/构图，定位到问题再单独看那一帧。
              shot = await cap.captureSnapshot({ kind: 'video', url, times: times.join(','), cols: String(Number(args?.cols) || 0), width: String(width) }, { outDir });
              const [nframes, dur] = String(shot.info).split('/');
              what = `${path.basename(abs)} 联系图 ${nframes}（${times.join('/')}s）/ 共 ${dur}s`;
            } else {
              shot = await cap.captureSnapshot({ kind: 'video', url, time: String(wanted[0]), width: String(width) }, { outDir });
              const [t0, dur] = String(shot.info).split('/');
              what = `${path.basename(abs)} @ ${t0}s / 共 ${dur}s`;
            }
          } else {
            return { error: `不支持截图的类型：${ext}（支持 html/svg/pdf/pptx/docx/mp4/webm/mov/图片 与 http(s) 网址）`, hint: '纯文本/代码文件请用 read_file 查看，内置浏览器页面请用 browser_screenshot' };
          }
        }
      } catch (e) {
        return { error: `截图失败：${e.message}` };
      }
      return {
        ok: true, path: shot.file, title: `截图：${what}`, width: shot.width, height: shot.height,
        note: '截图已附在下一条消息里，请直接看图检查（文字溢出/重叠、对齐、配色、内容是否正确）',
        __images: [{ mime: shot.mime, base64: shot.buf.toString('base64'), label: what }],
      };
    },

    remember_project: async (args) => {
      // 2026-11-17 决策 2：记忆跟**目录**走，不跟会话走。
      // 你在这个项目里顺手改了另一个项目的代码时，那条记忆应该写进**被改的那个项目**，
      // 否则下次审那个项目时它看不到，而当前项目的记忆里多了一条无关内容。
      // args.dir 可选：不传 = 当前会话绑定的项目（旧行为不变）。
      const targetDir = String(args?.dir || '').trim() || projectPath || '';
      if (!targetDir) return { error: '缺少目标目录：请传 dir（要记住的那个项目根）或先绑定项目', hint: '显式传入 dir 参数（项目根目录绝对路径）再重试 remember_project' };
      const resolvedDir = path.resolve(targetDir);
      if (policy) {
        const check = assertPathAllowed(policy, path.join(resolvedDir, 'AGENTS.md'), { write: true, tool: 'remember_project' });
        if (!check.ok) return policyDenyResult(check);
      }
      const { rememberProject } = await import('./project-memory.mjs');
      try {
        const r = await rememberProject(resolvedDir, args?.fact, { kind: args?.kind, replace: args?.replace });
        return { ...r, dir: resolvedDir };
      } catch (e) {
        return { error: e.message };
      }
    },

    run_workflow: async (args) => {
      if (typeof runWorkflow !== 'function') return { error: '当前通道不支持工作流（需要在桌面端运行）' };
      // 确定性兜底：模型没给 steps 也没给 script 时，不退化成「steps 不能为空」，
      // 而是把「先判断任务形状再选表示」的判定口径原样回给模型，让它带着参数重试。
      // 0.26 统一写法：nodes（一张流程图，depends_on 决定先后，互不依赖的一起跑）。
      // 编译后交给原引擎：全是普通节点 → DAG 引擎；含扇出/闸/循环等 → DSL 引擎按依赖图并行。
      const rawNodes = args?.nodes;
      const hasNodes = rawNodes != null && !(Array.isArray(rawNodes) && rawNodes.length === 0) && !(typeof rawNodes === 'string' && !rawNodes.trim());
      if (hasNodes) {
        const { compileNodes } = await import('./workflow-nodes.mjs');
        const c = compileNodes(rawNodes);
        if ('error' in c) return { error: t('工作流节点有问题：{error}。改好 nodes 后重新调用 run_workflow。', { error: c.error }), hint: '检查每个节点的 id（唯一）、name（4-10 字职位名）、depends_on（无环）及特殊节点必填字段' };
        const payload = c.mode === 'steps'
          ? { goal: args?.goal, steps: c.steps }
          : { goal: args?.goal, script: c.script, dag: c.dag };
        if (args?.concurrency != null) payload.concurrency = args.concurrency;
        const r = await runWorkflow(payload);
        if (!r || r.error || !Array.isArray(r.results)) return r;
        const per = Math.max(800, Math.min(3000, Math.floor(14000 / Math.max(1, r.results.length))));
        return {
          ...r,
          results: r.results.map((x) => ({
            ...x,
            content: String(x.content || '').slice(0, per),
            ...(String(x.content || '').length > per ? { contentTruncated: true } : {})
          }))
        };
      }
      // 旧写法（steps / script）照常可用：老会话、老提示词里写的都还能跑
      const filledSteps = Array.isArray(args?.steps) && args.steps.length > 0;
      const rawScript = args?.script;
      const hasScript = rawScript != null
        && !(Array.isArray(rawScript) && rawScript.length === 0)
        && !(typeof rawScript === 'string' && !rawScript.trim());
      if (!filledSteps && !hasScript) {
        return {
          error: t('没有给 nodes。用 nodes 画一张流程图再调用 run_workflow：每个节点 {id, name, prompt, depends_on}，互不依赖的写 depends_on: [] 会一起跑；要按上游清单分身用 type:"fanout"（over 写上游节点 id）。')
        };
      }
      // steps / script 互斥透传：以前这里把 steps 强制成 [] 并丢掉 script，导致 script 模式永远走 steps 分支
      const payload = { goal: args?.goal };
      if (filledSteps) {
        payload.steps = args.steps;
      } else if (args?.script != null) {
        let script = args.script;
        if (typeof script === 'string') {
          try { script = JSON.parse(script); } catch { return { error: 'script 必须是数组：JSON 解析失败' }; }
        }
        if (!Array.isArray(script)) return { error: 'script 必须是数组（受限脚本指令列表）' };
        payload.script = script;
      }
      const r = await runWorkflow(payload);
      // 子代理产出可能很长：压到 14k 内联回给主 agent（否则会被「头+尾」截断，后面几步的结果主 agent 根本看不到）
      if (!r || r.error || !Array.isArray(r.results)) return r;
      const per = Math.max(800, Math.min(3000, Math.floor(14000 / Math.max(1, r.results.length))));
      return {
        ...r,
        results: r.results.map((x) => ({
          ...x,
          content: String(x.content || '').slice(0, per),
          ...(String(x.content || '').length > per ? { contentTruncated: true } : {})
        }))
      };
    },

    run_command: async (args, ctx) => {
      // 每次执行前审批（deepseek-harness 语义）：会话内已 always-session 同一命令前缀的免批；
      // rejected/超时/非法值 → denied，给人话错误。灾难命令拦截仍在 shell.mjs 兜底。
      // signal（可选）：由 agent-service 经工具 ctx 注入，用户点「停止」后 1s 内真正杀掉命令进程树。
      const toolSignal = ctx?.signal || signal || null;
      const cmd = String(args?.command ?? '');
      if (toolSignal?.aborted) return CANCELLED_RESULT();
      let runCwd = args?.cwd;
      let policyApproved = false; // 0.33.9：用户已经在越界提问里同意了这条命令 → 后面的普通审批不再重复问
      if (policy) {
        // 第 1+2 层（决策 3，2026-11-16）：命令正文里的字面路径——敏感路径 / 项目外路径。
        // 0.33.9 起这几类不再直接拒绝，而是**问用户**（一条命令只问一次）；灾难黑名单、只读模式照旧拒绝。
        const cmdCheck = checkCommand(policy, cmd);
        if (!cmdCheck.ok) return policyDenyResult(cmdCheck);
        const escalate = async (check, extra = {}) => {
          if (check.ok || policyApproved) return null;
          // 0.34.0：命令类授权记在「程序 + 命中的那个路径」上（check.target 由 policy.mjs 带上），
          // 不再按整条命令原文——否则部署时十条写法各异的 ssh/scp 会各问一遍。
          const r = await askPolicyOverride(check, { tool: 'run_command', command: cmd, target: check.target, ...extra, ctx });
          if (toolSignal?.aborted) return CANCELLED_RESULT();
          if (!r.ok) return r.result;
          policyApproved = true;
          return null;
        };
        const pathsCheck = checkCommandPaths(policy, cmd, runCwd);
        const blockedPaths = await escalate(pathsCheck);
        if (blockedPaths) return blockedPaths;
        // 第 3 层：cwd 走路径边界检查（未传时默认落到项目根）
        const cwdCheck = assertCwd(policy, runCwd);
        if (!cwdCheck.ok) {
          const blockedCwd = await escalate(cwdCheck);
          if (blockedCwd) return blockedCwd;
          if (!isEscalatable(cwdCheck)) return policyDenyResult(cwdCheck);
          runCwd = cwdCheck.target || path.resolve(String(runCwd));
        } else if (cwdCheck.path) runCwd = cwdCheck.path;
        // 沙箱的 WRITE_RESTRICTED 令牌不过滤 DELETE（实测 del 能删项目外文件），这条在应用层兜。
        const deleteCheck = checkDestructiveTargets(policy, cmd, runCwd);
        if (!deleteCheck.ok) {
          // 删项目外：就算前面已经同意过「访问」，删除也要单独再确认一次
          if (policyApproved && isEscalatable(deleteCheck)) policyApproved = false;
          const blockedDelete = await escalate(deleteCheck);
          if (blockedDelete) return blockedDelete;
        }
      }
      // 读源码 / 搜代码改道到 read_file / grep_code（工具描述早就写了「违反会被应用层拒绝」，这里才真正落实）。
      // 放在路径闸之后：越界/敏感路径必须先按安全原因拒绝，而不是被说成「换个工具就行」
      const reroute = shellReadRedirect(cmd);
      if (reroute) return { error: reroute.message, redirect: reroute.kind === 'read' ? 'read_file' : 'grep_code' };
      const rules = await requireProjectRules(runCwd || projectPath, ctx);
      if (rules) return rules;
      // 审批参数模式：单段命令看前两个 token；含 && || | ; & 换行的复合命令看整条，
      // 避免「本会话允许 git status」把 `git status && curl … | sh` 一起放行。
      const pattern = typeof permissions?.approvalPatternFor === 'function'
        ? permissions.approvalPatternFor(cmd)
        : (typeof permissions?.commandPrefix === 'function' ? permissions.commandPrefix(cmd) : cmd);
      if (!policyApproved && !preApproved('run_command', pattern) && !permissions?.sessionAllowed?.('run_command', pattern, approvalScope)) {
        if (toolSignal?.aborted) return CANCELLED_RESULT();
        // 0.37.7：多带一个完整的 command（未截断）。自动回合用它判「是不是只读命令」——
        // 以前那里只能拿到 summary（截断到 300 字），长命令就能「前 300 字像 ffprobe、后面挂 rm」逃过审批。
        const decision = await permissions?.requestApproval?.({ tool: 'run_command', summary: cmd.slice(0, 300), command: cmd, target: pattern, ...approvalScope });
        if (toolSignal?.aborted) return CANCELLED_RESULT(); // 审批期间被停止：命令不执行
        if (decision !== 'allowed-once' && decision !== 'always-session') {
          return { error: '用户拒绝了本次命令执行' };
        }
      }
      // 子进程只拿脱敏后的环境变量快照：密钥类变量按名字剥除（removed 只记名字，不记值）
      const { env } = scrubEnv(process.env);
      // background:true = 起常驻服务后立刻返回（不让父命令等子进程退出）；
      // 其余命令走空闲输出看门狗：连续 idle 毫秒无输出才转后台，长任务只要还在输出就不设上限。
      // 0.29.3：模拟键鼠/前台类命令纳入 CU 权限——否则一条 run_command 就能绕过 computer_* 的
      // 三层防线（tier/授权/前台复核；基准 r5/r6 实测会话用它自写注入脚本绕空了安全层，还把
      // 微信搞锁死）。AttachThreadInput/SetWindowsHookEx 无条件拒绝：输入队列纠缠会把目标
      // 应用锁到无法点击。误伤防护：仅在命令处于「编译/执行」上下文（Add-Type/csc/powershell/
      // python/ctypes/rundll32/cscript）且注入关键词同时出现时拦截——纯 grep/检索这些词不拦。
      // 0.29.7：关键词可能不在命令行而在被引用的脚本文件里（真机实证：powershell -File
      // final_send.ps1，命令行干净、文件里全是 SendInput）。命令行命中编译/执行上下文时，把
      // -File/-f 引用的本地脚本与内联 heredoc 正文一并纳入同一对判定；文件读不到 → 放行（保持现状）。
      // 0.29.3–0.30.0 的这两组判定（模拟键鼠 / 改变窗口状态）抽成了 desktopBypassVerdict：
      // 0.37.0 起「命令监听器」在创建时也要过同一道——监听器是每隔一阵就在后台重跑的命令，
      // 不设防的话等于开了一条「设一次、以后每次自动注入」的绕路。判定逻辑本身一字未改。
      const bypass = await desktopBypassVerdict(cmd, runCwd, getDesktopToolsAsync);
      if (bypass) return bypass;
      const idleMs = args?.idle_ms ?? args?.idleMs ?? commandIdleMs ?? DEFAULT_COMMAND_IDLE_MS;
      // 0.30.4：窗口探测配额——computer_screenshot target:"window" 已返回 hwnd/rect，
      // 再单独 Get-Process/tasklist/Add-Type 查窗口是纯浪费（真机实测一轮跑了 21 次 run_command）。
      // 0.34.5：只在「本回合已经在做桌面操作」（成功截过图）时才限额——用户实测：开发微信导出工具、
      // 查 llama-server 有没有在跑这类正常开发里的 Get-Process / ctypes 被反复拒，一个会话撞了几十次。
      // 跑项目里的脚本文件（python x.py / node x.mjs）也不算探测。
      if (cuWorkflowUsed.cuActive && isProbeCommand(cmd) && !runsScriptFile(cmd)) {
        const dt = await getDesktopToolsAsync().catch(() => null);
        if (!dt?.computerUse?.isUnrestricted?.()) {
          const probeVerdict = checkProbeBudget({ used: cuWorkflowUsed, budget: cuWorkflowBudget, command: cmd });
          if (!probeVerdict.allowed) {
            return { error: probeVerdict.error, deniedBy: probeVerdict.deniedBy, hint: probeVerdict.hint };
          }
          cuWorkflowUsed.probes += 1;
        }
      }
      const sandboxMode = policy?.mode || 'off';
      // 沙箱默认关闭（2026-11-17 决策，理由见 sandboxEnabled 注释）：
      // 命令统一走宿主机 Git Bash，一种 shell、一套语法。
      const sandboxOn = sandboxEnabled({ aclSandbox });
      const compat = sandboxCompatible(cmd);
      const sandbox = !sandboxOn || !compat.compatible ? null : createSandboxedRun({
        workspaceRoot: projectPath || runCwd,
        policyMode: sandboxMode,
        command: cmd,
        cwd: runCwd,
        sandboxAppRoot: shellAppRoot
      });
      if (!sandbox && sandboxOn) {
        return {
          error: !compat.compatible
            ? `沙箱不支持这条命令（${compat.reason}）；FINALCHECK_ACL_SANDBOX=on（或 config aclSandbox:true） 已拒绝在宿主机执行`
            : `沙箱不可用（${sandboxAvailability().error || '平台不支持'}），FINALCHECK_ACL_SANDBOX=on（或 config aclSandbox:true） 已拒绝在宿主机执行`,
          deniedBy: 'policy'
        };
      }
      // 0.33.5 后台任务：只有主 agent 有 bgTasks（子代理 / 工作流的命令照旧前台等）。
      // yield_ms：模型可以调大（明确要原地等结果）或传 0（这条必须等完）。
      const yieldRaw = args?.yield_ms ?? args?.yieldMs;
      const yieldMs = bgTasks ? (yieldRaw === undefined || yieldRaw === null ? Number(commandYieldMs) || 0 : Math.max(0, Number(yieldRaw) || 0)) : 0;
      // 0.34.6（用户：「所有的东西都要有目的」）：转后台的命令必须带一句人话目的（label），
      // 任务面板和完成通知都显示它；模型没传时退回原始命令，不额外猜。
      const bgLabel = String(args?.label || args?.description || '').trim() // 0.35.1：也认 Claude Code 风格的 description.replace(/\s+/g, ' ').slice(0, 80);
      const onDetach = bgTasks ? ({ pid, reason, stdout, stderr, kill }) => {
        const r = bgTasks.start({ sessionId, kind: 'command', title: bgLabel || cmd.replace(/\s+/g, ' ').slice(0, 160), command: cmd, detail: String(runCwd || ''), pid, stop: kill });
        if (r?.error) return null;
        const id = r.id;
        if (stdout) bgTasks.append(id, stdout);
        if (stderr) bgTasks.append(id, stderr);
        const secs = Math.max(1, Math.round((reason === 'idle' ? idleMs : yieldMs) / 1000));
        const bgNote = reason === 'background'
          ? `已在后台启动（PID=${pid}），登记为后台任务 ${id}。它退出时系统会自动通知你；要停止用 background_task(action:"stop", id:"${id}")。`
          : `命令${reason === 'idle' ? `已 ${secs}s 没有输出` : `跑了 ${secs}s`} 还没结束，已转为后台任务 ${id}（PID=${pid}，进程没停，输出继续收集）。`
            + '不要轮询：它结束时系统会自动把退出码和输出发给你。现在可以先做别的事；如果接下来必须等它的结果、又没有别的可做，就直接结束本轮回复，告诉用户你在等什么（用户可以继续和你聊别的）。'
            + `想看进度用 background_task(action:"output", id:"${id}")；确实要原地等就用 action:"wait"。`;
        return {
          taskId: id,
          note: bgNote,
          onData: (s) => bgTasks.append(id, s),
          onExit: (code) => bgTasks.finish(id, { status: code === 0 ? 'done' : 'failed', exitCode: code })
        };
      } : null;
      const result = await runCommandWithSignal(cmd, {
        cwd: runCwd,
        timeoutMs: args?.timeout_ms,
        idleMs,
        background: args?.background === true,
        env,
        signal: toolSignal,
        sandbox,
        shellAppRoot,
        onActivity,
        detachMs: yieldMs,
        onDetach
      });
      // Do not retry with DETACHED_PROCESS or a visible console. A failed
      // restricted child stays a failure instead of opening a window or rerunning
      // a command after cancellation/timeout.
      if (sandbox && isDllInitFailure(result)) {
        result.sandboxFailure = 'dll-init';
        result.stderr = `[沙箱受限进程初始化失败；已停止，未切换到可见控制台]\n${result.stderr || ''}`;
      }
      // 只有「用户显式要求沙箱」时才提示跳过/不可用（默认关闭时不打扰，也不冒充有保护）
      if (sandboxOn && sandboxMode !== 'off' && !sandbox) {
        if (!compat.compatible) result.sandboxSkip = compat.reason;
        else result.sandboxWarning = `写/删沙箱不可用（${sandboxAvailability().error || '平台不支持'}）；本条命令在宿主机执行`;
      }
      return result;
    }
  };

  // ---- 桌面操作 + 浏览器操作（2026-11-21）：只给主 agent（子代理没有这两个模块的引用）----
  // 桌面操作的每一步都要过 tier/授权闸（在 computer-use.mjs 里），这里只做参数整理与结果包装。
  //
  // 为什么 handler 无条件注册、内部 await 懒加载：
  //   AGENT_TOOLS_SCHEMA 是静态常量，模型**始终**能看到这 11 个工具的名字和描述。
  //   如果这里因为「模块还没加载完」就不注册 handler，模型第一轮调用会撞「unknown tool」，
  //   而第一轮恰恰是最常见的场景（用户说「帮我操作 Word」）。
  //   所以：工具表里有 = 一定能调，加载失败时 handler 返回可读原因。
  if (getDesktopToolsAsync) {
    const withDesktopTool = (key, handler) => async (args, ctx) => {
      // 0.33.4：桌面操控闸——用户没要求操控电脑 / 用户按了停止，computer_* 一律拒绝（不碰前台、不进 CU 模式）
      if (key === 'computerUse' && typeof desktopGate === 'function') {
        const deny = desktopGate();
        if (deny) return deny;
      }
      let dt;
      try { dt = await getDesktopToolsAsync(); } catch { /* 模块加载失败 */ }
      const engine = dt?.[key];
      if (!engine) {
        return {
          error: '桌面操作/浏览器操作在当前环境不可用（需要 FinalCheck 桌面端；'
            + '测试台与纯 Node 环境没有 Electron 的 desktopCapturer / BrowserWindow）'
        };
      }
      return handler(engine, args, ctx);
    };

    // 桌面操控与浏览器工具核心已拆至 ./tools/cu-tools.mjs 与 ./tools/browser-tools.mjs
    let cuTools = null;
    const captureComputerScreenshot = async (computerUse, args) => {
      const step = await cuTools.captureComputerScreenshotRaw(computerUse, args);
      if (step.early) return step.early;
      const { r, canAct, notes } = step;
      cuWorkflowUsed.cuActive = true;
      return {
        ok: true,
        width: r.width,
        height: r.height,
        region: r.region ?? null,
        windowRect: r.windowRect ?? null,
        windowSource: r.windowSource ?? null,
        ...(r.grid ? { grid: r.grid } : {}),
        ...(r.targetHwnd ? { hwnd: r.targetHwnd } : {}),
        ...(Array.isArray(r.elements) && r.elements.length
          ? {
              elements_count: r.elements.length,
              elements: r.elements.map((e) => `${e.ref} [${e.type}] ${e.name} (${e.x},${e.y})`)
            }
          : {}),
        screenshot_id: canAct ? r.screenshotId : null,
        canAct,
        observationOnlyReason: r.observationOnlyReason,
        foreground: r.foreground,
        ...(r.frameStream ? { frameStream: r.frameStream } : {}),
        note: notes,
        path: (await saveToolShotAsync(r.buf, r.mime, 'desktop')) || undefined,
        __images: [{ mime: r.mime, base64: r.buf.toString('base64'), label: `桌面截图 ${r.source?.name || ''}`.trim() }]
      };
    };
    cuTools = registerComputerUseTools({
      tools,
      withDesktopTool,
      getDesktopToolsAsync,
      getBrowserRealAsync,
      askUser,
      cuWorkflowUsed,
      cuWorkflowBudget,
      saveToolShotAsync,
      captureScreenshotImpl: captureComputerScreenshot
    });
    tools.computer_screenshot = cuTools.computer_screenshot;
    tools.computer_request_access = cuTools.computer_request_access;
    tools.computer_action = withDesktopTool('computerUse', async (computerUse, args) => {
      const redirect = await cuTools.blockedByRealEdge('computer_action');
      if (redirect) return redirect;
      const { action: rawAction, screenshot_id: screenshotId, scale: _scale, observe, wait_for: waitFor, ...params } = args || {};
      const action = String(rawAction || '').trim();
      if (!action) return { error: '缺少 action' };
      if (waitFor != null) {
        const { validateWaitFor } = await import('./wait-for.mjs');
        const bad = validateWaitFor(waitFor);
        if (bad) return { error: bad };
      }
      const r = await computerUse.performAction(action, { ...params, screenshotId });
      if (!r.ok) return { ...r, error: r.error || '桌面动作失败' };
      const result = { ...r, foreground: r.foregroundAtAction };
      if (waitFor != null && typeof computerUse.waitFor === 'function') {
        try {
          const waited = await computerUse.waitFor(waitFor);
          result.wait = waited;
          if (waited?.timedOut) {
            result.note = `${String(result.note || '').trim()} 等待界面变化超时（${waited.elapsedMs}ms）：动作是否生效请重新截图确认。`.trim();
          } else if (waited?.matched) {
            result.note = `${String(result.note || '').trim()} 已等到界面变化。`.trim();
          }
        } catch (e) {
          result.waitError = { error: e?.message || String(e) };
        }
      } else if (waitFor != null) {
        result.waitError = { error: '当前环境不支持等待条件' };
      }
      if (observe !== true && !(cuTools.isLiveStreamRunning(computerUse) && observe !== false)) return result;
      return cuTools.attachObserveAfterAction(computerUse, result);
    });
    tools.computer_sequence = cuTools.computer_sequence;

    const browserTools = registerBrowserTools({
      tools,
      withDesktopTool,
      getBrowserRealAsync,
      browserSessionPolicy,
      onBrowserFirstUse,
      browserUserDataDir,
      choiceStore,
      ensureViewHostAsync,
      askUser,
      onActivity,
      permissions,
      preApproved,
      approvalScope,
      saveToolShotAsync,
      resolveSessionPolicyImpl: async () => {
        let sessPolicy = null;
        if (typeof browserSessionPolicy === 'function') {
          try { sessPolicy = await browserSessionPolicy(); } catch { sessPolicy = null; }
        }
        return sessPolicy;
      },
      navigateLocalImpl: async (browserUse, url, args, { chosenMode, sessPolicy }) => {
        const wantPolicy = chosenMode
          ? { mode: chosenMode, chosen: true, persistent: chosenMode === 'persistent', partition: resolvePartition(chosenMode === 'persistent') }
          : sessPolicy;
        const r = await browserUse.navigate(url, {
          show: args?.show === true,
          width: args?.width,
          height: args?.height,
          waitMs: Number(args?.wait_ms) || 0,
          observe: args?.observe !== false,
          ...(wantPolicy ? { policy: wantPolicy } : {})
        });
        return { r, mode: wantPolicy?.mode || 'oneshot' };
      },
      askRealConsentImpl: (purpose) => askUser(buildRealConsentPrompt({ purpose }), {}),
      saveEdgeShotImpl: async (r) => {
        const saved = await saveToolShotAsync(r.buf, r.mime, 'edge');
        return saved;
      },
      saveBrowserShotImpl: async (r) => {
        const saved = await saveToolShotAsync(r.buf, r.mime, 'browser');
        return saved;
      },
      clickLabelImpl: (a) => ({ label: typeof a?.action_summary === 'string' ? a.action_summary.slice(0, 40) : '' })
    });
    tools.browser_navigate = browserTools.browser_navigate;
    tools.browser_read_text = browserTools.browser_read_text;
    tools.browser_scroll = browserTools.browser_scroll;
    tools.browser_press = browserTools.browser_press;
    tools.browser_hover = browserTools.browser_hover;
    tools.browser_back = browserTools.browser_back;
    tools.browser_tabs = browserTools.browser_tabs;
    tools.browser_disconnect_real = (args) => browserTools.disconnectReal({ closeBrowser: args?.close_browser === true });
  }
  // 回合中途提问：只有主 agent 的 createAgentTools 会传 askUser（子代理/工作流 gate 不传），
  // 工具表与 schema 两层都不给子代理，避免并行子代理同时弹多张卡。
  if (typeof askUser === 'function') {
    tools.ask_user = async (args, ctx) => {
      const r = await askUser(args || {}, ctx);
      if (r && !r.error) askedThisTurn = true;
      return r;
    };
  }

  // 轻量子代理（0.26，对齐 Claude Code 的 Agent 工具）：只给主 agent（spawnAgent 由 ipc-agent 注入，
  // 子代理 schema 不含该工具，不会套娃）。这里只做参数校验，派活与 transcript 由 ipc-agent 负责。
  if (typeof spawnAgent === 'function') {
    tools.spawn_agent = async (args, ctx) => {
      const a = args || {};
      const prompt = String(a.prompt ?? '').trim();
      if (!prompt) return { error: t('spawn_agent 缺少 prompt：写清子代理要做什么、范围、交回什么') };
      const type = ['explore', 'general', 'verify', 'browser'].includes(a.type) ? a.type : 'explore';
      const description = String(a.description ?? '').trim().slice(0, 40) || prompt.replace(/\s+/g, ' ').slice(0, 16);
      // 0.33.1 worktree 隔离：只对可改文件的 general 有意义（explore / verify 本来就只读）
      const isolation = a.isolation === 'worktree' && type === 'general' ? 'worktree' : null;
      // 0.33.5：background:true = 派出去就不等，主 agent 接着干活；子代理做完系统自动送回报告
      const background = a.background === true && !!bgTasks;
      const browserIsolation = type === 'browser' && a.browser_isolation === 'isolated' ? 'isolated' : 'shared';
      return spawnAgent({ description, prompt, type, ...(isolation ? { isolation } : {}), ...(background ? { background: true } : {}), ...(type === 'browser' ? { browserIsolation } : {}) }, ctx || {});
    };
  }

  // 0.33.5 后台任务查询 / 等待 / 停止（只给主 agent）
  if (bgTasks) {
    tools.background_task = async (args, ctx) => {
      const a = args || {};
      const action = String(a.action || 'list');
      const id = String(a.id || a.task_id || '').trim();
      if (action === 'list') {
        const items = bgTasks.list(sessionId).map(({ id: tid, kind, title, status, ms, exitCode, pid }) => ({ id: tid, kind, title, status, secs: Math.round(ms / 1000), ...(exitCode !== undefined ? { exitCode } : {}), ...(pid ? { pid } : {}) }));
        return { tasks: items, note: items.length ? '' : '当前会话没有后台任务' };
      }
      // 0.34.7 一起等多个（并行跑的几个脚本 / 子代理）：同时等，全部结束或超时才返回
      if (action === 'wait' && Array.isArray(a.ids) && a.ids.length) {
        const ids = [...new Set(a.ids.map((x) => String(x || '').trim()).filter(Boolean))].slice(0, 20);
        const ms = Math.max(1000, Math.min(600000, Number(a.timeout_ms) || 120000));
        const mine = ids.filter((x) => bgTasks.get(x)?.sessionId === String(sessionId ?? ''));
        const missing = ids.filter((x) => !mine.includes(x));
        const waited = await Promise.all(mine.map((x) => bgTasks.wait(x, ms, ctx?.signal || signal || null).then((r) => [x, r])));
        const undelivered = bgTasks.takeUndelivered(sessionId, mine);
        const tasks = waited.map(([x, r]) => {
          if (!r.done) return { id: x, status: 'running' };
          const notice = undelivered.find((n) => n.id === x);
          return { id: x, status: r.task.status, ...(r.task.exitCode !== undefined ? { exitCode: r.task.exitCode } : {}), result: notice?.notice || bgTasks.noticeText(x) };
        });
        const running = tasks.filter((x) => x.status === 'running').length;
        return { tasks, ...(missing.length ? { missing } : {}), ...(running ? { note: `还有 ${running} 个没结束（等了 ${Math.round(ms / 1000)}s）。它们结束时系统会自动通知你。` } : {}) };
      }
      if (!id) return { error: 'background_task 缺少 id（先用 action:"list" 看有哪些）' };
      const info = bgTasks.get(id);
      if (!info || info.sessionId !== String(sessionId ?? '')) return { error: `没有这个后台任务：${id}` };
      if (action === 'output') {
        return { id, status: info.status, secs: Math.round(info.ms / 1000), output: bgTasks.output(id, { tail: Number(a.tail_chars) || 8000 }), ...(info.result ? { report: info.result } : {}) };
      }
      if (action === 'stop') return { id, ...bgTasks.stop(id, { by: 'model' }) };
      // 主 agent 给后台子代理改方向：直接中断当前这一轮，用新指示开一个新回合（和界面 Steer 按钮同一语义）。
      // 已做的工作不丢：新回合的提示里带上原任务 + 上一轮中断前的进度摘要。
      if (action === 'steer') {
        const message = String(a.message ?? a.text ?? a.steer ?? '').trim();
        if (!message) return { error: 'steer 需要 message：写清要子代理改做什么 / 补充什么' };
        const r = bgTasks.steer(id, message);
        if (!r.ok) return { id, error: r.error };
        return { id, ok: true, steering: true, note: '已中断子代理当前这一轮，正在用这条新指示开新回合（原任务 + 上一轮进度摘要会带进新回合）。它跑完照常通知你。' };
      }
      if (action === 'wait') {
        const ms = Math.max(1000, Math.min(600000, Number(a.timeout_ms) || 120000));
        const r = await bgTasks.wait(id, ms, ctx?.signal || signal || null);
        if (!r.done) return { id, status: 'running', note: `等了 ${Math.round(ms / 1000)}s 还没结束。它结束时系统会自动通知你，不必一直等。` };
        // 已经原地等到了：结果直接给，不再另发通知
        const notice = bgTasks.takeUndelivered(sessionId, [id]).find((x) => x.id === id);
        return { id, status: r.task.status, ...(r.task.exitCode !== undefined ? { exitCode: r.task.exitCode } : {}), result: notice?.notice || bgTasks.noticeText(id) };
      }
      return { error: `未知 action：${action}（可用 list / output / wait / stop）` };
    };
  }

  // 0.35.1 定时唤醒（对齐 Claude Code 的 ScheduleWakeup）：说「过 N 分钟回来看」就真的设一个，
  // 到点系统以一条消息叫醒本会话。只给主 agent（wakeups 由 ipc-agent 注入）。
  if (wakeups && typeof wakeups.add === 'function') {
    tools.schedule_wakeup = async (args) => {
      const a = args || {};
      const action = String(a.action || 'add');
      if (action === 'list') return { wakeups: await wakeups.list() };
      if (action === 'cancel') {
        const id = String(a.id || '').trim();
        if (!id) return { error: 'cancel 需要 id（先用 action:"list" 看）' };
        return await wakeups.remove(id);
      }
      if (action !== 'add') return { error: `未知 action：${action}（可用 add / list / cancel）` };
      const minutes = Number(a.delay_minutes);
      if (!Number.isFinite(minutes) || minutes < 1) return { error: 'delay_minutes 至少 1 分钟' };
      if (minutes > 7 * 24 * 60) return { error: 'delay_minutes 最多 7 天' };
      const what = String(a.prompt || '').trim();
      if (!what) return { error: '缺少 prompt：写清到点后要做什么（如「看训练日志最后 50 行，确认 loss 在降、显存没顶满」）' };
      const label = String(a.label || what).replace(/\s+/g, ' ').trim().slice(0, 60);
      const times = Math.max(1, Math.min(100, Math.floor(Number(a.times) || 1)));
      // wakeups.repeat：0=只跑一次；正整数=总共跑几次（advanceDue 每跑一次减一）
      const r = await wakeups.add({
        prompt: `【定时唤醒】这是你之前用 schedule_wakeup 设的检查，不是用户的新消息。\n要做的事：${what}`,
        delayMs: Math.round(minutes * 60000),
        repeat: times === 1 ? 0 : times,
        label
      });
      if (!r?.ok) return { error: r?.error || '定时唤醒没建成' };
      return { ok: true, id: r.item.id, label, first_in_minutes: minutes, times, note: times > 1 ? `每 ${minutes} 分钟一次，共 ${times} 次；不需要了用 action:"cancel"。` : '到点系统会叫醒你。' };
    };
  }

  // 0.37.0 监听器：用户说「帮我盯着这个仓库的 issue」「留意这个脚本的输出」时真的设上——
  // 不设，回合一结束就没有任何东西替它看着。有新内容时调度器把正文送回本会话，触发一个只读回合。
  // 只给主 agent（listeners 由 ipc-agent 注入）；无人值守回合的工具表按白名单过滤，里面没有它，
  // 所以监听器触发的回合不能再建监听器。
  if (listeners && typeof listeners.add === 'function') {
    tools.listener = async (args) => {
      const a = args || {};
      const action = String(a.action || 'add');
      if (action === 'list') return { listeners: await listeners.list() };
      if (action === 'cancel') {
        const id = String(a.id || '').trim();
        if (!id) return { error: 'cancel 需要 id（先用 action:"list" 看）' };
        return await listeners.remove(id);
      }
      if (action !== 'add') return { error: `未知 action：${action}（可用 add / list / cancel）` };
      const type = String(a.type || 'github-issues');
      // every_minutes 是分钟数（工具 schema 里没有单位），不能直接丢给 parseEvery
      const every = parseEveryMinutes(a.every_minutes);
      if (!every.ok) return { error: every.error };
      let command = '';
      if (type === 'command') {
        // 命令监听器 = 以后每隔一阵就在用户电脑上**自动**跑这条命令，所以按 run_command 的口径把关：
        // 只读模式 / 策略黑名单 → 桌面操作绕路检测（strict：不看桌面操作授权，授权会过期而监听器不会）
        // → 审批一次（审批条上写明是定时执行）。完全权限模式下的行为和 run_command 一致（不再询问）：
        // 用户选了完全权限就是接受了这一点。
        command = String(a.command ?? '').trim();
        if (!command) return { error: 'command 监听器需要 command：要定时执行的命令' };
        if (policy) {
          const cmdCheck = checkCommand(policy, command);
          if (!cmdCheck.ok) return { error: cmdCheck.reason, deniedBy: 'policy' };
        }
        const bypass = await desktopBypassVerdict(command, projectPath, getDesktopToolsAsync, { strict: true });
        if (bypass) return bypass;
        const target = `listener:${command}`;
        // 和 run_command 同一套免审口径：hook 批准后的一次性免审券先消费掉（不消费就能在同一轮里被复用），
        // 再看「本会话总是允许」里有没有同一条命令
        const grantedOnce = permissions?.consumeGrant?.('listener', target, approvalScope) === true;
        if (!grantedOnce && !permissions?.sessionAllowed?.('listener', target, approvalScope)) {
          const decision = await permissions?.requestApproval?.({
            tool: 'listener',
            summary: `每 ${humanizeEvery(every.ms)}在后台执行：${command.slice(0, 300)}`,
            target,
            ...approvalScope
          });
          if (decision !== 'allowed-once' && decision !== 'always-session') {
            return { error: '用户没有批准创建这个监听器', deniedBy: 'user-declined' };
          }
        }
      }
      const r = await listeners.add({ type, repo: a.repo, command, everyMs: every.ms, labels: a.labels, name: a.name });
      if (!r?.ok) return { error: r?.error || '监听器没建成' };
      return {
        ok: true,
        id: r.item.id,
        name: r.item.name,
        baseline: r.baseline ?? 0,
        note: '已开始监听。第一次检查把已有的内容记为基线（不算新）；之后出现新内容，系统会把正文送进本会话并触发你阅读、汇报，不需要你轮询。不需要了用 action:"cancel"。'
      };
    };
  }

  // 验收单：同样只给主 agent（todoWrite 由 ipc-agent 注入，子代理 schema 不含该工具）。
  // 实现只做校验 + 记账；卡片由渲染层从 tool part 还原，报告闸在回合结束时读同一份台账。
  // CC 式规则①（同一时间恰好一个 in_progress）：写台账前就归一 —— 多个 running 时保留第一个，
  // 其余自动降回 pending；台账、返回清单、进度计数三处一致，并在返回里附提示让模型知道被降了哪些条。
  // ②③（禁带病标 done / 不许攒批）是给模型的纪律，落在 TODO_CC_RULES_TEXT（并轨进 schema description）。
  if (typeof todoWrite === 'function') {
    tools.todo_write = async (args) => {
      const a = args || {};
      const items = Array.isArray(a.items) ? a.items : null;
      if (items) {
        let firstRunning = false;
        const downgraded = [];
        const normalized = items.map((it) => {
          if (it && typeof it === 'object' && it.status === 'running') {
            if (firstRunning) {
              downgraded.push(String(it.id ?? ''));
              return { ...it, status: 'pending' };
            }
            firstRunning = true;
          }
          return it;
        });
        if (downgraded.length) {
          const r = await todoWrite({ ...a, items: normalized }, { sessionId });
          if (r?.ok) {
            return { ...r, note: `同一时间只保留一个进行中：${downgraded.filter(Boolean).join('、')} 已自动降回 pending（规则②：测试失败/实现不全时保持 running 并新建「需要解决什么」条目，禁止直接标 done）` };
          }
          return r;
        }
      }
      return todoWrite(a, { sessionId });
    };
  }

  applyMcpAndPolicyWrappers({
    tools, mcp, planMode, permissionRules,
    evaluateRule: (name, a) => evaluatePermissionRules(permissionRules, name, a, { projectPath: projectPath || cwd || null }),
    projectPath, cwd, permissions, approvalScope, approvalTarget, preApproved, needsApproval, signal
  });
  if (!hooksOn) return tools;
  return applyHooksWrapper({
    tools, runHook, hookCwd, sessionId, permissions, approvalScope, approvalTarget, needsApproval
  });
}
