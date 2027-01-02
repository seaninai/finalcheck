// 0.32.0：内嵌浏览器的宿主（WebContentsView 池，挂在主窗口的 contentView 上）。
//
// 为什么要有这个（用户两次实机截图 + 我的 PoC 实测）：
//   · 0.31.x 的自带浏览器是 `offscreen: true` + `show: false` 的隐藏 BrowserWindow ——
//     页面确实加载了，但**从不渲染到屏幕**，用户看到的是一个写着「No content under offscreen mode」
//     的白框，AI 还让他去扫一个根本看不见的二维码。
//   · 只能开一个页面（window.open 返回 false，页面数恒为 1）。
//
// 这个模块只做「把 webContents 变成主窗口里的一块可见画面」这件事，页面语义（快照/点击/ref）
// 仍然全部留在 browser-use.mjs —— 它把 webContents 交给这里托管，两者各管一半。
//
// PoC 已验证（2026-11-23，Electron 33.4.11）：
//   ① 按 rect 显示而非铺满整窗 ② 多 view + setVisible 切换 ③ capturePage 可取图
//   ④ setWindowOpenHandler 能抓到 url ⑤ 摘下来 webContents 仍存活、重挂不丢状态
//   ⑥ 窗口缩放**不会**自动跟随 → 必须由渲染层上报 rect（这就是 railRect 通道的由来）
import { WebContentsView } from 'electron';
import { attachAttentionInput } from './attention.mjs';
import { appendFileSync, existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { hardenSession } from './browser-hardening.mjs';
import { applyEdgeIdentityToSession, applyBaseIdentityToContents, applyEdgeIdentityToContents, identityForUrl } from './browser-fingerprint.mjs';
import { emptyState, openTab, switchTab, closeTab, patchTab, tabById, classifyWindowOpen, isNavigationAbortedError, isAuthSensitiveUrl, isGoogleAuthUrl, MAX_TABS } from './browser-tabs.mjs';
export { isNavigationAbortedError, isAuthSensitiveUrl, isGoogleAuthUrl };

const AUTH_PRELOAD_PATH = path.join(path.dirname(fileURLToPath(import.meta.url)), '../preload/browser-auth.cjs');

let windowOwner = null;
let hosts = new Map();
let notifyTabs = null;
let nextId = 0;
// 0.37.1：有没有全屏 DOM 遮罩打开（图片大图 / 重命名 / 确认 / 恢复文件）。
// 原生 WebContentsView 永远画在渲染层上面，DOM 遮罩盖不住它 —— 遮罩期间所有宿主一律隐藏。
// 只改这个标志再重算可见性：每个宿主「本来想不想显示」（host.visible）保留着，遮罩关掉后按原样恢复
// （用户把右栏收起时，不能因为关了个弹窗又把浏览器弹出来）。
let overlayOpen = false;

export function ensureHost(mainWin, onTabsChanged = null) {
  if (!mainWin || mainWin.isDestroyed?.()) return null;
  if (windowOwner !== mainWin) {
    disposeHost();
    windowOwner = mainWin;
    mainWin.on('resize', () => {
      if (windowOwner === mainWin) for (const host of hosts.values()) host.resize();
    });
    mainWin.on('closed', () => { if (windowOwner === mainWin) disposeHost(); });
  }
  notifyTabs = onTabsChanged;
  return hostForSession(null);
}

export function hostForSession(sessionId) {
  if (!windowOwner || windowOwner.isDestroyed?.()) return null;
  const key = sessionId == null ? null : String(sessionId);
  if (!hosts.has(key)) {
    hosts.set(key, createBrowserHost(windowOwner, {
      isManaged: () => Boolean(notifyTabs),
      onChange: () => notifyTabs?.(key)
    }));
  }
  return hosts.get(key);
}

export function disposeSession(sessionId) {
  const key = sessionId == null ? null : String(sessionId);
  hosts.get(key)?.dispose();
  hosts.delete(key);
}

export function clearAllTabs() {
  for (const host of hosts.values()) host.clearTabs();
}

/** 隐藏除 exceptSessionId 外的所有原生浏览器宿主（未传或传 null 时全藏），防止旧会话视图浮在其它页面上方 */
export function hideAllHosts(exceptSessionId = undefined) {
  const keep = exceptSessionId === undefined ? undefined : (exceptSessionId == null ? null : String(exceptSessionId));
  for (const [key, host] of hosts) {
    if (keep !== undefined && key === keep) continue;
    host.setVisible(false);
  }
}

/**
 * 0.37.1：全屏 DOM 遮罩开关。打开时把内嵌浏览器全部藏起来（原生视图盖在渲染层上面，遮罩挡不住它）；
 * 关闭时按各宿主原来的「想不想显示」恢复。幂等：标志没变也重算一次（代价只是一次可见性比较）。
 */
export function setOverlayAll(open) {
  overlayOpen = open === true;
  for (const host of hosts.values()) host.resize();
  return { ok: true, overlay: overlayOpen };
}

export function isOverlayOpen() { return overlayOpen; }

export function disposeHost() {
  const previous = hosts;
  hosts = new Map();
  windowOwner = null;
  notifyTabs = null;
  for (const host of previous.values()) host.dispose();
}

// 0.35.3：界面缩放下 CSS 像素 → DIP（纯函数放独立模块，测试不必加载 electron）
export { cssRectToDip } from './rail-rect.mjs';

const NO_HOST = { ok: false, error: '宿主未就绪' };
const defaultSetRect = (rect) => hostForSession(null)?.setRect(rect) || NO_HOST;
const defaultSetVisible = (visible) => hostForSession(null)?.setVisible(visible) || NO_HOST;
const defaultNewTab = (options) => hostForSession(null)?.newTab(options) || Promise.resolve(NO_HOST);
const defaultActivateTab = (id) => hostForSession(null)?.activateTab(id) || NO_HOST;
const defaultCloseTabById = (id) => hostForSession(null)?.closeTabById(id) || NO_HOST;
const defaultContentsOf = (id) => hostForSession(null)?.contentsOf(id) || null;
const defaultRevealTab = (id, rect) => hostForSession(null)?.revealTab(id, rect) || NO_HOST;
const defaultHostInfo = () => hostForSession(null)?.hostInfo() || {
  attached: false, tabs: [], activeId: null, rect: null, visible: false, showing: []
};
const defaultGetState = () => hostForSession(null)?.getState() || emptyState();
const defaultNavigateTab = (id, url, options) => hostForSession(null)?.navigateTab(id, url, options) || Promise.resolve(NO_HOST);
export const activeContents = () => defaultContentsOf();
export {
  defaultSetRect as setRect,
  defaultSetVisible as setVisible,
  defaultNewTab as newTab,
  defaultActivateTab as activateTab,
  defaultCloseTabById as closeTabById,
  defaultContentsOf as contentsOf,
  defaultRevealTab as revealTab,
  defaultHostInfo as hostInfo,
  defaultGetState as getState,
  defaultNavigateTab as navigateTab,
  MAX_TABS
};

/**
 * 0.32.4：让网页**横向完整显示**在给定宽度里。
 *
 * 用户实测（截图：i.chaoxing.com 的个人空间在 620px 右栏里右侧被切掉）：
 * 「这个边框的宽和窄都要限制，一定要把完整页面横向显示出来」。
 *
 * 做法不是继续加宽右栏（窗口就那么宽，加到 1280 就没对话区了），而是：
 *   页面按自己的设计宽度排版（不重排成手机版）→ 再用缩放把它整体压进右栏宽度。
 * 这就是桌面浏览器「缩小到适合宽度」的同一套语义。
 *
 * 为什么这不是 hack：browser_use 的所有交互都走 **DOM 快照 + ref + elementFromPoint**（CSS 像素），
 * 不依赖屏幕坐标，所以 zoomFactor 不会让点击错位。cu（桌面操作）不碰这个 view。
 *
 * @param {number} railWidth 右栏内容区宽度（CSS px）
 */
export const MIN_READABLE_ZOOM = 0.5; // 再小就看不清了（用户宁可横向滚动/拖宽右栏）
export const DESIGN_WIDTH = 1180;    // 常见桌面网页的设计宽度（1280 窗口减去滚动条/边距）

export function zoomForWidth(railWidth, designWidth = DESIGN_WIDTH) {
  const w = Number(railWidth) || 0;
  if (w <= 0) return 1;
  if (w >= designWidth) return 1;                    // 够宽就不缩
  const z = w / designWidth;
  return Math.max(MIN_READABLE_ZOOM, Math.min(1, Number(z.toFixed(3))));
}

function createBrowserHost(win, { onChange, isManaged }) {
  const host = { win, views: new Map(), state: emptyState(), rect: null, visible: false };
  let disposed = false;

  function updateState(state) {
    if (state === host.state) return;
    host.state = state;
    try { onChange(); } catch { /* 发送窗口已关闭 */ }
  }

  function removeView(entry) {
    try { clearTimeout(entry.relayoutTimer); entry.relayoutTimer = null; } catch { /* */ }
    try { entry.view.setVisible(false); } catch { /* 已销毁 */ }
    try { win.contentView.removeChildView(entry.view); } catch { /* 窗口已关 */ }
    try { entry.wc.close(); } catch { /* 已销毁 */ }
  }

  function clearTabs() {
    const entries = [...host.views.values()];
    host.views.clear();
    host.visible = false;
    host.rect = null;
    updateState(emptyState());
    for (const entry of entries) removeView(entry);
    return { ok: true };
  }

  function hostInfo() {
    // 每个 view 的实测状态（诊断"画了但看不见"用）。
    // ⚠️ WebContentsView 没有 getVisible()（实测返回 undefined），所以「当前是否真的显示在我方」
    // 只能靠宿主自己记账（entry.showing），不能靠 bounds 推断——bounds 是"上次设过的位置"，
    // 折叠/切走后它仍然非零，用它判断会得出"还在显示"的错误结论。
    const views = [];
    const showing = [];
    for (const [id, entry] of host.views) {
      let b = null;
      try { b = entry.view.getBounds?.() || null; } catch { b = null; }
      if (entry.showing) showing.push(id);
      views.push({ id, bounds: b, showing: Boolean(entry.showing), zoom: entry.zoom ?? 1, url: entry.url || '' });
    }
    return {
      attached: true,
      tabs: host.state.tabs.map((t) => {
        const entry = host.views.get(t.id);
        return {
          ...t,
          label: t.title || t.url,
          // 0.33.4：前进后退 / 加载中 / 存储模式（界面工具条用）
          ...navInfo(entry),
          loading: Boolean(entry?.loading),
          persistent: String(entry?.partition || '').startsWith('persist:')
        };
      }),
      activeId: host.state.activeId,
      rect: host.rect,
      // 0.37.1：wantVisible = 面板本来想不想显示；visible = 现在是不是真的显示（遮罩期间为假）
      visible: Boolean(host.visible) && !overlayOpen,
      wantVisible: Boolean(host.visible),
      overlay: overlayOpen,
      showing,                                  // 真正处于"已显示"状态的标签 id（0 个或 1 个）
      winContent: (() => { try { return host.win.getContentBounds(); } catch { return null; } })(),
      views
    };
  }

  function getState() { return host.state; }

  /** 渲染层上报的内容区 rect（DIP）。只认整数并且宽高为正，否则视为「还不知道」。 */
  function setRect(rect) {
    if (disposed) return NO_HOST;
    const r = normalizeRect(rect);
    if (!r) {
      host.rect = null;
      // 尺寸不可用 → 立刻藏起来，避免上一帧的画面停在错位处
      hideAll();
      return { ok: false, error: 'rect 无效' };
    }
    host.rect = r;
    applyAllBounds();
    return { ok: true, rect: r };
  }

  /** 右栏显示/隐藏这个浏览器面板。隐藏时不销毁 webContents（切 tab 再回来页面还在）。 */
  function setVisible(visible) {
    if (disposed) return NO_HOST;
    host.visible = visible === true;
    if (!host.visible) { hideAll(); return { ok: true, visible: false }; }
    applyAllBounds();
    return { ok: true, visible: true };
  }

  /**
   * 新开一个网页标签。partition 由调用方按现有策略解析（无痕/持久语义不变）。
   * @param {{url?:string, partition?:string, openerId?:string|null, background?:boolean}} opts
   */
  async function newTab({ url = '', partition, openerId = null, background = false } = {}) {
    if (disposed) return NO_HOST;
    const id = `bt-${++nextId}`;
    const previous = host.state;
    const res = openTab(previous, { id, url, openerId });
    if (!res.ok) return { ok: false, error: res.error };
    let entry;
    try {
      const view = new WebContentsView({
        webPreferences: {
          contextIsolation: true,
          nodeIntegration: false,
          sandbox: true,
          backgroundThrottling: false,
          // 0.33.5：启用内置 PDF 查看器 → navigator.plugins 和真 Edge 一样有 PDF 条目（空列表是典型的机器人特征）
          plugins: true,
          // Google 登录页沙箱预加载脚本（零 IPC，普通页面直接短路）
          ...(existsSync(AUTH_PRELOAD_PATH) ? { preload: AUTH_PRELOAD_PATH } : {}),
          ...(partition ? { partition } : {})
        }
      });
      // 0.32.6：zoom 初值必须是 null（不是 1/undefined）——否则首帧会白设一次 zoomFactor
      // 0.32.7：权限默认拒绝（Electron 不设处理函数就自动批准摄像头/麦克风/定位等一切请求）
      hardenSession(view.webContents.session);
      // 0.33.5：UA / Accept-Language 对齐 Edge（会话级，去掉 Electron / FinalCheck 字样）
      applyEdgeIdentityToSession(view.webContents.session);
      entry = { id, view, wc: view.webContents, url: '', title: '', showing: false, navigation: 0, zoom: null,
        // 0.33.4：partition 记下来（界面显示「长期保留 / 无痕」）；requested = 最近一次要打开的网址（加载失败时刷新用它重试）
        partition: String(partition || ''), requested: String(url || ''), loading: false,
        // 按需挂载调试器：纯人工新建/浏览标签默认不附着 CDP，AI 借用 wc（contentsOf / touchTab）时再启用
        aiAttached: false, cdpIdentityApplied: false, uaMode: null, aiUntil: 0, frozen: false };
      view.setVisible(false);
      win.contentView.addChildView(view);
    } catch (error) {
      if (entry) removeView(entry);
      return { ok: false, error: `创建视图失败：${error?.message || error}` };
    }

    const { wc } = entry;
    attachAttentionInput(win, wc, () => entry.showing);
    host.views.set(id, entry);
    // window.open / target=_blank → 变成新标签（PoC 已验证 handler 能抓到 url）
    //
    // ⚠️ 0.32.4 P0（用户实测：「一扫二维码登录，就跳转到我外面的浏览器了」）：
    // index.mjs 有一个全局 app.on('web-contents-created') 守卫，它把**任何**新 webContents 的
    // window.open 和 will-navigate 都交给系统浏览器（shell.openExternal）。内嵌浏览器的 view
    // 也在它管辖范围内，于是扫码后跳登录成功页就被扔到外部浏览器了。
    // 这里在创建后**立刻夺回控制权**：重设 window.open handler + 摘掉那个 will-navigate 监听。
    // 内嵌浏览器的语义必须是「一切留在自己里面」；要开外部浏览器只能由用户点右栏的按钮。
    wc.setWindowOpenHandler(({ url: target }) => {
      const verdict = classifyWindowOpen(target);
      if (verdict.open && host.views.has(id)) {
        void newTab({ url: verdict.url, partition, openerId: id });
      }
      return { action: 'deny' };
    });
    try { wc.__fcEmbeddedBrowser = true; } catch { /* 只读对象：忽略 */ }
    // 摘掉 index.mjs 注册的那个 will-navigate（它会把页面内导航推给系统浏览器）
    try {
      const guard = wc.__fcNavGuard;
      if (typeof guard === 'function') wc.removeListener('will-navigate', guard);
      wc.__fcNavGuard = null;
    } catch { /* 拿不到就靠下面的兜底 */ }
    // 兜底：即便旧的 will-navigate 还在（时序差异），这里也保证页面内主帧导航不被 push 出去。
    // 只拦「跳到系统浏览器」这一件事；页面自己正常跳转要放行（否则扫码后到不了成功页）。
    wc.on('will-navigate', (event, targetUrl) => {
      try {
        const u = new URL(String(targetUrl || ''));
        if (isAuthSensitiveUrl(u.href)) detachDebuggerForAuth(entry);
        syncBaseIdentityForUrl(entry, u.href);
        if (u.protocol === 'http:' || u.protocol === 'https:' || u.protocol === 'file:') {
          entry.navigation++;
          return;
        }
      } catch { /* 非法 URL：交给默认处理 */ }
      event.preventDefault();
    });
    // 服务端 302/OAuth 重定向走 will-redirect（不触发 will-navigate），同步推进导航计数；命中登录页即摘除调试器
    wc.on('will-redirect', (_event, targetUrl) => {
      try {
        const u = new URL(String(targetUrl || ''));
        if (u.protocol === 'http:' || u.protocol === 'https:' || u.protocol === 'file:') {
          entry.navigation++;
          if (isAuthSensitiveUrl(u.href)) detachDebuggerForAuth(entry);
        }
      } catch { /* 非法 URL：忽略 */ }
    });

    const patchPage = (patch) => {
      if (!host.views.has(id)) return;
      Object.assign(entry, patch);
      const current = tabById(host.state, id);
      if (Object.entries(patch).some(([key, value]) => current[key] !== value)) {
        updateState(patchTab(host.state, id, patch).state);
      }
    };
    // 0.33.4：加载状态 / 前进后退可用性要实时推给右栏（刷新按钮变「停止」、← → 置灰）
    const pushNav = () => { if (host.views.has(id)) { try { onChange(); } catch { /* 窗口已关 */ } } };
    // 0.33.6：页面有了文档才能发视口覆盖（实测：首次加载前发 Emulation.setDeviceMetricsOverride 会把整个进程搞崩）；
    // 每次 dom-ready 重新对一次（跨导航保险）
    wc.on('dom-ready', () => { entry.docReady = true; entry.viewportKey = null; syncHiddenViewport(entry, entry.showing); });
    wc.on('did-start-loading', () => { entry.loading = true; pushNav(); });
    wc.on('did-stop-loading', () => { entry.loading = false; pushNav(); });
    wc.on('did-fail-load', (_e, code, _desc, failedUrl, isMainFrame) => {
      // 主帧加载失败（断网 / 被墙 / 超时）：地址栏保留失败的网址，刷新能重试；-3 是被新导航打断，不算
      if (isMainFrame && code !== -3 && failedUrl) { entry.requested = String(failedUrl); patchPage({ url: String(failedUrl) }); }
    });
    // 0.33.4：页面里按 F5 / Ctrl+R 刷新、Ctrl+Shift+R / Ctrl+F5 强制刷新、Alt+← / Alt+→ 后退前进（和 Edge 一样）
    wc.on('before-input-event', (event, input) => {
      if (input.type !== 'keyDown') return;
      const key = String(input.key || '');
      const ctrl = input.control || input.meta;
      let act = null;
      if (key === 'F5') act = ctrl || input.shift ? 'hard-reload' : 'reload';
      else if (ctrl && !input.alt && (key === 'r' || key === 'R')) act = input.shift ? 'hard-reload' : 'reload';
      else if (input.alt && !ctrl && key === 'ArrowLeft') act = 'back';
      else if (input.alt && !ctrl && key === 'ArrowRight') act = 'forward';
      else if (key === 'BrowserBack') act = 'back';
      else if (key === 'BrowserForward') act = 'forward';
      if (!act) return;
      event.preventDefault();
      if (act === 'reload' || act === 'hard-reload') reloadTab(id, { hard: act === 'hard-reload' });
      else navHistory(id, act);
    });
    wc.on('page-title-updated', (_e, title) => patchPage({ title: String(title || '') }));
    wc.on('did-navigate', (_e, navUrl) => {
      const nextUrl = String(navUrl || '');
      if (isAuthSensitiveUrl(nextUrl)) detachDebuggerForAuth(entry);
      syncBaseIdentityForUrl(entry, nextUrl);
      patchPage({ url: nextUrl });
    });
    wc.on('did-navigate-in-page', (_e, navUrl, isMainFrame) => {
      if (isMainFrame) patchPage({ url: String(navUrl || '') });
    });

    updateState(background && previous.activeId ? { ...res.state, activeId: previous.activeId } : res.state);
    applyAllBounds();
    // 0.33.5：先设无调试器 UA 基线；Client Hints（Sec-CH-UA / navigator.userAgentData）的 CDP 覆盖
    // 仅在 AI 托管且非身份认证页时才在首个请求前挂载，纯人工浏览与登录页保持零 debugger 附着
    syncBaseIdentityForUrl(entry, url);
    if (wc.debugger && entry.aiAttached && !isAuthSensitiveUrl(url)) await applyEdgeIdentityToContents(wc);
    if (url) {
      const initialNavigation = ++entry.navigation;
      try {
        await wc.loadURL(url);
      } catch (error) {
        if (!host.views.has(id)) return { ok: false, error: '标签已关闭' };
        // -3 / ERR_ABORTED 是正常重定向或新导航打断（如 OAuth / Gemini 登录跳转），不算加载失败
        if (isNavigationAbortedError(error)) {
          return { ok: true, id, tab: tabById(host.state, id), aborted: true };
        }
        // 用户可以在首个页面尚未加载完成时输入新网址或刷新。旧请求的失败不应关闭新页面。
        if (entry.navigation === initialNavigation) {
          const wasActive = host.state.activeId === id;
          closeTabById(id);
          if (wasActive && previous.activeId) activateTab(previous.activeId);
          return { ok: false, error: String(error?.message || error) };
        }
      }
    }
    if (!host.views.has(id)) return { ok: false, error: '标签已关闭' };
    return { ok: true, id, tab: tabById(host.state, id) };
  }

  /** 切活动标签（只切可见性，不销毁任何页面）。 */
  function activateTab(id) {
    if (disposed) return NO_HOST;
    const res = switchTab(host.state, id);
    if (!res.ok) return { ok: false, error: res.error };
    if (res.state.activeId !== host.state.activeId) updateState(res.state);
    applyAllBounds();
    return { ok: true, activeId: host.state.activeId };
  }

  /** 关掉一个标签（连同它的 view）。 */
  function closeTabById(id) {
    if (disposed) return NO_HOST;
    const entry = host.views.get(String(id));
    const res = closeTab(host.state, id);
    if (!res.ok) return { ok: false, error: res.error };
    host.views.delete(String(id));
    updateState(res.state);
    if (entry) removeView(entry);
    applyAllBounds();
    return { ok: true, state: host.state };
  }

  /** 给指定标签导航（工具层 navigate 会走这里，成功后活动标签就是它）。 */
  async function navigateTab(id, url, { activate = true } = {}) {
    if (disposed) return NO_HOST;
    const entry = host.views.get(String(id));
    if (!entry) return { ok: false, error: `标签不存在：${id}` };
    if (activate) activateTab(id);
    entry.navigation++;
    entry.requested = String(url || '');
    if (isAuthSensitiveUrl(url)) detachDebuggerForAuth(entry);
    syncBaseIdentityForUrl(entry, url);
    try {
      await entry.wc.loadURL(url);
      if (!host.views.has(String(id))) return { ok: false, error: '标签已关闭' };
      return { ok: true, id, url: entry.wc.getURL(), title: entry.wc.getTitle() };
    } catch (error) {
      if (!host.views.has(String(id))) return { ok: false, error: '标签已关闭' };
      // -3 / ERR_ABORTED 是正常重定向或新导航打断，不把内部取消当作红字错误报给状态栏
      if (isNavigationAbortedError(error)) {
        return {
          ok: true,
          id,
          url: entry.wc.getURL() || entry.requested || String(url || ''),
          title: entry.wc.getTitle() || '',
          aborted: true
        };
      }
      return { ok: false, error: String(error?.message || error) };
    }
  }

  // 0.33.4 用户反馈「刷新完全没反应」：加载失败的标签 tab.url 是空的（did-navigate 没触发），以前直接拒绝；
  // 现在按 当前网址 > 状态里的网址 > 最近一次要打开的网址 取目标——页面没真正加载成功就重新 loadURL，否则 reload。
  function reloadTab(id, { hard = false } = {}) {
    const tab = tabById(host.state, id);
    const entry = host.views.get(String(id));
    if (!tab || !entry) return { ok: false, error: '没有可重新加载的网页' };
    let live = '';
    try { live = entry.wc.getURL(); } catch { live = ''; }
    const target = (live && !/^(about:blank|chrome-error:)/i.test(live) ? live : '') || tab.url || entry.requested || '';
    if (!target) return { ok: false, error: '这个标签还没有打开网页' };
    entry.navigation++;
    try {
      if (live && live === target) {
        if (hard) entry.wc.reloadIgnoringCache(); else entry.wc.reload();
      } else {
        entry.requested = target;
        entry.wc.loadURL(target).catch(() => { /* 失败页由 did-fail-load 记账 */ });
      }
    } catch (error) { return { ok: false, error: String(error?.message || error) }; }
    return { ok: true, id: tab.id, url: target };
  }

  /** 0.33.4：后退 / 前进 / 停止（Electron 新版用 navigationHistory，旧版退回 wc.goBack） */
  function navInfo(entry) {
    const wc = entry?.wc;
    if (!wc) return { canGoBack: false, canGoForward: false };
    try {
      const h = wc.navigationHistory;
      if (h && typeof h.canGoBack === 'function') return { canGoBack: h.canGoBack(), canGoForward: h.canGoForward() };
      return { canGoBack: wc.canGoBack(), canGoForward: wc.canGoForward() };
    } catch { return { canGoBack: false, canGoForward: false }; }
  }
  function navHistory(id, dir) {
    const entry = host.views.get(String(id));
    if (!entry) return { ok: false, error: '标签不存在' };
    const wc = entry.wc;
    try {
      if (dir === 'stop') { wc.stop(); return { ok: true }; }
      const info = navInfo(entry);
      const h = wc.navigationHistory;
      if (dir === 'back') {
        if (!info.canGoBack) return { ok: false, error: '没有可后退的页面' };
        entry.navigation++;
        if (h && typeof h.goBack === 'function') h.goBack(); else wc.goBack();
        return { ok: true };
      }
      if (dir === 'forward') {
        if (!info.canGoForward) return { ok: false, error: '没有可前进的页面' };
        entry.navigation++;
        if (h && typeof h.goForward === 'function') h.goForward(); else wc.goForward();
        return { ok: true };
      }
    } catch (error) { return { ok: false, error: String(error?.message || error) }; }
    return { ok: false, error: `未知操作：${dir}` };
  }

  /**
   * 把缩放应用到某个 view（不可用时静默跳过，绝不因此中断导航）。
   *
   * 0.32.6 P0（卡顿第二源）：setZoomFactor 会让页面重新排版/重绘，是重活。
   * 拖动右栏时 rect 每帧都变，以前每次都无条件重设 zoom（即便算出来的值一模一样），
   * 等于每帧让整个网页 relayout 一次。现在只有值真变了才下发（同档位零成本）。
   * ⚠️ 这条 Codex 侧原本没有（它只测 zoomForWidth 的纯函数值，没测重复调用）；
   * 合并时补回，否则「拖动右栏时网页反复重排」这个卡顿源会退回去。
   */
  function applyZoom(entry, railWidth) {
    const z = zoomForWidth(railWidth);
    if (entry.zoom === z) return z;
    try { entry.wc.setZoomFactor?.(z); } catch { /* 老版本/已销毁 */ }
    entry.zoom = z;
    return z;
  }
  /**
   * 拿 webContents 给 browser-use 用：它需要在这个 wc 上跑快照/点击
   * （executeJavaScriptInIsolatedWorld）与 capturePage。宿主只借出引用，不干涉页面语义。
   */
  function contentsOf(id = null) {
    if (disposed) return null;
    const targetId = id == null ? host.state.activeId : String(id);
    if (!targetId) return null;
    const entry = host.views.get(targetId);
    if (entry) touchTab(targetId); // 0.33.9：借出 wc = AI 要用它，先解冻
    return entry?.wc || null;
  }

  /** AI 要操作时把对应标签摆到可见位置（右栏没展开时也强制可见——否则又是"看不到"）。 */
  function revealTab(id = null, rect = null) {
    if (disposed) return NO_HOST;
    if (rect) {
      const r = normalizeRect(rect);
      if (r) host.rect = r;
    }
    const targetId = id == null ? host.state.activeId : String(id);
    if (!targetId) return { ok: false, error: '没有可用标签' };
    const result = activateTab(targetId);
    if (!result.ok) return result;
    if (!isManaged()) setVisible(true);
    return { ok: true, activeId: host.state.activeId, rect: host.rect };
  }



  /* ---------------- 内部：几何 ---------------- */

  function normalizeRect(rect) {
    if (!rect || typeof rect !== 'object') return null;
    const x = Math.round(Number(rect.x));
    const y = Math.round(Number(rect.y));
    const width = Math.round(Number(rect.width));
    const height = Math.round(Number(rect.height));
    if (![x, y, width, height].every(Number.isFinite)) return null;
    if (width <= 0 || height <= 0) return null;
    return { x: Math.max(0, x), y: Math.max(0, y), width, height };
  }

  function hideAll() {
    for (const entry of host.views.values()) {
      try { entry.view.setVisible(false); } catch { /* 已销毁 */ }
      entry.showing = false;
      // 0.33.9：右栏收起 / 切到别的右栏标签走的是这里——也要进「藏着」的节奏（AI 不用就冻结），
      // 否则藏起来的网页还按「正在显示」全速跑（用户实测的 CPU 占用就是这条路）
      syncHiddenViewport(entry, false);
    }
  }

  // 主窗口内容区尺寸上限：rect 超出就会画到窗口外（Electron 不会自动裁剪）
  function clampToWindow(rect) {
    if (!host?.win || host.win.isDestroyed?.()) return rect;
    const cb = host.win.getContentBounds();
    const x = Math.max(0, Math.min(rect.x, Math.max(0, cb.width - 1)));
    const y = Math.max(0, Math.min(rect.y, Math.max(0, cb.height - 1)));
    const width = Math.max(1, Math.min(rect.width, cb.width - x));
    const height = Math.max(1, Math.min(rect.height, cb.height - y));
    return { x, y, width, height };
  }

  function applyEntryBounds(entry) {
    if (!host.rect || win.isDestroyed?.()) return;
    const r = clampToWindow(host.rect);
    // 0.32.6：同样的 rect 不重复 setBounds（拖动/轮询会高频调用它，重复设置要付重排代价）
    const key = `${r.x},${r.y},${r.width},${r.height}`;
    if (entry.boundsKey === key) return;
    entry.boundsKey = key;
    try {
      entry.view.setBounds({ x: r.x, y: r.y, width: r.width, height: r.height });
    } catch { /* 已销毁 */ }
  }

  /**
   * 让「只有活动标签可见，且贴在渲染层报上来的 rect」这件事一直成立。
   * 每次 rect / 可见性 / 活动标签 / 窗口尺寸变化都调它——幂等。
   * 0.32.6：setVisible 本身也做幂等（已经显示就不再重复置真、已经藏着就不再重复置假）。
   */
  /**
   * 0.33.6：藏着的标签（setVisible(false)）在 Chromium 里视口是 0×0 —— elementFromPoint 全落空，
   * AI 在后台标签上点按钮会报「被遮挡」（并行浏览器子代理各占一个标签，同一时间只有一个显示在右栏；
   * 右栏收起时 AI 自己的标签也一样）。实测：给藏着的视图发 CDP Emulation.setDeviceMetricsOverride
   * 就有了真实布局，Input.dispatchMouseEvent 的真实点击也能落到按钮上；显示出来时清掉覆盖，回到跟随视图尺寸。
   */
  const HIDDEN_VIEWPORT = { width: 1280, height: 800 };
  /**
   * 0.33.9 资源占用（用户实测：右栏两个标签开着动画官网，FinalCheck 占 17% CPU，关掉标签降到 8%）：
   *   原因是「看不见的标签照样全速渲染」——backgroundThrottling:false + 上面那个 1280×800 视口覆盖，
   *   后台标签被当成一个完整窗口一直重画动画。改成和 Edge 一样的规矩：
   *     · 正在显示的标签：正常渲染
   *     · 藏着、但 AI 最近 AI_ACTIVE_MS 内还在操作它：给视口、照常跑（AI 才能在后台标签上点按钮）
   *     · 藏着、也没人在用：撤掉视口覆盖（回到 0×0，不画任何东西）+ Page.setWebLifecycleState frozen
   *       （定时器、requestAnimationFrame、动画全停，CPU 接近 0）；AI 或用户一碰就解冻，无感
   */
  const AI_ACTIVE_MS = 20000;
  // 排查用：FINALCHECK_DEBUG_FREEZE=<文件路径> 时把冻结 / 解冻结果追加进去（默认不写）
  const freezeLog = (msg) => { const f = process.env.FINALCHECK_DEBUG_FREEZE; if (f) { try { appendFileSync(f, new Date().toISOString() + ' ' + msg + '\n'); } catch { /* 忽略 */ } } };
  function currentUrlOf(entry) {
    let live = '';
    try { live = entry?.wc?.getURL?.() || ''; } catch { live = ''; }
    return live || entry?.url || entry?.requested || '';
  }
  /** 仅在非重定向边界按 URL 切换 webContents 基础 UA（Google 登录链路用 Firefox，离开后恢复 Edge） */
  function syncBaseIdentityForUrl(entry, targetUrl) {
    if (!entry?.wc || entry.wc.isDestroyed?.()) return;
    const mode = isGoogleAuthUrl(targetUrl) ? 'firefox' : 'edge';
    if (entry.uaMode === mode) return;
    entry.uaMode = mode;
    applyBaseIdentityToContents(entry.wc, identityForUrl(targetUrl));
  }
  /** 导航到 Google/Microsoft/Apple 等身份认证页时安全摘除调试器（不在 will-redirect 内改 setUserAgent 以防取消 302） */
  function detachDebuggerForAuth(entry) {
    if (!entry) return;
    entry.aiAttached = false;
    entry.cdpIdentityApplied = false;
    entry.viewportKey = null;
    entry.frozen = false;
    const dbg = entry.wc?.debugger;
    if (dbg?.isAttached?.()) {
      try { dbg.detach?.(); } catch { /* 已断开 */ }
    }
  }
  /** AI 按需启用 CDP 时，若尚未下发过页面级身份覆盖则补齐一次（仅真 Electron debugger） */
  function ensureCdpIdentity(entry) {
    const dbg = entry?.wc?.debugger;
    if (!dbg || typeof dbg.on !== 'function' || entry.cdpIdentityApplied || entry.wc.isDestroyed?.()) return;
    if (isAuthSensitiveUrl(currentUrlOf(entry))) return;
    entry.cdpIdentityApplied = true;
    void applyEdgeIdentityToContents(entry.wc).then((ok) => {
      if (!ok) entry.cdpIdentityApplied = false;
    });
  }
  function aiActive(entry) { return Date.now() < (entry.aiUntil || 0); }
  function syncHiddenViewport(entry, showing) {
    if (!entry?.wc || entry.wc.isDestroyed?.()) return;
    if (isAuthSensitiveUrl(currentUrlOf(entry))) {
      detachDebuggerForAuth(entry);
      try { entry.wc.setBackgroundThrottling?.(!showing); } catch { /* 旧版本没有 */ }
      return;
    }
    // 纯人工标签未交由 AI 操控时不附着 debugger，仅靠 Chromium 原生后台节流省资源
    if (!entry.aiAttached) {
      try { entry.wc.setBackgroundThrottling?.(!showing); } catch { /* 旧版本没有 */ }
      return;
    }
    const dbg = entry.wc.debugger;
    if (!dbg || !entry.docReady) return;
    const size = host.rect?.width > 0 && host.rect?.height > 0
      ? { width: Math.round(host.rect.width), height: Math.round(host.rect.height) }
      : HIDDEN_VIEWPORT;
    const key = showing ? `shown:${size.width}x${size.height}` : aiActive(entry) ? `${size.width}x${size.height}` : 'idle';
    if (entry.viewportKey === key) return;
    entry.viewportKey = key;
    freezeLog(`tab ${entry.id ?? '?'} → ${key}`);
    try {
      if (!dbg.isAttached()) dbg.attach('1.3');
      // 0.38.3：显示时不再 clear，而是把视口显式设成「原生视图的尺寸」。
      // 真机：clear 之后页面会退回 webContents 的窗口尺寸（1280×800），右栏 619×680 里
      // 只画上半页，缩放整个窗口才刷新。显式给 619×680 后页面首帧就是完整的。
      const sent = key === 'idle'
        ? dbg.sendCommand('Emulation.clearDeviceMetricsOverride')
        : dbg.sendCommand('Emulation.setDeviceMetricsOverride', { ...size, deviceScaleFactor: 0, mobile: false });
      sent.then(() => freezeLog(`cmd ${key} ok`)).catch((e) => {
        freezeLog(`cmd ${key} fail ${e?.message || e}`);
        if (entry.viewportKey === key) entry.viewportKey = null;
      });
      const wantFrozen = key === 'idle';
      if (wantFrozen !== !!entry.frozen) {
        entry.frozen = wantFrozen;
        // 实测：Electron 里光发 frozen，页面 setInterval 照跑（rAF / 绘制停了）；
        // 再打开 Chromium 自己的后台节流（和 Edge 后台标签同一套：定时器压到 ≤1 次/秒）
        try { entry.wc.setBackgroundThrottling?.(wantFrozen); } catch { /* 旧版本没有 */ }
        dbg.sendCommand('Page.setWebLifecycleState', { state: wantFrozen ? 'frozen' : 'active' })
          .then(() => { freezeLog(wantFrozen ? 'frozen ok' : 'active ok'); })
          .catch((e) => { entry.frozen = false; freezeLog('fail ' + (e?.message || e)); });
      }
    } catch { entry.viewportKey = null; }
    scheduleIdleSweep();
  }
  /** AI 要操作这个标签：标记「正在用」并按需启用 CDP / 解冻 + 给视口（登录页保持零 debugger 附着） */
  function touchTab(id = null) {
    const targetId = id == null ? host.state.activeId : String(id);
    const entry = targetId ? host.views.get(targetId) : null;
    if (!entry) return false;
    if (isAuthSensitiveUrl(currentUrlOf(entry))) {
      detachDebuggerForAuth(entry);
      return true;
    }
    entry.aiAttached = true;
    entry.aiUntil = Date.now() + AI_ACTIVE_MS;
    ensureCdpIdentity(entry);
    syncHiddenViewport(entry, entry.showing);
    return true;
  }
  // 到点把没人用的后台标签冻上：只在有「藏着且还没冻」的标签时挂一个定时器，没有就不跑
  let idleTimer = null;
  function scheduleIdleSweep() {
    if (idleTimer || disposed) return;
    const pending = [...host.views.values()].some((e) => !e.showing && e.docReady && !e.frozen);
    if (!pending) return;
    idleTimer = setTimeout(() => {
      idleTimer = null;
      for (const entry of host.views.values()) {
        if (!entry.showing && entry.docReady && !entry.frozen && !aiActive(entry)) syncHiddenViewport(entry, false);
      }
      scheduleIdleSweep();
    }, 5000);
    idleTimer.unref?.();
  }

  function applyAllBounds() {
    const active = host.state.activeId;
    for (const [id, entry] of host.views) {
      // 0.37.1：遮罩期间一律不显示（overlayOpen 是模块级的；DOM 遮罩盖不住原生视图，只能把它藏起来）
      const shouldShow = host.visible && !overlayOpen && Boolean(host.rect) && id === active;
      try {
        if (shouldShow) {
          const justShown = !entry.showing;
          // 0.38.3：隐藏状态下 setBounds 不会让 webContents 重排——页面会停在隐藏时的旧视口。
          // 真机：第一次打开右栏浏览器只画上半页，缩小/放大整个窗口才刷新（用户截图）。
          // 先按最终 rect 摆好（隐藏状态不会闪），再显示；显示后强制再 setBounds 一次。
          applyEntryBounds(entry);
          if (justShown) {
            entry.view.setVisible(true);
            entry.showing = true;
            entry.boundsKey = null;   // 可见状态下强制重设一次，触发页面 resize
            entry.viewportKey = null; // 让 syncHiddenViewport 真正清一次 1280×800 的覆盖
            applyEntryBounds(entry);
          }
          // 0.32.4：宽度一变就重算缩放，保证网页横向完整显示（不是把它切掉）
          if (host.rect?.width) applyZoom(entry, host.rect.width);
          if (justShown) {
            // 再补一次：Electron 对「隐藏期间设置的 bounds」有时不触发页面 relayout。
            // 80ms 后强制清 key + 重设 + 清视口覆盖，确保首帧就是完整页面。
            clearTimeout(entry.relayoutTimer);
            entry.relayoutTimer = setTimeout(() => {
              entry.relayoutTimer = null;
              if (!entry.showing || entry.wc.isDestroyed?.()) return;
              entry.boundsKey = null;
              entry.viewportKey = null;
              applyEntryBounds(entry);
              syncHiddenViewport(entry, true);
            }, 80);
          }
        } else if (entry.showing) {
          clearTimeout(entry.relayoutTimer);
          entry.relayoutTimer = null;
          entry.view.setVisible(false);
          entry.showing = false;
        }
        syncHiddenViewport(entry, shouldShow);
      } catch { /* 已销毁 */ }
    }
  }

  return {
    hostInfo, getState, setRect, setVisible, newTab, activateTab, closeTabById, clearTabs,
    navigateTab, reloadTab, navHistory, contentsOf, revealTab, touchTab, resize: applyAllBounds,
    suspend() { if (!isManaged()) setVisible(false); },
    dispose() { disposed = true; if (idleTimer) { clearTimeout(idleTimer); idleTimer = null; } clearTabs(); }
  };
}
