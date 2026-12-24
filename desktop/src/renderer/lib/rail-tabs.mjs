// 0.32.0：右栏多标签的纯逻辑（无 React、无 DOM，可直测）。
//
// 目标形态（用户给的那张 ZCode 右栏）：顶部一条 tab 条，可同时开
//   · 产物预览（html/png/pdf/…）—— 一个产物一个 tab
//   · 内嵌浏览器（多个网页标签在它内部）—— 右栏里只有一个「浏览器」tab
//   · 子代理会话 —— 一个步骤一个 tab
// 然后随便切、随便关。
//
// 为什么单独抽出来：这三类内容以前是「互斥的两个面板」（step 优先、artifact 次之），
// 现在要并存，归约规则（开/切/关/同键复用/回落）必须能被单测钉住，
// 否则很容易出现「关了浏览器 tab 却把产物也关了」这类回归。

// 0.33.9：用户可以自己打开右栏（顶栏按钮 / 标签条上的 +）——
//   launcher = 「新标签」页（选浏览器 / 文件 / 后台任务）；files = 项目文件搜索 + 预览；tasks = 后台任务终端
// 0.42.0：Super-Agent（总控）—— 右栏里的总控看板，全局只有一个 tab（singleton）
export const RAIL_KINDS = Object.freeze(['artifact', 'browser', 'subagent', 'launcher', 'files', 'tasks', 'superagent']);
const SINGLETON_KINDS = new Set(['launcher', 'files', 'tasks', 'superagent']);

/** tab 的唯一键：同一类 + 同一目标 = 同一个 tab（重复打开只是切过去，不堆重复 tab） */
export function railTabKey({ kind, artifactPath = '', stepId = '', payload = null } = {}) {
  if (kind === 'browser') return 'browser';
  if (SINGLETON_KINDS.has(kind)) return kind;
  if (kind === 'artifact') {
    // 产物路径既可能在顶层（调用方便利写法），也可能在 payload（渲染层统一存放）
    const p = String(artifactPath || payload?.path || '').trim();
    return `artifact:${p}`;
  }
  if (kind === 'subagent') {
    // 子代理的 stepId 通常在 payload 里（openStep 的对象结构）；两处都认，别只读顶层
    const id = String(stepId || payload?.stepId || '').trim();
    return `subagent:${id}`;
  }
  return '';
}

export function emptyRail() {
  return { tabs: [], activeKey: null };
}

export function railTabByKey(rail, key) {
  if (!rail || !Array.isArray(rail.tabs)) return null;
  return rail.tabs.find((t) => t.key === String(key)) || null;
}

export function activeRailTab(rail) {
  return rail ? railTabByKey(rail, rail.activeKey) : null;
}

/**
 * 打开（或切到）一个右栏 tab。
 * 已有的同键 tab 不会重复创建——只把它设为活动（用户/AI 反复触发同一条不会堆 tab）。
 * @returns {{ok:true, rail, tab, existed:boolean}}
 */
export function openRailTab(rail, tab) {
  const cur = rail && Array.isArray(rail.tabs) ? rail : emptyRail();
  const kind = String(tab?.kind || '');
  if (!RAIL_KINDS.includes(kind)) return { ok: false, error: `不认识的右栏 tab 类型：${kind}`, rail: cur };
  const key = String(tab?.key || railTabKey(tab)).trim();
  if (!key) return { ok: false, error: 'tab 缺少 key', rail: cur };
  const existing = railTabByKey(cur, key);
  if (existing) {
    return { ok: true, rail: cur.activeKey === key ? cur : { ...cur, activeKey: key }, tab: existing, existed: true };
  }
  const entry = {
    key,
    kind,
    title: String(tab?.title || ''),
    // 各类型自己的载荷（渲染层用）：artifact → path；browser → 无；subagent → stepId/name/role
    payload: tab?.payload && typeof tab.payload === 'object' ? { ...tab.payload } : {}
  };
  return { ok: true, rail: { tabs: [...cur.tabs, entry], activeKey: key }, tab: entry, existed: false };
}

/** 切到某个已有 tab（不存在则保持原状并报错）。 */
export function activateRailTab(rail, key) {
  const cur = rail || emptyRail();
  const found = railTabByKey(cur, key);
  if (!found) return { ok: false, error: `tab 不存在：${key}`, rail: cur };
  return { ok: true, rail: cur.activeKey === found.key ? cur : { ...cur, activeKey: found.key }, tab: found };
}

/**
 * 关掉一个 tab，并把活动 tab 回落到邻居。
 * 全关光 → activeKey=null（右栏整体是否收起由调用方决定）。
 */
