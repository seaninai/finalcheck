// 点评框选弹层的位置计算 + 写框等值守卫（纯函数，可单测）。
// 0.41.2：以前这一步放在 RegionComment 的 useLayoutEffect 里 setState({left, top})——
// 每次都是新对象字面量，React 判不出未变；一旦 effect 因时序反复触发，就会在同一轮同步提交里
// 嵌套更新 50+ 层 → React error #185（Maximum update depth exceeded）→ 整棵界面树被卸载
// （0.41.0 及之前没有 ErrorBoundary，表现就是整窗纯黑 17,17,19）。
// 现在改成渲染期纯计算，不再在 layout effect 里 setState。

/** 两个框选状态是否等价（同值返回 true，用于 setBox 跳过无意义的重复渲染） */
export function sameBox(a, b) {
  if (a === b) return true;
  if (!a || !b) return false;
  return a.x === b.x && a.y === b.y && a.w === b.w && a.h === b.h && !!a.dragging === !!b.dragging;
}

/**
 * 计算点评弹层（宽 POP_W、高 POP_H）的 fixed 位置：默认在选区右侧，放不下翻到左侧；
 * 再夹到视口内。rect 或 box 缺失/非法返回 null（不渲染弹层，而不是算出 NaN 再 setState 循环）。
 * @param {{ rect: {left:number, top:number} | null, box: {x:number, y:number, w:number, h:number} | null,
 *           innerWidth?: number, innerHeight?: number, popW?: number, popH?: number }} p
 * @returns {{ left: number, top: number } | null}
 */
export function regionPopoverPos({ rect, box, innerWidth = 1200, innerHeight = 800, popW = 300, popH = 178 } = {}) {
  if (!rect || !box) return null;
  if (![rect.left, rect.top, box.x, box.y, box.w, box.h, innerWidth, innerHeight].every(Number.isFinite)) return null;
  const vw = innerWidth || 1200;
  const vh = innerHeight || 800;
  let left = rect.left + box.x + box.w + 12;
  if (left + popW > vw - 10) left = rect.left + box.x - popW - 12;
  left = Math.max(10, Math.min(left, vw - popW - 10));
  const top = Math.max(10, Math.min(rect.top + box.y, vh - popH - 10));
  return { left, top };
}
