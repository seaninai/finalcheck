import { createSerializer } from './async-utils.mjs';
import { randomUUID } from 'node:crypto';
import { mkdir, open, readFile, rename, unlink } from 'node:fs/promises';
import path from 'node:path';

const VERSION = 1;
const TERMINAL = new Set(['completed', 'cancelled', 'needs-review']);
const STATUSES = new Set(['pending', 'running', ...TERMINAL]);
const INTERRUPTED = 'Interrupted after claim. Execution may have had side effects.';
const CHECKPOINT_BYTES = 4_096;
const MAX_STEPS = 64;
const MAX_UNVERIFIED = 512;
const RESULT_BYTES = 16_384;
const MAX_TERMINAL_RUNS = 200;

function nonempty(value) {
  return typeof value === 'string' && value.trim().length > 0;
}

function validInput({ id, sessionId, prompt, kind, notBefore, projectPath, label, timerId, parentRunId }) {
  return nonempty(id) && nonempty(sessionId) && nonempty(prompt) && nonempty(kind)
    && Number.isFinite(notBefore) && (projectPath === null || typeof projectPath === 'string')
    && [label, timerId, parentRunId].every((value) => value == null || typeof value === 'string');
}

export function durableOutcome(result, aborted = false, journal) {
  if (result?.cancelled || aborted) return { status: 'cancelled' };
  const error = result?.error
    || (result?.emptyReply && '模型未返回有效回复')
    || ((result?.incompleteReply || result?.finishReason === 'length') && '模型回复不完整')
    || (result?.budgetStop && '回合用完执行预算')
    || (result?.reportLintOk === false && '验收报告未通过')
    || (result?.unfinishedVerification && '仍有未完成的验证')
    || (result?.missingExecution && '任务需要修改文件，但未记录到成功的执行')
    || ((journal?.unverified?.length || journal?.unverifiedOverflow) && '最近一次执行未成功，请检查工具和验证记录')
    || ((!result?.persisted || !nonempty(result?.answer) || result?.interrupted || result?.deadlineHit)
      && '回合中断或结果未保存，请核对会话记录');
  return error ? { status: 'needs-review', error } : { status: 'completed' };
}

function boundedResult(result) {
  if (result === undefined) return undefined;
  const encoded = JSON.stringify(result);
  if (encoded === undefined) return undefined;
  if (Buffer.byteLength(encoded) > RESULT_BYTES) return { omitted: 'Durable result exceeds the size limit' };
  return JSON.parse(encoded);
}

function compactCheckpoint(checkpoint) {
  if (!checkpoint || typeof checkpoint !== 'object' || Array.isArray(checkpoint)) {
    throw new TypeError('Invalid durable run checkpoint');
  }
  const encoded = JSON.stringify(checkpoint);
  if (Buffer.byteLength(encoded) > CHECKPOINT_BYTES) throw new RangeError('Durable run checkpoint exceeds the size limit');
  const copy = JSON.parse(encoded);
  if (!copy || typeof copy !== 'object' || Array.isArray(copy)) throw new TypeError('Invalid durable run checkpoint');
  return copy;
}

async function readSnapshot(file) {
  let raw;
  try {
    raw = await readFile(file, 'utf8');
  } catch (error) {
    if (error.code === 'ENOENT') return { runs: [], cancelledTimers: [] };
    throw error;
  }

  try {
    const snapshot = JSON.parse(raw);
    if (snapshot?.version !== VERSION || !Array.isArray(snapshot.runs)) {
      throw new Error('Unsupported snapshot format');
    }
    const ids = new Set();
    for (const run of snapshot.runs) {
      if (!run || !validInput(run) || !STATUSES.has(run.status) || ids.has(run.id)
        || !Number.isSafeInteger(run.attempts) || run.attempts < 0
        || (run.status === 'running' && run.attempts === 0)
        || !Number.isFinite(run.createdAt) || !Number.isFinite(run.updatedAt)) {
        throw new Error('Invalid or duplicate run record');
      }
      ids.add(run.id);
    }
    const cancelledTimers = snapshot.cancelledTimers ?? [];
    if (!Array.isArray(cancelledTimers) || !cancelledTimers.every(nonempty)) {
      throw new Error('Invalid cancelled timer records');
    }
    return { runs: snapshot.runs, cancelledTimers };
  } catch (cause) {
    throw new Error(`Invalid durable run snapshot at ${file}`, { cause });
  }
}

