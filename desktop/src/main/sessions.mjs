// @ts-check
// 会话持久化：DeepSeek 式多会话。
// 两种后端（对外签名 / 返回形状完全一致，渲染层无感）：
// - sqlite（生产默认，Electron 运行时）：<项目>/.finalcheck/finalcheck.db，WAL，参数绑定；
// - json（兼容旧测试 / FINALCHECK_SESSION_STORE=json）：<项目>/.finalcheck/sessions/session-<id>.json。
// 旧 JSON 只在 sqlite 后端首次打开该项目时「只读导入」，永不删除/覆盖。
import { atomicWriteFile as atomicWrite } from './async-utils.mjs';
import { readdir, readFile, writeFile, mkdir, unlink } from 'node:fs/promises';
import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
// 双语：默认会话标题会写进库并显示在侧栏（zh 下 t() 原样返回，写库内容不变）
import { t } from '../renderer/i18n/core.mjs';

/**
 * 工具调用 trace（assistant 消息内的一次工具调用；loadSession 还原时只保留这三项）。
 * @typedef {object} SessionTrace
 * @property {string} tool 工具名
 * @property {any} args 参数
 * @property {any} result 结果
 */

/**
 * 写入一条消息的入参（appendTurn / appendAssistantMessage / appendNotice 内部形状）。
 * @typedef {object} SessionMessageInput
 * @property {string} [role] user | assistant | notice
 * @property {string} [source] Trusted source for an automated user turn.
 * @property {string} [content]
 * @property {string|null} [error]
 * @property {boolean} [interrupted]
 * @property {string} [reasoning]
 * @property {SessionTrace[]} [trace]
 * @property {number|null} [workedMs]
 * @property {string} [kind] notice 类型
 * @property {number} [at]
 */

/**
 * 工具生命周期事件（appendToolStart / appendToolEnd 的入参）。
 * @typedef {object} ToolLifecycleEvent
 * @property {string} [name] 工具名
 * @property {string} [callId] 模型给的 tool_call id
 * @property {any} [args] 参数（字符串原样存，对象走 JSON）
 * @property {any} [result] 工具结果（appendToolEnd）
 * @property {string|null} [error] 失败原因
 * @property {number} [ms] 工具耗时
 * @property {'ok'|'fail'} [status] 显式结果状态
 */

/**
 * 一条会话消息（loadSession 返回的 messages[]）。
 * user: {role:'user', content, at}
 * assistant: {role:'assistant', content, error, interrupted, reasoning, trace, workedMs, at}
 * notice: {role:'notice', kind, content, at}
 * @typedef {object} SessionMessage
 * @property {string} role
 * @property {string} content
 * @property {number} at
 * @property {string|null} [error]
 * @property {boolean} [interrupted]
 * @property {string} [reasoning]
 * @property {SessionTrace[]} [trace]
 * @property {number|null} [workedMs]
 * @property {string} [kind]
 */

/**
 * 模型选择（setModelConfig 读写）。
 * @typedef {object} ModelConfig
 * @property {string} providerId
 * @property {string} model
 * @property {string} effort
 */

/**
 * 会话记录（loadSession / newSession 返回）。
 * @typedef {object} SessionRecord
 * @property {string} id
 * @property {string} title
 * @property {number} createdAt
 * @property {number} updatedAt
 * @property {SessionMessage[]} messages
 * @property {boolean} [pinned]
 * @property {boolean} [archived]
 * @property {boolean} [unread]
 * @property {ModelConfig} [modelConfig]
 * @property {any} [usage]
 * @property {string} [summary]
 * @property {number} [summaryAt]
 */

/**
 * listSessions / listSessionsIn 的会话摘要（不读消息体）。
 * @typedef {object} SessionSummary
 * @property {string} id
 * @property {string} title
 * @property {number} createdAt
 * @property {number} updatedAt
 * @property {number} turns 回合数
 * @property {boolean} pinned
 * @property {boolean} archived
 * @property {boolean} unread
 * @property {ModelConfig|null} modelConfig
 * @property {string} path 会话所属 DB/JSON 路径
 */

/**
 * 会话变更（追加消息/改名/改标记）的返回。
 * @typedef {object} SessionMutation
 * @property {string} id
 * @property {string|null} title
 * @property {number} updatedAt
 */

// 目录惰性解析：主进程在 app ready 后把 FINALCHECK_SESSIONS_DIR 指到「当前项目」，
// 这样打包版升级/重开都不会丢历史（仍兼容测试临时目录）。
// 会话级覆盖：主进程通过 setSessionDirResolver 注入「会话 → 它所属项目目录」的解析器，
// 切项目后旧会话的读写仍落在它自己的项目目录（ZCode 语义：切 Workspace 只切 UI 视角）。
const defaultDir = () => process.env.FINALCHECK_SESSIONS_DIR
  ? path.resolve(process.env.FINALCHECK_SESSIONS_DIR)
  : path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', 'sessions');
const OK_ID = /^[a-f0-9-]{8,64}$/;
// 系统自动写入的 user 消息来源（定时唤醒 / 后台任务 / 监听器）。只有这几种会被存档与读回，
// 渲染层或模型传来的其它 source 一律丢弃——来源决定压缩时这条消息算用户指令还是系统记录。
const AUTOMATIC_SOURCES = ['scheduled-wakeup', 'background-task', 'listener-event', 'super-agent-wake'];
const SESSION_FILE = /^session-([a-f0-9-]{8,64})\.json$/;
const DB_FILE = 'finalcheck.db';
const SCHEMA_VERSION = '1';

let sessionDirResolver = null;
/**
 * 注入「会话 id → 所属项目目录」解析器（切项目后旧会话仍读写它自己的项目目录）。
 * @param {((sessionId:string)=>string|undefined|null)|null} [fn]
 * @returns {Function|null}
 */
export function setSessionDirResolver(fn) {
  sessionDirResolver = typeof fn === 'function' ? fn : null;
  return sessionDirResolver;
}

/** 会话实际落盘目录：已登记的按它所属项目，未登记/解析失败回退全局默认目录（不抛错）
 * @param {string|null} [sessionId]
 * @returns {string}
 */
export function dirFor(sessionId = null) {
  if (sessionId) {
    try {
      const d = sessionDirResolver?.(sessionId);
      if (typeof d === 'string' && d.trim()) return path.resolve(d.trim());
    } catch { /* 解析器异常按默认目录，不能拖垮读写 */ }
  }
  return defaultDir();
}

// ---- 后端选择：Electron 生产默认 sqlite；纯 Node 单测默认 json（显式 env 优先） ----
function useSqliteStore() {
  const v = String(process.env.FINALCHECK_SESSION_STORE || '').trim().toLowerCase();
  if (v === 'sqlite') return true;
  if (v === 'json') return false;
  return !!process.versions.electron;
}

// ---- SQLite 基础设施 ----
const DDL = `
CREATE TABLE IF NOT EXISTS session (
  id TEXT PRIMARY KEY,
  title TEXT,
  created_at INTEGER,
  updated_at INTEGER,
  pinned INTEGER DEFAULT 0,
  archived INTEGER DEFAULT 0,
  unread INTEGER DEFAULT 0,
  model_config_json TEXT
);
CREATE TABLE IF NOT EXISTS message (
  id TEXT PRIMARY KEY,
  session_id TEXT,
  seq INTEGER,
  role TEXT,
  content TEXT,
  error TEXT,
  interrupted INTEGER,
  reasoning TEXT,
  worked_ms INTEGER,
  model TEXT,
  created_at INTEGER
);
CREATE INDEX IF NOT EXISTS idx_message_session_seq ON message(session_id, seq);
CREATE TABLE IF NOT EXISTS part (
  id TEXT PRIMARY KEY,
  message_id TEXT,
  seq INTEGER,
  type TEXT,
  data_json TEXT
);
CREATE INDEX IF NOT EXISTS idx_part_message_seq ON part(message_id, seq);
CREATE TABLE IF NOT EXISTS session_meta (
  key TEXT PRIMARY KEY,
  value TEXT
);
`;

const SQL = {
  insertSession: 'INSERT INTO session(id, title, created_at, updated_at, pinned, archived, unread, model_config_json) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
  upsertSession: 'INSERT INTO session(id, title, created_at, updated_at, pinned, archived, unread, model_config_json) VALUES (?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(id) DO UPDATE SET title = excluded.title, created_at = excluded.created_at, updated_at = excluded.updated_at, pinned = excluded.pinned, archived = excluded.archived, unread = excluded.unread, model_config_json = excluded.model_config_json',
  sessionRow: 'SELECT * FROM session WHERE id = ?',
  sessionBrief: 'SELECT title FROM session WHERE id = ?',
  insertMessage: 'INSERT INTO message(id, session_id, seq, role, content, error, interrupted, reasoning, worked_ms, model, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
  insertMessageOrReplace: 'INSERT OR REPLACE INTO message(id, session_id, seq, role, content, error, interrupted, reasoning, worked_ms, model, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
  insertPart: 'INSERT INTO part(id, message_id, seq, type, data_json) VALUES (?, ?, ?, ?, ?)',
  insertPartOrReplace: 'INSERT OR REPLACE INTO part(id, message_id, seq, type, data_json) VALUES (?, ?, ?, ?, ?)',
  updateMessage: 'UPDATE message SET content = ?, error = ?, interrupted = ?, reasoning = ?, worked_ms = ?, model = COALESCE(?, model) WHERE id = ?',
  messageById: 'SELECT * FROM message WHERE id = ?',
  partsOfMessage: 'SELECT * FROM part WHERE message_id = ? ORDER BY seq ASC',
  nextToolPartSeq: "SELECT COALESCE(MAX(seq), 1) + 1 AS seq FROM part WHERE message_id = ? AND type = 'tool'",
  partById: 'SELECT * FROM part WHERE id = ?',
  updatePartData: 'UPDATE part SET data_json = ? WHERE id = ?',
  maxSeqOfSession: 'SELECT COALESCE(MAX(seq), -1) AS seq FROM message WHERE session_id = ?',
  messagesOf: 'SELECT * FROM message WHERE session_id = ? ORDER BY seq ASC',
  partsOf: 'SELECT p.* FROM part p JOIN message m ON m.id = p.message_id WHERE m.session_id = ? ORDER BY p.message_id, p.seq ASC',
  // 工作流子代理的工具 part 挂合成 message_id（wf:<runId>:<stepId>），不参与 message 表 JOIN：
  // 按前缀取（runId 只是 LIKE 前缀，取回后在 JS 里做精确 startsWith 过滤，避免 %/_ 通配误伤）
  partsOfPrefix: 'SELECT * FROM part WHERE message_id LIKE ? ORDER BY message_id, seq ASC',
  // 启动收尾：只捞可能还挂着 running 的 tool part（LIKE 先粗筛，JS 再精确判定）
  listRunningToolParts: "SELECT id, data_json FROM part WHERE type = 'tool' AND data_json LIKE '%\"running\"%'",
  countUsers: "SELECT COUNT(*) AS n FROM message WHERE session_id = ? AND role = 'user'",
  countMessages: 'SELECT COUNT(*) AS n FROM message WHERE session_id = ?',
  turnMeta: 'SELECT key, value FROM session_meta WHERE key LIKE ?',
  nextSeq: 'SELECT COALESCE(MAX(seq), -1) + 1 AS seq FROM message WHERE session_id = ?',
  touch: 'UPDATE session SET updated_at = ? WHERE id = ?',
  setTitleAndTouch: 'UPDATE session SET title = ?, updated_at = ? WHERE id = ?',
  deletePartBySessionFromSeq: 'DELETE FROM part WHERE message_id IN (SELECT id FROM message WHERE session_id = ? AND seq >= ?)',
  deleteMessageFromSeq: 'DELETE FROM message WHERE session_id = ? AND seq >= ?',
  deletePartBySession: 'DELETE FROM part WHERE message_id IN (SELECT id FROM message WHERE session_id = ?)',
  deleteMessageBySession: 'DELETE FROM message WHERE session_id = ?',
  deleteSession: 'DELETE FROM session WHERE id = ?',
  sessionMetaGet: 'SELECT value FROM session_meta WHERE key = ?',
  sessionMetaSet: 'INSERT INTO session_meta(key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value',
  sessionMetaOnce: 'INSERT INTO session_meta(key, value) VALUES (?, ?) ON CONFLICT(key) DO NOTHING',
  sessionMetaDel: 'DELETE FROM session_meta WHERE key = ?',
  listSessions: 'SELECT id, title, created_at, updated_at, pinned, archived, unread, model_config_json FROM session',
  existsInSession: 'SELECT 1 AS ok FROM session WHERE id = ?',
  setFlags: 'UPDATE session SET pinned = CASE WHEN ? THEN ? ELSE pinned END, archived = CASE WHEN ? THEN ? ELSE archived END, unread = CASE WHEN ? THEN ? ELSE unread END, updated_at = ? WHERE id = ?',
  props: 'journal_mode = WAL',
  sync: 'synchronous = NORMAL',
  busy: 'busy_timeout = 5000',
};

