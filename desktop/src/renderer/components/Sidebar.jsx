// 左栏（液态玻璃）：Workspaces / 项目行 / 会话行 / Archived / Show more / 底部 Settings。
// 项目与会话数据由 App 提供，手动顺序仅作为侧栏显示偏好保存。
import React, { useEffect, useRef, useState } from 'react';
import { t } from '../i18n/core.mjs';
import { prettyTitle, relTime } from '../lib/app-helpers.mjs';
import { sidebarUpdateButton } from '../lib/sidebar-update.mjs';
import { applySidebarOrder, moveSidebarItem, readSidebarOrders, saveSidebarOrder, sidebarGroupKey } from '../lib/sidebar-order.mjs';
import { IconPlusCircle, IconFolderPlus, IconFolder, IconPlus, IconTrash, IconArchive, IconUnarchive, IconGear, Spinner } from './Icons.jsx';
import { MobileButton } from './MobilePanel.jsx';
import SuperAgentToggle from './SuperAgentToggle.jsx';
import { useSidebarSort } from './useSidebarSort.js';
import { withoutSuperAgentSessions } from '../lib/orchestrator-view.mjs';
import { SPLIT_MIME } from '../lib/split-view.mjs';

const SESSION_PREVIEW = 5; // 每个工作区默认露出几条会话，其余走 Show more

// 0.43.0 会话标题打字机（仿 fcloud TypedTitle）：AI 起的标题到达时逐字打出，
// 让「第一句话 → AI 总结的名字」这个替换看得见。首次渲染不播（列表加载不闪），
// prefers-reduced-motion 时直接显示。
function TypedTitle({ text, className = '' }) {
  const [shown, setShown] = useState(text);
  const first = useRef(true);
  useEffect(() => {
    if (first.current) { first.current = false; return; }
    const reduce = typeof window !== 'undefined' && window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;
    const chars = [...String(text || '')];
    if (reduce || chars.length === 0) { setShown(text); return undefined; }
    let i = 0;
    setShown('');
    const step = Math.max(18, Math.min(45, 600 / chars.length));
    const timer = setInterval(() => {
      i += 1;
      setShown(chars.slice(0, i).join(''));
      if (i >= chars.length) clearInterval(timer);
    }, step);
    return () => clearInterval(timer);
  }, [text]);
  const typing = shown !== text;
  return (
    <span className={`${className} ${typing ? 'fc-title-typing' : ''}`} title={typing ? text : undefined}>
      {shown}
    </span>
  );
}

function activateRow(event) {
  if (event.target !== event.currentTarget || event.altKey || event.ctrlKey || event.metaKey
    || !['Enter', ' '].includes(event.key)) return;
  event.preventDefault();
  event.currentTarget.click();
}

// 金色 Update 按钮（0.29.4 起替代旧红点/绿点）：只在发现新版本时渲染（无更新=不渲染）。
// available → 「Update v{v}」点击下载；downloading → 「下载中 {p}%」禁点（进度详情在 Settings 页）；
// downloaded → 「重启并安装」。动作走 App 传入的既有下载/安装流程，不 openExternal。
function SidebarUpdateButton({ state, onAction }) {
  const view = sidebarUpdateButton(state);
  if (!view.visible) return null;
  const label = t(view.labelKey, view.params);
  const title = view.disabled
    ? t('下载中 {percent}%', view.params)
    : (view.action === 'install' ? t('重启并安装') : t('有新版本 v{v}', view.params));
  return (
    <button onClick={() => { if (!view.disabled && view.action) onAction?.(view.action); }}
      disabled={view.disabled} title={title}
      data-testid="sidebar-update" className="ml-auto shrink-0 whitespace-nowrap rounded-md bg-gold/[0.14] px-2 py-1 text-[11px] font-medium leading-none text-goldSoft hover:bg-gold/[0.24] transition-colors disabled:opacity-70 disabled:hover:bg-gold/[0.14]">
      {label}
    </button>
  );
}

