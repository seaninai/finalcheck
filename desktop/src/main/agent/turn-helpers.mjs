// 会话启动 Hook、用户文本提取与回合预算/Steer/用量助手（从 ../agent-service.mjs 拆出）
import { runHookEvent } from '../hooks.mjs';
import { extractUsage } from '../usage.mjs';
import { t } from '../../renderer/i18n/core.mjs';

/**
 * 运行一次 SessionStart。deny / hook 崩溃都不抛错、不阻断会话打开：
 * 返回 { decision, messages, context, warnings } 由调用方记内存。
 */
export async function runSessionStartHook({ sessionId = null, cwd = null, projectPath = null, hooksConfig = null, hooksRunner = null } = {}) {
  const out = { decision: 'allow', messages: [], context: '', warnings: [] };
  if (!(hooksConfig && hooksConfig.enabled === true)) return out;
  const list = hooksConfig?.events?.SessionStart;
  if (!Array.isArray(list) || !list.length) return out;
  try {
    const hook = await runHookEvent('SessionStart', { sessionId, cwd, projectPath }, {
      cwd: cwd || undefined,
      config: hooksConfig,
      runner: hooksRunner || undefined
    });
    out.decision = hook.decision;
    out.messages = Array.isArray(hook.messages) ? hook.messages : [];
    out.context = typeof hook.context === 'string' ? hook.context : '';
    out.warnings = [...(hook.warnings || []), ...(hook.errors || [])];
    return out;
  } catch (e) {
    out.warnings.push(t('SessionStart hook 异常（已忽略）：{error}', { error: e?.message || e }));
    return out;
  }
}

/**
 * 把 SessionStart context 作为一条 system 消息注入，位置紧跟项目记忆（没有则放最前）。
 * 返回新数组，不改原 messages。
 */
export function injectSessionHookContext(messages, context) {
  const text = typeof context === 'string' ? context.trim() : '';
  if (!text) return messages;
  const list = Array.isArray(messages) ? messages : [];
  const entry = { role: 'system', content: `【会话启动上下文（SessionStart hook）】\n${text}` };
  const memoryIdx = list.findIndex((m) => m?.role === 'system' && String(m.content ?? '').startsWith('【项目记忆'));
  if (memoryIdx >= 0) return [...list.slice(0, memoryIdx + 1), entry, ...list.slice(memoryIdx + 1)];
  return [entry, ...list];
}

const toNonNegInt = (v) => {
  if (v === null || v === undefined || v === '' || typeof v === 'boolean') return null;
  const n = typeof v === 'number' ? v : (typeof v === 'string' && v.trim() !== '' ? Number(v) : NaN);
  return Number.isInteger(n) && n >= 0 ? n : null;
};

/**
 * 提取网关 usage 中的前缀缓存命中 token 数（优先取首个有效非负整数）：
 * DeepSeek (`prompt_cache_hit_tokens`) → OpenAI (`prompt_tokens_details.cached_tokens`) → Anthropic (`cache_read_input_tokens`) → 其它常见兼容字段。
 */
export function extractCachedTokens(usage) {
  if (!usage || typeof usage !== 'object') return 0;
  const candidates = [
    usage.prompt_cache_hit_tokens,
    usage.prompt_tokens_details?.cached_tokens,
    usage.cache_read_input_tokens,
    usage.input_tokens_details?.cached_tokens,
    usage.cached_tokens,
    usage.cache_read_tokens
  ];
  for (const cand of candidates) {
    const n = toNonNegInt(cand);
    if (n != null) return n;
  }
  return 0;
}

// UserPromptSubmit / Stop 的 payload 需要提示词与最终回答的纯文本
export function lastUserPromptText(messages) {
  const last = [...(Array.isArray(messages) ? messages : [])].reverse().find((m) => m?.role === 'user');
  const content = last?.content;
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content.filter((p) => p?.type === 'text').map((p) => String(p.text ?? '')).join('\n');
  }
  return '';
}

