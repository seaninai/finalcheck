// 0.43.2 左栏顶部的 Super-Agent 极简入口行：
//   · 只负责展示头像 + 名字 + 副标题 + 未读徽标，点击直接进入 Super-Agent 独立页
//   · 换头像 / 改名已挪到 Super-Agent 页面顶栏居中头像（点击直接弹出极简菜单），左栏保持纯净不占空间
import React, { useEffect, useState } from 'react';
import { t } from '../i18n/core.mjs';
import { useLanguage } from '../i18n/index.jsx';
import { SA_TEXT } from '../lib/orchestrator-view.mjs';
export { AVATAR_MAX_BYTES } from './SuperAgentAvatarMenu.jsx';

const DEFAULT_NAME = 'Super-Agent';

export default function SuperAgentToggle({ y, superAgent = null, summary = null, onOpenSuperAgent }) {
  useLanguage();
  const api = y?.superAgent;
  const [me, setMe] = useState(() => (superAgent && typeof superAgent === 'object' ? superAgent : null));

  useEffect(() => {
    if (superAgent && typeof superAgent === 'object') setMe(superAgent);
  }, [superAgent]);

  if (!api || typeof api.set !== 'function') return null;

  const name = String(me?.name ?? '').trim() || DEFAULT_NAME;
  const avatar = typeof me?.avatarDataUrl === 'string' ? me.avatarDataUrl : '';
  const subtitle = summary?.subtitleKey ? t(summary.subtitleKey, summary.subtitleVars || {}) : '';
  const badge = Math.max(0, Number(summary?.badgeCount) || 0);

  return (
    <div data-testid="super-agent-toggle" className="px-1 pt-0.5 pb-1">
      <button type="button" className="w-full text-left glass-row flex items-center gap-2 rounded-xl px-2 py-1.5 cursor-pointer"
        aria-label={t(SA_TEXT.blockLabel)} onClick={() => onOpenSuperAgent?.()}>
        {avatar
          ? <img src={avatar} alt="" className="w-6 h-6 shrink-0 rounded-full object-cover" />
          : <span aria-hidden="true" className="w-6 h-6 shrink-0 rounded-full flex items-center justify-center bg-gold/[0.14] text-[11px] text-goldSoft">◎</span>}
        <span className="min-w-0 flex-1">
          <span className="block truncate text-[12px] leading-tight text-ink/85">{name}</span>
          {subtitle ? (
            <span className="mt-0.5 block truncate text-[10px] leading-tight text-mute/50" title={subtitle}>{subtitle}</span>
          ) : null}
        </span>
        {badge > 0 ? (
          <span data-testid="super-agent-badge" aria-label={t(SA_TEXT.unread)}
            className="shrink-0 min-w-[16px] h-4 px-1 rounded-full bg-lift/[0.12] text-[10px] leading-4 text-center text-ink/80 tabular-nums">
            {badge}
          </span>
        ) : null}
      </button>
    </div>
  );
}
