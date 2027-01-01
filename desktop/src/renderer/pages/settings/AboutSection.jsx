// 关于 / 更新 / 诊断导出与更新日志面板（从 SettingsPage.jsx 拆出）
import React, { useState } from 'react';
import { Card } from '../../lib/ui.jsx';
import { changelogView, pickChangelogEntries } from '../../lib/changelog.mjs';
import { t } from '../../i18n/core.mjs';

// 更新详情三段（label 是界面中文原文，t() 负责英文）
const CHANGELOG_SECTIONS = [['added', '新增'], ['fixed', '修复'], ['improved', '优化']];
const UPDATE_TONE_CLASS = { mute: 'text-mute', gold: 'text-goldSoft', jade: 'text-jade', red: 'text-red-300' };

export default function AboutSection({
  y,
  lang,
  appVersion,
  updateView,
  onCheckUpdate,
  onDownloadUpdate,
  onInstallUpdate,
  onExportDiagnostics,
  diagExporting,
  diagExportLabel,
  diagMsg
}) {
  // 更新详情：null = 还没加载过；{ version, entries, entriesEn } 由 IPC finalcheck:update:changelog 读取随包 CHANGELOG.md / CHANGELOG.en.md
  const [changelog, setChangelog] = useState(null);
  const [changelogOpen, setChangelogOpen] = useState(false);
  const [changelogLoading, setChangelogLoading] = useState(false);

  // 更新详情：首次展开时才读 CHANGELOG（懒加载）；失败/为空都落到「暂无更新记录」，不抛错
  const toggleChangelog = async () => {
    const next = !changelogOpen;
    setChangelogOpen(next);
    if (!next || changelog || changelogLoading) return;
    if (!y?.changelogGet) {
      setChangelog({ version: appVersion, entries: [], entriesEn: [] });
      return;
    }
    setChangelogLoading(true);
    try {
      const r = await y.changelogGet();
      setChangelog({
        version: String(r?.version || appVersion || ''),
        entries: Array.isArray(r?.entries) ? r.entries : [],
        entriesEn: Array.isArray(r?.entriesEn) ? r.entriesEn : []
      });
    } catch {
      setChangelog({ version: appVersion, entries: [], entriesEn: [] });
    } finally {
      setChangelogLoading(false);
    }
  };

  // 状态机只产出中文句，这里在渲染时按语言重组（zh 输出与 describeUpdate 原文逐字一致）
  const currentVersionText = t(updateView.currentText);
  const updateStatusText = (() => {
    switch (updateView.phase) {
      case 'checking': return t('正在检查…');
      case 'not-available': return t('已是最新（{version}）', { version: currentVersionText });
      case 'available': return updateView.latestText
        ? t('发现 {version}，是否下载？', { version: updateView.latestText })
        : t('发现新版本，是否下载？');
      case 'downloading': return t('下载中 {percent}%', { percent: updateView.progress ?? 0 });
      case 'downloaded': return t('已下载，重启安装');
      case 'error': return t('检查更新失败');
      default: return t('尚未检查更新');
    }
  })();

  // 更新详情视图：按当前界面语言选条目（英文缺失/为空回退中文）；当前版本置顶，历史版本按 CHANGELOG 顺序向下排列（整卡仍只有一个边框）
  const changelogData = changelogView(pickChangelogEntries(lang, changelog), changelog?.version || appVersion);
  const renderChangelogEntry = (entry, isCurrent) => (
    <div key={`${isCurrent ? 'current' : 'history'}-${entry.version}`} className={isCurrent ? '' : 'pt-3 border-t border-edge/40'}>
      <div className="flex items-baseline justify-between gap-2">
        <div className="flex items-center gap-2 min-w-0">
          <span className="font-mono text-xs text-goldSoft">v{entry.version}</span>
          {isCurrent && (
            <span className="text-[10px] text-mute border border-edge rounded px-1 py-0.5 shrink-0">{t('当前')}</span>
          )}
        </div>
        {entry.date && <span className="font-mono text-[10px] text-mute/60 shrink-0">{entry.date}</span>}
      </div>
      {CHANGELOG_SECTIONS.map(([key, label]) => {
        const items = Array.isArray(entry[key]) ? entry[key] : [];
        if (!items.length) return null; // 空段直接省略，不留空标题
        return (
          <div key={key} className="mt-2">
            <div className="text-[11px] text-ink/70 font-medium">{t(label)}</div>
            <ul className="mt-1 space-y-1">
              {items.map((item, i) => (
                <li key={`${key}-${i}`} className="text-xs text-mute leading-relaxed break-words flex gap-1.5">
                  <span className="text-mute/50 shrink-0">•</span>
                  <span>{item}</span>
                </li>
              ))}
            </ul>
          </div>
        );
      })}
    </div>
  );

  return (
    <Card className="p-5 space-y-4">
      <div>
        <div className="text-sm text-ink font-medium">{t('应用更新')}</div>
        <div className="text-xs text-mute mt-0.5">{t('从官网与 GitHub Release 检查新版本，取更新的那个。发现后由你确认下载，重启完成安装。')}</div>
      </div>

      <div className="flex items-center justify-between gap-3 rounded-lg bg-well border border-edge px-4 py-3">
        <div>
          <div className="text-sm text-ink">{t('当前版本')}</div>
          <div className="text-xs text-mute mt-0.5">{t('仅安装版检查更新；开发模式不联网。')}</div>
        </div>
        <span className="font-mono text-sm text-goldSoft shrink-0">{currentVersionText}</span>
      </div>

      <div className="min-h-[22px]">
        {updateView.errorText ? (
          <div className="text-sm text-red-300 leading-relaxed break-words">{t(updateView.errorText)}</div>
        ) : (
          <div className={`text-sm leading-relaxed ${UPDATE_TONE_CLASS[updateView.tone] || 'text-mute'}`}>{updateStatusText}</div>
        )}
        {updateView.phase === 'downloading' && (
          <div className="mt-2 h-1 rounded-full bg-lift/10 overflow-hidden">
            <div className="h-full rounded-full bg-goldSoft transition-[width] duration-200" style={{ width: `${updateView.progress ?? 0}%` }} />
          </div>
        )}
      </div>

      <div className="flex items-center gap-2 pt-2 border-t border-edge/60">
        {updateView.showCheck && (
          <button className="btn-primary min-w-[100px]" onClick={onCheckUpdate} disabled={!y || updateView.checkDisabled}>
            {t(updateView.checkLabel)}
          </button>
        )}
        {updateView.showDownload && (
          <button className="btn-primary min-w-[100px]" onClick={onDownloadUpdate} disabled={!y}>
            {t(updateView.downloadLabel)}
          </button>
        )}
        {updateView.showInstall && (
          <button className="btn-primary min-w-[100px]" onClick={onInstallUpdate} disabled={!y}>
            {t(updateView.installLabel)}
          </button>
        )}
        <button type="button" className="btn-ghost min-w-[100px]"
          onClick={toggleChangelog} aria-expanded={changelogOpen} aria-controls="about-changelog">
          {t('查看更新详情')}
        </button>
        <button type="button" className="btn-ghost min-w-[100px]"
          onClick={onExportDiagnostics} disabled={!y || diagExporting}>
          {diagExportLabel}
        </button>
        {!y && <span className="text-xs text-mute">{t('请在 Electron 中运行后检查更新。')}</span>}
      </div>
      {diagMsg && (
        <div className="text-xs text-mute leading-relaxed break-words pt-2 border-t border-edge/60">
          {t(diagMsg.key, diagMsg.vars)}
        </div>
      )}

      {changelogOpen && (
        <div id="about-changelog" className="pt-3 border-t border-edge/60">
          <div className="flex items-center justify-between gap-2">
            <div className="text-xs text-ink/80 font-medium">{t('更新详情')}</div>
            <button type="button" className="text-xs text-mute hover:text-ink" onClick={toggleChangelog}>
              {t('收起更新详情')}
            </button>
          </div>
          <div className="mt-2 max-h-64 overflow-y-auto overscroll-contain pr-1 pb-1 space-y-3"
            style={{ scrollbarWidth: 'thin', scrollbarColor: '#3a3a42 transparent' }}>
            {changelogLoading && <div className="text-sm text-mute">{t('正在读取更新记录…')}</div>}
            {!changelogLoading && changelogData.empty && (
              <div className="text-sm text-mute">{t('暂无更新记录')}</div>
            )}
            {!changelogLoading && !changelogData.empty && (
              <>
                {changelogData.current
                  ? renderChangelogEntry(changelogData.current, true)
                  : <div className="text-sm text-mute">{t('暂无本版更新记录')}</div>}
                {changelogData.history.map((entry) => renderChangelogEntry(entry, false))}
              </>
            )}
          </div>
        </div>
      )}

      {updateView.phase === 'available' && (
        <div className="text-xs text-mute leading-relaxed">{t('下载完成后不会自动重启；点「重启并安装」立即更新，或下次退出应用时自动安装。')}</div>
      )}
    </Card>
  );
}
