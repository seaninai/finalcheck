// 浏览器会话与 Agent 运行时卡片（从 SettingsPage.jsx 拆出）
import React from 'react';
import { Card, ErrorNote } from '../../lib/ui.jsx';
import { t } from '../../i18n/core.mjs';
import { Field, SaveBar } from './SettingsPrimitives.jsx';

export function BrowserCard({
  choices,
  browserMode,
  onSelectBrowserMode,
  browserStatusNote,
  clearLabel,
  browserClearing,
  browserClear,
  onClear,
  y,
  loaded,
  saved,
  dirty,
  errText,
  onSave
}) {
  return (
    <Card className="p-5 space-y-5">
      <Field label={t('记不记登录')} hint={t('切换后下一次打开网页生效')}>
        <div role="group" aria-label={t('记不记登录')} className="inline-flex rounded-lg border border-edge/70 bg-well p-0.5 gap-0.5">
          {choices.map((c) => {
            const on = browserMode === c.value;
            return (
              <button key={c.value || 'ask'} type="button" onClick={() => onSelectBrowserMode(c.value)} disabled={!y}
                aria-pressed={on}
                className={`rounded-md px-3 py-1.5 text-xs transition-colors duration-150 disabled:opacity-50 ${on ? 'bg-lift/[0.10] text-ink' : 'text-mute hover:text-ink'}`}>
                {c.label}
              </button>
            );
          })}
        </div>
        <div className="mt-2 text-[11px] leading-relaxed text-mute/75">
          {browserStatusNote}
        </div>
      </Field>

      <Field label={clearLabel} hint={t('只清 FinalCheck 自己的内置浏览器，不碰你的 Edge')}>
        <div className="flex items-center gap-2">
          <button type="button" onClick={onClear} disabled={!y?.browserClearData || browserClearing}
            className="btn-ghost text-xs px-3 py-1.5 disabled:opacity-40">
            {browserClearing ? t('清空中…') : clearLabel}
          </button>
          {browserClear && browserClear.ok === true && (
            <span className="text-[11px] text-jade">
              {browserClear.removed && browserClear.removed.length > 0
                ? t('已清空登录态并删除目录')
                : t('已清空登录态（浏览器进程仍占着目录，缓存文件稍后由系统清理）')}
            </span>
          )}
          {browserClear && browserClear.ok !== true && (
            <span className="text-[11px] text-red-400">{browserClear.error || t('清空失败')}</span>
          )}
        </div>
      </Field>

      <SaveBar onSave={onSave} disabled={!y || !loaded} saved={saved} dirty={dirty} />
      <ErrorNote>{!y ? t('请在 Electron 中运行后修改设置。') : errText}</ErrorNote>
    </Card>
  );
}

export function RuntimeCard({
  sandboxModes,
  sandboxMode,
  onSelectSandboxMode,
  toolConc,
  onChangeToolConc,
  onStepToolConc,
  onBlurToolConc,
  y,
  loaded,
  saved,
  dirty,
  errText,
  onSave
}) {
  return (
    <Card className="p-5 space-y-4">
      <div>
        <div className="text-sm text-ink font-medium">{t('Agent / 运行时')}</div>
        <div className="text-xs text-mute mt-0.5">{t('Sandbox 管路径与命令边界，Tool concurrency 管同时跑几个工具。')}</div>
      </div>

      <Field label={t('沙箱模式')} hint={t('默认 workspace；Full access 下也生效')}>
        {/* 2026-11-17：从 grid-cols-3 改成单列纵向排列。
            原因：三列时每列只有约 220px，新写的说明文字（尤其是「哪些拦得住/拦不住」）
            会挤成 9 行小字，可读性很差；单列每档一行、文字能横向铺开。 */}
        <div className="flex flex-col gap-2">
          {sandboxModes.map((m) => {
            const on = sandboxMode === m.value;
            return (
              <button key={m.value} type="button" onClick={() => onSelectSandboxMode(m.value)} disabled={!y}
                className={`rounded-lg border px-3 py-2.5 text-left transition-colors disabled:opacity-50 ${on ? 'border-gold/40 bg-gold/[0.06]' : 'border-edge/80 bg-well hover:bg-cardHover'}`}>
                <div className={`text-xs font-mono ${on ? 'text-goldSoft' : 'text-ink/85'}`}>{m.label}</div>
                <div className="text-[11px] text-mute/80 mt-1 leading-relaxed">{t(m.desc)}</div>
              </button>
            );
          })}
        </div>
        {/* 诚实声明（决策 3.3）：讲清挡得住什么、挡不住什么，不给虚假安全感 */}
        <div className="mt-2.5 rounded-lg border border-amber-500/25 bg-amber-500/[0.06] px-3 py-2 text-[10px] leading-relaxed text-amber-200/80">
          {/* 文案刻意不含 Windows 反斜杠路径：JSX 字符串 / i18n 词典 / 正则闸门三层转义极易写错，
              用「用户主目录下的 .ssh」这种自然语言描述同样清楚，且不会因转义层数不匹配而漏译。 */}
          {t('这不是真沙箱，是「应用层规则 + 审批」。命令统一走 Git Bash（一条命令一种语法）；能拦的是：敏感路径（含 ~、$HOME 这类会先展开再判定的写法）、命令里写明的项目外路径、删除项目外文件、灾难性命令（格式化磁盘 / dd 写设备 / rm -rf 绝对路径）。拦不住的是：程序运行时自己拼出来的路径（脚本内部字符串拼接、读取到的配置里指定的路径、$HOME 之外的变量展开）。要真正的隔离，请在独立容器或 WSL 里跑。')}
        </div>
      </Field>

      <Field label={t('工具并发')} hint={t('同时执行的工具调用数，1–16，默认 8')}>
        <div className="flex items-center gap-1.5">
          <button type="button" onClick={() => onStepToolConc(-1)} disabled={!y}
            className="h-8 w-8 rounded-md bg-lift/[0.06] hover:bg-lift/[0.12] text-ink/80 disabled:opacity-40">−</button>
          <input type="number" min="1" max="16" step="1" value={toolConc}
            onChange={(e) => onChangeToolConc(e.target.value)}
            onBlur={onBlurToolConc}
            className="input font-mono !w-20 text-center" disabled={!y} />
          <button type="button" onClick={() => onStepToolConc(1)} disabled={!y}
            className="h-8 w-8 rounded-md bg-lift/[0.06] hover:bg-lift/[0.12] text-ink/80 disabled:opacity-40">+</button>
          <span className="text-xs text-mute/50">1–16</span>
        </div>
      </Field>

      <SaveBar onSave={onSave} disabled={!y || !loaded} saved={saved} dirty={dirty} />
      <ErrorNote>{!y ? t('请在 Electron 中运行后修改设置。') : errText}</ErrorNote>
    </Card>
  );
}
