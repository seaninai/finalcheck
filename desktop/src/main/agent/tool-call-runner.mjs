// 单个工具调用执行器、超长结果 spill 落盘与中断宽限（从 ../agent-service.mjs 拆出）
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { mkdir, writeFile } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { sanitizeForGateway, safeSlice, safeHead, safeTail } from '../../../../src/text-safe.mjs';
import { t } from '../../renderer/i18n/core.mjs';
import { automationFamily, uiResultSummary } from './tool-formatters.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const MAX_INLINE_RESULT = 20000;
export const spillDir = () => process.env.FINALCHECK_SPILL_DIR || path.resolve(__dirname, '..', '..', '..', 'spill');

export async function spillResult(toolName, callId, text) {
  try {
    const dir = spillDir();
    await mkdir(dir, { recursive: true });
    const safe = String(toolName || 'tool').replace(/[^a-z0-9_-]/gi, '_').slice(0, 40);
    const file = path.join(dir, `${Date.now()}-${safe}-${String(callId || randomUUID()).replace(/[^a-z0-9_-]/gi, '').slice(-8)}.txt`);
    await writeFile(file, text, 'utf8');
    return file;
  } catch {
    return null;
  }
}

const TOOL_ABORT_GRACE_MS = 300;
const cancelledToolResult = () => ({ error: t('已中断'), cancelled: true });

export function awaitWithAbort(promise, signal, graceMs = TOOL_ABORT_GRACE_MS) {
  if (!signal) return promise;
  if (signal.aborted) return Promise.resolve(cancelledToolResult());
  return new Promise((resolve) => {
    let settled = false;
    let graceTimer = null;
    const finish = (value) => {
      if (settled) return;
      settled = true;
      if (graceTimer) clearTimeout(graceTimer);
      signal.removeEventListener('abort', onAbort);
      resolve(value);
    };
    const onAbort = () => {
      graceTimer = setTimeout(() => finish(cancelledToolResult()), graceMs);
      promise.then(
        (v) => finish(v?.cancelled ? v : { ...(v && typeof v === 'object' ? v : {}), error: v?.error || t('已中断'), cancelled: true }),
        () => finish(cancelledToolResult())
      );
    };
    signal.addEventListener('abort', onAbort, { once: true });
    promise.then(finish, (e) => finish({ error: e?.message || String(e) }));
  });
}

export async function skipToolCall(tc, code, notice, { onEvent, onToolLifecycle, detail = null } = {}) {
  const name = String(tc?.function?.name || 'unknown');
  const argsText = String(tc?.function?.arguments || '');
  const callId = tc?.id == null ? null : String(tc.id);
  const t0 = Date.now();
  const shortError = (detail && typeof detail === 'object' && detail.error) ? String(detail.error) : String(notice || '');
  const detailHint = (detail && typeof detail === 'object' && detail.hint) ? String(detail.hint) : '';
  const hint = [String(notice || ''), detailHint].filter(Boolean).join('\n');
  const payload = { ...(detail && typeof detail === 'object' ? detail : {}), error: shortError, code, hint };
  onEvent?.({ kind: 'tool-start', id: tc?.id, name, args: safeSlice(argsText, 0, name === 'todo_write' ? 8000 : 2000), at: t0 });
  onEvent?.({ kind: 'tool-end', id: tc?.id, name, ms: 0, ok: false, result: uiResultSummary(payload) });
  if (typeof onToolLifecycle === 'function') {
    const ev = { id: callId, name, args: argsText };
    try { onToolLifecycle({ phase: 'start', ...ev, at: t0 }); } catch { /* 落库失败不阻断回合 */ }
    try {
      onToolLifecycle({
        phase: 'end', ...ev, status: 'fail', result: payload, error: shortError, ms: 0,
        code, cancelled: false, at: Date.now()
      });
    } catch { /* 落库失败不阻断回合 */ }
  }
  return { id: tc?.id, trace: { tool: name, args: argsText, result: payload, ...(callId ? { callId } : {}) }, modelContent: JSON.stringify(payload) };
}

