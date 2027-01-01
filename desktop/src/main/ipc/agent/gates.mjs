import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { assertCwd, assertPathAllowed, checkCommandPaths } from '../../policy.mjs';
import { isDesktopTool, CU_NOT_REQUESTED, CU_STOPPED_BY_USER, WAKEUP_NO_DESKTOP } from '../../desktop-intent.mjs';

// 自动回合允许跑的只读命令：只「看 / 量」，不改任何文件。
// 判据（逐段验证，全部通过才放行）：
//   ① 不许有命令替换（反引号 / `$(` / `$VAR`）、换行、**单个 `&`**（后台起任意程序）；
//   ② 不许写入/删改/网络/包管理器动词，也不许 `xargs`；
//   ③ 只允许一层管道，右侧必须是白名单里的统计/取行程序；
//   ④ 每段是 `cd <dir>` 或「白名单程序 + 受控参数」（参数形态逐项校验，见 safeArgv）。
const DURABLE_PROGRAMS = /^(ffprobe|ffmpeg|ls|dir|stat|file|identify|pdfinfo|md5sum|sha256sum|wc|echo|du|df|grep|findstr|head|tail|sort|uniq|more)$/i;
// 只允许这些「纯版本查询」形式（后面不许再跟任何参数）
const VERSION_ONLY = /^(?:node|python|python3)\s+--version$/i;
// 参数里出现这些就当写操作/执行代码，直接拒。
// `-of`（ffprobe 输出格式）必须放行；危险的是 `-o=<file>` 与 `-o<file>` 粘连写法（-of/-oX 之外都算写）。
const BAD_ARG = /^(?:-o=|--output|-o(?!f$)[^\s]*\.\w+$|-write_?frames|-report|-exec|-execdir|-fprint.*|-fprintf.*|-delete|-r|--require|-e|-c|--open|-load-extension|--html)$/i;
// 重定向：只放行「丢弃 stderr」的两种写法（2>/dev/null、2>&1）；其余一律拒。
const DURABLE_UNSAFE_TOKENS = /(?<!2)>{1,2}(?!\s*&)/i;
// 删改 / 网络 / 包管理器 / xargs / 管道进 shell
const DURABLE_UNSAFE_WORDS = /\|\s*(?:tee|sh|bash|cmd|powershell|pwsh)\b|\bxargs\b|\b(?:rm|mv|cp|del|erase|mkdir|rmdir|touch|chmod|chown|install|npm|npx|pnpm|yarn|git|curl|wget|powershell|pwsh|cmd|start|reg)\b/i;
// 命令替换 / 变量展开 / 换行 / 单个 & 后台符
const DURABLE_SHELL_META = /[`\n\r]|\$\(|\$\{|\$[A-Za-z_]|(?<!&)&(?!&)/;
/** 参数里带写文件开关就当写操作（ffprobe -o / ffmpeg 输出）。 */
const WRITE_FLAG = /(?:^|\s)(?:-o|--output|-write_?frames|-report|sed\s+-i)\b/i;

/**
 * `ffmpeg -i <输入>` 只在没有输出文件时才是探测（有输出就是转码 = 写文件）。
 * 判法：去掉 -i 及其值、以及所有以 - 开头的开关后，不应再剩任何位置参数。
 */
function isFfmpegProbe(part) {
  if (!/^ffmpeg\b/i.test(part)) return false;
  const tokens = part.split(/\s+/).slice(1);
  const positional = [];
  for (let i = 0; i < tokens.length; i++) {
    const tk = tokens[i];
    if (tk === '-i') { i++; continue; }
    if (tk.startsWith('-')) continue;
    positional.push(tk);
  }
  return positional.length === 0;
}

/**
 * 判断一段命令（已去掉 cd / 已按 && ; 切开）是不是受控的只读调用。
 * 返回 true 当且仅当：程序在白名单里，且每个参数都不像「执行代码 / 写文件」。
 */
function safeArgv(part) {
  const tokens = part.trim().split(/\s+/).filter(Boolean);
  if (!tokens.length) return false;
  const prog = tokens[0].toLowerCase();
  if (/^(?:node|python|python3)$/i.test(tokens[0])) return VERSION_ONLY.test(part.trim());
  if (!DURABLE_PROGRAMS.test(prog)) return false;
  const args = tokens.slice(1);
  if (prog === 'ffmpeg') return isFfmpegProbe(part.trim());
  for (const arg of args) {
    if (BAD_ARG.test(arg)) return false;
    if (/^-/.test(arg)) continue;
    if (/^[`$]/.test(arg)) return false;
  }
  return true;
}

