// @ts-check
// 工具记录、消息行/part 序列化、进行中 assistant 行（pending）收尾与标题格式化辅助。
import { randomUUID } from 'node:crypto';
import {
  SQL,
  TOOL_PENDING_ERROR,
  getMeta,
  delMeta,
  parseJson,
  safeJson,
  pendingKeyOf,
} from './schema.mjs';

export function traceToData(tr) {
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

export function dataToTrace(data) {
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

/** 读取当前进行中的 assistant 行（meta 指向的行不存在/不属于本会话时顺手清掉脏 meta） */
export function getPending(db, id) {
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
export function sealPending(db, id) {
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
export function runningToolPart(db, messageId, { callId = null, name = '' } = {}) {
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
export function putPart(db, messageId, seq, type, data, partId) {
  const existing = db.prepare(SQL.partById).get(partId);
  if (existing) db.prepare(SQL.updatePartData).run(safeJson(data), partId);
  else db.prepare(SQL.insertPart).run(partId, messageId, seq, type, safeJson(data));
}

/** 收尾时对账已有 tool part 与 trace：正常路径（开始+结束都写过）一条都不再写；只修复漏收尾的 running */
export function reconcileToolParts(db, messageId, trace) {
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
export function finalizePendingMessage(db, sessionId, pending, assistantMsg = {}) {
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
 * @param {any} msg
 * @returns {Array<{seq:number, type:string, data:any}>}
 */
export function partsForMessage(role, msg) {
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

export function insertMessageRow(db, sessionId, seq, msg, { orReplace = false } = {}) {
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

export function insertRawMessageRow(db, row) {
  db.prepare(SQL.insertMessageOrReplace).run(
    row.id, row.session_id, row.seq, row.role, row.content, row.error, row.interrupted,
    row.reasoning, row.worked_ms, row.model ?? null, row.created_at
  );
}

export function insertRawPartRow(db, row) {
  db.prepare(SQL.insertPartOrReplace).run(row.id, row.message_id, row.seq, row.type, row.data_json);
}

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