async function writeSnapshot(file, encoded, onReplace) {
  const directory = path.dirname(file);
  const temp = `${file}.${randomUUID()}.tmp`;
  await mkdir(directory, { recursive: true });
  const handle = await open(temp, 'wx', 0o600);
  let replaced = false;
  try {
    try {
      await handle.writeFile(encoded, 'utf8');
      await handle.sync();
    } finally {
      await handle.close();
    }
    await rename(temp, file);
    replaced = true;
    onReplace();
    // Node cannot open directories for syncing on Windows.
    if (process.platform !== 'win32') {
      const parent = await open(directory, 'r');
      try {
        await parent.sync();
      } finally {
        await parent.close();
      }
    }
  } finally {
    if (!replaced) await unlink(temp).catch(() => {});
  }
}

// Owned by the Electron main process under the app's single-instance lock.
export async function createDurableRuns({ getDataRoot, now = Date.now }) {
  const file = path.join(await getDataRoot(), 'durable-runs.json');
  const snapshot = await readSnapshot(file);
  let runs = snapshot.runs;
  let cancelledTimers = new Set(snapshot.cancelledTimers);
  const serialize = createSerializer();

  async function save(nextRuns, nextCancelledTimers = cancelledTimers) {
    let trimmed = nextRuns;
    let terminalCount = 0;
    for (const r of trimmed) if (TERMINAL.has(r.status)) terminalCount++;
    if (terminalCount > MAX_TERMINAL_RUNS) {
      let drop = terminalCount - MAX_TERMINAL_RUNS;
      trimmed = trimmed.filter((r) => {
        if (drop > 0 && TERMINAL.has(r.status)) { drop--; return false; }
        return true;
      });
    }
    const encoded = JSON.stringify({ version: VERSION, runs: trimmed, cancelledTimers: [...nextCancelledTimers] });
    const persisted = JSON.parse(encoded).runs;
    await writeSnapshot(file, encoded, () => {
      runs = persisted;
      cancelledTimers = nextCancelledTimers;
    });
  }

  async function replace(index, updated) {
    const nextRuns = [...runs];
    nextRuns[index] = updated;
    await save(nextRuns);
    return structuredClone(runs[index]);
  }

  function updateRunning(id, attempt, patch) {
    return serialize(async () => {
      const index = runs.findIndex((run) => run.id === id);
      const current = runs[index];
      if (current?.status !== 'running' || (attempt !== undefined && current.attempts !== attempt)) return null;
      return replace(index, { ...current, ...patch(now(), current) });
    });
  }

  function cancelMatching(matches, timers = []) {
    return serialize(async () => {
      const cancelled = [];
      const updatedAt = now();
      const nextRuns = runs.map((run) => {
        if (!matches(run) || TERMINAL.has(run.status)) return run;
        const updated = { ...run, status: 'cancelled', updatedAt };
        cancelled.push(updated);
        return updated;
      });
      const nextCancelledTimers = new Set([...cancelledTimers, ...timers]);
      if (cancelled.length || nextCancelledTimers.size !== cancelledTimers.size) {
        await save(nextRuns, nextCancelledTimers);
      }
      return structuredClone(cancelled);
    });
  }

  if (runs.some((run) => run.status === 'running')) {
    const recoveredAt = now();
    await save(runs.map((run) => run.status === 'running'
      ? { ...run, status: 'needs-review', updatedAt: recoveredAt, lastError: INTERRUPTED }
      : run));
  }

  return {
    enqueue({ id, sessionId, prompt, kind = 'prompt', notBefore = now(), projectPath = null, label, timerId, parentRunId, seenKeys = undefined }) {
      return serialize(async () => {
        const input = { id, sessionId, prompt, kind, notBefore, projectPath, label, timerId, parentRunId, ...(Array.isArray(seenKeys) ? { seenKeys: seenKeys.map(String) } : {}) };
        if (!validInput(input)) throw new TypeError('Invalid durable run input');
        const existing = runs.find((run) => run.id === id);
        if (existing) return { ...structuredClone(existing), duplicate: true };
        const createdAt = now();
        const status = cancelledTimers.has(timerId) ? 'cancelled' : 'pending';
        const run = await replace(runs.length, { ...input, status, attempts: 0, createdAt, updatedAt: createdAt });
        return { ...run, duplicate: false };
      });
    },

    claim({ busySessionIds = [] } = {}) {
      const busy = new Set(busySessionIds);
      return serialize(async () => {
        const startedAt = now();
        for (const run of runs) {
          if (run.status === 'running') busy.add(run.sessionId);
        }
        const index = runs.findIndex((run) => run.status === 'pending'
          && run.notBefore <= startedAt && !busy.has(run.sessionId));
        if (index === -1) return null;
        const run = runs[index];
        return replace(index, {
          ...run, status: 'running', attempts: run.attempts + 1, checkpoint: undefined, steps: undefined, omittedSteps: undefined, unverified: undefined, unverifiedOverflow: undefined, verifiedWrite: undefined, updatedAt: startedAt,
        });
      });
    },

    checkpoint(id, { attempt, checkpoint }) {
      if (!Number.isSafeInteger(attempt) || attempt < 1) return Promise.reject(new TypeError('Invalid run attempt'));
      return updateRunning(id, attempt, (updatedAt, run) => {
        const entry = compactCheckpoint(checkpoint);
        if (!entry.callId) return { checkpoint: entry, updatedAt };
        const steps = (run.steps || []).filter((step) => step.callId !== entry.callId);
        steps.push({ ...entry, at: updatedAt });
        const unverified = new Set(run.unverified || []);
        if (entry.operation && entry.phase === 'finished') unverified.delete(entry.operation);
        else if (entry.operation) unverified.add(entry.operation);
        const unverifiedOverflow = run.unverifiedOverflow || unverified.size > MAX_UNVERIFIED;
        const overflow = Math.max(0, steps.length - MAX_STEPS);
        return {
          checkpoint: entry, steps: steps.slice(-MAX_STEPS), updatedAt,
          omittedSteps: (run.omittedSteps || 0) + overflow,
          unverified: [...unverified].slice(0, MAX_UNVERIFIED), unverifiedOverflow,
          verifiedWrite: run.verifiedWrite || (entry.phase === 'finished' && ['write_file', 'edit_file', 'run_command'].includes(entry.tool))
        };
      });
    },

    finish(id, { status, result, attempt }) {
      if (!TERMINAL.has(status)) return Promise.reject(new TypeError('Invalid terminal run status'));
      return updateRunning(id, attempt, (updatedAt, run) => ({
        status, result: boundedResult(result), updatedAt,
        // 监听器事件（0.37.0）正常跑完之后不再需要原文：事件回合不能 resume，全文在会话记录里。
        // 这份快照每次 claim / finish 都整份重写，一条几十 KB 的正文一直留着，文件只会越长越大。
        // 只在「真的跑完（completed）」时截：待核对的原文可能根本没进会话记录，截了就真丢了。
        ...(run.kind === 'listener' && status === 'completed' && run.prompt.length > 300 ? { prompt: `${run.prompt.slice(0, 300)}\n…（原文见会话记录）` } : {})
      }));
    },

    retry(id, { notBefore, error, attempt, defer = false }) {
      if (!Number.isFinite(notBefore)) return Promise.reject(new TypeError('Invalid retry time'));
      return updateRunning(id, attempt, (updatedAt, run) => ({
        status: 'pending', notBefore,
        ...(defer ? { attempts: Math.max(0, (run.attempts || 1) - 1) } : {}),
        lastError: error == null ? undefined : String(error).slice(0, 2_048), updatedAt,
      }));
    },

    cancelSession(sessionId) {
      return cancelMatching((run) => run.sessionId === sessionId);
    },

    cancelTimer(timerId) {
      if (!nonempty(timerId)) return Promise.reject(new TypeError('Invalid timer ID'));
      return cancelMatching((run) => run.timerId === timerId, [timerId]);
    },

    cancelTimers(timerIds) {
      if (!Array.isArray(timerIds) || !timerIds.every(nonempty)) return Promise.reject(new TypeError('Invalid timer IDs'));
      const ids = new Set(timerIds);
      return cancelMatching((run) => ids.has(run.timerId), ids);
    },

    enableTimer(timerId) {
      if (!nonempty(timerId)) return Promise.reject(new TypeError('Invalid timer ID'));
      return serialize(async () => {
        if (!cancelledTimers.has(timerId)) return;
        const nextCancelledTimers = new Set(cancelledTimers);
        nextCancelledTimers.delete(timerId);
        await save(runs, nextCancelledTimers);
      });
    },

    async cancel(id) {
      const [cancelled] = await cancelMatching((run) => run.id === id);
      return cancelled ?? null;
    },

    list() {
      return serialize(() => structuredClone(runs));
    },
  };
}
