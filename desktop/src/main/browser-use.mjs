// Browser automation uses FinalCheck's Chromium with an isolated browsing session.
//
// 0.31.0 三模式（2 个宿主 + 2 种存储策略，选择逻辑见 ./browser-session.mjs）：
//   ① 离屏无痕（默认）：partition 'fc-browser-use'，session 在内存，关窗即丢
//   ② 离屏持久：partition 'persist:fc-browser-use'，cookie 写进 userData/Partitions/，重开 FC 仍在
//   ③ CDP 接真 Edge：browser-real.mjs（随机端口），本模块不参与
// partition 创建后不能改：resolvePartition 的结果与当前窗口不一致时必须先关窗再重建，
// 否则同一进程里会同时存在两套 cookie（登录态看起来「一会儿有一会儿没有」）。
//
// 0.32.0 第四种宿主：**嵌进右栏的可见浏览器**（browser-view-host.mjs 的 WebContentsView 池）。
// 起因（用户两次实机截图）：以前的隐藏窗口 offscreen:true + show:false 从不渲染到屏幕，
// 用户看到的是「No content under offscreen mode」白框，AI 却让他扫一个看不见的二维码。
// 现在：注入 viewHost 且主窗口可用 → 页面画在右栏里，用户能看、能点、能自己输网址；
// 页面语义（快照/ref/点击/等待）在这里完全不变，只是换了个「画在哪儿」的宿主。
// 没有 viewHost（测试台 / 纯 Node / 主窗口不可用）→ 保持原来的隐藏窗口行为，一行不变。
import { withTimeout as withTimeoutBase } from './async-utils.mjs';
import { BrowserWindow } from 'electron';
import { AsyncLocalStorage } from 'node:async_hooks';
import { randomBytes } from 'node:crypto';
import { setImmediate, setTimeout } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';
import path from 'node:path';
import { resolvePartition, sessionPartition, PARTITION_ONESHOT } from './browser-session.mjs';
import { hardenSession } from './browser-hardening.mjs';
import { pageEvalSource, evalResult } from './browser-eval-source.mjs';
import { applyEdgeIdentityToSession } from './browser-fingerprint.mjs';
import { findTabByUrl } from './browser-tabs.mjs';

const WORLD_ID = 1742;
const CONSOLE_LEVELS = ['verbose', 'info', 'warning', 'error'];
const NO_BROWSER = '浏览器还没打开，先调用 browser_navigate';
const EVAL_TIMEOUT_MS = 30_000; // browser_evaluate 的硬超时（页面刷新会销毁上下文，Promise 永不 settle）
const NAVIGATING = '页面正在导航，完成后请调用 browser_snapshot 获取当前页面';
const webRequestSessions = new WeakMap();

const scopeContext = new AsyncLocalStorage();
const scopes = new Map();
const initialPolicy = { mode: 'oneshot', chosen: false, persistent: false, partition: PARTITION_ONESHOT };

// 作用域：一个会话一个（AI 在这个会话里「当前操作的标签」）；0.33.6 起浏览器子代理各有一个
// （store 是 { key, sessionId, agent, isolate }）——标签仍挂在会话的右栏宿主里（用户看得见），
// 但每个子代理有自己的「当前标签」，并行测试时互不抢。
function currentScope() {
  const raw = scopeContext.getStore() ?? null;
  const key = raw && typeof raw === 'object' ? raw.key : raw;
  if (!scopes.has(key)) {
    scopes.set(key, raw && typeof raw === 'object'
      ? { sessionId: raw.sessionId ?? null, agent: raw.agent, isolate: raw.isolate === true, scopeKey: key, active: null, activePolicy: initialPolicy }
      : { sessionId: raw, scopeKey: key, active: null, activePolicy: initialPolicy });
  }
  return scopes.get(key);
}

/** 存储分区：默认按会话（子代理和主 agent 共用登录态）；isolate 的子代理用自己的一次性无痕分区 */
function partitionFor(scope, partition) {
  if (scope.isolate) return sessionPartition(PARTITION_ONESHOT, scope.scopeKey);
  return sessionPartition(partition, scope.sessionId);
}

export function forSession(sessionId) {
  const methods = {
    isOpen, navigate, snapshot, click, typeInto, evaluate, consoleMessages, screenshot, close, sessionInfo,
    activeTabId, listTabs, openTab, openOrFocusTab, switchTabTo, viewTab, tabFocusInfo, closeTab, gotoTab, reloadTab, navTab, closePanel,
    readText, scroll, pressKey, back, aiTabs, hover
  };
  return Object.fromEntries(Object.entries(methods).map(([key, method]) => [
    key, (...args) => scopeContext.run(sessionId ?? null, () => method(...args))
  ]));
}

/**
 * 0.33.6 浏览器子代理：同一会话里开自己的标签（右栏可见），并行测试互不干扰。
 * isolate=false（默认）：和会话共用登录态（主 agent 登录过的站，子代理直接是登录状态）；
 * isolate=true：自己的无痕分区（测「未登录用户」或多账号互不串）。
 */
export function forAgent(sessionId, agent, { isolate = false } = {}) {
  const store = { key: `${sessionId ?? ''}::agent::${agent}${isolate ? '::iso' : ''}`, sessionId: sessionId ?? null, agent: String(agent), isolate: isolate === true };
  const methods = { isOpen, navigate, snapshot, click, typeInto, evaluate, consoleMessages, screenshot, close, sessionInfo, activeTabId, readText, scroll, pressKey, back, aiTabs, hover };
  return Object.fromEntries(Object.entries(methods).map(([key, method]) => [
    key, (...args) => scopeContext.run(store, () => method(...args))
  ]));
}

/** 子代理结束：忘掉它的作用域（标签留在右栏给用户看；用户自己关） */
export function releaseAgent(sessionId, agent) {
  for (const key of [...scopes.keys()]) {
    if (typeof key === 'string' && key.startsWith(`${sessionId ?? ''}::agent::${agent}`)) scopes.delete(key);
  }
}

// 0.32.0：右栏内嵌宿主的提供者（由主进程注入；没注入就是旧的隐藏窗口路径）
let viewHostProvider = null;
/**
 * 注入「右栏内嵌浏览器宿主」。返回对象需具备 ensureHost / newTab / setRect / setVisible
 * 等（见 browser-view-host.mjs）。传 null 恢复旧的隐藏窗口行为。
 */
export function setViewHostProvider(fn) {
  viewHostProvider = typeof fn === 'function' ? fn : null;
}

// 每个 state 的 webContents：窗口宿主用 window.webContents，内嵌宿主直接用 wc 本身。
// 所有页面操作（截图/快照/执行 JS/加载）都走这里，两种宿主因此共用同一套语义。
function contentsOf(state) {
  if (!state) return null;
  if (state.contents) {
    if (state.contents.isDestroyed?.()) return null;
    // 0.33.9：右栏的标签闲着会被冻结省 CPU；AI 每次要用它之前先叫醒（宿主是同一个单例，调用很便宜）
    if (state.tabId) { try { ensureViewHost()?.touchTab?.(state.tabId); } catch { /* 宿主不在：照旧 */ } }
    return state.contents;
  }
  return state.window && !state.window.isDestroyed?.() ? state.window.webContents : null;
}

function ensureViewHost() {
  if (!viewHostProvider) return null;
  try {
    const h = viewHostProvider(currentScope().sessionId);
    // 宿主对象本身由 browser-view-host.mjs 管理单例；这里只要它「可用」
    return h && typeof h.newTab === 'function' ? h : null;
  } catch { return null; }
}