export function closeRailTab(rail, key) {
  const cur = rail || emptyRail();
  const want = String(key ?? '');
  const idx = cur.tabs.findIndex((t) => t.key === want);
  if (idx < 0) return { ok: false, error: `tab 不存在：${want}`, rail: cur };
  const remaining = cur.tabs.filter((_, i) => i !== idx);
  let activeKey = cur.activeKey;
  if (cur.activeKey === want) {
    const neighbor = remaining[idx] || remaining[idx - 1] || null;
    activeKey = neighbor ? neighbor.key : null;
  }
  return { ok: true, rail: { tabs: remaining, activeKey }, closedKey: want };
}

/** 更新标题（产物加载完、页面标题变化、子代理跑完）。key 不存在时不改状态。 */
export function patchRailTab(rail, key, patch = {}) {
  const cur = rail || emptyRail();
  const want = String(key ?? '');
  const found = railTabByKey(cur, want);
  if (!found) return { ok: false, error: `tab 不存在：${want}`, rail: cur };
  const title = typeof patch.title === 'string' && patch.title ? patch.title : found.title;
  const changedPayload = Object.entries(patch.payload || {}).filter(([key, value]) => !Object.is(found.payload?.[key], value));
  if (title === found.title && changedPayload.length === 0) return { ok: true, rail: cur };
  const payload = changedPayload.length ? { ...found.payload, ...Object.fromEntries(changedPayload) } : found.payload;
  const tabs = cur.tabs.map((tab) => (tab === found ? { ...tab, title, payload } : tab));
  return { ok: true, rail: { ...cur, tabs } };
}

/**
 * 会话切换时要清掉哪些 tab：子代理 tab 属于具体会话，切走就不该继续挂在那儿；
 * 产物与浏览器则不跟会话走（产物是文件、浏览器是进程级页面）。
 */
/**
 * 切会话时的右栏处理。
 *
 * ⚠️ 0.32.4 修正（用户两次强调「我切了会话，这个右边栏还是保留，这个问题给我记好了，以后不要再犯」）：
 * 旧实现只清子代理 tab，注释里写着「产物与浏览器 tab 留着」——那是错的。
 * **右栏内容属于当前会话**：切走时旧会话的产物/浏览器/子代理 tab 都必须收起来，
 * 切回来再恢复（恢复由调用方用 railBySessionRef 做，见 App.jsx）。
 *
 * 所以这个函数现在做两件事：
 *   ① 返回「这个会话应有的右栏」（从缓存里取，没缓存就是空）
 *   ② 提供 pruneForSession 兼容旧行为（只清子代理 tab）——**不再用于切会话**
 *
 * @param {{tabs:Array, activeKey:string|null}|null} cached 该会话上次保存的右栏
 */
export function railForSession(cached) {
  if (!cached || !Array.isArray(cached.tabs)) return emptyRail();
  // 深拷贝一层：调用方 setRail 后不会再改到缓存里的对象
  return { tabs: cached.tabs.map((t) => ({ ...t, payload: { ...(t.payload || {}) } })), activeKey: cached.activeKey || null };
}

/** 存档时用：把当前右栏存成可恢复的快照。 */
export function snapshotRail(rail) {
  if (!rail || !Array.isArray(rail.tabs)) return emptyRail();
  return { tabs: rail.tabs.map((t) => ({ ...t, payload: { ...(t.payload || {}) } })), activeKey: rail.activeKey || null };
}

/**
 * 只清掉属于其它会话的子代理 tab（保留同会话的）。
 * 保留给「同一会话内切换视图」这类场景；**切会话请用 railForSession**。
 */
export function pruneForSession(rail, sessionId) {
  const cur = rail || emptyRail();
  const kept = cur.tabs.filter((t) => {
    if (t.kind !== 'subagent') return true;
    const owner = t.payload?.sessionId;
    if (owner == null) return true;          // 草稿会话的子代理 tab 不绑定会话
    return String(owner) === String(sessionId ?? '');
  });
  if (kept.length === cur.tabs.length) return { rail: cur, changed: false };
  const activeStill = kept.some((t) => t.key === cur.activeKey);
  const activeKey = activeStill ? cur.activeKey : (kept[kept.length - 1]?.key || null);
  return { rail: { tabs: kept, activeKey }, changed: true };
}

/**
 * 0.32.6：**确保**右栏里有一个浏览器 tab，但不抢用户正在看的那一页。
 *
 * 为什么要单独一个函数（这是「开了浏览器就点不了图片」的完整根因，0.32.5 实测抓到的）：
 * `openRailTab` 的语义是「打开**或切到**」——它每次都把 activeKey 设成目标 tab。
 * 而浏览器 tab 会从多条通道被**反复**通知「有个页面」：
 *   ① AI 的 browser_navigate ／ 用户输网址（browser-goto 成功后主进程推 browser-rail-open）
 *   ② 工具层的 browser-rail-open（agent-event）
 * 只要其中任何一条在用户点了 PNG 之后到达，就会把他从产物 tab 拽回浏览器 tab
 * ——实测：点 chip 后产物 tab 确实开出来了，但 6.5s 内 activeKind 变回 'browser'。
 * （Codex 侧把 window.open 接到宿主内部就不推 rail-open，因此绕开了其中一条路径，
 *   但 ① 这条仍然存在，所以合并时把这个函数补回来。）
 *
 * 语义（与用户的预期一致）：
 *   · 右栏还没有浏览器 tab（= AI/用户第一次开网页）→ 开一个并**切过去**（用户要看见）
 *   · 已经有浏览器 tab（= 后续通知）→ 只更新载荷（当前页标题等），**不动 activeKey**
 */
