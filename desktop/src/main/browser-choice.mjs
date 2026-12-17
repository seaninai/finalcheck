// 浏览器模式的决策逻辑（纯逻辑，不 import electron，可直测）。
//
// 历史：0.31.1 时模式必须由 ask_user 三选一（无痕 / 长期保留 / 接真 Edge），因为写不写盘、
// 碰不碰用户真实账号都是用户的决定（2026-11-23 真机：模型自己接了真 Edge，还拿 CU 去抢前台）。
// 0.38.4 起默认内置浏览器 + 长期保留 Cookie：登录一次一直有效，不再问「用哪个浏览器」。
// 「接真 Edge」仍然必须用户明确要求并点头（它用到用户的真实账号），设置页保留无痕开关。
import { t } from '../renderer/i18n/core.mjs';

/** 本会话已拒绝接真 Edge：后续显式 mode:real 不再弹卡，直接用内置浏览器。 */
export const REAL_DECLINED = 'no-real';

/**
 * 这一次 browser_navigate 按什么模式跑。**永远不提问**：
 *   ① 传了 mode:real / local / persistent / oneshot → 照做（模型只在用户已经明说时才这么传）
 *   ② 本会话已答过（含「拒绝真 Edge」）→ 复用
 *   ③ 设置页已经选过（chosen）            → 按设置
 *   ④ 其余                                → 默认内置浏览器 + 长期保留
 *
 * @returns {{ mode: 'oneshot'|'persistent'|'real'|'', reason: string }}
 */
export function decideBrowserChoice({
  explicitMode = '', sessionMode = '', configChosen = false, realAvailable = true
} = {}) {
  const explicit = String(explicitMode || '').toLowerCase();
  if (explicit === 'real') {
    return realAvailable
      ? { mode: 'real', reason: 'explicit-real' }
      // 传了 real 但真 Edge 通道不可用：别静默改跑离屏（会让模型以为在用真登录态）
      : { mode: 'real', reason: 'explicit-real-unavailable' };
  }
  if (explicit === 'local') return { mode: '', reason: 'explicit-local' };
  if (explicit === 'persistent' || explicit === 'oneshot') {
    return { mode: explicit, reason: 'explicit-mode' };
  }
  const sess = String(sessionMode || '').toLowerCase();
  if (sess === 'persistent' || sess === 'oneshot' || sess === 'real') {
    return { mode: sess, reason: 'session' };
  }
  if (sess === REAL_DECLINED) return { mode: '', reason: 'session-declined-real' };
  if (configChosen) return { mode: '', reason: 'config' };
  return { mode: 'persistent', reason: 'default-persistent' };
}

/** 给工具结果的附注：把「这次为什么跑的是这个模式」讲给模型，后续轮次不再重复问。 */
export function choiceNote(mode, { asked = false, realStarted = false } = {}) {
  // 中文不需要空格，英文需要：用 join(' ') 拼，中文有全角标点托底（0.31.1 自查：英文界面曾粘成「foreground.(mode…」）
  const parts = [];
  if (mode === 'real') {
    parts.push(t('本次在真 Edge（CDP）里操作：看页面用 browser_screenshot，点击/输入用 browser_click / browser_type，全程不需要抢前台。'));
    if (realStarted) parts.push(t('已在隔离 Edge 里打开目标页，用户需要先在这个窗口里登录；登录完成后用 browser_login_state 复核。'));
  } else if (mode === 'persistent') {
    parts.push(t('本次用内置浏览器（长期保留）：Cookie 写入本机磁盘，重启 FinalCheck 后登录态仍在。清空入口在 设置 → 浏览器会话。'));
  } else if (mode === 'oneshot') {
    parts.push(t('本次用内置浏览器（无痕）：不写磁盘，关掉浏览器登录态即清空。'));
  }
  if (!parts.length) return '';
  if (asked) parts.push(t('（用户已确认）'));
  return parts.join(' ');
}

/** 「要不要接你自己的真实 Edge」这件事必须用户点头：二选一（接真 Edge / 改走离屏）。 */
export function buildRealConsentPrompt({ purpose = '' } = {}) {
  const question = purpose
    ? t('要操作 {purpose} 需要真实登录态。现在接你自己的 Edge（隔离窗口，不碰你日常浏览器）吗？', { purpose })
    : t('这一步需要真实登录态。现在接你自己的 Edge（隔离窗口，不碰你日常浏览器）吗？');
  return {
    question,
    options: [
      { label: t('接我自己的 Edge'), description: t('打开隔离 Edge 窗口，你在里面登录一次，之后我能读到登录后的内容') },
      { label: t('不用，用内置浏览器'), description: t('用 FinalCheck 的内置浏览器，不碰你的账号；没登录过的内容会看不到') }
    ]
  };
}

