// 内置浏览器 Google/Gemini 登录兼容性、按需挂载调试器与 ERR_ABORTED (-3) 状态栏误报修复单测
import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { readFileSync } from 'node:fs';
import { register } from 'node:module';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import {
  edgeIdentity,
  sanitizeUserAgent,
  applyClientHintsToHeaders,
  applyEdgeIdentityToSession,
  applyEdgeIdentityToContents
} from '../desktop/src/main/browser-fingerprint.mjs';
import { isNavigationAbortedError, isAuthSensitiveUrl } from '../desktop/src/main/browser-tabs.mjs';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

test('sanitizeUserAgent 清洗 Electron/ 与 FinalCheck/ 标识，非法串回退到标准 UA', () => {
  const raw = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) FinalCheck/0.45.10 Chrome/130.0.6723.191 Electron/33.4.11 Safari/537.36';
  const cleaned = sanitizeUserAgent(raw);
  assert.equal(
    cleaned,
    'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.6723.191 Safari/537.36'
  );
  assert.doesNotMatch(cleaned, /Electron|FinalCheck/i);

  const fallback = edgeIdentity({ chromeVersion: '130.0.6723.191' }).userAgent;
  assert.equal(sanitizeUserAgent('', fallback), fallback);
  assert.equal(sanitizeUserAgent('CustomAgent/1.0', fallback), fallback);
});

test('applyClientHintsToHeaders 覆盖残留 Chromium Sec-CH-UA 头并兜底清洗 User-Agent', () => {
  const id = edgeIdentity({ chromeVersion: '130.0.6723.191', osRelease: '10.0.22631', arch: 'x64', locale: 'zh-CN' });
  const out = applyClientHintsToHeaders(
    {
      'User-Agent': 'Mozilla/5.0 Chrome/130.0.0.0 Electron/33.4.11 FinalCheck/0.45.10 Safari/537.36',
      'Sec-CH-UA': '"Chromium";v="130", "Not?A_Brand";v="99"',
      'Sec-CH-UA-Platform': '"Linux"',
      Accept: 'text/html'
    },
    id,
    'https://accounts.google.com/v3/signin/identifier',
    new Set(['sec-ch-ua-full-version-list', 'sec-ch-ua-platform-version'])
  );
  assert.equal(out['User-Agent'], id.userAgent);
  assert.equal(out['Sec-CH-UA'], undefined, '旧大小写键应被规范替换，避免重复头');
  assert.equal(out['Sec-CH-UA-Platform'], undefined);
  assert.match(out['sec-ch-ua'], /"Microsoft Edge";v="130"/);
  assert.equal(out['sec-ch-ua-platform'], '"Windows"');
  assert.match(out['sec-ch-ua-full-version-list'], /"Microsoft Edge";v="130\.0\.6723\.191"/);
  assert.equal(out['sec-ch-ua-platform-version'], '"15.0.0"');
  assert.equal(out.Accept, 'text/html');
});

test('applyEdgeIdentityToSession 同时捕获 mainFrame 与 subFrame 的 Accept-CH 并合并', () => {
  const id = edgeIdentity({ chromeVersion: '130.0.6723.191', osRelease: '10.0.22631', arch: 'x64', locale: 'zh-CN' });
  let onHeaders = null;
  let onBeforeSend = null;
  const fakeSession = {
    setUserAgent() {},
    webRequest: {
      onHeadersReceived(fn) { onHeaders = fn; },
      onBeforeSendHeaders(fn) { onBeforeSend = fn; }
    }
  };
  assert.equal(applyEdgeIdentityToSession(fakeSession, id), true);
  assert.equal(typeof onHeaders, 'function');
  assert.equal(typeof onBeforeSend, 'function');

  onHeaders({
    url: 'https://accounts.google.com/v3/signin/identifier',
    resourceType: 'mainFrame',
    responseHeaders: { 'Accept-CH': ['Sec-CH-UA-Platform-Version'] }
  }, () => {});
  onHeaders({
    url: 'https://accounts.google.com/RotateCookiesPage',
    resourceType: 'subFrame',
    responseHeaders: { 'accept-ch': ['Sec-CH-UA-Full-Version-List'] }
  }, () => {});

  let patched = null;
  onBeforeSend({
    url: 'https://accounts.google.com/_/lookup/accountlookup',
    requestHeaders: { 'Sec-CH-UA': '"Chromium";v="130"' }
  }, (res) => { patched = res.requestHeaders; });

  assert.match(patched['sec-ch-ua'], /"Microsoft Edge";v="130"/);
  assert.equal(patched['sec-ch-ua-platform-version'], '"15.0.0"');
  assert.match(patched['sec-ch-ua-full-version-list'], /"Microsoft Edge";v="130\.0\.6723\.191"/);
});