export function ensureBrowserRailTab(rail, payload = {}) {
  const cur = rail || emptyRail();
  const existing = cur.tabs.find((t) => t.kind === 'browser');
  if (!existing) return openRailTab(cur, { kind: 'browser', payload }).rail;
  // 合并载荷：空值（null / undefined / ''）不覆盖已有值——
  // 主进程推的 pageTitle 常常是空串，直接展开会把「哈尔滨理工大学(学生)」清成空白。
  const merged = { ...(existing.payload || {}) };
  let changed = false;
  for (const [k, v] of Object.entries(payload || {})) {
    if (v == null || v === '') continue;
    if (merged[k] === v) continue;
    merged[k] = v;
    changed = true;
  }
  if (!changed) return cur;                     // 没有任何变化 → 同一引用（零重渲染）
  return { ...cur, tabs: cur.tabs.map((t) => (t.key === existing.key ? { ...t, payload: merged } : t)) };
}

/**
 * 0.39.0 P0（真机）：AI 报「浏览器打开了」，用户屏幕上却压根没有右栏。
 *
 * 根因不在「tab 没加进去」，而在**右栏折叠着**：折叠态是 38px 窄条
 * （localStorage fc.railCollapsed='1'，重启保持），ensureBrowserRailTab 把浏览器 tab
 * 加进了 rail，却没有任何地方把 railCollapsed 置回 false —— 用户看到的还是一根窄条，
 * 于是「提醒了也不一定弄好」。App 里 artifact-present 那条通道一直有
 * setRailCollapsed(false)，两条浏览器 rail-open 通道都没有。
 *
 * 「开网页时右栏该怎么变」写成纯函数，两条通道共用：
 *   · rail：走 ensureBrowserRailTab 的语义（已有浏览器 tab 就不抢用户正在看的产物/图片）
 *   · expand：右栏折叠着就必须展开（调用方 setRailCollapsed(false)）
 * @returns {{rail: object, expand: boolean}}
 */
export function browserRailOpen(rail, { collapsed = false, payload = {} } = {}) {
  return { rail: ensureBrowserRailTab(rail, payload), expand: collapsed === true };
}

/** 右栏是否该显示（有 tab 就显示，全关就收起）。 */
export function shouldShowRail(rail) {
  return Boolean(rail && Array.isArray(rail.tabs) && rail.tabs.length > 0);
}

/** 给 tab 条的显示文案（浏览器 tab 要显示当前网页标题，而不是干巴巴「浏览器」）。 */
export function railTabLabel(tab) {
  const kind = String(tab?.kind || '');
  if (kind === 'browser') return String(tab?.payload?.pageTitle || '').trim() || '浏览器';
  if (kind === 'artifact') return String(tab?.title || '').trim() || '产物';
  if (kind === 'subagent') return String(tab?.title || '').trim() || '子代理';
  if (kind === 'launcher') return '新标签';
  if (kind === 'files') return '文件';
  if (kind === 'tasks') return '后台任务';
  if (kind === 'superagent') return 'Super-Agent';
  return String(tab?.title || '').trim() || '面板';
}

/**
 * 0.33.9 打开「新标签」页（已经开着就切过去）。
 */
export function openLauncherTab(rail) {
  return openRailTab(rail, { kind: 'launcher' }).rail;
}

/**
 * 0.42.0 打开 Super-Agent（总控）看板 tab（已经开着就切过去）。
 * superagent 是 singleton kind（railTabKey 直接返回 kind），所以全局只占一个 tab。
 * @returns {{tabs:Array, activeKey:string|null}} 新的 rail 状态
 */
export function openSuperAgentTab(rail) {
  return openRailTab(rail, { kind: 'superagent' }).rail;
}

/**
 * 0.33.9 在「新标签」页里选了一项：新标签页让位给选中的那一项（和浏览器的新标签页一样，不留空白页）。
 * 选中的已经开着 → 关掉新标签页、切过去。
 */
export function chooseFromLauncher(rail, tab) {
  const cur = rail || emptyRail();
  const withoutLauncher = railTabByKey(cur, 'launcher') ? closeRailTab(cur, 'launcher').rail : cur;
  const opened = openRailTab(withoutLauncher, tab);
  return opened.ok ? opened.rail : cur;
}