const metaRequire = createRequire(import.meta.url);
let BetterSqlite = null;

async function databaseClass() {
  if (!BetterSqlite) {
    const mod = await import('better-sqlite3');
    BetterSqlite = mod && mod.default ? mod.default : mod;
  }
  return BetterSqlite;
}

function betterSqlitePackageDir() {
  try {
    return path.resolve(path.dirname(metaRequire.resolve('better-sqlite3')), '..');
  } catch {
    return null;
  }
}

function assertBindingAbi(binFile, { requireMarker = false } = {}) {
  if (!existsSync(binFile)) {
    throw new Error('better-sqlite3 原生二进制不存在（' + binFile + '）：请在 desktop 执行 npm run setup:sqlite');
  }
  const marker = binFile + '.fc-abi';
  if (!existsSync(marker)) {
    if (requireMarker) throw new Error('better-sqlite3 原生二进制未准备（缺少 ' + marker + '）：请在 desktop 执行 npm run setup:sqlite');
    return;
  }
  let parsed = null;
  try { parsed = JSON.parse(readFileSync(marker, 'utf8')); } catch { return; }
  if (parsed && parsed.abi != null && String(parsed.abi) !== String(process.versions.modules)) {
    throw new Error('better-sqlite3 原生二进制 ABI=' + parsed.abi + ' 与当前运行时 ABI=' + process.versions.modules + ' 不匹配：请在 desktop 执行 npm run setup:sqlite');
  }
}

// Electron 用默认加载路径（build/Release，由安装脚本写入 Electron ABI 二进制）；
// 纯 Node 用 prebuilds-node（经 nativeBinding 显式加载 Node ABI 二进制），避免两套运行时抢同一个文件。
function sqliteBindingOptions() {
  const pkgDir = betterSqlitePackageDir();
  if (!pkgDir) throw new Error('better-sqlite3 未安装：请在 desktop 执行 npm install');
  if (process.versions.electron) {
    const bin = path.join(pkgDir, 'build', 'Release', 'better_sqlite3.node');
    assertBindingAbi(bin);
    return {};
  }
  const bin = path.join(pkgDir, 'prebuilds-node', 'better_sqlite3.node');
  if (!existsSync(bin)) {
    throw new Error('找不到 Node 运行时用的 better-sqlite3 二进制（' + bin + '）：请在 desktop 执行 npm run setup:sqlite');
  }
  assertBindingAbi(bin);
  return { nativeBinding: bin };
}

/**
 * 入参既可能是「会话目录」(<proj>/.finalcheck/sessions)，也可能是「项目根」(<proj>)。
 * 项目根必须落到 <proj>/.finalcheck/finalcheck.db —— 否则启动收尾会去查 <proj>/finalcheck.db
 * （永远不存在）而静默 no-op，遗留的 running 工具就永远转圈。
 * 只在项目根下已有库时才改写：没跑过会话的项目不该被建一个空库。
 */
function dbFileFor(sessionsDir) {
  const dir = path.resolve(sessionsDir);
  if (path.basename(dir).toLowerCase() === 'sessions') {
    const parent = path.dirname(dir);
    if (path.basename(parent).toLowerCase() === '.finalcheck') return path.join(parent, DB_FILE);
  }
  if (path.basename(dir).toLowerCase() !== '.finalcheck') {
    const projectDb = path.join(dir, '.finalcheck', DB_FILE);
    if (existsSync(projectDb)) return projectDb;
  }
  return path.join(dir, DB_FILE);
}

const dbs = new Map();      // dbPath → { db, dbPath, dir, ready }
const opening = new Map();  // dbPath → Promise<entry>

async function createEntry(dbPath, sessionsDir) {
  mkdirSync(path.dirname(dbPath), { recursive: true });
  const Database = await databaseClass();
  const db = new Database(dbPath, sqliteBindingOptions());
  db.pragma(SQL.props);
  db.pragma(SQL.sync);
  db.pragma(SQL.busy);
  db.exec(DDL);
  // 轻量迁移：老库补 model 列（模型切换分隔线用）；SQLite 没有 ADD COLUMN IF NOT EXISTS，重复执行靠 catch
  try { db.exec('ALTER TABLE message ADD COLUMN model TEXT'); } catch { /* 列已存在（新库由 DDL 建好） */ }
  db.prepare(SQL.sessionMetaOnce).run('schema_version', SCHEMA_VERSION);
  const entry = { db, dbPath, dir: path.resolve(sessionsDir), ready: null };
  dbs.set(dbPath, entry);
  return entry;
}

async function openDb(sessionsDir) {
  const dbPath = dbFileFor(sessionsDir);
  let entry = dbs.get(dbPath);
  if (!entry) {
    if (!opening.has(dbPath)) opening.set(dbPath, createEntry(dbPath, sessionsDir));
    entry = await opening.get(dbPath);
    opening.delete(dbPath);
  }
  if (!entry.ready) entry.ready = migrateLegacy(entry);
  await entry.ready;
  return entry;
}

/** 关闭全部 SQLite 连接（测试清理临时目录 / 退出前用；正常进程退出由系统回收）
 * @returns {void}
 */
export function closeAllSessionDatabases() {
  for (const entry of dbs.values()) {
    try { entry.db.close(); } catch { /* 已关闭 */ }
  }
  dbs.clear();
  opening.clear();
}

function getMeta(db, key) {
  const row = db.prepare(SQL.sessionMetaGet).get(key);
  return row ? row.value : null;
}

function setMeta(db, key, value) {
  db.prepare(SQL.sessionMetaSet).run(key, String(value));
}

function delMeta(db, key) {
  db.prepare(SQL.sessionMetaDel).run(key);
}

function parseJson(text, fallback = null) {
  if (text == null) return fallback;
  try { return JSON.parse(text); } catch { return fallback; }
}

function requireSession(db, id) {
  const row = db.prepare(SQL.sessionRow).get(id);
  if (!row) throw new Error('会话不存在');
  return row;
}

function nextSeq(db, id) {
  const row = db.prepare(SQL.nextSeq).get(id);
  return Number(row?.seq || 0);
}

// 轮数只在写入时维护到 session_meta，listSessions 就不用再碰 message 表（更不会读消息体）
function refreshTurns(db, id, knownCount = null) {
  const n = knownCount == null ? Number(db.prepare(SQL.countMessages).get(id)?.n || 0) : Number(knownCount) || 0;
  setMeta(db, 'turns:' + id, String(Math.floor(n / 2)));
}

function traceToData(tr) {
  const obj = tr && typeof tr === 'object' ? tr : { tool: String(tr ?? '') };
  return {
    status: typeof obj.status === 'string' ? obj.status : (obj.error || obj.result?.error ? 'error' : 'success'),
    name: String(obj.tool ?? obj.name ?? ''),
    args: obj.args === undefined ? null : obj.args,
    result: obj.result === undefined ? null : obj.result,
    error: obj.error === undefined ? null : obj.error,
    ms: obj.ms === undefined ? null : obj.ms,
    ...(obj.callId != null ? { callId: String(obj.callId) } : {}),
    // 本轮思考 / 工具前说的话（2026-11-18）：以前白名单不含，挂在 trace 上也会在落库时被丢掉
    ...(obj.thought ? { thought: String(obj.thought) } : {}),
    ...(obj.say ? { say: String(obj.say) } : {}),
    // 0.25：同一次模型回复的调用同属一轮——跨轮还原完整历史时据此合成一条 assistant(tool_calls)
    ...(Number.isInteger(obj.round) ? { round: obj.round } : {}),
  };
}

function dataToTrace(data) {
  if (!data || typeof data !== 'object') return { tool: '', args: null, result: null };
  const base = { tool: data.name ?? '', args: data.args ?? null, result: data.result ?? null };
  // 老 history 的无元数据 success trace 保持原形状；真实生命周期字段必须传回渲染层，
  // 否则重载后 running/失败工具会被一律画成成功，也无法按调用 id 去重。
  if (String(data.name ?? '') === 'ask_user') {
    return {
      ...base,
      status: typeof data.status === 'string' ? data.status : null,
      error: data.error == null ? null : String(data.error),
      callId: data.callId == null ? null : String(data.callId)
    };
  }
  return {
    ...base,
    ...(typeof data.status === 'string' && data.status !== 'success' ? { status: data.status } : {}),
    ...(data.error != null ? { error: String(data.error) } : {}),
    ...(data.callId != null ? { callId: String(data.callId) } : {}),
    ...(data.ms != null ? { ms: data.ms } : {}),
    ...(data.thought ? { thought: String(data.thought) } : {}),
    ...(data.say ? { say: String(data.say) } : {}),
    ...(Number.isInteger(data.round) ? { round: data.round } : {})
  };
}

/* ---------- 工具调用级落库（第 2 步）：running → ok/fail，崩溃后仍可见 ----------
 * 关键约束：
 *  - 只写两个点：工具开始（INSERT 一条 running part）、工具结束（UPDATE 同一条 part）；
 *  - part 挂在 message_id 上，而 assistant 消息通常回合结束才写 → 第一次工具调用时
 *    惰性建一条「进行中的 assistant 消息行」，message 行 id 存进 session_meta（pending:<id>），
 *    回合结束时用同一个 id 补 content/reasoning/worked_ms 与 text/reasoning parts，绝不重复插入；
 *  - 进程崩溃/被杀后 pending 行与 running part 仍在 DB 里，loadSession 会把它还原成
 *    「已中断」的 assistant 消息（trace 形状不变），不丢；
 *  - 所有输入（工具名/参数/结果）一律 JSON.stringify 后走 ? 参数绑定。 */
const PENDING_KEY = 'pending:';
const TOOL_PENDING_ERROR = '未完成（进程中断）';

const safeJson = (value, fallback = 'null') => {
  try { return JSON.stringify(value); } catch { return fallback; }
};

function pendingKeyOf(id) {
  return PENDING_KEY + id;
}

/** 读取当前进行中的 assistant 行（meta 指向的行不存在/不属于本会话时顺手清掉脏 meta） */
function getPending(db, id) {
  const raw = getMeta(db, pendingKeyOf(id));
  if (raw == null) return null;
  const parsed = parseJson(raw, null);
  if (!parsed || typeof parsed.id !== 'string' || !parsed.id) { delMeta(db, pendingKeyOf(id)); return null; }
  const row = db.prepare(SQL.messageById).get(parsed.id);
  if (!row || row.session_id !== id || row.role !== 'assistant') {
    delMeta(db, pendingKeyOf(id));
    return null;
  }
  const startedAt = Number(parsed.startedAt);
  return {
    id: parsed.id,
    seq: Number(row.seq),
    startedAt: Number.isFinite(startedAt) ? startedAt : (Number(row.created_at) || 0),
  };
}

