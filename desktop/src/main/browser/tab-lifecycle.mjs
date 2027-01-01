// 右栏多标签管理与会话作用域释放（从 ../browser-use.mjs 拆出；零环子模块）
import { sessionPartition, PARTITION_ONESHOT } from '../browser-session.mjs';

export function createTabLifecycle({
  scopeContext,
  scopes,
  currentScope,
  ensureViewHost,
  assertNavigableUrl,
  syncWithUser,
  markSeen,
  withNote,
  setWorkingTab,
  switchTabTo,
  close
}) {
  function activeTabId() {
    return currentScope().active?.tabId || null;
  }

  function listTabs() {
    const host = ensureViewHost();
    if (!host) return { ok: true, embedded: false, tabs: [], activeId: null };
    const info = host.hostInfo();
    return { ok: true, embedded: true, tabs: info.tabs, activeId: info.activeId, visible: info.visible };
  }

  function viewTab(id) {
    const host = ensureViewHost();
    if (!host) return { ok: false, error: '当前不在右栏浏览器模式' };
    const r = host.activateTab(id);
    if (!r.ok) return r;
    return { ok: true, activeId: r.activeId, viewing: String(id), aiTab: activeTabId() };
  }

  async function gotoTab(id, url) {
    const host = ensureViewHost();
    if (!host || !id) return { ok: false, error: '没有可用标签' };
    const r = await host.navigateTab(id, assertNavigableUrl(url), { activate: false });
    return r.ok ? { ...r, tabId: r.id, embedded: true } : r;
  }

  function reloadTab(id, opts = {}) {
    const host = ensureViewHost();
    return host?.reloadTab(id, opts) || { ok: false, error: '没有可用标签' };
  }

  function navTab(id, dir) {
    const host = ensureViewHost();
    if (!host?.navHistory) return { ok: false, error: '没有可用标签' };
    return host.navHistory(String(id), String(dir));
  }

  function tabFocusInfo() {
    const host = ensureViewHost();
    return { ok: true, embedded: Boolean(host), aiTab: activeTabId(), viewing: host?.hostInfo().activeId || null };
  }

  function closeTab(id) {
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

  function aiTabs({ action = 'list', id = '' } = {}) {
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

  function closePanel() {
    const host = ensureViewHost();
    if (!host) return { ok: false, error: '当前不在右栏浏览器模式' };
    const scope = currentScope();
    if (scope.active?.host) scope.active = null;
    return host.clearTabs();
  }

  function releaseSession(sessionId) {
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

  function closeAll() {
    for (const [key, scope] of scopes) {
      scopeContext.run(scope.agent ? { key, sessionId: scope.sessionId, agent: scope.agent, isolate: scope.isolate } : key, close);
    }
    scopes.clear();
  }

  return {
    aiTabs,
    activeTabId,
    listTabs,
    viewTab,
    gotoTab,
    reloadTab,
    navTab,
    tabFocusInfo,
    closeTab,
    closePanel,
    releaseSession,
    closeAll
  };
}
