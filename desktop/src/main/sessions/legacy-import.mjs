// @ts-check
// 旧 JSON 会话文件的只读迁移（首次打开项目 SQLite 时一次性幂等导入，永不删除/覆盖旧文件）。
import { readdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import { SQL, SESSION_FILE, getMeta, setMeta } from './schema.mjs';
import { insertMessageRow } from './serializers.mjs';

export function importLegacy(db, id, legacy) {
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

export async function migrateLegacy(entry) {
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
