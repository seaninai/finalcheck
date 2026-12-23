import React from 'react';
import { createRoot } from 'react-dom/client';
import App from './App.jsx';
import SnapshotPage, { snapshotParams } from './SnapshotPage.jsx';
import ErrorBoundary from './components/ErrorBoundary.jsx';
import './styles.css';

// 隐藏截图窗口（capture_screenshot）走 #fc-snapshot?…，只渲染要截的那一页/那一帧，不起整个应用
const snap = snapshotParams();

// 0.41.1：全局异常也写进 main.log（事件处理器里抛的错不走 ErrorBoundary，但同样要能取证）
if (typeof window !== 'undefined' && !snap) {
  window.addEventListener('error', (e) => {
    try { window.finalcheck?.rendererError?.({ message: `[window.error] ${e?.message || ''} ${e?.filename || ''}:${e?.lineno || 0}` }); } catch { /* 忽略 */ }
  });
  window.addEventListener('unhandledrejection', (e) => {
    try { window.finalcheck?.rendererError?.({ message: `[unhandledrejection] ${String(e?.reason?.stack || e?.reason || '')}` }); } catch { /* 忽略 */ }
  });
}

createRoot(document.getElementById('root')).render(
  snap ? <SnapshotPage params={snap} /> : (
    <React.StrictMode>
      <ErrorBoundary>
        <App />
      </ErrorBoundary>
    </React.StrictMode>
  )
);
