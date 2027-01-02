// 回合收尾请求（达到轮次/时间/token 预算上限时禁止调工具，基于已有证据输出结论）
import { consumeStream, startSilenceWatchdog } from '../agent-stream.mjs';
import { repairToolHistory, sanitizeConvo } from '../agent-convo-safety.mjs';
import { t } from '../../renderer/i18n/core.mjs';
import { effortParam } from './tool-formatters.mjs';

export function linkAbort(parentSignal, childCtl) {
  if (!parentSignal) return () => {};
  if (parentSignal.aborted) {
    childCtl.abort();
    return () => {};
  }
  const onAbort = () => childCtl.abort();
  parentSignal.addEventListener('abort', onAbort, { once: true });
  return () => parentSignal.removeEventListener('abort', onAbort);
}

export async function runFinalizePhase({
  convo,
  trace,
  warnings,
  reasoningAll,
  usageTotal,
  lastUsage: initLastUsage,
  lastFinishReason: initLastFinishReason,
  turnStart,
  toolWaitMs,
  turnTokens,
  turnsUsed,
  maxTurns,
  maxTurnMs,
  maxTurnTokens,
  budgetStop,
  noLimits,
  SILENCE_MS,
  SILENCE_REASON,
  FINALIZE_WATCHDOG_MS,
  STREAM_USAGE,
  RETRYABLE,
  signal,
  fetchImpl,
  onToken,
  onEvent,
  getLiveConfig,
  getLiveChatUrl,
  applySteer,
  refreshLiveConfig,
  compactNow,
  addUsage,
  addTurnTokens,
  backoffMs,
  sleepAbort,
  silenceSec,
  watchdogSec,
  runStopHook
}) {
  let lastUsage = initLastUsage;
  let lastFinishReason = initLastFinishReason;
  onEvent?.({ kind: 'phase', name: 'finalizing' });
  onEvent?.({ kind: 'activity', label: SILENCE_MS > 0 ? t('等待网关响应…') : 'Thinking…' });
  const workedMs = () => Date.now() - turnStart;
  const FINALIZE_ATTEMPTS = noLimits ? 1 : 3;
  const finalGraceMs = budgetStop === 'time' && Number.isFinite(maxTurnMs)
    ? Math.min(120000, Math.max(1000, Math.round(maxTurnMs * 0.25)))
    : 0;
  const finSilenceMs = finalGraceMs ? (SILENCE_MS > 0 ? Math.min(SILENCE_MS, finalGraceMs) : finalGraceMs) : SILENCE_MS;
  const finalizeAttempts = finalGraceMs ? 1 : FINALIZE_ATTEMPTS;
  const graceExpired = (partial = '') => {
    onEvent?.({ kind: 'turn-end', ms: workedMs(), deadline: true });
    onEvent?.({ kind: 'warning', message: t('本轮到达时间上限（{s}s），已按现状收尾。', { s: Math.round(maxTurnMs / 1000) }) });
    return {
      interrupted: true, deadlineHit: true, budgetStop,
      partialContent: partial, answer: '', trace,
      warnings, reasoning: reasoningAll || undefined, usage: lastUsage || undefined,
      workedMs: workedMs(), roundsUsed: turnsUsed
    };
  };
  let fctl = null;
  let fwatch = null;
  let fsilence = null;
  let onFabort = null;
  const stopDesc = budgetStop === 'time'
    ? t('本轮时间预算已用完（模型用了 {used}s，上限 {limit}s；工具执行时间不计）', { used: Math.round(Math.max(0, Date.now() - turnStart - toolWaitMs) / 1000), limit: Math.round(maxTurnMs / 1000) })
    : budgetStop === 'tokens'
      ? t('本轮 token 预算已用完（已用 {used}，上限 {limit}）', { used: turnTokens, limit: maxTurnTokens })
      : t('工具调用轮次已达上限（{n}）', { n: maxTurns });
  const wrap = { role: 'user', content: `[系统] ${stopDesc}。不要再调用任何工具，立即基于以上所有工具结果给出最终结论：已复现什么、没覆盖什么、下一步建议。` };
  applySteer();
  await refreshLiveConfig();
  await compactNow();
  {
    const fixed = repairToolHistory(convo);
    if (fixed.changed) {
      convo.splice(0, convo.length, ...fixed.messages);
      const msg = t('历史记录里的工具调用不完整（补了 {added} 条结果、删了 {removed} 条孤立结果），已自动修补（否则网关会拒绝整条请求）', { added: fixed.added, removed: fixed.removed });
      if (!warnings.includes(msg)) { warnings.push(msg); console.warn(`[finalize-turn] ${msg}`); onEvent?.({ kind: 'notice', internal: true, message: msg }); }
    }
    sanitizeConvo(convo);
  }
  const fbody = (withUsage) => {
    const liveConfig = getLiveConfig();
    return JSON.stringify({
      model: liveConfig.model,
      messages: [...convo, wrap],
      stream: true,
      ...(withUsage ? { stream_options: { include_usage: true } } : {}),
      ...effortParam(liveConfig.reasoningEffort)
    });
  };
  const fsend = (withUsage, sig) => {
    const liveConfig = getLiveConfig();
    return fetchImpl(getLiveChatUrl(), {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: 'Bearer ' + liveConfig.apiKey },
      body: fbody(withUsage),
      signal: sig
    });
  };
  try {
    let withUsage = STREAM_USAGE;
    let res = null;
    let ferr = '';
    for (let attempt = 1; attempt <= finalizeAttempts; attempt += 1) {
      if (signal?.aborted) {
        onEvent?.({ kind: 'turn-end', ms: workedMs(), interrupted: true });
        return { cancelled: true, interrupted: true, partialContent: '', answer: '', reasoning: reasoningAll, trace, workedMs: workedMs(), roundsUsed: turnsUsed, usage: lastUsage || undefined };
      }
      const ctl = new AbortController();
      const unlinkOuterAbort = linkAbort(signal, ctl);
      const watchdog = FINALIZE_WATCHDOG_MS > 0 ? setTimeout(() => ctl.abort(), FINALIZE_WATCHDOG_MS) : null;
      let silenceHit = false;
      const silence = startSilenceWatchdog(finSilenceMs, {
        abort: () => { silenceHit = true; ctl.abort(); }
      });
      let attemptRes = null;
      let sendFailed = false;
      try {
        attemptRes = await fsend(withUsage, ctl.signal);
        if (!attemptRes.ok && withUsage && attemptRes.status >= 400 && attemptRes.status < 500) {
          console.warn(`[agent-service] 网关拒绝 stream_options.include_usage（HTTP ${attemptRes.status}），收尾请求去掉该字段重试`);
          withUsage = false;
          attemptRes = await fsend(false, ctl.signal);
        }
      } catch (e) {
        if (signal?.aborted) {
          onEvent?.({ kind: 'turn-end', ms: workedMs(), interrupted: true });
          return { cancelled: true, interrupted: true, partialContent: '', answer: '', reasoning: reasoningAll, trace, workedMs: workedMs(), roundsUsed: turnsUsed, usage: lastUsage || undefined };
        }
        ferr = silenceHit
          ? SILENCE_REASON
          : (/abort/i.test(e?.message || '') || e?.name === 'AbortError' ? t('收尾请求超时（{s}s）', { s: watchdogSec(FINALIZE_WATCHDOG_MS) }) : (e?.message || t('收尾请求失败')));
        sendFailed = true;
      } finally {
        silence.stop();
        if (watchdog) clearTimeout(watchdog);
        unlinkOuterAbort();
      }
      if (sendFailed) {
        if (finalGraceMs && silenceHit) return graceExpired();
        if (attempt >= finalizeAttempts) break;
        onEvent?.({ kind: 'retry', attempt: attempt + 1, max: finalizeAttempts, reason: ferr });
        await sleepAbort(backoffMs(attempt), signal);
        if (signal?.aborted) {
          onEvent?.({ kind: 'turn-end', ms: workedMs(), interrupted: true });
          return { cancelled: true, interrupted: true, partialContent: '', answer: '', reasoning: reasoningAll, trace, workedMs: workedMs(), roundsUsed: turnsUsed, usage: lastUsage || undefined };
        }
        continue;
      }
      if (attemptRes?.ok) { res = attemptRes; fctl = ctl; break; }
      ferr = `HTTP ${attemptRes?.status ?? '?'}`;
      if (attemptRes && RETRYABLE.has(attemptRes.status) && attempt < finalizeAttempts) {
        onEvent?.({ kind: 'retry', attempt: attempt + 1, max: finalizeAttempts, reason: t('收尾请求 {err}', { err: ferr }) });
        await sleepAbort(backoffMs(attempt), signal);
        if (signal?.aborted) {
          onEvent?.({ kind: 'turn-end', ms: workedMs(), interrupted: true });
          return { cancelled: true, interrupted: true, partialContent: '', answer: '', reasoning: reasoningAll, trace, workedMs: workedMs(), roundsUsed: turnsUsed, usage: lastUsage || undefined };
        }
        continue;
      }
      break;
    }
    if (!res) {
      onEvent?.({ kind: 'turn-end', ms: workedMs(), error: true });
      return { error: t('{stop}，收尾请求失败：{err}。本轮已收集的证据在时间线里，可点「继续」让我接着做。', { stop: stopDesc, err: ferr || t('网关无响应') }), reasoning: reasoningAll, trace, workedMs: workedMs() };
    }
    if (!fctl) fctl = new AbortController();
    onFabort = linkAbort(signal, fctl);
    fwatch = FINALIZE_WATCHDOG_MS > 0 ? setTimeout(() => fctl.abort(), FINALIZE_WATCHDOG_MS) : null;
    let fsilenceHit = false;
    fsilence = startSilenceWatchdog(finSilenceMs, {
      abort: () => { fsilenceHit = true; fctl.abort(); }
    });
    let ffirstChunk = true;
    const fin = await consumeStream(res, onToken, onEvent, fctl, (progress) => {
      if (progress) fsilence?.touch();
      if (ffirstChunk) { ffirstChunk = false; onEvent?.({ kind: 'activity', label: 'Thinking…' }); }
    });
    fsilence?.stop();
    fsilence = null;
    if (fin.usage) lastUsage = fin.usage;
    addUsage(fin.usage);
    if (fin.finishReason) lastFinishReason = fin.finishReason;
    addTurnTokens(fin.usage, fin.content);
    if (signal?.aborted) {
      const partial = fin.content || '';
      onEvent?.({ kind: 'turn-end', ms: workedMs(), interrupted: true });
      return { cancelled: true, interrupted: true, partialContent: partial, answer: partial, reasoning: reasoningAll, trace, workedMs: workedMs(), roundsUsed: turnsUsed, usage: fin.usage || lastUsage || undefined };
    }
    if (fin.aborted) {
      const partial = fin.content || '';
      if (finalGraceMs && fsilenceHit && !signal?.aborted) return graceExpired(partial);
      const abortLabel = fsilenceHit ? t('网关静默 {s}s 无任何响应', { s: silenceSec(SILENCE_MS) }) : t('收尾请求超时（{s}s）', { s: watchdogSec(FINALIZE_WATCHDOG_MS) });
      onEvent?.({ kind: 'turn-end', ms: workedMs(), interrupted: true });
      return await runStopHook({ answer: (partial ? partial + '\n\n' : '') + t('[{reason}，以上为已输出部分；本轮工具证据仍保留]', { reason: abortLabel }), incompleteReply: true, reasoning: reasoningAll, trace, workedMs: workedMs(), usage: lastUsage || undefined, usageTotal, finishReason: lastFinishReason, warnings, roundsUsed: turnsUsed, ...(budgetStop ? { budgetStop } : {}) });
    }
    if (fin.repetitive || fin.longThink) {
      const partial = fin.content || '';
      const why = fin.repetitive ? t('模型在收尾回答里陷入重复输出') : t('模型在收尾回答里思考过长');
      onEvent?.({ kind: 'turn-end', ms: workedMs(), error: true });
      return { error: t('{why}，已自动截断，这次收尾不算完成。本轮工具证据仍保留在时间线里，可点「继续」让我重新收尾。', { why }), reasoning: reasoningAll, trace, workedMs: workedMs(), usage: lastUsage || undefined, roundsUsed: turnsUsed, warnings, ...(partial ? { partialContent: partial } : {}) };
    }
    const names = [...new Set(trace.map((tr) => tr.tool))].join('、') || t('（无）');
    const answer = fin.content || t('{stop}，本轮调用工具：{tools}。可以点「继续」让我接着做。', { stop: stopDesc, tools: names });
    onEvent?.({ kind: 'turn-end', ms: workedMs() });
    return await runStopHook({ answer, ...(!fin.content?.trim() ? { emptyReply: true } : {}), reasoning: reasoningAll, trace, workedMs: workedMs(), usage: lastUsage || undefined, usageTotal, finishReason: lastFinishReason, warnings, roundsUsed: turnsUsed, ...(budgetStop ? { budgetStop } : {}) });
  } catch (e) {
    onEvent?.({ kind: 'turn-end', ms: workedMs(), error: true });
    if (signal?.aborted) return { cancelled: true, interrupted: true, partialContent: '', answer: '', reasoning: reasoningAll, trace, workedMs: workedMs(), roundsUsed: turnsUsed, usage: lastUsage || undefined };
    const reason = /abort/i.test(e?.message || '') || e?.name === 'AbortError' ? t('收尾请求超时（{s}s）', { s: watchdogSec(FINALIZE_WATCHDOG_MS) }) : (e?.message || t('收尾请求失败'));
    return { error: t('{stop}，{reason}。本轮已收集的证据在时间线里，可点「继续」让我接着做。', { stop: stopDesc, reason }), reasoning: reasoningAll, trace, workedMs: workedMs() };
  } finally {
    if (fwatch) clearTimeout(fwatch);
    fsilence?.stop();
    if (typeof onFabort === 'function') onFabort();
  }
}
