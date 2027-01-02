// 0.33.5 内置浏览器「看起来像 Edge」：UA / Client Hints / Accept-Language 全部对齐 Windows 上的 Microsoft Edge。
//
// 为什么（用户反馈）：同一台电脑、同一个网络，自己的 Edge 能登 Reddit，FC 内置浏览器却被 reCAPTCHA 卡住。
// Electron 默认 UA 里带「Electron/33 FinalCheck/x」，Client Hints 的品牌只有 Chromium、没有 Microsoft Edge，
// navigator.plugins 为空（真浏览器有 5 个 PDF 条目）——这些都是风控常用的「这不是正常浏览器」信号。
//
// 原则：**版本号跟内核走，不吹牛**。Edge 的大版本号与 Chromium 一一对应；如果内核是 130 却自称 Edge 142，
// 网站用「142 才有的 API 存不存在」一测就穿帮，比老老实实报 130 更可疑。所以 UA / Sec-CH-UA / userAgentData
// 统一报「Edge <内核版本>」，三处一致。（要报更新的版本，正确做法是升级 Electron 内核。）
//
// 做不到的（如实说明）：谷歌登录页专门拦嵌入式浏览器，靠的不只是 UA；那类站点仍建议用「接我自己的 Edge」。
import os from 'node:os';
import { isGoogleAuthUrl } from './browser-tabs.mjs';

/** Windows 版本 → Client Hints 的 platformVersion（Win11 22H2+ = 15.0.0，21H2 = 14.0.0，Win10 = 10.0.0） */
export function windowsPlatformVersion(release = os.release()) {
  const build = Number(String(release || '').split('.')[2]) || 0;
  if (build >= 22621) return '15.0.0';
  if (build >= 22000) return '14.0.0';
  return '10.0.0';
}

/**
 * 系统语言 → 语言列表（不带 q 值：Chromium 自己按顺序补 q=0.9/0.8…，自己再写会变成「zh;q=0.9;q=0.9」）。
 * zh-CN → zh-CN,zh,en,en-US；en-US → en-US,en
 */
export function acceptLanguageFor(locale = '') {
  const loc = String(locale || '').trim() || 'zh-CN';
  const base = loc.split('-')[0];
  if (base === 'en') return loc === 'en' ? 'en' : `${loc},en`;
  return `${loc},${base},en,en-US`;
}

/** Sec-CH-UA 头的写法："Microsoft Edge";v="130", "Not?A_Brand";v="99", "Chromium";v="130" */
export function brandHeader(list = []) {
  return list.map((b) => `"${b.brand}";v="${b.version}"`).join(', ');
}

/** 是否是会带 Client Hints 的「安全来源」（https / wss / 本机回环），和 Chromium 的规则一致 */
export function isSecureForHints(url = '') {
  try {
    const u = new URL(String(url));
    if (u.protocol === 'https:' || u.protocol === 'wss:') return true;
    return (u.protocol === 'http:' || u.protocol === 'ws:') && /^(localhost|127\.\d+\.\d+\.\d+|\[::1\])$/i.test(u.hostname);
  } catch { return false; }
}

/**
 * 给一个请求补 Client Hints 头（纯函数，可单测）。
 * Electron 没实现 Chromium 的 ClientHintsControllerDelegate，**一个 Sec-CH-UA 头都不发**——
 * 页面里 navigator.userAgentData 说自己是浏览器、请求头里却没有提示，本身就是破绽。
 * 规则同 Chrome：安全来源默认带低熵三项；高熵项只在该站点用 Accept-CH 要过之后才带。
 */
export function clientHintHeaders(identity, url, requested = null) {
  if (!isSecureForHints(url)) return {};
  const m = identity.metadata;
  const out = {
    'sec-ch-ua': brandHeader(m.brands),
    'sec-ch-ua-mobile': m.mobile ? '?1' : '?0',
    'sec-ch-ua-platform': `"${m.platform}"`
  };
  const want = requested instanceof Set ? requested : new Set();
  if (want.has('sec-ch-ua-full-version-list')) out['sec-ch-ua-full-version-list'] = brandHeader(m.fullVersionList);
  if (want.has('sec-ch-ua-full-version')) out['sec-ch-ua-full-version'] = `"${m.fullVersion}"`;
  if (want.has('sec-ch-ua-platform-version')) out['sec-ch-ua-platform-version'] = `"${m.platformVersion}"`;
  if (want.has('sec-ch-ua-arch')) out['sec-ch-ua-arch'] = `"${m.architecture}"`;
  if (want.has('sec-ch-ua-bitness')) out['sec-ch-ua-bitness'] = `"${m.bitness}"`;
  if (want.has('sec-ch-ua-model')) out['sec-ch-ua-model'] = `"${m.model}"`;
  if (want.has('sec-ch-ua-wow64')) out['sec-ch-ua-wow64'] = m.wow64 ? '?1' : '?0';
  return out;
}

