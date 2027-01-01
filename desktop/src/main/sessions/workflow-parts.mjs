// @ts-check
/* ---------- 工作流子代理的工具调用落库 ----------
 * 子代理（callSubagent → runSubagentTurn）跑的是工作流步骤，不属于任何一条聊天消息。
 * 用合成 message_id「wf:<runId>:<stepId>」把它们写进 part 表（part 表无外键、message_id 是 TEXT）：
 *  - 与真实 message 行天然不冲突，loadSession 走 message JOIN 因此永远读不到（不污染聊天记录）；
 *  - 开始一次写 status='running'，结束一次按 tool_call id（没有则工具名/FIFO）更新同一条；
 *  - seq 用 session_meta 计数器 wfseq:<runId>:<stepId>，不碰 message.seq（不改轮数/排序）；
 *  - 进程被杀后 DB 里留下 running 的 part，重开后 listWorkflowToolParts 仍能看到（崩溃语义与主 agent 一致）。 */
import { randomUUID } from 'node:crypto';
import {
  SQL,
  getMeta,
  setMeta,
  parseJson,
  safeJson,
  requireSession,
} from './schema.mjs';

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

/**
 * 创建工作流子代理工具 part 存储操作。
 * @param {{ openDb: (dir: string) => Promise<any>, dirFor: (id?: string|null) => string, withQueue: (id: string, fn: () => Promise<any>) => Promise<any> }} deps
 */
export function createWorkflowPartsStore({ openDb, dirFor, withQueue }) {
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

  return {
    sqliteListWorkflowToolParts,
    sqliteAppendWorkflowToolStart,
    sqliteAppendWorkflowToolEnd,
  };
}
