// 0.32.0：右栏（对标 ZCode 的右栏）——一条 tab 条，里面并存三类内容：
//   · 产物预览（html/png/pdf/…，一个产物一个 tab）
//   · 内嵌浏览器（多个网页在它自己的标签条里，右栏里只占一个 tab）
//   · 子代理会话（一个步骤一个 tab）
//
// 为什么改（用户两次截图）：以前右侧是「子代理面板 / 产物面板」二选一，AI 一开网页
// 你就什么都看不见（页面画在一个从不显示的隐藏窗口上）。现在浏览器成为右栏里的一等公民。
//
// 宽度策略沿用 panel-layout.mjs（MIN_MAIN_WIDTH = 420，用户拍板保持不变）；
// 拖左边缘调宽、拖到头关闭、双击复位——与旧面板的手感一致。
import { useState, useRef, useEffect, useCallback } from 'react';
import { shouldClosePanel, MIN_PANEL_WIDTH, MAX_PANEL_WIDTH } from '../lib/panel-layout.mjs';
import { railTabLabel } from '../lib/rail-tabs.mjs';
import { t } from '../i18n/core.mjs';
import { baseName } from '../lib/app-helpers.mjs';
import { ArtifactPanel } from './ArtifactPanel.jsx';
import { SubagentPanel } from './SubagentPanel.jsx';
import { BrowserPane } from './BrowserPane.jsx';
import { RailLauncher, RailFiles, RailTasks } from './RailLauncher.jsx';

// 0.42.1：Super-Agent 不再走右栏 tab（改成独立整页），KIND_ICON 回到 0.41.3 的 6 个
const KIND_ICON = { artifact: '▤', browser: '🌐', subagent: '◈', launcher: '＋', files: '▭', tasks: '›_' };

/** 右栏折叠图标：竖线 + 面板 + 左右箭头（与 TitleBar 的侧栏图标同一套语言） */
function IconRailToggle({ collapsed }) {
  return (
    <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.9"
      strokeLinecap="round" strokeLinejoin="round" className="shrink-0">
      <rect x="2.5" y="4" width="19" height="16" rx="2.5" />
      <line x1="15.5" y1="4" x2="15.5" y2="20" />
      {/* 收起时箭头朝右（→，往栏外收），展开时朝左（←，往栏内指） */}
      {collapsed
        ? <path d="M8.5 10.5 11 12l-2.5 1.5" />
        : <path d="M11.5 10.5 9 12l2.5 1.5" />}
    </svg>
  );
}

function RailArtifactPreview({ y, path, sidebarWidth, onClose = null, onComment = null, pdfPage = 0, onPdfPage = null }) {
  const [revision, setRevision] = useState(0);
  const [result, setResult] = useState(null);

  useEffect(() => {
    let cancelled = false;
    async function read() {
      try {
        const artifact = await y.artifactRead(path);
        if (cancelled) return;
        const error = artifact?.kind === 'missing' || !artifact ? artifact?.error || t('文件已不存在') : '';
        setResult({ revision, artifact: error ? null : artifact, error });
      } catch (error) {
        if (!cancelled) setResult({ revision, error: error?.message || t('读取失败') });
      }
    }
    void read();
    return () => { cancelled = true; };
  }, [y, path, revision]);

  const current = result?.revision === revision ? result : null;
  return <ArtifactPanel
    embedded
    y={y}
    artifact={current?.artifact || { path, name: baseName(path) }}
    loading={!current}
    error={current?.error}
    onReload={() => setRevision((value) => value + 1)}
    onOpen={(file) => y?.artifactOpen?.(file)}
    onComment={onComment}
    pdfPage={pdfPage}
    onPdfPage={onPdfPage}
    onClose={onClose || undefined}
    sidebarWidth={sidebarWidth}
  />;
}