function assertNavigableUrl(raw) {
  const url = String(raw || '').trim();
  if (!url) throw new Error('缺少 url');
  if (/^https?:\/\//i.test(url) || url.startsWith('file://')) return url;
  if (path.isAbsolute(url)) return pathToFileURL(url).href;
  throw new Error(`只允许 http/https 或本地文件路径，收到：${url.slice(0, 60)}`);
}

// 0.29.2：settle 判定改用隔离世界里的 MutationObserver 计数 + resource 条目——
// fetch/XHR 完成后的 DOM 更新必然使 mutations 增长，比 debugger 注入计数器可靠（实测 debugger
// 在离屏 sandbox 窗口上 attach/sendCommand 超时）。详见 waitSettled。
//
// 0.31.0：policy 由调用方按配置解析后传入（见 browser-session.mjs 的 sessionPolicyOf）。
//
// 窗口生命周期与 policy 的关系（关键）：
//   - 窗口不存在 → 按 policy 建
//   - 窗口存在且 partition 一致 → 复用（无痕/持久各自保持自己的 cookie）
//   - 窗口存在但 partition 不一致 → 先 destroy 再建（BrowserWindow 的 partition 创建后不能改；
//     不重建就会留下两套 cookie，用户看到「登录态时有时无」）
function ensureWindow({ width, height }, policy = null) {
  const scope = currentScope();
  const { active, activePolicy } = scope;
  const want = policy && typeof policy === 'object' ? policy : activePolicy;
  // 0.32.7：一次性（无痕）存储按会话派生，不同对话之间的登录态互不可见
  const partition = partitionFor(scope, want.partition || resolvePartition(want.persistent === true));
  if (isOpen() || active?.opening) {
    // 策略没变就复用现有窗口（含用户显式切换后再调 navigate 的情形）
    if (partition === activePolicy.partition) return active;
    close(); // 策略变了：先关掉旧窗口（renderer 进程连同它的 cookie 一起回收），下面按新策略重建
  }
  // 0.32.0：能用右栏内嵌宿主就走它——用户要的是「能看见」。
  // 拿不到宿主（测试台 / 纯 Node / 主窗口没就绪）→ 走原来的隐藏窗口，行为完全不变。
  const host = ensureViewHost();
  if (host) {
    const state = createState({ window: null, contents: null, host, partition, messages: [], request: 0, generation: 0, action: 0, navigating: false, policy: { ...want, partition } });
    scope.activePolicy = { ...want, partition };
    return state;
  }
  const window = new BrowserWindow({
    show: false,
    width,
    height,
    webPreferences: {
      offscreen: true,
      sandbox: true,
      contextIsolation: true,
      nodeIntegration: false,
      backgroundThrottling: false,
      plugins: true,
      partition
    }
  });
  hardenSession(window.webContents.session);
  applyEdgeIdentityToSession(window.webContents.session); // 0.33.5：离屏窗口同样报 Edge UA
  scope.activePolicy = { ...want, partition };
  const state = createState({ window, contents: window.webContents, host: null, partition, messages: [], request: 0, generation: 0, action: 0, navigating: false, policy: { ...scope.activePolicy } });
  return state;
}

/**
 * 建一个 state 并把「页面事件」挂上。两种宿主共用这一份：
 * 区别只在 contents 从哪来（窗口 → window.webContents；内嵌 → WebContentsView 的 wc）。
 */
function createState(state) {
  const scope = currentScope();
  scope.active = state;
  state.boundContents = new WeakSet();
  if (state.contents) bindPageEvents(state, state.contents);
  return state;
}

/**
 * Electron 每个 partition 只保留一个 webRequest 监听器。按 WebContents 分配计数，
 * 用请求 ID 释放条目，即使完成或出错的事件已拿不到发起方。
 */
function pendingRequestsOf(contents) {
  const { session, id: contentsId } = contents;
  if (!session || contentsId == null) return null;

  let tracker = webRequestSessions.get(session);
  if (!tracker) {
    const byContents = new Map();
    const byRequest = new Map();
    const filter = { urls: ['*://*/*'] };
    const finish = ({ id }) => {
      byRequest.get(id)?.delete(id);
      byRequest.delete(id);
    };
    session.webRequest.onBeforeRequest(filter, (details, callback) => {
      const pending = byContents.get(details.webContentsId ?? details.webContents?.id)?.requests;
      if (pending) {
        pending.add(details.id);
        byRequest.set(details.id, pending);
      }
      callback({});
    });
    session.webRequest.onCompleted(filter, finish);
    session.webRequest.onErrorOccurred(filter, finish);
    tracker = { byContents, byRequest };
    webRequestSessions.set(session, tracker);
  }

  let tab = tracker.byContents.get(contentsId);
  if (!tab) {
    const requests = new Set();
    const clear = () => {
      for (const id of requests) tracker.byRequest.delete(id);
      requests.clear();
    };
    tab = { requests, clear };
    tracker.byContents.set(contentsId, tab);
    contents.once('destroyed', () => {
      clear();
      tracker.byContents.delete(contentsId);
    });
  }
  return tab;
}

/** 把导航/控制台事件绑到具体 contents 上（幂等：同一个 wc 只绑一次）。 */
function bindPageEvents(state, contents) {
  const pending = pendingRequestsOf(contents);
  state.netPending = pending ? () => pending.requests.size : null;
  if (state.boundContents.has(contents)) return;
  state.boundContents.add(contents);
  contents.on('did-start-navigation', (details, _url, _samePage, mainFrame) => {
    if (contents === state.contents && (details.isMainFrame ?? mainFrame)) {
      state.generation++;
      // 0.29.2：换页即作废旧文档的 ref 缓存——重绑定只允许在同一个文档内发生，
      // 杜绝「另一个页面上恰好同签名的控件」被误绑（审查 P0-1 的跨页变体）。
      contents.executeJavaScriptInIsolatedWorld(WORLD_ID, [{ code: 'delete globalThis[Symbol.for("finalcheck.browser-use")]' }], false).catch(() => { /* 旧 world 尚不存在 */ });
      pending?.clear();
    }
  });
  contents.on('did-frame-navigate', (_event, _url, _code, _status, mainFrame) => {
    if (contents === state.contents && mainFrame) state.messages.length = 0;
  });
  contents.on('console-message', (details, level, message) => {
    if (contents !== state.contents) return;
    state.messages.push({
      level: CONSOLE_LEVELS[level] ?? details.level ?? 'info',
      text: String(message ?? details.message ?? '').slice(0, 300)
    });
    if (state.messages.length > 50) {
      const routine = state.messages.findIndex((entry) => entry.level === 'info' || entry.level === 'verbose');
      state.messages.splice(Math.max(0, routine), 1);
    }
  });
  return state;
}

// This function is serialized into a Chromium isolated world. Its private map
// holds exact elements; it never looks up an element by ID or position.
function createPageState(salt) {
  const maxRefs = 4096;
  const refs = new Map();
  const elementRefs = new WeakMap();
  let sequence = 0;
  const actionTags = new Set(['button', 'input', 'textarea', 'select', 'summary']);
  const actionRoles = new Set([
    'button', 'checkbox', 'combobox', 'link', 'menuitem', 'menuitemcheckbox',
    'menuitemradio', 'option', 'radio', 'searchbox', 'slider', 'spinbutton',
    'switch', 'tab', 'textbox', 'treeitem', 'clickable'
  ]);
  const structuralTags = new Set([
    'a', 'article', 'aside', 'footer', 'form', 'h1', 'h2', 'h3', 'h4', 'h5',
    'h6', 'header', 'img', 'label', 'li', 'main', 'meter', 'nav', 'ol', 'option', 'output',
    'p', 'progress', 'section', 'table', 'td', 'th', 'tr', 'ul'
  ]);
  const textTags = new Set(['h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'li', 'output', 'p', 'td']);
  const liveRoles = new Set(['alert', 'log', 'status', 'timer']);
  const valueRoles = new Set(['meter', 'progressbar', 'scrollbar', 'slider', 'spinbutton']);
  const textInputTypes = new Set(['email', 'number', 'password', 'search', 'tel', 'text', 'url']);
  const skipTags = new Set(['noscript', 'script', 'style', 'template']);
  // 敏感输入框的值不进快照（快照原样发给模型网关）：密码、隐藏域、卡号、验证码
  function isSecretInput(element) {
    if (!element || element.localName !== 'input') return false;
    return /^(password|hidden)$/i.test(element.type || '')
      || /(password|cc-|one-time-code)/i.test(element.getAttribute('autocomplete') || '');
  }

  // 0.29.2：节点被移除时不再直接删除 ref——保留 entry 并标记 dead，让 tryRebind 拿得到身份
  // 签名做「同一控件找回」；真找不到（重绑失败）时 stale 照旧拒绝。
  let mutationCount = 0;
  function invalidateRemoved(records) {
    for (const record of records) {
      for (const removed of record.removedNodes) {
        if (removed.nodeType !== Node.ELEMENT_NODE) continue;
        const deadRef = elementRefs.get(removed);
        if (deadRef) { const entry = refs.get(deadRef); if (entry) entry.dead = true; }
        for (const child of removed.querySelectorAll('*')) {
          const childRef = elementRefs.get(child);
          if (childRef) { const childEntry = refs.get(childRef); if (childEntry) childEntry.dead = true; }
        }
      }
    }
  }

  const observer = new MutationObserver((records) => { invalidateRemoved(records); mutationCount++; });
  observer.observe(document, { childList: true, subtree: true });
  // 0.29.2：淘汰 ref 时优先清已失效（dead）的条目，减少重渲染页面误淘汰活 ref 的概率
  function evictRef() {
    for (const key of refs.keys()) { if (refs.get(key)?.dead) { refs.delete(key); return; } }
    refs.delete(refs.keys().next().value);
  }

  function refFor(element, identity) {
    let ref = elementRefs.get(element);
    if (refs.get(ref)?.identity === identity) return ref;
    refs.delete(ref);
    ref = `e${salt}-${(++sequence).toString(36)}`;
    elementRefs.set(element, ref);
    refs.set(ref, { element, identity });
    if (refs.size > maxRefs) evictRef();
    return ref;
  }

  function isAttached(ref, entry) {
    invalidateRemoved(observer.takeRecords());
    const element = entry?.element;
    return Boolean(element?.isConnected && docAlive(element.ownerDocument) && refs.get(ref) === entry);
  }

  const stale = () => ({ ok: false, error: '引用已失效，先调用 browser_snapshot 获取当前元素的 ref' });
  const failure = (error) => ({ ok: false, error });
  const normalize = (value) => String(value ?? '').replace(/\s+/g, ' ').trim();
  const disabled = (element) => element.matches(':disabled') || element.closest('[aria-disabled="true"], [inert]');
  const visible = (element) => element.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true });

  // —— 0.32.7：深度遍历（开放的 Shadow DOM + 同源 iframe） ——
  // 以前只走 document 的普通子节点：Web Components 里的按钮、同源 iframe 里的表单都不在快照里，AI 点不到。
  // 跨域 iframe 的内容这里拿不到（浏览器同源策略），快照里会单列一行告诉模型它在哪。
  const MAX_FRAME_DEPTH = 16;
  function frameDocOf(element) {
    try { return element.contentDocument || null; } catch { return null; }
  }
  function isFrame(element) {
    return element.localName === 'iframe' || element.localName === 'frame';
  }
  // 文档还挂在主文档的树上（主文档本身，或一路 iframe 都还连着的同源子文档）
  function docAlive(doc) {
    let d = doc;
    for (let i = 0; d && i < MAX_FRAME_DEPTH; i++) {
      if (d === document) return true;
      const owner = d.defaultView?.frameElement;
      if (!owner || !owner.isConnected) return false;
      d = owner.ownerDocument;
    }
    return false;
  }
  const styleOf = (element) => (element.ownerDocument?.defaultView || window).getComputedStyle(element);
  // 命中测试要穿进开放的 shadow root，拿到最深的那个元素
  function deepHit(doc, x, y) {
    let hit = doc.elementFromPoint(x, y);
    for (let i = 0; hit?.shadowRoot && i < 32; i++) {
      const inner = hit.shadowRoot.elementFromPoint(x, y);
      if (!inner || inner === hit) break;
      hit = inner;
    }
    return hit;
  }
  // 跨 shadow 边界的「包含」（element.contains 不跨 shadow root）
  function composedContains(ancestor, node) {
    let n = node;
    for (let i = 0; n && i < 4096; i++) {
      if (n === ancestor) return true;
      n = n.parentNode ?? n.host ?? null;
    }
    return false;
  }
  // 元素所在文档视口里的一点 (x, y) → 主文档视口坐标；途经的每一层 iframe 在父文档的这一点上都不能被挡住。
  function hitAt(element, x, y) {
    if (!composedContains(element, deepHit(element.ownerDocument, x, y))) return null;
    let d = element.ownerDocument;
    let px = x;
    let py = y;
    for (let i = 0; d !== document && i < MAX_FRAME_DEPTH; i++) {
      const owner = d.defaultView?.frameElement;
      if (!owner) return null;
      const rect = owner.getBoundingClientRect();
      const style = styleOf(owner);
      px += rect.left + owner.clientLeft + (parseFloat(style.paddingLeft) || 0);
      py += rect.top + owner.clientTop + (parseFloat(style.paddingTop) || 0);
      if (!composedContains(owner, deepHit(owner.ownerDocument, px, py))) return null;
      d = owner.ownerDocument;
    }
    return d === document ? { x: px, y: py } : null;
  }
  // 能真正点中元素的一个点（主文档视口坐标，CSS 像素）；没有就是 null（被挡/在视口外）
  function clickPoint(element) {
    const view = element.ownerDocument?.defaultView || window;
    for (const rect of element.getClientRects()) {
      const left = Math.max(0, rect.left);
      const right = Math.min(view.innerWidth, rect.right);
      const top = Math.max(0, rect.top);
      const bottom = Math.min(view.innerHeight, rect.bottom);
      if (left >= right || top >= bottom) continue;
      const point = hitAt(element, (left + right) / 2, (top + bottom) / 2);
      if (point) return point;
    }
    return null;
  }
  // 当前真正获得焦点的元素（穿进 shadow root）
  function deepActive(doc) {
    let a = doc.activeElement;
    for (let i = 0; a?.shadowRoot?.activeElement && i < 32; i++) a = a.shadowRoot.activeElement;
    return a;
  }
  // 全文档（含开放 shadow root、同源 iframe）里匹配 selector 的元素
  function deepQueryAll(selector) {
    const out = [];
    const roots = [document];
    for (let i = 0; i < roots.length && i < 512; i++) {
      for (const el of roots[i].querySelectorAll('*')) {
        if (el.matches(selector)) out.push(el);
        if (el.shadowRoot) roots.push(el.shadowRoot);
        if (isFrame(el)) { const d = frameDocOf(el); if (d) roots.push(d); }
      }
    }
    return out;
  }

  function roleOf(element, tag, editable) {
    const explicit = normalize(element.getAttribute('role')).split(' ', 1)[0].slice(0, 40);
    if (explicit) return explicit;
    if (editable || tag === 'textarea') return 'textbox';
    if (tag === 'a' && element.hasAttribute('href')) return 'link';
    if (tag === 'output') return 'status';
    if (tag === 'progress') return 'progressbar';
    if (tag === 'summary') return 'button';
    if (tag === 'select') return element.multiple || element.size > 1 ? 'listbox' : 'combobox';
    if (tag !== 'input') return pointerish(element, tag) ? 'clickable' : tag;
    if (['button', 'image', 'reset', 'submit'].includes(element.type)) return 'button';
    if (element.type === 'number') return 'spinbutton';
    if (element.type === 'range') return 'slider';
    if (element.type === 'search') return 'searchbox';
    return textInputTypes.has(element.type) ? 'textbox' : element.type;
  }

  // 0.40.1：网站常用挂了脚本的 div / span 当按钮（排序菜单、商品卡片、标签页），没有 role、不是 <a>/<button>，
  // 以前快照里只是「- text」没有 ref，AI 点不了也悬停不了，只能退回 browser_evaluate 改 DOM。
  // 判据：鼠标移上去是手指（cursor:pointer），且父元素不是（只取最外层那个，里面的字不重复出 ref）。
  const plainTags = new Set(['div', 'span', 'li', 'i', 'em', 'b', 'strong', 'p', 'img', 'svg', 'label', 'dd', 'dt', 'td', 'section', 'article', 'figure', 'small', 'font']);
  function pointerish(element, tag) {
    if (!plainTags.has(tag)) return false;
    try {
      if (getComputedStyle(element).cursor !== 'pointer') return false;
      const parent = element.parentElement;
      if (parent && getComputedStyle(parent).cursor === 'pointer') return false;
      return normalize(element.innerText || element.getAttribute('aria-label') || element.getAttribute('title') || element.getAttribute('alt')).length > 0
        || tag === 'img' || tag === 'svg';
    } catch { return false; }
  }

  function referencedLabel(element) {
    return normalize(element.getAttribute('aria-labelledby')?.split(/\s+/)
      .map((id) => document.getElementById(id)?.textContent).join(' '));
  }

  function labelOf(element, role, actionable) {
    const formLabels = Array.from(element.labels || [], (label) => label.textContent).join(' ');
    const controlText = role === 'button' && element.tagName === 'INPUT' ? element.value
      : actionable && !element.isContentEditable ? element.innerText : '';
    return normalize(referencedLabel(element) || element.getAttribute('aria-label') || normalize(formLabels) ||
      element.getAttribute('alt') || controlText || element.getAttribute('placeholder') || element.title);
  }

  function linkTarget(element) {
    if (!element.hasAttribute('href')) return '';
    return normalize(element.href?.baseVal ?? element.href ?? element.getAttribute('href'));
  }

  function contentOf(element, tag, role) {
    if (textTags.has(tag) || liveRoles.has(role) || element.hasAttribute('aria-live')) {
      return normalize(element.innerText);
    }
    if (valueRoles.has(role)) {
      return normalize(element.getAttribute('aria-valuetext') ?? element.getAttribute('aria-valuenow') ??
        (isSecretInput(element) ? '' : element.value));
    }
    return '';
  }

  function identityOf(element, role, name, href) {
    // 0.40.1：名字只来自 placeholder 时不算身份——搜索框轮播热搜词（闲鱼「迪卡侬mt100背包」→「iPhone 16」）
    // 不代表换了一个控件；以前一轮播就判 ref 失效，AI 只好退回 browser_evaluate 改 DOM（用户看不到鼠标）。
    const hint = normalize(element.getAttribute?.('placeholder'));
    if (hint && name === hint) name = '';
    const context = [];
    const rowTags = ['li', 'tr'];
    for (let ancestor = element.parentElement; ancestor && context.length < 8; ancestor = ancestor.parentElement) {
      const row = rowTags.includes(ancestor.localName) || ancestor.getAttribute('role') === 'row';
      context.push([ancestor.id, ancestor.getAttribute('data-id'), ancestor.getAttribute('data-key'),
        ancestor.getAttribute('role'), ancestor.getAttribute('aria-label'), referencedLabel(ancestor).slice(0, 240),
        row ? normalize(ancestor.innerText).slice(0, 240) : '']);
    }
    const form = element.form || element.closest('form');
    return JSON.stringify([role, name, href, element.id, element.getAttribute('name'),
      element.getAttribute('type'), element.getAttribute('formaction'), element.getAttribute('aria-controls'),
      element.getAttribute('data-id'), element.getAttribute('data-key'), element.getAttribute('onclick'),
      form ? [form.action, form.method, form.target] : null, context]);
  }

  function readTree({ maxNodes, includeText, query }) {
    invalidateRemoved(observer.takeRecords());
    const lines = [];
    let truncated = false;
    // 0.36.0：div / span 这类「不描述的元素」里的裸文字也要进快照（以前只有 p / li / td / 标题等才带文字，
    // 点完按钮出现在 <div> 里的结果、提示、价格模型都看不见，只能靠截图认字，会认错）。
    // 文字行单独限额，不挤掉可操作控件的名额；超出的条数在 textOmitted 里告诉模型。
    const textBudget = Math.max(20, Math.floor(maxNodes / 3));
    let textLines = 0;
    let textOmitted = 0;
    const match = query.toLowerCase();
    const stack = document.body ? [{ element: document.body, depth: 0, covered: false }] : [];
    while (stack.length) {
      const { element, depth, covered } = stack.pop();
      const tag = element.localName.toLowerCase();
      if (skipTags.has(tag) || element.getAttribute('aria-hidden') === 'true') continue;
      const style = styleOf(element);
      if (style.display === 'none' || Number(style.opacity) === 0) continue;
      // 0.32.7：iframe —— 同源的直接把它的 body 当子树走下去；跨域的单列一行，告诉模型内容不可见
      if (isFrame(element)) {
        if (!visible(element)) continue;
        const frameDoc = frameDocOf(element);
        const src = normalize(element.getAttribute('src') || element.src || '');
        if (frameDoc?.body) {
          if (!match) {
            if (lines.length === maxNodes) { truncated = true; break; }
            lines.push(`${'  '.repeat(depth)}- iframe${src ? ` ${JSON.stringify(src.slice(0, 80))}` : ''}`);
          }
          stack.push({ element: frameDoc.body, depth: match ? depth : depth + 1 });
        } else if (!match) {
          if (lines.length === maxNodes) { truncated = true; break; }
          lines.push(`${'  '.repeat(depth)}- iframe ${JSON.stringify(src.slice(0, 120))} [跨域框架：里面的内容看不到也点不到；如果它是一个独立页面，可以用 browser_navigate 直接打开这个地址]`);
        }
        continue;
      }

      const editable = element.isContentEditable && !element.parentElement?.isContentEditable;
      const role = roleOf(element, tag, editable);
      const actionable = actionTags.has(tag) || actionRoles.has(role) || editable || element.hasAttribute('onclick');
      const describe = (actionable || structuralTags.has(tag) || element.hasAttribute('role') ||
        element.hasAttribute('aria-live')) && visible(element);
      let childDepth = depth;
      // 子树的文字是否已经由某个祖先的整段文本 / 控件名称带出来了（避免同一段字出现两次）
      let childCovered = covered;
      if (describe) {
        const name = labelOf(element, role, actionable);
        const href = linkTarget(element);
        const content = includeText || match ? contentOf(element, tag, role) : '';
        if (content || actionable || tag === 'a' || tag === 'label' || tag === 'option') childCovered = true;
        if (!match || `${role} ${name} ${content} ${href}`.toLowerCase().includes(match)) {
          if (lines.length === maxNodes) { truncated = true; break; }
          let line = `${'  '.repeat(depth)}- ${role}`;
          if (name) line += ` ${JSON.stringify(name.slice(0, 80))}`;
          if (actionable) line += ` [ref=${refFor(element, identityOf(element, role, name, href))}]`;
          if (actionable && disabled(element)) line += ' [disabled]';
          if ((tag === 'input' || tag === 'textarea') && element.readOnly) line += ' [readonly]';
          if (tag === 'input' && !isSecretInput(element) && element.value) {
            line += ` value=${JSON.stringify(String(element.value).slice(0, 40))}`;
          }
          // 0.40：链接给全（最多 400 字）。以前截成 80 字且不标注，AI 照抄半截地址 → 站点报「无效的参数」
          if (href) line += href.length > 400 ? ` href=${JSON.stringify(href.slice(0, 400) + '…')} [链接过长已截断：用 ref 点击打开]` : ` href=${JSON.stringify(href)}`;
          lines.push(line);
          childDepth++;
          if (includeText && content) {
            if (lines.length === maxNodes) { truncated = true; break; }
            lines.push(`${'  '.repeat(childDepth)}${content.length > 300 ? content.slice(0, 300) + '…（更多用 browser_read_text）' : content}`);
          }
        }
      }
      // 自己直接带非空文字节点的元素（<div>暗号 LIME-4417</div>、<span>¥199</span>）：整段 innerText 作为一行文字，
      // 子树算已覆盖（行内的 <b> / <a> 不再重复）。只套着别的块、自己没字的容器继续往下走。
      if (!childCovered && (includeText || match) && !element.shadowRoot && visible(element)
        && Array.prototype.some.call(element.childNodes, (node) => node.nodeType === 3 && node.data.trim())) {
        const text = normalize(element.innerText);
        if (text && (!match || text.toLowerCase().includes(match))) {
          if (textLines >= textBudget) textOmitted++;
          else {
            if (lines.length === maxNodes) { truncated = true; break; }
            lines.push(`${'  '.repeat(childDepth)}- text ${JSON.stringify(text.length > 300 ? text.slice(0, 300) + '…（更多用 browser_read_text）' : text)}`);
            textLines++;
          }
        }
        childCovered = true;
      }
      for (let child = element.lastElementChild; child; child = child.previousElementSibling) {
        stack.push({ element: child, depth: childDepth, covered: childCovered });
      }
      // 0.32.7：开放的 shadow root 里的内容（Web Components）；先压栈的后处理，所以它排在普通子节点前面
      if (element.shadowRoot) {
        for (let child = element.shadowRoot.lastElementChild; child; child = child.previousElementSibling) {
          stack.push({ element: child, depth: childDepth, covered: childCovered });
        }
      }
    }
    return { title: document.title, url: location.href, tree: lines.join('\n'), nodeCount: lines.length, truncated,
      ...(textOmitted ? { textOmitted, textNote: `还有 ${textOmitted} 段文字没列出：读正文用 browser_read_text，找控件用 query 参数按关键字查` } : {}),
      rebindDebug: globalThis.__fcRebind || null,
      probe: { mutations: mutationCount, ready: document.readyState, resources: performance.getEntriesByType('resource').length } };
  }

  function checkAction(ref, entry) {
    if (!isAttached(ref, entry)) {
      if (!tryRebind(ref, entry)) return stale();
    }
    const { element, identity } = entry;
    const editable = element.isContentEditable && !element.parentElement?.isContentEditable;
    const role = roleOf(element, element.localName, editable);
    if (identityOf(element, role, labelOf(element, role, true), linkTarget(element)) !== identity) {
      refs.delete(ref);
      return stale();
    }
    if (!visible(element) || element.closest('[aria-hidden="true"]')) return failure('元素不可见');
    if (disabled(element)) return failure('元素已禁用');
    return null;
  }

  // 0.29.2：ref 失效时先尝试「身份重绑定」。页面重渲染会整体替换 DOM 节点（React/Vue 常态），
  // 旧 ref 持有的元素已死，但「同一个控件」几乎总还在。用快照时记录的身份签名（角色/名称/
  // 属性/祖先上下文）在全文档找唯一匹配：恰好 1 个 → 原地改 entry 重绑同一个 ref，省一次
  // snapshot 往返；0 个或 ≥2 个（同名控件无法区分，绑错会静默点错）→ 保持 stale，fail-closed。
  function tryRebind(ref, entry) {
    const signature = entry?.identity;
    if (!signature) return false;
    invalidateRemoved(observer.takeRecords());
    const candidates = deepQueryAll('button,a,input,textarea,select,summary,[role],[onclick],[contenteditable]');
    const matches = [];
    for (const el of candidates) {
      if (!el.isConnected) continue;
      const tag = el.localName.toLowerCase();
      const editable = el.isContentEditable && !el.parentElement?.isContentEditable;
      const role = roleOf(el, tag, editable);
      if (!actionTags.has(tag) && !actionRoles.has(role) && !editable && !el.hasAttribute('onclick')) continue;
      if (!visible(el) || disabled(el)) continue;
      if (identityOf(el, role, labelOf(el, role, true), linkTarget(el)) !== signature) continue;
      matches.push(el);
    }
    if (matches.length !== 1) {
      globalThis.__fcRebind = { ok: false, matches: matches.length, scanned: candidates.length, sigLen: signature.length };
      return false;
    }
    const el = matches[0];
    entry.element = el;
    entry.dead = false;
    elementRefs.set(el, ref);
    refs.set(ref, entry);
    globalThis.__fcRebind = { ok: true, matches: 1 };
    return true;
  }

  /** 0.40.1：把 CSS 选择器换成 ref（找不到 / 多个时报错，不猜）。 */
  function refBySelector(selector) {
    let list = [];
    try { list = Array.from(document.querySelectorAll(String(selector))).filter((el) => visible(el)); } catch { return failure('不是合法的 ref，也不是合法的 CSS 选择器：' + String(selector).slice(0, 60)); }
    if (!list.length) return failure('页面上找不到这个选择器对应的可见元素：' + String(selector).slice(0, 60));
    if (list.length > 1) return failure('这个选择器匹配到 ' + list.length + ' 个元素，换个更具体的，或先 browser_snapshot 拿 ref');
    const element = list[0];
    const editable = element.isContentEditable && !element.parentElement?.isContentEditable;
    const role = roleOf(element, element.localName.toLowerCase(), editable);
    return { ok: true, ref: refFor(element, identityOf(element, role, labelOf(element, role, true), linkTarget(element))) };
  }

  function receivesClick(element) {
    return Boolean(clickPoint(element));
  }

  const occluded = () => failure('元素被遮挡或无法操作');

  function checkHit(ref, entry) {
    return checkAction(ref, entry) || (receivesClick(entry.element) ? null : occluded());
  }

  async function scrollIfNeeded(ref, entry) {
    const { element } = entry;
    if (receivesClick(element)) return null;
    element.scrollIntoView({ block: 'center', inline: 'nearest', behavior: 'instant' });
    // Scroll handlers may replace this control or place an overlay above it.
    // 0.32.7：页面不可见（右栏收起/切到别的标签/主窗口缩成迷你窗）时 requestAnimationFrame 永远不触发，
    // 以前这里会一直挂住，整个 AI 回合卡死。最多等 100ms。
    await new Promise((resume) => { requestAnimationFrame(() => resume()); setTimeout(resume, 100); });
    return checkHit(ref, entry);
  }

  async function focusElement(ref, entry) {
    const { element } = entry;
    const doc = element.ownerDocument || document;
    const previous = deepActive(doc);
    let focused = false;
    const onFocus = () => { focused = true; };
    element.addEventListener('focus', onFocus);
    element.focus?.({ preventScroll: true });
    element.removeEventListener('focus', onFocus);
    if (!focused && !doc.hasFocus() && previous !== element && deepActive(doc) === element) {
      // Hidden Chromium views can change activeElement without sending focus events.
      element.dispatchEvent(new FocusEvent('focus', { composed: true, relatedTarget: previous }));
      if (isAttached(ref, entry)) {
        element.dispatchEvent(new FocusEvent('focusin', { bubbles: true, composed: true, relatedTarget: previous }));
      }
    }
    // Let the microtasks queued by the focus handlers finish before dispatch.
    await new Promise((resume) => globalThis.setTimeout(resume, 0));
  }

  async function clickElement(ref) {
    const entry = refs.get(ref);
    let error = checkAction(ref, entry) || await scrollIfNeeded(ref, entry);
    if (error) return error;
    await focusElement(ref, entry);
    error = checkHit(ref, entry);
    if (error) return error;
    const { element } = entry;
    const result = { ok: true, tag: element.localName, text: (element.innerText || '').slice(0, 60) };
    if (typeof element.click === 'function') element.click();
    else element.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, composed: true }));
    return result;
  }

  // 同源 iframe 里的元素属于另一个 window：instanceof 要用它自己 window 上的构造器
  function kindOf(element) {
    const view = element.ownerDocument?.defaultView || window;
    const input = element instanceof view.HTMLInputElement && textInputTypes.has(element.type);
    const textarea = element instanceof view.HTMLTextAreaElement;
    const editable = element instanceof view.HTMLElement && element.isContentEditable;
    return { input, textarea, editable, view };
  }

  // 打字前的公共准备：身份/可见/可输入校验 → 滚到视口 → 聚焦 → 复核焦点。返回 { error } 或 { element, kind }
  async function readyForTyping(ref, entry, text) {
    let error = checkAction(ref, entry);
    if (error) return { error };
    const { element } = entry;
    const kind = kindOf(element);
    if (!kind.input && !kind.textarea && !kind.editable) return { error: failure('元素不是可输入的文本控件') };
    if (element.readOnly || element.closest('[aria-readonly="true"]')) return { error: failure('元素为只读') };

    error = await scrollIfNeeded(ref, entry);
    if (error) return { error };
    await focusElement(ref, entry);
    error = checkHit(ref, entry);
    if (error) return { error };
    if ((kind.input && !textInputTypes.has(element.type)) || (kind.editable && !element.isContentEditable)) {
      return { error: failure('元素已变为不可输入的控件') };
    }
    if (element.readOnly || element.closest('[aria-readonly="true"]')) return { error: failure('元素为只读') };
    if (deepActive(element.ownerDocument || document) !== element) return { error: failure('元素未获得输入焦点') };
    if (kind.input && element.type === 'number' && text) {
      const validator = (element.ownerDocument || document).createElement('input');
      validator.type = 'number';
      validator.value = text;
      if (!validator.value) return { error: failure('输入内容不符合数字字段的格式') };
    }
    return { element, kind };
  }

  // 0.32.7 真实点击的第一步：页面里只做校验、滚动、找一个确实能点中的点，点击本身交给主进程用
  // CDP 的 Input.dispatchMouseEvent 发（isTrusted=true，走浏览器真实的输入管线）。
  async function prepareClick(ref) {
    const entry = refs.get(ref);
    const error = checkAction(ref, entry) || await scrollIfNeeded(ref, entry);
    if (error) return error;
    const point = clickPoint(entry.element);
    if (!point) return occluded();
    const { element } = entry;
    return { ok: true, x: point.x, y: point.y, tag: element.localName, text: (element.innerText || '').slice(0, 60) };
  }

  // 0.32.7 真实输入的第一步：聚焦并选中原有内容，文字由主进程用 CDP 的 Input.insertText 打进去
  // （富文本编辑器会收到真实的 beforeinput/input，自己更新内部内容）。
  async function prepareType(ref, text) {
    const entry = refs.get(ref);
    const ready = await readyForTyping(ref, entry, text);
    if (ready.error) return ready.error;
    const { element, kind } = ready;
    if (kind.editable) {
      const doc = element.ownerDocument || document;
      const range = doc.createRange();
      range.selectNodeContents(element);
      const selection = doc.getSelection();
      selection?.removeAllRanges();
      selection?.addRange(range);
    } else {
      try { element.select(); } catch { /* 个别类型不支持选中：交给主进程核对结果 */ }
    }
    return { ok: true, editable: kind.editable };
  }

  // 输入后读回当前值，主进程据此判断真实输入是否生效
  function readValue(ref) {
    const entry = refs.get(ref);
    if (!entry?.element?.isConnected) return stale();
    const { element } = entry;
    const { editable } = kindOf(element);
    return { ok: true, value: String(editable ? element.innerText : element.value ?? '') };
  }

  async function typeInElement(ref, text) {
    const entry = refs.get(ref);
    const ready = await readyForTyping(ref, entry, text);
    if (ready.error) return ready.error;
    const { element } = ready;
    const { textarea, editable } = ready.kind;

    // 兜底路径（主进程拿不到真实输入通道时才用）：直接改值再补发脚本事件（isTrusted=false）
    const { view } = ready.kind;
    if (editable) {
      element.textContent = text;
    } else {
      const proto = textarea ? view.HTMLTextAreaElement.prototype : view.HTMLInputElement.prototype;
      const setter = Object.getOwnPropertyDescriptor(proto, 'value').set;
      setter.call(element, text);
    }
    element.dispatchEvent(new view.InputEvent('input', { bubbles: true, composed: true, inputType: 'insertReplacementText', data: text }));
    if (isAttached(ref, entry)) element.dispatchEvent(new view.Event('change', { bubbles: true }));
    return { ok: true, value: String(editable ? element.textContent : element.value).slice(0, 40) };
  }

  // ---------- 0.40：读正文（含同源 iframe），分页返回 ----------
  function pageText() {
    const parts = [];
    const walk = (doc, depth) => {
      if (!doc?.body || depth > 3) return;
      parts.push(doc.body.innerText || '');
      for (const frame of doc.querySelectorAll('iframe, frame')) {
        try { walk(frame.contentDocument, depth + 1); } catch { /* 跨域框架读不到 */ }
      }
    };
    walk(document, 0);
    return parts.join('\n').replace(/[ \t\u00a0]+\n/g, '\n').replace(/\n{3,}/g, '\n\n').trim();
  }
  function pageReadText({ offset = 0, limit = 8000 } = {}) {
    const all = pageText();
    const start = Math.max(0, Math.min(all.length, Math.floor(Number(offset)) || 0));
    const size = Math.max(500, Math.min(30000, Math.floor(Number(limit)) || 8000));
    const end = Math.min(all.length, start + size);
    return { ok: true, title: document.title, url: location.href, total: all.length, offset: start, text: all.slice(start, end),
      ...(end < all.length ? { more: true, nextOffset: end } : { more: false }) };
  }
  // 滚到某个元素（给 browser_scroll 的 ref 用）：返回它现在的位置，主进程据此画鼠标
  async function scrollToRef(ref) {
    const entry = refs.get(ref);
    const error = checkAction(ref, entry);
    if (error) return error;
    entry.element.scrollIntoView({ block: 'center', inline: 'nearest', behavior: 'instant' });
    await new Promise((resume) => { requestAnimationFrame(() => resume()); setTimeout(resume, 100); });
    const r = entry.element.getBoundingClientRect();
    return { ok: true, x: r.left + r.width / 2, y: r.top + Math.min(r.height / 2, 20), text: (entry.element.innerText || '').slice(0, 40) };
  }
  function viewport() {
    const se = document.scrollingElement || document.documentElement;
    return { ok: true, width: innerWidth, height: innerHeight, scrollY: Math.round(se?.scrollTop || 0), maxY: Math.max(0, Math.round((se?.scrollHeight || 0) - innerHeight)) };
  }
  function scrollFallback(dy) { (document.scrollingElement || document.documentElement).scrollBy(0, dy); return viewport(); }

  // ---------- 0.40：给人看的鼠标 ----------
  // 用户要能看见 AI 在网页里点了哪、在干什么。只画不拦：pointer-events:none，挂在 <html> 下（快照从 body 走，
  // 读正文用 body.innerText，都不会把它算进去）；元素在 isolated world 里建，页面脚本拿不到它的句柄。
  let cursorHost = null;
  let cursorLast = null;
  let cursorFade = 0;
  function cursorParts() {
    if (cursorHost?.isConnected && cursorHost.__fcParts) return cursorHost.__fcParts;
    // 同一文档里换过 world（SPA 换路由）会留下旧的那个：先清掉，保证只有一个鼠标
    for (const old of document.querySelectorAll('fc-ai-cursor')) old.remove();
    cursorHost = document.createElement('fc-ai-cursor');
    cursorHost.setAttribute('aria-hidden', 'true');
    cursorHost.style.cssText = 'all:initial;position:fixed;left:0;top:0;width:0;height:0;z-index:2147483647;pointer-events:none;display:block';
    const root = cursorHost.attachShadow({ mode: 'closed' });
    root.innerHTML = '<style>'
      + '.c{position:fixed;left:0;top:0;pointer-events:none;transition:transform .16s cubic-bezier(.2,.7,.3,1),opacity .25s;will-change:transform}'
      + '.c svg{display:block;filter:drop-shadow(0 1px 2px rgba(0,0,0,.5))}'
      + '.t{position:absolute;left:24px;top:22px;white-space:nowrap;max-width:300px;overflow:hidden;text-overflow:ellipsis;font:600 13px/1.3 system-ui,"Microsoft YaHei",sans-serif;color:#1b1406;background:#e8b84a;border-radius:6px;padding:3px 8px;box-shadow:0 2px 8px rgba(0,0,0,.3)}'
      + '.t:empty{display:none}'
      + '.r{position:fixed;left:0;top:0;width:36px;height:36px;margin:-18px 0 0 -18px;border:3px solid #e8b84a;border-radius:50%;opacity:0;pointer-events:none}'
      + '.r.go{animation:fcr .7s ease-out}'
      + '@keyframes fcr{from{transform:var(--p) scale(.3);opacity:1}to{transform:var(--p) scale(1.7);opacity:0}}'
      + '</style><div class="r"></div><div class="c"><svg width="28" height="28" viewBox="0 0 24 24"><path d="M4 2l15 9-6.5 1.6L9.8 19z" fill="#e8b84a" stroke="#1b1406" stroke-width="1.4" stroke-linejoin="round"/></svg><div class="t"></div></div>';
    (document.documentElement || document.body).appendChild(cursorHost);
    cursorHost.__fcParts = { c: root.querySelector('.c'), t: root.querySelector('.t'), r: root.querySelector('.r') };
    return cursorHost.__fcParts;
  }
  function cursor(x, y, label = '', kind = 'move') {
    try {
      const p = cursorParts();
      cursorHost.style.display = 'block';
      const to = { x: Math.round(Number(x) || 0), y: Math.round(Number(y) || 0) };
      if (!cursorLast) { p.c.style.transition = 'none'; p.c.style.transform = 'translate(' + Math.max(0, to.x - 80) + 'px,' + Math.max(0, to.y - 50) + 'px)'; void p.c.offsetWidth; p.c.style.transition = ''; }
      p.c.style.opacity = '1';
      p.c.style.transform = 'translate(' + to.x + 'px,' + to.y + 'px)';
      p.t.textContent = String(label || '').slice(0, 60);
      if (kind === 'click') {
        p.r.style.setProperty('--p', 'translate(' + to.x + 'px,' + to.y + 'px)');
        p.r.classList.remove('go'); void p.r.offsetWidth; p.r.classList.add('go');
      }
      cursorLast = to;
      clearTimeout(cursorFade);
      cursorFade = setTimeout(() => { try { p.c.style.opacity = '0.35'; p.t.textContent = ''; } catch { /* 页面已换 */ } }, 4000);
    } catch { /* 画不出来不影响操作 */ }
    return { ok: true };
  }
  function hideCursor() { if (cursorHost) cursorHost.style.display = 'none'; return { ok: true }; }
  function cursorAtRef(ref, label) {
    const entry = refs.get(ref);
    const el = entry?.element;
    if (!el?.isConnected) return { ok: false };
    const r = el.getBoundingClientRect();
    return cursor(r.left + Math.min(r.width / 2, 40), r.top + r.height / 2, label, 'move');
  }

  return { snapshot: readTree, click: clickElement, typeInto: typeInElement, prepareClick, prepareType, readValue, refBySelector,
    readText: pageReadText, scrollToRef, viewport, scrollFallback, cursor, hideCursor, cursorAtRef,
    netProbe: () => ({ ready: document.readyState, mutations: mutationCount, resources: performance.getEntriesByType('resource').length }) };
}

