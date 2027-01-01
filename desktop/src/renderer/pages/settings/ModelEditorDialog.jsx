// 参照 ZCode「Edit model settings」：智能配置 / Model ID / 窗口 / 输出 / 高级项 / Reset·Cancel·Save
import React, { useEffect, useId, useRef, useState } from 'react';
import { effectiveVision } from '../../../main/model-config.mjs';
import { t } from '../../i18n/core.mjs';
import {
  DEFAULT_CONTEXT_WINDOW,
  DEFAULT_MAX_OUTPUT_TOKENS,
  asPositiveInt,
  modelEntryView,
  detectSmartWindow,
  validateModelForm,
  buildModelObject
} from '../../lib/settings-model-form.mjs';
import { IconX } from './SettingsIcons.jsx';
import { Field, FieldError } from './SettingsPrimitives.jsx';

const FOCUSABLE_SELECTOR = 'a[href], button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])';

export default function ModelEditorDialog({
  provider,
  isNew,
  initialEntry,
  otherIds,
  onSave,
  onClose,
  returnFocusRef,
  SwitchComponent
}) {
  const titleId = useId();
  const dialogRef = useRef(null);
  const idInputRef = useRef(null);
  const closeRef = useRef(onClose);
  closeRef.current = onClose;
  const providerWindow = asPositiveInt(provider?.contextWindow) ?? DEFAULT_CONTEXT_WINDOW;
  const providerMaxOut = asPositiveInt(provider?.maxOutputTokens) ?? DEFAULT_MAX_OUTPUT_TOKENS;
  const view = modelEntryView(initialEntry, provider);
  const initialId = isNew ? '' : view.id;
  const initialOwnWindow = isNew ? null : view.ownContextWindow;
  const initialOwnMaxOut = isNew ? null : view.ownMaxOutputTokens;
  const providerVision = effectiveVision(null, provider);

  const [id, setId] = useState(initialId);
  const [smart, setSmart] = useState(true);
  const [contextWindow, setContextWindow] = useState(() => {
    if (initialOwnWindow != null) return String(initialOwnWindow);
    const auto = detectSmartWindow(initialId);
    return auto != null ? String(auto) : '';
  });
  const [maxOutputTokens, setMaxOutputTokens] = useState(initialOwnMaxOut != null ? String(initialOwnMaxOut) : '');
  const [visionOverride, setVisionOverride] = useState(isNew ? null : view.ownVision);
  const vision = visionOverride ?? providerVision;
  const [advanced, setAdvanced] = useState(false);
  const [errors, setErrors] = useState({});
  const detectedWindow = detectSmartWindow(id);

  // 模态：背景 inert（遮罩下不可聚焦）+ Tab 循环 + Esc 关闭 + 关闭后焦点回到打开它的按钮
  useEffect(() => {
    const returnEl = returnFocusRef?.current || document.activeElement;
    const root = dialogRef.current;
    const touched = [];
    let node = root;
    while (node && node.parentElement && node !== document.body) {
      for (const sib of Array.from(node.parentElement.children)) {
        if (sib === node || sib.nodeType !== 1 || sib.hasAttribute('inert')) continue;
        sib.setAttribute('inert', '');
        touched.push(sib);
      }
      node = node.parentElement;
    }
    idInputRef.current?.focus();

    const focusables = () => {
      if (!root) return [];
      return Array.from(root.querySelectorAll(FOCUSABLE_SELECTOR)).filter((el) => el.getClientRects().length > 0);
    };
    const onKey = (e) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        closeRef.current();
        return;
      }
      if (e.key !== 'Tab') return;
      const nodes = focusables();
      if (!nodes.length) { e.preventDefault(); return; }
      const first = nodes[0];
      const last = nodes[nodes.length - 1];
      const active = document.activeElement;
      const inside = root ? root.contains(active) : false;
      if (e.shiftKey) {
        if (!inside || active === first) { e.preventDefault(); last.focus(); }
      } else if (!inside || active === last) {
        e.preventDefault();
        first.focus();
      }
    };
    window.addEventListener('keydown', onKey, true);
    return () => {
      window.removeEventListener('keydown', onKey, true);
      for (const el of touched) el.removeAttribute('inert');
      if (returnEl && returnEl.isConnected && typeof returnEl.focus === 'function') returnEl.focus();
    };
  }, [returnFocusRef]);

  // Smart configuration：模型名能识别就填识别值；否则回落到编辑前的显式值（新增则留空继承）
  const smartContext = (modelId) => {
    const auto = detectSmartWindow(modelId);
    if (auto != null) return String(auto);
    return initialOwnWindow != null ? String(initialOwnWindow) : '';
  };

  const changeId = (value) => {
    setId(value);
    setErrors((prev) => (prev.id ? { ...prev, id: undefined } : prev));
    if (smart) setContextWindow(smartContext(value));
  };

  const toggleSmart = (next) => {
    setErrors((prev) => ({ ...prev, contextWindow: undefined, maxOutputTokens: undefined }));
    if (next) setContextWindow(smartContext(id));
    setSmart(next);
  };

  const resetForm = () => {
    // 恢复为继承/默认：窗口/输出留空，Vision 回到供应商默认；不清空 Model ID，避免误删模型身份
    setSmart(true);
    setContextWindow(detectSmartWindow(id) != null ? String(detectSmartWindow(id)) : '');
    setMaxOutputTokens('');
    setVisionOverride(null);
    setAdvanced(false);
    setErrors({});
  };

  const submit = () => {
    const checked = validateModelForm({ id, contextWindow, maxOutputTokens, otherIds });
    if (!checked.ok) { setErrors(checked.errors); return; }
    const entry = buildModelObject({
      id: checked.id,
      contextWindow: checked.contextWindow,
      maxOutputTokens: checked.maxOutputTokens,
      vision: visionOverride
    });
    onSave(entry);
  };

  return (
    <div className="fixed inset-0 z-[80] flex items-center justify-center bg-black/60 backdrop-blur-[2px] px-4"
      onClick={onClose} onContextMenu={(e) => e.preventDefault()}>
      <div ref={dialogRef} role="dialog" aria-modal="true" aria-labelledby={titleId}
        className="glass-pop pop-in w-[460px] max-w-[94vw] max-h-[88vh] overflow-y-auto overscroll-contain rounded-2xl"
        onClick={(e) => e.stopPropagation()}>
        {/* 标题行 */}
        <div className="flex items-start justify-between gap-3 px-5 pt-4 pb-3 border-b border-edge/60">
          <div className="min-w-0">
            <h3 id={titleId} className="fc-title text-base">{isNew ? t('添加模型') : t('编辑模型设置')}</h3>
            <div className="text-[11px] text-mute/60 mt-0.5">{isNew ? t('新增模型；留空字段继承供应商') : t('修改模型参数')}</div>
          </div>
          <button type="button" className="p-1.5 -mr-1 rounded-md text-mute/60 hover:text-ink hover:bg-lift/[0.06] transition-colors shrink-0"
            aria-label={t('关闭')} onClick={onClose}>
            <IconX />
          </button>
        </div>

        <div className="px-5 py-4 space-y-4">
          {/* Smart configuration */}
          <div className="flex items-start justify-between gap-3 rounded-lg bg-well border border-edge px-3 py-2.5">
            <div className="min-w-0">
              <div className="text-sm text-ink">{t('智能配置')}</div>
              <div className="text-[11px] text-mute/70 mt-0.5 leading-snug">{t('按模型名自动识别上下文窗口（如 128k / 200k / 1m）；关闭后手动填写。')}</div>
              {smart && detectedWindow != null && (
                <div className="text-[11px] text-jade/90 mt-1">{t('已匹配到智能配置：{window} tokens', { window: detectedWindow.toLocaleString('en-US') })}</div>
              )}
            </div>
            <SwitchComponent checked={smart} onChange={toggleSmart} label={t('智能配置')} />
          </div>

          <Field label="Model ID">
            <input ref={idInputRef} value={id} onChange={(e) => changeId(e.target.value)}
              placeholder={t('如 glm-4.6 / deepseek-v4.1-flash')}
              className="input font-mono" />
            <FieldError>{t(errors.id)}</FieldError>
          </Field>

          <Field label={t('上下文窗口')}
            hint={smart ? t('Smart configuration 自动填写') : t('留空 = 继承供应商')}>
            <input value={contextWindow} onChange={(e) => setContextWindow(e.target.value)}
              disabled={smart} inputMode="numeric" placeholder={String(providerWindow)}
              className={`input font-mono ${smart ? 'opacity-60 cursor-not-allowed' : ''}`} />
            <div className="text-[11px] text-mute/55 mt-1">
              {t(asPositiveInt(provider?.contextWindow) == null
                ? '留空继承供应商：{value} tokens（默认）'
                : '留空继承供应商：{value} tokens',
                { value: providerWindow.toLocaleString('en-US') })}
            </div>
            <FieldError>{t(errors.contextWindow)}</FieldError>
          </Field>

          <Field label={t('最大输出 tokens')}
            hint={smart ? t('关闭 Smart configuration 后可手填') : t('留空 = 继承供应商')}>
            <input value={maxOutputTokens} onChange={(e) => setMaxOutputTokens(e.target.value)}
              disabled={smart} inputMode="numeric" placeholder={String(providerMaxOut)}
              className={`input font-mono ${smart ? 'opacity-60 cursor-not-allowed' : ''}`} />
            <div className="text-[11px] text-mute/55 mt-1">
              {t(asPositiveInt(provider?.maxOutputTokens) == null
                ? '留空继承供应商：{value} tokens（默认）'
                : '留空继承供应商：{value} tokens',
                { value: providerMaxOut.toLocaleString('en-US') })}
            </div>
            <FieldError>{t(errors.maxOutputTokens)}</FieldError>
          </Field>

          {/* Advanced settings：默认收起 */}
          <div className="pt-0.5">
            <button type="button" onClick={() => setAdvanced((v) => !v)}
              className="flex items-center gap-1.5 text-xs text-mute hover:text-ink transition-colors">
              <span className={`inline-block transition-transform duration-200 ${advanced ? 'rotate-90' : ''}`}>▸</span>
              {t('高级设置')}
            </button>
            {advanced && (
              <div className="mt-2.5 rounded-lg border border-edge bg-well px-3 py-2.5">
                <div className="flex items-center justify-between gap-3">
                  <div>
                    <div className="text-sm text-ink">Vision</div>
                    <div className="text-[11px] text-mute/70 mt-0.5">{t('支持图片输入（多模态）')}</div>
                  </div>
                  <SwitchComponent checked={vision} onChange={setVisionOverride} label="Vision" />
                </div>
              </div>
            )}
          </div>
        </div>

        {/* 底部：Reset form / Cancel / Save */}
        <div className="flex items-center gap-3 px-5 py-3 border-t border-edge/60">
          <button type="button" onClick={resetForm}
            className="text-xs text-mute hover:text-ink transition-colors underline-offset-2 hover:underline">
            {t('重置表单')}
          </button>
          <div className="ml-auto flex items-center gap-2">
            <button type="button" className="btn-ghost px-3.5 py-1.5 text-xs" onClick={onClose}>{t('取消')}</button>
            <button type="button" className="btn-primary px-3.5 py-1.5 text-xs min-w-[72px]" onClick={submit}>{t('保存')}</button>
          </div>
        </div>
      </div>
    </div>
  );
}
