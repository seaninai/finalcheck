import React from 'react';
import { t } from '../i18n/core.mjs';

/**
 * 对话区顶部状态横幅：
 * 1) 内置浏览器首次使用提示条（一次性）
 * 2) 草稿页后台运行会话提示条（New Session 清屏后一键跳回仍在跑的会话）
 */
export default function ChatStatusBanners({
  browserFirstUseNote,
  onGoSettings,
  onDismissBrowserNote,
  activeId,
  draftRunners,
  onOpenProjectSession,
  onOpenSession,
}) {
  return (
    <>
      {browserFirstUseNote && (
        <div className="px-5 mt-2 shrink-0">
          <div className="fc-chat-col rounded-lg bg-sky-500/[0.08] border border-sky-500/30 px-3.5 py-2 flex items-start gap-2 text-[12px]">
            <span className="min-w-0 flex-1 text-ink/75 leading-relaxed">
              {t('网页操作默认用内置浏览器，并长期保留登录（Cookie 存在本机，重启 FC 后仍有效）。共享电脑可在设置里改成一次性，或清空浏览器数据。')}
            </span>
            <button onClick={onGoSettings} className="shrink-0 text-sky-300 hover:text-sky-200 underline">{t('去设置')}</button>
            <button onClick={onDismissBrowserNote} className="shrink-0 text-mute/60 hover:text-ink" aria-label={t('关闭提示')}>×</button>
          </div>
        </div>
      )}
      {!activeId && draftRunners.length > 0 && (
        <div className="px-5 mt-2 shrink-0">
          <div className="fc-chat-col rounded-lg bg-goldSoft/[0.07] border border-goldSoft/25 px-3.5 py-2.5 flex items-center gap-2 text-[12px]">
            <span className="w-1.5 h-1.5 shrink-0 rounded-full bg-goldSoft animate-pulse" />
            <span className="text-ink/60 shrink-0">{t('仍在后台运行（记录没丢）：')}</span>
            <div className="flex flex-wrap gap-1.5 min-w-0">
              {draftRunners.map((r) => (
                <button key={r.id} data-ui="draft-runner"
                  onClick={() => { r.session && r.project ? onOpenProjectSession(r.project, r.session) : onOpenSession(r.id); }}
                  className="px-2 py-0.5 rounded-md bg-lift/[0.06] hover:bg-lift/[0.12] text-goldSoft truncate max-w-[240px] transition-colors">
                  {r.label}
                </button>
              ))}
            </div>
          </div>
        </div>
      )}
    </>
  );
}
