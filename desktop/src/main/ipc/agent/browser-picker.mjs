// 网页点选元素（browser-pick）处理器（从 ../ipc-agent.mjs 拆出）
import { computePickCaptureRect, saveBrowserPickImages } from './helpers.mjs';

export function buildBrowserPickerScript(hoverClass = '__fc_pick_hover') {
  const picker = function (cls) {
    return new Promise((resolve) => {
      const cssPath = (el) => {
        if (!(el instanceof Element)) return '';
        if (el.id) return '#' + CSS.escape(el.id);
        const parts = [];
        let node = el;
        while (node && node.nodeType === 1 && parts.length < 6) {
          let sel = node.tagName.toLowerCase();
          if (node.classList && node.classList.length) {
            sel += '.' + Array.from(node.classList).filter((c) => c.indexOf('__fc') !== 0).slice(0, 2).map((c) => CSS.escape(c)).join('.');
          }
          const parent = node.parentElement;
          if (parent) sel += ':nth-child(' + (Array.from(parent.children).indexOf(node) + 1) + ')';
          parts.unshift(sel);
          node = parent;
          if (node && node.id) { parts.unshift('#' + CSS.escape(node.id)); break; }
        }
        return parts.join(' > ');
      };
      const style = document.createElement('style');
      style.id = '__fc_pick_style';
      style.textContent = '.' + cls + '{outline:2px solid #d4a24c !important;outline-offset:2px !important;cursor:crosshair !important;}';
      document.documentElement.appendChild(style);
      let hovered = null;
      const cleanup = () => {
        window.removeEventListener('mousemove', onMove, true);
        window.removeEventListener('click', onClick, true);
        window.removeEventListener('keydown', onKey, true);
        if (hovered) hovered.classList.remove(cls);
        style.remove();
        if (window.__fcPickCancel) delete window.__fcPickCancel;
      };
      const onMove = (e) => {
        const el = document.elementFromPoint(e.clientX, e.clientY);
        if (!el || el === hovered) return;
        if (hovered) hovered.classList.remove(cls);
        hovered = el;
        hovered.classList.add(cls);
      };
      const onKey = (e) => {
        if (e.key === 'Escape') { cleanup(); resolve({ cancelled: true }); }
      };
      const onClick = (e) => {
        e.preventDefault();
        e.stopPropagation();
        const el = e.target;
        if (!(el instanceof Element)) { cleanup(); resolve({ cancelled: true }); return; }
        const r = el.getBoundingClientRect();
        const out = {
          url: location.href,
          selector: cssPath(el),
          tag: el.tagName.toLowerCase(),
          text: String(el.innerText || el.textContent || '').replace(/\s+/g, ' ').trim().slice(0, 300),
          rect: { x: r.x, y: r.y, width: r.width, height: r.height },
          viewport: { width: window.innerWidth, height: window.innerHeight }
        };
        cleanup();
        resolve(out);
      };
      window.__fcPickCancel = () => { cleanup(); resolve({ cancelled: true }); };
      window.addEventListener('mousemove', onMove, true);
      window.addEventListener('click', onClick, true);
      window.addEventListener('keydown', onKey, true);
    });
  };
  return '(' + picker.toString() + ')(' + JSON.stringify(hoverClass) + ')';
}

export async function runBrowserPick({ owner, viewHostProvider, getDataRoot, t, hoverClass = '__fc_pick_hover', runScript, captureRect }) {
  try {
    const host = viewHostProvider(owner);
    const wc = host?.contentsOf?.();
    if (!wc) return { ok: false, error: t('右栏没有正在显示的网页') };
    const execJs = runScript || ((c, code) => c.executeJavaScript(code, true));
    const picked = await Promise.race([
      execJs(wc, buildBrowserPickerScript(hoverClass)),
      new Promise((res) => setTimeout(() => res({ cancelled: true, timeout: true }), 120000))
    ]);
    if (!picked || picked.cancelled) {
      try { await execJs(wc, 'window.__fcPickCancel && window.__fcPickCancel()'); } catch { /* 页面已跳走 */ }
      return { ok: false, cancelled: true, ...(picked?.timeout ? { timeout: true } : {}) };
    }
    const full = await wc.capturePage();
    const rect = computePickCaptureRect(picked, 8);
    const shot = captureRect ? await captureRect(wc, rect) : await wc.capturePage(rect);
    const saved = await saveBrowserPickImages({ full, shot, getDataRoot });
    return { ok: true, ...picked, ...saved };
  } catch (e) {
    return { ok: false, error: String(e?.message || e) };
  }
}