/** 解析 Accept-CH 响应头 → 小写的提示名集合 */
export function parseAcceptCh(value) {
  const raw = Array.isArray(value) ? value.join(',') : String(value || '');
  return new Set(raw.split(',').map((s) => s.trim().toLowerCase()).filter((s) => s.startsWith('sec-ch-ua')));
}

/** 清洗 UA 中的 Electron/ 与 FinalCheck/ 标识（用于 app.userAgentFallback 及请求头兜底） */
export function sanitizeUserAgent(rawUa = '', fallbackUa = edgeIdentity().userAgent) {
  const cleaned = String(rawUa || '')
    .replace(/\s*(?:Electron|FinalCheck)\/[^\s]+/gi, '')
    .replace(/\s{2,}/g, ' ')
    .trim();
  return cleaned && /Chrome\/\d+/i.test(cleaned) ? cleaned : fallbackUa;
}

/** 生成与当前桌面平台一致的 Firefox 身份（专用于 Google 登录链路，避免 Blink Client Hints 校验冲突） */
export function firefoxIdentity({ platform = process.platform, locale = '' } = {}) {
  let loc = locale;
  if (!loc) { try { loc = Intl.DateTimeFormat().resolvedOptions().locale; } catch { loc = 'zh-CN'; } }
  const acceptLanguage = acceptLanguageFor(loc);
  if (platform === 'darwin') {
    return {
      userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10.15; rv:136.0) Gecko/20100101 Firefox/136.0',
      appVersion: '5.0 (Macintosh)',
      acceptLanguage
    };
  }
  if (platform === 'linux') {
    return {
      userAgent: 'Mozilla/5.0 (X11; Linux x86_64; rv:136.0) Gecko/20100101 Firefox/136.0',
      appVersion: '5.0 (X11)',
      acceptLanguage
    };
  }
  return {
    userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64; rv:136.0) Gecko/20100101 Firefox/136.0',
    appVersion: '5.0 (Windows)',
    acceptLanguage
  };
}

/** 按目标 URL 选择身份：Google 登录链路用 Firefox，其余普通页面（含 gemini.google.com/app）用 Edge */
export function identityForUrl(url, { edge = edgeIdentity(), firefox = firefoxIdentity() } = {}) {
  return isGoogleAuthUrl(url) ? firefox : edge;
}

/** 对齐单条请求的 User-Agent 与 Sec-CH-UA* 请求头：Google 登录页切 Firefox 并清空 Sec-CH-UA*，普通页用 Edge */
export function applyClientHintsToHeaders(requestHeaders = {}, identity, url, requested = null, authIdentity = firefoxIdentity()) {
  const headers = { ...(requestHeaders || {}) };
  const uaKey = Object.keys(headers).find((k) => k.toLowerCase() === 'user-agent');
  if (isGoogleAuthUrl(url)) {
    headers[uaKey || 'User-Agent'] = authIdentity.userAgent;
    for (const existing of Object.keys(headers)) {
      if (existing.toLowerCase().startsWith('sec-ch-ua')) delete headers[existing];
    }
    return headers;
  }
  if (uaKey && /(?:Electron|FinalCheck|Firefox)\//i.test(String(headers[uaKey] || ''))) {
    headers[uaKey] = identity.userAgent;
  }
  const extra = clientHintHeaders(identity, url, requested);
  for (const [k, v] of Object.entries(extra)) {
    for (const existing of Object.keys(headers)) {
      if (existing.toLowerCase() === k && existing !== k) delete headers[existing];
    }
    headers[k] = v;
  }
  return headers;
}

