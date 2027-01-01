// 侧栏更新事件、主题持久化、会话模型默认值与回填 ask_user 助手（从 ../App.jsx 拆出）
import { useEffect } from 'react';
import { normalizeTheme, nextTheme } from '../lib/theme.mjs';
import { modelIdsOf } from '../lib/app-helpers.mjs';
import { t } from '../i18n/core.mjs';

export function useChromeHelpers({
  y,
  cfg,
  theme,
  setThemeState,
  setSessCfg,
  askCardsRef,
  patchAskCard,
  persistTheme
}) {
  const cfgDefaults = () => {
    const list = (cfg?.providers || []).filter((p) => p.enabled && p.baseUrl && p.apiKey && p.models?.length);
    const p = list.find((x) => x.id === cfg?.activeProviderId) || list[0] || null;
    const ids = modelIdsOf(p);
    const model = (p && cfg?.activeModel && ids.includes(cfg.activeModel)) ? cfg.activeModel : (ids[0] || '');
    return { providerId: p?.id || '', model, effort: cfg?.thinkingEffort || 'max' };
  };

  const applySessionCfg = (s) => {
    const mc = s?.modelConfig || {};
    const d = cfgDefaults();
    setSessCfg({ providerId: mc.providerId || d.providerId, model: mc.model || d.model, effort: mc.effort || d.effort });
  };

  useEffect(() => {
    if (!cfg) return;
    setSessCfg((prev) => {
      if (prev.providerId && prev.model) return prev;
      const d = cfgDefaults();
      return { providerId: prev.providerId || d.providerId, model: prev.model || d.model, effort: prev.effort || d.effort };
    });
  }, [cfg]);

  const setTheme = (value) => {
    const next = normalizeTheme(value);
    setThemeState(next);
    persistTheme(next);
  };
  const toggleTheme = () => {
    const next = nextTheme(theme);
    setThemeState(next);
    persistTheme(next);
  };

  const answerAskUser = async (callId, { selected = [], text = '' } = {}) => {
    const card = askCardsRef.current.find((c) => c.callId === callId);
    if (!card || card.status !== 'pending') return;
    try {
      const r = await y?.askUserAnswer?.({ callId, selected, text });
      if (r?.ok) patchAskCard(callId, { status: 'answered', answer: r.answer || '', selected, text });
      else patchAskCard(callId, { status: 'expired', answer: '', error: r?.error || t('该提问已失效') });
    } catch { /* 保持 pending 可重试 */ }
  };

  return {
    cfgDefaults,
    applySessionCfg,
    setTheme,
    toggleTheme,
    answerAskUser
  };
}
