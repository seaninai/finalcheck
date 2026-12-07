// 0.37.1：三处修复的接线守卫（源码钉 + 纯逻辑可见的部分）。
//
// ① browser_evaluate 的硬超时（内置浏览器 / 真 Edge 两条路径都要有）
// ② 全屏 DOM 遮罩打开时把原生浏览器视图藏起来（状态放在浏览器宿主模块里，唯一真源）
// ③ 渲染层：图片大图、重命名 / 确认 / 恢复文件弹窗都要通知主进程；收起的面板不能被弹窗反向弹出
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';

const ROOT = path.resolve(import.meta.dirname, '..');
const read = (rel) => readFileSync(path.join(ROOT, rel), 'utf8').replace(/\r/g, '');
const code = (rel) => read(rel)
  .replace(/\/\*[\s\S]*?\*\//g, '')
  .split('\n')
  .filter((line) => !line.trim().startsWith('//'))
  .join('\n');

test('evaluate 超时：内置浏览器 30 秒硬超时 + 人话错误；真 Edge 同名实现', () => {
  const use = code('desktop/src/main/browser-use.mjs');
  assert.match(use, /const EVAL_TIMEOUT_MS = 30_000/);
  assert.match(use, /withTimeout\(contents\.executeJavaScript\(pageEvalSource\(expression\)\), EVAL_TIMEOUT_MS/);
  assert.match(use, /msg === '页面脚本 超时'/, '只认自己的超时哨兵，别把页面自带「超时」结尾的错误误报成跳转');
  assert.match(use, /页面跳转\/刷新|location\.reload/);
  const real = code('desktop/src/main/browser-real.mjs');
  assert.match(real, /Promise\.race/, '真 Edge 的 page.evaluate 也要限时');
  assert.match(real, /30_000/);
  assert.match(real, /页面脚本 超时/);
});

test('遮罩：状态在宿主模块里（唯一真源），遮罩期间 applyAllBounds 一律不显示', () => {
  const host = code('desktop/src/main/browser-view-host.mjs');
  assert.match(host, /let overlayOpen = false/);
  assert.match(host, /export function setOverlayAll\(open\) \{/);
  assert.match(host, /host\.visible && !overlayOpen && Boolean\(host\.rect\) && id === active/, '遮罩期间不能显示');
  assert.match(host, /wantVisible: Boolean\(host\.visible\)/, 'hostInfo 要暴露「本来想显示」');
  assert.match(host, /overlay: overlayOpen/);
  const ipc = code('desktop/src/main/ipc/ipc-agent.mjs');
  assert.match(ipc, /ipcMain\.handle\('finalcheck:browser-overlay'/, '要有遮罩开关通道');
  assert.match(ipc, /mod\.setOverlayAll\(open === true\)/, '走宿主模块，别再在 IPC 层复制一份 want 状态');
  assert.ok(!/if \(!panelSession\) return/.test(ipc), 'null 是草稿会话的合法 key，不能早退（外审抓到的 P0）');
  assert.match(ipc, /hostWantVisible: info\.wantVisible/, 'browser-tabs 给探针/测试留可断言字段');
  assert.match(ipc, /hostOverlay: info\.overlay/);
});

test('渲染层：大图 + 重命名 / 确认 / 恢复文件都通知遮罩；关闭后按 want 恢复', () => {
  const app = code('desktop/src/renderer/App.jsx');
  assert.match(app, /void y\?\.browserOverlay\?\.\(lightboxOpen \|\| !!renameBox \|\| !!confirmBox \|\| !!rewindBox\)/);
  assert.match(app, /const \[lightboxOpen, setLightboxOpen\] = useState\(false\)/);
  const lb = code('desktop/src/renderer/components/ImageLightbox.jsx');
  assert.match(lb, /window\.dispatchEvent\(new CustomEvent\(LIGHTBOX_EVENT, \{ detail: null \}\)\)/, '关闭 / 卸载要把遮罩状态归零');
  const preload = code('desktop/src/preload/index.mjs');
  assert.match(preload, /browserOverlay: \(open\) => ipcRenderer\.invoke\('finalcheck:browser-overlay'/);
  const mobile = code('desktop/src/main/mobile/mobile-access.mjs');
  assert.match(mobile, /'finalcheck:browser-overlay'/, '手机端静默忽略（没有原生视图）');
});
