// @ts-check
// SQLite 会话存储基础设施：DDL、SQL 语句表、better-sqlite3 绑定/ABI 校验、连接池与元读写辅助。
import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';

export const SESSION_FILE = /^session-([a-f0-9-]{8,64})\.json$/;
export const DB_FILE = 'finalcheck.db';
export const SCHEMA_VERSION = '1';
export const PENDING_KEY = 'pending:';
export const TOOL_PENDING_ERROR = '未完成（进程中断）';

export const DDL = `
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

export const SQL = {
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

export async function databaseClass() {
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
export function sqliteBindingOptions() {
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
 * @param {string} sessionsDir
 * @returns {string}
 */
export function dbFileFor(sessionsDir) {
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

/**
 * 创建 SQLite 连接池：按 dbPath 复用连接，首次打开自动执行 onReady（例如旧 JSON 迁移）。
 * @param {(entry: { db: any, dbPath: string, dir: string, ready: Promise<void>|null }) => Promise<void>} onReady
 */
export function createDbPool(onReady) {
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
    if (!entry.ready) entry.ready = onReady(entry);
    await entry.ready;
    return entry;
  }

  function closeAllSessionDatabases() {
    for (const entry of dbs.values()) {
      try { entry.db.close(); } catch { /* 已关闭 */ }
    }
    dbs.clear();
    opening.clear();
  }

  return { openDb, closeAllSessionDatabases };
}

export function getMeta(db, key) {
  const row = db.prepare(SQL.sessionMetaGet).get(key);
  return row ? row.value : null;
}

export function setMeta(db, key, value) {
  db.prepare(SQL.sessionMetaSet).run(key, String(value));
}

export function delMeta(db, key) {
  db.prepare(SQL.sessionMetaDel).run(key);
}

export function parseJson(text, fallback = null) {
  if (text == null) return fallback;
  try { return JSON.parse(text); } catch { return fallback; }
}

export const safeJson = (value, fallback = 'null') => {
  try { return JSON.stringify(value); } catch { return fallback; }
};

export function requireSession(db, id) {
  const row = db.prepare(SQL.sessionRow).get(id);
  if (!row) throw new Error('会话不存在');
  return row;
}

export function nextSeq(db, id) {
  const row = db.prepare(SQL.nextSeq).get(id);
  return Number(row?.seq || 0);
}

// 轮数只在写入时维护到 session_meta，listSessions 就不用再碰 message 表（更不会读消息体）
export function refreshTurns(db, id, knownCount = null) {
  const n = knownCount == null ? Number(db.prepare(SQL.countMessages).get(id)?.n || 0) : Number(knownCount) || 0;
  setMeta(db, 'turns:' + id, String(Math.floor(n / 2)));
}

export function pendingKeyOf(id) {
  return PENDING_KEY + id;
}

export function metaKeysOf(sessionId) {
  return ['usage:' + sessionId, 'summary:' + sessionId, 'summaryAt:' + sessionId, 'summaryKeep:' + sessionId, 'flags:' + sessionId, 'turns:' + sessionId, pendingKeyOf(sessionId)];
}
