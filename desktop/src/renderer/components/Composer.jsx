// 输入区：审批条 / 排队卡片 / 附件与粘贴块 / 文本框 / 权限·模型·思考强度控件 / slash 菜单 / 发送键。
// 所有状态仍在 App（这里只读 props、调回调）；组件内部仅有输入框高度等 DOM 行为，与拆分前一致。
// 输入框高度只在这里管（lib/composer-size.mjs）：App 里不再直接改 textarea 的 style.height。
import React, { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { refitComposerValue, refitComposerWidth } from '../lib/composer-size.mjs';
import { effectiveVision } from '../../main/model-config.mjs';
import { pickActiveProvider, providerMenuList } from '../lib/provider-menu.mjs';
import { canSend } from '../lib/send-gate.mjs';
import { api } from '../lib/ui.jsx';
import { t, getLanguage } from '../i18n/core.mjs';
import {
  IMG_EXT_RE, previewFromPath, isLongPaste, countLines, fmtTokens, modelIdsOf, modelEntriesOf, EFFORTS, COMMANDS,
  nextPasteId, baseName, readBase64, fileToDataUrl, shrinkImageDataUrl, skillDescription, modelDisplayLabel, buildSlashItems, SKILL_GROUPS
} from '../lib/app-helpers.mjs';
import { IconPlus, IconPaste, IconTrash, IconEdit, IconShield, IconSend, IconCube, ContextRing, IconSpeed } from './Icons.jsx';
import { formatTokPerSec, buildTokenSpeedTooltip } from '../lib/token-speed.mjs';
import { openLightbox } from '../lib/lightbox.mjs';

// 输入框里的附件 chip：图片直接显示缩略图（无 preview 时按路径读），文件名 + 移除
function AttachmentChip({ item, onRemove }) {
  const y = api();
  const [src, setSrc] = useState(item.preview || null);
  const triedRef = useRef(false);
  const retriedRef = useRef(false);
  useEffect(() => { setSrc(item.preview || null); triedRef.current = false; retriedRef.current = false; }, [item.preview, item.path]);
  useEffect(() => {
    let alive = true;
    if (src || triedRef.current || !IMG_EXT_RE.test(item.path || '')) return undefined;
    triedRef.current = true;
    (async () => {
      const url = await previewFromPath(y, item.path);
      if (alive && url) setSrc(url);
    })();
    return () => { alive = false; };
  }, [item.path, src, item.preview]);
  // 图片加载失败：先撤下破图（立刻回 ▤ 占位），再按路径用主进程重读一次 data URL
  const handleImgError = () => {
    setSrc(null);
    if (retriedRef.current || !item.path) return;
    retriedRef.current = true;
    previewFromPath(y, item.path).then((url) => { if (url) setSrc(url); }).catch(() => {});
  };
  // 图片附件只显示缩略图（不写文件名），删除按钮悬停浮出；非图片仍保留文件名 chip
  const isImage = !!src || IMG_EXT_RE.test(item.path || '') || IMG_EXT_RE.test(item.name || '');
  if (isImage) {
    return (
      <div className="group relative shrink-0">
        {src
          ? (
            // 0.33.9：点缩略图看大图
            <button type="button" data-testid="composer-image" onClick={() => openLightbox({ items: [{ src, name: item.name || baseName(item.path || ''), path: item.path || '' }] })}
              title={item.name ? `${item.name} · ${t('点击查看大图')}` : t('点击查看大图')} className="block cursor-zoom-in rounded-lg focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-gold/60">
              <img src={src} alt={item.name || ''} className="h-9 w-9 rounded-lg object-cover border border-edge/60 hover:border-gold/50 transition-colors" onError={handleImgError} />
            </button>
          )
          : <span title={item.name || ''} className="h-9 w-9 rounded-lg bg-lift/[0.04] border border-edge/60 flex items-center justify-center text-goldDeep">▤</span>}
        <button onClick={onRemove} title={t('移除附件')}
          className="absolute -top-1.5 -right-1.5 w-4 h-4 rounded-full bg-black/80 border border-edge text-[9px] leading-none text-mute/80 opacity-0 group-hover:opacity-100 hover:text-red-400 transition-opacity">✕</button>
      </div>
    );
  }
  return (
    <div className="group inline-flex items-center gap-2 rounded-xl bg-lift/[0.04] border border-edge/60 pl-1.5 pr-2 py-1 text-[11px] transition-colors duration-200 hover:border-edge">
      <span className="h-7 w-7 rounded-lg bg-lift/[0.04] flex items-center justify-center text-goldDeep">▤</span>
      <span className="max-w-[170px] truncate text-ink/80">{item.name}</span>
      <button onClick={onRemove} title={t('移除附件')} className="text-mute/50 hover:text-red-400 transition-colors duration-200">✕</button>
    </div>
  );
}

function IconPlanMode() {
  return (
    <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M9 4h6a1 1 0 0 1 1 1v1H8V5a1 1 0 0 1 1-1Z" /><path d="M8 6H6a1 1 0 0 0-1 1v12a1 1 0 0 0 1 1h12a1 1 0 0 0 1-1V7a1 1 0 0 0-1-1h-2" /><path d="M9 12h6M9 16h4" />
    </svg>
  );
}

export default function Composer({
  y, input, setInput, attachments, setAttachments, pastedBlocks, setPastedBlocks, editing, dragging, busy, stopping, steering, compacting,
  comments = [], onRemoveComment = null,
  approval, approvalSessionTitle = '', queueItems, menu, providerMenu, permMode, ctxStats, tokenSpeed = null, skills, cfg, sessCfg, effortPos, activeId, onNotice,
  slashIndex, setSlashIndex,
  inputRef, modelMenuRef,
  setDragging, setMenu, setProviderMenu, setEffortPos, setSessCfg, setCfg, setPermMode,
  cancelEdit, chooseSlash, onToggleEditRestore,
  decideApproval, steerQueueItem = null, moveQueueItemToInput, removeQueueItem, sendQueueItemNow, queueHeld = false,
  send, stop, onGoSettings, planMode = false, onTogglePlan = null,
  // 0.43.0：没接 Steer 回调就不画 Steer 按钮（分屏面板 / Super-Agent 页没有「中断重开」这回事，不留点了没反应的按钮）；
  // allowSlash=false 关掉「/ 命令 + 技能」菜单（那套展开逻辑只在主对话里，分屏里选了也只是当普通文字发出去）。
  allowSlash = true
}) {
  // ---- 输入框下方的模型 / 思考强度 / 技能菜单（按当前会话的配置显示） ----
  const allProviders = cfg?.providers || [];
  // 供应商列表要「全展示出供应商」（用户 0.41）：列表=全部，含 enabled===false 的停用项
  // （停用项在列表里弱化显示并标「已停用」，点它照样能查看模型）。
  // 生效供应商的挑法抽到 lib/provider-menu.mjs（纯函数可单测）：会话指定 → 第一家启用的 → null。
  const providers = allProviders;
  const activeProv = pickActiveProvider(allProviders, sessCfg.providerId);
  const activeModelIds = modelIdsOf(activeProv);
  const activeModel = (sessCfg.model && activeModelIds.includes(sessCfg.model)) ? sessCfg.model : (activeModelIds[0] || '');
  const effort = sessCfg.effort || cfg?.thinkingEffort || 'max';
  const effortIndex = Math.max(0, EFFORTS.findIndex((x) => x.v === effort));
  const sliderPos = effortPos ?? effortIndex;
  const effortLabel = EFFORTS[Math.round(sliderPos)]?.label || 'Max';
  // 0.41：模型面板里「正在查看的供应商」。鼠标移到供应商头就弹出供应商列表；
  // 点某个供应商只是把面板切到它的模型列表（查看该供应商的模型），不再直接采用它的第一个模型。
  const [viewProvId, setViewProvId] = useState(null);
  const viewProv = providers.find((p) => p.id === viewProvId) || activeProv;
  const viewModelEntries = modelEntriesOf(viewProv);
  // 供应商列表条目（全部列，含停用；disabled / isEmpty / isActive / isViewed 标记由 lib 算）。
  const providerMenuEntries = providerMenuList(allProviders, { activeId: activeProv?.id ?? null, viewedId: viewProv?.id ?? null });
  const viewModel = (viewProv && activeProv && viewProv.id === activeProv.id && activeModelIds.includes(activeModel)) ? activeModel : null;
  const providerCloseTimer = useRef(0);
  const openProviderMenu = () => { clearTimeout(providerCloseTimer.current); setProviderMenu(true); };
  const scheduleProviderClose = () => {
    clearTimeout(providerCloseTimer.current);
    providerCloseTimer.current = setTimeout(() => setProviderMenu(false), 180);
  };
  useEffect(() => () => clearTimeout(providerCloseTimer.current), []);
  useEffect(() => { if (menu !== 'model') setViewProvId(null); }, [menu]);
  // 语言每次渲染都现读（Composer 随 App 重渲染）；不做模块级缓存，切换语言后菜单立即跟着变
  const lang = getLanguage();
  const slashMatch = allowSlash ? input.match(/(^|\s)\/([a-z0-9-]*)$/i) : null;
  const slashQ = (slashMatch?.[2] || '').toLowerCase();
  // 菜单构造抽到 app-helpers.buildSlashItems（纯函数可单测）：
  // 组顺序 命令 → 方法论(01-40 按编号) → 自带技能 → 项目技能 → 外部技能，
  // 且**先排序再截断**——以前先 slice(0,50) 会把排在后面的自带技能整段切掉。
  const slashItems = buildSlashItems({ commands: COMMANDS, skills, lang, query: slashQ }).slice(0, 60);
  const slashOpen = !!slashMatch;

  // 0.33.1 @引用；0.34.1 改成**@会话**（用户：直接艾特这个项目的会话，让 AI 去翻看会话记录更好）
  // 输入框打 @ → 列本项目的历史会话（按更新时间倒序），选中插入 @session:<id>
  // 仍然支持手打 @路径（旧的文件引用照旧可用，只是不再给菜单）
  const mentionMatch = slashOpen ? null : input.match(/(^|\s)@([^\s@"]*)$/);
  const mentionQ = mentionMatch ? mentionMatch[2] : null;
  // 0.36.5 用户实测：在会话 A 打了几行没发，切到会话 B 发一条，再切回 A，草稿回来了输入框却被压回一行。
  // 以前高度只在 onChange（敲键盘）时重算；恢复草稿 / 回填旧消息 / 取回排队消息是程序改值，没人重算。
  // 改成值一变就重量（layout effect：绘制前量好，不闪），内容装不下时显示末尾。
  useLayoutEffect(() => {
    refitComposerValue(inputRef.current);
  }, [input, inputRef]);
  // 宽度变了（右栏开合 / 窗口缩放 / 侧栏拖宽）折行数会变：跟着重量，原来停在末尾的还停在末尾。
  // 只认宽度——自己改高度也会触发通知，不比宽度就会来回抖。
  // 推到下一帧再改高度：在 ResizeObserver 回调里直接改尺寸，同一帧没法再投递，页面会报
  // 「ResizeObserver loop completed with undelivered notifications」。
  useEffect(() => {
    const el = inputRef.current;
    if (!el || typeof ResizeObserver === 'undefined') return undefined;
    let width = el.getBoundingClientRect().width;
    let frame = 0;
    const observer = new ResizeObserver(() => {
      if (frame) return;
      frame = requestAnimationFrame(() => {
        frame = 0;
        const next = el.getBoundingClientRect().width;
        if (next === width) return;
        width = next;
        refitComposerWidth(el);
      });
    });
    observer.observe(el);
    return () => { observer.disconnect(); cancelAnimationFrame(frame); };
  }, [inputRef]);

  const [mentionItems, setMentionItems] = useState([]);
  const [mentionIndex, setMentionIndex] = useState(0);
  const [mentionClosed, setMentionClosed] = useState(null); // Esc 关掉的那个查询，换了字再弹
  useEffect(() => {
    if (mentionQ == null || !y?.sessions?.list) { setMentionItems([]); return undefined; }
    let alive = true;
    const timer = setTimeout(() => {
      y.sessions.list().then((r) => {
        if (!alive) return;
        const list = Array.isArray(r) ? r : (r?.sessions || []);
        const q = String(mentionQ || '').toLowerCase();
        const items = list
          .filter((s) => !s.archived)
          .filter((s) => !q || String(s.title || '').toLowerCase().includes(q))
          .sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0))
          .slice(0, 30)
          .map((s) => ({ id: s.id, title: s.title || '(无标题)', updatedAt: s.updatedAt || 0, turns: s.turns || 0 }));
        setMentionItems(items); setMentionIndex(0);
      }).catch(() => {});
    }, 150);
    return () => { alive = false; clearTimeout(timer); };
  }, [mentionQ, y]);
  const mentionOpen = mentionQ != null && mentionClosed !== mentionQ && mentionItems.length > 0;
  const chooseMention = (it) => {
    if (!it || !mentionMatch) return;
    const head = input.slice(0, mentionMatch.index) + (mentionMatch[1] || '');
    const next = head + `@session:${it.id} `;
    setInput(next);
    requestAnimationFrame(() => {
      const el = inputRef.current;
      el?.focus();
      try { el?.setSelectionRange(next.length, next.length); } catch { /* 忽略 */ }
    });
  };

  // ---- 权限 / 模型 / 思考强度（按会话保存，不再改全局默认） ----
  const changeMode = async (m) => {
    setPermMode(m);
    setMenu(null);
    try { const c = await y.getConfig(); const nc = { ...c, permissionMode: m }; await y.setConfig(nc); setCfg(nc); } catch { /* 忽略 */ }
  };
  // 运行中改模型/供应商：立刻落盘（主进程每次请求/每步开始重读），并给一条轻提示。
  // 正在流式输出的那一条不中断，所以忙碌时文案要说清「下一条/后续步骤生效」。
  // 提示里显示供应商**名字**而不是内部 id（如 p-mw7gt125-xtbip）：id 对用户没有意义，
  // 且名字拿不到时退回 id，至少不会是空的。
  const notifySwitch = (model, providerId = null) => {
    if (!activeId || typeof onNotice !== 'function') return; // 草稿态还没有会话，切换只记内存
    // 显示供应商名字 + 模型名，绝不暴露内部 providerId（用户 2026-11-16 反馈：显示 p-mw7gt125-xtbip）
    const label = model
      ? modelDisplayLabel(providerId ? `${providerId}/${model}` : model, allProviders)
      : t('未配置模型');
    // kind='model-switch'：发消息重建消息列表时也保留这条提示（一直停留）
    onNotice(busy
      ? t('已切换：后续步骤与下一条消息使用 {model}；本条正在输出的内容不中断', { model: label })
      : t('已切换：后续消息与步骤使用 {model}', { model: label }), 'model-switch');
  };
  const persistSessionCfg = async (patch, { close = true, notify = true } = {}) => {
    const next = { ...sessCfg, ...patch };
    setSessCfg(next);
    if (close) setMenu(null);
    // 忙碌时也允许切换：set-model 立即写盘，运行中的回合在「下一次模型请求/工作流下一步」读到新值
    if (activeId && y?.sessions?.setModel) {
      try { await y.sessions.setModel(activeId, next); } catch { /* 保存失败仅影响下次打开（主进程仍用内存快照） */ }
    }
    const switchedModel = 'model' in patch || 'providerId' in patch;
    if (notify && switchedModel) notifySwitch(next.model, next.providerId || sessCfg.providerId || null);
  };
  const chooseModel = (providerId, model) => persistSessionCfg({ providerId, model });
  const chooseEffort = (thinkingEffort, opts) => persistSessionCfg({ effort: thinkingEffort }, { ...(opts || {}), notify: false });

  // ---- 附件：粘贴截图 / 拖拽文件 / 加号选择 ----
  // 0.41：不设单文件大小上限（用户：客户端接任意 API，收不收由网关定）；保存失败会原样报错。
  const addFiles = async (files) => {
    if (!y?.saveAttachment) return;
    for (const f of Array.from(files || [])) {
      try {
        const dataBase64 = await readBase64(f);
        const saved = await y.saveAttachment({ name: f.name || 'pasted.png', dataBase64 });
        // 主进程失败时返回 { error }（IPC 安全层）：不能把它当附件加进去，否则发送时会带上 "- undefined"
        if (!saved || saved.error || !saved.path) throw new Error(saved?.error || t('附件保存失败'));
        let preview = null;
        if (String(f.type || '').startsWith('image/')) {
          // 主路径：从落盘文件回读（切会话/重开仍可显示）；大图在 previewFromPath 内缩到 ≤480px
          preview = await previewFromPath(y, saved.path);
          // 极端情况（落盘文件暂不可读）：退回内存 File 转 dataURL，仍缩到预览尺寸
          if (!preview) {
            try { preview = await shrinkImageDataUrl(await fileToDataUrl(f)); } catch { /* 保持 ▤ 占位 */ }
          }
        }
        setAttachments((prev) => [...prev, { ...saved, preview }]);
      } catch { /* 单个附件失败不阻断 */ }
    }
  };
  const pickAttachFiles = async () => {
    if (!y?.pickFiles) return;
    try {
      const paths = await y.pickFiles();
      setAttachments((prev) => [...prev, ...(paths || []).map((p) => ({ path: p, name: baseName(p), size: 0, preview: null }))]);
    } catch { /* 用户取消 */ }
  };
  const removeAttachment = (idx) => setAttachments((prev) => prev.filter((_, i) => i !== idx));

  // ---- 长粘贴文本块：≥8 行或 ≥1000 字符收成卡片（内容不进输入框，发送时并入正文） ----
  const addPastedBlock = (text) => {
    const body = String(text || '').replace(/\r\n?/g, '\n');
    if (!isLongPaste(body)) return false;
    setPastedBlocks((prev) => [...prev, { id: nextPasteId(), text: body, lines: countLines(body), expanded: false }]);
    return true;
  };
  const togglePasted = (id) => setPastedBlocks((prev) => prev.map((b) => (b.id === id ? { ...b, expanded: !b.expanded } : b)));
  const removePasted = (id) => setPastedBlocks((prev) => prev.filter((b) => b.id !== id));

  const onComposerKeyDown = (e) => {
    const imeComposing = !!(e.nativeEvent?.isComposing || e.keyCode === 229 || e.key === 'Process');
    // 0.33.1：Shift+Tab 切换计划模式（Claude Code 同款快捷键）
    if (e.key === 'Tab' && e.shiftKey && onTogglePlan) { e.preventDefault(); onTogglePlan(); return; }
    if (mentionOpen) {
      if (e.key === 'ArrowDown') { e.preventDefault(); setMentionIndex((v) => (v + 1) % mentionItems.length); return; }
      if (e.key === 'ArrowUp') { e.preventDefault(); setMentionIndex((v) => (v - 1 + mentionItems.length) % mentionItems.length); return; }
      if ((e.key === 'Enter' || e.key === 'Tab') && !e.shiftKey && !imeComposing) { e.preventDefault(); chooseMention(mentionItems[Math.min(mentionIndex, mentionItems.length - 1)]); return; }
      if (e.key === 'Escape') { e.preventDefault(); setMentionClosed(mentionQ); return; }
    }
    if (slashOpen && slashItems.length) {
      if (e.key === 'ArrowDown') { e.preventDefault(); setSlashIndex((v) => (v + 1) % slashItems.length); return; }
      if (e.key === 'ArrowUp') { e.preventDefault(); setSlashIndex((v) => (v - 1 + slashItems.length) % slashItems.length); return; }
      if (e.key === 'Enter' && !e.shiftKey && !imeComposing) { e.preventDefault(); chooseSlash(slashItems[Math.min(slashIndex, slashItems.length - 1)]); return; }
      if (e.key === 'Escape') { e.preventDefault(); setInput(''); return; }
    }
    if (e.key === 'Enter' && !e.shiftKey && !imeComposing) { e.preventDefault(); send(); }
  };

  // 0.41.3：发送键 / 排队键的可用性：有文字、有粘贴块、有点评、**或者只有附件（图片）** 都算有内容。
  // 以前只数文字/粘贴/点评，只挂图片时发送键是灰的、点不动（用户实测：只有图片也要能发）。
  const ready = canSend({ input, pastedBlocks, comments, attachments });
  const ctxPercent = ctxStats?.measured?.prompt
    ? Math.min(100, (ctxStats.measured.prompt / ctxStats.window) * 100)
    : (ctxStats?.percent || 0);
  const hasCtxStats = !!ctxStats && (ctxStats.measured?.prompt != null || Number.isFinite(ctxStats.percent));
  const speedText = formatTokPerSec(tokenSpeed?.tokPerSec);

  return (
    /* 输入区（与消息区同宽） */
    <div className="shrink-0 px-5 pb-3 pt-1">
      <div className="fc-chat-col">
        {/* 权限确认条：agent 请求执行敏感操作（run_command）时弹出，三选一回传主进程 */}
        {approval && (
          <div data-testid="approval-bar"
            className="mb-2.5 rounded-xl border border-gold/50 bg-gold/10 px-4 py-3 animate-[fadeIn_.2s_ease]">
            <div className="flex items-center gap-2 text-xs font-medium text-goldSoft">
              <IconShield />
              <span>{t(approval.tool === 'edit_file' ? 'Agent 请求修改文件，需要你的授权' : approval.tool === 'write_file' ? 'Agent 请求写入文件，需要你的授权' : approval.tool === 'listener' ? 'Agent 请求创建监听器（以后会定时在后台执行这条命令），需要你的授权' : 'Agent 请求执行命令，需要你的授权')}</span>
              <span className="ml-auto text-[11px] font-normal text-mute/70">{t('120 秒内未处理将自动拒绝')}</span>
            </div>
            {approvalSessionTitle ? (
              <div data-testid="approval-session" className="mt-1 text-[11px] font-normal text-mute/65">
                {t('来自会话：{name}', { name: approvalSessionTitle })}
              </div>
            ) : null}
            <div data-testid="approval-summary"
              className="glass-card mt-2 rounded-xl px-3 py-2 font-mono text-xs text-ink/90 break-all whitespace-pre-wrap max-h-28 overflow-y-auto overscroll-contain">
              {approval.summary || t('(空命令)')}
            </div>
            <div className="mt-2.5 flex items-center gap-2">
              <button data-testid="approval-allow-once" onClick={() => decideApproval('allowed-once')}
                className="btn-primary px-3 py-1.5 text-xs">{t('允许一次')}</button>
              <button data-testid="approval-allow-session" onClick={() => decideApproval('always-session')}
                className="btn-ghost px-3 py-1.5 text-xs !text-goldSoft !border-gold/40 hover:!bg-gold/10">{t('本会话总是允许')}</button>
              {approval.rule ? (
                <button data-testid="approval-allow-rule" onClick={() => decideApproval('always-session', { saveRule: true })}
                  title={t('写入设置 → 权限规则：{rule}', { rule: approval.rule })}
                  className="btn-ghost px-3 py-1.5 text-xs text-mute hover:text-ink">
                  {t('总是允许')} <code className="font-mono text-[11px] text-goldSoft/80">{approval.rule}</code>
                </button>
              ) : null}
              <button data-testid="approval-reject" onClick={() => decideApproval('rejected')}
                className="ml-auto rounded-lg border border-red-500/40 px-3 py-1.5 text-xs text-red-300 hover:bg-red-500/10 transition-[background-color,border-color,color,transform] duration-150 active:scale-[0.98] focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-red-400/60">{t('拒绝')}</button>
            </div>
          </div>
        )}
        {/* 排队卡片（当前回合进行中还能继续发消息）：FIFO，回合结束后自动发队首 */}
        {queueItems.length > 0 && (
          <div className="mb-2.5 space-y-1.5" data-testid="queue-list">
            <div className="flex items-center gap-2 px-1">
              <span className="badge bg-gold/15 text-goldSoft border border-gold/35">{t('排队 {n}', { n: queueItems.length })}</span>
              <span className="text-[10px] text-mute/55" data-testid="queue-hint">
                {queueHeld
                  ? t('有 {n} 条排队消息，点发送', { n: queueItems.length })
                  : t('当前回合结束后自动发送（Steer 会中断当前回合并重发）')}
              </span>
            </div>
            {queueItems.map((item, idx) => (
              <div key={item.id} data-testid="queue-item"
                className="glass-card flex items-center gap-2 rounded-xl border border-gold/20 px-3 py-2">
                <span className="shrink-0 font-mono text-[10px] text-goldSoft/60">{idx + 1}</span>
                <span className="min-w-0 flex-1 truncate text-xs text-ink/85"
                  title={[item.text, ...(item.pasted || [])].filter(Boolean).join('\n\n') || 'Pasted text'}>
                  {item.text || (item.pasted?.length
                    ? t('Pasted text · {n} 行', { n: item.pasted.reduce((n, chunk) => n + countLines(chunk), 0) })
                    : t('(空)'))}
                </span>
                {item.previews?.length ? <span className="shrink-0 text-[10px] text-mute/50">{t('附件 {n}', { n: item.previews.length })}</span> : null}
                <button type="button" data-testid="queue-send" onClick={() => sendQueueItemNow(item.id)} disabled={busy || stopping || steering}
                  title={(busy || stopping) ? t('当前回合仍在运行，无法立即发送排队消息（可等它结束或点停止）') : t('立即发送这条（停止/报错收尾后队列不再自动发送）')}
                  className="shrink-0 rounded-md border border-jade/40 px-2 py-0.5 text-[10px] text-jade hover:bg-jade/15 transition-colors disabled:opacity-40 disabled:cursor-not-allowed disabled:hover:bg-transparent">{t('发送')}</button>
                {steerQueueItem ? (
                  <button type="button" data-testid="queue-steer" onClick={() => steerQueueItem(item)} disabled={steering}
                    title={steering ? t('正在中断当前回合…') : (busy && !stopping ? t('中断当前回合，并用这条消息重开一个新回合') : t('当前回合未在运行，无法 Steer'))}
                    className="shrink-0 rounded-md border border-gold/40 px-2 py-0.5 text-[10px] text-goldSoft hover:bg-gold/15 transition-colors disabled:opacity-40 disabled:cursor-not-allowed disabled:hover:bg-transparent">Steer</button>
                ) : null}
                <button type="button" data-testid="queue-edit" onClick={() => moveQueueItemToInput(item.id)}
                  title={t('取回编辑（从队列移除，内容放回输入框）')}
                  className="shrink-0 rounded-md p-1 text-mute/55 hover:text-goldSoft hover:bg-lift/5 transition-colors">
                  <IconEdit />
                </button>
                <button type="button" data-testid="queue-remove" onClick={() => removeQueueItem(item.id)}
                  title={t('移除此条')}
                  className="shrink-0 rounded-md p-1 text-mute/55 hover:text-red-300 hover:bg-red-500/10 transition-colors">
                  <IconTrash />
                </button>
              </div>
            ))}
          </div>
        )}
        <div
          className={`glass-composer relative z-30 rounded-[20px] fc-composer-box ${dragging ? 'fc-drag' : ''}`}
          onDragOver={(e) => { e.preventDefault(); setDragging(true); }}
          onDragLeave={() => setDragging(false)}
          onDrop={async (e) => { e.preventDefault(); setDragging(false); await addFiles(e.dataTransfer?.files); }}
        >
          {editing && (
            <div className="flex items-center gap-2 px-3 pt-2.5 text-[11px]">
              <span className="badge bg-gold/15 text-goldSoft border border-gold/35">{t('编辑中')}</span>
              <span className="text-mute/60">{t('发送后将从这条消息重开，后面的对话会被丢弃')}</span>
              <button onClick={cancelEdit} className="ml-auto text-mute/60 hover:text-ink transition-colors">{t('取消')}</button>
            </div>
          )}
          {editing && editing.restorable > 0 && (
            <label className="flex items-center gap-2 px-3 pt-1.5 text-[11px] text-mute/80 cursor-pointer select-none">
              <input type="checkbox" checked={!!editing.restoreFiles} onChange={(e) => onToggleEditRestore?.(e.target.checked)} className="accent-[rgb(var(--fc-gold))]" />
              {t('同时把 AI 之后改过的 {n} 个文件恢复到这条消息之前', { n: editing.restorable })}
            </label>
          )}
          {comments.length > 0 && (
            <div data-testid="composer-comments" className="flex flex-wrap gap-1.5 px-3 pt-2.5">
              {comments.map((c) => (
                <span key={c.id} data-testid="composer-comment-chip" title={c.text}
                  className="inline-flex max-w-[300px] items-center gap-1.5 rounded-lg border border-gold/35 bg-gold/[0.10] px-2 py-1 text-[11px] text-goldSoft">
                  <span className="shrink-0 font-mono text-[10px] text-goldDeep">{t('点评')}</span>
                  <span className="truncate">{c.label || t('产物')}</span>
                  <button type="button" data-testid="composer-comment-remove" onClick={() => onRemoveComment?.(c.id)}
                    title={t('移除这条点评')}
                    className="shrink-0 rounded text-mute/60 hover:text-red-300">✕</button>
                </span>
              ))}
            </div>
          )}
          {attachments.length > 0 && (
            <div className="flex flex-wrap gap-1.5 px-3 pt-2.5">
              {attachments.map((a, i) => (
                <AttachmentChip key={a.path} item={a} onRemove={() => removeAttachment(i)} />
              ))}
            </div>
          )}
          {/* 长粘贴：收成「Pasted text」卡片（默认折叠，点击展开纯文本全文） */}
          {pastedBlocks.length > 0 && (
            <div className="space-y-1.5 px-3 pt-2.5">
              {pastedBlocks.map((b) => (
                <div key={b.id} data-testid="pasted-card"
                  className="overflow-hidden rounded-xl border border-edge bg-lift/[0.035]">
                  <div role="button" tabIndex={0}
                    onClick={() => togglePasted(b.id)}
                    onKeyDown={(e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); togglePasted(b.id); } }}
                    title={b.expanded ? t('收起粘贴文本') : t('展开粘贴文本')}
                    className="flex w-full items-center gap-2 px-2.5 py-1.5 text-left cursor-pointer hover:bg-lift/5 transition-colors">
                    <IconPaste />
                    <span className="shrink-0 text-[11px] text-goldSoft">Pasted text</span>
                    <span className="shrink-0 text-[10px] text-mute/55">{t('{n} 行', { n: b.lines })}</span>
                    <span className="min-w-0 flex-1 truncate text-[11px] text-mute/70">{b.text.split('\n')[0]}</span>
                    <button type="button" title={t('删除粘贴文本')}
                      onClick={(e) => { e.stopPropagation(); removePasted(b.id); }}
                      className="shrink-0 rounded-md p-1 text-mute/45 hover:text-red-300 hover:bg-red-500/10 transition-colors">
                      <IconTrash />
                    </button>
                    <span className={`shrink-0 text-[10px] text-mute/40 transition-transform duration-200 ${b.expanded ? 'rotate-180' : ''}`}>▾</span>
                  </div>
                  {b.expanded && (
                    <pre data-testid="pasted-text-full"
                      className="max-h-[40vh] overflow-auto whitespace-pre-wrap break-words border-t border-edge bg-base px-3 py-2 font-mono text-[12px] leading-6 text-ink/80">
                      {b.text}
                    </pre>
                  )}
                </div>
              ))}
            </div>
          )}
          <div className="px-3.5 pt-3">
            <textarea
              ref={inputRef}
              rows={1}
              value={input}
              onChange={(e) => setInput(e.target.value)}
              onPaste={(e) => {
                const files = Array.from(e.clipboardData?.files || []);
                if (files.length) { e.preventDefault(); addFiles(files); return; }
                // 长文本不直接塞进输入框：收成「Pasted text」卡片（短文本保持原样粘贴）
                const pasted = e.clipboardData?.getData('text/plain') || '';
                if (isLongPaste(pasted)) { e.preventDefault(); addPastedBlock(pasted); }
              }}
              onKeyDown={onComposerKeyDown}
              placeholder={y ? (busy ? t('输入消息排队，回合结束后自动发送（Enter 入队）…') : t('输入消息，/ 唤起技能，Enter 发送…')) : t('IPC 不可用（浏览器直开）')}
              disabled={!y}
              className="w-full bg-transparent outline-none resize-none text-sm leading-6 placeholder:text-mute/45 disabled:opacity-50"
            />
          </div>

          {/* 底部工具条：只有图标与文字，没有边框（对齐 ZCode）
              窄宽度（右栏并排 / 窗口小）时每个元素都必须单行：原来没有 nowrap、没有 min-w-0，
              420px 以下 "Full access" 和 "Type / for skills" 会被拆成两三行，工具条高度从 36 涨到 50。
              现在：文字一律 nowrap + 省略号；次要提示在窄容器里隐藏（见 styles.css 的容器查询）。 */}
          <div className="flex items-center gap-0.5 px-2 pb-2 fc-composer-bar">
            <button onClick={pickAttachFiles} title={t('添加文件（也可直接粘贴截图 / 拖拽文件）')}
              className="shrink-0 h-7 w-7 rounded-lg text-mute/70 hover:text-goldSoft hover:bg-lift/[0.06] transition-colors flex items-center justify-center">
              <IconPlus />
            </button>
            <div className="relative fc-shrink-label" data-composer-menu="perm">
              <button onClick={() => setMenu(menu === 'perm' ? null : 'perm')}
                title={permMode === 'full' ? t('完全权限（点击切换）') : t('标准审批（点击切换）')}
                aria-label={permMode === 'full' ? t('完全权限') : t('标准审批')}
                className={`inline-flex items-center justify-center rounded-lg px-2 py-1.5 transition-colors hover:bg-lift/[0.06] whitespace-nowrap ${permMode === 'full' ? 'text-goldSoft' : 'text-mute hover:text-ink'}`}>
                <IconShield />
              </button>
              {menu === 'perm' && (
                <div className="glass-pop pop-in absolute bottom-full mb-1.5 left-0 w-60 rounded-2xl p-1.5 z-40">
                  <button onClick={() => changeMode('ask')} className={`w-full text-left px-2.5 py-2 rounded-lg transition-colors text-xs ${permMode === 'ask' ? 'bg-gold/10 text-goldSoft' : 'hover:bg-lift/5'}`}>
                    {t('标准审批')}<span className="block text-[10px] text-mute mt-0.5">{t('执行命令前每次确认（默认）')}</span>
                  </button>
                  <button onClick={() => changeMode('full')} className={`w-full text-left px-2.5 py-2 rounded-lg transition-colors text-xs ${permMode === 'full' ? 'bg-gold/10 text-goldSoft' : 'hover:bg-lift/5'}`}>
                    {t('完全权限')}<span className="block text-[10px] text-mute mt-0.5">{t('不再询问；灾难命令仍会被拦截')}</span>
                  </button>
                </div>
              )}
            </div>

            {onTogglePlan ? (
              <button onClick={onTogglePlan} data-testid="plan-toggle" aria-pressed={planMode}
                title={planMode ? t('计划模式已开：AI 先调查、出计划，你批准后才改文件（Shift+Tab 关闭）') : t('计划模式：先出计划、批准后再动手（Shift+Tab）')}
                className={`inline-flex items-center gap-1 rounded-lg px-2 py-1.5 text-[11px] whitespace-nowrap transition-colors ${planMode ? 'bg-gold/[0.12] text-goldSoft' : 'text-mute/70 hover:text-ink hover:bg-lift/[0.06]'}`}>
                <IconPlanMode />
                <span className="fc-hide-narrow">{t('计划')}</span>
              </button>
            ) : null}

            <div className="ml-auto flex items-center gap-1 fc-right-group">
              <div className="relative" data-composer-menu="context">
                <button
                  onMouseEnter={() => setMenu('context')}
                  onMouseLeave={() => setMenu((m) => (m === 'context' ? null : m))}
                  onClick={() => setMenu(menu === 'context' ? null : 'context')}
                  title={t('上下文使用情况')}
                  className="inline-flex items-center gap-1 p-1 rounded-full hover:bg-lift/5 transition-colors whitespace-nowrap">
                  <ContextRing percent={ctxPercent} />
                  {hasCtxStats ? (
                    <span className="fc-hide-narrow text-[11px] font-mono tabular-nums text-mute/65">
                      {ctxPercent.toFixed(1)}%
                    </span>
                  ) : null}
                </button>
                {menu === 'context' && (
                  <div onMouseEnter={() => setMenu('context')} onMouseLeave={() => setMenu((m) => (m === 'context' ? null : m))}
                    className="glass-pop pop-in absolute bottom-full mb-2 right-0 w-[352px] rounded-2xl p-3 z-50">
                    {(() => {
                      // 实测 = 服务端 usage.prompt_tokens（本轮最后一次请求，含工具输出）；估算 = 下一轮会发出去的内容
                      const measured = ctxStats?.measured || null;
                      const pct = measured?.prompt ? Math.min(100, (measured.prompt / ctxStats.window) * 100) : (ctxStats?.percent || 0);
                      const shownTokens = measured?.prompt || ctxStats?.used || 0;
                      return (
                        <>
                          <div className="flex items-baseline justify-between">
                            <span className="text-xs text-ink/85">Context windows</span>
                            <span className="text-[11px] font-mono text-mute/60">
                              {ctxStats ? `${fmtTokens(shownTokens)}/${fmtTokens(ctxStats.window)}` : '—'}
                            </span>
                          </div>
                          <div className="mt-1 flex items-center gap-1.5 text-[11px] text-mute/60">
                            {measured?.prompt ? (
                              <>
                                <span>{t('实测 {pct}%', { pct: pct.toFixed(1) })}</span>
                                <span className="text-mute/25">·</span>
                                <span className="text-mute/45">{t('下一轮估算 {tokens}（{pct}%）', { tokens: fmtTokens(ctxStats.used), pct: ctxStats.percent.toFixed(1) })}</span>
                              </>
                            ) : (
                              <span>{busy ? t('估算 {pct}%（下一轮请求） · 本轮进行中，暂无实测', { pct: pct.toFixed(1) }) : t('估算 {pct}%（下一轮请求）', { pct: pct.toFixed(1) })}</span>
                            )}
                          </div>
                          <div className="mt-1.5 h-1.5 rounded-full bg-lift/10 overflow-hidden">
                            <div className="h-full rounded-full bg-goldSoft transition-all duration-300" style={{ width: `${pct}%` }} />
                          </div>
                          <div className="mt-1 text-[10px] leading-relaxed text-mute/40">
                            {measured?.prompt ? t('实测＝本轮最后一次请求（含工具输出）；估算只算下一轮要发的内容（不含历史工具输出）') : t('估算＝下一轮要发的内容（不含历史工具输出）')}
                          </div>
                        </>
                      );
                    })()}
                    <div className="mt-2.5 mb-1 text-[10px] text-mute/40">{t('下一轮构成（按估算）')}</div>
                    <div className="space-y-1.5">
                      {[
                        ['Messages', 'messages', 'bg-goldSoft'],
                        ['System tools', 'systemTools', 'bg-[#7aa2ff]'],
                        ['MCP tools', 'mcpTools', 'bg-[#9b8cff]'],
                        ['Meta context', 'metaContext', 'bg-[#6fd3c7]'],
                        ['Skills', 'skills', 'bg-[#c6d36f]'],
                        ['System prompt', 'systemPrompt', 'bg-[#d38f6f]']
                      ].map(([label, key, color]) => {
                        const v = ctxStats?.breakdown?.[key] || 0;
                        const pct = ctxStats?.used ? (v / ctxStats.used) * 100 : 0;
                        return (
                          <div key={key} className="flex items-center gap-2 text-[11px]">
                            <span className={`w-2 h-2 rounded-full ${color}`} />
                            <span className="text-mute/70">{label}</span>
                            <span className="ml-auto font-mono text-mute/50">{pct.toFixed(1)}%</span>
                          </div>
                        );
                      })}
                    </div>
                    <div className="mt-2.5 pt-2 border-t border-edge/70 flex items-center justify-between text-[11px]">
                      <span className="text-mute/60">Last request cache hit</span>
                      <span className="font-mono text-mute/70">{ctxStats?.cacheHit != null ? `${ctxStats.cacheHit.toFixed(1)}%` : t('—（网关未返回缓存字段）')}</span>
                    </div>
                    <div className="mt-1.5 text-[10px] text-mute/35 leading-relaxed">{t('估算口径：CJK 1 字≈1 token、4 字符≈1 token；上下文上限在模型设置里改。')}</div>
                  </div>
                )}
              </div>
              {speedText ? (
                <span
                  data-testid="token-speed"
                  title={buildTokenSpeedTooltip(tokenSpeed, t)}
                  className={`fc-hide-narrow inline-flex items-center gap-1 px-1.5 py-0.5 rounded-md text-[11px] font-mono tabular-nums whitespace-nowrap select-none ${tokenSpeed?.live ? 'text-goldSoft/90' : 'text-mute/70'}`}
                >
                  <IconSpeed />
                  <span>{speedText}</span>
                </span>
              ) : null}
              <div className="relative" ref={modelMenuRef}>
                {/* 模型入口：默认显示「模型名 + 思考强度」；只有输入框窄到装不下名字时，
                    才整块缩成一个立方体图标（见 styles.css 的 fc-model-full / fc-model-icon 容器查询）。
                    不是一开始就只给图标——那样用户看不出当前在用哪个模型。 */}
                <button onClick={() => { setMenu(menu === 'model' ? null : 'model'); setProviderMenu(false); }}
                  title={`${activeModel || t('未配置模型')} · ${effortLabel}`}
                  aria-label={t('模型与思考强度')}
                  data-ui="model-menu-trigger"
                  className="shrink-0 rounded-lg flex items-center justify-center text-[11px] text-mute hover:text-goldSoft hover:bg-lift/[0.06] transition-colors duration-200 relative h-7 px-1.5 fc-model-btn">
                  {/* 宽态：名字 + effort + 箭头 */}
                  <span className="fc-model-full inline-flex items-center gap-1.5 whitespace-nowrap min-w-0">
                    <span className="truncate min-w-0">{activeModel || t('未配置模型')}</span>
                    <span className="text-mute/45 shrink-0">{effortLabel}</span>
                    <svg width="9" height="9" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" className="shrink-0"><path d="M6 9l6 6 6-6" /></svg>
                  </span>
                  {/* 窄态：只剩立方体 */}
                  <span className="fc-model-icon items-center justify-center" aria-hidden="true"><IconCube /></span>
                  {/* 0.34.0：删掉压缩中的绿点（用户：「把压缩上下文时候的这个对话框中绿色的点也去掉」）。
                      压缩状态已经在消息流里有一条带扫光的分隔线，输入框再挂一个点属于重复提示，
                      而且在窄态下会贴在立方体图标的右上角，看着像图标坏了。 */}
                </button>
                {menu === 'model' && (
                  <div className="glass-pop absolute bottom-full mb-2 right-0 w-[300px] rounded-2xl z-50 pop-in">
                    {/* 供应商头：鼠标移上来就弹供应商列表（点一下也能开/关）；点供应商只是切到它的模型列表 */}
                    <button onMouseEnter={openProviderMenu} onMouseLeave={scheduleProviderClose} onFocus={openProviderMenu} onClick={() => setProviderMenu(!providerMenu)}
                      className="w-full flex items-center gap-2 px-3 py-2.5 hover:bg-lift/5 transition-colors text-left">
                      <span className="w-5 h-5 rounded-md bg-gold/15 border border-gold/40 flex items-center justify-center text-[11px] text-goldSoft">⌬</span>
                      <span className="text-[13px] text-ink/90 truncate">{viewProv?.name || t('未配置供应商')}</span>
                      <span className="text-[9px] px-1 py-0.5 rounded border border-edge text-mute/55">API</span>
                      <svg className="ml-auto shrink-0 text-mute/50" width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2"><path d="M9 18l6-6-6-6" /></svg>
                    </button>

                    <div className="px-3 pt-2 pb-1 text-[10px] text-mute/50">Models</div>
                    <div className="max-h-56 overflow-y-auto overscroll-contain px-1.5 pb-1">
                      {viewModelEntries.map((m) => (
                        <button key={m.id} onClick={() => chooseModel(viewProv.id, m.id)}
                          className={`w-full flex items-center gap-2 px-2.5 py-2 rounded-lg text-xs font-mono transition-colors ${m.id === viewModel ? 'bg-lift/[0.06] text-ink' : 'text-ink/75 hover:bg-lift/5'}`}>
                          <span className="truncate">{m.id}</span>
                          {effectiveVision(m, viewProv) ? <span className="text-[9px] px-1.5 py-0.5 rounded-full border border-edge text-mute/60 font-sans shrink-0">Vision</span> : null}
                          {/* 当前项只打一个勾（2026-11-20 用户要求：不要额外一行 Current，重复信息占位） */}
                          {m.id === viewModel
                            ? <span className="ml-auto shrink-0 flex items-center gap-1.5">
                              <span className="text-[10px] font-sans text-goldSoft">{effortLabel}</span>
                              <span className="text-jade">✓</span>
                            </span>
                            : null}
                        </button>
                      ))}
                      {viewModelEntries.length === 0 && (
                        <div className="px-2.5 py-3 text-[11px] text-mute">
                          {t('该供应商还没有模型')}
                          <button onClick={() => { setMenu(null); onGoSettings(); }} className="ml-2 text-goldSoft hover:underline underline-offset-2">{t('去添加')}</button>
                        </div>
                      )}
                    </div>
                    <div className="border-t border-edge/70 px-3 py-2.5">
                      <div className="flex items-center gap-2 text-[11px]">
                        <span className="text-mute">Effort</span>
                        <span className="text-ink/85">{effortLabel}</span>
                        <span className="ml-auto text-[10px] text-mute/40">Ctrl+T</span>
                      </div>
                      <input type="range" min="0" max="4" step="0.01" value={sliderPos}
                        onChange={(e) => {
                          const v = Number(e.target.value);
                          setEffortPos(v);
                          const lvl = EFFORTS[Math.round(v)]?.v;
                          if (lvl && lvl !== effort) chooseEffort(lvl, { close: false });
                        }}
                        onMouseUp={() => setEffortPos(null)}
                        onTouchEnd={() => setEffortPos(null)}
                        className="effort-slider w-full mt-2" />
                    </div>

                    {/* 供应商列表：浮在面板左侧，切换不用跳去模型设置 */}
                    {providerMenu && (
                      <div onMouseEnter={openProviderMenu} onMouseLeave={scheduleProviderClose}
                        className="glass-pop absolute right-full top-0 mr-2 w-56 rounded-2xl p-1.5 z-[60] pop-in">
                        <div className="px-2.5 py-1.5 text-[10px] text-mute/50">{t('供应商（{n}）', { n: providerMenuEntries.length })}</div>
                        {providerMenuEntries.length === 0 && <div className="px-2.5 py-3 text-[11px] text-mute">{t('还没有供应商，请到「模型设置」添加')}</div>}
                        {providerMenuEntries.map((p) => (
                          <button key={p.id} onClick={() => { setViewProvId(p.id); setProviderMenu(false); }}
                            className={`w-full flex items-center gap-2 px-2.5 py-2 rounded-lg text-xs transition-colors ${p.isViewed ? 'bg-lift/[0.06] text-ink' : (p.disabled ? 'text-mute/45 hover:bg-lift/5' : 'text-ink/75 hover:bg-lift/5')}`}>
                            <span className="truncate">{p.name}</span>
                            <span className="text-[9px] px-1 py-0.5 rounded border border-edge text-mute/50">API</span>
                            {p.disabled ? <span className="text-[9px] px-1 py-0.5 rounded border border-edge/70 text-mute/45">{t('已停用')}</span> : null}
                            {p.isEmpty ? <span className="text-[9px] text-amber-400/80">{t('无模型')}</span> : null}
                            {p.isActive ? <span className="ml-auto text-jade">✓</span> : null}
                          </button>
                        ))}
                        <button onClick={() => { setMenu(null); onGoSettings(); }}
                          className="w-full text-left px-2.5 py-2 mt-1 rounded-lg text-xs text-mute hover:text-goldSoft hover:bg-lift/5 border-t border-edge/60">
                          Manage models
                        </button>
                      </div>
                    )}
                  </div>
                )}
              </div>
            </div>
            {/* 发送键：金色方块（busy 时变成停止 + 可选「排队发送」；已点停止则变为「停止中…」且禁用重复点击） */}
            {busy || stopping ? (
              <>
                {/* 注意：这里必须转布尔。input 为空时 ('' || 0) 是数字 0，
                    React 的 {0 && <x/>} 会把「0」当成文本渲染出来（就是那个多余的 0） */}
                {!!(input.trim() || pastedBlocks.length || attachments.length) && (
                  <button onClick={() => send()} data-testid="queue-send"
                    title={t('排队发送（当前回合结束后自动发送）')}
                    className="ml-1.5 shrink-0 h-7 w-7 rounded-[9px] flex items-center justify-center border border-gold/45 text-goldSoft hover:bg-gold/15 transition-[background-color,border-color,transform] duration-150 active:scale-95 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-gold/50">
                    <IconSend />
                  </button>
                )}
                <button onClick={stop} disabled={stopping} title={stopping ? t('正在中断，请稍候') : t('停止本回合')}
                  className={`ml-1.5 shrink-0 h-7 rounded-[9px] flex items-center justify-center gap-1 transition-[background-color,transform] duration-150 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-gold/60 ${stopping ? 'px-2 bg-gold/60 text-[rgb(var(--fc-on-gold))] cursor-not-allowed' : 'w-7 bg-gold hover:bg-goldSoft active:scale-95 text-[rgb(var(--fc-on-gold))]'}`}>
                  {stopping ? (
                    <>
                      <svg className="animate-spin" width="10" height="10" viewBox="0 0 12 12" aria-hidden="true"><circle cx="6" cy="6" r="4.5" fill="none" stroke="currentColor" strokeWidth="1.5" strokeDasharray="6 4" /></svg>
                      <span className="text-[10px] font-medium leading-none">{t('停止中…')}</span>
                    </>
                  ) : (
                    <svg width="10" height="10" viewBox="0 0 12 12"><rect x="1" y="1" width="10" height="10" rx="2" fill="currentColor" /></svg>
                  )}
                </button>
              </>
            ) : (
              <button onClick={() => send()} data-testid="composer-send" disabled={!y || !ready} title={t('发送')}
                className="ml-1.5 shrink-0 h-7 w-7 rounded-[9px] flex items-center justify-center bg-gold text-[rgb(var(--fc-on-gold))] hover:bg-goldSoft active:scale-95 disabled:opacity-60 disabled:active:scale-100 transition-[background-color,transform,opacity] duration-150 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-gold/60">
                <IconSend />
              </button>
            )}
          </div>

          {/* @ 会话引用候选（0.34.1：@ 指向本项目的历史会话，AI 会附上该会话的完整对话记录） */}
          {mentionOpen && (
            <div className="glass-pop absolute bottom-full mb-2 left-0 right-0 rounded-2xl overflow-hidden z-50 pop-in" data-testid="mention-menu">
              <div className="max-h-72 overflow-y-auto overscroll-contain p-1.5">
                {mentionItems.map((it, idx) => {
                  const age = (() => {
                    const ms = Date.now() - (it.updatedAt || 0);
                    if (!it.updatedAt) return '';
                    const m = Math.floor(ms / 60000);
                    if (m < 60) return `${Math.max(m, 0)}m`;
                    const h = Math.floor(m / 60); if (h < 24) return `${h}h`;
                    return `${Math.floor(h / 24)}d`;
                  })();
                  return (
                    <button key={it.id}
                      onMouseDown={(e) => e.preventDefault()}
                      onClick={() => chooseMention(it)}
                      onMouseEnter={() => setMentionIndex(idx)}
                      className={`fc-menu-row w-full flex items-center gap-2.5 px-2.5 py-[6px] rounded-lg text-left ${idx === Math.min(mentionIndex, mentionItems.length - 1) ? 'bg-lift/[0.08]' : 'hover:bg-lift/[0.05]'}`}>
                      <span className="shrink-0 w-1.5 h-1.5 rounded-full bg-gold/80" />
                      <span className="min-w-0 flex-1 truncate text-[12px] text-ink/90">{it.title}</span>
                      {it.turns ? <span className="shrink-0 text-[10px] text-mute/50">{it.turns} 轮</span> : null}
                      <span className="shrink-0 font-mono text-[11px] text-mute/60">{age}</span>
                    </button>
                  );
                })}
                <div className="px-3 pt-2 pb-1 text-[10px] text-mute/50 border-t border-lift/[0.06] mt-1">
                  {t('@ 引用本项目的会话（发送时附上完整对话记录，AI 会去翻看）· ↑↓ 选择 · Enter/Tab 确认 · Esc 关闭')}
                </div>
              </div>
            </div>
          )}

          {/* / 技能菜单（命令 + 方法论 + 自带/项目/外部技能，按组分节，仿 Claude Code） */}
          {slashOpen && (
            <div className="glass-pop absolute bottom-full mb-2 left-0 right-0 rounded-2xl overflow-hidden z-50 pop-in">
              <div className="max-h-80 overflow-y-auto overscroll-contain p-1.5">
                {slashItems.length === 0 ? (
                  <div className="px-3 py-4 text-[11px] text-mute">{t('没有匹配的命令或技能')}</div>
                ) : slashItems.map((item, idx) => {
                  // 分组标题：只在「组变了」时插一行，不参与键盘选中（索引仍按 item 计）
                  const showHead = idx === 0 || slashItems[idx - 1].group !== item.group;
                  const head = item.type === 'command'
                    ? t('命令')
                    : t(SKILL_GROUPS.find((g) => g.id === item.group)?.label || '技能');
                  // 副标题：命令显示短标签（/wake → 定时唤醒 / Scheduled wake-up），
                  // 技能显示真正的 description（buildSlashItems 已按语言选好，第三方的原样英文），
                  // 所以这里不再判 lang —— 再判一次会让中文界面的第三方技能只剩 slug。
                  const sub = item.type === 'command' ? t(item.cn) : (item.description || t(item.cn));
                  return (
                    <React.Fragment key={item.group + item.type + item.id}>
                      {showHead && (
                        <div className="fc-menu-head px-2.5 pt-2 pb-1 text-[9.5px] uppercase tracking-[0.08em] text-mute/50">
                          {head}
                        </div>
                      )}
                      <button
                        onMouseDown={(e) => e.preventDefault()}
                        onClick={() => chooseSlash(item)}
                        onMouseEnter={() => setSlashIndex(idx)}
                        className={`fc-menu-row w-full flex items-center gap-3 px-2.5 py-[7px] rounded-lg text-left ${idx === Math.min(slashIndex, slashItems.length - 1) ? 'bg-lift/[0.08]' : 'hover:bg-lift/[0.05]'}`}>
                        <span className={`shrink-0 w-1.5 h-1.5 rounded-full ${item.type === 'command' ? 'bg-gold' : 'bg-jade/80'}`} />
                        <span className="shrink-0 min-w-[148px] font-mono text-[12px] text-ink/90">/{item.name}</span>
                        <span className="min-w-0 flex-1 truncate text-left text-[11.5px] text-mute">{sub}</span>
                        <span className={`shrink-0 text-[10px] px-1.5 py-0.5 rounded-md ${item.type === 'command' ? 'text-goldSoft/90 bg-gold/[0.10]' : 'text-mute/70 bg-lift/[0.05]'}`}>
                          {item.type === 'command' ? t('命令') : t('技能')}
                        </span>
                      </button>
                    </React.Fragment>
                  );
                })}
                <div className="px-3 pt-2 pb-1 text-[10px] text-mute/50 border-t border-lift/[0.06] mt-1">
                  {t('↑↓ 选择 · Enter 确认 · Esc 关闭')}
                </div>
              </div>
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
