// 右侧产物预览：图片 / HTML / 视频 / PDF·PPT·Word（分页）/ 文本（agent 生成的文件可直接点开看）
// .md/.markdown 走 markdown 渲染（与聊天气泡同一套净化渲染器），其余文本保持等宽原文
import React, { useEffect, useRef, useState } from 'react';
import { t } from '../i18n/core.mjs';
import { renderMarkdown } from './md.jsx';
import { PdfPager } from './PdfPager.jsx';
import { RegionComment } from './RegionComment.jsx';
import { planPanelLayout, clampPanelWidth, shouldClosePanel } from '../lib/panel-layout.mjs';
import { useWindowWidth } from '../lib/use-window-width.mjs';
import { partitionArtifacts, shotGroupView, SHOT_GROUP_DEFAULT_EXPANDED } from '../lib/artifact-groups.mjs';

export const PREVIEW_EXTS = new Set([
  '.png', '.jpg', '.jpeg', '.gif', '.webp', '.svg', '.bmp',
  '.html', '.htm', '.pdf',
  '.mp4', '.m4v', '.webm', '.mov', '.ogv',
  '.pptx', '.ppt', '.pps', '.ppsx', '.odp', '.key', '.docx', '.doc', '.odt', '.rtf',
  '.txt', '.md', '.markdown', '.json', '.js', '.mjs', '.css', '.csv', '.log', '.xml', '.yml', '.yaml'
]);

const VIDEO_RE = /^\.(mp4|m4v|webm|mov|ogv)$/;
const SLIDES_RE = /^\.(pptx?|ppsx?|odp|key|pdf|docx?|odt|rtf)$/;

export const isMarkdownArtifact = (p) => /\.(md|markdown)$/i.test(String(p || ''));

// HTML 产物在右侧栏打开时自动拉起默认浏览器；短窗口去重避免 React StrictMode 双触发重复开标签页。
const recentAutoOpenHtml = new Map();
const HTML_AUTO_OPEN_DEDUP_MS = 1500;

export const extOf = (p) => {
  const s = String(p || '');
  const i = s.lastIndexOf('.');
  return i >= 0 ? s.slice(i).toLowerCase() : '';
};

/** 从 trace 里挑出「本轮生成/修改过的、可预览的」文件（edit_file / write_file / present_artifact / capture_screenshot）
 *  capture_screenshot 打 shot:true 标记（AI 自查证据，渲染层收成「检查截图 ×N」分组条，见 lib/artifact-groups.mjs）；
 *  返回值仍是扁平数组，签名与调用方（MessageList / TraceCards 生态）保持兼容。 */
export function collectArtifacts(trace) {
  const out = [];
  const seen = new Set();
  for (const entry of trace || []) {
    // 0.33.9：capture_screenshot 不再收进消息底部（用户：「下面我希望是 AI 主动展示的，而不是截图堆积的」）；
    //   AI 自查截图留在那一步的工具记录里，文件名可点开（见 lib/tool-images.mjs）
    if (!['edit_file', 'write_file', 'present_artifact'].includes(entry?.tool)) continue;
    const r = entry.result;
    if (!r || typeof r !== 'object' || r.error || !r.path) continue;
    if (!PREVIEW_EXTS.has(extOf(r.path)) || seen.has(r.path)) continue;
    seen.add(r.path);
    out.push({
      path: r.path,
      name: r.title || r.file || String(r.path).split(/[\\/]/).pop(),
      added: r.added, removed: r.removed,
      shot: entry.tool === 'capture_screenshot'
    });
  }
  return out;
}