/** 把进行中的 assistant 行封口成「已中断」：消息标记 interrupted，仍在跑的 tool part 标 fail（保留证据） */
function sealPending(db, id) {
  const pending = getPending(db, id);
  if (!pending) return false;
  const row = db.prepare(SQL.messageById).get(pending.id);
  if (row) {
    db.prepare(SQL.updateMessage).run(
      row.content ?? '',
      row.error ?? null,
      1,
      row.reasoning ?? '',
      row.worked_ms ?? null,
      row.model ?? null,
      pending.id
    );
    for (const part of db.prepare(SQL.partsOfMessage).all(pending.id)) {
      if (part.type !== 'tool') continue;
      const data = parseJson(part.data_json, null);
      if (!data || typeof data !== 'object' || data.status !== 'running') continue;
      db.prepare(SQL.updatePartData).run(safeJson({
        ...data,
        status: 'fail',
        error: data.error == null ? TOOL_PENDING_ERROR : data.error,
      }), part.id);
    }
  }
  delMeta(db, pendingKeyOf(id));
  return true;
}

/** 当前回合里仍然 running 的 tool part（tool-end 按 tool_call id / 工具名找回同一条） */
function runningToolPart(db, messageId, { callId = null, name = '' } = {}) {
  const tools = db.prepare(SQL.partsOfMessage).all(messageId)
    .filter((p) => p.type === 'tool')
    .map((p) => ({ row: p, data: parseJson(p.data_json, null) }))
    .filter((x) => x.data && typeof x.data === 'object');
  const running = tools.filter((x) => x.data.status === 'running');
  if (callId) {
    const hit = running.find((x) => x.data.callId === callId) || tools.find((x) => x.data.callId === callId);
    if (hit) return hit;
  }
  if (name) {
    const hit = running.find((x) => x.data.name === name);
    if (hit) return hit;
  }
  return running[0] || null;
}

// text/reasoning part 用确定性 id（<message>:text / <message>:reasoning）：收尾重复调用也只更新不新增
function putPart(db, messageId, seq, type, data, partId) {
  const existing = db.prepare(SQL.partById).get(partId);
  if (existing) db.prepare(SQL.updatePartData).run(safeJson(data), partId);
  else db.prepare(SQL.insertPart).run(partId, messageId, seq, type, safeJson(data));
}

/** 收尾时对账已有 tool part 与 trace：正常路径（开始+结束都写过）一条都不再写；只修复漏收尾的 running */
function reconcileToolParts(db, messageId, trace) {
  const list = Array.isArray(trace) ? trace : [];
  const existing = db.prepare(SQL.partsOfMessage).all(messageId).filter((p) => p.type === 'tool');
  for (let i = 0; i < existing.length; i += 1) {
    const data = parseJson(existing[i].data_json, null);
    if (!data || typeof data !== 'object') continue;
    if (i < list.length) {
      if (data.status !== 'running') continue; // 结束点已写全：不重复写（频率约束）
      const tr = traceToData(list[i]);
      const err = tr.error ?? (tr.result && typeof tr.result === 'object' ? tr.result.error ?? null : null);
      db.prepare(SQL.updatePartData).run(safeJson({
        ...data,
        status: err ? 'fail' : 'ok',
        result: tr.result,
        error: err,
        ms: tr.ms,
      }), existing[i].id);
    } else if (data.status === 'running') {
      db.prepare(SQL.updatePartData).run(safeJson({
        ...data, status: 'fail', error: data.error == null ? TOOL_PENDING_ERROR : data.error,
      }), existing[i].id);
    }
  }
  // trace 比已有 part 多（start 写入缺失/旧路径）：补插，保持 trace 全量可还原
  for (let i = existing.length; i < list.length; i += 1) {
    const tr = traceToData(list[i]);
    db.prepare(SQL.insertPart).run(
      randomUUID(), messageId, 2 + i, 'tool',
      safeJson({ ...tr, status: tr.error ? 'fail' : 'ok', callId: null, startedAt: null })
    );
  }
}

/** 用同一个 message id 收尾：更新 content/reasoning/worked_ms + 写 text/reasoning parts，不重复插入消息行 */
function finalizePendingMessage(db, sessionId, pending, assistantMsg = {}) {
  const content = assistantMsg.content == null ? '' : String(assistantMsg.content);
  const error = assistantMsg.error == null ? null : String(assistantMsg.error);
  const interrupted = assistantMsg.interrupted ? 1 : 0;
  const reasoning = assistantMsg.reasoning == null ? '' : String(assistantMsg.reasoning);
  const workedMs = assistantMsg.workedMs == null ? null : (Number.isFinite(Number(assistantMsg.workedMs)) ? Number(assistantMsg.workedMs) : null);
  db.prepare(SQL.updateMessage).run(content, error, interrupted, reasoning, workedMs, assistantMsg.model == null ? null : String(assistantMsg.model), pending.id);
  putPart(db, pending.id, 0, 'text', { text: content }, pending.id + ':text');
  putPart(db, pending.id, 1, 'reasoning', { text: reasoning }, pending.id + ':reasoning');
  reconcileToolParts(db, pending.id, assistantMsg.trace);
  delMeta(db, pendingKeyOf(sessionId));
  return pending.id;
}

/**
 * 一条消息落库时要写的 parts（assistant: text/reasoning/tool；notice: step）。
 * @param {string} role
 * @param {SessionMessageInput} msg
 * @returns {Array<{seq:number, type:string, data:any}>}
 */
function partsForMessage(role, msg) {
  if (role === 'user' && msg.source) return [{ seq: 0, type: 'source', data: { source: msg.source } }];
  if (role === 'assistant') {
    /** @type {Array<{seq:number, type:string, data:any}>} */
    const parts = [
      { seq: 0, type: 'text', data: { text: String(msg.content ?? '') } },
      { seq: 1, type: 'reasoning', data: { text: String(msg.reasoning ?? '') } },
    ];
    let seq = 2;
    for (const item of Array.isArray(msg.trace) ? msg.trace : []) parts.push({ seq: seq++, type: 'tool', data: traceToData(item) });
    return parts;
  }
  if (role === 'notice') return [{ seq: 0, type: 'step', data: { kind: String(msg.kind ?? 'notice') } }];
  return [];
}

function insertMessageRow(db, sessionId, seq, msg, { orReplace = false } = {}) {
  const role = String(msg.role || 'user');
  const interrupted = msg.interrupted ? 1 : 0;
  const workedMs = msg.workedMs == null ? null : (Number.isFinite(Number(msg.workedMs)) ? Number(msg.workedMs) : null);
  const id = randomUUID();
  const sql = orReplace ? SQL.insertMessageOrReplace : SQL.insertMessage;
  db.prepare(sql).run(
    id,
    sessionId,
    seq,
    role,
    msg.content == null ? '' : String(msg.content),
    msg.error == null ? null : String(msg.error),
    interrupted,
    msg.reasoning == null ? '' : String(msg.reasoning),
    workedMs,
    msg.model == null ? null : String(msg.model),
    Number.isFinite(Number(msg.at)) ? Number(msg.at) : Date.now()
  );
  for (const part of partsForMessage(role, msg)) {
    const partSql = orReplace ? SQL.insertPartOrReplace : SQL.insertPart;
    db.prepare(partSql).run(randomUUID(), id, part.seq, part.type, JSON.stringify(part.data));
  }
  return id;
}

function insertRawMessageRow(db, row) {
  db.prepare(SQL.insertMessageOrReplace).run(
    row.id, row.session_id, row.seq, row.role, row.content, row.error, row.interrupted,
    row.reasoning, row.worked_ms, row.model ?? null, row.created_at
  );
}

function insertRawPartRow(db, row) {
  db.prepare(SQL.insertPartOrReplace).run(row.id, row.message_id, row.seq, row.type, row.data_json);
}

function metaKeysOf(sessionId) {
  return ['usage:' + sessionId, 'summary:' + sessionId, 'summaryAt:' + sessionId, 'summaryKeep:' + sessionId, 'flags:' + sessionId, 'turns:' + sessionId, pendingKeyOf(sessionId)];
}

async function migrateLegacy(entry) {
  const { db, dir } = entry;
  let names;
  try { names = await readdir(dir); } catch (e) { if (e?.code === 'ENOENT') return; throw e; }
  for (const name of names) {
    const m = SESSION_FILE.exec(name);
    if (!m) continue;
    const id = m[1];
    if (getMeta(db, 'migrated:' + id) != null) continue; // 幂等：导入过就跳过（即使 DB 里后来删掉了也不复活）
    const existing = db.prepare(SQL.existsInSession).get(id);
    if (existing) { setMeta(db, 'migrated:' + id, 'existing'); continue; } // DB 已有 → 不移入旧数据
    let legacy;
    try {
      legacy = JSON.parse(await readFile(path.join(dir, name), 'utf8'));
    } catch { continue; } // 损坏的旧文件跳过，不影响其它会话
    try {
      importLegacy(db, id, legacy || {});
    } catch (e) {
      console.warn('[sessions] 旧会话导入失败，已跳过：' + name + '（' + (e?.message || e) + '）');
    }
  }
}

function importLegacy(db, id, legacy) {
  const now = Date.now();
  const createdAt = Number.isFinite(Number(legacy.createdAt)) ? Number(legacy.createdAt) : (Number.isFinite(Number(legacy.updatedAt)) ? Number(legacy.updatedAt) : now);
  const updatedAt = Number.isFinite(Number(legacy.updatedAt)) ? Number(legacy.updatedAt) : createdAt;
  const title = legacy.title == null ? '' : String(legacy.title);
  const pinned = legacy.pinned ? 1 : 0;
  const archived = legacy.archived ? 1 : 0;
  const unread = legacy.unread ? 1 : 0;
  let modelConfigJson = null;
  if (legacy.modelConfig && typeof legacy.modelConfig === 'object') {
    try { modelConfigJson = JSON.stringify(legacy.modelConfig); } catch { modelConfigJson = null; }
  }
  const messages = Array.isArray(legacy.messages) ? legacy.messages : [];
  const flags = {};
  for (const k of ['pinned', 'archived', 'unread']) if (k in legacy) flags[k] = !!legacy[k];
  const tx = db.transaction(() => {
    db.prepare(SQL.insertSession).run(id, title, createdAt, updatedAt, pinned, archived, unread, modelConfigJson);
    messages.forEach((msg, seq) => {
      insertMessageRow(db, id, seq, {
        role: msg?.role,
        content: msg?.content,
        error: msg?.error,
        interrupted: msg?.interrupted,
        reasoning: msg?.reasoning,
        trace: msg?.trace,
        workedMs: msg?.workedMs,
        kind: msg?.kind,
        at: msg?.at ?? updatedAt,
      });
    });
    if (Object.keys(flags).length) setMeta(db, 'flags:' + id, JSON.stringify(flags));
    setMeta(db, 'turns:' + id, String(Math.floor(messages.length / 2)));
    if ('usage' in legacy) setMeta(db, 'usage:' + id, JSON.stringify(legacy.usage && typeof legacy.usage === 'object' ? legacy.usage : null));
    if (legacy.summary != null) {
      setMeta(db, 'summary:' + id, String(legacy.summary));
      const summaryAt = Number(legacy.summaryAt);
      setMeta(db, 'summaryAt:' + id, String(Number.isFinite(summaryAt) ? summaryAt : now));
    }
    setMeta(db, 'migrated:' + id, 'json');
  });
  tx();
}

function buildMessage(row, parts) {
  const at = Number(row.created_at ?? 0);
  if (row.role === 'assistant') {
    const trace = parts.filter((p) => p.type === 'tool').map((p) => dataToTrace(parseJson(p.data_json, null)));
    return {
      role: 'assistant',
      id: row.id, // 稳定消息 id：渲染层用它持久化「时间线展开/收起」状态（切会话/重启后不重置）
      content: row.content ?? '',
      error: row.error ?? null,
      interrupted: !!row.interrupted,
      reasoning: row.reasoning ?? '',
      trace,
      workedMs: row.worked_ms ?? null,
      model: row.model ?? null, // "providerId/model"——渲染层据此画「模型切换」分隔线（round9）
      at,
    };
  }
  if (row.role === 'notice') {
    const step = parts.find((p) => p.type === 'step');
    const data = step ? parseJson(step.data_json, null) : null;
    return { role: 'notice', kind: data && typeof data.kind === 'string' ? data.kind : 'notice', content: row.content ?? '', at };
  }
  const storedSource = parseJson(parts.find((part) => part.type === 'source')?.data_json, null)?.source;
  const source = AUTOMATIC_SOURCES.includes(storedSource) ? storedSource : null;
  return { role: row.role, content: row.content ?? '', ...(source ? { source } : {}), at };
}