/** 自动回合里这条命令能不能跑：必须是只读白名单里的程序，且不含写入/管道进 shell 的写法。 */
export function isDurableSafeCommand(command) {
  const s = String(command || '').trim();
  if (!s) return false;
  if (DURABLE_SHELL_META.test(s)) return false;
  if (DURABLE_UNSAFE_TOKENS.test(s)) return false;
  if (DURABLE_UNSAFE_WORDS.test(s)) return false;
  if (WRITE_FLAG.test(s)) return false;
  const pipes = s.split(/(?<!\|)\|(?!\|)/);
  if (pipes.length > 2) return false;
  if (pipes.length === 2 && !safeArgv(pipes[1].trim())) return false;
  if (pipes.length === 2 && !DURABLE_PROGRAMS.test(pipes[1].trim().split(/\s+/)[0] || '')) return false;
  return pipes[0].split(/&&|\|\||;/).map((part) => part.trim()).filter(Boolean)
    .every((part) => /^cd\s+\S+$/i.test(part) || safeArgv(part));
}

// 只读回合额外放行的 git 子命令
const READONLY_GIT_SUBCMDS = new Set([
  'status', 'log', 'diff', 'show', 'branch', 'rev-parse', 'worktree', 'remote', 'blame',
  'ls-files', 'describe', 'shortlog', 'tag', 'reflog', 'cat-file', 'ls-tree', 'show-ref',
  'for-each-ref', 'count-objects', 'diff-tree', 'merge-base', 'name-rev', 'whatchanged'
]);

/** 单段是否 `git <只读子命令>`（严格限制带写开关的用法）。 */
function isReadOnlyGitPart(part) {
  const m = /^git\s+(\S+)(.*)$/i.exec(part);
  if (!m) return false;
  const sub = m[1].toLowerCase();
  const rest = (m[2] || '').trim();
  if (!READONLY_GIT_SUBCMDS.has(sub)) return false;
  if (/--output|--ext-diff|--exec|\s-e\s/i.test(rest)) return false;
  if (sub === 'worktree') return /^list\b/i.test(rest);
  if (sub === 'remote') return !rest || /^(?:-v|--verbose|show|get-url)\b/i.test(rest);
  if (sub === 'branch') return !rest || /^(?:-a|-r|-v|-vv|-av|--all|--list|--show-current)\b/i.test(rest);
  if (sub === 'tag') return !rest || /^(?:-l|--list|-n\d*)\b/i.test(rest);
  return true;
}

/**
 * 只读回合允许的命令：自动回合白名单（isDurableSafeCommand）+ git 只读子命令。
 */
export function isReadOnlyAllowedCommand(command) {
  const s = String(command || '').trim();
  if (!s) return false;
  if (DURABLE_SHELL_META.test(s) || DURABLE_UNSAFE_TOKENS.test(s) || WRITE_FLAG.test(s)) return false;
  if (/\bxargs\b|\|\s*(?:tee|sh|bash|cmd|powershell|pwsh)\b/i.test(s)) return false;
  if (isDurableSafeCommand(s)) return true;
  const parts = s.split(/&&|\|\||;|\r?\n/).map((part) => part.trim()).filter(Boolean);
  return parts.length > 0 && parts.every((part) => /^cd\s+\S+$/i.test(part) || isReadOnlyGitPart(part));
}

export const READ_ONLY_TOOLS = new Set([
  'read_file', 'list_dir', 'grep_code', 'glob_files', 'view_image', 'review_diff',
  'list_playbooks', 'read_playbook', 'web_search', 'web_fetch', 'run_command', 'ask_user'
]);

export const DURABLE_APPROVED_TOOLS = new Set(['edit_file', 'write_file', 'run_command']);