/** 真 Edge 授权回答解析：返回 true=同意接，false=拒绝（走离屏），null=判不出来。 */
export function parseRealConsent(answer) {
  const raw = String(answer == null ? '' : answer).trim();
  if (!raw) return null;
  if (/^(第\s*)?([12])(\s*(个|项|选项)?)?$/.test(raw)) return raw.replace(/[^12]/g, '') === '1';
  // 0.33.4 用户反馈「明明同意了接真实浏览器，还是被拒、反复问」：英文界面提交的是译文 label
  // 「Use my own Edge」，以前只认中文「接/用」和 yes/ok → 判成 null → 当拒绝 → 模型重试 → 又弹卡。
  // 先按卡片自己的两个选项（中文原文 + 当前界面译文）精确比对，再走关键词兜底。
  const norm = (x) => String(x || '').trim().toLowerCase();
  const key = norm(raw);
  const [agree, decline] = buildRealConsentPrompt().options.map((o) => norm(o.label));
  if (key === agree || key === '接我自己的 edge' || key === 'use my own edge') return true;
  if (key === decline || key === '不用，用内置浏览器' || key === 'no, use the built-in browser'
    || key === '不用，走离屏浏览器' || key === 'no, use the offscreen browser') return false;
  // 否定优先：英文界面的「No, use the offscreen browser」里也含 "use"，必须先判否定
  // （0.31.1 自查：不加 i 标志时大写 No 认不出来，会落到「判不出来」的 safe 分支但不精确）
  if (/不用|不要|不必|拒绝|算了|否|别接|离屏/i.test(raw)) return false;
  if (/\b(no|nope|decline|not\s*now|don'?t|offscreen)\b/i.test(raw)) return false;
  if (/接|同意|可以|好|行|用|yes\b|ok\b|sure/i.test(raw)) return true;
  if (/\b(use|connect|agree|go\s*ahead|edge)\b/i.test(raw)) return true;
  return null;
}

// 浏览器进程名（CU 侧看到的是进程名，不带 .exe 的写法也要认）
const BROWSER_PROCESSES = /^(msedge|chrome|chromium|brave|opera|vivaldi|firefox)(\.exe)?$/i;

/**
 * 0.31.1 混用闸：真 Edge（CDP）已连接时，**不许**再用 computer_* 去拍/聚焦/点击浏览器窗口。
 *
 * 为什么必须硬拦（2026-11-23 用户真机实测）：模型为了给隔离 Edge 窗口聚焦，调了
 * computer_request_access + computer_screenshot + CU focus，绕了 5 步、还把用户的窗口抢到前台。
 * CDP 本身就能截图和点击，且不抢前台——用 CU 是纯粹的绕路，而且会真的动用户的键盘鼠标。
 *
 * 判据是 pid：真 Edge 的浏览器主进程 id 由 CDP 的 SystemInfo.getProcessInfo 拿到，
 * 与前台窗口的 pid 比对——只有确实是**我们自己那套隔离 Edge** 才拦，
 * 不误伤用户日常浏览器、也不误伤其它应用。
 */
export function realEdgeRedirect({ foreground = null, realPid = 0, realConnected = false } = {}) {
  if (!realConnected || !realPid) return null;
  if (!BROWSER_PROCESSES.test(String(foreground?.process || ''))) return null;
  if (Number(foreground?.pid) !== Number(realPid)) return null;
  return {
    ok: false,
    deniedBy: 'real-edge-redirect',
    hint: 'use-browser-tools',
    error: t('当前前台窗口是 FinalCheck 自己启动的隔离 Edge——它已经通过 CDP 接上了，**不要用 computer_* 操作它**（会抢前台、动用户的键鼠）。看页面用 browser_screenshot，点击/输入用 browser_click / browser_type，找元素用 browser_snapshot；这些都不抢前台，也不需要 computer_request_access。需要登录时请用户在那个 Edge 窗口里扫码，不要代劳。')
  };
}

/** 没有提问通道时，真 Edge 一律拒绝——不能因为问不了就默认碰用户的真实账号。 */
export const NO_CHANNEL_REAL_DENY = '需要真实登录态时必须由用户明确要求「接我自己的 Edge」；当前会话没有提问通道，不能擅自连接真 Edge。改用内置浏览器（默认长期保留登录）完成能做的部分，或让用户在主会话里确认。';