export async function runToolCall(tc, tools, onEvent, signal = null, onToolLifecycle = null, batch = null, unknownToolResult = null) {
  const name = String(tc?.function?.name || 'unknown');
  const argsText = String(tc?.function?.arguments || '');
  const callId = tc?.id == null ? null : String(tc.id);
  const t0 = Date.now();
  const previewArgs = (text) => safeSlice(text, 0, name === 'todo_write' ? 8000 : 2000);
  const lifecycle = (ev) => {
    if (typeof onToolLifecycle !== 'function') return;
    try { onToolLifecycle(ev); } catch { /* 观测/落库回调失败不影响工具执行 */ }
  };
  onEvent?.({ kind: 'activity', label: `Calling ${name}…`, tool: name });
  if (name === 'run_workflow') onEvent?.({ kind: 'workflow-start', tool: name, at: t0 });
  if (signal?.aborted) {
    const result = cancelledToolResult();
    onEvent?.({ kind: 'tool-start', id: tc?.id, name, args: previewArgs(argsText), cancelled: true });
    onEvent?.({ kind: 'tool-end', id: tc?.id, name, ms: 0, ok: false, cancelled: true });
    lifecycle({ phase: 'start', id: callId, name, args: argsText, at: t0 });
    lifecycle({ phase: 'end', id: callId, name, args: argsText, status: 'fail', result, error: String(result.error), ms: 0, cancelled: true, at: Date.now() });
    return { id: tc?.id, trace: { tool: name, args: argsText, result }, modelContent: JSON.stringify(result) };
  }
  onEvent?.({ kind: 'tool-start', id: tc?.id, name, args: previewArgs(argsText), at: t0 });
  lifecycle({ phase: 'start', id: callId, name, args: argsText, at: t0 });
  let result;
  try {
    const args = JSON.parse(argsText || '{}');
    const fn = tools?.[name];
    if (typeof fn !== 'function') {
      result = typeof unknownToolResult === 'function'
        ? unknownToolResult(name, tools)
        : { error: t('没有 {name} 这个工具', { name }) };
    } else if (signal?.aborted) result = cancelledToolResult();
    else result = await awaitWithAbort(Promise.resolve().then(() => fn(args, { signal, callId, batch })), signal);
  } catch (e) {
    result = { error: e?.message || String(e) };
  }
  let images = null;
  if (result && typeof result === 'object' && Array.isArray(result.__images)) {
    images = result.__images.filter((im) => im && typeof im.base64 === 'string' && /^image\//.test(String(im.mime || ''))).slice(0, 4);
    const { __images, ...rest } = result;
    result = { ...rest, imagesAttached: images.length };
  }
  const isAutomation = !!automationFamily(name);
  const failed = !!result?.error || (isAutomation && result?.ok === false);
  const stopAutomation = isAutomation && (failed || result?.snapshot?.ok === false || !!result?.observationError);
  onEvent?.({ kind: 'tool-end', id: tc?.id, name, ms: Date.now() - t0, ok: !failed, ...(result?.cancelled ? { cancelled: true } : {}), result: uiResultSummary(result) });
  let modelContent;
  let traceResult;
  try {
    const resultStr = JSON.stringify(result ?? {});
    modelContent = resultStr;
    traceResult = result;
    if (resultStr.length > MAX_INLINE_RESULT) {
      const spillFile = await spillResult(name, tc?.id, resultStr);
      const { projectRules, ...output } = result;
      const preview = projectRules ? JSON.stringify(output) : resultStr;
      const rules = projectRules ? JSON.stringify({ projectRules }) + '\n' : '';
      const head = safeHead(preview, 12000);
      const tail = preview.length > 12000 ? safeTail(preview, 4000) : '';
      modelContent = rules + `[结果过长 ${resultStr.length} 字符，已完整落盘]\n完整输出: ${spillFile || '(落盘失败)'}\n需要中间内容：用 read_file 分段读（offset/limit），或 run_command 用 grep -n / sed -n 在该文件上检索；也可以用更小的参数重跑。\n--- 前 12000 字符 ---\n${head}\n--- 后 4000 字符 ---\n${tail}`;
      traceResult = { truncated: true, spillFile, chars: resultStr.length, preview: safeHead(resultStr, 2000), inline: modelContent };
    }
  } catch (e) {
    modelContent = sanitizeForGateway(JSON.stringify({ error: t('工具结果无法序列化：{error}', { error: e?.message || e }) }));
    traceResult = { error: t('工具结果无法序列化') };
  }
  lifecycle({
    phase: 'end',
    id: callId,
    name,
    args: argsText,
    status: failed ? 'fail' : 'ok',
    result: traceResult,
    error: result?.error ? String(result.error) : null,
    ms: Date.now() - t0,
    cancelled: !!result?.cancelled,
    at: Date.now(),
  });
  if (typeof modelContent === 'string') {
    modelContent = sanitizeForGateway(modelContent);
    if (modelContent.length > MAX_INLINE_RESULT) {
      const spillFile = await spillResult(name, tc?.id, modelContent);
      const head = safeHead(modelContent, 12000);
      const tail = safeTail(modelContent, 4000);
      modelContent = `[结果过长 ${modelContent.length} 字符，已完整落盘]\n完整输出: ${spillFile || '(落盘失败)'}\n需要中间内容：用 read_file 分段读（offset/limit），或 run_command 用 grep -n / sed -n 在该文件上检索；也可以用更小的参数重跑。\n--- 前 12000 字符 ---\n${head}\n--- 后 4000 字符 ---\n${tail}`;
    }
  }
  return { id: tc?.id, trace: { tool: name, args: argsText, result: traceResult, ...(tc?.id ? { callId: String(tc.id) } : {}) }, modelContent, ...(images?.length ? { images } : {}), ...(stopAutomation ? { stopAutomation: true } : {}) };
}