const pageStateSource = createPageState.toString();

function runInPage(state, method, ...args) {
  if (currentScope().active !== state || !isOpen()) return Promise.resolve({ ok: false, error: NO_BROWSER });
  const content = contentsOf(state);
  if (!content) return Promise.resolve({ ok: false, error: NO_BROWSER });
  const cacheKey = "Symbol.for('finalcheck.browser-use')";
  const code = `(globalThis[${cacheKey}] ??= (${pageStateSource})('${randomBytes(9).toString('hex')}')).${method}(...${JSON.stringify(args)})`;
  // 0.32.7：页面脚本最多等 20 秒——页面卡死/被调试器暂停时，不让整个 AI 回合跟着无限等下去
  return withTimeout(content.executeJavaScriptInIsolatedWorld(WORLD_ID, [{ code }]), 20000, '页面脚本')
    .catch((error) => ({ ok: false, error: String(error?.message || error) }));
}

export function isOpen() { return Boolean(contentsOf(currentScope().active)); }

// 0.40「你都给他打开好了，他非要全部自己弄」（用户真机）：以前 AI 操作的标签（state.tabId）和用户在右栏
// 看的标签是两本账——用户自己点开 / 切过去的页面 AI 不知道，学习通「点作业开新标签」AI 也不跟过去，
// 只好自己拼网址。现在每次浏览器动作前对一次账：
//   · AI 还没开过浏览器、但右栏里用户已经开着页面 → 直接接管用户正看着的那个标签；
//   · 用户自上次 AI 动作以来切到了别的标签 → 跟过去（AI 自己切的不算）。
// 子代理（scope.agent）有自己的标签，不跟。返回给模型的一句说明（没变化时为空串）。
function syncWithUser() {
  const scope = currentScope();
  if (scope.agent) return '';
  const host = ensureViewHost();
  if (!host) return '';
  let info;
  try { info = host.hostInfo(); } catch { return ''; }
  const viewing = info?.activeId ? String(info.activeId) : '';
  const lastSeen = scope.lastViewing;
  scope.lastViewing = viewing || null;
  if (!viewing) return '';
  const tab = (info.tabs || []).find((t) => String(t.id) === viewing);
  const label = tab ? (tab.title || tab.url || viewing) : viewing;
  const wc = host.contentsOf(viewing);
  if (!wc || wc.isDestroyed?.()) return '';
  const state = scope.active;
  if (!state || (!state.contents && !state.opening)) {
    // 接管：沿用这个标签本身的存储（右栏里开的标签用的是本会话策略）
    const partition = scope.activePolicy?.partition || (tab?.persistent ? resolvePartition(true) : resolvePartition(false));
    const adopted = createState({ window: null, contents: null, host, partition, messages: [], request: 0, generation: 0, action: 0, navigating: false, policy: { ...scope.activePolicy, partition } });
    setWorkingTab(adopted, viewing, wc);
    return `已接管你在右栏打开的页面「${label}」（${wc.getURL()}）。`;
  }
  if (state.host && state.tabId !== viewing && lastSeen !== viewing) {
    setWorkingTab(state, viewing, wc);
    return `你在右栏切到了「${label}」，已跟过去在这个页面上操作。`;
  }
  return '';
}
// AI 自己的动作（导航 / 点开新标签 / 切标签）改变了可见标签后调用：记下来，免得下次被当成用户切的
function markSeen() {
  const scope = currentScope();
  try { scope.lastViewing = ensureViewHost()?.hostInfo()?.activeId || null; } catch { /* 宿主不在 */ }
}
const withNote = (result, note) => (note && result && typeof result === 'object' ? { ...result, followed: note } : result);

