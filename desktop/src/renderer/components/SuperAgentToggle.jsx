// 0.42.1 左栏顶部的 Super-Agent 行（只保留一行，仿设计稿）：
//   · 头像 + 名字 + 副标题（如「{标题}等你批准」）+ 未读数字徽标 + 开关
//   · 不再有旁边的「看板」小按钮（0.42.0 的右栏 tab 入口撤掉了）；点这一行 → 进独立整页
//   · 改名 / 换头像：齿轮只在悬停时露出（不占视觉，功能还在）
// 界面文案统一走 lib/orchestrator-view.mjs 的 SA_TEXT（中文原文 = i18n key，t() 翻）
// y.superAgent 不存在（浏览器直开）时整块不渲染——不占侧栏位置。
import React, { useEffect, useRef, useState } from 'react';
import { t } from '../i18n/core.mjs';
import { SA_TEXT } from '../lib/orchestrator-view.mjs';

export const AVATAR_MAX_BYTES = 256 * 1024; // 头像 dataURL 体积上限：超了不静默截断，明确说一句

const DEFAULT_NAME = 'Super-Agent';

export default function SuperAgentToggle({ y, superAgent = null, summary = null, onOpenSuperAgent }) {
  const api = y?.superAgent;
  const [me, setMe] = useState(() => (superAgent && typeof superAgent === 'object' ? superAgent : null));
  const [open, setOpen] = useState(false);
  const [nameDraft, setNameDraft] = useState('');
  const [note, setNote] = useState('');
  const [busy, setBusy] = useState(false);
  const fileRef = useRef(null);
  const aliveRef = useRef(true);

  // App 传下来的状态是权威值（主进程 onChanged 会推）；本地只保留展开/输入框这类 UI 状态
  useEffect(() => {
    if (superAgent && typeof superAgent === 'object') setMe(superAgent);
  }, [superAgent]);

  useEffect(() => { aliveRef.current = true; return () => { aliveRef.current = false; }; }, []);

  const enabled = me?.enabled === true;
  const name = String(me?.name ?? '').trim() || DEFAULT_NAME;
  const avatar = typeof me?.avatarDataUrl === 'string' ? me.avatarDataUrl : '';
  // 副标题 + 徽标：App 那边用 buildSuperAgentRowSummary(model) 算好（纯函数，已单测）
  const subtitle = summary?.subtitleKey ? t(summary.subtitleKey, summary.subtitleVars || {}) : '';
  const badge = Math.max(0, Number(summary?.badgeCount) || 0);

  // 输入框初始值：展开时用当前名字（没展开时不用同步，避免用户输入被打断）
  useEffect(() => {
    if (open) setNameDraft(String(me?.name ?? '').trim() || DEFAULT_NAME);
  }, [open, me?.name]);

  if (!api || typeof api.set !== 'function') return null;

  const call = async (patch, doneNote = '') => {
    setBusy(true);
    try {
      const next = await api.set(patch);
      if (aliveRef.current) {
        if (next && typeof next === 'object') setMe(next);
        setNote(doneNote);
      }
    } catch (e) {
      if (aliveRef.current) setNote(t(SA_TEXT.saveFailed, { msg: e?.message || e }));
    } finally {
      if (aliveRef.current) setBusy(false);
    }
  };

  const toggle = (ev) => { ev?.stopPropagation?.(); void call({ enabled: !enabled }); };

  // 点这一行 → 进 Super-Agent 独立整页（不是打开普通会话）
  const openRow = () => { onOpenSuperAgent?.(); };

  const saveName = () => {
    const next = String(nameDraft || '').trim();
    if (!next) { setNote(t(SA_TEXT.nameEmpty)); return; }
    void call({ name: next }, t(SA_TEXT.nameSaved));
  };

  const pickAvatar = (ev) => {
    const file = ev?.target?.files?.[0];
    if (ev?.target) ev.target.value = ''; // 同一个文件能再选一次
    if (!file) return;
    if (file.size > AVATAR_MAX_BYTES) {
      setNote(t(SA_TEXT.avatarTooBig, { k: Math.round(AVATAR_MAX_BYTES / 1024) }));
      return;
    }
    const reader = new FileReader();
    reader.onerror = () => { if (aliveRef.current) setNote(t(SA_TEXT.avatarReadFailed)); };
    reader.onload = () => {
      const dataUrl = String(reader.result || '');
      if (!dataUrl.startsWith('data:')) { if (aliveRef.current) setNote(t(SA_TEXT.avatarReadFailed)); return; }
      // dataURL 比文件本身大约多 33%（base64）：读完再复核一次体积
      if (dataUrl.length > Math.ceil(AVATAR_MAX_BYTES * 4 / 3) + 64) {
        if (aliveRef.current) setNote(t(SA_TEXT.avatarTooBig, { k: Math.round(AVATAR_MAX_BYTES / 1024) }));
        return;
      }
      void call({ avatarDataUrl: dataUrl }, t(SA_TEXT.avatarSaved));
    };
    reader.readAsDataURL(file);
  };

  return (
    <div data-testid="super-agent-toggle" className="px-1 pt-0.5 pb-1">
      <div className="group glass-row flex items-center gap-2 rounded-xl px-2 py-1.5 cursor-pointer"
        role="group" aria-label={t(SA_TEXT.blockLabel)} onClick={openRow}>
        {/* 小头像：有图用图，没图用 ◎ */}
        {avatar
          ? <img src={avatar} alt="" className="w-6 h-6 shrink-0 rounded-full object-cover" />
          : <span aria-hidden="true" className="w-6 h-6 shrink-0 rounded-full flex items-center justify-center bg-gold/[0.14] text-[11px] text-goldSoft">◎</span>}
        {/* 名字 + 副标题：名字是用户输的数据，不过 t()（撞上词典 key 会被误译） */}
        <span className="min-w-0 flex-1">
          <span className="block truncate text-[12px] leading-tight text-ink/85">{name}</span>
          {subtitle ? (
            <span className="mt-0.5 block truncate text-[10px] leading-tight text-mute/50" title={subtitle}>{subtitle}</span>
          ) : null}
        </span>
        {/* 未读 / 等审批数字徽标 */}
        {badge > 0 ? (
          <span data-testid="super-agent-badge" aria-label={t(SA_TEXT.unread)}
            className="shrink-0 min-w-[16px] h-4 px-1 rounded-full bg-lift/[0.12] text-[10px] leading-4 text-center text-ink/80 tabular-nums">
            {badge}
          </span>
        ) : null}
        {/* 开关：关着也能开/关 */}
        <button type="button" role="switch" aria-checked={enabled} disabled={busy}
          data-testid="super-agent-switch" onClick={toggle}
          title={enabled ? t(SA_TEXT.turnOff) : t(SA_TEXT.turnOn)}
          className={`shrink-0 relative w-7 h-4 rounded-full transition-colors disabled:opacity-60 ${
            enabled ? 'bg-gold/70' : 'bg-lift/[0.12]'}`}>
          <span className={`absolute top-0.5 w-3 h-3 rounded-full bg-ink/90 transition-all ${
            enabled ? 'left-[14px]' : 'left-0.5'}`} />
        </button>
        {/* 改名 / 换头像：平时不露出（悬停才出现），不占这一行的视觉 */}
        <button type="button" data-testid="super-agent-settings"
          onClick={(e) => { e.stopPropagation(); setOpen((v) => !v); setNote(''); }}
          title={t(SA_TEXT.settingsToggle)} aria-expanded={open}
          className="shrink-0 opacity-0 group-hover:opacity-100 focus-visible:opacity-100 rounded-md p-0.5 text-[11px] text-mute/55 hover:text-goldSoft hover:bg-lift/[0.08] transition-all">
          ⚙
        </button>
      </div>

      {open ? (
        <div data-testid="super-agent-settings-panel"
          className="mt-1 rounded-xl bg-lift/[0.035] px-2 py-1.5">
          <label className="block text-[10.5px] text-mute/55">{t(SA_TEXT.nameLabel)}</label>
          <div className="mt-1 flex items-center gap-1">
            <input value={nameDraft} onChange={(e) => { setNameDraft(e.target.value); setNote(''); }}
              disabled={busy} maxLength={40} placeholder={DEFAULT_NAME}
              className="min-w-0 flex-1 rounded-lg border border-transparent bg-lift/[0.04] px-2 py-1 text-[11.5px] text-ink placeholder:text-mute/40 focus:border-lift/[0.12] focus:outline-none" />
            <button type="button" onClick={saveName} disabled={busy}
              className="shrink-0 rounded-md bg-gold/[0.14] px-2 py-1 text-[11px] leading-none text-goldSoft hover:bg-gold/[0.24] disabled:opacity-60 transition-colors">
              {t(SA_TEXT.save)}
            </button>
          </div>
          <div className="mt-1.5 flex items-center gap-1.5">
            <button type="button" onClick={() => fileRef.current?.click()} disabled={busy}
              className="shrink-0 rounded-md bg-lift/[0.06] px-2 py-1 text-[11px] leading-none text-mute/70 hover:bg-lift/[0.12] hover:text-goldSoft disabled:opacity-60 transition-colors">
              {t(SA_TEXT.pickAvatar)}
            </button>
            <span className="min-w-0 flex-1 text-[10px] text-mute/40">{t(SA_TEXT.avatarLimit, { k: Math.round(AVATAR_MAX_BYTES / 1024) })}</span>
            <input ref={fileRef} data-testid="super-agent-avatar-file" type="file" accept="image/*"
              onChange={pickAvatar} className="hidden" />
          </div>
          {note ? <div role="status" className="mt-1 text-[10.5px] text-goldSoft">{note}</div> : null}
        </div>
      ) : null}
      {!open && note ? <div role="status" className="mt-0.5 px-1 text-[10.5px] text-goldSoft">{note}</div> : null}
    </div>
  );
}
