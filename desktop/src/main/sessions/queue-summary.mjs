// @ts-check
// 会话串行写入队列、待发送排队消息（F8）与摘要/每轮任务摘要读写辅助。
import { existsSync } from 'node:fs';
import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import {
  SQL,
  dbFileFor,
  getMeta,
  setMeta,
  delMeta,
  parseJson,
  requireSession,
} from './schema.mjs';

// 终审 P2#8：同 id 并发 appendTurn 串行化（进程内 Promise 队列），防读改写丢更新
const queues = new Map();
export const withQueue = (id, fn) => {
  const prev = queues.get(id) || Promise.resolve();
  const next = prev.catch(() => {}).then(fn);
  queues.set(id, next);
  return next;
};

// 摘要切分点：调用方给了 cutAt（摘要实际覆盖到的最后一条消息时间 + 1）就用它；
// 没给才退回「写入时刻」（旧行为）。2026-11-17 修复：压缩要跑几十秒，期间新到的消息
// 时间早于写入时刻、却不在摘要里 —— 旧实现按写入时刻切，这些消息既不在摘要里也不在历史里。
export function summaryCutOf(opts) {
  const c = Number(opts?.cutAt);
  return Number.isFinite(c) && c > 0 ? c : Date.now();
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

function queueKeyOf(id) {
  return 'queue:' + id;
}

/**
 * 创建 SQLite/JSON 摘要、每轮摘要与待发送队列存储辅助。
 * @param {{ openDb: (dir: string) => Promise<any>, dirFor: (id?: string|null) => string }} deps
 */
export function createQueueSummaryStore({ openDb, dirFor }) {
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

  async function saveRoundSummariesImpl(id, summaries, useSqlite) {
    const list = Array.isArray(summaries) ? summaries : [];
    const payload = JSON.stringify(list);
    if (!useSqlite) {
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

  async function loadRoundSummariesImpl(id, useSqlite) {
    try {
      if (!useSqlite) {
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

  return {
    sqliteSaveSummary,
    sqliteSaveSessionQueue,
    sqliteLoadSessionQueue,
    saveRoundSummariesImpl,
    loadRoundSummariesImpl,
  };
}