/** 在页面里画给人看的鼠标；画不出来不影响操作，最多等 300ms。 */
async function showCursor(state, ...args) {
  try { await withTimeout(runInPage(state, ...args), 300, '鼠标'); } catch { /* 忽略 */ }
}

// 当前窗口的策略（无痕 / 持久）。没窗口时返回最近一次解析出的策略，
// 供 UI 在「接下来会用什么模式」这种场景显示标识。
export function sessionInfo() {
  const { active, activePolicy } = currentScope();
  if (isOpen() && active.policy) return { ...active.policy };
  return { ...activePolicy };
}

export function close() {
  const scope = currentScope();
  const state = scope.active;
  scope.active = null;
  if (!state) return;
  if (state.host) {
    // 内嵌宿主：标签由宿主自己管（UI 还会继续用），这里只解除本模块对它的占用
    state.host.suspend?.();
    return;
  }
  if (state.window && !state.window.isDestroyed()) state.window.destroy();
}

// 0.29.2：loadURL 完成 ≠ 页面可用（SPA 异步渲染 + 接口取数，实测快照常停在「正在加载」）。
// 三重平静判定：主帧不在加载/等响应 + document readyState=complete + 资源条目数稳定
// （fetch/XHR 完成会新增 performance resource 条目），连续两次平静才交快照；上限 maxMs，
// 快页面通常 1-2 次轮询（约 240ms）就过，慢接口最多等 maxMs。
async function waitSettled(state, maxMs = 2000) {
  const start = Date.now();
  let calm = 0;
  let last = null;
  while (Date.now() - start < maxMs) {
    await setTimeout(120);
    if (currentScope().active !== state) return;
    const contents = contentsOf(state);
    if (!contents) return;
    if (state.window?.isDestroyed?.()) return;
    const busy = contents.isLoading() || contents.isWaitingForResponse() || (state.netPending ? state.netPending() > 0 : false);
    const page = await runInPage(state, 'netProbe');
    const p = (page && page.ok !== false) ? page : null;
    const pageBusy = !p || p.ready !== 'complete';
    const changed = !!(last && p && (p.mutations !== last.mutations || p.resources !== last.resources));
    last = p || last;
    calm = (!busy && !pageBusy && !changed) ? calm + 1 : 0;
    if (calm >= 2) return;
  }
}