/**
 * 生成一份 Edge 身份。chromeVersion = 内核完整版本（process.versions.chrome，如 130.0.6723.191）。
 * @returns {{ userAgent: string, acceptLanguage: string, metadata: object, major: string }}
 */
export function edgeIdentity({ chromeVersion = process.versions?.chrome || '130.0.0.0', osRelease = os.release(), arch = process.arch, locale = '' } = {}) {
  const full = /^\d+(\.\d+){3}$/.test(String(chromeVersion)) ? String(chromeVersion) : '130.0.0.0';
  const major = full.split('.')[0];
  // 「精简 UA」：Chrome / Edge 自 101 起只报 major.0.0.0，完整版本只在高熵 Client Hints 里给
  const userAgent = `Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${major}.0.0.0 Safari/537.36 Edg/${major}.0.0.0`;
  const grease = { brand: 'Not?A_Brand', version: '99' };
  const metadata = {
    brands: [{ brand: 'Microsoft Edge', version: major }, grease, { brand: 'Chromium', version: major }],
    fullVersionList: [{ brand: 'Microsoft Edge', version: full }, { brand: grease.brand, version: '99.0.0.0' }, { brand: 'Chromium', version: full }],
    fullVersion: full,
    platform: 'Windows',
    platformVersion: windowsPlatformVersion(osRelease),
    architecture: arch === 'arm64' ? 'arm' : 'x86',
    model: '',
    mobile: false,
    bitness: arch === 'ia32' ? '32' : '64',
    wow64: false
  };
  let loc = locale;
  if (!loc) { try { loc = Intl.DateTimeFormat().resolvedOptions().locale; } catch { loc = 'zh-CN'; } }
  return { userAgent, acceptLanguage: acceptLanguageFor(loc), metadata, major };
}

const appliedSessions = new WeakSet();

/** 会话级：所有请求头（含 service worker）与 navigator.userAgent 都用 Edge UA，去掉 Electron/FinalCheck 字样 */
export function applyEdgeIdentityToSession(ses, identity = edgeIdentity()) {
  if (!ses || appliedSessions.has(ses)) return false;
  try {
    ses.setUserAgent?.(identity.userAgent, identity.acceptLanguage);
    appliedSessions.add(ses);
  } catch { return false; }
  // 补 Client Hints 请求头（见 clientHintHeaders 的注释）；Accept-CH 按站点记住（同 Chrome，存在内存里）
  const acceptCh = new Map(); // origin → Set
  const authIdentity = firefoxIdentity();
  const originOf = (url) => { try { return new URL(url).origin; } catch { return ''; } };
  try {
    ses.webRequest?.onHeadersReceived?.((details, callback) => {
      try {
        if (!isGoogleAuthUrl(details.url)) {
          const h = details.responseHeaders || {};
          const key = Object.keys(h).find((k) => k.toLowerCase() === 'accept-ch');
          if (key && (details.resourceType === 'mainFrame' || details.resourceType === 'subFrame')) {
            const origin = originOf(details.url);
            if (origin) {
              const merged = new Set(acceptCh.get(origin) || []);
              for (const hint of parseAcceptCh(h[key])) merged.add(hint);
              acceptCh.set(origin, merged);
            }
          }
        }
      } catch { /* 忽略 */ }
      callback({});
    });
    ses.webRequest?.onBeforeSendHeaders?.((details, callback) => {
      try {
        const headers = applyClientHintsToHeaders(details.requestHeaders, identity, details.url, acceptCh.get(originOf(details.url)), authIdentity);
        callback({ requestHeaders: headers });
      } catch { callback({}); }
    });
  } catch { /* 旧版 Electron 没有 webRequest：只有 UA */ }
  return true;
}

/**
 * 页面级：Client Hints（Sec-CH-UA 请求头 + navigator.userAgentData）也报 Microsoft Edge。
 * Electron 没有现成接口，只能走 CDP 的 Emulation.setUserAgentOverride（右栏内嵌宿主本来就用 debugger 发可信点击）。
 * 必须在第一次 loadURL 之前做，否则首个请求的 Sec-CH-UA 还是 Chromium。
 */
export function uaOverrideParams(identity) {
  return { userAgent: identity.userAgent, acceptLanguage: identity.acceptLanguage, platform: 'Win32', userAgentMetadata: identity.metadata };
}

