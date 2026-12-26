// 右侧面板（产物预览 / 子代理过程）的宽度策略。
//
// 问题（用户 2026-11-19 实机截图）：右栏是并排 flex，宽度上限写死成「窗口 72%」。
// 1010px 窗口 → 右栏可占 727px，侧栏 212px，正文只剩 71px——主区被压没了。
//
// 用户定案：**不要浮层/抽屉/遮罩**（抽屉会盖住正文，中间也滑不动）。
// 就保持并排，但**收缩右栏宽度**，让正文始终有一块能用的地方。
// 所以这里只算「右栏最多能占多宽」，不再有第二套浮层布局。
//
// 纯函数，无 DOM 依赖，供 App / 面板与单测共用。

/** 侧栏宽度（与 Sidebar.jsx 的 w-[212px] 一致） */
export const SIDEBAR_WIDTH = 212;
/** 正文最少要保留的宽度。窄窗口下右栏必须让位到这个下限之上。 */
export const MIN_MAIN_WIDTH = 420;
/** 右栏自身的最小可用宽度（再窄就没法看内容了，此时允许正文进一步压缩） */
export const MIN_PANEL_WIDTH = 300;
/**
 * 0.32.4：右栏的**绝对上限**（像素）。
 * 用户实测：「这个边框的宽和窄都要限制，一定要把完整页面横向显示出来」——
 * 没有上限时，用户可以把右栏拖得极宽（窗口多宽就给多宽），网页反而被拉成一条。
 * 1280 是常见桌面网页的设计宽度下限：右栏给到这个数，主流站点的横向布局就能完整排开。
 */
export const MAX_PANEL_WIDTH = 1280;
/** 浏览器 tab 的推荐宽度：至少给到这个数，网页才不至于挤成手机版 */
export const BROWSER_RAIL_PREFERRED = 900;

/** 并排模式下右栏允许的最大宽度 = 窗口 − 侧栏 − 正文最小宽，再与绝对上限取小 */
export function maxRailWidth(windowWidth, { sidebar = SIDEBAR_WIDTH, minMain = MIN_MAIN_WIDTH, cap = MAX_PANEL_WIDTH } = {}) {
  const w = Number(windowWidth) || 0;
  return Math.max(0, Math.min(Math.round(w - sidebar - minMain), Math.round(cap)));
}

/**
 * 给定窗口宽度与期望宽度，算出右栏实际宽度（始终并排，永不浮层）。
 * 规则：优先满足期望宽度，但绝不把正文压到 MIN_MAIN_WIDTH 以下；
 *      窗口实在太小、连 MIN_PANEL_WIDTH 都给不出时，按比例对半分。
 *      0.32.4：结果还会被 MAX_PANEL_WIDTH 封顶（宽窄都有界）。
 * @returns {{ mode: 'rail', width: number, maxRail: number, capped: boolean }}
 */
export function planPanelLayout({ windowWidth, desiredWidth, sidebar = SIDEBAR_WIDTH, minMain = MIN_MAIN_WIDTH, cap = MAX_PANEL_WIDTH } = {}) {
  const win = Math.max(0, Math.round(Number(windowWidth) || 0));
  const wantRaw = Math.max(0, Math.round(Number(desiredWidth) || 0));
  const available = Math.max(0, win - sidebar);
  const maxRail = Math.max(0, Math.min(available - minMain, Math.round(cap)));
  // 0.32.4：期望值先按绝对上限截断（"宽"的限制）
  const want = Math.min(wantRaw, Math.round(cap));
  const capped = wantRaw > cap;
  // 期望宽度在可用范围内 → 照用
  if (want <= maxRail) return { mode: 'rail', width: want, maxRail, capped };
  // 期望太宽：收到 maxRail（这样正文正好保住 minMain）
  if (maxRail >= MIN_PANEL_WIDTH) return { mode: 'rail', width: maxRail, maxRail, capped };
  // 窗口太小：两边各让一半，谁都不至于没有
  return { mode: 'rail', width: Math.max(0, Math.round(available / 2)), maxRail, capped };
}

/**
 * 拖拽时的钳制。
 * 拖到最小宽（< CLOSE_AT）表示用户想关掉面板 —— 由调用方判定关闭；
 * 这里只负责把宽度限制在合法区间内（0.32.4：上下限都钳）。
 */
export const CLOSE_AT = 220;

export function clampPanelWidth({ windowWidth, width, sidebar = SIDEBAR_WIDTH, minMain = MIN_MAIN_WIDTH, cap = MAX_PANEL_WIDTH }) {
  const win = Math.max(0, Math.round(Number(windowWidth) || 0));
  const w = Math.max(0, Math.round(Number(width) || 0));
  const available = Math.max(0, win - sidebar);
  const upper = Math.max(0, Math.min(available - minMain, Math.round(cap)));
  // 上限：既受窗口约束，也受绝对上限约束
  const capped = Math.min(upper, Math.round(cap));
  if (capped >= MIN_PANEL_WIDTH) return Math.min(capped, w);
  return Math.min(Math.max(w, 0), Math.round(available / 2));
}

