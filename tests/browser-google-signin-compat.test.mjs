// 内置浏览器 Google/Gemini 登录兼容性、Firefox 登录身份切换、按需挂载调试器与 ERR_ABORTED (-3) 修复单测
import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { readFileSync } from 'node:fs';
import { createRequire, register } from 'node:module';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import vm from 'node:vm';
import {
  edgeIdentity,
  firefoxIdentity,
  identityForUrl,
  sanitizeUserAgent,
  applyClientHintsToHeaders,
  applyEdgeIdentityToSession,
  applyEdgeIdentityToContents
} from '../desktop/src/main/browser-fingerprint.mjs';
import { isNavigationAbortedError, isAuthSensitiveUrl, isGoogleAuthUrl } from '../desktop/src/main/browser-tabs.mjs';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const require = createRequire(import.meta.url);

test('sanitizeUserAgent 清洗 Electron/ 与 FinalCheck/ 标识，非法串回退到标准 UA', () => {
  const raw = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) FinalCheck/0.45.11 Chrome/130.0.6723.191 Electron/33.4.11 Safari/537.36';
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

test('firefoxIdentity 与 identityForUrl：按平台生成标准 Firefox UA，仅 Google 登录链路切换 Firefox', () => {
  const winFf = firefoxIdentity({ platform: 'win32', locale: 'zh-CN' });
  const macFf = firefoxIdentity({ platform: 'darwin', locale: 'en-US' });
  const linFf = firefoxIdentity({ platform: 'linux', locale: 'en-US' });
  assert.match(winFf.userAgent, /Windows NT 10\.0; Win64; x64; rv:136\.0.*Firefox\/136\.0/);
  assert.equal(winFf.appVersion, '5.0 (Windows)');
  assert.match(macFf.userAgent, /Macintosh; Intel Mac OS X 10\.15; rv:136\.0.*Firefox\/136\.0/);
  assert.match(linFf.userAgent, /X11; Linux x86_64; rv:136\.0.*Firefox\/136\.0/);

  const edge = edgeIdentity({ chromeVersion: '130.0.6723.191' });
  assert.equal(identityForUrl('https://accounts.google.com/v3/signin/identifier', { edge, firefox: winFf }), winFf);
  assert.equal(identityForUrl('https://gemini.google.com/signin?continue=https%3A%2F%2Fgemini.google.com', { edge, firefox: winFf }), winFf);
  assert.equal(identityForUrl('https://gemini.google.com/app', { edge, firefox: winFf }), edge);
  assert.equal(identityForUrl('https://github.com/seaninai/finalcheck', { edge, firefox: winFf }), edge);
});

test('applyClientHintsToHeaders: Google 登录页切 Firefox UA 并清空全部 Sec-CH-UA*；普通页恢复 Edge UA 与 Client Hints', () => {
  const edge = edgeIdentity({ chromeVersion: '130.0.6723.191', osRelease: '10.0.22631', arch: 'x64', locale: 'zh-CN' });
  const ff = firefoxIdentity({ platform: 'win32', locale: 'zh-CN' });

  const authOut = applyClientHintsToHeaders(
    {
      'User-Agent': edge.userAgent,
      'Sec-CH-UA': '"Chromium";v="130", "Not?A_Brand";v="99"',
      'sec-ch-ua-mobile': '?0',
      'Sec-CH-UA-Platform': '"Windows"',
      'Sec-CH-UA-Full-Version-List': '"Chromium";v="130.0.6723.191"',
      Accept: 'text/html'
    },
    edge,
    'https://accounts.google.com/v3/signin/identifier',
    new Set(['sec-ch-ua-full-version-list', 'sec-ch-ua-platform-version']),
    ff
  );
  assert.equal(authOut['User-Agent'], ff.userAgent);
  assert.equal(Object.keys(authOut).some((k) => k.toLowerCase().startsWith('sec-ch-ua')), false, 'Google 登录请求不得残留任何 Sec-CH-UA* 头');
  assert.equal(authOut.Accept, 'text/html');

  const appOut = applyClientHintsToHeaders(
    {
      'User-Agent': ff.userAgent,
      'Sec-CH-UA': '"Chromium";v="130"',
      'Sec-CH-UA-Platform': '"Linux"',
      Accept: 'text/html'
    },
    edge,
    'https://gemini.google.com/app',
    new Set(['sec-ch-ua-full-version-list', 'sec-ch-ua-platform-version']),
    ff
  );
  assert.equal(appOut['User-Agent'], edge.userAgent);
  assert.equal(appOut['Sec-CH-UA'], undefined, '旧大小写键应被规范替换');
  assert.match(appOut['sec-ch-ua'], /"Microsoft Edge";v="130"/);
  assert.equal(appOut['sec-ch-ua-platform'], '"Windows"');
  assert.match(appOut['sec-ch-ua-full-version-list'], /"Microsoft Edge";v="130\.0\.6723\.191"/);
  assert.equal(appOut['sec-ch-ua-platform-version'], '"15.0.0"');
});

test('applyEdgeIdentityToSession: 普通站点合并 mainFrame/subFrame Accept-CH；Google 登录域名切 Firefox 且不发 Sec-CH-UA*', () => {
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

  onHeaders({
    url: 'https://gemini.google.com/app',
    resourceType: 'mainFrame',
    responseHeaders: { 'Accept-CH': ['Sec-CH-UA-Platform-Version'] }
  }, () => {});
  onHeaders({
    url: 'https://gemini.google.com/widget',
    resourceType: 'subFrame',
    responseHeaders: { 'accept-ch': ['Sec-CH-UA-Full-Version-List'] }
  }, () => {});

  let appPatched = null;
  onBeforeSend({
    url: 'https://gemini.google.com/app',
    requestHeaders: { 'User-Agent': id.userAgent, 'Sec-CH-UA': '"Chromium";v="130"' }
  }, (res) => { appPatched = res.requestHeaders; });
  assert.match(appPatched['sec-ch-ua'], /"Microsoft Edge";v="130"/);
  assert.equal(appPatched['sec-ch-ua-platform-version'], '"15.0.0"');
  assert.match(appPatched['sec-ch-ua-full-version-list'], /"Microsoft Edge";v="130\.0\.6723\.191"/);

  onHeaders({
    url: 'https://accounts.google.com/v3/signin/identifier',
    resourceType: 'mainFrame',
    responseHeaders: { 'Accept-CH': ['Sec-CH-UA-Full-Version-List'] }
  }, () => {});

  let authPatched = null;
  onBeforeSend({
    url: 'https://accounts.google.com/_/lookup/accountlookup',
    requestHeaders: { 'User-Agent': id.userAgent, 'Sec-CH-UA': '"Chromium";v="130"', 'Sec-CH-UA-Platform': '"Windows"' }
  }, (res) => { authPatched = res.requestHeaders; });
  assert.match(authPatched['User-Agent'], /Firefox\/136\.0/);
  assert.equal(Object.keys(authPatched).some((k) => k.toLowerCase().startsWith('sec-ch-ua')), false);
});

test('isNavigationAbortedError、isGoogleAuthUrl 与 isAuthSensitiveUrl 判定准确', () => {
  const electronErr = Object.assign(
    new Error("ERR_ABORTED (-3) loading 'https://gemini.google.com/signin?continue=https%3A%2F%2Fgemini.google.com%2F%3Fsi_src%3Dsidenav_footer'"),
    { errno: -3, code: 'ERR_ABORTED' }
  );
  assert.equal(isNavigationAbortedError(electronErr), true);
  assert.equal(isNavigationAbortedError({ errno: -3 }), true);
  assert.equal(isNavigationAbortedError({ code: 'ERR_ABORTED' }), true);
  assert.equal(isNavigationAbortedError(new Error('ERR_ABORTED (-3) loading page')), true);
  assert.equal(isNavigationAbortedError(Object.assign(new Error('ERR_NAME_NOT_RESOLVED (-105)'), { errno: -105, code: 'ERR_NAME_NOT_RESOLVED' })), false);
  assert.equal(isNavigationAbortedError(null), false);

  assert.equal(isGoogleAuthUrl('https://accounts.google.com/v3/signin/identifier'), true);
  assert.equal(isGoogleAuthUrl('https://gemini.google.com/signin?continue=https%3A%2F%2Fgemini.google.com'), true);
  assert.equal(isGoogleAuthUrl('https://accounts.youtube.com/accounts/SetSID'), true);
  assert.equal(isGoogleAuthUrl('https://ogs.google.com/u/0/widget/account'), true);
  assert.equal(isGoogleAuthUrl('https://login.microsoftonline.com/common/oauth2/authorize'), false);
  assert.equal(isGoogleAuthUrl('https://gemini.google.com/app'), false);

  assert.equal(isAuthSensitiveUrl('https://accounts.google.com/v3/signin/identifier'), true);
  assert.equal(isAuthSensitiveUrl('https://login.microsoftonline.com/common/oauth2/authorize'), true);
  assert.equal(isAuthSensitiveUrl('https://appleid.apple.com/auth/authorize'), true);
  assert.equal(isAuthSensitiveUrl('https://gemini.google.com/app'), false);
});

test('browser-auth.cjs 预加载脚本：仅在 Google 登录页把主世界 JS 信号对齐 Firefox 并移除 userAgentData / window.chrome', () => {
  const preloadPath = path.join(repoRoot, 'desktop/src/preload/browser-auth.cjs');
  const src = readFileSync(preloadPath, 'utf8');
  const exported = {};
  const mod = { exports: exported };
  const fakeRequire = (name) => {
    if (name === 'electron') return { webFrame: { executeJavaScript() {} } };
    return require(name);
  };
  new Function('require', 'module', 'exports', src)(fakeRequire, mod, exported);
  const { isGoogleAuthLocation, firefoxProfileForPlatform, buildFirefoxMainWorldPatch } = mod.exports;

  assert.equal(isGoogleAuthLocation('https://accounts.google.com/v3/signin/identifier'), true);
  assert.equal(isGoogleAuthLocation('https://gemini.google.com/signin'), true);
  assert.equal(isGoogleAuthLocation('https://gemini.google.com/app'), false);

  const navProto = {
    userAgent: 'Mozilla/5.0 Chrome/130.0.0.0 Edg/130.0.0.0',
    appVersion: '5.0 (Windows NT 10.0) Chrome/130.0.0.0',
    vendor: 'Google Inc.',
    webdriver: true,
    userAgentData: { brands: [{ brand: 'Chromium', version: '130' }] }
  };
  const fakeNav = Object.create(navProto);
  const sandbox = { navigator: fakeNav, chrome: { runtime: {} } };
  sandbox.window = sandbox;
  const profile = firefoxProfileForPlatform('win32');
  vm.runInNewContext(buildFirefoxMainWorldPatch(profile), sandbox);

  assert.equal(sandbox.navigator.userAgent, profile.userAgent);
  assert.equal(sandbox.navigator.appVersion, '5.0 (Windows)');
  assert.equal(sandbox.navigator.vendor, '');
  assert.equal(sandbox.navigator.webdriver, false);
  assert.equal(sandbox.navigator.userAgentData, undefined);
  assert.equal('userAgentData' in sandbox.navigator, false, 'Firefox 不应暴露 navigator.userAgentData');
  assert.equal(sandbox.window.chrome, undefined);
  assert.equal('chrome' in sandbox.window, false, 'Firefox 不应暴露 window.chrome');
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
    this.uaHistory = [];
    this.destroyed = false;
    this.session = { setUserAgent() {} };
    this.debugger = new FakeDebugger();
  }
  setUserAgent(ua) { this.ua = ua; this.uaHistory.push(ua); }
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

test('browser-view-host: 完整 Google 登录链路（人工零 debugger → 登录页切 Firefox 且 will-redirect 不改 setUserAgent → 回到 Gemini 恢复 Edge）', async () => {
  createdViews.length = 0;
  const hostMod = await import(pathToFileURL(path.join(repoRoot, 'desktop/src/main/browser-view-host.mjs')).href + '?google_compat=2');
  hostMod.ensureHost(fakeWindow);
  const host = hostMod.hostForSession('lazy-dbg-test');

  const opened = await host.newTab({ url: 'https://gemini.google.com/app', partition: 'persist:fc-browser-use' });
  assert.equal(opened.ok, true);
  const wc = createdViews.at(-1).webContents;
  assert.equal(wc.opts.webPreferences.sandbox, true);
  assert.equal(wc.opts.webPreferences.contextIsolation, true);
  assert.match(String(wc.opts.webPreferences.preload || ''), /browser-auth\.cjs$/);

  host.setRect({ x: 700, y: 50, width: 500, height: 700 });
  host.setVisible(true);
  wc.emit('dom-ready');
  assert.match(wc.ua, /Edg\/\d+/);
  assert.equal(wc.debugger.attachCount, 0, '纯人工浏览不应常驻挂载 debugger');

  assert.equal(host.contentsOf(opened.id), wc);
  assert.equal(wc.debugger.isAttached(), true, 'AI 操控普通页时应按需挂载 debugger');

  wc.emit('will-navigate', { preventDefault() {} }, 'https://gemini.google.com/signin?continue=https%3A%2F%2Fgemini.google.com%2Fapp');
  assert.equal(wc.debugger.isAttached(), false, '进入登录页必须自动摘除 debugger');
  assert.match(wc.ua, /Firefox\/136\.0/, '进入 Google 登录链路应切到 Firefox UA');

  const uaCallsBeforeRedirect = wc.uaHistory.length;
  wc.emit('will-redirect', {}, 'https://accounts.google.com/v3/signin/identifier');
  assert.equal(wc.uaHistory.length, uaCallsBeforeRedirect, 'will-redirect 内不得调用 setUserAgent 以防取消 302 重定向');
  assert.equal(wc.debugger.isAttached(), false);

  wc.url = 'https://accounts.google.com/v3/signin/identifier';
  wc.emit('did-navigate', null, wc.url);
  wc.emit('dom-ready');
  host.touchTab(opened.id);
  assert.equal(wc.debugger.isAttached(), false);
  assert.match(wc.ua, /Firefox\/136\.0/);

  await host.navigateTab(opened.id, 'https://gemini.google.com/app');
  assert.match(wc.ua, /Edg\/\d+/, '离开 Google 登录页回到 Gemini 主站必须恢复 Edge UA');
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

  nextLoadBehavior = (wc) => {
    wc.emit('will-redirect', {}, 'https://accounts.google.com/v3/signin/identifier');
    return Promise.reject(abortedErr);
  };
  const opened = await host.newTab({ url: signinUrl, partition: 'persist:fc-browser-use' });
  assert.equal(opened.ok, true);
  assert.equal(opened.aborted, true);
  assert.equal(host.getState().tabs.length, 1, '重定向触发 ERR_ABORTED (-3) 时不得误关标签');

  nextLoadBehavior = () => Promise.reject(abortedErr);
  const navAborted = await host.navigateTab(opened.id, signinUrl);
  assert.equal(navAborted.ok, true);
  assert.equal(navAborted.aborted, true);

  nextLoadBehavior = () => Promise.reject(Object.assign(new Error('ERR_NAME_NOT_RESOLVED (-105)'), { errno: -105, code: 'ERR_NAME_NOT_RESOLVED' }));
  const navFailed = await host.navigateTab(opened.id, 'https://nonexistent.invalid/');
  assert.equal(navFailed.ok, false);
  assert.match(navFailed.error, /ERR_NAME_NOT_RESOLVED/);

  nextLoadBehavior = null;
  hostMod.disposeSession('google-test');
});

test('接线检查：index.mjs 清洗 UA 并禁用 FedCm，browser-use.mjs 过滤 ERR_ABORTED，electron.vite.config 复制 browser-auth.cjs', () => {
  const indexSrc = readFileSync(path.join(repoRoot, 'desktop/src/main/index.mjs'), 'utf8');
  assert.match(indexSrc, /app\.userAgentFallback\s*=\s*sanitizeUserAgent\(app\.userAgentFallback\)/);
  assert.match(indexSrc, /disable-features.*FedCm/);
  const useSrc = readFileSync(path.join(repoRoot, 'desktop/src/main/browser-use.mjs'), 'utf8');
  assert.match(useSrc, /isNavigationAbortedError\(e\)/);
  const viteSrc = readFileSync(path.join(repoRoot, 'desktop/electron.vite.config.mjs'), 'utf8');
  assert.match(viteSrc, /browser-auth\.cjs/);
});