/**
 * 内嵌宿主的第一跳：state 还没有 contents，要在宿主里开一个标签才能拿到 wc。
 * 只在 ensureWindow 走了宿主分支、且当前 state 尚未绑定时发生一次。
 */
async function ensureEmbeddedContents(state) {
  const host = state.host;
  if (!host || state.contents) return state.contents;
  const opening = state.opening ??= (async () => {
    const r = await host.newTab({ url: '', partition: state.policy?.partition });
    if (!r.ok) throw new Error(r.error || '无法在右栏打开标签');
    if (state !== currentScope().active) {
      host.closeTabById(r.id);
      throw new Error(NAVIGATING);
    }
    const wc = host.contentsOf(r.id);
    if (!wc) throw new Error('内嵌标签没有可用的 webContents');
    state.contents = wc;
    state.tabId = r.id;
    bindPageEvents(state, wc);
    host.revealTab(r.id);
    return wc;
  })();
  try { return await opening; }
  finally { if (state.opening === opening) state.opening = null; }
}

/**
 * 0.39.0：宿主此刻是不是真的把画面摆到用户眼前（真值，不是「理论上应该」）。
 * browser-view-host 的 hostInfo().visible = 面板想显示 && 没被全屏遮罩盖住；
 * 没有 rect / 右栏折叠着 / 全屏遮罩期间都是 false。
 */
function railShowing(state) {
  try { return Boolean(state?.host?.hostInfo?.()?.visible); } catch { return false; }
}

export async function navigate(url, { show = false, width = 1280, height = 900, waitMs = 0, observe = false, policy = null } = {}) {
  const target = assertNavigableUrl(url);
  const state = ensureWindow({ width, height }, policy);
  const request = ++state.request;
  state.navigating = true;
  try {
    // 0.32.0：内嵌宿主第一跳要先建标签拿到 wc
    if (state.host && !state.contents) await ensureEmbeddedContents(state);
    if (state !== currentScope().active || state.request !== request) return { ok: false, error: NAVIGATING };
    const contents = contentsOf(state);
    if (!contents) return { ok: false, error: NO_BROWSER };
    // 旧路径的 show 语义保持不变（隐藏窗口才有 show 可谈）；内嵌路径由 revealTab 负责可见性
    if (show && state.window && !state.window.isDestroyed()) state.window.show();
    let loadNote = '';
    {
      // 复用同一个标签导航（不每跳都开新标签——那会让右栏堆满）
      const nav = state.host && state.tabId
        ? state.host.navigateTab(state.tabId, target, { activate: false })
        : contents.loadURL(target).then(() => ({ ok: true }), (e) => ({ ok: false, error: String(e?.message || e) }));
      const loaded = await raceLoad(nav, contents);
      if (loaded.timeout) {
        try { contents.stop(); } catch { /* 已关 */ }
        return { ok: false, error: `打开 ${target} 超过 ${Math.round(LOAD_MAX_MS / 1000)} 秒没有任何响应，已停止加载。多半是网络连不上这个站（比如需要代理才能访问的网站），或者站点暂时打不开。请告诉用户这一点，不要反复重试同一个地址。` };
      }
      if (loaded.partial) {
        // 页面脚本能跑（主体已解析）→ 不打断加载：Cloudflare 验证、懒加载组件这类后到的资源要让它继续下完，
        // 掐断了验证会永远转圈。脚本跑不动（同步脚本挂住了解析）才像人按 Esc 一样停掉，否则读页面也会跟着干等。
        const alive = await withTimeout(runInPage(state, 'viewport'), 1500, '页面').catch(() => null);
        if (alive?.ok) {
          loadNote = '页面主体已经出来了，还有资源在后台加载（常见于需要代理的站、人机验证或第三方脚本）；先按当前页面内容继续。';
        } else {
          try { contents.stop(); } catch { /* 已关 */ }
          loadNote = '页面主体已经出来了，但有资源 8 秒还没加载完、页面卡住了（常见于需要代理的站或被拦的第三方脚本），已停止继续加载；先按当前页面内容继续，内容不全可以 browser_navigate 再开一次。';
        }
      }
      else if (!loaded.ok) return { ok: false, error: loaded.error || '导航失败' };
    }
    if (waitMs > 0) await setTimeout(waitMs);
    await waitSettled(state);
    if (state !== currentScope().active || state.request !== request) return { ok: false, error: NAVIGATING };
    const generation = state.generation;
    const result = { ok: true, url: contents.getURL(), title: contents.getTitle() };
    // 告诉模型实际的存储方式——它曾在「长期保留」的标签里对用户说「这是无痕模式、登录不会保存」
    result.storage = String(state.policy?.partition || '').startsWith('persist:')
      ? '长期保留：登录状态写在本机磁盘，重启 FinalCheck 后仍然有效'
      : '无痕：登录状态只在内存里，关掉就清空';
    if (state.host) {
      result.embedded = true;
      result.tabId = state.tabId || null;
      // 0.39.0 P0（真机）：这里以前写死 true——「AI 报打开了、用户屏幕上没有右栏」就是这么来的。
      // 只报宿主自己记的真值（hostInfo().visible）：折叠着的右栏 / 还没上报 rect /
      // 全屏遮罩期间都是 false，结模型一个可信的观察（不然它会对用户“已经打开了”）。
      result.shownInRail = Boolean(railShowing(state));
    }
    if (observe) result.snapshot = await readSnapshot(state);
    if (state !== currentScope().active || state.request !== request || state.generation !== generation) {
      return { ok: false, error: NAVIGATING };
    }
    markSeen();
    if (loadNote) result.note = loadNote;
    const looksBroken = await runInPage(state, 'readText', { limit: 600 }).catch(() => null);
    if (looksBroken?.ok && looksBroken.total < 200 && /无效|参数错误|非法|没有.{0,6}权限|no access|invalid|not found|404|forbidden|denied/i.test(looksBroken.text)) {
      result.hint = '这一页像是报错页（参数无效 / 没权限 / 找不到）。如果地址是你自己拼的或从截图里抄的，多半是少了参数：回到上一页（browser_back）用 browser_click 点页面上的入口进去，不要据此判断用户没登录。';
    }
    return result;
  } catch (error) {
    if (state !== currentScope().active || state.request !== request) return { ok: false, error: NAVIGATING };
    throw error;
  } finally {
    if (state.request === request) state.navigating = false;
  }
}

