// 点评（框选一处 → 旁边写一句要改什么 → 发给 AI）
//
// 用法：把一个 <img> 或 <canvas> 包在 relative/inline-block 容器里，然后渲染本组件。
// targetRef 指向那个元素；overlay 与它严格同尺寸，拖拽得到的坐标就是元素内的 CSS 像素，
// 截图时再按 naturalWidth/clientWidth 换算成源像素，所以高 DPI 与缩放都不会裁偏。
import React, { useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { t } from '../i18n/core.mjs';
import { sameBox, regionPopoverPos } from '../lib/region-comment.mjs';

const MIN_BOX = 6;      // 小于这个尺寸当误触
const MAX_SIDE = 1600;  // 裁出来的图最长边（给模型看不需要原图那么大）
const POP_W = 300;
const POP_H = 178;

export function RegionComment({ targetRef, active, resetKey = '', hint, onSend, onCancel }) {
  const [box, setBox] = useState(null); // {x,y,w,h,dragging}
  const [draft, setDraft] = useState('');
  const [busy, setBusy] = useState(false);
  const startRef = useRef(null);

  useEffect(() => { setBox(null); setDraft(''); startRef.current = null; }, [resetKey]);
  useEffect(() => {
    if (active) return undefined;
    setBox(null); setDraft(''); startRef.current = null;
    return undefined;
  }, [active]);
  useEffect(() => {
    if (!active) return undefined;
    const onKey = (e) => {
      if (e.key !== 'Escape') return;
      if (box) { setBox(null); setDraft(''); } else { onCancel?.(); }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [active, box, onCancel]);

  if (!active) return null;

  // 0.41.2：弹层位置在渲染期纯计算（以前放在 useLayoutEffect 里 setPopPos，每次都是新对象字面量，
  // 一旦 effect 反复触发就嵌套更新 50+ 层 → React error #185 → 整棵界面树被卸载、整窗纯黑）。
  // 渲染期读 targetRef.current 的 rect 只做位置计算，不写任何状态。
  const popPos = regionPopoverPos({
    rect: targetRef.current?.getBoundingClientRect?.() || null,
    box: box && !box.dragging ? box : null,
    innerWidth: window.innerWidth,
    innerHeight: window.innerHeight,
    popW: POP_W,
    popH: POP_H
  });

  // 写框：同值的重复事件（快速松手时 mouseup/mouseleave 连发）直接跳掉，不再造新对象。
  const writeBox = (next) => setBox((prev) => {
    const nv = typeof next === 'function' ? next(prev) : next;
    return sameBox(prev, nv) ? prev : nv;
  });

  const point = (e) => {
    const el = targetRef.current;
    if (!el) return { x: 0, y: 0, w: 0, h: 0 };
    const r = el.getBoundingClientRect();
    return {
      x: Math.min(Math.max(0, e.clientX - r.left), r.width),
      y: Math.min(Math.max(0, e.clientY - r.top), r.height),
      w: r.width,
      h: r.height
    };
  };

  const onDown = (e) => {
    if (e.button !== 0) return;
    e.preventDefault();
    e.stopPropagation();
    const p = point(e);
    startRef.current = p;
    setDraft('');
    writeBox({ x: p.x, y: p.y, w: 0, h: 0, dragging: true });
  };
  const onMove = (e) => {
    if (!startRef.current) return;
    const p = point(e);
    const s = startRef.current;
    writeBox({ x: Math.min(s.x, p.x), y: Math.min(s.y, p.y), w: Math.abs(p.x - s.x), h: Math.abs(p.y - s.y), dragging: true });
  };
  const onUp = () => {
    if (!startRef.current) return;
    startRef.current = null;
    writeBox((b) => (b && b.w >= MIN_BOX && b.h >= MIN_BOX ? { ...b, dragging: false } : null));
  };

  const crop = () => {
    const el = targetRef.current;
    if (!el || !box) return null;
    const cssW = el.clientWidth || el.getBoundingClientRect().width;
    const cssH = el.clientHeight || el.getBoundingClientRect().height;
    const srcW = el.naturalWidth || el.width || cssW;
    const srcH = el.naturalHeight || el.height || cssH;
    const sx = srcW / cssW;
    const sy = srcH / cssH;
    const scale = Math.min(1, MAX_SIDE / Math.max(1, box.w * sx), MAX_SIDE / Math.max(1, box.h * sy));
    const canvas = document.createElement('canvas');
    canvas.width = Math.max(1, Math.round(box.w * sx * scale));
    canvas.height = Math.max(1, Math.round(box.h * sy * scale));
    const ctx = canvas.getContext('2d');
    if (!ctx) return null;
    ctx.drawImage(el, box.x * sx, box.y * sy, box.w * sx, box.h * sy, 0, 0, canvas.width, canvas.height);
    return canvas.toDataURL('image/png');
  };

  const submit = async () => {
    const text = draft.trim();
    if (!text) return;
    setBusy(true);
    try {
      const dataUrl = crop();
      if (!dataUrl) throw new Error(t('没有可截图的区域'));
      await onSend?.({ text, dataUrl, box: { x: Math.round(box.x), y: Math.round(box.y), w: Math.round(box.w), h: Math.round(box.h) } });
      setBox(null);
      setDraft('');
    } catch (e) {
      setDraft((v) => v); // 保留输入，错误由父层 toast 显示
      console.warn('comment failed', e);
    } finally {
      setBusy(false);
    }
  };

  return (
    <div data-testid="region-comment"
      className="absolute inset-0 z-30 cursor-crosshair select-none overflow-hidden"
      onMouseDown={onDown} onMouseMove={onMove} onMouseUp={onUp} onMouseLeave={onUp}>
      {!box ? (
        <div className="pointer-events-none absolute left-1/2 top-2 z-10 -translate-x-1/2 whitespace-nowrap rounded-full bg-black/70 px-3 py-1 text-[11px] text-[#fff] shadow">
          {hint || t('拖一个框，选中要改的地方（Esc 退出）')}
        </div>
      ) : (
        <>
          {/* 框外压暗：用四块半透明遮罩围出「洞」，不用 box-shadow 的 9999px 巨幅扩散——
              那种阴影会要求 GPU 光栅化上万像素的图层（大窗口/大框时整窗黑屏，用户实测）。 */}
          <div aria-hidden="true" className="pointer-events-none absolute bg-black/[0.18]"
            style={{ left: 0, top: 0, right: 0, height: Math.max(0, box.y) }} />
          <div aria-hidden="true" className="pointer-events-none absolute bg-black/[0.18]"
            style={{ left: 0, top: box.y + box.h, right: 0, bottom: 0 }} />
          <div aria-hidden="true" className="pointer-events-none absolute bg-black/[0.18]"
            style={{ left: 0, top: box.y, width: Math.max(0, box.x), height: box.h }} />
          <div aria-hidden="true" className="pointer-events-none absolute bg-black/[0.18]"
            style={{ left: box.x + box.w, top: box.y, right: 0, height: box.h }} />
          <div data-testid="region-comment-box"
            className="pointer-events-none absolute border-2 border-gold bg-gold/15"
            style={{ left: box.x, top: box.y, width: box.w, height: box.h }} />
        </>
      )}
      {box && !box.dragging && popPos ? createPortal(
        <div data-testid="region-comment-popover"
          className="glass-pop fixed z-[80] rounded-2xl p-2.5 text-[12px] shadow-2xl"
          style={{ left: popPos.left, top: popPos.top, width: POP_W }}
          onMouseDown={(e) => e.stopPropagation()}>
          <div className="mb-1.5 flex items-center justify-between text-[11px] text-mute">
            <span>{t('告诉 AI 要改这里什么')}</span>
            <button onClick={() => { setBox(null); setDraft(''); }} title={t('取消')}
              className="rounded px-1 text-mute/60 hover:text-ink">✕</button>
          </div>
          <textarea
            data-testid="region-comment-input"
            autoFocus
            value={draft}
            onChange={(e) => setDraft(e.target.value)}
            onKeyDown={(e) => {
              if (e.nativeEvent.isComposing) return;
              if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) { e.preventDefault(); void submit(); }
            }}
            rows={3}
            placeholder={t('例如：这段标题换成更短的说法 / 这一行数字算错了，改成 12.5%')}
            className="w-full resize-none rounded-lg bg-lift/[0.06] px-2 py-1.5 text-[12px] text-ink/90 outline-none focus:ring-1 focus:ring-gold/40"
          />
          <div className="mt-1.5 flex items-center justify-between">
            <span className="text-[10px] text-mute/50">Ctrl+Enter</span>
            <button data-testid="region-comment-send" disabled={busy || !draft.trim()} onClick={() => void submit()}
              className="rounded-lg bg-gold px-3 py-1 text-[11px] font-medium text-black disabled:opacity-40">
              {busy ? t('加入中…') : t('加入对话')}
            </button>
          </div>
        </div>,
        document.body
      ) : null}
    </div>
  );
}
