// 供应商配额归一化 & 工作流单步模型解析 / 跨家族复核（纯函数，从 agent-service.mjs 抽离）
import { t } from '../renderer/i18n/core.mjs';

/**
 * 供应商可调字段透传（C 档）：只保留有效值，缺省不写进配置对象。
 * 调用方（runAgentTurn / index 的 context:stats）各自回落默认值，不受影响。
 */
export function normalizeProviderLimits(input) {
  const out = {};
  if (!input || typeof input !== 'object') return out;
  const positiveInt = (v) => {
    const n = Number(v);
    return Number.isFinite(n) && n > 0 ? Math.trunc(n) : null;
  };
  const contextWindow = positiveInt(input.contextWindow);
  if (contextWindow != null) out.contextWindow = Math.min(Math.max(contextWindow, 8000), 2000000);
  const maxOutputTokens = positiveInt(input.maxOutputTokens);
  if (maxOutputTokens != null) out.maxOutputTokens = maxOutputTokens;
  const toolConcurrency = positiveInt(input.toolConcurrency);
  if (toolConcurrency != null) out.toolConcurrency = Math.min(Math.max(toolConcurrency, 1), 16);
  return out;
}

/* ---------- 工作流 per-step 模型解析 / 跨家族复核（纯函数，供 index 的 run_workflow 包装层使用） ---------- */

/** provider 家族：family > name > baseUrl 的 host（都缺失时为空串） */
export function providerFamily(provider) {
  if (!provider || typeof provider !== 'object') return '';
  const family = typeof provider.family === 'string' ? provider.family.trim() : '';
  if (family) return family;
  const name = typeof provider.name === 'string' ? provider.name.trim() : '';
  if (name) return name;
  const baseUrl = String(provider.baseUrl || '').trim();
  if (!baseUrl) return '';
  try { return new URL(baseUrl).hostname || ''; } catch { return ''; }
}

function providerUsable(p) {
  return !!p
    && p.enabled !== false
    && !!String(p.baseUrl || '').trim()
    && !!String(p.apiKey || '')
    && Array.isArray(p.models)
    && p.models.length > 0;
}

/**
 * 解析工作流单步指定的 provider/model（workflow.mjs 已把 ctx.providerId / ctx.model 透传给 callStep）。
 * 返回 { override, warning }：
 *  - 命中：override = {baseUrl, apiKey, model, providerId}，调用方原样传给 callSubagent
 *  - provider 不存在/被禁用/模型不在 provider.models → override 用 fallback（全局子代理模型），并给 warning
 *  - 未指定 provider/model → override: null（沿用全局）
 */
export function resolveWorkflowStepModel({ step = {}, providers = [], fallback = null } = {}) {
  const providerId = typeof step?.providerId === 'string' ? step.providerId.trim() : '';
  const wantedModel = typeof step?.model === 'string' ? step.model.trim() : '';
  if (!providerId && !wantedModel) return { override: null, warning: null };
  const list = Array.isArray(providers) ? providers : [];
  const label = String(step?.id || t('(未知)'));
  const fallbackOverride = fallback
    && String(fallback.baseUrl || '').trim()
    && String(fallback.model || '').trim()
    ? { baseUrl: fallback.baseUrl, apiKey: fallback.apiKey, model: fallback.model, providerId: fallback.providerId || null }
    : null;
  const fail = (reason) => ({
    override: fallbackOverride,
    warning: t('步骤 {label} {reason}，已回退全局子代理模型', { label, reason })
  });
  const fallbackProvider = fallback?.providerId
    ? list.find((p) => p && p.id === fallback.providerId)
    : null;
  const target = providerId ? list.find((p) => p && p.id === providerId) : fallbackProvider;
  if (providerId && !target) return fail(t('指定的 provider {id} 不存在', { id: providerId }));
  if (!providerUsable(target)) {
    return fail(providerId
      ? t('指定的 provider {id} 不可用（被禁用或缺 baseUrl/apiKey/models）', { id: providerId })
      : t('无法确定可用供应商'));
  }
  // models 现在可能是字符串，也可能是 {id, contextWindow,...} 对象（model-config 迁移后）
  const models = target.models.map((m) => typeof m === 'string' ? m : String(m?.id || '')).filter(Boolean);
  const chosen = wantedModel || models[0];
  if (wantedModel && !models.includes(wantedModel)) {
    return fail(t('指定的 model {model} 不在 provider {id} 的模型列表', { model: wantedModel, id: target.id }));
  }
  if (!chosen) return fail(t('provider {id} 没有可用模型', { id: target.id }));
  return {
    override: { baseUrl: target.baseUrl, apiKey: target.apiKey, model: chosen, providerId: target.id },
    warning: null
  };
}

/**
 * 跨家族复核检查（只告警不失败）：任一 verify/arbitrate 与任一 find 的 provider family 相同 → warning。
 * results 里的 providerId 是 index 的 callStep 回填的「实际使用」供应商；查不到时用 fallbackProvider。
 */
export function computeCrossFamilyWarnings({ results = [], providers = [], fallbackProvider = null } = {}) {
  const list = Array.isArray(results) ? results : [];
  const byId = new Map((Array.isArray(providers) ? providers : []).map((p) => [String(p?.id ?? ''), p]));
  const familyOf = (r) => {
    const p = r?.providerId ? byId.get(String(r.providerId)) : null;
    return providerFamily(p || fallbackProvider || null);
  };
  const finds = list.filter((r) => r && r.kind === 'find' && familyOf(r));
  const warnings = [];
  for (const r of list) {
    if (!r || (r.kind !== 'verify' && r.kind !== 'arbitrate')) continue;
    const fam = familyOf(r);
    if (!fam) continue;
    const same = finds.find((f) => familyOf(f) === fam);
    if (same) warnings.push(t('跨家族复核未满足：{kind}({id})={fam} 与 find({sameId})={fam} 相同', { kind: r.kind, id: String(r.id), fam, sameId: String(same.id) }));
  }
  return warnings;
}
