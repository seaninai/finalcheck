// 截图专用页（隐藏窗口里打开，不给用户看）：把 PDF（含 PPT/Word 转出的 PDF）的某一页、
// 或视频的某一帧画到整窗口，画完把 document.title 设成 fc-snapshot-ready:<信息>，
// 主进程看到后 capturePage() 截图交给 AI 看。出错设 fc-snapshot-error:<原因>。
import React, { useEffect, useRef } from 'react';

const y = typeof window !== 'undefined' ? window.finalcheck : null;

export function snapshotParams() {
  const h = String(window.location.hash || '');
  if (!h.startsWith('#fc-snapshot?')) return null;
  return Object.fromEntries(new URLSearchParams(h.slice('#fc-snapshot?'.length)));
}

export default function SnapshotPage({ params }) {
  const canvasRef = useRef(null);
  const videoRef = useRef(null);
  useEffect(() => {
    // 截图页：去掉页面边距和滚动条，画布贴左上角，截出来不带杂边
    for (const el of [document.documentElement, document.body]) { el.style.margin = '0'; el.style.padding = '0'; el.style.overflow = 'hidden'; el.style.background = '#fff'; }
    const done = (info) => { document.title = `fc-snapshot-ready:${info}`; };
    const fail = (e) => { document.title = `fc-snapshot-error:${String(e?.message || e).slice(0, 200)}`; };
    const width = Math.max(200, Number(params.width) || 1280);
    (async () => {
      if (params.kind === 'pdf') {
        const [lib, worker] = await Promise.all([
          import('pdfjs-dist/build/pdf.min.mjs'),
          import('pdfjs-dist/build/pdf.worker.min.mjs?url'),
        ]);
        lib.GlobalWorkerOptions.workerSrc = worker.default;
        const bytes = await y.artifactBytes(params.pdfPath);
        const doc = await lib.getDocument({ data: bytes, isEvalSupported: false }).promise;
        const n = Math.min(Math.max(1, Number(params.page) || 1), doc.numPages);
        const page = await doc.getPage(n);
        const base = page.getViewport({ scale: 1 });
        const vp = page.getViewport({ scale: width / base.width });
        const c = canvasRef.current;
        c.width = Math.floor(vp.width);
        c.height = Math.floor(vp.height);
        await page.render({ canvasContext: c.getContext('2d'), viewport: vp }).promise;
        done(`${n}/${doc.numPages}/${c.width}x${c.height}`);
      } else if (params.kind === 'video') {
        // 0.38.1：视频除了单帧，还可以一次画多帧拼成「联系图」。
        // 真机（fcloud 宣传片）一回合调了 31 次 view_image / 68 张图，同一张被看 17 次——
        // 逐帧核对既慢又贵；联系图让「整体看一遍」只花 1 张图的成本，定位到问题再单独看那一帧。
        const v = videoRef.current;
        v.muted = true;
        v.src = params.url;
        await new Promise((res, rej) => { v.onloadedmetadata = res; v.onerror = () => rej(new Error('视频无法解码')); });
        const dur = Math.max(0, Number(v.duration) || 0);
        const seek = (t) => new Promise((res, rej) => {
          const target = Math.min(Math.max(0, t), Math.max(0, dur - 0.05));
          if (Math.abs(v.currentTime - target) < 0.02 && v.readyState >= 2) { res(); return; }
          const timer = setTimeout(() => rej(new Error('视频跳帧超时')), 15000);
          const onErr = () => { clearTimeout(timer); rej(new Error('视频跳帧失败')); };
          v.addEventListener('error', onErr, { once: true });
          v.onseeked = () => { clearTimeout(timer); v.removeEventListener('error', onErr); res(); };
          v.currentTime = target;
        });
        const times = String(params.times ?? '')
          .split(',').map((x) => x.trim()).filter((x) => x !== '')
          .map((x) => Number(x)).filter((x) => Number.isFinite(x) && x >= 0)
          .slice(0, 9);
        const c = canvasRef.current;
        const ctx = c.getContext('2d');
        if (times.length > 1) {
          const n = times.length;
          const cols = Math.max(1, Math.min(3, Number(params.cols) || (n <= 4 ? 2 : 3)));
          const rows = Math.ceil(n / cols);
          const cellW = Math.max(160, Math.floor(width / cols));
          const ratio = (v.videoHeight || 9) / (v.videoWidth || 16);
          const cellH = Math.max(90, Math.round(cellW * ratio));
          c.width = cellW * cols;
          c.height = cellH * rows;
          ctx.fillStyle = '#000';
          ctx.fillRect(0, 0, c.width, c.height);
          const fontSize = Math.max(13, Math.round(cellH / 13));
          for (let i = 0; i < n; i++) {
            const left = (i % cols) * cellW;
            const top = Math.floor(i / cols) * cellH;
            await seek(times[i]);
            ctx.drawImage(v, left, top, cellW, cellH);
            const label = `${times[i].toFixed(1)}s`;
            ctx.font = `${fontSize}px sans-serif`;
            const tw = ctx.measureText(label).width;
            ctx.fillStyle = 'rgba(0,0,0,.62)';
            ctx.fillRect(left + 6, top + cellH - fontSize - 14, tw + 12, fontSize + 8);
            ctx.fillStyle = '#fff';
            ctx.fillText(label, left + 12, top + cellH - 12);
          }
          done(`${n}frames/${dur.toFixed(2)}/${c.width}x${c.height}`);
        } else {
          const t = Math.min(Math.max(0, times.length ? times[0] : Number(params.time) || 0), Math.max(0, dur - 0.05));
          await seek(t);
          const scale = Math.min(1, width / v.videoWidth);
          c.width = Math.floor(v.videoWidth * scale);
          c.height = Math.floor(v.videoHeight * scale);
          ctx.drawImage(v, 0, 0, c.width, c.height);
          done(`${t.toFixed(2)}/${dur.toFixed(2)}/${c.width}x${c.height}`);
        }
      } else {
        fail('unknown kind');
      }
    })().catch(fail);
  }, []);
  return (
    <div style={{ margin: 0, padding: 0, background: '#fff', display: 'inline-block' }}>
      <canvas ref={canvasRef} style={{ display: 'block' }} />
      <video ref={videoRef} style={{ display: 'none' }} preload="auto" />
    </div>
  );
}