const AUTO_ATTACH = { autoAttach: true, waitForDebuggerOnStart: true, flatten: true };
const followedContents = new WeakSet();

/**
 * 0.40.4：跨站 iframe / worker 也要同一套身份。
 * 站点隔离把跨站 iframe（Cloudflare 验证框 challenges.cloudflare.com、各种登录框）放进独立渲染进程，
 * 页面级的 Emulation.setUserAgentOverride 管不到它们：实测验证框里 navigator.userAgent 是
 * 「… Electron/33.4.11 …」、userAgentData 只有 Chromium、languages 也和主页面不同——主页面说 Edge、
 * 验证框说 Electron，Cloudflare 判成自动程序，用户点了勾选框也一直「陷入循环」。
 * 做法：Target.setAutoAttach（flatten + waitForDebuggerOnStart）让每个子 frame / worker 启动前先停住，
 * 给它的会话下同一份覆盖，再放行；子会话里也开自动附着，iframe 里再嵌 iframe 同样覆盖。
 * 放行在 finally 里，覆盖失败也绝不让子页面挂住。
 */
function followChildTargets(dbg, identity, send) {
  const onMessage = (_event, method, params) => {
    if (method !== 'Target.attachedToTarget') return;
    const sid = params?.sessionId;
    if (!sid) return;
    const type = params?.targetInfo?.type || '';
    (async () => {
      try {
        if (type === 'iframe' || type === 'page') {
          await send('Emulation.setUserAgentOverride', uaOverrideParams(identity), sid);
          await send('Target.setAutoAttach', AUTO_ATTACH, sid);
        } else {
          // worker / service_worker 没有 Emulation 域：Network 域的同名命令同样改 navigator.userAgent(Data)
          await send('Network.setUserAgentOverride', uaOverrideParams(identity), sid);
        }
      } catch { /* 目标已经没了 / 不支持：照样放行 */ } finally {
        try { await send('Runtime.runIfWaitingForDebugger', {}, sid); } catch { /* 已放行或已销毁 */ }
      }
    })();
  };
  dbg.on('message', onMessage);
  return onMessage;
}

/** 无调试器基线：仅设置 webContents 级 UA（不附着 CDP debugger，供人工浏览与登录页使用） */
export function applyBaseIdentityToContents(wc, identity = edgeIdentity()) {
  if (!wc || wc.isDestroyed?.()) return false;
  try {
    wc.setUserAgent?.(identity.userAgent);
    return true;
  } catch { return false; }
}

export async function applyEdgeIdentityToContents(wc, identity = edgeIdentity()) {
  const dbg = wc?.debugger;
  if (!dbg || wc.isDestroyed?.()) return false;
  const send = (method, params, sid) => Promise.race([
    sid ? dbg.sendCommand(method, params, sid) : dbg.sendCommand(method, params),
    new Promise((_, reject) => setTimeout(() => reject(new Error('CDP 超时')), 2000))
  ]);
  try {
    // 整个 webContents（含所有 frame）的 navigator.userAgent 基线；CDP 覆盖之外再兜一层
    applyBaseIdentityToContents(wc, identity);
    if (!dbg.isAttached()) dbg.attach('1.3');
    // 先开自动附着：它在浏览器进程里处理，空白新标签上也立即返回。
    // Emulation.* 要等渲染进程起来，新建还没加载过页面的标签上会一直挂着——以前先 await 它，2 秒超时后
    // 抛错，自动附着就从来没开过（这也是验证框里一直是 Electron 标识的原因）。
    if (!followedContents.has(wc)) {
      followedContents.add(wc);
      const onMessage = followChildTargets(dbg, identity, send);
      dbg.once?.('detach', () => {
        followedContents.delete(wc);
        dbg.removeListener?.('message', onMessage);
      });
      try { await send('Target.setAutoAttach', AUTO_ATTACH); } catch {
        followedContents.delete(wc);
        dbg.removeListener?.('message', onMessage);
      }
    }
    // 页面级覆盖：命令排在 CDP 队列里，渲染进程一起来就生效（在首个请求之前）；这里等不到也不算失败
    await send('Emulation.setUserAgentOverride', uaOverrideParams(identity)).catch(() => {});
    return true;
  } catch { return false; }
}
