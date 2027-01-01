// 回合内两级上下文压缩与超长自愈（从 ../agent-service.mjs 拆出）
import { estimateMessagesTokens, microcompact, planFold } from '../context.mjs';
import { KEEP_RECENT_MODEL_COMPACT } from '../in-turn-compact.mjs';
import { readChatText } from '../summarize-core.mjs';
import { lastCoveredCallIdOf, isRealUserText, isPinnedSystem } from '../compact.mjs';
import { t } from '../../renderer/i18n/core.mjs';
import { effortParam } from './tool-formatters.mjs';
import { linkAbort } from './finalize-turn.mjs';

const FOLD_TARGET_RATIO = 0.5;
const FOLD_REARM_RATIO = 0.25;
const MIN_REQUESTS_BETWEEN_SUMMARY = 20;

export function createConvoSummarizer({
  signal,
  fetchImpl,
  getLiveConfig,
  getLiveChatUrl,
  toolsSchema,
  timeoutMs
}) {
  return (prefix, maxTokens) => async (instruction) => {
    if (signal?.aborted) throw new Error(t('已中断'));
    const ctl = new AbortController();
    const unlinkAbort = linkAbort(signal, ctl);
    const timer = setTimeout(() => ctl.abort(), timeoutMs);
    try {
      const liveConfig = getLiveConfig();
      const res = await fetchImpl(getLiveChatUrl(), {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: 'Bearer ' + liveConfig.apiKey },
        body: JSON.stringify({
          model: liveConfig.model,
          messages: [...prefix, { role: 'user', content: instruction }],
          tools: toolsSchema,
          stream: true,
          max_tokens: maxTokens,
          ...effortParam(liveConfig.reasoningEffort)
        }),
        signal: ctl.signal
      });
      if (!res.ok) throw new Error('HTTP ' + res.status);
      const text = await readChatText(res);
      if (!text.trim()) throw new Error(t('空摘要'));
      return text;
    } finally {
      clearTimeout(timer);
      unlinkAbort();
    }
  };
}