// 单个产物 chip：edit_file / write_file / present_artifact 与展开后的截图 chip 走同一渲染与 onOpen 链路
function artifactChip(a, activePath, onOpen) {
  const ext = extOf(a.path);
  const isImg = ['.png', '.jpg', '.jpeg', '.gif', '.webp', '.svg', '.bmp'].includes(ext);
  return (
    <button key={a.path} onClick={() => onOpen(a.path)} title={a.path}
      className={`inline-flex items-center gap-1.5 rounded-md px-2.5 py-1.5 text-[11px] font-mono transition-colors ${activePath === a.path ? 'bg-gold/12 text-goldSoft' : 'bg-lift/[0.035] text-mute hover:bg-lift/[0.06] hover:text-goldSoft'}`}>
      <span className="text-goldDeep">{isImg ? '▣' : ext === '.html' || ext === '.htm' ? '◇' : VIDEO_RE.test(ext) ? '▶' : SLIDES_RE.test(ext) ? '▦' : '▤'}</span>
      <span className="max-w-[220px] truncate text-ink/85">{a.name}</span>
      {a.added != null ? <span className="text-jade">+{a.added}</span> : null}
      {a.removed != null ? <span className="text-red-400">-{a.removed}</span> : null}
    </button>
  );
}

export function ArtifactChips({ artifacts, activePath, onOpen }) {
  // WF2：AI 自查截图分组。展开态是每条消息自己的（组件随消息键重建，不跨会话继承）；默认收起。
  const [shotsOpen, setShotsOpen] = useState(SHOT_GROUP_DEFAULT_EXPANDED);
  if (!artifacts?.length) return null;
  const { regular, shotGroup } = partitionArtifacts(artifacts);
  const group = shotGroupView(shotGroup, shotsOpen);
  if (!regular.length && !group) return null;
  return (
    <div className="mt-2.5 flex flex-wrap gap-1.5">
      {regular.map((a) => artifactChip(a, activePath, onOpen))}
      {group ? (
        <div className="w-full">
          {/* 分组条只是计数按钮：收起态 DOM 不渲染任何 chip / 图片标签，点开才展开 N 个 chip */}
          <button onClick={() => setShotsOpen((v) => !v)}
            title={group.expanded ? t('收起检查截图') : t('展开检查截图（AI 自查证据，点击单张可在右侧打开）')}
            className="inline-flex items-center gap-1.5 rounded-md px-2.5 py-1.5 text-[11px] font-mono transition-colors bg-gold/[0.10] text-goldSoft hover:bg-gold/[0.18]">
            <span aria-hidden="true" className="text-goldDeep">{group.expanded ? '▾' : '▸'}</span>
            <span>{t(group.labelKey, group.params)}</span>
          </button>
          {group.expanded ? (
            <div className="mt-1.5 flex flex-wrap gap-1.5">
              {group.chips.map((a) => artifactChip(a, activePath, onOpen))}
            </div>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}

export function ArtifactPanel({ y, artifact, loading, error, onClose, onReload, onOpen, onComment = null, sidebarWidth = 212, embedded = false, pdfPage = 0, onPdfPage = null }) {
  const a = artifact;
  // 点评：框选文档/图片上的一处 → 写一句要改什么 → 带位置截图发给 AI，让它只改这里。
  const [commenting, setCommenting] = useState(false);
  // 拖左边缘调宽度；拖到头（<220px）直接关闭。宽度记在本机。
  const [width, setWidth] = useState(() => {
    const v = Number(localStorage.getItem('fc.artifactWidth'));
    return Number.isFinite(v) && v >= 260 ? v : 560;
  });
  const widthRef = useRef(width);
  useEffect(() => { widthRef.current = width; }, [width]);

  // 0.37.5：图片产物右键菜单（复制图片 / 复制图片路径）。只对图片预览生效，其他类型没有这个菜单。
  const imgRef = useRef(null);
  const [imgMenu, setImgMenu] = useState(null); // {x, y}：右键位置（fixed 定位，避免被面板 overflow 裁掉）
  const [imgTip, setImgTip] = useState(null);   // {text, bad}：复制结果的短暂提示
  const [htmlBrowserState, setHtmlBrowserState] = useState({ status: 'idle', url: '', error: '' });
  const tipTimer = useRef(null);
  useEffect(() => {
    if (!imgMenu) return;
    const close = () => setImgMenu(null);
    const onKey = (e) => { if (e.key === 'Escape') close(); };
    window.addEventListener('keydown', onKey);
    // 滚轮/窗口失焦也要收菜单（键盘滚动时菜单会滞留在原位）
    window.addEventListener('wheel', close, { passive: true });
    window.addEventListener('blur', close);
    return () => {
      window.removeEventListener('keydown', onKey);
      window.removeEventListener('wheel', close);
      window.removeEventListener('blur', close);
    };
  }, [imgMenu]);
  useEffect(() => { setImgMenu(null); setImgTip(null); setHtmlBrowserState({ status: 'idle', url: '', error: '' }); }, [a?.path]);
  useEffect(() => { setCommenting(false); }, [a?.path]);
  useEffect(() => () => { if (tipTimer.current) clearTimeout(tipTimer.current); }, []);
  const flashTip = (text, bad = false) => {
    if (tipTimer.current) clearTimeout(tipTimer.current);
    setImgTip({ text, bad });
    tipTimer.current = setTimeout(() => setImgTip(null), 2200);
  };

  // HTML 产物默认在系统默认浏览器打开（经本地 127.0.0.1 环回服务 + shell.openExternal）
  const openHtmlInBrowser = async (targetPath, { auto = false } = {}) => {
    if (!targetPath) return;
    if (auto) {
      const now = Date.now();
      const prev = recentAutoOpenHtml.get(targetPath) || 0;
      if (now - prev < HTML_AUTO_OPEN_DEDUP_MS) return;
      recentAutoOpenHtml.set(targetPath, now);
    }
    if (!y?.artifactOpenBrowser) {
      const msg = t('当前环境不支持默认浏览器打开');
      setHtmlBrowserState({ status: 'error', url: '', error: msg });
      if (!auto) flashTip(t('打开浏览器失败：{error}', { error: msg }), true);
      return;
    }
    setHtmlBrowserState({ status: 'opening', url: '', error: '' });
    try {
      const r = await y.artifactOpenBrowser(targetPath);
      if (r && r.ok) {
        setHtmlBrowserState({ status: 'opened', url: r.url || '', error: '' });
      } else {
        const msg = r?.error || t('打开默认浏览器失败');
        setHtmlBrowserState({ status: 'error', url: '', error: msg });
        flashTip(t('打开浏览器失败：{error}', { error: msg }), true);
      }
    } catch (e) {
      const msg = e?.message || String(e);
      setHtmlBrowserState({ status: 'error', url: '', error: msg });
      flashTip(t('打开浏览器失败：{error}', { error: msg }), true);
    }
  };

  useEffect(() => {
    if (loading || error || a?.kind !== 'html' || !a?.path) return;
    void openHtmlInBrowser(a.path, { auto: true });
  }, [loading, error, a?.kind, a?.path]);

  // 宽度策略：始终并排，但右栏给正文让出位置（不再有浮层/遮罩）。
  // 旧逻辑上限是「窗口 72%」，1010px 窗口下右栏能占 727px、正文只剩 71px。
  const winW = useWindowWidth();
  const layout = planPanelLayout({ windowWidth: winW, desiredWidth: width, sidebar: sidebarWidth });
  const panelW = layout.width;

  const startDrag = (e) => {
    e.preventDefault();
    const startX = e.clientX;
    const startW = widthRef.current;
    const move = (ev) => {
      const raw = Math.max(0, startW + (startX - ev.clientX));
      if (shouldClosePanel(raw)) { cleanup(); onClose?.(); return; } // 拖到头 = 关上
      setWidth(clampPanelWidth({ windowWidth: winW, width: raw, sidebar: sidebarWidth }));
    };
    const cleanup = () => {
      window.removeEventListener('mousemove', move);
      window.removeEventListener('mouseup', up);
      document.body.style.cursor = '';
      document.body.style.userSelect = '';
    };
    const up = () => { cleanup(); localStorage.setItem('fc.artifactWidth', String(widthRef.current)); };
    document.body.style.cursor = 'col-resize';
    document.body.style.userSelect = 'none';
    window.addEventListener('mousemove', move);
    window.addEventListener('mouseup', up);
  };
  // 复制图片：先把当前预览画进 canvas 转成 PNG 再交给主进程（gif/webp/bmp/svg 主进程的
  // nativeImage 不一定认，canvas 能画就能复制；位图粘贴到微信/Word 得到的是同一张图）。
  const copyImage = async () => {
    setImgMenu(null);
    try {
      const el = imgRef.current;
      if (!el) throw new Error(t('图片还没有加载完'));
      // 解码完成前 drawImage 可能画出全透明图（“已复制”但剪贴板是空的）：先等 decode()
      try { await el.decode?.(); } catch { throw new Error(t('图片还没有加载完')); }
      // 无固有尺寸的 SVG：naturalWidth=0，退回渲染尺寸，别误报“没加载完”
      const rect = el.getBoundingClientRect();
      const srcW = el.naturalWidth || Math.round(rect.width) || 0;
      const srcH = el.naturalHeight || Math.round(rect.height) || 0;
      if (!srcW || !srcH) throw new Error(t('图片还没有加载完'));
      // 解码后的 RGBA = 4 字节/像素：15MB 的压缩图也可能解出几百 MB，画进 canvas 前先按上限缩放
      const MAX_SIDE = 4096;
      const MAX_PIXELS = 16 * 1000 * 1000;
      const scale = Math.min(1, MAX_SIDE / Math.max(srcW, srcH), Math.sqrt(MAX_PIXELS / (srcW * srcH)));
      const canvas = document.createElement('canvas');
      canvas.width = Math.max(1, Math.round(srcW * scale));
      canvas.height = Math.max(1, Math.round(srcH * scale));
      const ctx = canvas.getContext('2d');
      if (!ctx) throw new Error(t('图片过大，无法复制（上限 50MB）'));
      ctx.drawImage(el, 0, 0, canvas.width, canvas.height);
      const dataUrl = canvas.toDataURL('image/png');
      const r = await y?.copyImage?.(dataUrl);
      if (!r?.ok) throw new Error(r?.error || t('复制失败'));
      flashTip(t('已复制图片'));
    } catch (e) {
      flashTip(t('复制失败：{error}', { error: e?.message || String(e) }), true);
    }
  };

  // 点评发送：把框选区域裁成 PNG 存成附件（附件目录 agent 可读），再把「文件 + 页码 + 区域 + 截图路径 + 要求」
  // 作为一条普通用户消息发出去。AI 只需要改这一处，不需要重新读整份文档。
  const sendRegionComment = async ({ page, text, dataUrl, box }) => {
    try {
      if (!onComment) throw new Error(t('当前窗口不能发送点评'));
      const saved = await y?.saveAttachment?.({ name: `comment-${Date.now()}.png`, dataBase64: dataUrl });
      if (!saved?.path) throw new Error(t('保存点评截图失败'));
      const where = page
        ? `${a.path}（第 ${page} 页；区域 x=${box.x}, y=${box.y}, w=${box.w}, h=${box.h}）`
        : a.path;
      const msg = [
        `[点评] 文件：${where}`,
        `位置截图：${saved.path}（已作为附件发给你）`,
        `修改要求：${text}`,
        '只改这一处；改完请重新生成/刷新预览，并告诉我改了哪一段。'
      ].join('\n');
      const label = `${a.name || t('产物')}${page ? t(' · 第 {n} 页', { n: page }) : ''}`;
      // 不立刻发送：先攒到主输入框上方，用户可以继续点评多处、删掉某条、再加正文，最后一起发。
      const pending = onComment({ text: msg, label, previews: [{ path: saved.path, name: saved.name, size: saved.size }] });
      if (pending?.catch) pending.catch(() => {});
      // 不退出点评模式：可以接着拖第二个框，攒够了一起发。
      flashTip(t('已加入对话，可继续点评或直接发送'));
    } catch (e) {
      flashTip(t('发送点评失败：{error}', { error: e?.message || String(e) }), true);
      throw e;
    }
  };

  // 0.32.0：embedded=true 时只渲染内容体（由 RightRail 的 tab 提供外壳与宽度）。
  // 这样右栏多标签与旧的独立面板共用同一份渲染逻辑，不会分叉成两套。
  const outerTag = embedded ? 'div' : 'aside';
  const outerProps = embedded
    ? { className: 'flex flex-col min-h-0 h-full w-full' }
    : {
      style: { width: panelW },
      'data-panel-mode': 'rail',
      className: 'shrink-0 border-l border-edge bg-panel flex flex-col min-h-0 relative'
    };
  return (
    <outerTag {...outerProps}>
      {!embedded && (
        <div onMouseDown={startDrag} onDoubleClick={() => setWidth(560)} title={t('拖动调整宽度（拖到头关闭，双击复位）')}
          className="group absolute left-0 top-0 h-full w-2 -ml-1 cursor-col-resize z-10">
          <div className="w-px h-full mx-auto bg-edge/70 group-hover:bg-gold/60 transition-colors" />
        </div>
      )}
      <div className="shrink-0 h-11 px-3.5 flex items-center gap-2">
        <span className="text-goldDeep text-sm">▤</span>
        <div className="min-w-0 flex-1">
          <div className="text-xs text-ink/90 truncate">{a?.name || t('产物预览')}</div>
          <div className="text-[10px] text-mute/50 font-mono truncate">{a?.path || ''}</div>
        </div>
        {a?.path ? (
          <>
            <button onClick={() => onReload?.(a.path)} title={t('重新读取')}
              className="rounded-md px-2 py-1 text-[11px] text-mute hover:bg-lift/[0.04] hover:text-goldSoft transition-colors">{t('刷新')}</button>
            {a?.kind === 'html' ? (
              <button data-testid="artifact-open-browser" onClick={() => { void openHtmlInBrowser(a.path); }} title={t('在默认浏览器中打开')}
                className="rounded-md px-2 py-1 text-[11px] text-goldSoft bg-gold/12 hover:bg-gold/20 transition-colors">{t('浏览器打开')}</button>
            ) : null}
            <button onClick={() => onOpen?.(a.path)} title={t('用系统程序打开')}
              className="rounded-md px-2 py-1 text-[11px] text-mute hover:bg-lift/[0.04] hover:text-goldSoft transition-colors">{t('外部打开')}</button>
            <button data-testid="artifact-reveal" onClick={async () => {
              const r = await y?.artifactReveal?.(a.path);
              if (r && r.ok === false) flashTip(t('打开资源管理器失败：{error}', { error: r.error }), true);
            }} title={t('在资源管理器中显示这个文件')}
              className="rounded-md px-2 py-1 text-[11px] text-mute hover:bg-lift/[0.04] hover:text-goldSoft transition-colors">{t('资源管理器')}</button>
            {(a?.kind === 'pdf' || a?.kind === 'image') ? (
              <button data-testid="artifact-comment-toggle" onClick={() => setCommenting((v) => !v)}
                title={t('点评：框选一处，让 AI 只改这里')}
                className={`rounded-md px-2 py-1 text-[11px] transition-colors ${commenting ? 'bg-gold/15 text-goldSoft' : 'text-mute hover:bg-lift/[0.04] hover:text-goldSoft'}`}>
                {commenting ? t('退出点评') : t('点评')}
              </button>
            ) : null}
          </>
        ) : null}
        {!embedded && (
          <button onClick={onClose} title={t('关闭预览')}
            className="h-7 w-7 rounded-md text-mute hover:text-ink hover:bg-lift/5 transition-colors">✕</button>
        )}
      </div>
      <div aria-hidden className="h-px shrink-0 bg-edge/70" />
      <div className="flex-1 min-h-0 overflow-hidden bg-base">
        {loading ? <div className="p-4 text-xs text-mute animate-pulse">{t('读取中…')}</div>
          : error ? (
            <div className="p-4 text-xs text-red-300" data-testid="artifact-error">
              <div className="whitespace-pre-wrap">{error}</div>
              {/* 0.37.6：产物被移动/删除时（真机右栏那块「File no longer exists」）给下一步，
                  而不是只有一句报错、用户不知道该关还是该等 */}
              <div className="mt-3 flex items-center gap-2">
                <button onClick={() => onReload?.(a?.path)} data-testid="artifact-error-retry"
                  className="rounded-md px-2 py-1 text-[11px] text-mute hover:bg-lift/[0.06] hover:text-goldSoft transition-colors">{t('刷新')}</button>
                {embedded
                  ? <button onClick={onClose} data-testid="artifact-error-close" className="rounded-md px-2 py-1 text-[11px] text-mute hover:bg-lift/[0.06] hover:text-goldSoft transition-colors">{t('关闭这个标签')}</button>
                  : null}
              </div>
              <div className="mt-2 text-[11px] text-mute/60">{t('文件可能被移动或删除了：让 AI 重新生成一次，或在左侧对话里确认新路径。')}</div>
            </div>
          )
            : !a ? null
              : a.kind === 'image' ? (
                <div className="w-full h-full flex items-center justify-center p-4 overflow-auto">
                  <div className="relative inline-block max-w-full max-h-full">
                    <img ref={imgRef} src={a.dataUrl} alt={a.name} draggable={false}
                      onContextMenu={(e) => { e.preventDefault(); setImgMenu({ x: e.clientX, y: e.clientY }); }}
                      className="block max-w-full max-h-full object-contain rounded-lg" />
                    <RegionComment
                      targetRef={imgRef}
                      active={commenting}
                      resetKey={a.path}
                      hint={t('在图片上拖一个框，选中要改的地方（Esc 退出）')}
                      onSend={sendRegionComment}
                      onCancel={() => setCommenting(false)}
                    />
                  </div>
                </div>
              ) : a.kind === 'html' ? (
                <div className="w-full h-full flex items-center justify-center p-6 overflow-auto" data-testid="artifact-html-browser-card">
                  <div className="max-w-md w-full rounded-xl border border-edge/80 bg-panel/80 p-5 flex flex-col gap-3">
                    <div className="flex items-center gap-2.5">
                      <span className="text-goldDeep text-base" aria-hidden="true">◇</span>
                      <div className="min-w-0 flex-1">
                        <div className="text-sm text-ink font-medium truncate">
                          {htmlBrowserState.status === 'opening'
                            ? t('正在系统默认浏览器中打开…')
                            : htmlBrowserState.status === 'error'
                              ? t('未能自动打开默认浏览器')
                              : t('已在系统默认浏览器中打开')}
                        </div>
                        <div className="text-[11px] text-mute/70 font-mono truncate mt-0.5">{a.name}</div>
                      </div>
                    </div>
                    <p className="text-xs text-mute leading-relaxed">
                      {t('HTML 产物默认通过本地 127.0.0.1 预览服务在系统默认浏览器中打开，同目录与子目录的 CSS / JS / 图片、ES Module 与 fetch() 均可正常加载。')}
                    </p>
                    {htmlBrowserState.url ? (
                      <div className="rounded-md bg-base/80 border border-edge/60 px-2.5 py-1.5 text-[11px] font-mono text-mute/80 truncate" title={htmlBrowserState.url}>
                        {htmlBrowserState.url}
                      </div>
                    ) : null}
                    {htmlBrowserState.error ? (
                      <div className="text-xs text-red-300 whitespace-pre-wrap" data-testid="artifact-html-browser-error">
                        {htmlBrowserState.error}
                      </div>
                    ) : null}
                    <div className="flex flex-wrap items-center gap-2 pt-1">
                      <button data-testid="artifact-html-reopen-browser" onClick={() => { void openHtmlInBrowser(a.path); }}
                        className="rounded-md px-3 py-1.5 text-xs font-medium bg-gold/15 text-goldSoft hover:bg-gold/25 transition-colors">
                        {t('在默认浏览器中打开')}
                      </button>
                      <button onClick={() => onOpen?.(a.path)} title={t('用系统程序打开')}
                        className="rounded-md px-2.5 py-1.5 text-xs text-mute hover:bg-lift/[0.05] hover:text-ink transition-colors">
                        {t('外部打开')}
                      </button>
                      <button onClick={async () => {
                        const r = await y?.artifactReveal?.(a.path);
                        if (r && r.ok === false) flashTip(t('打开资源管理器失败：{error}', { error: r.error }), true);
                      }} title={t('在资源管理器中显示这个文件')}
                        className="rounded-md px-2.5 py-1.5 text-xs text-mute hover:bg-lift/[0.05] hover:text-ink transition-colors">
                        {t('资源管理器')}
                      </button>
                    </div>
                  </div>
                </div>
              ) : a.kind === 'video' ? (
                <div className="w-full h-full flex items-center justify-center p-4 bg-black">
                  <video key={a.path} src={a.url} controls preload="metadata" className="max-w-full max-h-full rounded-lg" />
                </div>
              ) : a.kind === 'pdf' && a.pdfPath ? (
                <PdfPager key={a.pdfPath} y={y} artifact={a}
                  initialPage={pdfPage}
                  onPageChange={onPdfPage}
                  commenting={commenting}
                  onComment={sendRegionComment}
                  onExitComment={() => setCommenting(false)} />
              ) : isMarkdownArtifact(a.path || a.name) ? (
                <div
                  title={t('Markdown 渲染（原文本可外部打开查看）')}
                  className="md text-[13px] leading-relaxed p-5 h-full overflow-auto text-ink/90"
                  dangerouslySetInnerHTML={{ __html: renderMarkdown(a.content) }}
                />
              ) : (
                <pre className="w-full h-full overflow-auto p-4 text-[11px] leading-relaxed font-mono text-ink/80 whitespace-pre-wrap break-words">{a.content}</pre>
              )}
      </div>
      {imgMenu && (
        <div className="fixed inset-0 z-[60]" data-testid="artifact-image-menu-overlay"
          onClick={() => setImgMenu(null)}
          onContextMenu={(e) => { e.preventDefault(); setImgMenu(null); }}>
          <div className="glass-pop absolute w-44 rounded-2xl py-1 text-[12px]" data-testid="artifact-image-menu"
            style={{
              left: Math.max(8, Math.min(imgMenu.x, (window.innerWidth || 1200) - 190)),
              top: Math.max(8, Math.min(imgMenu.y, (window.innerHeight || 800) - 128))
            }}
            onClick={(e) => e.stopPropagation()}>
            <button data-testid="artifact-copy-image" onClick={copyImage}
              className="w-full text-left px-3 py-1.5 text-mute hover:text-ink hover:bg-lift/5">{t('复制图片')}</button>
            <button data-testid="artifact-copy-image-path"
              onClick={() => { y?.copyText?.(a?.path || ''); setImgMenu(null); flashTip(t('已复制图片路径')); }}
              className="w-full text-left px-3 py-1.5 text-mute hover:text-ink hover:bg-lift/5">{t('复制图片路径')}</button>
            <button data-testid="artifact-reveal-image"
              onClick={() => { setImgMenu(null); void y?.artifactReveal?.(a?.path); }}
              className="w-full text-left px-3 py-1.5 text-mute hover:text-ink hover:bg-lift/5">{t('在资源管理器中显示')}</button>
          </div>
        </div>
      )}
      {imgTip && (
        <div data-testid="artifact-copy-toast"
          className={`fixed left-1/2 -translate-x-1/2 bottom-6 z-[61] glass-pop rounded-lg px-3 py-1.5 text-[11px] pointer-events-none ${imgTip.bad ? 'text-red-300' : 'text-ink/90'}`}>
          {imgTip.text}
        </div>
      )}
    </outerTag>
  );
}
