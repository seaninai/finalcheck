// 0.32.0：右栏里那块「内嵌浏览器」的占位与工具条。
//
// 关键点（PoC 实测得出）：WebContentsView 画在主窗口的一个绝对位置，
// **不会跟随渲染层的布局**（窗口缩放、侧栏塌陷、tab 切换都不跟）。所以这里做三件事：
//   ① 用一个真实的空 div 占住那块布局（它决定了浏览器画面该出现在哪儿）
//   ② 用 ResizeObserver + window resize 把它的 getBoundingClientRect() 报给主进程
//   ③ 面板不可见时立刻告诉主进程「藏起来」（否则画面会停在错位置，看起来像"浏览器卡住了"）
// 所有坐标都用 DIP（与 Electron 的 setBounds 同一套单位），不做任何缩放换算。
import { useEffect, useRef, useState, useCallback } from 'react';
import { t } from '../i18n/core.mjs';

const ADDR_RE = /^(https?:\/\/|file:\/\/)/i;

function normalizeUrl(input) {
  const raw = String(input || '').trim();
  if (!raw) return '';
  if (ADDR_RE.test(raw)) return raw;
  // 用户手输「xiaohongshu.com」这种不带协议的，按 https 补上（这是浏览器的常识行为）
  if (/^[\w.-]+\.[a-z]{2,}(\/|$|\?|#)/i.test(raw)) return `https://${raw}`;
  return raw;
}

export function BrowserPane({ y, sessionId, visible, onPageTitle, onComment = null, isPanelOwner = true, onClaimPanel = null }) {
  const boxRef = useRef(null);
  const addrRef = useRef(null);
  const refreshSequence = useRef(0);
  const [view, setView] = useState({ tabs: [], activeId: null });
  const [draft, setDraft] = useState(null);
  const [focusId, setFocusId] = useState(null);
  const [addrBusy, setAddrBusy] = useState(false);
  const [note, setNote] = useState('');
  // 网页点评：主进程在页面里点选一个元素 → 返回整页截图 + 元素信息；原生视图会盖住 DOM，
  // 所以选中后先把它藏起来、用截图当画布，再在 DOM 里画框和输入框。
  const [pick, setPick] = useState(null);
  const [commentDraft, setCommentDraft] = useState('');
  const [pickBusy, setPickBusy] = useState(false);
  const { tabs, activeId } = view;
  const current = tabs.find((tab) => tab.id === activeId);
  const addr = draft?.tabId === activeId ? draft.text : current?.url || '';

  // WebContentsView 不会随 DOM 布局变化。用一帧中的最后一个尺寸更新原生视图。
  useEffect(() => {
    const box = boxRef.current;
    if (!visible || !box || !y?.railRect) {
      void y?.railVisible?.(false, sessionId);
      return undefined;
    }
    if (pick) {
      // 冻结点评：原生视图必须藏起来，否则会盖住截图上的框和输入框
      void y?.railVisible?.(false, sessionId);
      return undefined;
    }
    let frame = 0;
    let previous = '';
    const reportRect = (force = false) => {
      if (frame) return;
      frame = requestAnimationFrame(() => {
        frame = 0;
        const r = box.getBoundingClientRect();
        if (r.width < 8 || r.height < 8) {
          previous = '';
          void y.railVisible?.(false, sessionId);
          return;
        }
        const rect = { x: Math.round(r.left), y: Math.round(r.top), width: Math.round(r.width), height: Math.round(r.height) };
        // 带上 devicePixelRatio：界面缩放变了、CSS 矩形碰巧没变时也要重报（主进程按新倍率换算）
        const key = `${rect.x},${rect.y},${rect.width},${rect.height}@${window.devicePixelRatio}`;
        if (!force && key === previous) return;
        previous = key;
        void y.railRect(rect, sessionId);
        void y.railVisible?.(true, sessionId);
      });
    };
    const observer = new ResizeObserver(reportRect);
    observer.observe(box);
    window.addEventListener('resize', reportRect);
    // 0.38.3：首帧原生视图会停在隐藏时的旧视口（只画上半页）。挂载后补两次强制上报，
    // 等右栏宽度动画/字体布局彻底稳定；页面显示出来后再让主进程重设一次 bounds。
    const timers = [setTimeout(() => reportRect(true), 150), setTimeout(() => reportRect(true), 500)];
    const railEl = box.closest('[data-panel-mode="rail"]');
    const onTransitionEnd = (e) => { if (e.propertyName === 'width' || e.propertyName === 'inline-size') reportRect(true); };
    railEl?.addEventListener?.('transitionend', onTransitionEnd);
    reportRect();
    return () => {
      if (frame) cancelAnimationFrame(frame);
      for (const timer of timers) clearTimeout(timer);
      railEl?.removeEventListener?.('transitionend', onTransitionEnd);
      observer.disconnect();
      window.removeEventListener('resize', reportRect);
      void y.railVisible?.(false, sessionId);
    };
  }, [visible, y, sessionId, pick]);

  useEffect(() => {
    if (!visible) { setPick(null); setCommentDraft(''); }
  }, [visible]);
  useEffect(() => { setPick(null); setCommentDraft(''); }, [activeId]);
  useEffect(() => {
    if (!pick) return undefined;
    const onKey = (e) => { if (e.key === 'Escape') { setPick(null); setCommentDraft(''); } };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [pick]);

  const refreshTabs = useCallback(async () => {
    if (!y?.browserTabs) return;
    const sequence = ++refreshSequence.current;
    try {
      const r = await y.browserTabs(sessionId);
      if (sequence !== refreshSequence.current || !r || r.ok === false) return;
      const list = Array.isArray(r.tabs) ? r.tabs : [];
      const viewed = list.find((tab) => tab.id === r.activeId);
      setView({ tabs: list, activeId: viewed?.id || null });
      onPageTitle?.(viewed?.title || viewed?.url || '', sessionId);
    } catch { /* 无宿主时允许稍后重试 */ }
  }, [y, sessionId, onPageTitle]);

  useEffect(() => {
    const stop = y?.onBrowserTabsChanged?.((owner) => {
      if (owner === sessionId) void refreshTabs();
    });
    void refreshTabs();
    const timer = visible ? setInterval(refreshTabs, 3000) : null;
    return () => {
      stop?.();
      if (timer) clearInterval(timer);
      refreshSequence.current++;
    };
  }, [visible, refreshTabs, y, sessionId]);

  useEffect(() => {
    if (visible && focusId && focusId === activeId) {
      addrRef.current?.focus();
      setFocusId(null);
    }
  }, [activeId, focusId, visible]);

  const goto = async () => {
    const url = normalizeUrl(addr);
    if (!url) return setNote(t('请输入网址'));
    const submitted = draft;
    setAddrBusy(true);
    setNote('');
    try {
      const r = await y?.browserGoto?.(url, activeId, sessionId);
      if (!r || r.ok === false) setNote(String(r?.error || t('打开失败')));
      else {
        await refreshTabs();
        setDraft((value) => (value === submitted ? null : value));
      }
    } catch (e) {
      setNote(String(e?.message || e));
    } finally {
      setAddrBusy(false);
    }
  };

  const switchTo = async (id) => {
    if (id !== activeId) setDraft(null);
    setFocusId(null);
    setNote('');
    await y?.browserTabSwitch?.(id, sessionId);
    await refreshTabs();
  };
  const closeTab = async (e, id) => {
    e.stopPropagation();
    setDraft((value) => (value?.tabId === id ? null : value));
    setFocusId((value) => (value === id ? null : value));
    await y?.browserTabClose?.(id, sessionId);
    await refreshTabs();
  };

  const openBlank = async () => {
    setNote('');
    try {
      const r = await y?.browserTabOpen?.('', sessionId);
      if (!r || r.ok === false) {
        setNote(String(r?.error || t('新标签打开失败')));
        return;
      }
      setDraft(null);
      setFocusId(r.id);
      await refreshTabs();
    } catch (e) { setNote(String(e?.message || e)); }
  };

  // 0.33.4：刷新不再要求 tab.url 非空（加载失败的页面 url 是空的，以前点了没反应）——主进程按
  // 当前网址 / 最近要打开的网址重试；Shift+点击 = 强制刷新（忽略缓存）
  const reloadPage = async (e) => {
    if (!current) return;
    setNote('');
    try {
      const r = await y?.browserTabReload?.(current.id, sessionId, { hard: e?.shiftKey === true });
      if (!r || r.ok === false) setNote(String(r?.error || t('重新加载失败')));
      await refreshTabs();
    } catch (err) { setNote(String(err?.message || err)); }
  };
  const navPage = async (dir) => {
    if (!current) return;
    setNote('');
    try {
      const r = await y?.browserTabNav?.(current.id, dir, sessionId);
      if (r && r.ok === false && dir !== 'stop') setNote(String(r.error || ''));
      await refreshTabs();
    } catch (err) { setNote(String(err?.message || err)); }
  };

  const openExternal = async () => {
    const url = current?.url || normalizeUrl(addr);
    if (!url) return setNote(t('没有可打开的网址'));
    setNote('');
    try {
      const r = await y?.browserOpenExternal?.(url);
      if (!r || r.ok === false) setNote(String(r?.error || t('打开失败')));
    } catch (e) { setNote(String(e?.message || e)); }
  };

  const startPick = async () => {
    if (!current) return setNote(t('先打开一个网页'));
    setPickBusy(true);
    setNote(t('在页面上点一下要改的元素…'));
    try {
      const r = await y?.browserPick?.(sessionId);
      if (!r || r.ok === false) {
        if (!r?.cancelled) setNote(String(r?.error || t('没有选中元素')));
        return;
      }
      setCommentDraft('');
      setPick(r);
    } catch (e) {
      setNote(String(e?.message || e));
    } finally {
      setPickBusy(false);
      setNote('');
    }
  };

  const sendPick = async () => {
    const text = commentDraft.trim();
    if (!pick || !text || !onComment) return;
    const msg = [
      `[点评] 页面：${pick.url}`,
      `元素：${pick.selector}（<${pick.tag}>）`,
      pick.text ? `元素文字：「${pick.text}」` : '',
      `位置截图：${pick.shotPath}（已作为附件发给你）`,
      `修改要求：${text}`,
      '只改这个元素对应的代码；改完请刷新页面并截图确认。'
    ].filter(Boolean).join('\n');
    try {
      // 不立刻发送：先攒到主输入框上方，和正文/其它点评一起发。
      const pending = onComment({ text: msg, label: `${pick.tag} · ${pick.selector}`, previews: [{ path: pick.shotPath, name: pick.shotName, size: pick.shotSize }] });
      if (pending?.catch) pending.catch(() => {});
      setPick(null);
      setCommentDraft('');
    } catch (e) {
      setNote(String(e?.message || e));
    }
  };

  if (!visible) return null;

  // 0.43.0：两条右栏并排时，原生网页画面同一时刻只能挂在其中一栏（主进程只有一个「当前画面会话」）。
  // 不是当前归属的那一栏显示占位 + 一键切换，而不是一块看着像「网页没了」的空白。
  const takeOverPanel = () => { void Promise.resolve(onClaimPanel?.()).catch(() => {}); };

  return (
    <div className="flex flex-col min-h-0 h-full">
      {/* 浏览器自己的标签条（与右栏的 tab 条是两层：这一层是"网页"） */}
      <div className="fc-tab-scroll shrink-0 flex items-center gap-1 px-2 h-8 border-b border-edge/60 overflow-x-auto">
        {tabs.map((tab) => (
          <span key={tab.id}
            onClick={() => switchTo(tab.id)}
            title={tab.url || ''}
            className={`fc-browser-tab group inline-flex items-center gap-1 max-w-[180px] shrink-0 rounded px-2 py-0.5 text-[11px] cursor-pointer ${
              tab.id === activeId ? 'bg-gold/15 text-goldSoft' : 'text-mute/70 hover:bg-lift/[0.06]'}`}>
            <span className="truncate">{tab.title || tab.url || t('新标签')}</span>
            <button onClick={(e) => closeTab(e, tab.id)} title={t('关闭这个网页')}
              className="opacity-0 group-hover:opacity-100 transition-opacity duration-150 text-mute/60 hover:text-red-400">✕</button>
          </span>
        ))}
        {tabs.length === 0 && <span className="text-[11px] text-mute/40">{t('还没有网页')}</span>}
        <button onClick={openBlank} title={t('新标签页（开一个空白页，在上面地址栏输入网址）')}
          data-browser-new-tab
          className="fc-btn-press shrink-0 ml-1 rounded px-1.5 py-0.5 text-[13px] leading-none text-mute/70 hover:bg-lift/[0.06] hover:text-goldSoft">＋</button>
      </div>

      {/* 地址栏：用户自己输网址的地方。
          0.32.1：去掉了右边的 "Open" 按钮——回车就是打开，按钮和回车重复，
          而且它挤占了地址栏宽度（用户反馈"这个 Open 是啥意思"）。
          0.32.4：右边换成「在默认浏览器打开」（用户点名的 ZCode 同款）——
          扫码登录时如果站点非要跳外部浏览器，用户可以主动在这里打开，而不是页面自己跑出去。 */}
      <div className="shrink-0 flex items-center gap-1.5 px-2 h-9 border-b border-edge/60">
        {/* 0.33.4：和 Edge 一样的 ← → ↻（加载中变 ✕ 停止）；页面里 Alt+← / Alt+→ / F5 也能用 */}
        <button onClick={() => { void navPage('back'); }} disabled={!current?.canGoBack} title={t('后退（Alt+←）')}
          data-browser-back aria-label={t('后退')}
          className="shrink-0 h-6 w-6 inline-flex items-center justify-center rounded text-mute/70 hover:bg-lift/[0.06] hover:text-goldSoft disabled:opacity-30 disabled:hover:bg-transparent disabled:hover:text-mute/70">
          <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="M19 12H5M11 18l-6-6 6-6" /></svg>
        </button>
        <button onClick={() => { void navPage('forward'); }} disabled={!current?.canGoForward} title={t('前进（Alt+→）')}
          data-browser-forward aria-label={t('前进')}
          className="shrink-0 h-6 w-6 inline-flex items-center justify-center rounded text-mute/70 hover:bg-lift/[0.06] hover:text-goldSoft disabled:opacity-30 disabled:hover:bg-transparent disabled:hover:text-mute/70">
          <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="M5 12h14M13 6l6 6-6 6" /></svg>
        </button>
        {current?.loading ? (
          <button onClick={() => { void navPage('stop'); }} title={t('停止加载')}
            data-browser-stop aria-label={t('停止加载')}
            className="shrink-0 h-6 w-6 inline-flex items-center justify-center rounded text-mute/70 hover:bg-lift/[0.06] hover:text-goldSoft">
            <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" aria-hidden="true"><path d="M6 6l12 12M18 6L6 18" /></svg>
          </button>
        ) : (
          <button onClick={(e) => { void reloadPage(e); }} disabled={!current} title={t('刷新（F5；Shift+点击强制刷新）')}
            data-browser-reload aria-label={t('刷新')}
            className="shrink-0 h-6 w-6 inline-flex items-center justify-center rounded text-mute/70 hover:bg-lift/[0.06] hover:text-goldSoft disabled:opacity-30">
            <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="M20 11a8 8 0 1 0-2.3 5.7" /><path d="M20 4v7h-7" /></svg>
          </button>
        )}
        <input
          ref={addrRef}
          data-browser-address
          value={addr}
          onChange={(e) => setDraft({ tabId: activeId, text: e.target.value })}
          onKeyDown={(e) => {
            if (e.nativeEvent.isComposing) return;
            if (e.key === 'Escape') { e.preventDefault(); setDraft(null); }
            if (e.key === 'Enter') { e.preventDefault(); void goto(); }
          }}
          placeholder={t('输入网址后回车（例如 xiaohongshu.com）')}
          spellCheck={false}
          className="flex-1 min-w-0 rounded bg-lift/[0.06] px-2 py-1 text-[12px] text-ink/90 outline-none focus:ring-1 focus:ring-gold/40" />
        {/* 只在输入了东西时给一个极简的"去"提示（回车即可，不需要按钮） */}
        {addrBusy && <span className="shrink-0 text-[11px] text-mute/60">{t('打开中…')}</span>}
        {/* 0.33.4：这个标签用的存储——长期保留（登录态写盘，重启还在）还是无痕（关掉就没） */}
        {current && (
          <span data-browser-mode={current.persistent ? 'persistent' : 'oneshot'}
            title={current.persistent ? t('长期保留：登录状态会保存，重启 FinalCheck 后仍在') : t('无痕：登录状态只在本次会话有效，关掉就没了')}
            className={`shrink-0 rounded px-1.5 py-0.5 text-[10px] leading-none ${current.persistent ? 'bg-jade/10 text-jade/90' : 'bg-lift/[0.06] text-mute/70'}`}>
            {current.persistent ? t('长期保留') : t('无痕')}
          </span>
        )}
        {onComment ? (
          <button onClick={() => { void startPick(); }} disabled={!current || pickBusy || !!pick}
            data-browser-comment
            title={t('点评：在页面上点一下要改的元素，只改这一处')}
            className="shrink-0 rounded px-1.5 py-0.5 text-[11px] leading-none text-mute/80 hover:bg-lift/[0.06] hover:text-goldSoft disabled:opacity-40">
            {pickBusy ? t('选元素…') : t('点评')}
          </button>
        ) : null}
        <button onClick={() => { void openExternal(); }} title={t('在系统浏览器打开（当前网页）')}
          aria-label={t('在系统浏览器打开')}
          data-browser-external
          className="fc-btn-press shrink-0 rounded px-1.5 py-0.5 text-[13px] leading-none text-mute/60 hover:bg-lift/[0.06] hover:text-goldSoft">⧉</button>
      </div>

      {/* 这一块是浏览器画面的位置：主进程按它的 rect 画 WebContentsView。
          背景用语义色 bg-base（不是 white-alpha：浅色主题下白叠白会看不见边界）。 */}
      <div ref={boxRef} data-browser-box className="flex-1 min-h-0 relative bg-base">
        {!isPanelOwner ? (
          <div data-testid="browser-panel-not-owner"
            className="absolute inset-0 z-30 flex flex-col items-center justify-center gap-2.5 bg-base px-5 text-center">
            <div className="text-[12px] leading-relaxed text-mute/60">
              {t('网页画面正显示在另一栏（同一时刻只显示一栏的网页）')}
            </div>
            <button type="button" data-testid="browser-panel-claim" onClick={takeOverPanel}
              className="rounded-lg border border-gold/40 px-3 py-1 text-[11.5px] text-goldSoft hover:bg-gold/15 transition-colors">
              {t('把网页画面切到这一栏')}
            </button>
          </div>
        ) : null}
        {tabs.length === 0 && (
          <div className="absolute inset-0 flex items-center justify-center text-[12px] text-mute/40">
            {t('在上面输入网址，或让 AI 打开一个网页')}
          </div>
        )}
        {pick ? (
          <div className="absolute inset-0 z-20 overflow-hidden" data-testid="browser-pick-frozen">
            <img src={pick.image} alt="" draggable={false} className="absolute inset-0 h-full w-full select-none" />
            {/* 选区外压暗：四块遮罩围出洞（不用 box-shadow 9999px 巨幅扩散——会让 GPU 光栅化上万像素图层、大窗口下整窗黑屏） */}
            {(() => {
              const vw = Math.max(1, pick.viewport.width);
              const vh = Math.max(1, pick.viewport.height);
              const L = `${Math.max(0, Math.min(100, (pick.rect.x / vw) * 100))}%`;
              const T = `${Math.max(0, Math.min(100, (pick.rect.y / vh) * 100))}%`;
              const W = `${Math.max(0, Math.min(100, (pick.rect.width / vw) * 100))}%`;
              const H = `${Math.max(0, Math.min(100, (pick.rect.height / vh) * 100))}%`;
              return (
                <>
                  <div aria-hidden="true" className="pointer-events-none absolute bg-black/[0.22]" style={{ left: 0, top: 0, right: 0, height: T }} />
                  <div aria-hidden="true" className="pointer-events-none absolute bg-black/[0.22]" style={{ left: 0, top: `calc(${T} + ${H})`, right: 0, bottom: 0 }} />
                  <div aria-hidden="true" className="pointer-events-none absolute bg-black/[0.22]" style={{ left: 0, top: T, width: L, height: H }} />
                  <div aria-hidden="true" className="pointer-events-none absolute bg-black/[0.22]" style={{ left: `calc(${L} + ${W})`, top: T, right: 0, height: H }} />
                </>
              );
            })()}
            <div data-testid="browser-pick-box"
              className="pointer-events-none absolute border-2 border-gold bg-gold/15"
              style={{
                left: `${(pick.rect.x / Math.max(1, pick.viewport.width)) * 100}%`,
                top: `${(pick.rect.y / Math.max(1, pick.viewport.height)) * 100}%`,
                width: `${(pick.rect.width / Math.max(1, pick.viewport.width)) * 100}%`,
                height: `${(pick.rect.height / Math.max(1, pick.viewport.height)) * 100}%`
              }} />
            <div className="pointer-events-none absolute left-2 top-2 max-w-[70%] truncate rounded bg-black/70 px-2 py-1 font-mono text-[10px] text-[#fff]">
              {pick.selector}
            </div>
            <div data-testid="browser-pick-composer"
              className="glass-pop fc-pop-enter absolute left-3 right-3 bottom-3 rounded-2xl p-2.5" style={{ zIndex: 31 }}>
              <div className="mb-1.5 flex items-center justify-between text-[11px] text-mute">
                <span className="truncate">{t('告诉 AI 要改这个元素什么')}</span>
                <button onClick={() => { setPick(null); setCommentDraft(''); }} title={t('取消')}
                  className="rounded px-1 text-mute/60 hover:text-ink">✕</button>
              </div>
              <textarea
                data-testid="browser-pick-input"
                autoFocus
                rows={2}
                value={commentDraft}
                onChange={(e) => setCommentDraft(e.target.value)}
                onKeyDown={(e) => {
                  if (e.nativeEvent.isComposing) return;
                  if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) { e.preventDefault(); void sendPick(); }
                }}
                placeholder={t('例如：这个按钮颜色不对，改成品牌金 / 这段文案太长了，缩短到一行')}
                className="w-full resize-none rounded-lg bg-lift/[0.06] px-2 py-1.5 text-[12px] text-ink/90 outline-none focus:ring-1 focus:ring-gold/40"
              />
              <div className="mt-1.5 flex items-center justify-between">
                <span className="text-[10px] text-mute/50">Ctrl+Enter · {t('Esc 取消')}</span>
                <div className="flex items-center gap-2">
                  <button onClick={() => { setPick(null); setCommentDraft(''); }}
                    className="rounded-lg px-2.5 py-1 text-[11px] text-mute hover:bg-lift/[0.06] hover:text-ink">{t('取消')}</button>
                  <button data-testid="browser-pick-send" disabled={!commentDraft.trim()} onClick={() => void sendPick()}
                    className="rounded-lg bg-gold px-3 py-1 text-[11px] font-medium text-black disabled:opacity-40">{t('加入对话')}</button>
                </div>
              </div>
            </div>
          </div>
        ) : null}
      </div>
      {note && <div className="shrink-0 px-3 py-1 text-[11px] text-red-400/90">{note}</div>}
    </div>
  );
}
