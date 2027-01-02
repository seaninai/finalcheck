// 设置页通用表单原语与供应商辅助视图（从 SettingsPage.jsx 拆出）
import React from 'react';
import { t } from '../../i18n/core.mjs';
import { IconGearBig, IconPlus } from './SettingsIcons.jsx';

export function Field({ label, hint, className = '', children }) {
  return (
    <div className={className}>
      <label className="block text-[13px] font-medium text-ink/80 mb-1.5">
        {label}
        {hint && <span className="ml-2 text-xs font-normal text-mute/70">{hint}</span>}
      </label>
      {children}
    </div>
  );
}

export function FieldError({ children }) {
  if (!children) return null;
  return <div className="text-[11px] text-red-400 mt-1 leading-snug">{children}</div>;
}

export function SaveBar({ onSave, disabled, saved, dirty }) {
  return (
    <div className="flex items-center gap-3 pt-2 border-t border-edge/60">
      <button className="btn-primary min-w-[92px]" onClick={onSave} disabled={disabled}>{t('保存')}</button>
      {saved && !dirty && (
        <span className="text-sm text-jade flex items-center gap-1.5 transition-all duration-200">
          <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5"><polyline points="20 6 9 17 4 12" /></svg>
          {t('已保存')}
        </span>
      )}
      {dirty && <span className="text-xs text-mute">{t('有未保存的修改')}</span>}
    </div>
  );
}

export function ProviderEmptyState({ onAdd, disabled }) {
  return (
    /* 空态：没有供应商时只留主 CTA（Runtime 已独立成节） */
    <div className="min-h-full flex flex-col items-center justify-center px-6 py-10 text-center">
      <div className="h-14 w-14 rounded-2xl bg-gold/10 border border-gold/30 flex items-center justify-center mb-4">
        <IconGearBig />
      </div>
      <div className="fc-title text-lg mb-1">{t('还没有模型供应商')}</div>
      <p className="text-sm text-mute mb-6 max-w-sm leading-relaxed">
        {t('添加一个 OpenAI 兼容网关（Base URL + API Key + 模型），对话即可用。')}<br />{t('API Key 只存本机 config.json。')}
      </p>
      <button className="btn-primary" onClick={onAdd} disabled={disabled}>
        <IconPlus /> {t('添加供应商')}
      </button>
    </div>
  );
}

export function ProviderTestResult({ testRes }) {
  if (!testRes) return null;
  if (testRes.ok) {
    return (
      <div className="rounded-xl bg-jade/10 border border-jade/35 px-4 py-3 text-sm space-y-2">
        <div className="text-jade font-medium flex items-center gap-1.5">
          <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5"><polyline points="20 6 9 17 4 12" /></svg>
          {t('已连通 · 模型已回复')}
        </div>
        <div className="text-xs text-ink/80 bg-card border border-edge rounded-lg px-2.5 py-1.5 leading-relaxed break-words">
          <span className="text-mute font-mono mr-1.5">{testRes.model}</span>
          “{testRes.reply}”
        </div>
        {testRes.models?.length > 0 && (
          <div className="flex flex-wrap gap-1.5">
            {testRes.models.slice(0, 8).map((m) => (
              <span key={m} className="badge bg-card border border-edge text-mute font-mono !text-[11px]">{m}</span>
            ))}
            {testRes.count > 8 && <span className="text-xs text-mute self-center">{t('…等 {n} 个', { n: testRes.count })}</span>}
          </div>
        )}
      </div>
    );
  }
  return (
    <div className="rounded-xl bg-red-500/10 border border-red-500/35 px-4 py-3 text-sm space-y-1">
      <div className="text-red-300 font-medium">✗ {t('连接失败：{reason}', { reason: t(testRes.reason) })}</div>
      {testRes.hint && <div className="text-xs text-mute leading-relaxed">{t(testRes.hint)}</div>}
    </div>
  );
}
