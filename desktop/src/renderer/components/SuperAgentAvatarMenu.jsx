// 0.43.2 Super-Agent 顶栏居中头像 + 极简浮层菜单（仿 Muse / Google 风格）：
//   · 悬停头像右下角出现小铅笔徽标；点击展开两项极简菜单：「更换头像」/「编辑名称」
//   · 选图本地居中裁最大正方形缩到 128×128 PNG（≤4MB）；改名行内回车保存、Esc 取消
import React, { useEffect, useRef, useState } from 'react';
import { t } from '../i18n/core.mjs';
import { useLanguage } from '../i18n/index.jsx';
import { SA_TEXT } from '../lib/orchestrator-view.mjs';

export const AVATAR_MAX_BYTES = 4 * 1024 * 1024;
const AVATAR_SIDE = 128;
const DEFAULT_NAME = 'Super-Agent';

export function shrinkAvatar(file) {
  return new Promise((resolve) => {
    const reader = new FileReader();
    reader.onerror = () => resolve('');
    reader.onload = () => {
      const raw = String(reader.result || '');
      if (!raw.startsWith('data:')) { resolve(''); return; }
      const img = new Image();
      img.onerror = () => resolve(raw);
      img.onload = () => {
        try {
          const side = Math.min(img.width || AVATAR_SIDE, img.height || AVATAR_SIDE);
          const canvas = document.createElement('canvas');
          canvas.width = AVATAR_SIDE; canvas.height = AVATAR_SIDE;
          const ctx = canvas.getContext('2d');
          if (!ctx) { resolve(raw); return; }
          const sx = Math.max(0, (img.width - side) / 2);
          const sy = Math.max(0, (img.height - side) / 2);
          ctx.drawImage(img, sx, sy, side, side, 0, 0, AVATAR_SIDE, AVATAR_SIDE);
          const out = canvas.toDataURL('image/png');
          resolve(out && out.startsWith('data:image/') ? out : raw);
        } catch { resolve(raw); }
      };
      img.src = raw;
    };
    reader.readAsDataURL(file);
  });
}

function IconPencil({ size = 12 }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2"
      strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" className="shrink-0">
      <path d="M17 3a2.85 2.83 0 1 1 4 4L7.5 20.5 2 22l1.5-5.5Z" />
      <path d="m15 5 4 4" />
    </svg>
  );
}

function IconUserCircle({ size = 14 }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.9"
      strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" className="shrink-0">
      <circle cx="12" cy="12" r="9.5" />
      <circle cx="12" cy="9.5" r="3" />
      <path d="M6.8 19a6 6 0 0 1 10.4 0" />
    </svg>
  );
}

