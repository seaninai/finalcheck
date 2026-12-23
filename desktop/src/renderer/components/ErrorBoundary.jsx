// 渲染层错误兜底：任何一次 React 渲染异常，React 18 会把整棵 root 卸载 → 整个窗口只剩 body 的
// --fc-base 底色（纯黑 17,17,19）——用户看到的「直接黑屏」就是这个。
// 这里兜住：显示出错信息 + 「重新加载界面」按钮，并把完整堆栈通过 preload 写进主进程 main.log，
// 下次再出现能拿到真实堆栈定位根因。
import React from 'react';
import { t } from '../i18n/core.mjs';

export default class ErrorBoundary extends React.Component {
  constructor(props) {
    super(props);
    this.state = { error: null };
  }

  static getDerivedStateFromError(error) {
    return { error };
  }

  componentDidCatch(error, info) {
    try {
      window.finalcheck?.rendererError?.({
        message: String(error?.stack || error?.message || error || '').slice(0, 4000),
        componentStack: String(info?.componentStack || '').slice(0, 4000),
        href: String(window.location?.href || '')
      });
    } catch { /* 上报失败不影响兜底界面 */ }
  }

  render() {
    if (!this.state.error) return this.props.children;
    const msg = String(this.state.error?.message || this.state.error || '');
    return (
      <div data-testid="renderer-error-boundary" className="h-full w-full flex items-center justify-center bg-base text-ink p-6">
        <div className="glass-pop max-w-[560px] w-full rounded-2xl p-5">
          <div className="text-sm font-medium text-red-300 mb-2">{t('界面出错了')}</div>
          <div className="text-xs text-mute break-words whitespace-pre-wrap max-h-40 overflow-auto font-mono">{msg.slice(0, 1200)}</div>
          <div className="mt-4 flex items-center gap-2">
            <button type="button" onClick={() => window.location.reload()}
              className="btn-primary px-3 py-1.5 text-xs">{t('重新加载界面')}</button>
            <span className="text-[11px] text-mute/60">{t('出错信息已写入日志，重新加载后可以继续使用。')}</span>
          </div>
        </div>
      </div>
    );
  }
}
