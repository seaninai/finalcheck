// 常规外观与界面语言卡片（从 SettingsPage.jsx 拆出）
import React from 'react';
import { Card, ErrorNote } from '../../lib/ui.jsx';
import { t } from '../../i18n/core.mjs';
import { SaveBar } from './SettingsPrimitives.jsx';

export function AppearanceCard({ themeModes, themeValue, onPickTheme, y, loaded, saved, dirty, onSave }) {
  return (
    <Card className="p-5 space-y-4">
      <div className="grid grid-cols-2 gap-2">
        {themeModes.map((m) => {
          const on = themeValue === m.value;
          return (
            <button key={m.value} type="button" role="radio" aria-checked={on}
              onClick={() => onPickTheme(m.value)} disabled={!y}
              className={`relative rounded-lg border px-4 py-3 text-left transition-colors disabled:opacity-50 ${on ? 'border-gold/40 bg-gold/[0.06]' : 'border-edge/80 bg-well hover:bg-cardHover'}`}>
              <div className="text-sm text-ink flex items-center gap-2">
                {t(m.label)}
                {on && <span className="text-[10px] text-goldSoft border border-gold/30 rounded px-1 leading-tight">{t('已选')}</span>}
              </div>
              <div className="text-xs text-mute mt-1 leading-snug">{t(m.desc)}</div>
              {/* 一小块配色预览：底 / 面 / 字 / 金 四个色块，一眼看出这套主题长什么样。
                  每块都带一圈描边，否则深色卡的墨底与浅色卡的白面在同类卡片上会「消失」。 */}
              <div className="mt-2.5 flex gap-1.5" aria-hidden="true">
                {(m.value === 'light'
                  ? ['#f7f5f0', '#ffffff', '#1f1c18', '#a8811a']
                  : ['#0a0a0c', '#17171c', '#ece7dc', '#c9a227']
                ).map((c, i) => (
                  <span key={i} className="h-4 w-4 rounded-full ring-1 ring-inset ring-lift/25"
                    style={{ background: c }} />
                ))}
                <span className="ml-0.5 self-center text-[10px] text-mute/70">{t('底 · 面 · 字 · 金')}</span>
              </div>
            </button>
          );
        })}
      </div>

      <div className="text-xs text-mute leading-relaxed rounded-lg bg-well border border-edge px-3.5 py-2.5">
        {t('主题只影响界面配色，不改动任何代码、报告与导出的文件内容。标题栏右上角的 ☀/☾ 也能随时切换。')}
      </div>

      <div className="flex items-center gap-3 pt-2 border-t border-edge/60">
        <button className="btn-primary min-w-[92px]" onClick={onSave} disabled={!y || !loaded}>{t('保存')}</button>
        {saved && !dirty && (
          <span className="text-xs text-jade">{t('已保存')}</span>
        )}
      </div>
    </Card>
  );
}

export function LanguageCard({ languageModes, language, onSelectLanguage, y, loaded, saved, dirty, errText, onSave }) {
  return (
    <Card className="p-5 space-y-4">
      <div className="grid grid-cols-2 gap-2">
        {languageModes.map((m) => {
          const on = language === m.value;
          return (
            <button key={m.value} type="button" role="radio" aria-checked={on}
              onClick={() => onSelectLanguage(m.value)} disabled={!y}
              className={`relative rounded-lg border px-4 py-3 text-left transition-colors disabled:opacity-50 ${on ? 'border-gold/40 bg-gold/[0.06]' : 'border-edge/80 bg-well hover:bg-cardHover'}`}>
              <div className="text-sm text-ink flex items-center gap-2">
                {m.label}
                {on && <span className="text-[10px] text-goldSoft border border-gold/30 rounded px-1 leading-tight">{t('已选')}</span>}
              </div>
              <div className="text-xs text-mute mt-1 leading-snug">{t(m.desc)}</div>
            </button>
          );
        })}
      </div>

      <div className="text-xs text-mute leading-relaxed rounded-lg bg-well border border-edge px-3.5 py-2.5">
        {t('这里只影响按钮、菜单、表单与提示等界面文案；AI 回复和报告使用你提问时的语言，不随这里切换。')}
      </div>

      <SaveBar onSave={onSave} disabled={!y || !loaded} saved={saved} dirty={dirty} />
      <ErrorNote>{!y ? t('请在 Electron 中运行后修改设置。') : errText}</ErrorNote>
    </Card>
  );
}
