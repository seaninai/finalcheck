// 软件自带的黑金风格确认弹窗（卡面 = .glass-pop，与 Dialogs.jsx 的 confirm 框同款）。
// 用途：替代系统原生确认对话框（原生弹窗是 OS 皮肤，和软件风格不搭，用户点名过）。
// 交互：Esc 取消 / 点遮罩取消 / 点卡片不关；危险操作默认把焦点放在「取消」上，避免回车误删。
import React, { useEffect, useId, useRef } from 'react';

export default function ConfirmDialog({
  open = false,
  title = '',
  message = '',
  hint = '',
  confirmLabel = '',
  cancelLabel = '',
  danger = true,
  onConfirm,
  onCancel,
  testId = 'confirm-dialog'
}) {
  const titleId = useId();
  const descId = useId();
  const cardRef = useRef(null);
  const cancelBtnRef = useRef(null);
  const okBtnRef = useRef(null);
  const cancelRef = useRef(onCancel);
  const confirmRef = useRef(onConfirm);
  cancelRef.current = onCancel;
  confirmRef.current = onConfirm;

  // 模态：Esc 取消（捕获阶段，避免被下面的弹层抢走）+ 打开时聚焦「取消」+ 关闭后焦点回到原处
  useEffect(() => {
    if (!open) return undefined;
    const returnEl = document.activeElement;
    (cancelBtnRef.current || cardRef.current)?.focus();
    const onKey = (e) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        cancelRef.current?.();
        return;
      }
      if (e.key !== 'Tab') return;
      // 只有两个按钮：Tab / Shift+Tab 在卡片内循环
      const nodes = [cancelBtnRef.current, okBtnRef.current].filter(Boolean);
      if (!nodes.length) { e.preventDefault(); return; }
      const active = document.activeElement;
      if (e.shiftKey && active === nodes[0]) { e.preventDefault(); nodes[nodes.length - 1].focus(); }
      else if (!e.shiftKey && active === nodes[nodes.length - 1]) { e.preventDefault(); nodes[0].focus(); }
    };
    window.addEventListener('keydown', onKey, true);
    return () => {
      window.removeEventListener('keydown', onKey, true);
      if (returnEl && returnEl.isConnected && typeof returnEl.focus === 'function') returnEl.focus();
    };
  }, [open]);

  if (!open) return null;

  return (
    <div
      data-testid={`${testId}-overlay`}
      className="fixed inset-0 z-[90] flex items-center justify-center bg-black/60 backdrop-blur-[2px] px-4"
      onClick={() => cancelRef.current?.()}
      onContextMenu={(e) => e.preventDefault()}>
      <div
        ref={cardRef}
        tabIndex={-1}
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        aria-describedby={descId}
        data-testid={testId}
        className="glass-pop pop-in w-[380px] max-w-[92vw] rounded-2xl p-5 outline-none"
        onClick={(e) => e.stopPropagation()}>
        <h3 id={titleId} data-testid={`${testId}-title`} className="fc-title text-base">{title}</h3>
        <p id={descId} data-testid={`${testId}-message`} className="mt-2 text-sm text-ink/85 leading-relaxed break-words">
          {message}
        </p>
        {hint ? (
          <p data-testid={`${testId}-hint`} className="mt-1.5 text-xs text-mute leading-relaxed break-words">{hint}</p>
        ) : null}
        <div className="mt-4 flex justify-end gap-2">
          <button
            ref={cancelBtnRef}
            type="button"
            data-testid={`${testId}-cancel`}
            onClick={() => cancelRef.current?.()}
            className="btn-ghost px-3.5 py-1.5 text-xs active:scale-[0.98] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-gold/50">
            {cancelLabel}
          </button>
          <button
            ref={okBtnRef}
            type="button"
            data-testid={`${testId}-ok`}
            onClick={() => confirmRef.current?.()}
            className={danger
              ? 'rounded-lg bg-red-500/90 hover:bg-red-500 px-3.5 py-1.5 text-xs text-white transition-[background-color,transform] duration-150 active:scale-[0.98] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-red-400/60'
              : 'btn-primary px-3.5 py-1.5 text-xs active:scale-[0.98] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-gold/60'}>
            {confirmLabel}
          </button>
        </div>
      </div>
    </div>
  );
}
