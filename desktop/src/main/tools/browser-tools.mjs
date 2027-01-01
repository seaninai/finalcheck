// 浏览器工具注册（内置离屏/右栏浏览器 + 真 Edge CDP 通道）
// （从 agent-tools.mjs 拆出，保持 17 个 browser_* 工具行为 100% 一致）
import {
  decideBrowserChoice,
  parseRealConsent,
  buildRealConsentPrompt,
  choiceNote,
  NO_CHANNEL_REAL_DENY
} from '../browser-choice.mjs';
import { resolvePartition } from '../browser-session.mjs';

/** 提问卡里给用户看的主机名（非法 URL 就退回截断原文，绝不把整条 URL 塞进问题里） */
function safeHost(url) {
  try { return new URL(String(url)).host || String(url).slice(0, 60); } catch { return String(url || '').slice(0, 60); }
}

export function registerBrowserTools({
  tools,
  withDesktopTool,
  getBrowserRealAsync = null,
  browserSessionPolicy = null,
  onBrowserFirstUse = null,
  browserUserDataDir = null,
  choiceStore,
  ensureViewHostAsync = null,
  askUser = null,
  onActivity = null,
  permissions = null,
  preApproved = () => false,
  approvalScope = {},
  saveToolShotAsync,
  resolveSessionPolicyImpl = null,
  navigateLocalImpl = null,
  askRealConsentImpl = null,
  saveEdgeShotImpl = null,
  saveBrowserShotImpl = null,
  clickLabelImpl = null
}) {
  // 真 Edge 引擎（0.31.0）：与离屏引擎同一套接口形状，按 mode 派发。
  // 用独立的 loader：browser-real.mjs 依赖 playwright-core，纯 Node 测试台里也能加载，
  // 但没有 Electron 时（sim 环境）仍然只返回 null，工具表照旧不出现。
  let browserRealPromise;
  const loadBrowserReal = () => browserRealPromise ??= (async () => {
    if (typeof getBrowserRealAsync !== 'function') return null;
    try { return await getBrowserRealAsync(); } catch { return null; }
  })();
  const realOrError = async () => {
    const real = await loadBrowserReal();
    if (!real) return { error: '真 Edge 通道在当前环境不可用（需要 FinalCheck 桌面端）' };
    return { real };
  };

  const askRealConsent = typeof askRealConsentImpl === 'function'
    ? askRealConsentImpl
    : (purpose) => askUser(buildRealConsentPrompt({ purpose }), {});

  const resolveSessionPolicy = typeof resolveSessionPolicyImpl === 'function'
    ? resolveSessionPolicyImpl
    : async () => {
        let sessPolicy = null;
        if (typeof browserSessionPolicy === 'function') {
          try { sessPolicy = await browserSessionPolicy(); } catch { sessPolicy = null; }
        }
        return sessPolicy;
      };

  const saveEdgeShot = typeof saveEdgeShotImpl === 'function'
    ? saveEdgeShotImpl
    : (r) => saveToolShotAsync(r.buf, r.mime, 'edge');

  const saveBrowserShot = typeof saveBrowserShotImpl === 'function'
    ? saveBrowserShotImpl
    : (r) => saveToolShotAsync(r.buf, r.mime, 'browser');

  const clickLabelOpts = typeof clickLabelImpl === 'function'
    ? clickLabelImpl
    : (a) => ({ label: typeof a?.action_summary === 'string' ? a.action_summary.slice(0, 40) : '' });

  const browserNavigate = withDesktopTool('browserUse', async (browserUse, args) => {
    const url = String(args?.url || '').trim();
    if (!url) return { error: '缺少 url' };
    // 0.38.4：浏览器模式不再问用户——默认内置浏览器 + 长期保留 Cookie。
    // 用户登录一次后一直有效；设置页可改成一次性（无痕）或清空数据。
    // 「接真 Edge」只在用户明确要求时走（它用到用户的真实账号，仍需一次授权）。
    const explicit = String(args?.mode || '').toLowerCase();
    const realMod = await loadBrowserReal();
    const realAvailable = Boolean(realMod);
    // 0.32.0：先把右栏内嵌宿主预热好（browserUse.ensureWindow 是同步的，只读已加载的宿主）。
    // 失败/没有主窗口时它返回 null，browserUse 会走旧的隐藏窗口路径（0.31.x 行为）。
    if (typeof ensureViewHostAsync === 'function') {
      try { await ensureViewHostAsync(); } catch { /* 宿主不可用不影响导航 */ }
    }
    let sessionMode = '';
    try { sessionMode = choiceStore.get?.() || ''; } catch { /* 记忆读失败按未选择 */ }
    const sessPolicy = await resolveSessionPolicy();
    // 用户没在设置页选过时推一次提示条：默认会写盘（长期保留登录），共享电脑可改无痕。
    // 这是「告知」不是「提问」——导航照常进行，不需要用户回答。
    if (sessPolicy && sessPolicy.chosen === false && typeof onBrowserFirstUse === 'function') {
      try { onBrowserFirstUse(sessPolicy); } catch { /* 提示失败不影响导航 */ }
    }
    const decision = decideBrowserChoice({
      explicitMode: explicit,
      sessionMode,
      configChosen: Boolean(sessPolicy?.chosen),
      realAvailable
    });
    let chosenMode = decision.mode;
    let askedNow = false;

    async function runLocalNavigate() {
      // 用内置浏览器跑之后，本会话的浏览器工具也必须回到内置：否则 snapshot/click 还会去
      // 之前连上的真 Edge（0.38.5 用户报的现象）。'no-real'（拒绝过）保持原样，不要清掉。
      try { if (String(choiceStore.get?.() || '').toLowerCase() === 'real') choiceStore.set?.(''); } catch { /* 记忆写失败不影响导航 */ }
      let r;
      let mode;
      if (typeof navigateLocalImpl === 'function') {
        const out = await navigateLocalImpl(browserUse, url, args, { chosenMode, sessPolicy });
        r = out.r;
        mode = out.mode;
      } else {
        // 用户选了模式就按它跑（覆盖设置页的默认）；没选过就用主进程解析出的设置策略。
        const wantPolicy = chosenMode
          ? { mode: chosenMode, chosen: true, persistent: chosenMode === 'persistent', partition: resolvePartition(chosenMode === 'persistent') }
          : sessPolicy;
        r = await browserUse.navigate(url, {
          show: args?.show === true,
          width: args?.width,
          height: args?.height,
          waitMs: Number(args?.wait_ms) || 0,
          observe: args?.observe !== false,
          ...(wantPolicy ? { policy: wantPolicy } : {})
        });
        mode = wantPolicy?.mode || 'oneshot';
      }
      // 0.32.0：AI 一打开网页就让右栏跳出来（用户明确要求"自动跳到右栏"——
      // 以前页面画在从不显示的隐藏窗口上，用户只看到白框，还被告知去扫看不见的二维码）。
      // 只在内嵌宿主真的生效时推（embedded=true），否则不打扰：测试台/后台驱动没有时它不会出现。
      if (r?.ok && r.embedded) {
        try { onActivity?.({ kind: 'browser-rail-open', tabId: r.tabId || null, url: r.url || url }); } catch { /* 事件失败不影响导航 */ }
      }
      // 只有「用户刚刚答过卡」才加附注：设置页决定/测试台缺省这些情况返回值形状保持不变，
      // 免得每多一个字段就把下游的 deepEqual 契约测试全打红（0.31.1 实测踩过）。
      return { ...r, ...(r?.ok && askedNow ? { note: choiceNote(mode, { asked: true }) } : {}) };
    }

    // 「接真 Edge」这一步额外要用户同意：连真 Edge 会用他的真实登录态，不是能默认开的东西。
    if (chosenMode === 'real') {
      if (!realAvailable) return { error: '真 Edge 通道在当前环境不可用（需要 FinalCheck 桌面端）' };
      if (!realMod.realIsConnected?.()) {
        const got = await realOrError();
        if (got.error) return { error: got.error };
        const alreadyAgreed = String(sessionMode).toLowerCase() === 'real';
        if (!alreadyAgreed) {
          // 本会话已经拒绝过：不再问（用户反复被同一张卡拦住就是这里曾经每次都问）
          if (String(sessionMode).toLowerCase() === 'no-real') {
            chosenMode = '';
            const fallback = await runLocalNavigate();
            return { ...fallback, note: '用户本会话已拒绝接真 Edge，继续用内置浏览器。需要登录的内容请用户在右侧浏览器里登录一次；登录态会长期保留。' };
          }
          if (typeof askUser !== 'function') {
            // 没有提问通道（子代理/测试台）：不能默认碰用户的真实账号。
            // 旧调用形状里的「先 browser_connect_real」提示保留，同时说明还有一道授权闸。
            return { ok: false, deniedBy: 'real-edge-needs-consent', error: `真 Edge 未连接，先调用 browser_connect_real（该工具会先问用户是否同意接真 Edge）。${NO_CHANNEL_REAL_DENY}` };
          }
          askedNow = true;
          const consent = await askRealConsent(safeHost(url));
          if (consent?.error) return { ...consent, note: '没拿到用户对「接真 Edge」的答复，不擅自连接。' };
          const agreed = parseRealConsent(consent?.answer);
          if (agreed !== true) {
            // 用户不愿接真 Edge：记住「本会话别再问」，退回内置浏览器（默认长期保留）
            try { choiceStore.set?.('no-real'); } catch { /* 记忆写失败不影响本次导航 */ }
            chosenMode = '';
            const fallback = await runLocalNavigate();
            return { ...fallback, note: `用户不同意接真 Edge（回答：${String(consent?.answer || '').slice(0, 120)}），已继续用内置浏览器。需要登录的内容请用户在右侧浏览器里登录一次；登录态会长期保留，不用每次重登。` };
          }
          try { choiceStore.set?.('real'); } catch { /* 记忆写失败不影响连接 */ }
        }
        try {
          const userDataDir = typeof browserUserDataDir === 'function' ? await browserUserDataDir() : '';
          const conn = await realMod.connectReal({ userDataDir, start: true });
          const nav = await realMod.navigateReal(url, { waitMs: Number(args?.wait_ms) || 0, observe: args?.observe !== false });
          return { ...nav, connect: conn, note: choiceNote('real', { asked: askedNow, realStarted: conn?.started === true }) };
        } catch (e) {
          return { ok: false, error: String((e && e.message) || e) };
        }
      }
      try {
        const nav = await realMod.navigateReal(url, { waitMs: Number(args?.wait_ms) || 0, observe: args?.observe !== false });
        return { ...nav, note: choiceNote('real', { asked: askedNow }) };
      } catch (e) {
        return { ok: false, error: String((e && e.message) || e) };
      }
    }

    return runLocalNavigate();
  });

  // 「ref 来自哪个模式」这件事不靠模型自觉：真 Edge 连接过就优先走真 Edge（ref 前缀 r），
  // 否则走离屏（ref 前缀 e）。两侧 ref 前缀不同，误用会被引擎明确拒绝，不会被静默当成本地 ref。
  const realConnected = async () => {
    // 0.38.5：真 Edge 的连接是进程级的（连上后一直保持到退出）。如果只看「驱动里有没有连接」，
    // 之前某个会话连过一次，新会话/明确要内置浏览器的会话也会被它劫持——用户报的
    // 「我打开了页面它却看不到」就是这个：它一直在另开的隔离 Edge 里，不在右栏内置浏览器里。
    // 所以这里再按「本会话是否明确同意接真 Edge」过滤；没同意过就永远走内置浏览器。
    let mode = '';
    try { mode = choiceStore.get?.() || ''; } catch { mode = ''; }
    if (String(mode).toLowerCase() !== 'real') return null;
    const real = await loadBrowserReal();
    try { return real?.realIsConnected?.() === true ? real : null; } catch { return null; }
  };
  const isRealRef = (ref) => /^r\d+$/.test(String(ref || ''));

  const browserSnapshot = async (args) => {
    // 真 Edge 已连接时，snapshot 观测的就是它（与上一次 navigate/click 的宿主一致）
    const real = await realConnected();
    if (real) {
      try {
        return await real.snapshotReal({
          maxNodes: Number(args?.max_nodes) || 220,
          includeText: args?.include_text !== false,
          query: typeof args?.query === 'string' ? args.query : undefined
        });
      } catch (e) { return { ok: false, error: String((e && e.message) || e) }; }
    }
    const local = withDesktopTool('browserUse', (browserUse, a) => browserUse.snapshot({
      maxNodes: Number(a?.max_nodes) || 220,
      includeText: a?.include_text !== false,
      query: typeof a?.query === 'string' ? a.query : undefined
    }));
    return local(args, {});
  };

  const browserClick = async (args) => {
    const ref = String(args?.ref || '').trim();
    if (!ref) return { error: '缺少 ref（用最近一次页面结构中的引用）' };
    if (isRealRef(ref)) {
      const real = await realConnected();
      if (!real) return { ok: false, error: '这个 ref 来自真 Edge，但连接已断开；重连后重新 browser_snapshot' };
      try { return await real.clickReal(ref, { observe: args?.observe === true }); }
      catch (e) { return { ok: false, error: String((e && e.message) || e) }; }
    }
    const local = withDesktopTool('browserUse', (browserUse, a) => browserUse.click(String(a?.ref || '').trim(), { observe: a?.observe === true, ...clickLabelOpts(a) }));
    return local(args, {});
  };

  const browserType = async (args) => {
    const ref = String(args?.ref || '').trim();
    if (!ref) return { error: '缺少 ref' };
    if (typeof args?.text !== 'string') return { error: 'text 必须是字符串。若要清空字段，请明确传入空字符串。' };
    if (isRealRef(ref)) {
      const real = await realConnected();
      if (!real) return { ok: false, error: '这个 ref 来自真 Edge，但连接已断开；重连后重新 browser_snapshot' };
      try { return await real.typeIntoReal(ref, args.text); }
      catch (e) { return { ok: false, error: String((e && e.message) || e) }; }
    }
    const local = withDesktopTool('browserUse', async (browserUse, a) => {
      const r = await browserUse.typeInto(String(a?.ref || '').trim(), a.text);
      return r.ok ? { ok: true, note: '已输入。提交表单前建议 browser_snapshot 确认填对了' } : r;
    });
    return local(args, {});
  };

  const browserEvaluate = async (args) => {
    const expr = String(args?.expression || '').trim();
    if (!expr) return { error: '缺少 expression' };
    const real = await realConnected();
    // 0.33.0：在页面里执行任意脚本 = 能读这个站点的 cookie / 本地存储 / 页面上的一切，
    // 在用户登录过的真实 Edge 里尤其敏感。与 run_command 同级审批（完全权限模式下自动放行）。
    // 「本会话总是允许」按通道记（真实 Edge / 内置浏览器分开），不按脚本内容记。
    const channel = real ? 'real-edge' : 'embedded';
    if (!preApproved('browser_evaluate', '*') && !permissions?.sessionAllowed?.('browser_evaluate', channel, approvalScope)) {
      const where = real ? '你的真实 Edge（含登录态）' : '内置浏览器';
      const decision = await permissions?.requestApproval?.({ tool: 'browser_evaluate', target: channel, summary: `在${where}的当前页面执行脚本：\n${expr.slice(0, 400)}`, ...approvalScope });
      if (decision !== 'allowed-once' && decision !== 'always-session') return { error: '用户拒绝了在页面里执行脚本' };
    }
    if (real) {
      try { return await real.evaluateReal(expr); }
      catch (e) { return { ok: false, error: String((e && e.message) || e) }; }
    }
    const local = withDesktopTool('browserUse', (browserUse, a) => browserUse.evaluate(String(a?.expression || '').trim()));
    return local(args, {});
  };

  const browserConsole = async () => {
    const real = await realConnected();
    if (real) {
      try { return real.consoleMessagesReal(); }
      catch (e) { return { ok: false, error: String((e && e.message) || e) }; }
    }
    const local = withDesktopTool('browserUse', (browserUse) => browserUse.consoleMessages());
    return local({}, {});
  };

  const browserScreenshot = async () => {
    const real = await realConnected();
    if (real) {
      try {
        const r = await real.screenshotReal();
        if (!r.ok) return r;
        return {
          ok: true, width: r.width, height: r.height, path: (await saveEdgeShot(r)) || undefined,
          note: '这是真 Edge 的页面截图。（不抢前台；不影响用户窗口）',
          __images: [{ mime: r.mime, base64: r.buf.toString('base64'), label: '真 Edge 截图' }]
        };
      } catch (e) { return { ok: false, error: String((e && e.message) || e) }; }
    }
    const local = withDesktopTool('browserUse', async (browserUse) => {
      const r = await browserUse.screenshot();
      if (!r.ok) return r;
      return {
        ok: true, width: r.width, height: r.height, path: (await saveBrowserShot(r)) || undefined,
        note: '这是浏览器页面截图。判断结构对不对优先用 browser_snapshot。',
        __images: [{ mime: r.mime, base64: r.buf.toString('base64'), label: '浏览器截图' }]
      };
    });
    const r = await local({}, {});
    // 离屏引擎不可用（纯 Node / 测试台）：如实报错，不要静默返回 undefined
    return r || { error: '浏览器截图需要 FinalCheck 桌面端（当前环境没有离屏浏览器）' };
  };

  // 0.40：像人一样用浏览器——读全文 / 滚动 / 按键 / 后退 / 看和切标签（真 Edge 已连接时走真 Edge）
  const realOr = (realFn, localFn) => async (args) => {
    const real = await realConnected();
    if (real && typeof real[realFn] === 'function') {
      try { return await real[realFn](args || {}); } catch (e) { return { ok: false, error: String((e && e.message) || e) }; }
    }
    const r = await withDesktopTool('browserUse', (browserUse, a) => localFn(browserUse, a || {}))(args, {});
    return r || { error: '浏览器需要 FinalCheck 桌面端' };
  };
  const browserReadText = realOr('readTextReal', (b, a) => b.readText({ offset: Number(a.offset) || 0, limit: Number(a.limit) || 8000 }));
  const browserScroll = realOr('scrollReal', (b, a) => b.scroll({ direction: a.direction, amount: a.amount, ref: typeof a.ref === 'string' ? a.ref.trim() : '' }));
  const browserPress = async (args) => {
    const key = String(args?.key || '').trim();
    if (!key) return { error: '缺少 key' };
    const real = await realConnected();
    if (real?.pressReal) { try { return await real.pressReal(key); } catch (e) { return { ok: false, error: String((e && e.message) || e) }; } }
    const r = await withDesktopTool('browserUse', (b) => b.pressKey(key))(args, {});
    return r || { error: '浏览器需要 FinalCheck 桌面端' };
  };
  const browserHover = async (args) => {
    const ref = String(args?.ref || '').trim();
    if (!ref) return { error: '缺少 ref' };
    const r = await withDesktopTool('browserUse', (b, a) => b.hover(ref, clickLabelOpts(a)))(args, {});
    return r || { error: '浏览器需要 FinalCheck 桌面端' };
  };
  const browserBack = async (args) => {
    const real = await realConnected();
    if (real?.backReal) { try { return await real.backReal(); } catch (e) { return { ok: false, error: String((e && e.message) || e) }; } }
    const r = await withDesktopTool('browserUse', (b) => b.back())(args, {});
    return r || { error: '浏览器需要 FinalCheck 桌面端' };
  };
  const browserTabs = async (args) => {
    const action = ['list', 'switch', 'close'].includes(args?.action) ? args.action : 'list';
    if (action !== 'list' && !String(args?.id || '').trim()) return { error: 'switch / close 需要 id（先 action:"list" 看标签）' };
    const r = await withDesktopTool('browserUse', (b, a) => b.aiTabs({ action, id: String(a?.id || '').trim() }))(args, {});
    return r || { error: '右栏浏览器需要 FinalCheck 桌面端' };
  };

  const browserClose = withDesktopTool('browserUse', (browserUse) => {
    browserUse.close();
    return { ok: true, note: '浏览器已关闭' };
  });

  // ---- 真 Edge（CDP 随机端口）：连接 / 登录态 / 断开 ----
  // 红线：断开不杀 Edge（人工启动、用户登录过的浏览器要继续活着）。
  const browserConnectReal = async (args) => {
    const real = await loadBrowserReal();
    if (!real) return { error: '真 Edge 通道在当前环境不可用（需要 FinalCheck 桌面端）' };
    // 0.38.5：只要本会话没明确同意过就要一次授权——哪怕真 Edge 已经在后台跑着。
    // 否则「之前连过一次」会让新会话在没同意的情况下使用用户的真实登录态，
    // 而且所有 browser_* 工具都会被那个后台连接劫持（用户报的「看不到内置浏览器」）。
    let sessionMode = '';
    try { sessionMode = choiceStore.get?.() || ''; } catch { /* 按未选择 */ }
    if (String(sessionMode).toLowerCase() === 'no-real') {
      // 本会话拒绝过：不再弹同一张卡（用户最反感的「反复问」就是这么来的）
      return { ok: false, deniedBy: 'user-declined', note: '用户本会话已拒绝接真 Edge，不要再尝试。继续用内置浏览器（长期保留登录）；需要登录的内容请用户在右侧浏览器里登录一次。' };
    }
    if (String(sessionMode).toLowerCase() !== 'real') {
      if (typeof askUser !== 'function') {
        return { ok: false, deniedBy: 'real-edge-needs-consent', error: NO_CHANNEL_REAL_DENY };
      }
      const purpose = Array.isArray(args?.platforms) ? args.platforms.map(String).filter(Boolean).slice(0, 3).join('、') : '';
      const consent = await askRealConsent(purpose);
      if (consent?.error) return { ...consent, note: '没拿到用户对「接真 Edge」的答复，不擅自连接。' };
      if (parseRealConsent(consent?.answer) !== true) {
        try { choiceStore.set?.('no-real'); } catch { /* 记忆写失败不影响本次结果 */ }
        return { ok: false, deniedBy: 'user-declined', note: `用户不同意接真 Edge（回答：${String(consent?.answer || '').slice(0, 120)}）。不要重试；改用内置浏览器 browser_navigate，需要登录的内容请用户在右侧浏览器里登录一次。` };
      }
      try { choiceStore.set?.('real'); } catch { /* 记忆写失败不影响连接 */ }
    }
    try {
      // PLATFORM_PLAYBOOKS 是「平台键 → 判据表」的对象，不是数组：
      // 过滤要按 hasOwnProperty 判，别用 includes（那是数组方法，永远 false，会把所有平台悄悄丢掉）
      const books = real.PLATFORM_PLAYBOOKS || {};
      const platforms = Array.isArray(args?.platforms)
        ? args.platforms.map((p) => String(p).trim()).filter((p) => Object.prototype.hasOwnProperty.call(books, p)).slice(0, 6)
        : [];
      const urls = platforms.map((p) => books[p].home);
      // profile 位置：主进程注入的 userData 目录（绝不碰用户日常 Edge / datacrawler 的 profile）
      const userDataDir = typeof browserUserDataDir === 'function' ? await browserUserDataDir() : '';
      const r = await real.connectReal({
        userDataDir,
        urls,
        start: args?.start !== false
      });
      return {
        ok: true, ...r,
        note: r.started
          ? '已启动隔离 Edge 并在前台打开（首次请在其中人工登录）；后续 CDP 操作不抢前台。'
          : '已连接正在运行的隔离 Edge（未新开窗口）。'
      };
    } catch (e) {
      return { ok: false, error: String((e && e.message) || e) };
    }
  };

  const browserLoginState = async (args) => {
    // 0.38.5：登录态查询只对「本会话已同意接真 Edge」有意义。没同意时它查到的是后台那套
    // 隔离 Edge 的状态，会让模型误以为用户的登录态没了——直接拒绝并指回内置浏览器。
    let sessionMode = '';
    try { sessionMode = choiceStore.get?.() || ''; } catch { /* 按未选择 */ }
    if (String(sessionMode).toLowerCase() !== 'real') {
      return { ok: false, deniedBy: 'builtin-browser-session', error: '当前会话用的是内置浏览器，没有接真 Edge。看登录态/页面内容请直接用 browser_snapshot 或 browser_screenshot。' };
    }
    const real = await loadBrowserReal();
    if (!real) return { error: '真 Edge 通道在当前环境不可用（需要 FinalCheck 桌面端）' };
    const platform = String(args?.platform || '').trim();
    if (!platform) return { error: '缺少 platform' };
    try { return await real.probeLoginState({ platform }); }
    catch (e) { return { ok: false, error: String((e && e.message) || e) }; }
  };

  const disconnectReal = async ({ closeBrowser = false } = {}) => {
    const real = await loadBrowserReal();
    if (!real) return { error: '真 Edge 通道在当前环境不可用（需要 FinalCheck 桌面端）' };
    try {
      return closeBrowser
        ? await real.closeRealEdgeAndReset()
        : await real.disconnectReal();
    } catch (e) {
      return { ok: false, error: String((e && e.message) || e) };
    }
  };

  const browserDisconnectReal = (args) => disconnectReal({ closeBrowser: args?.close_browser === true });

  if (tools && typeof tools === 'object') {
    tools.browser_navigate = browserNavigate;
    tools.browser_snapshot = browserSnapshot;
    tools.browser_click = browserClick;
    tools.browser_type = browserType;
    tools.browser_evaluate = browserEvaluate;
    tools.browser_console = browserConsole;
    tools.browser_screenshot = browserScreenshot;
    tools.browser_read_text = browserReadText;
    tools.browser_scroll = browserScroll;
    tools.browser_press = browserPress;
    tools.browser_hover = browserHover;
    tools.browser_back = browserBack;
    tools.browser_tabs = browserTabs;
    tools.browser_close = browserClose;
    tools.browser_connect_real = browserConnectReal;
    tools.browser_login_state = browserLoginState;
    tools.browser_disconnect_real = browserDisconnectReal;
  }

  return {
    disconnectReal,
    browser_navigate: browserNavigate,
    browser_snapshot: browserSnapshot,
    browser_click: browserClick,
    browser_type: browserType,
    browser_evaluate: browserEvaluate,
    browser_console: browserConsole,
    browser_screenshot: browserScreenshot,
    browser_read_text: browserReadText,
    browser_scroll: browserScroll,
    browser_press: browserPress,
    browser_hover: browserHover,
    browser_back: browserBack,
    browser_tabs: browserTabs,
    browser_close: browserClose,
    browser_connect_real: browserConnectReal,
    browser_login_state: browserLoginState,
    browser_disconnect_real: browserDisconnectReal
  };
}
