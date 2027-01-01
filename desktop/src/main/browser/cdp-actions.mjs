// CDP 可信输入通道与高阶交互操作（click / typeInto / scroll / hover / pressKey / back）
// 从 ../browser-use.mjs 拆出；零环子模块，通过依赖注入访问页面作用域与宿主工具。
import { setImmediate, setTimeout } from 'node:timers/promises';

const KEYS = {
  enter: ['Enter', 'Enter', 13, '\r'], escape: ['Escape', 'Escape', 27], esc: ['Escape', 'Escape', 27], tab: ['Tab', 'Tab', 9],
  backspace: ['Backspace', 'Backspace', 8], delete: ['Delete', 'Delete', 46], space: [' ', 'Space', 32, ' '],
  arrowdown: ['ArrowDown', 'ArrowDown', 40], arrowup: ['ArrowUp', 'ArrowUp', 38], arrowleft: ['ArrowLeft', 'ArrowLeft', 37], arrowright: ['ArrowRight', 'ArrowRight', 39],
  pagedown: ['PageDown', 'PageDown', 34], pageup: ['PageUp', 'PageUp', 33], home: ['Home', 'Home', 36], end: ['End', 'End', 35]
};

const REF_SHAPE = /^e[0-9a-z]+-[0-9a-z]+$/i;
const squash = (value) => String(value ?? '').replace(/\s+/g, ' ').trim();