// 0.40.1 用户真机：打开 x.com 卡了 19 分钟——loadURL 要等「全部资源加载完」才返回，没有上限；
// 直连连不上 / 有一个资源永远挂着，整个 AI 回合就一直停在「Calling browser_navigate」。
// 现在：服务器回了页面（did-navigate，主文档开始到达；同步脚本挂住时 dom-ready 根本不会来）后最多再等 LOAD_GRACE_MS；完全没响应最多等 LOAD_MAX_MS，然后停止加载并说清楚原因。
const LOAD_MAX_MS = 30000;
const LOAD_GRACE_MS = 8000;
async function raceLoad(nav, contents, { maxMs = LOAD_MAX_MS, graceMs = LOAD_GRACE_MS } = {}) {
  let onDom = null;
  const domReady = new Promise((resolve) => { onDom = resolve; try { contents.once('did-navigate', onDom); } catch { /* 拿不到事件就只靠总上限 */ } });
  const ac = new AbortController();
  const safeNav = Promise.resolve(nav).then((r) => r || { ok: true }).catch((e) => ({ ok: false, error: String(e?.message || e) }));
  const safeGrace = domReady.then(() => setTimeout(graceMs, { ok: true, partial: true }, { signal: ac.signal })).catch(() => ({ ok: true, partial: true }));
  const safeMax = setTimeout(maxMs, { timeout: true }, { signal: ac.signal }).catch(() => ({ timeout: true }));
  try {
    return await Promise.race([safeNav, safeGrace, safeMax]);
  } catch (e) {
    return { ok: false, error: String(e?.message || e) };
  } finally {
    ac.abort();
    try { contents.removeListener('did-navigate', onDom); } catch { /* 已关 */ }
  }
}

async function readSnapshot(state, { maxNodes = 220, includeText = true, query = '' } = {}) {
  const { request, generation } = state;
  const limit = Math.max(1, Math.min(2000, Math.floor(Number(maxNodes)) || 220));
  const result = await runInPage(state, 'snapshot', {
    maxNodes: limit, includeText: includeText !== false, query: String(query ?? '').trim()
  });
  if (state !== currentScope().active || state.request !== request || state.generation !== generation) {
    return { ok: false, error: NAVIGATING };
  }
  if (result?.ok === false) return result;
  if (!result) return { ok: false, error: '页面上下文已变化，请重新调用 browser_snapshot' };
  rememberRefTab(state, result.tree);
  return {
    ok: true, ...result,
    note: '可用 ref 点击和填写页面控件。'
  };
}

// 0.40 提速：ref 带着「是哪个标签的快照给的」。AI 点开新标签读完，再点列表页上的下一项时，
// 不必先 browser_tabs 切回去——直接拿列表页的 ref 点，这里自动回到那个标签执行（真机：每个作业省一轮往返）。
const refPrefix = (ref) => String(ref || '').replace(/-[^-]*$/, '');
function rememberRefTab(state, tree) {
  const m = /\[ref=([^\]\s]+)\]/.exec(String(tree || ''));
  if (!m || !state.tabId) return;
  (state.refTabs ??= new Map()).set(refPrefix(m[1]), state.tabId);
  if (state.refTabs.size > 64) state.refTabs.delete(state.refTabs.keys().next().value);
}
/** ref 属于另一个还开着的标签 → 切回去；返回说明（没切为空串）。 */
function routeRefToTab(state, ref) {
  const owner = state.refTabs?.get(refPrefix(ref));
  if (!owner || owner === state.tabId || !state.host) return '';
  const wc = state.host.contentsOf(owner);
  if (!wc || wc.isDestroyed?.()) return '';
  setWorkingTab(state, owner, wc);
  try { state.host.activateTab(owner); } catch { /* 宿主已关 */ }
  markSeen();
  return `这个 ref 属于标签「${wc.getTitle() || owner}」，已切回那个标签执行。`;
}

export async function snapshot(options) {
  const note = syncWithUser();
  if (!isOpen()) return { ok: false, error: NO_BROWSER };
  return withNote(await readSnapshot(currentScope().active, options), note);
}

function canAct(state) {
  const contents = contentsOf(state);
  if (!contents) return false;
  return !state.navigating && !contents.isLoadingMainFrame();
}

/* ---------------- 0.32.7：真实输入通道（CDP Input.*，isTrusted=true） ----------------
 * 以前点击用 element.click()、输入直接改 value / textContent 再补发脚本事件，全部是 isTrusted=false：
 *   · 检查 isTrusted 的网站、只听 pointerdown/mousedown 的组件收不到点击；
 *   · 富文本编辑器（ProseMirror / Lexical / Draft，小红书、Notion 这类）有自己的内容模型，
 *     直接改 DOM 文字等于没改，或者把编辑器搞乱。
 * 现在：页面里只做校验、滚动、找点（prepareClick / prepareType），真正的鼠标和文字由主进程通过
 * webContents.debugger 发 Input.dispatchMouseEvent / Input.insertText——走浏览器真实的输入管线，
 * 不动操作系统的鼠标键盘、也不抢 FC 窗口的焦点。
 * 只给右栏内嵌宿主用：旧的离屏隐藏窗口上 debugger 实测会超时（见上面 waitSettled 的注释），
 * 拿不到通道（离屏窗口 / 用户开着这个页面的 DevTools）时退回旧的脚本事件，并在结果里标 trusted:false。
 */
const trustedChannels = new WeakMap(); // webContents → Promise<debugger|null>

const withTimeout = (promise, ms, label) => withTimeoutBase(promise, ms, `${label} 超时`);

async function openTrustedChannel(contents) {
  const dbg = contents?.debugger;
  if (!dbg || contents.isDestroyed?.()) return null;
  try {
    if (!dbg.isAttached()) dbg.attach('1.3');
    // 页面不在操作系统焦点上时（FC 的焦点在对话框里），让它仍然认为自己有焦点：
    // 否则 focus/blur、:focus、选区相关逻辑会和真人操作时不一样。
    await withTimeout(dbg.sendCommand('Emulation.setFocusEmulationEnabled', { enabled: true }), 2000, 'CDP 握手');
    dbg.once?.('detach', () => trustedChannels.delete(contents));
    return dbg;
  } catch {
    try { if (dbg.isAttached()) dbg.detach(); } catch { /* 已断开 */ }
    return null;
  }
}

function trustedChannel(state) {
  if (!state?.host) return Promise.resolve(null);
  const contents = contentsOf(state);
  if (!contents) return Promise.resolve(null);
  const cached = trustedChannels.get(contents);
  if (cached) return cached;
  const opening = openTrustedChannel(contents);
  trustedChannels.set(contents, opening);
  opening.then((dbg) => { if (!dbg) trustedChannels.delete(contents); });
  return opening;
}

async function cdp(dbg, method, params) {
  return withTimeout(dbg.sendCommand(method, params), 5000, method);
}

async function trustedClick(dbg, x, y) {
  const at = { x: Math.round(x * 100) / 100, y: Math.round(y * 100) / 100 };
  await cdp(dbg, 'Input.dispatchMouseEvent', { type: 'mouseMoved', ...at, button: 'none', buttons: 0 });
  await cdp(dbg, 'Input.dispatchMouseEvent', { type: 'mousePressed', ...at, button: 'left', buttons: 1, clickCount: 1 });
  await cdp(dbg, 'Input.dispatchMouseEvent', { type: 'mouseReleased', ...at, button: 'left', buttons: 0, clickCount: 1 });
}

async function trustedDelete(dbg) {
  const key = { key: 'Delete', code: 'Delete', windowsVirtualKeyCode: 46, nativeVirtualKeyCode: 46 };
  await cdp(dbg, 'Input.dispatchKeyEvent', { type: 'rawKeyDown', ...key });
  await cdp(dbg, 'Input.dispatchKeyEvent', { type: 'keyUp', ...key });
}

const squash = (value) => String(value ?? '').replace(/\s+/g, ' ').trim();

const REF_SHAPE = /^e[0-9a-z]+-[0-9a-z]+$/i;
/** ref 不像 ref（#sort、.price-tab、button[type=submit]）→ 当 CSS 选择器换成 ref；返回 { ref } 或错误结果。 */
async function resolveRef(state, ref) {
  const raw = String(ref || '').trim();
  if (!raw || REF_SHAPE.test(raw)) return { ref: raw };
  const r = await runInPage(state, 'refBySelector', raw);
  if (!r) return { error: { ok: false, error: '页面上下文已变化，请重新调用 browser_snapshot' } };
  return r.ok ? { ref: r.ref } : { error: r };
}

