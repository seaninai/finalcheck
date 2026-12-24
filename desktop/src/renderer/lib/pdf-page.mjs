// 0.41.3：PDF 阅读页码的记忆（纯函数，可单测）。
// 用户反馈：「比如 PDF 我点到第 8 页，我切换会话不要丢失保存状态」。
// 页码存在右栏 tab 的 payload.pdfPage 里：railBySessionRef 切会话时会 snapshotRail/railForSession
// 深拷贝整条 rail（含 payload），所以页码跟着会话走：切走再切回来，PdfPager 的 initialPage 就是 8。

/** 页码归一：非数字/小于 1 → 1；已知总页数时夹到 [1, total]。 */
export function normalizePdfPage(value, total = 0) {
  let n = Math.trunc(Number(value));
  if (!Number.isFinite(n) || n < 1) n = 1;
  const max = Math.trunc(Number(total));
  if (Number.isFinite(max) && max >= 1) n = Math.min(n, max);
  return n;
}

/** 从右栏 tab 的 payload 里取记住的页码（没有/非法 → 0，表示从第 1 页开始）。 */
export function pdfPageOfPayload(payload) {
  const n = Math.trunc(Number(payload?.pdfPage));
  return Number.isFinite(n) && n >= 1 ? n : 0;
}