async function sqliteGetModelConfig(id) {
  const { db } = await openDb(dirFor(id));
  const row = requireSession(db, id);
  const cfg = row.model_config_json ? parseJson(row.model_config_json, null) : null;
  return cfg && typeof cfg === 'object' ? cfg : {};
}

async function sqliteLoadSession(id) {
  const { db } = await openDb(dirFor(id));
  const row = requireSession(db, id);
  const messageRows = db.prepare(SQL.messagesOf).all(id);
  const partRows = db.prepare(SQL.partsOf).all(id);
  const partsBy = new Map();
  for (const p of partRows) {
    if (!partsBy.has(p.message_id)) partsBy.set(p.message_id, []);
    partsBy.get(p.message_id).push(p);
  }
  // 崩溃语义：进程在工具执行中被杀 → pending meta 仍在，把这一行还原成「已中断」的 assistant 消息，
  // trace（含 running/未完成的工具）照常返回，整段对话不丢。
  const pending = getPending(db, id);
  const messages = messageRows.map((m) => {
    const built = buildMessage(m, partsBy.get(m.id) || []);
    if (pending && pending.id === m.id) built.interrupted = true;
    return built;
  });
  const out = { id: row.id, title: row.title ?? '', createdAt: row.created_at, updatedAt: row.updated_at, messages };
  const flags = parseJson(getMeta(db, 'flags:' + id), null);
  if (flags && typeof flags === 'object') {
    if ('pinned' in flags) out.pinned = !!flags.pinned;
    if ('archived' in flags) out.archived = !!flags.archived;
    if ('unread' in flags) out.unread = !!flags.unread;
  }
  if (row.model_config_json) {
    const cfg = parseJson(row.model_config_json, null);
    if (cfg && typeof cfg === 'object') out.modelConfig = cfg;
  }
  const usage = getMeta(db, 'usage:' + id);
  if (usage != null) out.usage = parseJson(usage, null);
  const summary = getMeta(db, 'summary:' + id);
  if (summary != null) {
    out.summary = summary;
    out.summaryAt = Number(getMeta(db, 'summaryAt:' + id)) || 0;
    const keep = getMeta(db, 'summaryKeep:' + id);
    if (keep) out.summaryKeep = keep;
  }
  return out;
}

async function sqliteNewSession(title = t('新会话'), sessionsDir = defaultDir()) {
  const dir = path.resolve(sessionsDir);
  await mkdir(dir, { recursive: true });
  const { db } = await openDb(dir);
  const now = Date.now();
  const id = randomUUID();
  const cleanTitle = String(title).slice(0, 60);
  const tx = db.transaction(() => {
    db.prepare(SQL.insertSession).run(id, cleanTitle, now, now, 0, 0, 0, null);
    setMeta(db, 'turns:' + id, '0');
  });
  tx();
  return { id, title: cleanTitle, createdAt: now, updatedAt: now, messages: [] };
}

async function sqliteListSessions(sessionsDir = defaultDir()) {
  const dir = path.resolve(sessionsDir);
  await mkdir(dir, { recursive: true });
  const { db, dbPath } = await openDb(dir);
  const rows = db.prepare(SQL.listSessions).all();
  const turns = new Map();
  for (const r of db.prepare(SQL.turnMeta).all('turns:%')) {
    turns.set(String(r.key).slice('turns:'.length), Number(r.value) || 0);
  }
  // 极端兼容：更早的 DB 没有 turns 元数据时才回退到计数（正常写入路径都会维护 turns）
  for (const s of rows) {
    if (turns.has(s.id)) continue;
    const n = Number(db.prepare(SQL.countMessages).get(s.id)?.n || 0);
    turns.set(s.id, Math.floor(n / 2));
  }
  const out = rows.map((s) => ({
    id: s.id,
    title: String(s.title || '').replace(/\n\n\[附件\][\s\S]*$/, '').trim() || t('新会话'),
    createdAt: s.created_at,
    updatedAt: s.updated_at,
    turns: turns.get(s.id) || 0,
    pinned: !!s.pinned,
    archived: !!s.archived,
    unread: !!s.unread,
    modelConfig: parseJson(s.model_config_json, null) || null,
    path: dbPath,
  }));
  return out.sort((a, b) => (Number(b.pinned) - Number(a.pinned)) || (Number(a.archived) - Number(b.archived)) || ((b.createdAt || b.updatedAt) - (a.createdAt || a.updatedAt)));
}

async function sqliteAppendUserMessage(id, userMsg, source) {
  return withQueue(id, async () => {
    const { db } = await openDb(dirFor(id));
    const row = requireSession(db, id);
    const now = Date.now();
    const users = Number(db.prepare(SQL.countUsers).get(id)?.n || 0);
    const title = users === 0 ? (prettyTitle(userMsg) || t('新会话')) : row.title;
    const seq = nextSeq(db, id);
    const tx = db.transaction(() => {
      // 新用户消息 = 新回合：上一轮若崩在工具执行中，先把进行中的 assistant 行封口（不复活）
      sealPending(db, id);
      insertMessageRow(db, id, seq, { role: 'user', content: userMsg, source, at: now });
      refreshTurns(db, id);
      db.prepare(SQL.setTitleAndTouch).run(title, now, id);
    });
    tx();
    return { id, title, updatedAt: now };
  });
}

/** 工具开始执行：懒建「进行中的 assistant 行」（若同回合已有就复用），插一条 status=running 的 tool part */
async function sqliteAppendToolStart(id, tool = {}) {
  return withQueue(id, async () => {
    const { db } = await openDb(dirFor(id));
    requireSession(db, id);
    const now = Date.now();
    const name = String(tool.name || 'unknown');
    const callId = tool.callId == null || tool.callId === '' ? null : String(tool.callId);
    const args = typeof tool.args === 'string' ? tool.args : (tool.args == null ? '' : safeJson(tool.args));
    const tx = db.transaction(() => {
      // 旧回合残留的 pending（后面已有新消息）：先封口，新工具不能挂到旧回合上
      const stale = getPending(db, id);
      if (stale) {
        const maxSeq = Number(db.prepare(SQL.maxSeqOfSession).get(id)?.seq ?? -1);
        if (stale.seq < maxSeq) sealPending(db, id);
      }
      let pending = getPending(db, id);
      if (!pending) {
        const seq = nextSeq(db, id);
        const messageId = randomUUID();
        db.prepare(SQL.insertMessage).run(messageId, id, seq, 'assistant', '', null, 0, '', null, null, now);
        pending = { id: messageId, seq, startedAt: now };
        setMeta(db, pendingKeyOf(id), safeJson({ id: messageId, seq, startedAt: now }));
        refreshTurns(db, id);
      }
      const partSeq = Number(db.prepare(SQL.nextToolPartSeq).get(pending.id)?.seq ?? 2);
      const partId = randomUUID();
      db.prepare(SQL.insertPart).run(partId, pending.id, partSeq, 'tool', safeJson({
        status: 'running',
        name,
        callId,
        args,
        result: null,
        error: null,
        ms: null,
        startedAt: now,
        // 工具一开始就落库：这一轮的思考跟着一起写，中途关 app / 崩溃也不丢
        ...(tool.thought ? { thought: String(tool.thought).slice(0, 4000) } : {}),
        ...(tool.say ? { say: String(tool.say).slice(0, 2000) } : {}),
        ...(Number.isInteger(tool.round) ? { round: tool.round } : {}),
      }));
      db.prepare(SQL.touch).run(now, id);
      return { messageId: pending.id, partId, seq: partSeq };
    });
    return tx();
  });
}

/** 工具结束：按 tool_call id（没有则工具名/FIFO）找回同一条 running part，补 status/result/error/ms */
async function sqliteAppendToolEnd(id, tool = {}) {
  return withQueue(id, async () => {
    const { db } = await openDb(dirFor(id));
    requireSession(db, id);
    const pending = getPending(db, id);
    if (!pending) return null; // 回合已收尾/无进行中消息：没东西可更新
    const callId = tool.callId == null || tool.callId === '' ? null : String(tool.callId);
    const name = String(tool.name || '');
    const hit = runningToolPart(db, pending.id, { callId, name });
    if (!hit) return null;
    const prev = hit.data;
    const status = tool.status === 'ok' || tool.status === 'fail'
      ? tool.status
      : (tool.error ? 'fail' : 'ok');
    const now = Date.now();
    const tx = db.transaction(() => {
      db.prepare(SQL.updatePartData).run(safeJson({
        status,
        name: prev.name || name || 'unknown',
        callId: prev.callId ?? callId,
        args: prev.args ?? (typeof tool.args === 'string' ? tool.args : null),
        result: tool.result === undefined ? null : tool.result,
        error: tool.error == null ? null : String(tool.error),
        ms: Number.isFinite(Number(tool.ms)) ? Number(tool.ms) : null,
        startedAt: prev.startedAt ?? null,
        ...(prev.thought ? { thought: prev.thought } : {}),
        ...(prev.say ? { say: prev.say } : {}),
        ...(Number.isInteger(prev.round) ? { round: prev.round } : {}),
      }), hit.row.id);
      db.prepare(SQL.touch).run(now, id);
    });
    tx();
    return { messageId: pending.id, partId: hit.row.id, status };
  });
}

/* ---------- 工作流子代理的工具调用落库 ----------
 * 子代理（callSubagent → runSubagentTurn）跑的是工作流步骤，不属于任何一条聊天消息。
 * 用合成 message_id「wf:<runId>:<stepId>」把它们写进 part 表（part 表无外键、message_id 是 TEXT）：
 *  - 与真实 message 行天然不冲突，loadSession 走 message JOIN 因此永远读不到（不污染聊天记录）；
 *  - 开始一次写 status='running'，结束一次按 tool_call id（没有则工具名/FIFO）更新同一条；
 *  - seq 用 session_meta 计数器 wfseq:<runId>:<stepId>，不碰 message.seq（不改轮数/排序）；
 *  - 进程被杀后 DB 里留下 running 的 part，重开后 listWorkflowToolParts 仍能看到（崩溃语义与主 agent 一致）。 */
const WF_PART_PREFIX = 'wf:';
const WF_SEQ_PREFIX = 'wfseq:';

function wfIdOf(value) {
  return value == null ? '' : String(value).trim();
}

function wfMessageIdOf(runId, stepId) {
  return WF_PART_PREFIX + runId + ':' + stepId;
}

function wfSeqKeyOf(messageId) {
  return WF_SEQ_PREFIX + messageId;
}

/** 与 runningToolPart 同一套找回规则，只是作用于合成 message_id 下的 parts */
function pickRunningWorkflowPart(rows, { callId = null, name = '' } = {}) {
  const tools = rows
    .filter((p) => p.type === 'tool')
    .map((p) => ({ row: p, data: parseJson(p.data_json, null) }))
    .filter((x) => x.data && typeof x.data === 'object');
  const running = tools.filter((x) => x.data.status === 'running');
  if (callId) {
    const hit = running.find((x) => x.data.callId === callId) || tools.find((x) => x.data.callId === callId);
    if (hit) return hit;
  }
  if (name) {
    const hit = running.find((x) => x.data.name === name);
    if (hit) return hit;
  }
  return running[0] || null;
}

