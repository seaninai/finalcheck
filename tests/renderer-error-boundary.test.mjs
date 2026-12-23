// 0.41.1：点评拖框「快速松手就整窗黑屏」的兜底与取证。
// 黑屏截图采样 100% 是 17,17,19 = --fc-base（body 底色）→ 不是哪个面板画黑，是 React 整棵树被卸载了。
// 所以这里锁住三件事：① 有 ErrorBoundary 兜住（不再白/黑屏）；② 异常与渲染进程崩溃写进 main.log；
// ③ preload 暴露 rendererError 上报通道。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';

const repoRoot = path.resolve(import.meta.dirname, '..');
const read = (p) => readFileSync(path.join(repoRoot, p), 'utf8');

test('ErrorBoundary 包住 App：React 渲染异常时显示可重载的界面而不是整窗黑', () => {
  const main = read('desktop/src/renderer/main.jsx');
  assert.match(main, /import ErrorBoundary from '\.\/components\/ErrorBoundary\.jsx';/);
  assert.match(main, /<ErrorBoundary>\s*<App \/>\s*<\/ErrorBoundary>/);
  const eb = read('desktop/src/renderer/components/ErrorBoundary.jsx');
  assert.match(eb, /static getDerivedStateFromError\(error\)/);
  assert.match(eb, /componentDidCatch\(error, info\)/);
  assert.match(eb, /data-testid="renderer-error-boundary"/);
  assert.match(eb, /window\.location\.reload\(\)/, '要能一键重新加载');
  assert.match(eb, /window\.finalcheck\?\.rendererError\?\./, '要把错误上报到 main.log');
});

test('preload 暴露 rendererError；主进程注册 finalcheck:renderer-error 并写 main.log', () => {
  const preload = read('desktop/src/preload/index.mjs');
  assert.match(preload, /rendererError: \(payload\) => ipcRenderer\.invoke\('finalcheck:renderer-error', payload\)/);
  const main = read('desktop/src/main/index.mjs');
  assert.match(main, /ipcMain\.handle\('finalcheck:renderer-error'/);
  assert.match(main, /\[renderer\]/);
  assert.match(main, /win\.webContents\.on\('render-process-gone'/);
  assert.match(main, /writeLog\(`\[renderer\] 渲染进程异常退出/);
  assert.match(main, /win\.webContents\.on\('unresponsive'/);
  assert.match(main, /win\.webContents\.reload\(\)/, '渲染进程崩溃后自动重载一次');
});

test('文案已进英文词典（i18n 闸门之外再盯一次）', async () => {
  const { hasTranslation, setLanguage, t } = await import('../desktop/src/renderer/i18n/core.mjs');
  for (const k of ['界面出错了', '重新加载界面', '出错信息已写入日志，重新加载后可以继续使用。']) {
    assert.equal(hasTranslation(k), true, `缺英文：${k}`);
  }
  setLanguage('en');
  assert.notEqual(t('界面出错了'), '界面出错了');
  setLanguage('zh');
});