export default function SuperAgentAvatarMenu({ y, name = DEFAULT_NAME, avatar = '', liveStatus = '', onNotice = null }) {
  useLanguage();
  const [mode, setMode] = useState('closed'); // 'closed' | 'menu' | 'rename'
  const [draft, setDraft] = useState('');
  const [busy, setBusy] = useState(false);
  const rootRef = useRef(null);
  const fileRef = useRef(null);
  const inputRef = useRef(null);
  const aliveRef = useRef(true);

  useEffect(() => { aliveRef.current = true; return () => { aliveRef.current = false; }; }, []);

  useEffect(() => {
    if (mode === 'closed') return undefined;
    const onDown = (e) => {
      if (rootRef.current && !rootRef.current.contains(e.target)) setMode('closed');
    };
    const onKey = (e) => {
      if (e.key === 'Escape') setMode('closed');
    };
    window.addEventListener('mousedown', onDown);
    window.addEventListener('keydown', onKey);
    return () => {
      window.removeEventListener('mousedown', onDown);
      window.removeEventListener('keydown', onKey);
    };
  }, [mode]);

  useEffect(() => {
    if (mode === 'rename') {
      setDraft(String(name || '').trim() || DEFAULT_NAME);
      requestAnimationFrame(() => { inputRef.current?.focus(); inputRef.current?.select(); });
    }
  }, [mode, name]);

  const canEdit = typeof y?.superAgent?.set === 'function';

  const commit = async (patch, okMsg) => {
    if (!canEdit) return;
    setBusy(true);
    try {
      await y.superAgent.set(patch);
      if (aliveRef.current) {
        setMode('closed');
        onNotice?.(okMsg);
      }
    } catch (e) {
      if (aliveRef.current) onNotice?.(t(SA_TEXT.saveFailed, { msg: e?.message || e }));
    } finally {
      if (aliveRef.current) setBusy(false);
    }
  };

  const saveName = () => {
    const next = String(draft || '').trim();
    if (!next) { onNotice?.(t(SA_TEXT.nameEmpty)); return; }
    void commit({ name: next }, t(SA_TEXT.nameSaved));
  };

  const pickAvatar = async (ev) => {
    const file = ev?.target?.files?.[0];
    if (ev?.target) ev.target.value = '';
    if (!file) return;
    if (file.size > AVATAR_MAX_BYTES) {
      onNotice?.(t(SA_TEXT.avatarTooBig, { k: Math.round(AVATAR_MAX_BYTES / 1024) }));
      return;
    }
    setBusy(true);
    try {
      const dataUrl = await shrinkAvatar(file);
      if (!dataUrl) { if (aliveRef.current) onNotice?.(t(SA_TEXT.avatarReadFailed)); return; }
      await commit({ avatarDataUrl: dataUrl }, t(SA_TEXT.avatarSaved));
    } finally {
      if (aliveRef.current) setBusy(false);
    }
  };

  const open = mode !== 'closed';

  return (
    <div ref={rootRef} className="absolute left-1/2 top-1/2 -translate-x-1/2 -translate-y-1/2 z-30">
      <button
        type="button"
        data-testid="sa-top-avatar"
        disabled={!canEdit}
        aria-expanded={open}
        title={canEdit ? t(SA_TEXT.settingsToggle) : name}
        onClick={() => canEdit && setMode((m) => (m === 'closed' ? 'menu' : 'closed'))}
        className={`group flex flex-col items-center select-none rounded-xl px-2 py-0.5 transition-colors ${canEdit ? 'cursor-pointer hover:bg-lift/[0.04]' : 'cursor-default'}`}
      >
        <span className="relative inline-flex">
          {avatar
            ? <img src={avatar} alt="" className={`w-9 h-9 rounded-full object-cover shadow-sm transition-all duration-200 group-hover:scale-[1.03] ${liveStatus ? 'ring-2 ring-gold/50' : 'ring-1 ring-lift/[0.14]'}`} />
            : <span aria-hidden="true" className={`w-9 h-9 rounded-full flex items-center justify-center bg-gold/[0.14] text-[14px] text-goldSoft transition-all duration-200 ${liveStatus ? 'ring-2 ring-gold/55' : 'ring-1 ring-gold/25'}`}>◎</span>}
          {canEdit ? (
            <span className={`absolute -right-0.5 -bottom-0.5 w-4 h-4 rounded-full bg-panel border border-lift/[0.18] shadow flex items-center justify-center text-ink/85 transition-opacity duration-150 ${
              open ? 'opacity-100' : 'opacity-0 group-hover:opacity-100 group-focus-visible:opacity-100'}`}>
              <IconPencil size={9} />
            </span>
          ) : null}
        </span>
        <span className="mt-0.5 max-w-[160px] truncate text-[11.5px] font-medium leading-tight text-ink/85 group-hover:text-ink transition-colors">
          {name}
        </span>
        {liveStatus ? (
          <span data-testid="sa-top-live-status" title={liveStatus}
            className="mt-0.5 inline-flex items-center gap-1 max-w-[260px] text-[10.5px] leading-tight text-goldSoft/85">
            <span aria-hidden="true" className="w-1.5 h-1.5 shrink-0 rounded-full bg-goldSoft animate-pulse" />
            <span className="truncate">{liveStatus}</span>
          </span>
        ) : null}
      </button>

      <input ref={fileRef} data-testid="super-agent-avatar-file" type="file" accept="image/*"
        onChange={pickAvatar} className="hidden" />

      {mode === 'menu' ? (
        <div role="menu" data-testid="sa-avatar-menu"
          className="absolute left-1/2 top-full mt-2 -translate-x-1/2 w-44 rounded-2xl border border-lift/[0.1] bg-panel/95 backdrop-blur-md shadow-2xl p-1.5">
          <button type="button" role="menuitem" data-testid="sa-menu-avatar" disabled={busy}
            onClick={() => fileRef.current?.click()}
            className="w-full flex items-center gap-2.5 rounded-xl px-2.5 py-2 text-[12.5px] text-ink/85 hover:bg-lift/[0.08] hover:text-ink disabled:opacity-50 transition-colors">
            <span className="text-mute/75"><IconUserCircle size={14} /></span>
            <span>{t(SA_TEXT.changeAvatar)}</span>
          </button>
          <button type="button" role="menuitem" data-testid="sa-menu-rename" disabled={busy}
            onClick={() => setMode('rename')}
            className="w-full flex items-center gap-2.5 rounded-xl px-2.5 py-2 text-[12.5px] text-ink/85 hover:bg-lift/[0.08] hover:text-ink disabled:opacity-50 transition-colors">
            <span className="text-mute/75"><IconPencil size={13} /></span>
            <span>{t(SA_TEXT.editName)}</span>
          </button>
        </div>
      ) : null}

      {mode === 'rename' ? (
        <div data-testid="sa-rename-popover"
          className="absolute left-1/2 top-full mt-2 -translate-x-1/2 w-56 rounded-2xl border border-lift/[0.1] bg-panel/95 backdrop-blur-md shadow-2xl p-2.5">
          <div className="flex items-center gap-1.5">
            <input
              ref={inputRef}
              value={draft}
              onChange={(e) => setDraft(e.target.value)}
              onKeyDown={(e) => { if (e.key === 'Enter') { e.preventDefault(); saveName(); } }}
              disabled={busy}
              maxLength={40}
              placeholder={DEFAULT_NAME}
              className="min-w-0 flex-1 rounded-lg border border-lift/[0.1] bg-lift/[0.05] px-2.5 py-1.5 text-[12px] text-ink placeholder:text-mute/40 focus:border-gold/40 focus:outline-none"
            />
            <button type="button" onClick={saveName} disabled={busy}
              className="shrink-0 rounded-lg bg-gold/[0.18] px-2.5 py-1.5 text-[11.5px] font-medium text-goldSoft hover:bg-gold/[0.28] disabled:opacity-50 transition-colors">
              {t(SA_TEXT.save)}
            </button>
          </div>
        </div>
      ) : null}
    </div>
  );
}