/** 取出某个 run 的全部工作流工具 part（含崩溃遗留的 running） */
async function sqliteListWorkflowToolParts(id, runIdRaw) {
  const runId = wfIdOf(runIdRaw);
  if (!runId) return [];
  const { db } = await openDb(dirFor(id));
  requireSession(db, id);
  const prefix = wfMessageIdOf(runId, '');
  const rows = db.prepare(SQL.partsOfPrefix).all(prefix + '%')
    .filter((p) => p.type === 'tool' && String(p.message_id).startsWith(prefix));
  return rows.map((p) => {
    const data = parseJson(p.data_json, {}) || {};
    return {
      partId: p.id,
      messageId: p.message_id,
      seq: p.seq,
      stepId: String(p.message_id).slice(prefix.length),
      status: data.status ?? null,
      name: data.name ?? '',
      callId: data.callId ?? null,
      args: data.args ?? null,
      result: data.result ?? null,
      error: data.error ?? null,
      ms: data.ms ?? null,
      startedAt: data.startedAt ?? null,
    };
  });
}

async function sqliteAppendWorkflowToolStart(id, params = {}) {
  const runId = wfIdOf(params.runId);
  const stepId = wfIdOf(params.stepId);
  if (!runId || !stepId) return false; // runId/stepId 缺失：退化不落库（不抛错、不写脏 message_id）
  const tool = params.tool && typeof params.tool === 'object' ? params.tool : {};
  return withQueue(id, async () => {
    const { db } = await openDb(dirFor(id));
    requireSession(db, id);
    const now = Date.now();
    const messageId = wfMessageIdOf(runId, stepId);
    const name = String(tool.name || 'unknown');
    const callId = tool.callId == null || tool.callId === '' ? null : String(tool.callId);
    const args = typeof tool.args === 'string' ? tool.args : (tool.args == null ? '' : safeJson(tool.args));
    const tx = db.transaction(() => {
      const seqKey = wfSeqKeyOf(messageId);
      const prev = Number(getMeta(db, seqKey));
      const partSeq = Number.isFinite(prev) && prev > 0 ? prev + 1 : 2; // 0/1 留给 text/reasoning 的语义位
      setMeta(db, seqKey, String(partSeq));
      const partId = randomUUID();
      db.prepare(SQL.insertPart).run(partId, messageId, partSeq, 'tool', safeJson({
        status: 'running',
        name,
        callId,
        args,
        result: null,
        error: null,
        ms: null,
        startedAt: now,
        // 工具一开始就落库：这一轮的思考跟着一起写，中途关 app / 崩溃也不丢
        ...(tool.thought ? { thought: String(tool.thought).slice(0, 4000) } : {}),
        ...(tool.say ? { say: String(tool.say).slice(0, 2000) } : {}),
        ...(Number.isInteger(tool.round) ? { round: tool.round } : {}),
      }));
      db.prepare(SQL.touch).run(now, id);
      return { messageId, partId, seq: partSeq, status: 'running' };
    });
    return tx();
  });
}

async function sqliteAppendWorkflowToolEnd(id, params = {}) {
  const runId = wfIdOf(params.runId);
  const stepId = wfIdOf(params.stepId);
  if (!runId || !stepId) return false;
  const tool = params.tool && typeof params.tool === 'object' ? params.tool : {};
  return withQueue(id, async () => {
    const { db } = await openDb(dirFor(id));
    requireSession(db, id);
    const messageId = wfMessageIdOf(runId, stepId);
    const callId = tool.callId == null || tool.callId === '' ? null : String(tool.callId);
    const name = String(tool.name || '');
    const hit = pickRunningWorkflowPart(db.prepare(SQL.partsOfMessage).all(messageId), { callId, name });
    if (!hit) return false; // 没有对应的 running part（start 没落库/已被收口）：结束点不补插
    const prev = hit.data;
    const status = tool.status === 'ok' || tool.status === 'fail'
      ? tool.status
      : (tool.error ? 'fail' : 'ok');
    const now = Date.now();
    const tx = db.transaction(() => {
      db.prepare(SQL.updatePartData).run(safeJson({
        status,
        name: prev.name || name || 'unknown',
        callId: prev.callId ?? callId,
        args: prev.args ?? (typeof tool.args === 'string' ? tool.args : null),
        result: tool.result === undefined ? null : tool.result,
        error: tool.error == null ? null : String(tool.error),
        ms: Number.isFinite(Number(tool.ms)) ? Number(tool.ms) : null,
        startedAt: prev.startedAt ?? null,
        ...(prev.thought ? { thought: prev.thought } : {}),
        ...(prev.say ? { say: prev.say } : {}),
        ...(Number.isInteger(prev.round) ? { round: prev.round } : {}),
      }), hit.row.id);
      db.prepare(SQL.touch).run(now, id);
    });
    tx();
    return { messageId, partId: hit.row.id, status };
  });
}

async function sqliteAppendAssistantMessage(id, assistantMsg = {}) {
  return withQueue(id, async () => {
    const { db } = await openDb(dirFor(id));
    const row = requireSession(db, id);
    const now = Date.now();
    const tx = db.transaction(() => {
      // 有进行中的 assistant 行（本回合已落过工具）→ 同 id 收尾，绝不重复插入
      const pending = getPending(db, id);
      if (pending && db.prepare(SQL.messageById).get(pending.id)) {
        finalizePendingMessage(db, id, pending, assistantMsg);
        refreshTurns(db, id);
        db.prepare(SQL.touch).run(now, id);
        return;
      }
      const seq = nextSeq(db, id);
      insertMessageRow(db, id, seq, {
        role: 'assistant',
        content: assistantMsg.content ?? '',
        error: assistantMsg.error ?? null,
        interrupted: !!assistantMsg.interrupted,
        reasoning: assistantMsg.reasoning ?? '',
        trace: assistantMsg.trace ?? [],
        workedMs: assistantMsg.workedMs ?? null,
        at: now,
      });
      refreshTurns(db, id);
      db.prepare(SQL.touch).run(now, id);
    });
    tx();
    return { id, title: row.title, updatedAt: now };
  });
}

async function sqliteAppendTurn(id, userMsg, assistantMsg) {
  if (!OK_ID.test(id)) throw new Error('非法会话 ID');
  return withQueue(id, async () => {
    const { db } = await openDb(dirFor(id));
    const row = requireSession(db, id);
    const now = Date.now();
    const users = Number(db.prepare(SQL.countUsers).get(id)?.n || 0);
    const title = users === 0 ? (prettyTitle(userMsg) || t('新会话')) : row.title;
    const seq = nextSeq(db, id);
    const tx = db.transaction(() => {
      sealPending(db, id); // appendTurn 是显式新回合：旧回合残留的进行中消息先封口
      insertMessageRow(db, id, seq, { role: 'user', content: userMsg, at: now });
      insertMessageRow(db, id, seq + 1, {
        role: 'assistant',
        content: assistantMsg.content ?? '',
        error: assistantMsg.error ?? null,
        interrupted: !!assistantMsg.interrupted,
        reasoning: assistantMsg.reasoning ?? '',
        trace: assistantMsg.trace ?? [],
        at: now,
      });
      refreshTurns(db, id);
      db.prepare(SQL.setTitleAndTouch).run(title, now, id);
    });
    tx();
    return { id, title, updatedAt: now };
  });
}

async function sqliteSetModelConfig(id, cfg = {}) {
  return withQueue(id, async () => {
    const { db } = await openDb(dirFor(id));
    const row = requireSession(db, id);
    const prev = parseJson(row.model_config_json, null) || {};
    const modelConfig = {
      providerId: String(cfg.providerId ?? prev.providerId ?? ''),
      model: String(cfg.model ?? prev.model ?? ''),
      effort: String(cfg.effort ?? prev.effort ?? ''),
    };
    db.prepare('UPDATE session SET model_config_json = ? WHERE id = ?').run(JSON.stringify(modelConfig), id);
    return { id, modelConfig };
  });
}

async function sqliteSetSessionUsage(id, usage) {
  return withQueue(id, async () => {
    const { db } = await openDb(dirFor(id));
    requireSession(db, id);
    const value = usage && typeof usage === 'object' ? usage : null;
    const now = Date.now();
    const tx = db.transaction(() => {
      setMeta(db, 'usage:' + id, JSON.stringify(value));
      db.prepare(SQL.touch).run(now, id);
    });
    tx();
    return { id, usage: value };
  });
}

async function sqliteRewindToUserTurn(id, keepUserTurns) {
  const keep = Math.max(0, Math.floor(Number(keepUserTurns) || 0));
  return withQueue(id, async () => {
    const { db } = await openDb(dirFor(id));
    const row = requireSession(db, id);
    const messages = db.prepare(SQL.messagesOf).all(id);
    let seen = 0;
    let kept = 0;
    let cutSeq = null;
    for (const m of messages) {
      if (m.role === 'user') {
        if (seen >= keep) { cutSeq = m.seq; break; }
        seen += 1;
      }
      kept += 1;
    }
    const now = Date.now();
    const title = kept === 0 ? t('新会话') : row.title;
    const pending = getPending(db, id);
    const pendingCut = pending && cutSeq != null && pending.seq >= cutSeq;
    // 0.27：压缩摘要覆盖到了被回退删掉的消息 → 摘要里有用户已经撤回的内容，整份作废（下一轮按原文重新累积）
    const cutRow = cutSeq != null ? messages.find((m) => m.seq === cutSeq) : null;
    const summaryAt = Number(getMeta(db, 'summaryAt:' + id)) || 0;
    const summaryStale = !!cutRow && summaryAt > 0 && summaryAt > Number(cutRow.created_at || 0);
    const tx = db.transaction(() => {
      if (pendingCut) delMeta(db, pendingKeyOf(id)); // 进行中行被回退删掉：meta 不能留脏指向
      if (summaryStale) for (const k of ['summary:', 'summaryAt:', 'summaryKeep:']) delMeta(db, k + id);
      if (cutSeq != null) {
        db.prepare(SQL.deletePartBySessionFromSeq).run(id, cutSeq);
        db.prepare(SQL.deleteMessageFromSeq).run(id, cutSeq);
      }
      refreshTurns(db, id, kept);
      db.prepare(SQL.setTitleAndTouch).run(title, now, id);
    });
    tx();
    return { id, messages: kept, title };
  });
}

// 摘要切分点：调用方给了 cutAt（摘要实际覆盖到的最后一条消息时间 + 1）就用它；
// 没给才退回「写入时刻」（旧行为）。2026-11-17 修复：压缩要跑几十秒，期间新到的消息
// 时间早于写入时刻、却不在摘要里 —— 旧实现按写入时刻切，这些消息既不在摘要里也不在历史里。
function summaryCutOf(opts) {
  const c = Number(opts?.cutAt);
  return Number.isFinite(c) && c > 0 ? c : Date.now();
}

async function sqliteSaveSummary(id, summary, opts = {}) {
  return withQueue(id, async () => {
    const { db } = await openDb(dirFor(id));
    requireSession(db, id);
    const now = Date.now();
    const cut = summaryCutOf(opts);
    const tx = db.transaction(() => {
      setMeta(db, 'summary:' + id, String(summary || ''));
      setMeta(db, 'summaryAt:' + id, String(cut));
      // 0.27：回合内压缩的边界落在一轮中间——记下「从哪一步工具调用起原样保留」（空 = 不裁）
      setMeta(db, 'summaryKeep:' + id, String(opts?.keepFromCallId || ''));
      db.prepare(SQL.touch).run(now, id);
    });
    tx();
    return { id, summaryAt: cut };
  });
}

// ---- 排队消息持久化（F8）：写 session_meta，重启/切走再回来都还在 ----
// 不写进 message 表：它还不是对话内容，重启后必须由用户确认再发。
export const MAX_QUEUED_MESSAGES = 50;
export const MAX_QUEUE_TEXT = 20000;

/**
 * 归一化排队项：只留可恢复字段；附件预览（base64 data URL）不落库，只留路径/名字/大小。
 * 脏数据（非数组、空文本且无附件）直接丢弃，不让它变成一条「点开发送没内容」的幽灵消息。
 * @param {any} items
 * @returns {Array<{id:string,text:string,pasted:string[],previews:Array<{path:string,name?:string,size?:number}>,hold:boolean}>}
 */