test('isNavigationAbortedError 与 isAuthSensitiveUrl 判定准确', () => {
  const electronErr = Object.assign(
    new Error("ERR_ABORTED (-3) loading 'https://gemini.google.com/signin?continue=https%3A%2F%2Fgemini.google.com%2F%3Fsi_src%3Dsidenav_footer'"),
    { errno: -3, code: 'ERR_ABORTED' }
  );
  assert.equal(isNavigationAbortedError(electronErr), true);
  assert.equal(isNavigationAbortedError({ errno: -3 }), true);
  assert.equal(isNavigationAbortedError({ code: 'ERR_ABORTED' }), true);
  assert.equal(isNavigationAbortedError(new Error('ERR_ABORTED (-3) loading page')), true);
  assert.equal(isNavigationAbortedError(Object.assign(new Error('ERR_NAME_NOT_RESOLVED (-105)'), { errno: -105, code: 'ERR_NAME_NOT_RESOLVED' })), false);
  assert.equal(isNavigationAbortedError(new Error('failed load')), false);
  assert.equal(isNavigationAbortedError(null), false);

  assert.equal(isAuthSensitiveUrl('https://accounts.google.com/v3/signin/identifier'), true);
  assert.equal(isAuthSensitiveUrl('https://gemini.google.com/signin?continue=https%3A%2F%2Fgemini.google.com'), true);
  assert.equal(isAuthSensitiveUrl('https://accounts.youtube.com/accounts/SetSID'), true);
  assert.equal(isAuthSensitiveUrl('https://login.microsoftonline.com/common/oauth2/authorize'), true);
  assert.equal(isAuthSensitiveUrl('https://appleid.apple.com/auth/authorize'), true);

  assert.equal(isAuthSensitiveUrl('https://gemini.google.com/app'), false);
  assert.equal(isAuthSensitiveUrl('https://github.com/seaninai/finalcheck'), false);
  assert.equal(isAuthSensitiveUrl(''), false);
});

test('applyEdgeIdentityToContents 在 debugger detach 后清理监听，重新挂载不泄漏监听器', async () => {
  const dbg = new EventEmitter();
  let attached = false;
  dbg.isAttached = () => attached;
  dbg.attach = () => { attached = true; };
  dbg.detach = () => { attached = false; dbg.emit('detach'); };
  dbg.sendCommand = () => Promise.resolve({});
  const wc = { debugger: dbg, isDestroyed: () => false, setUserAgent() {} };

  await applyEdgeIdentityToContents(wc);
  assert.equal(dbg.listenerCount('message'), 1);
  dbg.detach();
  assert.equal(dbg.listenerCount('message'), 0, 'detach 后应移除 message 监听');
  await applyEdgeIdentityToContents(wc);
  assert.equal(dbg.listenerCount('message'), 1, '再次按需挂载后仍只有 1 个监听');
});