/** 拖到这个宽度以下就当“想关闭”（由调用方 onClose） */
export function shouldClosePanel(width) {
  return Math.round(Number(width) || 0) < CLOSE_AT;
}

/**
 * 0.43.0「每个会话自己的右栏」：主对话与分屏各有**一列**右栏，并排同时可见（用户拍板）。
 *
 * 输入：
 *   - rowWidth：主区总宽（窗口 − 侧栏），两条右栏和两块对话都住在这里面
 *   - splitWidth：分屏对话宽度（0 = 没分屏）。主对话 minMain（420）与它都必须放得下
 *   - rails：每条要显示的右栏 [{ sessionId, collapsed, desired, focused }]，最多两条
 * 输出：每条渲染成什么 { sessionId, width, collapsed, hidden }
 *
 * 规则（宽窄都有界，绝不把对话压到最小宽以下）：
 *   ① 两栏的显示预算 = rowWidth − minMain − splitWidth
 *   ② 都折叠：各 38；放不下就隐藏
 *   ③ 只开一栏：宽度 = min(期望, 预算 − 另一栏的窄条)；连 MIN_PANEL_WIDTH 都给不出 → 收成窄条
 *   ④ 两栏都开：每栏至少 MIN_PANEL_WIDTH；预算不够 → 只留 focused 那条展开，另一条收窄条；
 *      连一条都放不下 → 两条都收窄条；预算还不够窄条 → 隐藏
 *   ⑤ 期望宽度一律先按 [MIN_PANEL_WIDTH, MAX_PANEL_WIDTH] 截断
 * 纯函数，无 DOM 依赖。
 * @param {{ rowWidth: number, mainMin?: number, splitWidth?: number, rails?: Array<{sessionId?: string|null, collapsed?: boolean, desired?: number, focused?: boolean}>}} o
 * @returns {Array<{sessionId: any, width: number, collapsed: boolean, hidden: boolean}>}
 */
export function planTwoRailLayout({
  rowWidth, mainMin = MIN_MAIN_WIDTH, splitWidth = 0, rails = []
} = {}) {
  const strip = 38;
  const minRail = MIN_PANEL_WIDTH;
  const cap = MAX_PANEL_WIDTH;
  const list = (Array.isArray(rails) ? rails : [])
    .slice(0, 2)
    .map((r) => {
      const want = Math.max(0, Math.round(Number(r?.desired) || 0));
      return {
        sessionId: r?.sessionId ?? null,
        collapsed: r?.collapsed === true,
        focused: r?.focused === true,
        desired: Math.min(cap, Math.max(minRail, want > 0 ? want : 620))
      };
    });
  if (!list.length) return [];
  const row = Math.max(0, Math.round(Number(rowWidth) || 0));
  const bud = Math.max(0, row - Math.max(0, Math.round(Number(mainMin) || 0)) - Math.max(0, Math.round(Number(splitWidth) || 0)));
  const stripCount = list.length;
  const out = (widths) => list.map((r, i) => ({
    sessionId: r.sessionId,
    width: widths[i].width,
    collapsed: widths[i].collapsed,
    hidden: widths[i].hidden
  }));
  // ⑤ 两条窄条都放不下 → 两条都隐藏（状态留着，窗口拉宽就回来）
  if (bud < strip * stripCount) return out(list.map(() => ({ width: 0, collapsed: true, hidden: true })));
  const expandedIdx = list.map((r, i) => (!r.collapsed ? i : -1)).filter((i) => i >= 0);
  if (!expandedIdx.length) return out(list.map(() => ({ width: strip, collapsed: true, hidden: false })));
  // ③ 只开一栏
  if (expandedIdx.length === 1) {
    const i = expandedIdx[0];
    const allowed = bud - strip * (stripCount - 1);
    if (allowed < minRail) return out(list.map((r) => ({ width: strip, collapsed: true, hidden: false })));
    return out(list.map((r, j) => (j === i
      ? { width: Math.min(r.desired, allowed), collapsed: false, hidden: false }
      : { width: strip, collapsed: true, hidden: false })));
  }
  // ④ 两栏都开
  if (bud >= minRail * 2) {
    const [a, b] = list;
    // 先满足 A（不超过「给 B 留足最小宽」），剩下的都给 B；B 用不完的余量留给对话
    const aW = Math.min(a.desired, bud - minRail);
    const bWant = Math.min(b.desired, bud - aW);
    const bW = bWant >= minRail ? bWant : Math.min(b.desired, bud - minRail);
    const aFinal = Math.min(a.desired, bud - bW);
    return out([
      { width: aFinal, collapsed: false, hidden: false },
      { width: bW, collapsed: false, hidden: false }
    ]);
  }
  // 预算不够两栏都开：只留 focused（都没标就留第一条），另一条收窄条
  const keep = list.findIndex((r) => r.focused) >= 0 ? list.findIndex((r) => r.focused) : 0;
  const allowed = bud - strip;
  if (allowed < minRail) return out(list.map(() => ({ width: strip, collapsed: true, hidden: false })));
  return out(list.map((r, j) => (j === keep
    ? { width: Math.min(r.desired, allowed), collapsed: false, hidden: false }
    : { width: strip, collapsed: true, hidden: false })));
}