export function normalizeQueuedItems(items) {
  const list = Array.isArray(items) ? items.slice(0, MAX_QUEUED_MESSAGES) : [];
  const out = [];
  for (const raw of list) {
    if (!raw || typeof raw !== 'object') continue;
    const text = String(raw.text ?? '').slice(0, MAX_QUEUE_TEXT);
    const pasted = (Array.isArray(raw.pasted) ? raw.pasted : [])
      .map((x) => String(x ?? '').slice(0, MAX_QUEUE_TEXT))
      .filter((x) => x.trim());
    const previews = (Array.isArray(raw.previews) ? raw.previews : [])
      .filter((a) => a && typeof a === 'object' && String(a.path || '').trim())
      .map((a) => ({
        path: String(a.path),
        ...(a.name ? { name: String(a.name).slice(0, 300) } : {}),
        ...(Number.isFinite(a.size) ? { size: Number(a.size) } : {})
      }));
    if (!text.trim() && !pasted.length && !previews.length) continue;
    out.push({
      id: String(raw.id || '').slice(0, 80) || `q${out.length + 1}`,
      text,
      pasted,
      previews,
      hold: raw.hold !== false // 恢复出来的消息默认「等待用户点发送」
    });
  }
  return out;
}

function queueKeyOf(id) { return 'queue:' + id; }

async function sqliteSaveSessionQueue(id, items) {
  const norm = normalizeQueuedItems(items);
  const dir = dirFor(id);
  if (!existsSync(dbFileFor(dir))) return { id, count: 0 }; // 会话没有库：不写（更不能凭空建）
  return withQueue(id, async () => {
    const { db } = await openDb(dir);
    requireSession(db, id);
    const tx = db.transaction(() => {
      if (!norm.length) delMeta(db, queueKeyOf(id));
      else setMeta(db, queueKeyOf(id), JSON.stringify(norm));
    });
    tx();
    return { id, count: norm.length };
  });
}

async function sqliteLoadSessionQueue(id) {
  const dir = dirFor(id);
  if (!existsSync(dbFileFor(dir))) return []; // 没有库就没有存档：别为读一次队列建空库
  const { db } = await openDb(dir);
  const raw = getMeta(db, queueKeyOf(id));
  if (!raw) return [];
  return normalizeQueuedItems(parseJson(raw, []));
}

async function sqliteAppendNotice(id, content, kind = 'notice') {
  return withQueue(id, async () => {
    const { db } = await openDb(dirFor(id));
    requireSession(db, id);
    const now = Date.now();
    const seq = nextSeq(db, id);
    const tx = db.transaction(() => {
      sealPending(db, id); // notice 也是回合边界后的新消息，旧进行中行不能悬在它前面
      insertMessageRow(db, id, seq, { role: 'notice', kind, content: String(content || ''), at: now });
      refreshTurns(db, id);
      db.prepare(SQL.touch).run(now, id);
    });
    tx();
    return { id, updatedAt: now };
  });
}

async function sqliteRenameSession(id, title) {
  return withQueue(id, async () => {
    const { db } = await openDb(dirFor(id));
    requireSession(db, id);
    const clean = String(title || '').replace(/\n\n\[附件\][\s\S]*$/, '').trim().slice(0, 80) || t('新会话');
    const now = Date.now();
    db.prepare(SQL.setTitleAndTouch).run(clean, now, id);
    return { id, title: clean };
  });
}

async function sqliteSetSessionFlags(id, flags = {}) {
  return withQueue(id, async () => {
    const { db } = await openDb(dirFor(id));
    requireSession(db, id);
    const touched = { pinned: 'pinned' in flags, archived: 'archived' in flags, unread: 'unread' in flags };
    const current = parseJson(getMeta(db, 'flags:' + id), null) || {};
    for (const k of ['pinned', 'archived', 'unread']) if (touched[k]) current[k] = !!flags[k];
    const now = Date.now();
    const tx = db.transaction(() => {
      db.prepare(SQL.setFlags).run(
        touched.pinned ? 1 : 0, current.pinned ? 1 : 0,
        touched.archived ? 1 : 0, current.archived ? 1 : 0,
        touched.unread ? 1 : 0, current.unread ? 1 : 0,
        now, id
      );
      if (Object.keys(current).length) setMeta(db, 'flags:' + id, JSON.stringify(current));
    });
    tx();
    const after = requireSession(db, id);
    return { id, pinned: !!after.pinned, archived: !!after.archived, unread: !!after.unread };
  });
}

async function sqliteMoveSessionTo(id, targetDir) {
  return withQueue(id, async () => {
    const src = await openDb(dirFor(id));
    const row = requireSession(src.db, id);
    const target = await openDb(path.resolve(String(targetDir || '')));
    const now = Date.now();
    if (target.dbPath === src.dbPath) {
      src.db.prepare(SQL.touch).run(now, id);
      return { id, path: target.dbPath };
    }
    const messages = src.db.prepare(SQL.messagesOf).all(id);
    const parts = src.db.prepare(SQL.partsOf).all(id);
    const metaKeys = metaKeysOf(id);
    const migratedKey = 'migrated:' + id;
    const metas = metaKeys.map((k) => [k, getMeta(src.db, k)]).filter(([, v]) => v != null);
    const migrated = getMeta(src.db, migratedKey);
    const tx = target.db.transaction(() => {
      target.db.prepare(SQL.upsertSession).run(row.id, row.title, row.created_at, now, row.pinned, row.archived, row.unread, row.model_config_json);
      target.db.prepare(SQL.deletePartBySession).run(id);
      target.db.prepare(SQL.deleteMessageBySession).run(id);
      for (const m of messages) insertRawMessageRow(target.db, m);
      for (const p of parts) insertRawPartRow(target.db, p);
      for (const [k, v] of metas) setMeta(target.db, k, v);
      setMeta(target.db, 'turns:' + id, String(Math.floor(messages.length / 2)));
      setMeta(target.db, migratedKey, migrated == null ? 'moved' : migrated);
    });
    tx();
    const srcTx = src.db.transaction(() => {
      src.db.prepare(SQL.deletePartBySession).run(id);
      src.db.prepare(SQL.deleteMessageBySession).run(id);
      src.db.prepare(SQL.deleteSession).run(id);
      for (const k of metaKeys) delMeta(src.db, k);
    });
    srcTx();
    return { id, path: target.dbPath };
  });
}

async function sqliteDeleteSession(id) {
  const { db } = await openDb(dirFor(id));
  const exists = db.prepare(SQL.existsInSession).get(id);
  if (!exists) return true;
  const tx = db.transaction(() => {
    db.prepare(SQL.deletePartBySession).run(id);
    db.prepare(SQL.deleteMessageBySession).run(id);
    db.prepare(SQL.deleteSession).run(id);
    for (const k of metaKeysOf(id)) delMeta(db, k);
    // migrated:<id> 保留：旧 JSON 只读导入过，删会话后不能因为旧文件还在而复活
  });
  tx();
  return true;
}

/**
 * 跨项目发现用：某个会话目录对应的 DB 里是否有该会话。
 * 只查 session 表；不创建 DB、不解析消息体。json 后端下返回 false（沿用文件名扫描）。
 * @param {string} id
 * @param {string} sessionsDir
 * @returns {Promise<boolean>}
 */
export async function sessionExistsInDir(id, sessionsDir) {
  if (!OK_ID.test(id)) return false;
  if (!useSqliteStore()) return false;
  const dbPath = dbFileFor(sessionsDir);
  if (!existsSync(dbPath)) return false;
  let db = null;
  try {
    const Database = await databaseClass();
    db = new Database(dbPath, { fileMustExist: true, ...sqliteBindingOptions() });
    return !!db.prepare(SQL.existsInSession).get(id);
  } catch {
    return false;
  } finally {
    try { db?.close(); } catch { /* ignore */ }
  }
}

// ---- JSON 后端（保留给单测 / FINALCHECK_SESSION_STORE=json；生产不再走这里） ----
const fileOf = (id) => path.join(dirFor(id), `session-${id}.json`);

// 终审 P2#8：同 id 并发 appendTurn 串行化（进程内 Promise 队列），防读改写丢更新
const queues = new Map();
const withQueue = (id, fn) => {
  const prev = queues.get(id) || Promise.resolve();
  const next = prev.catch(() => {}).then(fn);
  queues.set(id, next);
  return next;
};

// 终审 P2#7：tmp+rename 原子写，防写盘中途截断导致会话丢失
// atomicWrite 已统一收口到 ./async-utils.mjs

// 会话标题只取可读形式：技能展开段折成「✦ 名称」，工作流模板折成「Workflow · 任务」
/**
 * @param {string} [text]
 * @returns {string}
 */
