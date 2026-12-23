// 每模型上下文窗口：解析 / 徽标 / 智能识别 / 表单校验（纯函数，供设置页与自测复用）
// 从 pages/SettingsPage.jsx 原样搬出（行为与导出名不变）。
import { effectiveVision } from '../../main/model-config.mjs';
import { t } from '../i18n/core.mjs';

export const DEFAULT_CONTEXT_WINDOW = 1000000;
export const DEFAULT_MAX_OUTPUT_TOKENS = 32000;

export const asPositiveInt = (v) => {
  const n = Number(v);
  return Number.isFinite(n) && n > 0 ? Math.trunc(n) : null;
};

// 单条模型（字符串或对象）→ 显示视图：窗口/输出/vision 按 model > provider > 默认 解析
export function modelEntryView(entry, provider) {
  const p = provider && typeof provider === 'object' ? provider : {};
  const providerWindow = asPositiveInt(p.contextWindow);
  const providerMaxOut = asPositiveInt(p.maxOutputTokens);
  const vision = effectiveVision(entry, p);
  const providerVisionSource = typeof p.vision === 'boolean' ? 'provider' : 'default';
  if (typeof entry === 'string') {
    return {
      id: entry.trim(),
      window: providerWindow ?? null,
      windowSource: providerWindow != null ? 'provider' : 'default',
      maxOutputTokens: providerMaxOut ?? null,
      maxOutputTokensSource: providerMaxOut != null ? 'provider' : 'default',
      vision,
      visionSource: providerVisionSource,
      ownContextWindow: null,
      ownMaxOutputTokens: null,
      ownVision: null,
      legacy: true
    };
  }
  const o = entry && typeof entry === 'object' ? entry : {};
  const ownWindow = asPositiveInt(o.contextWindow);
  const ownMaxOut = asPositiveInt(o.maxOutputTokens);
  const ownVision = typeof o.vision === 'boolean' ? o.vision : null;
  return {
    id: typeof o.id === 'string' ? o.id.trim() : '',
    window: ownWindow ?? providerWindow ?? null,
    windowSource: ownWindow != null ? 'model' : (providerWindow != null ? 'provider' : 'default'),
    maxOutputTokens: ownMaxOut ?? providerMaxOut ?? null,
    maxOutputTokensSource: ownMaxOut != null ? 'model' : (providerMaxOut != null ? 'provider' : 'default'),
    vision,
    visionSource: ownVision != null ? 'model' : providerVisionSource,
    ownContextWindow: ownWindow,
    ownMaxOutputTokens: ownMaxOut,
    ownVision,
    legacy: false
  };
}

// 徽标文案：1000000 → 1M，200000 → 200K，128000 → 128K，未配置 → 默认
export function formatWindowBadge(n) {
  const v = asPositiveInt(n);
  if (v == null) return '默认';
  if (v >= 1000000) {
    const m = v / 1000000;
    return `${Number.isInteger(m) ? m : m.toFixed(1).replace(/\.0$/, '')}M`;
  }
  if (v >= 1000) {
    const k = Math.round(v / 1000);
    return k >= 1000 ? '1M' : `${k}K`;
  }
  return String(v);
}

// Smart configuration：按模型名里的 128k / 200k / 1m 等推导窗口（前后须有分隔符，避免 gpt-4o 误判）
export function detectSmartWindow(modelId) {
  const s = String(modelId || '').trim();
  const m = s.match(/(?:^|[^A-Za-z0-9])(\d+(?:\.\d+)?)\s*([kKmM])(?=$|[^A-Za-z0-9])/);
  if (!m) return null;
  const n = Math.round(Number(m[1]) * (m[2].toLowerCase() === 'm' ? 1000000 : 1000));
  return n > 0 ? n : null;
}

// 表单数字：空 = 继承；只接受正整数（拒绝 NaN/负数/小数/科学计数法）
export function parseTokenCountInput(raw) {
  const s = String(raw == null ? '' : raw).trim();
  if (!s) return { ok: true, value: null };
  if (!/^\d+$/.test(s)) return { ok: false, value: null, error: '需为大于 0 的整数（token 数）' };
  const n = Number(s);
  if (!Number.isSafeInteger(n) || n <= 0) return { ok: false, value: null, error: '需为大于 0 的整数（token 数）' };
  return { ok: true, value: n };
}

export function validateModelForm({ id, contextWindow, maxOutputTokens, otherIds = [] }) {
  const errors = {};
  const modelId = String(id == null ? '' : id).trim();
  if (!modelId) errors.id = '请填写 Model ID';
  else if ((otherIds || []).some((x) => String(x || '').trim() === modelId)) errors.id = '该模型 ID 已存在';
  const ctx = parseTokenCountInput(contextWindow);
  if (!ctx.ok) errors.contextWindow = t('上下文窗口：{msg}', { msg: t(ctx.error) });
  const out = parseTokenCountInput(maxOutputTokens);
  if (!out.ok) errors.maxOutputTokens = t('最大输出 tokens：{msg}', { msg: t(out.error) });
  return {
    ok: Object.keys(errors).length === 0,
    errors,
    id: modelId,
    contextWindow: ctx.value,
    maxOutputTokens: out.value
  };
}

// 保存形状：{ id, contextWindow?, maxOutputTokens?, vision? }；空/非法字段不写，保持继承供应商
export function buildModelObject({ id, contextWindow, maxOutputTokens, vision }) {
  const out = { id: String(id || '').trim() };
  const cw = asPositiveInt(contextWindow);
  if (cw != null) out.contextWindow = cw;
  const mo = asPositiveInt(maxOutputTokens);
  if (mo != null) out.maxOutputTokens = mo;
  if (typeof vision === 'boolean') out.vision = vision;
  return out;
}

// 整份 models 写回对象形状；非法/空条目丢弃，未知字段不保留
export function toModelObjects(models) {
  return (Array.isArray(models) ? models : []).flatMap((entry) => {
    if (typeof entry === 'string') {
      const id = entry.trim();
      return id ? [{ id }] : [];
    }
    if (!entry || typeof entry !== 'object') return [];
    const id = typeof entry.id === 'string' ? entry.id.trim() : '';
    if (!id) return [];
    const out = { id };
    const cw = asPositiveInt(entry.contextWindow);
    if (cw != null) out.contextWindow = cw;
    const mo = asPositiveInt(entry.maxOutputTokens);
    if (mo != null) out.maxOutputTokens = mo;
    if (typeof entry.vision === 'boolean') out.vision = entry.vision;
    return [out];
  });
}
