// 内置浏览器 Google 登录页主世界身份对齐预加载脚本（sandbox: true / contextIsolation: true 安全，零 IPC）。
// 仅在 Google 身份认证域名下运行，将 JS 侧 navigator/window 信号与 HTTP 侧 Firefox UA 对齐，
// 避免「HTTP 报 Firefox、JS 暴露 Chromium userAgentData / window.chrome」自相矛盾。
// 普通页面（含 gemini.google.com/app）直接短路返回，零副作用。
'use strict';

const { webFrame } = require('electron');

const GOOGLE_AUTH_HOSTS = new Set([
  'accounts.google.com',
  'accounts.youtube.com',
  'myaccount.google.com',
  'gds.google.com',
  'consent.google.com',
  'ogs.google.com'
]);

function isGoogleAuthLocation(href) {
  try {
    const u = new URL(String(href || ''));
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return false;
    const host = u.hostname.toLowerCase();
    if (GOOGLE_AUTH_HOSTS.has(host)) return true;
    if (host.endsWith('.accounts.google.com')) return true;
    if (host === 'gemini.google.com' && /^\/(?:app\/)?signin\b/i.test(u.pathname)) return true;
    return false;
  } catch {
    return false;
  }
}

function firefoxProfileForPlatform(platform) {
  if (platform === 'darwin') {
    return {
      userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10.15; rv:136.0) Gecko/20100101 Firefox/136.0',
      appVersion: '5.0 (Macintosh)'
    };
  }
  if (platform === 'linux') {
    return {
      userAgent: 'Mozilla/5.0 (X11; Linux x86_64; rv:136.0) Gecko/20100101 Firefox/136.0',
      appVersion: '5.0 (X11)'
    };
  }
  return {
    userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64; rv:136.0) Gecko/20100101 Firefox/136.0',
    appVersion: '5.0 (Windows)'
  };
}

function buildFirefoxMainWorldPatch(profile) {
  const ua = JSON.stringify(profile.userAgent);
  const appVer = JSON.stringify(profile.appVersion);
  return `(() => {
    try {
      const navProto = Object.getPrototypeOf(navigator);
      const def = (obj, prop, getter) => {
        try { Object.defineProperty(obj, prop, { get: getter, configurable: true }); } catch {}
      };
      def(navProto, 'userAgent', () => ${ua});
      def(navProto, 'appVersion', () => ${appVer});
      def(navProto, 'vendor', () => '');
      def(navProto, 'webdriver', () => false);
      try { delete navProto.userAgentData; } catch {}
      if ('userAgentData' in navigator) def(navProto, 'userAgentData', () => undefined);
      try { delete window.chrome; } catch {}
      if ('chrome' in window) def(window, 'chrome', () => undefined);
    } catch {}
  })();`;
}

if (typeof window !== 'undefined' && isGoogleAuthLocation(window.location && window.location.href)) {
  try {
    const profile = firefoxProfileForPlatform(process.platform);
    webFrame.executeJavaScript(buildFirefoxMainWorldPatch(profile));
  } catch { /* 忽略：避免影响页面正常加载 */ }
}

module.exports = { isGoogleAuthLocation, firefoxProfileForPlatform, buildFirefoxMainWorldPatch };