export function prettyTitle(text) {
  const s = String(text || '').replace(/\n\n\[附件\][\s\S]*$/, '').trim();
  const skill = s.match(/^\[技能\]\s*([^（(]+)/);
  if (skill) return `✦ ${skill[1].trim().slice(0, 24)}`;
  if (s.startsWith('请用 run_workflow')) {
    const task = s.match(/\n任务：([^\n]+)/);
    return `Workflow · ${(task?.[1] || '多 agent 工作流').trim().slice(0, 24)}`;
  }
  return s.slice(0, 40);
}

async function jsonNewSession(title = t('新会话'), sessionsDir = defaultDir()) {
  const base = path.resolve(sessionsDir);
  await mkdir(base, { recursive: true });
  const now = Date.now();
  const s = { id: randomUUID(), title: String(title).slice(0, 60), createdAt: now, updatedAt: now, messages: [] };
  await writeFile(path.join(base, `session-${s.id}.json`), JSON.stringify(s), 'utf8');
  return s;
}

async function jsonListSessions(sessionsDir = defaultDir()) {
  const base = path.resolve(sessionsDir); // 默认「当前项目」；显式传入时才列别的项目目录
  await mkdir(base, { recursive: true });
  const files = (await readdir(base)).filter((f) => f.startsWith('session-') && f.endsWith('.json'));
  const out = [];
  for (const f of files) {
    try {
      const s = JSON.parse(await readFile(path.join(base, f), 'utf8'));
      out.push({
        id: s.id,
        title: String(s.title || '').replace(/\n\n\[附件\][\s\S]*$/, '').trim() || t('新会话'),
        createdAt: s.createdAt,
        updatedAt: s.updatedAt,
        turns: Math.floor((s.messages || []).length / 2),
        pinned: !!s.pinned,
        archived: !!s.archived,
        unread: !!s.unread,
        modelConfig: s.modelConfig || null,
        path: path.join(base, f)
      });
    } catch { /* 损坏文件跳过 */ }
  }
  // 顺序固定：新建的排在最上面；点开/发消息只更新 updatedAt，不参与排序（旧数据没有 createdAt 时退回 updatedAt）
  return out.sort((a, b) => (Number(b.pinned) - Number(a.pinned)) || (Number(a.archived) - Number(b.archived)) || ((b.createdAt || b.updatedAt) - (a.createdAt || a.updatedAt)));
}

async function jsonGetModelConfig(id) {
  const s = await jsonLoadSession(id);
  return s.modelConfig && typeof s.modelConfig === 'object' ? s.modelConfig : {};
}

async function jsonLoadSession(id) {
  return JSON.parse(await readFile(fileOf(id), 'utf8'));
}

async function jsonAppendTurn(id, userMsg, assistantMsg) {
  return withQueue(id, async () => {
    const s = await jsonLoadSession(id);
    s.messages.push({ role: 'user', content: userMsg, at: Date.now() });
    s.messages.push({ role: 'assistant', content: assistantMsg.content ?? '', error: assistantMsg.error ?? null, interrupted: !!assistantMsg.interrupted, reasoning: assistantMsg.reasoning ?? '', trace: assistantMsg.trace ?? [], model: assistantMsg.model ?? null, at: Date.now() });
    const firstUser = s.messages.find((m) => m.role === 'user');
    if (s.messages.filter((m) => m.role === 'user').length === 1 && firstUser) {
      s.title = prettyTitle(firstUser.content) || t('新会话');
    }
    s.updatedAt = Date.now();
    await atomicWrite(fileOf(s.id), JSON.stringify(s));
    return { id: s.id, title: s.title, updatedAt: s.updatedAt };
  });
}

async function jsonAppendUserMessage(id, userMsg, source) {
  return withQueue(id, async () => {
    const s = await jsonLoadSession(id);
    s.messages.push({ role: 'user', content: userMsg, ...(source ? { source } : {}), at: Date.now() });
    const firstUser = s.messages.find((m) => m.role === 'user');
    if (s.messages.filter((m) => m.role === 'user').length === 1 && firstUser) {
      s.title = prettyTitle(firstUser.content) || t('新会话');
    }
    s.updatedAt = Date.now();
    await atomicWrite(fileOf(s.id), JSON.stringify(s));
    return { id: s.id, title: s.title, updatedAt: s.updatedAt };
  });
}

async function jsonAppendAssistantMessage(id, assistantMsg) {
  return withQueue(id, async () => {
    const s = await jsonLoadSession(id);
    s.messages.push({
      role: 'assistant',
      content: assistantMsg.content ?? '',
      error: assistantMsg.error ?? null,
      interrupted: !!assistantMsg.interrupted,
      reasoning: assistantMsg.reasoning ?? '',
      trace: assistantMsg.trace ?? [],
      workedMs: assistantMsg.workedMs ?? null,
      model: assistantMsg.model ?? null,
      at: Date.now()
    });
    s.updatedAt = Date.now();
    await atomicWrite(fileOf(s.id), JSON.stringify(s));
    return { id: s.id, title: s.title, updatedAt: s.updatedAt };
  });
}

async function jsonSetModelConfig(id, cfg = {}) {
  return withQueue(id, async () => {
    const s = await jsonLoadSession(id);
    const prev = s.modelConfig || {};
    s.modelConfig = {
      providerId: String(cfg.providerId ?? prev.providerId ?? ''),
      model: String(cfg.model ?? prev.model ?? ''),
      effort: String(cfg.effort ?? prev.effort ?? ''),
    };
    await atomicWrite(fileOf(s.id), JSON.stringify(s));
    return { id: s.id, modelConfig: s.modelConfig };
  });
}

async function jsonSetSessionUsage(id, usage) {
  return withQueue(id, async () => {
    const s = await jsonLoadSession(id);
    s.usage = usage && typeof usage === 'object' ? usage : null;
    s.updatedAt = Date.now();
    await atomicWrite(fileOf(s.id), JSON.stringify(s));
    return { id: s.id, usage: s.usage };
  });
}

async function jsonRewindToUserTurn(id, keepUserTurns) {
  const keep = Math.max(0, Math.floor(Number(keepUserTurns) || 0));
  return withQueue(id, async () => {
    const s = await jsonLoadSession(id);
    const out = [];
    let seen = 0;
    for (const m of s.messages || []) {
      if (m.role === 'user') {
        if (seen >= keep) break;
        seen += 1;
      }
      out.push(m);
    }
    const removed = (s.messages || [])[out.length];
    if (removed && Number(s.summaryAt) > 0 && Number(s.summaryAt) > Number(removed.at || 0)) {
      delete s.summary; delete s.summaryAt; delete s.summaryKeep; // 摘要覆盖了被回退的消息：作废
    }
    s.messages = out;
    if (!out.length) s.title = t('新会话');
    s.updatedAt = Date.now();
    await atomicWrite(fileOf(s.id), JSON.stringify(s));
    return { id: s.id, messages: out.length, title: s.title };
  });
}

async function jsonSaveSummary(id, summary, opts = {}) {
  return withQueue(id, async () => {
    const s = await jsonLoadSession(id);
    s.summary = String(summary || '');
    s.summaryAt = summaryCutOf(opts);
    if (opts?.keepFromCallId) s.summaryKeep = String(opts.keepFromCallId); else delete s.summaryKeep;
    s.updatedAt = Date.now();
    await atomicWrite(fileOf(s.id), JSON.stringify(s));
    return { id: s.id, summaryAt: s.summaryAt };
  });
}

async function jsonAppendNotice(id, content, kind = 'notice') {
  return withQueue(id, async () => {
    const s = await jsonLoadSession(id);
    s.messages.push({ role: 'notice', kind, content: String(content || ''), at: Date.now() });
    s.updatedAt = Date.now();
    await atomicWrite(fileOf(s.id), JSON.stringify(s));
    return { id: s.id, updatedAt: s.updatedAt };
  });
}

async function jsonRenameSession(id, title) {
  return withQueue(id, async () => {
    const s = await jsonLoadSession(id);
    s.title = String(title || '').replace(/\n\n\[附件\][\s\S]*$/, '').trim().slice(0, 80) || t('新会话');
    s.updatedAt = Date.now();
    await atomicWrite(fileOf(s.id), JSON.stringify(s));
    return { id: s.id, title: s.title };
  });
}

async function jsonSetSessionFlags(id, flags = {}) {
  return withQueue(id, async () => {
    const s = await jsonLoadSession(id);
    for (const k of ['pinned', 'archived', 'unread']) if (k in flags) s[k] = !!flags[k];
    s.updatedAt = Date.now();
    await atomicWrite(fileOf(s.id), JSON.stringify(s));
    return { id: s.id, pinned: !!s.pinned, archived: !!s.archived, unread: !!s.unread };
  });
}

async function jsonMoveSessionTo(id, targetDir) {
  return withQueue(id, async () => {
    const s = await jsonLoadSession(id);
    s.updatedAt = Date.now();
    const destDir = path.resolve(String(targetDir || ''));
    await mkdir(destDir, { recursive: true });
    const dest = path.join(destDir, `session-${s.id}.json`);
    await atomicWrite(dest, JSON.stringify(s));
    await unlink(fileOf(id)).catch(() => {});
    return { id: s.id, path: dest };
  });
}

async function jsonDeleteSession(id) {
  await unlink(fileOf(id)).catch(() => {});
  return true;
}

// ---- 对外导出：签名与返回形状保持不变 ----
/**
 * 新建会话（sqlite / json 后端返回形状一致）。
 * @param {string} [title]
 * @returns {Promise<SessionRecord>}
 */
export async function newSession(title = t('新会话')) {
  return useSqliteStore() ? sqliteNewSession(title) : jsonNewSession(title);
}

/**
 * 在显式会话目录中新建会话（不读/不改 FINALCHECK_SESSIONS_DIR，也不碰当前项目）。
 * 供 Super-Agent 等跨工作区并行派活使用；返回形状与 newSession() 完全一致。
 * @param {string} sessionsDir
 * @param {string} [title]
 * @returns {Promise<SessionRecord>}
 */
export async function newSessionIn(sessionsDir, title = t('新会话')) {
  if (typeof sessionsDir !== 'string' || !sessionsDir.trim()) throw new Error('非法会话目录');
  const dir = path.resolve(sessionsDir.trim());
  return useSqliteStore() ? sqliteNewSession(title, dir) : jsonNewSession(title, dir);
}

/**
 * 列出当前项目的会话摘要（按 pinned/archived/时间排序）。
 * @returns {Promise<SessionSummary[]>}
 */
export async function listSessions() {
  return useSqliteStore() ? sqliteListSessions() : jsonListSessions();
}

/**
 * 只读列表：按显式会话目录列出会话（不读/不改 FINALCHECK_SESSIONS_DIR，也不碰当前项目）。
 * 侧栏「同时展开多个 Workspace」用它列别的项目；返回形状与 listSessions() 完全一致。
 * projectId → 目录的解析由调用方（project-sessions.mjs）完成，这里只管目录。
 * @param {string} sessionsDir
 * @returns {Promise<SessionSummary[]>}
 */
export async function listSessionsIn(sessionsDir) {
  if (typeof sessionsDir !== 'string' || !sessionsDir.trim()) throw new Error('非法会话目录');
  const dir = path.resolve(sessionsDir.trim());
  return useSqliteStore() ? sqliteListSessions(dir) : jsonListSessions(dir);
}

/**
 * 读取完整会话（消息 + trace + 摘要/用量/flags）；id 非法直接抛错。
 * @param {string} id
 * @returns {Promise<SessionRecord>}
 */
export async function loadSession(id) {
  if (!OK_ID.test(id)) throw new Error('非法会话 ID');
  return useSqliteStore() ? sqliteLoadSession(id) : jsonLoadSession(id);
}

/**
 * 追加一个完整回合（user + assistant），首轮自动用 user 文本生成标题。
 * @param {string} id
 * @param {string} userMsg
 * @param {SessionMessageInput} assistantMsg
 * @returns {Promise<SessionMutation>}
 */
export async function appendTurn(id, userMsg, assistantMsg) {
  if (!OK_ID.test(id)) throw new Error('非法会话 ID');
  return useSqliteStore() ? sqliteAppendTurn(id, userMsg, assistantMsg) : jsonAppendTurn(id, userMsg, assistantMsg);
}

/**
 * 只追加 user 消息（工具开始前的半回合落库）。
 * @param {string} id
 * @param {string} userMsg
 * @param {string} [source]
 * @returns {Promise<SessionMutation>}
 */
export async function appendUserMessage(id, userMsg, source) {
  if (!OK_ID.test(id)) throw new Error('非法会话 ID');
  const trustedSource = AUTOMATIC_SOURCES.includes(source) ? source : undefined;
  return useSqliteStore() ? sqliteAppendUserMessage(id, userMsg, trustedSource) : jsonAppendUserMessage(id, userMsg, trustedSource);
}

/**
 * 只追加 assistant 消息（已有进行中的 assistant 行时同 id 收尾，不重复插入）。
 * @param {string} id
 * @param {SessionMessageInput} assistantMsg
 * @returns {Promise<SessionMutation>}
 */
export async function appendAssistantMessage(id, assistantMsg) {
  if (!OK_ID.test(id)) throw new Error('非法会话 ID');
  return useSqliteStore() ? sqliteAppendAssistantMessage(id, assistantMsg) : jsonAppendAssistantMessage(id, assistantMsg);
}

/**
 * 工具调用级别落库（只 SQLite 后端；JSON 后端保持现状，直接 no-op）。
 * 调用点：agent-service 的 onToolLifecycle（index.mjs 接线）——开始一次、结束一次，不做流式逐 delta 写。
 * @param {string} id
 * @param {ToolLifecycleEvent} [tool]
 * @returns {Promise<{messageId:string, partId:string, seq:number}|null>}
 */
export async function appendToolStart(id, tool = {}) {
  if (!OK_ID.test(id)) throw new Error('非法会话 ID');
  return useSqliteStore() ? sqliteAppendToolStart(id, tool) : null;
}

/**
 * 工具执行结束：按 tool_call id / 工具名 / FIFO 找回同一条 running part 并补状态。
 * @param {string} id
 * @param {ToolLifecycleEvent} [tool]
 * @returns {Promise<{messageId:string, partId:string, status:string}|null>}
 */
export async function appendToolEnd(id, tool = {}) {
  if (!OK_ID.test(id)) throw new Error('非法会话 ID');
  return useSqliteStore() ? sqliteAppendToolEnd(id, tool) : null;
}

/**
 * 启动时收尾：把上次进程崩溃/被强杀留下的 status='running' 工具调用改成 status='interrupted'。
 * 为什么必须有：卡片上一直挂着「运行中」但主人已经不在，用户会以为还在跑；
 * 而且工作流恢复入口需要一个明确的「中断」状态才知道该重放哪些节点。
 * 只改 part 的 JSON，不动 message/seq；JSON 后端（纯 Node 测试）no-op。
 * @param {string} projectDir 项目根目录（<dir>/.finalcheck/finalcheck.db）
 * @returns {Promise<number>} 改了多少条
 */
export async function markInterruptedRunningParts(projectDir) {
  if (!useSqliteStore()) return 0;
  const dir = String(projectDir || '').trim();
  if (!dir) return 0;
  if (!existsSync(dbFileFor(dir))) return 0; // 没库就别为它建一个空库
  const { db } = await openDb(dir);
  const rows = db.prepare(SQL.listRunningToolParts).all();
  if (!rows.length) return 0;
  const upd = db.prepare(SQL.updatePartData);
  let n = 0;
  const tx = db.transaction((list) => {
    for (const r of list) {
      let data;
      try { data = JSON.parse(r.data_json); } catch { continue; }
      if (!data || typeof data !== 'object' || data.status !== 'running') continue;
      data.status = 'interrupted';
      data.interrupted = true;
      data.interruptReason = 'APP_RESTART'; // 文案由界面渲染（应用重启导致中断），库里只存原因码
      upd.run(JSON.stringify(data), r.id);
      n += 1;
    }
  });
  tx(rows);
  return n;
}

/**
 * 工作流子代理的工具调用开始：写一条 status='running' 的 part。
 * 合成 message_id = `wf:<runId>:<stepId>`（不写 message 表，loadSession 不会读到）。
 * JSON 后端 no-op（返回 false，不抛错）。
 * @param {string} sessionId
 * @param {{runId?:string, stepId?:string, tool?:ToolLifecycleEvent}} [params]
 * @returns {Promise<{messageId:string, partId:string, seq:number, status:string}|false>}
 */
export async function appendWorkflowToolStart(sessionId, params = {}) {
  if (!OK_ID.test(sessionId)) throw new Error('非法会话 ID');
  return useSqliteStore() ? sqliteAppendWorkflowToolStart(sessionId, params) : false;
}

/**
 * 工作流子代理的工具调用结束：按 tool_call id（没有则工具名/FIFO）更新同一条 running part。
 * JSON 后端 no-op（返回 false，不抛错）。
 * @param {string} sessionId
 * @param {{runId?:string, stepId?:string, tool?:ToolLifecycleEvent}} [params]
 * @returns {Promise<{messageId:string, partId:string, status:string}|false>}
 */
export async function appendWorkflowToolEnd(sessionId, params = {}) {
  if (!OK_ID.test(sessionId)) throw new Error('非法会话 ID');
  return useSqliteStore() ? sqliteAppendWorkflowToolEnd(sessionId, params) : false;
}

/**
 * 列出某个工作流 run 落下的工具 part（含进程被杀后仍为 running 的条目；诊断/后续 UI 用）。
 * JSON 后端没有该表，返回空数组。
 * @param {string} sessionId
 * @param {string} runId
 * @returns {Promise<Array<{partId:string, messageId:string, seq:number, stepId:string, status:string|null, name:string, callId:string|null, args:any, result:any, error:string|null, ms:number|null, startedAt:number|null}>>}
 */
export async function listWorkflowToolParts(sessionId, runId) {
  if (!OK_ID.test(sessionId)) throw new Error('非法会话 ID');
  return useSqliteStore() ? sqliteListWorkflowToolParts(sessionId, runId) : [];
}

/**
 * 保存会话的模型选择（未给的字段沿用旧值）。
 * @param {string} id
 * @param {{providerId?:string, model?:string, effort?:string}} [cfg]
 * @returns {Promise<{id:string, modelConfig:ModelConfig}>}
 */
export async function setModelConfig(id, cfg = {}) {
  if (!OK_ID.test(id)) throw new Error('非法会话 ID');
  return useSqliteStore() ? sqliteSetModelConfig(id, cfg) : jsonSetModelConfig(id, cfg);
}

/**
 * 只读会话的模型选择（不看消息体）：运行中的回合 / 工作流每一步开始前用它取最新值。
 * 会话不存在时抛错，由调用方吞掉并回落到全局默认。
 * @param {string} id
 * @returns {Promise<ModelConfig>}
 */
export async function getModelConfig(id) {
  if (!OK_ID.test(id)) throw new Error('非法会话 ID');
  return useSqliteStore() ? sqliteGetModelConfig(id) : jsonGetModelConfig(id);
}

/**
 * 保存会话用量统计（对象原样透传，非对象存 null）。
 * @param {string} id
 * @param {any} usage
 * @returns {Promise<{id:string, usage:any}>}
 */
export async function setSessionUsage(id, usage) {
  if (!OK_ID.test(id)) throw new Error('非法会话 ID');
  return useSqliteStore() ? sqliteSetSessionUsage(id, usage) : jsonSetSessionUsage(id, usage);
}

/**
 * 回退到第 keepUserTurns 个用户回合之前（保留前 N 个 user 回合及其 assistant 回复）。
 * @param {string} id
 * @param {number} keepUserTurns
 * @returns {Promise<{id:string, messages:number, title:string}>}
 */
export async function rewindToUserTurn(id, keepUserTurns) {
  if (!OK_ID.test(id)) throw new Error('非法会话 ID');
  return useSqliteStore() ? sqliteRewindToUserTurn(id, keepUserTurns) : jsonRewindToUserTurn(id, keepUserTurns);
}

/**
 * 保存会话摘要（上下文压缩用）。
 * @param {string} id
 * @param {string} summary
 * @param {{cutAt?:number}} [opts] cutAt：摘要覆盖到的最后一条消息时间 + 1（切分点）
 * @returns {Promise<{id:string, summaryAt:number}>}
 */
export async function saveSummary(id, summary, opts = {}) {
  if (!OK_ID.test(id)) throw new Error('非法会话 ID');
  return useSqliteStore() ? sqliteSaveSummary(id, summary, opts) : jsonSaveSummary(id, summary, opts);
}

/**
 * 每轮任务摘要的存取（2026-11-17 规格 §4 步 6-7）。
 *
 * 存在 session_meta 的 `roundSummaries:<id>` 里，格式是 JSON 数组：
 *   [{ id, text, at, ancient?: true }]
 * 为什么不开新表：这是会话元数据、量恒定为「最近 10 份 + 1 份古老」
 * （规格 §3.3 的滚动合并保证上限），复用既有 meta 通道最省事，也不动 schema。
 * @param {string} id
 * @param {Array<{id?:string,text:string,at?:number,ancient?:boolean}>} summaries
 */
export async function saveRoundSummaries(id, summaries) {
  if (!OK_ID.test(id)) throw new Error('非法会话 ID');
  const list = Array.isArray(summaries) ? summaries : [];
  const payload = JSON.stringify(list);
  if (!useSqliteStore()) {
    try {
      const dir = dirFor(id);
      const file = path.join(dir, 'meta.json');
      let meta = {};
      try { meta = JSON.parse(await readFile(file, 'utf8')) || {}; } catch { /* 首次 */ }
      meta['roundSummaries:' + id] = payload;
      meta['roundSummariesAt:' + id] = Date.now();
      await writeFile(file, JSON.stringify(meta, null, 2), 'utf8');
    } catch { /* 摘要落盘失败不阻断 */ }
    return { ok: true, count: list.length };
  }
  return withQueue(id, async () => {
    const { db } = await openDb(dirFor(id));
    requireSession(db, id);
    db.transaction(() => {
      setMeta(db, 'roundSummaries:' + id, payload);
      setMeta(db, 'roundSummariesAt:' + id, String(Date.now()));
    })();
    return { ok: true, count: list.length };
  });
}

/** 读回每轮任务摘要；没有则空数组。 */
export async function loadRoundSummaries(id) {
  if (!OK_ID.test(id)) return [];
  try {
    if (!useSqliteStore()) {
      const file = path.join(dirFor(id), 'meta.json');
      const meta = JSON.parse(await readFile(file, 'utf8')) || {};
      const raw = meta['roundSummaries:' + id];
      const parsed = raw ? JSON.parse(raw) : [];
      return Array.isArray(parsed) ? parsed : [];
    }
    const { db } = await openDb(dirFor(id));
    const raw = getMeta(db, 'roundSummaries:' + id);
    if (!raw) return [];
    const parsed = parseJson(raw, []);
    return Array.isArray(parsed) ? parsed : [];
  } catch { return []; }
}

/**
 * 追加一条 notice 消息（系统提示，不占用户回合）。
 * @param {string} id
 * @param {string} content
 * @param {string} [kind]
 * @returns {Promise<{id:string, updatedAt:number}>}
 */
export async function appendNotice(id, content, kind = 'notice') {
  if (!OK_ID.test(id)) throw new Error('非法会话 ID');
  return useSqliteStore() ? sqliteAppendNotice(id, content, kind) : jsonAppendNotice(id, content, kind);
}

/**
 * 重命名会话（去掉附件段，最长 80 字；空标题回退「新会话」）。
 * @param {string} id
 * @param {string} title
 * @returns {Promise<{id:string, title:string}>}
 */
export async function renameSession(id, title) {
  if (!OK_ID.test(id)) throw new Error('非法会话 ID');
  return useSqliteStore() ? sqliteRenameSession(id, title) : jsonRenameSession(id, title);
}

/**
 * 设置会话标记（只改动显式给出的字段，其余保持原值）。
 * @param {string} id
 * @param {{pinned?:boolean, archived?:boolean, unread?:boolean}} [flags]
 * @returns {Promise<{id:string, pinned:boolean, archived:boolean, unread:boolean}>}
 */
export async function setSessionFlags(id, flags = {}) {
  if (!OK_ID.test(id)) throw new Error('非法会话 ID');
  return useSqliteStore() ? sqliteSetSessionFlags(id, flags) : jsonSetSessionFlags(id, flags);
}

/**
 * 标记已读（setSessionFlags 的便捷包装；失败返回 null，不抛错）。
 * @param {string} id
 * @returns {Promise<{id:string, pinned:boolean, archived:boolean, unread:boolean}|null>}
 */
export async function markRead(id) {
  try { return await setSessionFlags(id, { unread: false }); } catch { return null; }
}

/**
 * 保存某会话的待发送队列（session_meta，不进 message 表）。
 * 空数组 = 清掉存档（用户已经发完/删光）。JSON 后端 no-op（它没有 meta 表）。
 * @param {string} id
 * @param {Array<{id?:string,text?:string,pasted?:string[],previews?:Array<object>,hold?:boolean}>} items
 * @returns {Promise<{id:string, count:number}>}
 */
export async function saveSessionQueue(id, items) {
  if (!OK_ID.test(id)) throw new Error('非法会话 ID');
  if (!useSqliteStore()) return { id, count: 0 };
  return sqliteSaveSessionQueue(id, items);
}

/**
 * 读取某会话的待发送队列（重启后恢复用）。没有存档 → []。
 * 读出来的条目一律 hold=「等待用户点发送」，避免恢复后自己又跑起来。
 * @param {string} id
 * @returns {Promise<Array<object>>}
 */
export async function loadSessionQueue(id) {
  if (!OK_ID.test(id)) return [];
  if (!useSqliteStore()) return [];
  try {
    const list = await sqliteLoadSessionQueue(id);
    return list.map((it) => ({ ...it, hold: true }));
  } catch { return []; }
}

/**
 * 把会话迁到另一个项目目录（DB 间搬运消息/parts/meta；json 后端挪文件）。
 * @param {string} id
 * @param {string} targetDir
 * @returns {Promise<{id:string, path:string}>}
 */
export async function moveSessionTo(id, targetDir) {
  if (!OK_ID.test(id)) throw new Error('非法会话 ID');
  return useSqliteStore() ? sqliteMoveSessionTo(id, targetDir) : jsonMoveSessionTo(id, targetDir);
}

/**
 * 删除会话（不复活旧 JSON 导入；不存在时也返回 true）。
 * @param {string} id
 * @returns {Promise<boolean>}
 */
export async function deleteSession(id) {
  if (!OK_ID.test(id)) throw new Error('非法会话 ID');
  return useSqliteStore() ? sqliteDeleteSession(id) : jsonDeleteSession(id);
}