export async function click(ref, { observe = false, label = '' } = {}) {
  const note = syncWithUser();
  if (!isOpen()) return { ok: false, error: NO_BROWSER };
  const state = currentScope().active;
  const routed = routeRefToTab(state, ref);
  if (!canAct(state)) return { ok: false, error: NAVIGATING };
  const resolved = await resolveRef(state, ref);
  if (resolved.error) return resolved.error;
  ref = resolved.ref;
  const request = state.request;
  const action = ++state.action;
  let result = null;
  // 点之前记下右栏已有的标签：点完多出来一个、且是从 AI 这个标签打开的（window.open / target=_blank），就跟过去
  const host = state.host || null;
  const tabsBefore = new Set(host ? (host.hostInfo()?.tabs || []).map((t) => String(t.id)) : []);
  const dbg = await trustedChannel(state);
  if (dbg) {
    const generation = state.generation;
    const prepared = await runInPage(state, 'prepareClick', String(ref || ''));
    if (!prepared) return { ok: false, error: '页面上下文已变化，请重新调用 browser_snapshot' };
    if (!prepared.ok) return prepared;
    if (state !== currentScope().active || state.request !== request || state.generation !== generation) {
      return { ok: false, error: NAVIGATING };
    }
    await showCursor(state, 'cursor', prepared.x, prepared.y, label || ('点「' + String(prepared.text || '').replace(/\s+/g, ' ').trim().slice(0, 24) + '」'), 'click');
    try {
      await trustedClick(dbg, prepared.x, prepared.y);
      result = { ok: true, tag: prepared.tag, text: prepared.text, trusted: true };
    } catch {
      result = null; // 通道中途失效：下面按旧方式再点一次（页面里会重新校验）
    }
  }
  if (!result) {
    result = await runInPage(state, 'click', String(ref || ''));
    if (result?.ok) result.trusted = false;
  }
  if (!result) return { ok: false, error: '页面上下文已变化，请重新调用 browser_snapshot' };
  if (result.ok && host) {
    const opened = await followNewTab(state, host, tabsBefore);
    if (opened) {
      result.newTab = opened;
      // 像人一样：点开就看到了——新页面的正文直接附上（省一次 browser_read_text 往返）
      const page = await runInPage(state, 'readText', { limit: 3000 }).catch(() => null);
      if (page?.ok) {
        result.page = { title: page.title, text: page.text, total: page.total, ...(page.more ? { more: true, nextOffset: page.nextOffset } : {}) };
      }
      result.note = `点击打开了新标签页「${opened.title || opened.url}」，已切换过去；正文前 3000 字已附在 page.text${page?.more ? '，更多用 browser_read_text 接着读' : ''}。要点原来那页上的其他项，直接用那页的 ref 点，会自动切回去。`;
    }
  }
  if (note || routed) result.followed = [note, routed].filter(Boolean).join(' ');
  if (result.ok && observe) {
    // Let Chromium begin any navigation triggered by the click before sampling.
    await setImmediate();
    const observation = await readSnapshot(state);
    if (observation.ok) observation.note = '这是点击后的即时页面状态。若结果仍在加载，可再获取页面结构。';
    result.snapshot = state.request === request && state.action === action
      ? observation : { ok: false, error: '页面已有后续操作，请调用 browser_snapshot 获取当前页面' };
  }
  return result;
}

export async function typeInto(ref, text) {
  syncWithUser();
  if (!isOpen()) return { ok: false, error: NO_BROWSER };
  const state = currentScope().active;
  routeRefToTab(state, ref);
  if (!canAct(state)) return { ok: false, error: NAVIGATING };
  const resolved = await resolveRef(state, ref);
  if (resolved.error) return resolved.error;
  state.action++;
  const target = String(resolved.ref || '');
  const value = String(text);
  await showCursor(state, 'cursorAtRef', target, '输入「' + value.slice(0, 20) + (value.length > 20 ? '…' : '') + '」');
  const dbg = await trustedChannel(state);
  if (dbg) {
    const { request, generation } = state;
    const prepared = await runInPage(state, 'prepareType', target, value);
    if (!prepared) return { ok: false, error: '页面上下文已变化，请重新调用 browser_snapshot' };
    if (!prepared.ok) return prepared;
    if (state !== currentScope().active || state.request !== request || state.generation !== generation) {
      return { ok: false, error: NAVIGATING };
    }
    let sent = false;
    try {
      if (value) await cdp(dbg, 'Input.insertText', { text: value });
      else await trustedDelete(dbg);
      sent = true;
    } catch { /* 通道失效：走下面的兜底 */ }
    if (sent) {
      const after = await runInPage(state, 'readValue', target);
      const got = String(after?.value ?? '');
      // 输入框要求完全一致；富文本编辑器可能自己加换行/占位，包含目标文字即可
      const landed = after?.ok && (prepared.editable
        ? (value ? squash(got).includes(squash(value)) : squash(got) === '')
        : got === value);
      if (landed) return { ok: true, value: got.slice(0, 40), trusted: true };
      // 真实输入没落到预期值（页面拦截/改写了输入，或控件不支持全选）：
      // 富文本编辑器不能再用脚本覆盖（会破坏它的内部内容），如实返回；普通输入框按旧方式补一次。
      if (prepared.editable) {
        return { ok: false, error: `已发送真实输入，但编辑区内容和预期不一致（现在是：${JSON.stringify(got.slice(0, 60))}）。请 browser_snapshot 查看后再决定。`, trusted: true };
      }
    }
  }
  const fallback = await runInPage(state, 'typeInto', target, value);
  if (!fallback) return { ok: false, error: '页面上下文已变化，请重新调用 browser_snapshot' };
  if (fallback.ok) fallback.trusted = false;
  return fallback;
}

export async function evaluate(expression) {
  if (!isOpen()) return { ok: false, error: NO_BROWSER };
  const contents = contentsOf(currentScope().active);
  if (!contents) return { ok: false, error: NO_BROWSER };
  // 传函数（`() => {...}`）会被调用；结果在页面里序列化成文本再回来，见 browser-eval-source.mjs。
  // 硬超时：脚本里若触发页面跳转/刷新（location.reload()、location.href=、提交表单），执行上下文会被销毁，
  // executeJavaScript 的 Promise 永远不 settle —— 真机上挂过 2 小时 13 分（界面一直 Calling browser_evaluate…），
  // 整个回合卡死。超时按普通失败返回，让模型改用 browser_click / browser_type 去做跳转。
  let raw;
  try {
    raw = await withTimeout(contents.executeJavaScript(pageEvalSource(expression)), EVAL_TIMEOUT_MS, '页面脚本');
  } catch (error) {
    const msg = String(error?.message || error);
    return {
      ok: false,
      error: msg === '页面脚本 超时'
        ? `页面脚本 ${EVAL_TIMEOUT_MS / 1000} 秒没有返回：多半是脚本触发了页面跳转/刷新（location.reload、location.href=、提交表单），执行上下文被销毁后等待永远不会结束。跳转/提交请用 browser_click / browser_type 完成，不要在 browser_evaluate 里等页面切换。`
        : msg
    };
  }
  return evalResult(raw);
}

export async function consoleMessages() {
  if (!isOpen()) return { ok: false, error: NO_BROWSER };
  return { ok: true, messages: currentScope().active.messages.slice() };
}

export async function screenshot() {
  syncWithUser();
  if (!isOpen()) return { ok: false, error: NO_BROWSER };
  const contents = contentsOf(currentScope().active);
  if (!contents) return { ok: false, error: NO_BROWSER };
  await showCursor(currentScope().active, 'hideCursor');
  // PoC 实测：WebContentsView 的 wc 照样能 capturePage（内嵌宿主下 AI 截图不受影响）
  // 0.33.6：后台标签（藏着的视图不绘制）capturePage 会一直挂住 —— 限时，并告诉 AI 用快照/读文字取证
  let img;
  try { img = await withTimeout(contents.capturePage(), 5000, '截图'); } catch { img = null; }
  if (!img || img.isEmpty()) {
    // 0.33.9：窗口被别的窗口挡住 / 在后台时 Chromium 不绘制，capturePage 是空图；
    // 走 CDP 让渲染器专门出一帧（挂着调试器的内嵌标签都有）
    try {
      const dbg = contents.debugger;
      if (dbg?.isAttached?.()) {
        const r = await withTimeout(dbg.sendCommand('Page.captureScreenshot', { format: 'png' }), 5000, '截图');
        const buf = r?.data ? Buffer.from(r.data, 'base64') : null;
        // PNG 头：IHDR 宽高在第 16–23 字节
        if (buf && buf.length > 24) return { ok: true, buf, mime: 'image/png', width: buf.readUInt32BE(16), height: buf.readUInt32BE(20) };
      }
    } catch { /* 退回下面的提示 */ }
    return { ok: false, error: '截图失败：这个标签现在没显示在右栏（并行的后台标签不绘制）。用 browser_snapshot / browser_evaluate 读页面文字取证。' };
  }
  return { ok: true, buf: img.toPNG(), mime: 'image/png', ...img.getSize() };
}

/* ---------------- 0.32.0：右栏多标签（内嵌宿主专属） ---------------- */

/** AI 工作标签和用户查看的标签分别保留。 */
/** 点击后有没有从 AI 标签开出新标签；有就切过去（等页面稳定）。返回 {id,url,title} 或 null。 */
async function followNewTab(state, host, tabsBefore) {
  for (let i = 0; i < 6; i++) {
    await setTimeout(i === 0 ? 80 : 120);
    let info;
    try { info = host.hostInfo(); } catch { return null; }
    const fresh = (info?.tabs || []).find((t) => !tabsBefore.has(String(t.id)) && String(t.openerId || '') === String(state.tabId || ''));
    if (!fresh) continue;
    const wc = host.contentsOf(fresh.id);
    if (!wc) return null;
    setWorkingTab(state, String(fresh.id), wc);
    try { host.activateTab(fresh.id); } catch { /* 宿主已关 */ }
    markSeen();
    await waitSettled(state, 3000);
    // 用户的视线跟着跳到了新标签：鼠标也在新页面上出现，告诉人「刚才那一下打开了这个」
    await showCursor(state, 'cursor', 120, 90, '已打开「' + String(wc.getTitle() || '新标签').slice(0, 24) + '」');
    return { id: String(fresh.id), url: wc.getURL(), title: wc.getTitle() };
  }
  return null;
}

/** 0.40：读当前页正文（分页）。比快照完整：长题干、文章、表格里的字都在。 */
export async function readText({ offset = 0, limit = 8000 } = {}) {
  const note = syncWithUser();
  if (!isOpen()) return { ok: false, error: NO_BROWSER };
  const state = currentScope().active;
  const r = await runInPage(state, 'readText', { offset, limit });
  if (!r) return { ok: false, error: '页面上下文已变化，请稍后再读' };
  return withNote(r, note);
}

/** 0.40：像人一样滚动（真实滚轮事件，页面里的滚动区也能滚）；传 ref 就把那个元素滚到中间。 */
export async function scroll({ direction = 'down', amount = 1, ref = '' } = {}) {
  const note = syncWithUser();
  if (!isOpen()) return { ok: false, error: NO_BROWSER };
  const state = currentScope().active;
  if (!canAct(state)) return { ok: false, error: NAVIGATING };
  if (ref) {
    const resolved = await resolveRef(state, ref);
    if (resolved.error) return resolved.error;
    const r = await runInPage(state, 'scrollToRef', String(resolved.ref));
    if (!r?.ok) return r || { ok: false, error: '页面上下文已变化，请重新调用 browser_snapshot' };
    await showCursor(state, 'cursor', r.x, r.y, '滚到「' + String(r.text || '').replace(/\s+/g, ' ').trim().slice(0, 20) + '」');
    return withNote({ ok: true, scrolledTo: String(ref) }, note);
  }
  const vp = await runInPage(state, 'viewport');
  if (!vp?.ok) return { ok: false, error: '页面上下文已变化' };
  const steps = Math.max(1, Math.min(10, Math.floor(Number(amount)) || 1));
  const sign = /up|上/.test(String(direction)) ? -1 : 1;
  const dy = sign * Math.round(vp.height * 0.85) * steps;
  const x = Math.round(vp.width / 2);
  const y = Math.round(vp.height / 2);
  await showCursor(state, 'cursor', x, y, sign > 0 ? '向下滚动' : '向上滚动');
  const dbg = await trustedChannel(state);
  let sent = false;
  if (dbg) {
    try { await cdp(dbg, 'Input.dispatchMouseEvent', { type: 'mouseWheel', x, y, deltaX: 0, deltaY: dy }); sent = true; } catch { /* 走兜底 */ }
  }
  if (!sent) await runInPage(state, 'scrollFallback', dy);
  await setTimeout(160);
  const after = await runInPage(state, 'viewport');
  const moved = after?.ok ? after.scrollY !== vp.scrollY : true;
  return withNote({
    ok: true, scrollY: after?.scrollY, maxY: after?.maxY,
    ...(after?.ok && after.scrollY >= after.maxY ? { atBottom: true } : {}),
    ...(!moved ? { note: '整页没有滚动：可能已经到头，或内容在页面里的某个滚动区里（滚轮已发给页面中间那块）。用 browser_read_text 可以直接读全文，不必一屏屏滚。' } : {})
  }, note);
}

