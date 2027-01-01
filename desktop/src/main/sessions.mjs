// @ts-check
// 会话持久化：DeepSeek 式多会话。
// 两种后端（对外签名 / 返回形状完全一致，渲染层无感）：
// - sqlite（生产默认，Electron 运行时）：<项目>/.finalcheck/finalcheck.db，WAL，参数绑定；
// - json（兼容旧测试 / FINALCHECK_SESSION_STORE=json）：<项目>/.finalcheck/sessions/session-<id>.json。
// 旧 JSON 只在 sqlite 后端首次打开该项目时「只读导入」，永不删除/覆盖。
import { mkdir } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
// 双语：默认会话标题会写进库并显示在侧栏（zh 下 t() 原样返回，写库内容不变）
import { t } from '../renderer/i18n/core.mjs';
import {
  SQL,
  databaseClass,
  sqliteBindingOptions,
  dbFileFor,
  createDbPool,
  getMeta,
  setMeta,
  delMeta,
  parseJson,
  safeJson,
  requireSession,
  nextSeq,
  refreshTurns,
  pendingKeyOf,
  metaKeysOf,
} from './sessions/schema.mjs';
import {
  dataToTrace,
  getPending,
  sealPending,
  runningToolPart,
  finalizePendingMessage,
  insertMessageRow,
  insertRawMessageRow,
  insertRawPartRow,
  prettyTitle,
} from './sessions/serializers.mjs';
import { migrateLegacy } from './sessions/legacy-import.mjs';
import { createWorkflowPartsStore } from './sessions/workflow-parts.mjs';
import {
  withQueue,
  MAX_QUEUED_MESSAGES,
  MAX_QUEUE_TEXT,
  normalizeQueuedItems,
  createQueueSummaryStore,
} from './sessions/queue-summary.mjs';
import { createJsonStore } from './sessions/json-store.mjs';

export { MAX_QUEUED_MESSAGES, MAX_QUEUE_TEXT, normalizeQueuedItems, prettyTitle };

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

// ---- SQLite 连接池与子模块装配 ----
const { openDb, closeAllSessionDatabases: closeAllDbs } = createDbPool(migrateLegacy);

/** 关闭全部 SQLite 连接（测试清理临时目录 / 退出前用；正常进程退出由系统回收）
 * @returns {void}
 */
export function closeAllSessionDatabases() {
  closeAllDbs();
}

const {
  sqliteListWorkflowToolParts,
  sqliteAppendWorkflowToolStart,
  sqliteAppendWorkflowToolEnd,
} = createWorkflowPartsStore({ openDb, dirFor, withQueue });

const {
  sqliteSaveSummary,
  sqliteSaveSessionQueue,
  sqliteLoadSessionQueue,
  saveRoundSummariesImpl,
  loadRoundSummariesImpl,
} = createQueueSummaryStore({ openDb, dirFor });

const {
  jsonNewSession,
  jsonListSessions,
  jsonGetModelConfig,
  jsonLoadSession,
  jsonAppendTurn,
  jsonAppendUserMessage,
  jsonAppendAssistantMessage,
  jsonSetModelConfig,
  jsonSetSessionUsage,
  jsonRewindToUserTurn,
  jsonSaveSummary,
  jsonAppendNotice,
  jsonRenameSession,
  jsonSetSessionFlags,
  jsonMoveSessionTo,
  jsonDeleteSession,
} = createJsonStore({ dirFor, defaultDir });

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
  return saveRoundSummariesImpl(id, summaries, useSqliteStore());
}

/** 读回每轮任务摘要；没有则空数组。 */
export async function loadRoundSummaries(id) {
  if (!OK_ID.test(id)) return [];
  return loadRoundSummariesImpl(id, useSqliteStore());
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