export function createTurnRuntimeHelpers({
  convo,
  modelMessage,
  drainSteer,
  onEvent,
  onUsage,
  getLiveConfig,
  config,
  noLimits,
  retryBaseMs,
  maxTurnMsOpt,
  maxTurnTokensOpt
}) {
  const applySteer = () => {
    if (typeof drainSteer !== 'function') return;
    let list = null;
    try { list = drainSteer(); } catch { return; }
    if (!Array.isArray(list)) return;
    for (const raw of list) {
      if (raw && typeof raw === 'object' && raw.kind === 'bg-task') {
        const body = String(raw.text ?? '').trim();
        if (!body) continue;
        convo.push(modelMessage({ role: 'user', content: body, source: 'background-task' }));
        onEvent?.({ kind: 'bg-task-notice', id: raw.id, title: raw.title, status: raw.status, taskKind: raw.taskKind });
        continue;
      }
      const text = String(raw ?? '').trim();
      if (!text) continue;
      convo.push({ role: 'user', content: '【Steer】' + text });
      onEvent?.({ kind: 'steer', text });
    }
  };

  const usageTotal = { prompt: null, completion: null, cached: null, cached_tokens: 0, requests: 0 };
  const addUsage = (raw) => {
    const u = extractUsage(raw);
    if (!u) return;
    usageTotal.requests += 1;
    if (u.prompt != null) usageTotal.prompt = (usageTotal.prompt ?? 0) + u.prompt;
    if (u.completion != null) usageTotal.completion = (usageTotal.completion ?? 0) + u.completion;
    if (u.cached != null) usageTotal.cached = (usageTotal.cached ?? 0) + u.cached;
    const cachedTokens = extractCachedTokens(raw);
    if (cachedTokens > 0) usageTotal.cached_tokens += cachedTokens;
    if (typeof onUsage === 'function') {
      try {
        const liveConfig = getLiveConfig();
        onUsage({
          at: Date.now(),
          model: liveConfig.model,
          providerId: liveConfig.providerId || null,
          prompt: u.prompt,
          completion: u.completion,
          cached: u.cached
        });
      } catch { /* 记账回调异常不影响回合 */ }
    }
  };

  const positiveNum = (v, fallback) => {
    const n = Number(v);
    return Number.isFinite(n) && n > 0 ? n : fallback;
  };
  const WATCHDOG_MS = noLimits ? 0 : positiveNum(config.watchdogMs, 0);
  const FINALIZE_WATCHDOG_MS = noLimits ? 0 : positiveNum(config.finalizeWatchdogMs, 0);
  const silenceRaw = config?.silenceTimeoutMs;
  const SILENCE_MS = silenceRaw === undefined || silenceRaw === null || silenceRaw === ''
    ? 180000
    : (Number.isFinite(Number(silenceRaw)) && Number(silenceRaw) > 0 ? Math.trunc(Number(silenceRaw)) : 0);
  const RETRY_BASE_MS = positiveNum(retryBaseMs, 600);
  const silenceSec = (ms) => Math.max(1, Math.round(ms / 1000));
  const HEARTBEAT_NOTICE_MS = 5000;
  const SILENCE_REASON = t('网关静默 {s}s 无任何响应', { s: silenceSec(SILENCE_MS) });
  const maxTurnMs = noLimits ? Number.POSITIVE_INFINITY : positiveNum(maxTurnMsOpt ?? config.maxTurnMs, Number.POSITIVE_INFINITY);
  const maxTurnTokens = noLimits ? Number.POSITIVE_INFINITY : positiveNum(maxTurnTokensOpt ?? config.maxTurnTokens, Number.POSITIVE_INFINITY);
  const watchdogSec = (ms) => Math.max(1, Math.round(ms / 1000));
  const inTurnCap = positiveNum(config.inTurnTokenCap, Infinity);

  return {
    applySteer,
    usageTotal,
    addUsage,
    WATCHDOG_MS,
    FINALIZE_WATCHDOG_MS,
    SILENCE_MS,
    RETRY_BASE_MS,
    HEARTBEAT_NOTICE_MS,
    SILENCE_REASON,
    maxTurnMs,
    maxTurnTokens,
    silenceSec,
    watchdogSec,
    inTurnCap
  };
}