export function createBrowserActions({
  NO_BROWSER,
  NAVIGATING,
  withTimeout,
  currentScope,
  contentsOf,
  isOpen,
  canAct,
  syncWithUser,
  routeRefToTab,
  runInPage,
  showCursor,
  followNewTab,
  readSnapshot,
  waitSettled,
  withNote,
  dispatchCdpMouse,
  dispatchCdpText,
  markTrusted,
  markUntrusted
}) {
  const trustedChannels = new WeakMap(); // webContents → Promise<debugger|null>

  async function openTrustedChannel(contents) {
    const dbg = contents?.debugger;
    if (!dbg || contents.isDestroyed?.()) return null;
    try {
      if (!dbg.isAttached()) dbg.attach('1.3');
      // 页面不在操作系统焦点上时（FC 的焦点在对话框里），让它仍然认为自己有焦点：
      // 否则 focus/blur、:focus、选区相关逻辑会和真人操作时不一样。
      await withTimeout(dbg.sendCommand('Emulation.setFocusEmulationEnabled', { enabled: true }), 2000, 'CDP 握手');
      dbg.once?.('detach', () => trustedChannels.delete(contents));
      return dbg;
    } catch {
      try { if (dbg.isAttached()) dbg.detach(); } catch { /* 已断开 */ }
      return null;
    }
  }

  function trustedChannel(state) {
    if (!state?.host) return Promise.resolve(null);
    const contents = contentsOf(state);
    if (!contents) return Promise.resolve(null);
    const cached = trustedChannels.get(contents);
    if (cached) return cached;
    const opening = openTrustedChannel(contents);
    trustedChannels.set(contents, opening);
    opening.then((dbg) => { if (!dbg) trustedChannels.delete(contents); });
    return opening;
  }

  async function cdp(dbg, method, params) {
    return withTimeout(dbg.sendCommand(method, params), 5000, method);
  }

  async function trustedClick(dbg, x, y) {
    const at = { x: Math.round(x * 100) / 100, y: Math.round(y * 100) / 100 };
    if (dispatchCdpMouse) {
      await dispatchCdpMouse(cdp, dbg, at);
      return;
    }
    await cdp(dbg, 'Input.dispatchMouseEvent', { type: 'mouseMoved', ...at, button: 'none', buttons: 0 });
    await cdp(dbg, 'Input.dispatchMouseEvent', { type: 'mousePressed', ...at, button: 'left', buttons: 1, clickCount: 1 });
    await cdp(dbg, 'Input.dispatchMouseEvent', { type: 'mouseReleased', ...at, button: 'left', buttons: 0, clickCount: 1 });
  }

  async function trustedDelete(dbg) {
    const key = { key: 'Delete', code: 'Delete', windowsVirtualKeyCode: 46, nativeVirtualKeyCode: 46 };
    await cdp(dbg, 'Input.dispatchKeyEvent', { type: 'rawKeyDown', ...key });
    await cdp(dbg, 'Input.dispatchKeyEvent', { type: 'keyUp', ...key });
  }

  /** ref 不像 ref（#sort、.price-tab、button[type=submit]）→ 当 CSS 选择器换成 ref；返回 { ref } 或错误结果。 */
  async function resolveRef(state, ref) {
    const raw = String(ref || '').trim();
    if (!raw || REF_SHAPE.test(raw)) return { ref: raw };
    const r = await runInPage(state, 'refBySelector', raw);
    if (!r) return { error: { ok: false, error: '页面上下文已变化，请重新调用 browser_snapshot' } };
    return r.ok ? { ref: r.ref } : { error: r };
  }

  async function click(ref, { observe = false, label = '' } = {}) {
    const note = syncWithUser();
    if (!isOpen()) return { ok: false, error: NO_BROWSER };
    const state = currentScope().active;
    const routed = routeRefToTab(state, ref);
    if (!canAct(state)) return { ok: false, error: NAVIGATING };
    const resolved = await resolveRef(state, ref);
    if (resolved.error) return resolved.error;
    ref = resolved.ref;
    const request = state.request;
    const action = ++state.action;
    let result = null;
    // 点之前记下右栏已有的标签：点完多出来一个、且是从 AI 这个标签打开的（window.open / target=_blank），就跟过去
    const host = state.host || null;
    const tabsBefore = new Set(host ? (host.hostInfo()?.tabs || []).map((t) => String(t.id)) : []);
    const dbg = await trustedChannel(state);
    if (dbg) {
      const generation = state.generation;
      const prepared = await runInPage(state, 'prepareClick', String(ref || ''));
      if (!prepared) return { ok: false, error: '页面上下文已变化，请重新调用 browser_snapshot' };
      if (!prepared.ok) return prepared;
      if (state !== currentScope().active || state.request !== request || state.generation !== generation) {
        return { ok: false, error: NAVIGATING };
      }
      await showCursor(state, 'cursor', prepared.x, prepared.y, label || ('点「' + String(prepared.text || '').replace(/\s+/g, ' ').trim().slice(0, 24) + '」'), 'click');
      try {
        await trustedClick(dbg, prepared.x, prepared.y);
        result = markTrusted ? markTrusted({ ok: true, tag: prepared.tag, text: prepared.text }) : { ok: true, tag: prepared.tag, text: prepared.text, trusted: true };
      } catch {
        result = null; // 通道中途失效：下面按旧方式再点一次（页面里会重新校验）
      }
    }
    if (!result) {
      result = await runInPage(state, 'click', String(ref || ''));
      if (result?.ok) (markUntrusted ? markUntrusted(result) : (result.trusted = false));
    }
    if (!result) return { ok: false, error: '页面上下文已变化，请重新调用 browser_snapshot' };
    if (result.ok && host) {
      const opened = await followNewTab(state, host, tabsBefore);
      if (opened) {
        result.newTab = opened;
        // 像人一样：点开就看到了——新页面的正文直接附上（省一次 browser_read_text 往返）
        const page = await runInPage(state, 'readText', { limit: 3000 }).catch(() => null);
        if (page?.ok) {
          result.page = { title: page.title, text: page.text, total: page.total, ...(page.more ? { more: true, nextOffset: page.nextOffset } : {}) };
        }
        result.note = `点击打开了新标签页「${opened.title || opened.url}」，已切换过去；正文前 3000 字已附在 page.text${page?.more ? '，更多用 browser_read_text 接着读' : ''}。要点原来那页上的其他项，直接用那页的 ref 点，会自动切回去。`;
      }
    }
    if (note || routed) result.followed = [note, routed].filter(Boolean).join(' ');
    if (result.ok && observe) {
      // Let Chromium begin any navigation triggered by the click before sampling.
      await setImmediate();
      const observation = await readSnapshot(state);
      if (observation.ok) observation.note = '这是点击后的即时页面状态。若结果仍在加载，可再获取页面结构。';
      result.snapshot = state.request === request && state.action === action
        ? observation : { ok: false, error: '页面已有后续操作，请调用 browser_snapshot 获取当前页面' };
    }
    return result;
  }

  async function typeInto(ref, text) {
    syncWithUser();
    if (!isOpen()) return { ok: false, error: NO_BROWSER };
    const state = currentScope().active;
    routeRefToTab(state, ref);
    if (!canAct(state)) return { ok: false, error: NAVIGATING };
    const resolved = await resolveRef(state, ref);
    if (resolved.error) return resolved.error;
    state.action++;
    const target = String(resolved.ref || '');
    const value = String(text);
    await showCursor(state, 'cursorAtRef', target, '输入「' + value.slice(0, 20) + (value.length > 20 ? '…' : '') + '」');
    const dbg = await trustedChannel(state);
    if (dbg) {
      const { request, generation } = state;
      const prepared = await runInPage(state, 'prepareType', target, value);
      if (!prepared) return { ok: false, error: '页面上下文已变化，请重新调用 browser_snapshot' };
      if (!prepared.ok) return prepared;
      if (state !== currentScope().active || state.request !== request || state.generation !== generation) {
        return { ok: false, error: NAVIGATING };
      }
      let sent = false;
      try {
        if (value) await (dispatchCdpText ? dispatchCdpText(cdp, dbg, value) : cdp(dbg, 'Input.insertText', { text: value }));
        else await trustedDelete(dbg);
        sent = true;
      } catch { /* 通道失效：走下面的兜底 */ }
      if (sent) {
        const after = await runInPage(state, 'readValue', target);
        const got = String(after?.value ?? '');
        // 输入框要求完全一致；富文本编辑器可能自己加换行/占位，包含目标文字即可
        const landed = after?.ok && (prepared.editable
          ? (value ? squash(got).includes(squash(value)) : squash(got) === '')
          : got === value);
        if (landed) return { ok: true, value: got.slice(0, 40), trusted: true };
        // 真实输入没落到预期值（页面拦截/改写了输入，或控件不支持全选）：
        // 富文本编辑器不能再用脚本覆盖（会破坏它的内部内容），如实返回；普通输入框按旧方式补一次。
        if (prepared.editable) {
          return { ok: false, error: `已发送真实输入，但编辑区内容和预期不一致（现在是：${JSON.stringify(got.slice(0, 60))}）。请 browser_snapshot 查看后再决定。`, trusted: true };
        }
      }
    }
    const fallback = await runInPage(state, 'typeInto', target, value);
    if (!fallback) return { ok: false, error: '页面上下文已变化，请重新调用 browser_snapshot' };
    if (fallback.ok) fallback.trusted = false;
    return fallback;
  }

  /** 0.40：像人一样滚动（真实滚轮事件，页面里的滚动区也能滚）；传 ref 就把那个元素滚到中间。 */
  async function scroll({ direction = 'down', amount = 1, ref = '' } = {}) {
    const note = syncWithUser();
    if (!isOpen()) return { ok: false, error: NO_BROWSER };
    const state = currentScope().active;
    if (!canAct(state)) return { ok: false, error: NAVIGATING };
    if (ref) {
      const resolved = await resolveRef(state, ref);
      if (resolved.error) return resolved.error;
      const r = await runInPage(state, 'scrollToRef', String(resolved.ref));
      if (!r?.ok) return r || { ok: false, error: '页面上下文已变化，请重新调用 browser_snapshot' };
      await showCursor(state, 'cursor', r.x, r.y, '滚到「' + String(r.text || '').replace(/\s+/g, ' ').trim().slice(0, 20) + '」');
      return withNote({ ok: true, scrolledTo: String(ref) }, note);
    }
    const vp = await runInPage(state, 'viewport');
    if (!vp?.ok) return { ok: false, error: '页面上下文已变化' };
    const steps = Math.max(1, Math.min(10, Math.floor(Number(amount)) || 1));
    const sign = /up|上/.test(String(direction)) ? -1 : 1;
    const dy = sign * Math.round(vp.height * 0.85) * steps;
    const x = Math.round(vp.width / 2);
    const y = Math.round(vp.height / 2);
    await showCursor(state, 'cursor', x, y, sign > 0 ? '向下滚动' : '向上滚动');
    const dbg = await trustedChannel(state);
    let sent = false;
    if (dbg) {
      try { await cdp(dbg, 'Input.dispatchMouseEvent', { type: 'mouseWheel', x, y, deltaX: 0, deltaY: dy }); sent = true; } catch { /* 走兜底 */ }
    }
    if (!sent) await runInPage(state, 'scrollFallback', dy);
    await setTimeout(160);
    const after = await runInPage(state, 'viewport');
    const moved = after?.ok ? after.scrollY !== vp.scrollY : true;
    return withNote({
      ok: true, scrollY: after?.scrollY, maxY: after?.maxY,
      ...(after?.ok && after.scrollY >= after.maxY ? { atBottom: true } : {}),
      ...(!moved ? { note: '整页没有滚动：可能已经到头，或内容在页面里的某个滚动区里（滚轮已发给页面中间那块）。用 browser_read_text 可以直接读全文，不必一屏屏滚。' } : {})
    }, note);
  }

  /** 0.40.1：把鼠标停在元素上（真实 mouseMoved），给「移上去才展开」的下拉菜单用；之后快照拿菜单项 ref 再点。 */
  async function hover(ref, { label = '' } = {}) {
    const note = syncWithUser();
    if (!isOpen()) return { ok: false, error: NO_BROWSER };
    const state = currentScope().active;
    const routed = routeRefToTab(state, ref);
    if (!canAct(state)) return { ok: false, error: NAVIGATING };
    const resolved = await resolveRef(state, ref);
    if (resolved.error) return resolved.error;
    ref = resolved.ref;
    const dbg = await trustedChannel(state);
    if (!dbg) return { ok: false, error: '这个页面拿不到真实鼠标通道，试试 browser_click 直接点' };
    const prepared = await runInPage(state, 'prepareClick', String(ref || ''));
    if (!prepared) return { ok: false, error: '页面上下文已变化，请重新调用 browser_snapshot' };
    if (!prepared.ok) return prepared;
    await showCursor(state, 'cursor', prepared.x, prepared.y, label || ('指向「' + squash(prepared.text).slice(0, 24) + '」'));
    try {
      await cdp(dbg, 'Input.dispatchMouseEvent', { type: 'mouseMoved', x: prepared.x, y: prepared.y, button: 'none', buttons: 0 });
    } catch (e) { return { ok: false, error: String(e?.message || e) }; }
    await setTimeout(350);
    const observation = await readSnapshot(state, { maxNodes: 160 }).catch(() => null);
    return withNote({ ok: true, x: Math.round(prepared.x), y: Math.round(prepared.y), ...(observation?.ok ? { snapshot: observation } : {}),
      note: '鼠标已停在这里；展开的菜单项在 snapshot 里，直接用它们的 ref 点（鼠标停着菜单不会收起）。', ...(routed ? { followed: routed } : {}) }, note);
  }

  /** 0.40：按一个键（回车提交、Esc 关弹窗、Tab 换焦点、方向键选下拉项…），发真实键盘事件。 */
  async function pressKey(key) {
    const note = syncWithUser();
    if (!isOpen()) return { ok: false, error: NO_BROWSER };
    const state = currentScope().active;
    if (!canAct(state)) return { ok: false, error: NAVIGATING };
    const k = KEYS[String(key || '').toLowerCase().replace(/[\s_-]/g, '')];
    if (!k) return { ok: false, error: `不支持的按键：${key}。可用：${Object.keys(KEYS).join(' / ')}` };
    const dbg = await trustedChannel(state);
    if (!dbg) return { ok: false, error: '当前页面拿不到真实键盘通道' };
    const [name, code, vk, text] = k;
    const tabsBefore = new Set(state.host ? (state.host.hostInfo()?.tabs || []).map((t) => String(t.id)) : []);
    try {
      await cdp(dbg, 'Input.dispatchKeyEvent', { type: text ? 'keyDown' : 'rawKeyDown', key: name, code, windowsVirtualKeyCode: vk, nativeVirtualKeyCode: vk, ...(text ? { text, unmodifiedText: text } : {}) });
      await cdp(dbg, 'Input.dispatchKeyEvent', { type: 'keyUp', key: name, code, windowsVirtualKeyCode: vk, nativeVirtualKeyCode: vk });
    } catch (e) { return { ok: false, error: String(e?.message || e) }; }
    await waitSettled(state, 1500);
    const opened = state.host ? await followNewTab(state, state.host, tabsBefore) : null;
    const contents = contentsOf(state);
    return withNote({ ok: true, key: name, url: contents?.getURL(), title: contents?.getTitle(), ...(opened ? { newTab: opened } : {}) }, note);
  }

  /** 0.40：后退到上一页（像点浏览器的 ←）。 */
  async function back() {
    const note = syncWithUser();
    if (!isOpen()) return { ok: false, error: NO_BROWSER };
    const state = currentScope().active;
    const contents = contentsOf(state);
    const hist = contents?.navigationHistory;
    const can = hist?.canGoBack ? hist.canGoBack() : contents?.canGoBack?.();
    if (!can) return withNote({ ok: false, error: '这个标签没有上一页了' }, note);
    state.request++;
    if (hist?.goBack) hist.goBack(); else contents.goBack();
    await setTimeout(150);
    await waitSettled(state, 3000);
    return withNote({ ok: true, url: contents.getURL(), title: contents.getTitle() }, note);
  }

  return { click, typeInto, scroll, hover, pressKey, back };
}