export function RightRail({
  rail, onActivate, onCloseTab, onClose, collapsed = false, onToggleCollapsed, sidebarWidth = 212,
  y, sessionId, onBrowserTitle, subagentTarget, onComment = null,
  // 0.33.9：用户自己开的标签（+ / 新标签页 / 文件 / 后台任务）
  onNewTab = null, onChooseLaunch = null, onOpenFile = null, onOpenStep = null, bgCount = 0,
  // 0.41.3：PDF 页码跟着右栏 tab 的 payload.pdfPage 走（切会话/切标签后从原来的页继续）
  onArtifactPage = null,
  // 0.43.0「每个会话自己的右栏」：一栏的宽度由 App 统一分配（两条右栏 + 两块对话要一起放得下），
  // 这里不再自己按窗口算——拖动只报告「期望宽度」，实际渲染多宽听 App 的。
  width = null, desired = 620, onDesiredWidth = null,
  // 原生网页画面同一时刻只能挂在一栏上：不是当前画面所属栏 → 显示「切到这一栏」占位，而不是一块空白
  isPanelOwner = true, onClaimPanel = null,
  // 点这一栏（任何位置）→ 告诉 App「现在在操作这一栏」，两条右栏抢空间时优先给它
  onFocusPane = null,
  // 0.43.2：可选固定首标签（用于 Super-Agent 独立页把「任务进度」作为原生右栏默认 Tab，与内置浏览器共用右栏）
  pinnedTab = null,
  defaultWidth = 620,
  widthStorageKey = 'fc.railWidth'
}) {
  const [localWidth, setLocalWidth] = useState(() => {
    try {
      const v = Number(localStorage.getItem(widthStorageKey));
      return Number.isFinite(v) && v >= 300 ? v : defaultWidth;
    } catch { return defaultWidth; }
  });
  // 受控（App 传了 width）就用 App 的；没传（旧用法/测试）仍按自己的期望值
  const controlled = typeof width === 'number' && Number.isFinite(width);
  const widthRef = useRef(controlled ? width : localWidth);
  useEffect(() => { widthRef.current = controlled ? width : localWidth; }, [controlled, width, localWidth]);
  const panelW = controlled ? Math.max(38, Math.round(width)) : localWidth;

  const startDrag = (e) => {
    e.preventDefault();
    onFocusPane?.();
    const startX = e.clientX;
    const startW = widthRef.current;
    // 0.43.0：宽度被分配器封顶时（渲染宽 < 期望宽），继续往右拖不该偷偷把期望值攒大——
    // 否则窗口一变宽，右栏会突然跳到那个攒出来的值。
    const capped = controlled && Number(desired) > panelW + 1;
    const move = (ev) => {
      const raw = Math.max(0, startW + (startX - ev.clientX));
      if (shouldClosePanel(raw)) {
        cleanup();
        if (pinnedTab) onToggleCollapsed?.(true);
        else onClose?.();
        return;
      }
      const next = Math.max(MIN_PANEL_WIDTH, Math.min(MAX_PANEL_WIDTH, Math.round(raw)));
      if (capped && next > panelW) return; // 已经封顶：右拖不动，也不记账
      if (onDesiredWidth) onDesiredWidth(next);
      else setLocalWidth(next);
    };
    const cleanup = () => {
      window.removeEventListener('mousemove', move);
      window.removeEventListener('mouseup', up);
      document.body.style.cursor = '';
      document.body.style.userSelect = '';
    };
    const up = () => { cleanup(); if (!onDesiredWidth) { try { localStorage.setItem(widthStorageKey, String(widthRef.current)); } catch { /* 隐私模式 */ } } };
    document.body.style.cursor = 'col-resize';
    document.body.style.userSelect = 'none';
    window.addEventListener('mousemove', move);
    window.addEventListener('mouseup', up);
  };

  const active = rail?.tabs?.find((x) => x.key === rail.activeKey) || null;
  const isPinnedActive = Boolean(pinnedTab && (!active || rail?.activeKey === pinnedTab.key));
  const hasBrowser = rail?.tabs?.some((tab) => tab.kind === 'browser');
  // 0.41.3：PDF 翻页 → 把页码写回该产物 tab 的 payload（稳定回调，避免 PdfPager 的 effect 每渲染重跑）
  const activeKey = active?.key || '';
  const handlePdfPage = useCallback((n) => { if (activeKey) onArtifactPage?.(activeKey, n); }, [activeKey, onArtifactPage]);

  // 0.32.4「丝滑」：折叠不再换 DOM 树，改成**同一个 aside 变窄 + 内容淡出**。
  // 以前是 `if (collapsed) return <另一棵/>`——DOM 直接替换，CSS transition 无从谈起，
  // 实测宽度在一帧内从 649 跳到 38（12 帧采样只有 1 个值）。
  //
  // WebContentsView 无法逐帧动画（它是原生层，不是 DOM）：所以动画期间先藏画面，
  // 动画结束再按最终 rect 显示——避免看到画面抖动/拖影。
  const [animating, setAnimating] = useState(false);
  const asideRef = useRef(null);
  const firstRun = useRef(true);
  const collapsedW = 38;
  const expandedW = panelW;
  const railWidth = collapsed ? collapsedW : expandedW;

  // 动画窗口：切换折叠时置 true，transitionend（+ 兜底计时器）后置 false。
  // 与 Sidebar 同一套双保险：属性没变时 transitionend 不会触发（prefers-reduced-motion）。
  useEffect(() => {
    if (firstRun.current) { firstRun.current = false; return; }
    setAnimating(true);
    const el = asideRef.current;
    let done = false;
    const stop = () => { if (!done) { done = true; setAnimating(false); } };
    const onEnd = (e) => { if (e.propertyName === 'width' || e.propertyName === 'inline-size') stop(); };
    el?.addEventListener('transitionend', onEnd);
    const timer = setTimeout(stop, 300);
    return () => { el?.removeEventListener('transitionend', onEnd); clearTimeout(timer); };
  }, [collapsed]);

  // 浏览器 tab 在「不在前台」、折叠、或正在做宽度动画时都必须让主进程把画面藏起来——
  // ① 切到产物 tab：不藏就会盖住产物（用户实测"被锁住"）
  // ② 折叠/展开动画中：原生层跟不上逐帧动画，会抖动拖影；等动画结束再按最终 rect 显示
  const browserVisible = Boolean(active && active.kind === 'browser') && !collapsed && !animating;

  return (
    <aside
      ref={asideRef}
      onPointerDownCapture={() => onFocusPane?.()}
      data-testid="rail-pane"
      data-rail-session={String(sessionId ?? '')}
      // 宽度走 transition（200ms，与 Sidebar 同一节奏）；折叠时收到 38px
      style={{
        width: railWidth,
        transition: 'width 200ms var(--fc-ease)',
        // 动画期间不加任何滤镜类工作：右栏本来就没有 backdrop-blur，不存在 Sidebar 那类卷积成本
        willChange: animating ? 'width' : 'auto'
      }}
      data-panel-mode="rail"
      data-rail={collapsed ? 'collapsed' : 'tabs'}
      data-rail-animating={animating ? '1' : '0'}
      className="shrink-0 border-l border-edge bg-panel flex flex-col min-h-0 relative overflow-hidden"
    >
      <div onMouseDown={collapsed ? undefined : startDrag} onDoubleClick={collapsed ? undefined : () => (onDesiredWidth ? onDesiredWidth(defaultWidth) : setLocalWidth(defaultWidth))}
        title={collapsed ? '' : t('拖动调整宽度（拖到头关闭，双击复位）')}
        className={`group absolute left-0 top-0 h-full w-2 -ml-1 z-10 ${collapsed ? 'hidden' : 'cursor-col-resize'}`}>
        <div className="w-px h-full mx-auto bg-edge/70 group-hover:bg-gold/60 transition-colors" />
      </div>

      {/* 折叠态的窄条内容：只放"展开"按钮 + 各标签图标。
          它与下面的展开态内容**同时存在于同一棵 DOM 里**，靠 opacity 交叉淡入淡出——
          这样折叠切换时 DOM 不重建，宽度 transition 才能生效（0.32.4 丝滑的关键）。 */}
      <div
        aria-hidden={!collapsed}
        data-rail-strip
        className={`absolute inset-0 flex flex-col items-center justify-start pt-1.5 gap-1 transition-opacity duration-150 ${
          collapsed ? 'opacity-100' : 'opacity-0 pointer-events-none'}`}>
        <button onClick={() => onToggleCollapsed?.(false)} title={t('展开右栏')}
          aria-label={t('展开右栏')} aria-expanded={false} data-rail-toggle="expand"
          className="w-8 h-8 rounded-md flex items-center justify-center bg-lift/[0.06] text-goldSoft hover:bg-lift/[0.12] transition-colors">
          <IconRailToggle collapsed />
        </button>
        <div className="w-5 h-px bg-edge/60 mt-0.5 mb-1" />
        {pinnedTab ? (
          <button key={pinnedTab.key}
            onClick={() => { onToggleCollapsed?.(false); onActivate?.(pinnedTab.key); }}
            title={pinnedTab.label}
            className={`relative w-8 h-8 rounded-md flex items-center justify-center text-[13px] hover:bg-lift/[0.08] ${
              isPinnedActive ? 'bg-lift/[0.08] text-goldSoft' : 'text-mute/60'}`}>
            <span>{pinnedTab.icon || '◎'}</span>
            {Number(pinnedTab.badge) > 0 ? (
              <span aria-hidden="true" className="absolute top-1 right-1 w-1.5 h-1.5 rounded-full bg-gold" />
            ) : null}
          </button>
        ) : null}
        {(rail?.tabs || []).map((tab) => (
          <button key={tab.key}
            onClick={() => { onToggleCollapsed?.(false); onActivate?.(tab.key); }}
            title={railTabLabel(tab)}
            className={`w-8 h-8 rounded-md flex items-center justify-center text-[13px] hover:bg-lift/[0.08] ${
              tab.key === rail.activeKey ? 'bg-lift/[0.08] text-goldSoft' : 'text-mute/60'}`}>
            {KIND_ICON[tab.kind] || '▫'}
          </button>
        ))}
      </div>

      {/* 展开态内容：折叠时整体淡出并禁用交互（不卸载，保留标签与面板状态） */}
      <div
        aria-hidden={collapsed}
        className={`flex flex-col min-h-0 h-full transition-opacity duration-150 ${
          collapsed ? 'opacity-0 pointer-events-none' : 'opacity-100'}`}>

      {/* tab 条 */}
      <div className="fc-tab-scroll shrink-0 flex items-stretch gap-0.5 px-1.5 h-9 border-b border-edge/70 overflow-x-auto">
        {pinnedTab ? (
          <div key={pinnedTab.key}
            data-rail-tab
            data-rail-kind="pinned"
            data-rail-active={isPinnedActive ? '1' : '0'}
            onClick={() => onActivate?.(pinnedTab.key)}
            title={pinnedTab.label}
            className={`fc-rail-tab group inline-flex items-center gap-1.5 max-w-[190px] shrink-0 cursor-pointer px-2.5 text-[11px] ${
              isPinnedActive ? 'bg-lift/[0.09] text-goldSoft font-medium' : 'text-mute/75 hover:bg-lift/[0.05] hover:text-ink/90'}`}>
            <span className="shrink-0 text-[10px] opacity-85">{pinnedTab.icon || '◎'}</span>
            <span className="truncate">{pinnedTab.label}</span>
            {Number(pinnedTab.badge) > 0 ? (
              <span className="shrink-0 rounded-full bg-gold/20 px-1.5 py-0 text-[10px] leading-4 text-goldSoft tabular-nums">{pinnedTab.badge}</span>
            ) : null}
          </div>
        ) : null}
        {(rail?.tabs || []).map((tab) => (
          <div key={tab.key}
            data-rail-tab
            data-rail-kind={tab.kind}
            data-rail-active={tab.key === rail.activeKey ? '1' : '0'}
            onClick={() => onActivate?.(tab.key)}
            title={tab.key}
            className={`fc-rail-tab group inline-flex items-center gap-1.5 max-w-[190px] shrink-0 cursor-pointer px-2.5 text-[11px] ${
              tab.key === rail.activeKey ? 'bg-lift/[0.09] text-goldSoft font-medium' : 'text-mute/75 hover:bg-lift/[0.05] hover:text-ink/90'}`}>
            <span className="shrink-0 text-[10px] opacity-80">{KIND_ICON[tab.kind] || '▫'}</span>
            <span className="truncate">{t(railTabLabel(tab))}</span>
            <button onClick={(e) => { e.stopPropagation(); onCloseTab?.(tab.key); }}
              title={t('关闭这个标签')}
              className="opacity-0 group-hover:opacity-100 group-focus-within:opacity-100 focus-visible:opacity-100 rounded p-0.5 text-mute/60 hover:bg-lift/[0.08] hover:text-red-400 transition-opacity">✕</button>
          </div>
        ))}
        {onNewTab ? (
          <button type="button" data-testid="rail-new-tab" onClick={() => onNewTab()} title={t('新标签（浏览器 / 文件 / 后台任务）')}
            aria-label={t('新标签')}
            className="shrink-0 self-center ml-0.5 flex h-6 w-6 items-center justify-center rounded text-[15px] leading-none text-mute/55 hover:bg-lift/[0.08] hover:text-goldSoft">
            +
          </button>
        ) : null}
        {!pinnedTab && (!rail || rail.tabs.length === 0) && (
          <span className="self-center px-2 text-[11px] text-mute/40">{t('没有打开的面板')}</span>
        )}
        {/* 两个不同操作，各自独立、用分隔线隔开（避免误点）：
            · 折叠（图标）：右栏收成窄条，标签与内容都保留，随时展开——这是用户要的主操作
            · 全部关闭（✕）：清掉所有标签收起右栏，只在鼠标悬停时淡显，避免和折叠混为一谈 */}
        <div className="ml-auto shrink-0 self-center flex items-center gap-0.5 pl-1 border-l border-edge/50">
          <button onClick={() => onToggleCollapsed?.(true)} title={t('折叠右栏（内容保留，随时展开）')}
            aria-label={t('折叠右栏')} aria-expanded
            data-rail-toggle="collapse"
            className="w-6 h-6 rounded flex items-center justify-center text-mute/70 hover:bg-lift/[0.08] hover:text-goldSoft">
            <IconRailToggle collapsed={false} />
          </button>
          {(!pinnedTab || (rail?.tabs?.length || 0) > 0) ? (
            <button onClick={() => onClose?.()} title={t('关闭右栏（清空所有标签）')}
              aria-label={t('关闭右栏')}
              className="w-6 h-6 rounded flex items-center justify-center text-[11px] text-mute/35 hover:bg-lift/[0.08] hover:text-red-400">
              ✕
            </button>
          ) : null}
        </div>
      </div>

      {/* 内容区 */}
      <div className="fc-scroll-pane flex-1 min-h-0 flex flex-col" data-rail-body data-rail-active-kind={isPinnedActive ? pinnedTab.key : (active?.kind || '')}>
        {hasBrowser && (
          <BrowserPane key={sessionId} y={y} sessionId={sessionId} visible={browserVisible}
            onPageTitle={onBrowserTitle} onComment={onComment}
            isPanelOwner={isPanelOwner} onClaimPanel={onClaimPanel} />
        )}
        {isPinnedActive ? pinnedTab.render?.() : null}
        {active?.kind === 'artifact' && (
          <RailArtifactPreview key={JSON.stringify([sessionId, active.key])}
            y={y} path={active.payload.path} sidebarWidth={sidebarWidth} onComment={onComment}
            pdfPage={active.payload.pdfPage || 0}
            onPdfPage={handlePdfPage}
            onClose={() => onCloseTab?.(active.key)} />
        )}
        {active?.kind === 'subagent' && (
          <SubagentPanel
            embedded
            target={subagentTarget}
            onClose={() => onCloseTab?.(active.key)}
            sidebarWidth={sidebarWidth} />
        )}
        {active?.kind === 'launcher' && <RailLauncher onChoose={onChooseLaunch} bgCount={bgCount} />}
        {active?.kind === 'files' && <RailFiles key={sessionId} y={y} sessionId={sessionId} onOpenFile={onOpenFile} />}
        {active?.kind === 'tasks' && <RailTasks key={sessionId} y={y} sessionId={sessionId} onOpenStep={onOpenStep} />}
      </div>
      </div>
    </aside>
  );
}