/** 只读回合的拒绝文案必须写出依据（被判只读的那句原话）。 */
export function readOnlyDenied(evidence, { command = '' } = {}) {
  const why = String(evidence || '').trim();
  const basis = why ? `（依据：『${why}』）` : '';
  const cmdHelp = command
    ? `这条命令（${String(command).slice(0, 80)}）不属于只读检查命令，所以被拒；`
    : '';
  return {
    error: `本回合被判为只读${basis}：${cmdHelp}只能用只读工具调查并直接回答。`
      + '如果判错了（例如用户其实是让你修改），请用户在对话里再发一句「开始改」——这一句会解除本回合的只读限制；'
      + '这是本产品按意图判定只读，不是平台故障。',
    deniedBy: 'user-intent',
    ...(why ? { readOnlyEvidence: why } : {})
  };
}

// 只读回合里用户亲口同意动手 → 本回合解除只读。
// 只认明确的动手词，单独的「好 / 行 / 对 / 是的 / 没问题 / ok / yes」不算。
const DENY_ACTION = /(?:不要|不用|不需要|别|先别|暂不|先不|继续(?:只)?|只(?:分析|看|读|解释))|\b(?:no|don't|do not|not now|later|only|keep\s+(?:read|analyz))/i;
const CONFIRM_ACTION = /(?:开始?改|改吧|可以改|动手|开干|执行修改|去改|改一下|现在改)|\b(?:go ahead and (?:change|edit|fix|implement)|start (?:editing|changing|implementing)|do it|please do)\b/i;

export function confirmsAction(answer) {
  const s = String(answer || '').trim();
  if (!s || DENY_ACTION.test(s)) return false;
  return CONFIRM_ACTION.test(s);
}

/** 构造桌面操控闸：唤醒/后台回合禁止；未显式要求或用户已叫停时拒绝。 */
export function createDesktopGate({
  noDesktopControl,
  cuIntent,
  isSteerRevokedDesktop,
  isReadOnly,
  hasQueuedUserIntent,
  getCuStoppedAt,
  turnStartedAt,
  onAcquireOwner
}) {
  return () => {
    if (noDesktopControl) return WAKEUP_NO_DESKTOP;
    if (!cuIntent.allowed || isSteerRevokedDesktop() || isReadOnly() || hasQueuedUserIntent()) return CU_NOT_REQUESTED;
    if ((getCuStoppedAt() || 0) >= turnStartedAt) return CU_STOPPED_BY_USER;
    onAcquireOwner();
    return null;
  };
}

/** 记录唤醒/后台回合里确认超时的操作（去重）。 */
export function rememberConfirmationEntry(pendingConfirmations, input = {}) {
  const tool = String(input.tool || '').trim() || '某一步操作';
  const what = String(input.summary || input.target || '').replace(/\s+/g, ' ').trim().slice(0, 120);
  const item = what ? `${tool}（${what}）` : tool;
  if (!pendingConfirmations.includes(item)) pendingConfirmations.push(item);
}

/** 构造计划模式退出确认处理器。 */
export function createPlanExitHandler({ askUsers, sessionId, defaultSignal, approveLabel, keepLabel, onApproved }) {
  return async (plan, ctx) => {
    const r = await askUsers.ask({
      question: plan,
      kind: 'plan',
      sessionId,
      signal: ctx?.signal || defaultSignal,
      options: [{ label: approveLabel, description: '' }, { label: keepLabel, description: '' }]
    });
    if (r?.error) return r;
    const ans = String(r?.answer || '').trim();
    if (ans.startsWith(approveLabel)) {
      onApproved();
      const extra = ans.slice(approveLabel.length).replace(/^[；;:：\s]*(补充：)?/, '').trim();
      return {
        approved: true,
        message: '用户批准了计划，计划模式已退出：写文件 / 跑命令的工具现在可用。按计划开始执行，要偏离计划时先说明原因。',
        ...(extra ? { userNote: extra } : {})
      };
    }
    const feedback = ans === keepLabel
      ? '用户想继续完善计划（没给具体意见）：把不确定的地方查清楚，改好后重新提交'
      : ans;
    return {
      approved: false,
      feedback,
      message: '用户没有批准。按意见修改计划后再次调用 exit_plan_mode；在批准前仍然只能用只读工具。'
    };
  };
}

/** 受限回合的单次工具执行（路径/命令校验 + 可写持久任务 checkpoint 记账）。 */
export async function executeRestrictedToolCall({
  name,
  handler,
  args,
  ctx,
  chatAbort,
  turnProjectPath,
  policy,
  readOnlyCommand,
  durableRuns,
  job,
  operationIds
}) {
  const writes = DURABLE_APPROVED_TOOLS.has(name) && !readOnlyCommand;
  let nextArgs = args;
  if (name === 'run_command') {
    const cwdCheck = assertCwd(policy, args?.cwd || turnProjectPath);
    if (!cwdCheck.ok) return { error: cwdCheck.reason };
    const commandCheck = checkCommandPaths(policy, String(args?.command || ''), cwdCheck.path);
    if (!commandCheck.ok) return { error: commandCheck.reason };
    nextArgs = { ...args, cwd: cwdCheck.path, background: false, yield_ms: 0, idle_ms: 0 };
  } else if (name === 'view_image') {
    const list = Array.isArray(args?.paths) && args.paths.length ? args.paths : [args?.path].filter(Boolean);
    const checked = [];
    for (const p of list) {
      const c = assertPathAllowed(policy, p, { write: false, tool: name });
      if (!c.ok) return { error: c.reason };
      checked.push(c.path);
    }
    nextArgs = Array.isArray(args?.paths) ? { ...args, paths: checked } : { ...args, path: checked[0] };
  } else if (name === 'present_artifact') {
    const c = assertPathAllowed(policy, args?.path, { write: false, tool: name });
    if (!c.ok) return { error: c.reason };
    nextArgs = { ...args, path: c.path };
  } else {
    const pathCheck = assertPathAllowed(policy, args?.path || turnProjectPath, { write: writes, tool: name });
    if (!pathCheck.ok) return { error: pathCheck.reason };
    if (args?.path) nextArgs = { ...args, path: pathCheck.path };
  }
  if (!writes) return handler(nextArgs, ctx);
  const target = nextArgs.cwd || nextArgs.path;
  const relative = path.relative(turnProjectPath, target);
  const local = !path.isAbsolute(relative) && relative !== '..' && !relative.startsWith('..' + path.sep);
  const operationKey = JSON.stringify([name, target, nextArgs.command, nextArgs.old_string, nextArgs.new_string, nextArgs.content]);
  if (!operationIds.has(operationKey)) operationIds.set(operationKey, randomUUID());
  const evidence = {
    tool: name,
    callId: randomUUID(),
    operation: operationIds.get(operationKey),
    ...(local ? { path: (relative || '.').slice(0, 512) } : {})
  };
  const checkpoint = (phase) => durableRuns.checkpoint(job.id, { attempt: job.attempts, checkpoint: { ...evidence, phase } });
  if (!await checkpoint('started') || chatAbort.signal.aborted) return { error: '任务已取消' };
  try {
    const result = await handler(nextArgs, ctx);
    const failed = result?.error || result?.cancelled || result?.blocked || result?.deniedBy
      || result?.ok === false || result?.background || result?.timedOut || (result?.code != null && Number(result.code) !== 0);
    await checkpoint(result?.rulesRequired ? 'rules-required' : failed ? 'failed' : 'finished');
    return result;
  } catch (error) {
    await checkpoint('failed');
    throw error;
  }
}

/** 为写工具和 run_command 套上只读回合拦截层。 */
export function applyReadOnlyToolGate(turnTools, { isReadOnly, intentReadOnly, readOnlyEvidence }) {
  for (const [name, handler] of Object.entries(turnTools)) {
    if (!READ_ONLY_TOOLS.has(name) || name === 'run_command') {
      turnTools[name] = (args, ctx) => {
        if (isReadOnly()) {
          if (name === 'run_command' && isReadOnlyAllowedCommand(String(args?.command || ''))) return handler(args, ctx);
          return readOnlyDenied(readOnlyEvidence, name === 'run_command' ? { command: String(args?.command || '') } : {});
        }
        if (isDesktopTool(name) && intentReadOnly) return readOnlyDenied(readOnlyEvidence);
        return handler(args, ctx);
      };
    }
  }
}