const KEYS = {
  enter: ['Enter', 'Enter', 13, '\r'], escape: ['Escape', 'Escape', 27], esc: ['Escape', 'Escape', 27], tab: ['Tab', 'Tab', 9],
  backspace: ['Backspace', 'Backspace', 8], delete: ['Delete', 'Delete', 46], space: [' ', 'Space', 32, ' '],
  arrowdown: ['ArrowDown', 'ArrowDown', 40], arrowup: ['ArrowUp', 'ArrowUp', 38], arrowleft: ['ArrowLeft', 'ArrowLeft', 37], arrowright: ['ArrowRight', 'ArrowRight', 39],
  pagedown: ['PageDown', 'PageDown', 34], pageup: ['PageUp', 'PageUp', 33], home: ['Home', 'Home', 36], end: ['End', 'End', 35]
};
/** 0.40：按一个键（回车提交、Esc 关弹窗、Tab 换焦点、方向键选下拉项…），发真实键盘事件。 */
/** 0.40.1：把鼠标停在元素上（真实 mouseMoved），给「移上去才展开」的下拉菜单用；之后快照拿菜单项 ref 再点。 */
export async function hover(ref, { label = '' } = {}) {
  const note = syncWithUser();
  if (!isOpen()) return { ok: false, error: NO_BROWSER };
  const state = currentScope().active;
  const routed = routeRefToTab(state, ref);
  if (!canAct(state)) return { ok: false, error: NAVIGATING };
  const resolved = await resolveRef(state, ref);
  if (resolved.error) return resolved.error;
  ref = resolved.ref;
  const dbg = await trustedChannel(state);
  if (!dbg) return { ok: false, error: '这个页面拿不到真实鼠标通道，试试 browser_click 直接点' };
  const prepared = await runInPage(state, 'prepareClick', String(ref || ''));
  if (!prepared) return { ok: false, error: '页面上下文已变化，请重新调用 browser_snapshot' };
  if (!prepared.ok) return prepared;
  await showCursor(state, 'cursor', prepared.x, prepared.y, label || ('指向「' + squash(prepared.text).slice(0, 24) + '」'));
  try {
    await cdp(dbg, 'Input.dispatchMouseEvent', { type: 'mouseMoved', x: prepared.x, y: prepared.y, button: 'none', buttons: 0 });
  } catch (e) { return { ok: false, error: String(e?.message || e) }; }
  await setTimeout(350);
  const observation = await readSnapshot(state, { maxNodes: 160 }).catch(() => null);
  return withNote({ ok: true, x: Math.round(prepared.x), y: Math.round(prepared.y), ...(observation?.ok ? { snapshot: observation } : {}),
    note: '鼠标已停在这里；展开的菜单项在 snapshot 里，直接用它们的 ref 点（鼠标停着菜单不会收起）。', ...(routed ? { followed: routed } : {}) }, note);
}

export async function pressKey(key) {
  const note = syncWithUser();
  if (!isOpen()) return { ok: false, error: NO_BROWSER };
  const state = currentScope().active;
  if (!canAct(state)) return { ok: false, error: NAVIGATING };
  const k = KEYS[String(key || '').toLowerCase().replace(/[\s_-]/g, '')];
  if (!k) return { ok: false, error: `不支持的按键：${key}。可用：${Object.keys(KEYS).join(' / ')}` };
  const dbg = await trustedChannel(state);
  if (!dbg) return { ok: false, error: '当前页面拿不到真实键盘通道' };
  const [name, code, vk, text] = k;
  const tabsBefore = new Set(state.host ? (state.host.hostInfo()?.tabs || []).map((t) => String(t.id)) : []);
  try {
    await cdp(dbg, 'Input.dispatchKeyEvent', { type: text ? 'keyDown' : 'rawKeyDown', key: name, code, windowsVirtualKeyCode: vk, nativeVirtualKeyCode: vk, ...(text ? { text, unmodifiedText: text } : {}) });
    await cdp(dbg, 'Input.dispatchKeyEvent', { type: 'keyUp', key: name, code, windowsVirtualKeyCode: vk, nativeVirtualKeyCode: vk });
  } catch (e) { return { ok: false, error: String(e?.message || e) }; }
  await waitSettled(state, 1500);
  const opened = state.host ? await followNewTab(state, state.host, tabsBefore) : null;
  const contents = contentsOf(state);
  return withNote({ ok: true, key: name, url: contents?.getURL(), title: contents?.getTitle(), ...(opened ? { newTab: opened } : {}) }, note);
}

/** 0.40：后退到上一页（像点浏览器的 ←）。 */
export async function back() {
  const note = syncWithUser();
  if (!isOpen()) return { ok: false, error: NO_BROWSER };
  const state = currentScope().active;
  const contents = contentsOf(state);
  const hist = contents?.navigationHistory;
  const can = hist?.canGoBack ? hist.canGoBack() : contents?.canGoBack?.();
  if (!can) return withNote({ ok: false, error: '这个标签没有上一页了' }, note);
  state.request++;
  if (hist?.goBack) hist.goBack(); else contents.goBack();
  await setTimeout(150);
  await waitSettled(state, 3000);
  return withNote({ ok: true, url: contents.getURL(), title: contents.getTitle() }, note);
}

/** 0.40：AI 看右栏的标签 / 切过去 / 关掉。 */
export function aiTabs({ action = 'list', id = '' } = {}) {
  const note = syncWithUser();
  const host = ensureViewHost();
  if (!host) return { ok: false, error: '当前没有右栏浏览器' };
  const info = host.hostInfo();
  if (action === 'switch') {
    // 顶上的 syncWithUser 已经在「AI 还没开过浏览器」时接管了用户正看的标签，这里一定有工作状态可切
    if (!currentScope().active) return { ok: false, error: '右栏还没有打开任何页面' };
    const r = switchTabTo(String(id));
    markSeen();
    return r.ok ? { ok: true, aiTab: activeTabId() } : r;
  }
  if (action === 'close') { const r = closeTab(String(id)); markSeen(); return r; }
  return withNote({
    ok: true,
    tabs: (info.tabs || []).map((t) => ({ id: String(t.id), title: t.title || '', url: t.url || '', viewing: String(t.id) === String(info.activeId), ai: String(t.id) === String(activeTabId()) })),
    note: 'viewing = 用户在右栏正看着的标签；ai = 你正在操作的标签。'
  }, note);
}

export function activeTabId() {
  return currentScope().active?.tabId || null;
}

export function listTabs() {
  const host = ensureViewHost();
  if (!host) return { ok: true, embedded: false, tabs: [], activeId: null };
  const info = host.hostInfo();
  return { ok: true, embedded: true, tabs: info.tabs, activeId: info.activeId, visible: info.visible };
}

/** 用户打开标签只改变用户正在看的页面。空地址创建空白页。 */
export async function openTab(url, policy = null) {
  const host = ensureViewHost();
  if (!host) return { ok: false, error: '当前不在右栏浏览器模式' };
  const raw = String(url ?? '').trim();
  let target = '';
  if (raw) {
    try { target = assertNavigableUrl(raw); }
    catch (e) { return { ok: false, error: String(e?.message || e) }; }
  }
  const scope = currentScope();
  const { active, activePolicy } = scope;
  // 0.33.4 用户反馈：选了「长期保留」，自己点 ＋ 开的标签却是无痕（全局默认），登录记录像是没了。
  // 修在调用方：ipc 传进来的 policy 现在是「本会话选过的模式」（没选过才是全局默认），这里照它来。
  const partition = partitionFor(scope, policy?.partition || active?.policy?.partition || activePolicy.partition);
  const r = await host.newTab({ url: target, partition });
  if (!r.ok) return r;
  return { ok: true, id: r.id, tab: r.tab, blank: !target };
}

/** 打开或复用已有同 URL 标签：HTML 产物重复打开时直接切回对应标签，避免无限新建。 */
export async function openOrFocusTab(url, policy = null) {
  const host = ensureViewHost();
  if (!host) return { ok: false, error: '当前不在右栏浏览器模式' };
  const raw = String(url ?? '').trim();
  if (!raw) return openTab('', policy);
  let target = '';
  try { target = assertNavigableUrl(raw); }
  catch (e) { return { ok: false, error: String(e?.message || e) }; }
  const existing = findTabByUrl(host.getState?.(), target);
  if (existing) {
    const r = host.activateTab(existing.id);
    if (!r.ok) return r;
    return { ok: true, id: existing.id, tab: existing, reused: true, url: target };
  }
  const r = await openTab(target, policy);
  return r?.ok ? { ...r, reused: false, url: target } : r;
}

function setWorkingTab(state, id, wc) {
  state.request++;
  state.generation++;
  state.navigating = false;
  state.messages.length = 0;
  state.contents = wc;
  state.tabId = id;
  if (wc) bindPageEvents(state, wc);
}

/** AI 主动选工作目标。 */
export function switchTabTo(id) {
  const active = currentScope().active;
  if (!active?.host) return { ok: false, error: '当前不在右栏浏览器模式' };
  const wc = active.host.contentsOf(id);
  if (!wc) return { ok: false, error: '标签没有可用的 webContents' };
  const r = active.host.activateTab(id);
  if (!r.ok) return r;
  if (active.tabId !== String(id)) setWorkingTab(active, String(id), wc);
  return r;
}

/** 用户选择当前可见标签，保留 AI 工作目标。 */
export function viewTab(id) {
  const host = ensureViewHost();
  if (!host) return { ok: false, error: '当前不在右栏浏览器模式' };
  const r = host.activateTab(id);
  if (!r.ok) return r;
  return { ok: true, activeId: r.activeId, viewing: String(id), aiTab: activeTabId() };
}

/** 地址栏始终按点击时选中的标签路由。 */
export async function gotoTab(id, url) {
  const host = ensureViewHost();
  if (!host || !id) return { ok: false, error: '没有可用标签' };
  const r = await host.navigateTab(id, assertNavigableUrl(url), { activate: false });
  return r.ok ? { ...r, tabId: r.id, embedded: true } : r;
}

export function reloadTab(id, opts = {}) {
  const host = ensureViewHost();
  return host?.reloadTab(id, opts) || { ok: false, error: '没有可用标签' };
}

/** 0.33.4：右栏工具条的后退 / 前进 / 停止 */
export function navTab(id, dir) {
  const host = ensureViewHost();
  if (!host?.navHistory) return { ok: false, error: '没有可用标签' };
  return host.navHistory(String(id), String(dir));
}

export function tabFocusInfo() {
  const host = ensureViewHost();
  return { ok: true, embedded: Boolean(host), aiTab: activeTabId(), viewing: host?.hostInfo().activeId || null };
}

export function closeTab(id) {
  const host = ensureViewHost();
  if (!host) return { ok: false, error: '当前不在右栏浏览器模式' };
  const active = currentScope().active;
  const closing = String(id);
  const r = host.closeTabById(closing);
  if (!r.ok) return r;
  const nextId = r.state?.activeId || null;
  if (active?.tabId === closing) {
    setWorkingTab(active, nextId, nextId ? host.contentsOf(nextId) : null);
  }
  return { ok: true, activeId: nextId, aiTab: activeTabId() };
}

/** 明确关闭浏览器面板，销毁该面板的全部页面。 */
export function closePanel() {
  const host = ensureViewHost();
  if (!host) return { ok: false, error: '当前不在右栏浏览器模式' };
  const scope = currentScope();
  if (scope.active?.host) scope.active = null;
  return host.clearTabs();
}

export function releaseSession(sessionId) {
  scopeContext.run(sessionId ?? null, close);
  scopes.delete(sessionId ?? null);
  // 0.32.7：会话没了，它派生的无痕存储一起清掉（内存 partition 不清会一直占着到进程退出）
  const own = sessionPartition(PARTITION_ONESHOT, sessionId);
  if (own !== PARTITION_ONESHOT) {
    // 动态取 session：静态命名导入会让只模拟了 BrowserWindow 的测试替身在加载时就失败
    import('electron')
      .then((mod) => (mod.session ?? mod.default?.session)?.fromPartition(own).clearStorageData())
      .catch(() => { /* 无 Electron（测试台）/ 已清 */ });
  }
}

export function closeAll() {
  for (const [key, scope] of scopes) {
    scopeContext.run(scope.agent ? { key, sessionId: scope.sessionId, agent: scope.agent, isolate: scope.isolate } : key, close);
  }
  scopes.clear();
}

// Kept callable for older consumers. The listener is attached before navigation.
export async function installConsoleHook() {}