// —— Fake Electron harness for browser-view-host.mjs tests ——
let nextLoadBehavior = null;
const createdViews = [];
class FakeDebugger extends EventEmitter {
  constructor() {
    super();
    this.attached = false;
    this.attachCount = 0;
    this.detachCount = 0;
    this.commands = [];
  }
  isAttached() { return this.attached; }
  attach() { this.attached = true; this.attachCount++; }
  detach() { if (this.attached) { this.attached = false; this.detachCount++; this.emit('detach'); } }
  sendCommand(method, params) {
    this.commands.push({ method, params });
    return Promise.resolve({});
  }
}
class FakeWebContents extends EventEmitter {
  constructor(opts) {
    super();
    this.opts = opts;
    this.url = '';
    this.title = '';
    this.ua = '';
    this.destroyed = false;
    this.session = { setUserAgent() {} };
    this.debugger = new FakeDebugger();
  }
  setUserAgent(ua) { this.ua = ua; }
  loadURL(url) {
    if (typeof nextLoadBehavior === 'function') return nextLoadBehavior(this, url);
    this.url = url;
    this.title = new URL(url).hostname;
    this.emit('did-navigate', null, url);
    return Promise.resolve();
  }
  getURL() { return this.url; }
  getTitle() { return this.title; }
  setWindowOpenHandler() {}
  close() { this.destroyed = true; }
  isDestroyed() { return this.destroyed; }
  setZoomFactor() {}
  setBackgroundThrottling() {}
}
class FakeView {
  constructor(opts) {
    this.webContents = new FakeWebContents(opts);
    this.visible = false;
    this.bounds = null;
    createdViews.push(this);
  }
  setVisible(v) { this.visible = v; }
  setBounds(b) { this.bounds = b; }
  getBounds() { return this.bounds; }
}
const fakeWindow = {
  contentView: { addChildView() {}, removeChildView() {} },
  on() {},
  isDestroyed() { return false; },
  getContentBounds() { return { x: 0, y: 0, width: 1280, height: 820 }; }
};
globalThis.__FC_FAKE_GOOGLE_TEST__ = { WebContentsView: FakeView, BrowserWindow: class {}, app: { whenReady: () => Promise.resolve() } };
const hookSrc = `
export async function resolve(specifier, context, nextResolve) {
  if (specifier === 'electron') {
    return {
      url: ${JSON.stringify('data:text/javascript,export const WebContentsView = globalThis.__FC_FAKE_GOOGLE_TEST__.WebContentsView; export const BrowserWindow = globalThis.__FC_FAKE_GOOGLE_TEST__.BrowserWindow; export const app = globalThis.__FC_FAKE_GOOGLE_TEST__.app;')},
      shortCircuit: true
    };
  }
  return nextResolve(specifier, context);
}
`;
register('data:text/javascript,' + encodeURIComponent(hookSrc));

test('browser-view-host: 纯人工新建与浏览标签零 debugger 附着；AI 按需借用时挂载；进入登录页自动 detach', async () => {
  createdViews.length = 0;
  const hostMod = await import(pathToFileURL(path.join(repoRoot, 'desktop/src/main/browser-view-host.mjs')).href + '?google_compat=2');
  hostMod.ensureHost(fakeWindow);
  const host = hostMod.hostForSession('lazy-dbg-test');

  // 1) 纯人工打开普通页：设置基础 UA，但完全不附着 debugger
  const opened = await host.newTab({ url: 'https://gemini.google.com/app', partition: 'persist:fc-browser-use' });
  assert.equal(opened.ok, true);
  const wc = createdViews.at(-1).webContents;
  host.setRect({ x: 700, y: 50, width: 500, height: 700 });
  host.setVisible(true);
  wc.emit('dom-ready');
  assert.match(wc.ua, /Edg\/\d+/);
  assert.doesNotMatch(wc.ua, /Electron|FinalCheck/i);
  assert.equal(wc.debugger.attachCount, 0, '纯人工浏览不应常驻挂载 debugger');
  assert.equal(wc.debugger.isAttached(), false);

  // 2) AI 借用 wc（contentsOf → touchTab）：按需挂载 debugger 并下发 CDP 视口/身份命令
  const borrowed = host.contentsOf(opened.id);
  assert.equal(borrowed, wc);
  assert.equal(wc.debugger.isAttached(), true, 'AI 操控普通页时应按需挂载 debugger');
  assert.ok(wc.debugger.attachCount >= 1);

  // 3) 用户点击登录，触发重定向到 accounts.google.com：自动 detach debugger
  wc.emit('will-redirect', {}, 'https://accounts.google.com/v3/signin/identifier');
  assert.equal(wc.debugger.isAttached(), false, '进入 Google 登录页必须自动摘除 debugger');
  assert.equal(wc.debugger.detachCount, 1);

  // 4) 登录页期间即使 dom-ready / touchTab 触发，也不得重新挂载 debugger
  wc.url = 'https://accounts.google.com/v3/signin/identifier';
  wc.emit('dom-ready');
  host.touchTab(opened.id);
  assert.equal(wc.debugger.isAttached(), false, '停留在登录页期间保持零 debugger 附着');

  // 5) 登录完成回到普通页后，AI 再次借用可正常恢复按需挂载
  await host.navigateTab(opened.id, 'https://gemini.google.com/app');
  host.touchTab(opened.id);
  assert.equal(wc.debugger.isAttached(), true, '回到普通页后 AI 操控可正常重新挂载 debugger');

  hostMod.disposeSession('lazy-dbg-test');
});