export default function Sidebar({
  y, booted, page, projects, activeProjectId, activeId, sessions, projectSessions,
  showAllSessions, showArchived, runningIds, sidebarUpdate, onUpdateAction, isProjectExpanded,
  setShowAllSessions, setShowArchived,
  onNewSession, onAddProject, onToggleProject, onOpenSession, onNewSessionInProject,
  onRemoveProject, onArchiveSession, onOpenRowMenu, onSettings, onMobileSettings,
  // 0.43.0 分屏：会话行 hover 的 ⫴ → 把这条会话拉到当前对话右侧（点一下，或把 ⫴ 拖到对话区）
  onSplitSession = null,
  // 0.42.1 Super-Agent：状态（主进程推）+ 副标题/徽标（App 算好）+ 点行 → 进独立整页（不再是右栏看板）
  superAgent = null, onOpenSuperAgent = null, superAgentSummary = null, superAgentProjectId = '',
  collapsed = false
}) {
  // 总控会话彻底不出现在侧栏任何列表里（它只在左栏顶部那一行 + 独立整页里）
  const superAgentSessionId = String(superAgent?.sessionId || '');
  // 手机网页不分屏（屏幕放不下两栏）：会话行不出 ⫴
  const phone = typeof window !== 'undefined' && !!window.__FC_MOBILE__;
  // 折叠动画的性能约束（本仓踩过的坑）：
  // 侧栏有 backdrop-filter: blur()，宽度每变一帧就要重新卷积后面的像素；
  // 全屏玻璃跑无限动画那次实测稳定吃 11% CPU。
  // 做法：只在**动画进行的 ~220ms 内**去掉模糊，结束立刻恢复——
  // 侧栏本来就 0.86 不透明，去掉模糊肉眼看不出，但合成成本掉一个数量级。
  // 用 transitionend + 兜底计时器双保险（属性没变时 transitionend 不会触发）。
  const updateShown = sidebarUpdateButton(sidebarUpdate).visible;
  const [animating, setAnimating] = useState(false);
  const asideRef = useRef(null);
  const firstRef = useRef(true);
  const [sortOrders, setSortOrders] = useState(readSidebarOrders);
  const [sortError, setSortError] = useState('');
  const [sortAnnouncement, setSortAnnouncement] = useState('');
  const projectGroup = sidebarGroupKey('projects');
  const orderedProjects = applySidebarOrder(projects, sortOrders[projectGroup]);
  const scrollRef = useSidebarSort(collapsed, (kind, projectId, sourceId, targetId) => {
    const group = sidebarGroupKey(kind, projectId);
    const list = kind === 'projects'
      ? orderedProjects
      : applySidebarOrder(withoutSuperAgentSessions(
        projectId === activeProjectId ? sessions : projectSessions[projectId] || [],
        superAgentSessionId
      ).filter((session) => Boolean(session.archived) === (kind === 'archived')), sortOrders[group]);
    const move = moveSidebarItem(list, sourceId, targetId);
    if (!move) return false;
    try {
      setSortOrders(saveSidebarOrder(sortOrders, group, move.items));
    } catch {
      setSortError(t('排序保存失败，请重试。'));
      return false;
    }
    const moved = move.items[move.position - 1];
    setSortError('');
    setSortAnnouncement(t('已将 {name} 调整到第 {position} 位', {
      name: kind === 'projects' ? moved.name : prettyTitle(moved.title),
      position: move.position
    }));
    return true;
  });
  useEffect(() => {
    if (firstRef.current) { firstRef.current = false; return; } // 首次挂载不播动画
    setAnimating(true);
    const el = asideRef.current;
    let done = false;
    const stop = () => {
      if (done) return;
      done = true;
      setAnimating(false);
    };
    const onEnd = (e) => { if (e.propertyName === 'width') stop(); };
    el?.addEventListener('transitionend', onEnd);
    const timer = setTimeout(stop, 280); // 兜底：prefers-reduced-motion 时不触发 transitionend
    return () => {
      el?.removeEventListener('transitionend', onEnd);
      clearTimeout(timer);
    };
  }, [collapsed]);
  return (
    <aside
      ref={asideRef}
      className={`glass-side shrink-0 flex flex-col overflow-hidden fc-sidebar ${
        collapsed ? 'fc-sidebar-collapsed' : ''
      } ${animating ? 'fc-sidebar-animating' : ''}`}
      style={{ width: collapsed ? 0 : 212 }}
      aria-hidden={collapsed}
      inert={collapsed ? '' : undefined}
    >
      {/* 内层定宽 212：外层宽度收到 0 时，内容不会被挤变形（相当于横向裁切） */}
      <div className="w-[212px] flex flex-col flex-1 min-h-0 fc-sidebar-inner">
      {/* 最上面一条：New Session（居中、全英文，仿 ZCode） */}
      <div className="px-2 pt-2.5 pb-1">
        {/* 0.42.0 Super-Agent（总控）行：放 New Session 上面（总控是「往上派活」的入口，先于单会话）。
            0.42.1：只保留一行（头像+名字+副标题+徽标+开关），点它进独立整页；「看板」小按钮已撤。 */}
        <SuperAgentToggle y={y} superAgent={superAgent} summary={superAgentSummary}
          onOpenSuperAgent={onOpenSuperAgent} />
        <button onClick={onNewSession} disabled={!y || !activeProjectId}
          className="glass-row w-full flex items-center justify-center gap-2 rounded-xl px-2.5 h-9 text-[13px] font-medium text-ink/90 hover:text-ink active:scale-[0.98] focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-gold/50 disabled:opacity-35">
          <IconPlusCircle /> New Session
        </button>
      </div>

      {/* Workspaces 标题 + 新建项目文件夹（右边这个图标） */}
      <div className="px-3.5 pt-3.5 pb-1 flex items-center justify-between">
        <span className="text-[10.5px] font-medium uppercase tracking-[0.09em] text-mute/60 select-none">Workspaces</span>
        <button onClick={onAddProject} title={t('新建项目文件夹（会话与记忆存到该目录 .finalcheck/）')}
          className="h-6 w-6 -mr-1 rounded-lg text-mute/55 hover:text-goldSoft hover:bg-lift/[0.07] transition-[color,background-color,transform] duration-150 active:scale-95 focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-gold/50 flex items-center justify-center">
          <IconFolderPlus />
        </button>
      </div>

      {/* 工作区列表：每个 Workspace 独立展开/收起（可同时展开多个，ZCode 语义）；默认 5 条，多的 Show more */}
      {sortError && <div role="alert" className="px-3.5 pb-1 text-[11px] text-goldSoft">{sortError}</div>}
      <div className="sr-only" role="status">{sortAnnouncement}</div>
      <div ref={scrollRef} data-sidebar-scroll className="flex-1 min-h-0 overflow-y-auto overscroll-contain px-2 pb-2">
        {!y && <div className="text-xs text-mute/70 px-2 py-3">{t('浏览器直开：项目/会话不可用')}</div>}
        {y && booted && projects.length === 0 && <div className="text-xs text-mute/70 px-2 py-3">No workspaces yet</div>}
        <div data-sidebar-sort-group="projects">
        {orderedProjects.map((p) => {
          const isActive = p.id === activeProjectId;
          const open = isProjectExpanded(p);
          const cached = isActive ? sessions : projectSessions[p.id];
          // 总控会话不进侧栏列表（cached 里可能还带着未过滤的原始数组）
          const visible = cached ? withoutSuperAgentSessions(cached, superAgentSessionId) : cached;
          const loading = open && !isActive && projectSessions[p.id] === undefined;
          const list = open ? (visible || []) : [];
          const live = applySidebarOrder(list.filter((x) => !x.archived), sortOrders[sidebarGroupKey('live', p.id)]);
          const arch = applySidebarOrder(list.filter((x) => x.archived), sortOrders[sidebarGroupKey('archived', p.id)]);
          // 未展开的项目只有主进程的 sessionCount：总控会话挂在哪个项目下就得减 1，否则数字对不上
          const rawCount = Math.max(0, (p.sessionCount || 0) - (superAgentSessionId && p.id === superAgentProjectId ? 1 : 0));
          const headerCount = cached ? live.length : rawCount;
          const expanded = !!showAllSessions[p.id];
          const archOpen = !!showArchived[p.id];
          const shown = expanded ? live : live.slice(0, SESSION_PREVIEW);

          // 一行会话：hover 的动作是归档（不删任何数据）；归档过的行 hover 变成恢复
          const renderSessionRow = (s) => {
            const sActive = s.id === activeId && page === 'chat';
            const running = !!runningIds[s.id];
            return (
              <div key={s.id} data-sidebar-sort-id={s.id} data-sidebar-sort-handle
                role="group" aria-label={prettyTitle(s.title)} aria-keyshortcuts="Alt+ArrowUp Alt+ArrowDown"
                tabIndex={0} onKeyDown={activateRow} onClick={() => onOpenSession(p, s)}
                onContextMenu={(e) => { e.preventDefault(); onOpenRowMenu(e.clientX, e.clientY, s, p); }}
                title={`${prettyTitle(s.title)} · ${new Date(s.updatedAt).toLocaleString('zh-CN')}${s.turns ? ` · ${t('{n} 轮', { n: s.turns })}` : ''}`}
                className={`group relative flex items-center gap-1.5 rounded-lg pl-2 pr-1.5 py-1.5 cursor-pointer transition-[background-color,color,transform] duration-150 active:scale-[0.99] focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-gold/50 ${s.archived ? 'opacity-45' : ''} ${
                  sActive ? 'fc-row-active bg-lift/[0.08] text-ink' : 'text-ink/75 hover:bg-lift/[0.05] hover:text-ink'}`}>
                {s.pinned ? <span className="text-goldDeep/70 text-[9px] shrink-0">▴</span> : null}
                {/* 状态槽：跑的时候转圈，跑完才是绿点 */}
                <span className="w-3 shrink-0 flex items-center justify-center">
                  {running
                    ? <Spinner size={13} className="text-ink/65" title={t('运行中')} />
                    : s.unread ? <span title={t('已完成')} className="w-1.5 h-1.5 rounded-full bg-jade" /> : null}
                </span>
                <TypedTitle text={prettyTitle(s.title)} className="flex-1 min-w-0 truncate text-[12px]" />
                <span className="shrink-0 text-[10px] text-mute/50 tabular-nums group-hover:opacity-0 group-focus-within:opacity-0 transition-opacity duration-150">{relTime(s.updatedAt)}</span>
                {/* hover 操作槽：⫴ 分屏 + 归档。
                    ⫴ 是按钮（控件）——侧栏的拖动排序手势本来就不接管控件，所以它的原生拖拽不会和排序打架 */}
                <span className="absolute right-1 top-1/2 -translate-y-1/2 flex items-center gap-0.5 opacity-0 group-hover:opacity-100 group-focus-within:opacity-100 transition-opacity duration-150">
                  {onSplitSession && !phone && !s.archived && !sActive ? (
                    <button type="button" draggable data-testid="sidebar-split" data-session-id={s.id}
                      title={t('在右侧分屏打开')} aria-label={t('在右侧分屏打开')}
                      onClick={(e) => { e.stopPropagation(); onSplitSession(s, p); }}
                      onDragStart={(e) => {
                        e.dataTransfer.setData(SPLIT_MIME, s.id);
                        e.dataTransfer.effectAllowed = 'copy';
                      }}
                      className="cursor-grab p-1 rounded-md text-mute/40 hover:text-goldSoft hover:bg-lift/[0.08] transition-[color,background-color,transform] duration-150 active:scale-95 focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-gold/50">⫴</button>
                  ) : null}
                  <button title={s.archived ? t('恢复会话') : t('归档会话（历史与记忆保留，在 Archived 里可找回）')}
                    onClick={(e) => { e.stopPropagation(); onArchiveSession(s, p.id); }}
                    className="p-1 rounded-md text-mute/40 hover:text-goldSoft hover:bg-lift/[0.08] transition-[color,background-color,transform] duration-150 active:scale-95 focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-gold/50">
                    {s.archived ? <IconUnarchive /> : <IconArchive />}
                  </button>
                </span>
              </div>
            );
          };
          return (
            <div key={p.id} data-sidebar-sort-id={p.id} data-sidebar-project-id={p.id} className="mb-0.5">
              <div data-sidebar-sort-handle role="group" aria-label={p.name} aria-keyshortcuts="Alt+ArrowUp Alt+ArrowDown"
                tabIndex={0} onKeyDown={activateRow} onClick={() => onToggleProject(p)} title={p.path}
                className={`group relative flex items-center gap-1 rounded-lg pl-1 pr-1.5 py-1.5 cursor-pointer transition-[background-color,color] duration-150 focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-gold/50 ${
                  isActive ? 'text-ink' : 'text-ink/70 hover:bg-lift/[0.05] hover:text-ink'}`}>
                <span role="button" tabIndex={-1}
                  onClick={(e) => { e.stopPropagation(); onToggleProject(p); }}
                  className="shrink-0 p-0.5 rounded text-mute/45 hover:text-ink transition-colors">
                  <svg width="10" height="10" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.4" strokeLinecap="round" strokeLinejoin="round"
                    className={`transition-transform duration-200 ${open ? '' : '-rotate-90'}`}><path d="M6 9l6 6 6-6" /></svg>
                </span>
                <IconFolder active={isActive} />
                <span className={`flex-1 min-w-0 truncate text-[13px] ${isActive ? 'font-medium' : ''}`}>{p.name}</span>
                <span className="shrink-0 text-[10px] text-mute/45 tabular-nums group-hover:opacity-0 group-focus-within:opacity-0 transition-opacity duration-150">{headerCount > 0 ? headerCount : ''}</span>
                {/* hover 操作槽：＋（新建对话）/ 删除项目；flex 容器方便以后再加 … 与列表图标，不写死宽度 */}
                <span className="absolute right-1 top-1/2 -translate-y-1/2 flex items-center gap-0.5 opacity-0 group-hover:opacity-100 group-focus-within:opacity-100 transition-opacity duration-150">
                  <button title={t('在这个项目里新建对话')}
                    onClick={(e) => { e.stopPropagation(); onNewSessionInProject(p); }}
                    className="p-1 rounded-md text-mute/40 hover:text-goldSoft hover:bg-lift/[0.08] transition-[color,background-color,transform] duration-150 active:scale-95 focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-gold/50">
                    <IconPlus />
                  </button>
                  <button title={t('从列表移除项目（不删磁盘目录）')} onClick={(e) => { e.stopPropagation(); onRemoveProject(p); }}
                    className="p-1 rounded-md text-mute/40 hover:text-red-400 hover:bg-red-500/10 transition-[color,background-color,transform] duration-150 active:scale-95 focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-gold/50">
                    <IconTrash />
                  </button>
                </span>
              </div>

              {open && (
                <div className="mt-0.5 mb-1.5 ml-[13px] pl-2 border-l border-lift/[0.07]">
                  {loading ? (
                    <div className="px-2 py-1 text-[10px] text-mute/30">{t('加载中…')}</div>
                  ) : (
                    <>
                      {list.length === 0 && <div className="px-2 py-1 text-[10px] text-mute/30">No sessions</div>}
                      {shown.length > 0 && (
                        <div data-sidebar-sort-group="live" data-sidebar-project-id={p.id}>
                          {shown.map(renderSessionRow)}
                        </div>
                      )}
                      {live.length > SESSION_PREVIEW && (
                        <button onClick={() => setShowAllSessions((v) => ({ ...v, [p.id]: !v[p.id] }))}
                          className="mt-0.5 w-full text-left px-2 py-1 rounded-lg text-[11px] text-mute/55 hover:text-goldSoft hover:bg-lift/[0.045] transition-colors">
                          {expanded ? 'Show less' : 'Show more'}
                        </button>
                      )}
                      {arch.length > 0 && (
                        <>
                          <button onClick={() => setShowArchived((v) => ({ ...v, [p.id]: !v[p.id] }))}
                            className="mt-0.5 w-full text-left px-2 py-1 rounded-lg text-[11px] text-mute/45 hover:text-ink hover:bg-lift/[0.045] transition-colors flex items-center gap-1.5">
                            <svg width="9" height="9" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.4" strokeLinecap="round" strokeLinejoin="round"
                              className={`transition-transform duration-200 ${archOpen ? '' : '-rotate-90'}`}><path d="M6 9l6 6 6-6" /></svg>
                            Archived <span className="text-mute/30 tabular-nums">{arch.length}</span>
                          </button>
                          {archOpen && (
                            <div data-sidebar-sort-group="archived" data-sidebar-project-id={p.id}>
                              {arch.map(renderSessionRow)}
                            </div>
                          )}
                        </>
                      )}
                    </>
                  )}
                </div>
              )}
            </div>
          );
        })}
        </div>
      </div>

      {/* 底部：Settings + 金色 Update 按钮（0.29.4 起替代旧红点/绿点）。
          绿点（IPC 存活）删除：断连提示不静默消失——Settings 页已有等效提示
          （App.jsx 全局琥珀横幅在 Settings 页同样渲染 + SettingsPage 卡片 ErrorNote）。 */}
      <div data-testid="sidebar-footer" className="px-2 py-2 border-t border-lift/[0.06] flex items-center gap-1 min-w-0">
        {/* 0.36.1 用户截图：侧栏固定 212px，「Settings」+ 手机按钮 + 「Downloading 45%」放不下，更新按钮被侧栏边缘切掉。
            有更新按钮时 Settings 只留齿轮图标（悬停 / 读屏仍是 Settings），更新按钮完整显示且不换行。 */}
        <button onClick={onSettings} title="Settings" aria-label="Settings"
          className={`${updateShown ? 'shrink-0' : 'flex-1 min-w-0'} flex items-center gap-2 rounded-lg px-2 py-1.5 text-[13px] transition-[color,background-color,transform] duration-150 active:scale-[0.98] focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-gold/50 ${
            page === 'settings' ? 'bg-lift/[0.06] text-ink' : 'text-mute hover:text-ink hover:bg-lift/[0.045]'}`}>
          <IconGear active={page === 'settings'} />{updateShown ? null : <span className="truncate">Settings</span>}
        </button>
        {/* 0.34.2：手机访问（扫码 / 连着哪台 / 外网通不通）。手机网页里不显示——手机自己就是那台手机 */}
        {typeof window !== 'undefined' && !window.__FC_MOBILE__ ? <MobileButton onOpenSettings={onMobileSettings} /> : null}
        <SidebarUpdateButton state={sidebarUpdate} onAction={onUpdateAction} />
      </div>
      </div>
    </aside>
  );
}