export function createTurnCompactor({
  convo,
  tokenBudget,
  speedThreshold,
  windowTokens,
  compactMaxTokens,
  transcriptTokens,
  restoreChars,
  microKeepRecent,
  turnStartCompacted,
  compactTranscriptMessage,
  compactExtras,
  compactZoneInTurn,
  onEvent,
  getMeasured,
  clearMeasured
}) {
  let compactFails = 0;
  let compactWarned = false;
  let nextFoldAt = speedThreshold;
  let compactCalls = 0;
  let lastStuckSummaryAt = -Infinity;

  const compactInTurn = async () => {
    const curUser = convo.map((m) => isRealUserText(m)).lastIndexOf(true);
    const floor = Math.max(1, curUser + 1);
    const keepBudget = Math.floor(Math.min(tokenBudget.compactThreshold, speedThreshold) * 0.25);
    let keepFrom = convo.length;
    let used = 0;
    while (keepFrom - 1 >= floor && convo.length - keepFrom < KEEP_RECENT_MODEL_COMPACT) {
      const c = estimateMessagesTokens([convo[keepFrom - 1]]);
      if (keepFrom < convo.length && convo[keepFrom]?.role !== 'tool' && used + c > keepBudget) break;
      used += c;
      keepFrom--;
    }
    while (keepFrom > floor && convo[keepFrom]?.role === 'tool') keepFrom--;
    const atTurnStart = curUser >= 1 && keepFrom >= convo.length;
    if (atTurnStart) keepFrom = curUser;
    if (atTurnStart && turnStartCompacted) return { ok: false };
    if (keepFrom <= 1) return { ok: false };
    const region = convo.slice(1, keepFrom);
    const pinned = region.filter(isPinnedSystem);
    const zone = region.filter((m) => !isPinnedSystem(m)).map(compactTranscriptMessage);
    const kept = convo.slice(keepFrom).map(compactTranscriptMessage);
    const extras = await compactExtras();
    const r = await compactZoneInTurn({ zone, kept, extras, inTurn: !atTurnStart });
    convo.splice(1, keepFrom - 1, { role: 'user', content: r.content }, ...pinned);
    onEvent?.(atTurnStart
      ? { kind: 'compact-boundary', scope: 'cross-turn', content: r.content, keptUserTurns: 1, via: r.via, transcriptFile: r.transcriptFile }
      : { kind: 'compact-boundary', scope: 'in-turn', content: r.content, trimThrough: lastCoveredCallIdOf(curUser >= 0 ? region.slice(curUser) : region), via: r.via, transcriptFile: r.transcriptFile });
    return { ok: true, via: r.via, error: r.error };
  };

  const compactNow = async () => {
    if (compactFails >= 3) return;
    let announced = false;
    let before = 0;
    try {
      const currentTokens = () => {
        const measured = getMeasured();
        return measured && measured.len <= convo.length
          ? measured.prompt + estimateMessagesTokens(convo.slice(measured.len))
          : estimateMessagesTokens(convo);
      };
      let tokens = currentTokens();
      compactCalls++;
      let foldStuck = false;
      if (tokens >= nextFoldAt) {
        const target = Math.floor(speedThreshold * FOLD_TARGET_RATIO);
        const plan = planFold(convo, { keepRecentTool: microKeepRecent, targetTokens: target, tokensNow: tokens });
        if (plan.count > 0 && microcompact(convo, { keepRecentTool: microKeepRecent, maxFold: plan.count })) {
          clearMeasured();
          onEvent?.({ kind: 'notice', message: t('上下文折叠：已把 {n} 条较早的工具结果收成索引行（原文可重跑获取）', { n: plan.count }) });
        }
        tokens = currentTokens();
        foldStuck = tokens >= speedThreshold * 0.9 && compactCalls - lastStuckSummaryAt >= MIN_REQUESTS_BETWEEN_SUMMARY;
        nextFoldAt = Math.max(speedThreshold, tokens + Math.floor(speedThreshold * FOLD_REARM_RATIO));
      }
      if (tokens >= tokenBudget.compactThreshold || foldStuck) {
        before = tokens;
        announced = true;
        onEvent?.({ kind: 'compact-start', scope: 'auto', before });
        if (foldStuck) lastStuckSummaryAt = compactCalls;
        const r = await compactInTurn();
        clearMeasured();
        if (r.ok && r.via === 'local') onEvent?.({ kind: 'warning', message: t('模型摘要失败，改用本地摘要：{error}', { error: r.error || '' }) });
        nextFoldAt = Math.max(speedThreshold, estimateMessagesTokens(convo) + Math.floor(speedThreshold * FOLD_REARM_RATIO));
      }
      compactFails = 0;
    } catch (e) {
      compactFails++;
      if (announced) onEvent?.({ kind: 'compact-end', scope: 'auto', before, error: e?.message || String(e) });
      if (compactFails >= 3 && !compactWarned) {
        compactWarned = true;
        onEvent?.({ kind: 'compact-warning', reason: e?.message || String(e) });
      }
      return;
    }
    if (announced) onEvent?.({ kind: 'compact-end', scope: 'auto', before, after: estimateMessagesTokens(convo) });
  };

  const compactOnOverflow = async () => {
    const before = estimateMessagesTokens(convo);
    onEvent?.({ kind: 'compact-start', scope: 'auto', before });
    try {
      const r = await compactInTurn();
      clearMeasured();
      if (r.ok && r.via === 'local') onEvent?.({ kind: 'warning', message: t('模型摘要失败，改用本地摘要：{error}', { error: r.error || '' }) });
      onEvent?.({ kind: 'compact-end', scope: 'auto', before, after: estimateMessagesTokens(convo) });
      return !!r.ok;
    } catch (e) {
      onEvent?.({ kind: 'compact-end', scope: 'auto', before, error: e?.message || String(e) });
      return false;
    }
  };

  return { compactNow, compactOnOverflow };
}