test('browser-view-host: navigateTab 与 newTab 遇到 ERR_ABORTED (-3) 重定向取消不报错也不关标签', async () => {
  const hostMod = await import(pathToFileURL(path.join(repoRoot, 'desktop/src/main/browser-view-host.mjs')).href + '?google_compat=1');
  hostMod.ensureHost(fakeWindow);
  const host = hostMod.hostForSession('google-test');

  const signinUrl = 'https://gemini.google.com/signin?continue=https%3A%2F%2Fgemini.google.com%2F%3Fsi_src%3Dsidenav_footer';
  const abortedErr = Object.assign(new Error(`ERR_ABORTED (-3) loading '${signinUrl}'`), { errno: -3, code: 'ERR_ABORTED' });

  // 1) newTab 首次加载触发重定向取消（ERR_ABORTED -3）：应保留标签并返回 ok:true
  nextLoadBehavior = (wc) => {
    wc.emit('will-redirect', {}, 'https://accounts.google.com/v3/signin/identifier');
    return Promise.reject(abortedErr);
  };
  const opened = await host.newTab({ url: signinUrl, partition: 'persist:fc-browser-use' });
  assert.equal(opened.ok, true);
  assert.equal(opened.aborted, true);
  assert.equal(host.getState().tabs.length, 1, '重定向触发 ERR_ABORTED (-3) 时不得误关标签');

  // 2) navigateTab 遇到 ERR_ABORTED (-3)：返回 ok:true，不向底部红字状态栏报错
  nextLoadBehavior = () => Promise.reject(abortedErr);
  const navAborted = await host.navigateTab(opened.id, signinUrl);
  assert.equal(navAborted.ok, true);
  assert.equal(navAborted.aborted, true);

  // 3) 真实网络错误（如 DNS 失败 -105）仍正常返回 ok:false
  nextLoadBehavior = () => Promise.reject(Object.assign(new Error('ERR_NAME_NOT_RESOLVED (-105)'), { errno: -105, code: 'ERR_NAME_NOT_RESOLVED' }));
  const navFailed = await host.navigateTab(opened.id, 'https://nonexistent.invalid/');
  assert.equal(navFailed.ok, false);
  assert.match(navFailed.error, /ERR_NAME_NOT_RESOLVED/);

  nextLoadBehavior = null;
  hostMod.disposeSession('google-test');
});

test('接线检查：index.mjs 清洗 app.userAgentFallback，browser-use.mjs 离屏路径过滤 ERR_ABORTED', () => {
  const indexSrc = readFileSync(path.join(repoRoot, 'desktop/src/main/index.mjs'), 'utf8');
  assert.match(indexSrc, /app\.userAgentFallback\s*=\s*sanitizeUserAgent\(app\.userAgentFallback\)/);
  const useSrc = readFileSync(path.join(repoRoot, 'desktop/src/main/browser-use.mjs'), 'utf8');
  assert.match(useSrc, /isNavigationAbortedError\(e\)/);
});
