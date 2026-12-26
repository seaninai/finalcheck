// 浏览器模式决策 + 真 Edge 授权闸（0.31.1 起，0.38.4 改为「默认内置浏览器」）。
//
// 0.31.1 的历史：用户只说「打开浏览器，我要登录我的小红书」，模型自己挑了 CDP 真 Edge，
// 中途还调 computer_request_access + computer_screenshot + CU focus 给那个窗口聚焦，绕了 5 步。
// 当时的修法是「涉及浏览器先 ask_user 三选一」。
//
// 0.38.4 用户反馈：每次都要问「用哪个浏览器」，反复弹卡。现在默认内置浏览器 + 长期保留 Cookie：
// 登录一次一直有效，不再提问；真 Edge 只在用户明确要求时走，并且拒绝过就本会话不再问。
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  REAL_DECLINED, decideBrowserChoice,
  parseRealConsent, buildRealConsentPrompt, choiceNote, realEdgeRedirect, NO_CHANNEL_REAL_DENY
} from '../desktop/src/main/browser-choice.mjs';
import { setLanguage, hasTranslation, t } from '../desktop/src/renderer/i18n/core.mjs';
import { createAgentTools } from '../desktop/src/main/agent-tools.mjs';
import { AGENT_TOOLS_SCHEMA } from '../desktop/src/main/agent-service.mjs';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const toolsSrc = readFileSync(path.join(repoRoot, 'desktop/src/main/agent-tools.mjs'), 'utf8');
const promptSrc = readFileSync(path.join(repoRoot, 'desktop/src/main/agent-service.mjs'), 'utf8');
const skillSrc = readFileSync(path.join(repoRoot, 'desktop/skills/browser-use/SKILL.md'), 'utf8');
const settingsSrc = readFileSync(path.join(repoRoot, 'desktop/src/renderer/pages/SettingsPage.jsx'), 'utf8');
const appSrc = readFileSync(path.join(repoRoot, 'desktop/src/renderer/App.jsx'), 'utf8')
  + readFileSync(path.join(repoRoot, 'desktop/src/renderer/components/ChatStatusBanners.jsx'), 'utf8');

const CJK = /[\u3400-\u9fff]/;
process.on('exit', () => setLanguage('zh'));

/* ---------------- 决策：默认内置浏览器 + 长期保留，永远不提问 ---------------- */

test('browser-choice: 决策顺序 = 显式 > 会话态度 > 设置已选 > 默认长期保留；没有 ask 分支', () => {
  // ① 显式指定：照做
  assert.deepEqual(decideBrowserChoice({ explicitMode: 'real', realAvailable: true }),
    { mode: 'real', reason: 'explicit-real' });
  assert.deepEqual(decideBrowserChoice({ explicitMode: 'oneshot' }),
    { mode: 'oneshot', reason: 'explicit-mode' });
  assert.deepEqual(decideBrowserChoice({ explicitMode: 'persistent' }),
    { mode: 'persistent', reason: 'explicit-mode' });
  assert.deepEqual(decideBrowserChoice({ explicitMode: 'local' }),
    { mode: '', reason: 'explicit-local' });
  // 真 Edge 通道不可用：保持 real，让调用方报错而不是静默改路
  assert.deepEqual(decideBrowserChoice({ explicitMode: 'real', realAvailable: false }),
    { mode: 'real', reason: 'explicit-real-unavailable' });
  // ② 本会话态度
  assert.deepEqual(decideBrowserChoice({ sessionMode: 'persistent' }), { mode: 'persistent', reason: 'session' });
  assert.deepEqual(decideBrowserChoice({ sessionMode: REAL_DECLINED }), { mode: '', reason: 'session-declined-real' });
  // ③ 设置页已选
  assert.deepEqual(decideBrowserChoice({ configChosen: true }), { mode: '', reason: 'config' });
  // ④ 没有选择：默认内置浏览器 + 长期保留，绝不提问
  const d = decideBrowserChoice({});
  assert.deepEqual(d, { mode: 'persistent', reason: 'default-persistent' });
  assert.equal('ask' in d, false, '决策结果不再有 ask 字段——浏览器模式不再提问');
});

/* ---------------- 真 Edge 同意解析 ---------------- */

test('browser-choice: 真 Edge 同意解析（同意/拒绝/判不出来三态）', () => {
  assert.equal(parseRealConsent('接我自己的 Edge'), true);
  assert.equal(parseRealConsent('1'), true);
  assert.equal(parseRealConsent('同意'), true);
  assert.equal(parseRealConsent('不用，用内置浏览器'), false, '「不用」优先于「用」');
  assert.equal(parseRealConsent('不用，走离屏浏览器'), false, '旧文案仍然认');
  assert.equal(parseRealConsent('2'), false);
  assert.equal(parseRealConsent('拒绝'), false);
  assert.equal(parseRealConsent(''), null);
  assert.equal(parseRealConsent('再看看'), null);
});

test('browser-choice: 附注按模式说明「这次为什么跑这个模式」，真 Edge 强调不抢前台', () => {
  const real = choiceNote('real', { asked: true });
  assert.match(real, /browser_screenshot/, '真 Edge 要指明看页面用什么');
  assert.match(real, /不.*抢前台/, '必须说明 CDP 不抢前台');
  assert.match(real, /用户已确认/, '要带「用户已确认」的出处');
  assert.match(choiceNote('persistent'), /磁盘/);
  assert.match(choiceNote('persistent'), /内置浏览器/);
  assert.match(choiceNote('oneshot'), /不写磁盘/);
  assert.equal(choiceNote(''), '');
});

/* ---------------- 混用闸：真 Edge 已连接时不许 computer_* ---------------- */

test('browser-choice: 混用闸只拦「我们自己启动的那套隔离 Edge」', () => {
  // 命中：浏览器进程 + pid 与我们的一致
  for (const proc of ['msedge', 'msedge.exe', 'chrome', 'MSEDGE']) {
    const v = realEdgeRedirect({ foreground: { process: proc, pid: 4242 }, realPid: 4242, realConnected: true });
    assert.ok(v, `${proc} 且 pid 一致时必须拦`);
    assert.equal(v.deniedBy, 'real-edge-redirect');
    assert.equal(v.hint, 'use-browser-tools', '要给模型明确替代路');
    assert.match(v.error, /browser_screenshot/);
    assert.match(v.error, /computer_request_access/);
  }
  // 不命中：不是浏览器进程（用户在 Word 里打字不该被拦）
  assert.equal(realEdgeRedirect({ foreground: { process: 'WINWORD', pid: 4242 }, realPid: 4242, realConnected: true }), null);
  // 不命中：浏览器进程但 pid 是用户日常 Edge（不是我们启动的）
  assert.equal(realEdgeRedirect({ foreground: { process: 'msedge', pid: 999 }, realPid: 4242, realConnected: true }), null);
  // 不命中：没连真 Edge / pid 未知（拦不住也不能误伤）
  assert.equal(realEdgeRedirect({ foreground: { process: 'msedge', pid: 4242 }, realPid: 0, realConnected: true }), null);
  assert.equal(realEdgeRedirect({ foreground: { process: 'msedge', pid: 4242 }, realPid: 4242, realConnected: false }), null);
  assert.equal(realEdgeRedirect({ foreground: null, realPid: 4242, realConnected: true }), null);
});

test('工具层: 真 Edge 已连接且前台就是那套 Edge 时，computer_screenshot / action / sequence / request_access 全部改路', async () => {
  const calls = [];
  const tools = createAgentTools({
    repoRoot,
    getDesktopToolsAsync: async () => ({
      computerUse: {
        async foregroundContext() { return { ok: true, hwnd: 11, pid: 4242, process: 'msedge', title: 'Edge' }; },
        async captureScreen() { calls.push('captureScreen'); return { ok: true, canAct: true, screenshotId: 's1', mime: 'image/png', buf: Buffer.from('x') }; },
        grantApps(apps) { calls.push(['grant', apps]); return apps; },
        async performAction() { calls.push('performAction'); return { ok: true }; }
      },
      browserUse: { async navigate() { calls.push('navigate'); return { ok: true }; } }
    }),
    getBrowserRealAsync: async () => ({
      realIsConnected: () => true,
      realInfo: () => ({ connected: true, port: 9224, profile: 'C:/ud/edge-profile', pages: 1, pid: 4242 })
    })
  });
  for (const name of ['computer_screenshot', 'computer_request_access', 'computer_action', 'computer_sequence']) {
    const args = name === 'computer_request_access' ? { apps: ['msedge'] }
      : name === 'computer_action' ? { action: 'left_click', screenshot_id: 's1', x: 10, y: 10 }
        : name === 'computer_sequence' ? { screenshot_id: 's1', steps: [{ action: 'left_click', x: 1, y: 1 }] }
          : {};
    const r = await tools[name](args, {});
    assert.equal(r.ok, false, `${name} 必须拒绝`);
    assert.equal(r.deniedBy, 'real-edge-redirect', `${name} 拒绝理由必须是混用闸`);
    assert.match(r.error, /browser_/, `${name} 的错误要指向 browser_* 工具`);
  }
  assert.deepEqual(calls, [], '被拦的调用不能真的碰桌面（不能截图、不能派发动作、不能授权）');
});

test('工具层: 前台不是那套 Edge（用户在用别的应用）时 CU 照常可用', async () => {
  const calls = [];
  const tools = createAgentTools({
    repoRoot,
    getDesktopToolsAsync: async () => ({
      computerUse: {
        async foregroundContext() { return { ok: true, hwnd: 21, pid: 777, process: 'WINWORD', title: '文档1' }; },
        async captureScreen() { calls.push('captureScreen'); return { ok: true, canAct: false, mime: 'image/png', buf: Buffer.from('x'), foreground: { process: 'WINWORD' } }; }
      },
      browserUse: {}
    }),
    getBrowserRealAsync: async () => ({ realIsConnected: () => true, realInfo: () => ({ pid: 4242 }) })
  });
  const r = await tools.computer_screenshot({}, {});
  assert.equal(r.ok, true, 'Word 在当前台时不能因为真 Edge 连过就把 CU 全禁掉');
  assert.deepEqual(calls, ['captureScreen']);
});

/* ---------------- 工具层行为：默认不提问，真 Edge 拒绝后不再问 ---------------- */

function navTools({ askUser, browserUse, real, choice, sessionPolicy }) {
  return createAgentTools({
    repoRoot,
    askUser,
    getDesktopToolsAsync: async () => ({ browserUse, computerUse: {} }),
    getBrowserRealAsync: async () => real || null,
    browserSessionPolicy: async () => sessionPolicy || null,
    browserChoice: choice
  });
}

test('工具层: 首次导航不再问「用哪个浏览器」，默认按长期保留（persist partition）跑', async () => {
  const asked = [];
  const navCalls = [];
  const tools = navTools({
    askUser: async (arg) => { asked.push(arg); return { answer: '随便' }; },
    browserUse: { async navigate(url, o) { navCalls.push({ url, ...o }); return { ok: true, url, title: 'T' }; } },
    real: { realIsConnected: () => false, PLATFORM_PLAYBOOKS: {} }
  });
  const r = await tools.browser_navigate({ url: 'https://a.test/' });
  assert.equal(r.ok, true);
  assert.equal(asked.length, 0, '默认内置浏览器，绝不弹模式卡');
  assert.equal(navCalls.length, 1);
  assert.equal(navCalls[0].policy.mode, 'persistent');
  assert.equal(navCalls[0].policy.partition, 'persist:fc-browser-use', '默认要写盘：登录一次一直有效');
});

test('工具层: 用户明确说无痕 → mode:"oneshot" 走内存 partition，不问', async () => {
  const asked = [];
  const navCalls = [];
  const tools = navTools({
    askUser: async (a) => { asked.push(a); return { answer: '' }; },
    browserUse: { async navigate(url, o) { navCalls.push({ url, ...o }); return { ok: true, url }; } },
    real: { realIsConnected: () => false, PLATFORM_PLAYBOOKS: {} }
  });
  const r = await tools.browser_navigate({ url: 'https://a.test/', mode: 'oneshot' });
  assert.equal(r.ok, true);
  assert.equal(asked.length, 0, '用户已经说了，不能再问');
  assert.equal(navCalls[0].policy.partition, 'fc-browser-use');
  assert.equal(navCalls[0].policy.persistent, false);
});

test('工具层: 用户拒绝接真 Edge → 退回内置浏览器（长期保留），且本会话不再问第二次', async () => {
  const asked = [];
  const navCalls = [];
  const memory = new Map();
  const tools = navTools({
    askUser: async (arg) => { asked.push(arg.question); return { answer: '不用，用内置浏览器' }; },
    browserUse: { async navigate(url, o) { navCalls.push({ url, ...o }); return { ok: true, url }; } },
    real: { realIsConnected: () => false, PLATFORM_PLAYBOOKS: {} },
    sessionPolicy: { mode: 'persistent', chosen: false, persistent: true, partition: 'persist:fc-browser-use' },
    choice: { get: () => memory.get('s1') || '', set: (m) => memory.set('s1', m) }
  });
  const r = await tools.browser_navigate({ url: 'https://i.chaoxing.com/', mode: 'real' });
  assert.equal(r.ok, true);
  assert.equal(asked.length, 1, '用户明确要真 Edge 时问一次授权');
  assert.equal(memory.get('s1'), 'no-real', '拒绝要记住');
  assert.equal(navCalls[0].policy.partition, 'persist:fc-browser-use', '退回的是内置浏览器（长期保留），不是无痕');
  assert.match(r.note, /内置浏览器/);
  // 用户又改口/模型又尝试：不再弹同一张卡
  await tools.browser_navigate({ url: 'https://i.chaoxing.com/a', mode: 'real' });
  assert.equal(asked.length, 1, '本会话拒绝过就不再问（这是「反复问」的根因之一）');
  assert.equal(navCalls.length, 2, '两次导航都真的执行了');
});

test('工具层: 用户同意接真 Edge → 连接并导航，本会话第二次不再问', async () => {
  const asked = [];
  const realCalls = [];
  const memory = new Map();
  const tools = navTools({
    askUser: async (arg) => { asked.push(arg.question); return { answer: '接我自己的 Edge' }; },
    browserUse: { async navigate() { throw new Error('不该走内置浏览器'); } },
    real: {
      realIsConnected: () => false,
      PLATFORM_PLAYBOOKS: {},
      async connectReal(o) { realCalls.push(['connect', o]); return { ok: true, started: true, port: 9224, pid: 4242 }; },
      async navigateReal(url, o) { realCalls.push(['navigate', url, o]); return { ok: true, url, title: 'XHS' }; }
    },
    choice: { get: () => memory.get('s1') || '', set: (m) => memory.set('s1', m) }
  });
  const r = await tools.browser_navigate({ url: 'https://www.xiaohongshu.com/explore', mode: 'real' });
  assert.equal(r.ok, true);
  assert.equal(asked.length, 1, '第一次要授权');
  assert.equal(memory.get('s1'), 'real', '同意也要记住');
  assert.deepEqual(realCalls.map((c) => c[0]), ['connect', 'navigate']);
  assert.match(r.note, /真 Edge/);
  assert.match(r.note, /不.*抢前台/);
  await tools.browser_navigate({ url: 'https://www.xiaohongshu.com/x', mode: 'real' });
  assert.equal(asked.length, 1, '同一会话同意过一次就不再问');
});

test('工具层: 真 Edge 还连着，但本会话没同意过 → snapshot/click 仍走内置浏览器', async () => {
  const localCalls = [];
  const realCalls = [];
  const tools = createAgentTools({
    repoRoot,
    getDesktopToolsAsync: async () => ({
      browserUse: {
        async snapshot() { localCalls.push('snapshot'); return { ok: true, tree: 'builtin' }; },
        async click() { localCalls.push('click'); return { ok: true }; }
      },
      computerUse: {}
    }),
    getBrowserRealAsync: async () => ({
      realIsConnected: () => true,
      async snapshotReal() { realCalls.push('snapshot'); return { ok: true, tree: 'real' }; },
      async clickReal() { realCalls.push('click'); return { ok: true }; }
    }),
    browserChoice: { get: () => '', set: () => {} }
  });
  const snap = await tools.browser_snapshot({});
  assert.equal(snap.tree, 'builtin', '没同意过真 Edge 的会话不能被全局连接劫持');
  await tools.browser_click({ ref: 'e1' });
  assert.deepEqual(realCalls, [], '一次都不许去真 Edge');
  assert.deepEqual(localCalls, ['snapshot', 'click']);
});

test('工具层: 本会话同意过真 Edge → 走真 Edge；改口要内置后 snapshot 回到内置', async () => {
  const memory = new Map([['s1', 'real']]);
  const localCalls = [];
  const realCalls = [];
  const tools = createAgentTools({
    repoRoot,
    getDesktopToolsAsync: async () => ({
      browserUse: {
        async snapshot() { localCalls.push('snapshot'); return { ok: true, tree: 'builtin' }; },
        async navigate(url) { return { ok: true, url }; }
      },
      computerUse: {}
    }),
    getBrowserRealAsync: async () => ({
      realIsConnected: () => true,
      async snapshotReal() { realCalls.push('snapshot'); return { ok: true, tree: 'real' }; }
    }),
    browserChoice: { get: () => memory.get('s1') || '', set: (m) => memory.set('s1', m) }
  });
  assert.equal((await tools.browser_snapshot({})).tree, 'real', '同意过的会话照常走真 Edge');
  // 用户改口要内置：navigate 带 mode:oneshot → 清掉本会话的 real，再 snapshot 必须回内置
  await tools.browser_navigate({ url: 'https://a.test/', mode: 'oneshot' });
  assert.equal(memory.get('s1'), '');
  assert.equal((await tools.browser_snapshot({})).tree, 'builtin');
  assert.deepEqual(localCalls, ['snapshot']);
});

test('工具层: 没同意真 Edge 的会话不能查真 Edge 登录态（防止误判「你没登录」）', async () => {
  let probed = 0;
  const tools = createAgentTools({
    repoRoot,
    getDesktopToolsAsync: async () => ({ browserUse: {}, computerUse: {} }),
    getBrowserRealAsync: async () => ({
      realIsConnected: () => true,
      async probeLoginState() { probed++; return { state: 'signed-out' }; }
    }),
    browserChoice: { get: () => '', set: () => {} }
  });
  const r = await tools.browser_login_state({ platform: 'xiaohongshu' });
  assert.equal(r.ok, false);
  assert.equal(r.deniedBy, 'builtin-browser-session');
  assert.equal(probed, 0, '没同意过就不能去后台那套 Edge 里查');
});

test('工具层: 真 Edge 已经在跑，新会话要连也必须先问一次（不能白嫖旧连接）', async () => {
  const asked = [];
  let connects = 0;
  const memory = new Map();
  const tools = createAgentTools({
    repoRoot,
    askUser: async (a) => { asked.push(a.question); return { answer: '不用，用内置浏览器' }; },
    getDesktopToolsAsync: async () => ({ browserUse: {}, computerUse: {} }),
    getBrowserRealAsync: async () => ({
      realIsConnected: () => true, // 后台已经连着
      async connectReal() { connects++; return { ok: true }; }
    }),
    browserChoice: { get: () => memory.get('s1') || '', set: (m) => memory.set('s1', m) }
  });
  const r = await tools.browser_connect_real({ platforms: ['github'] });
  assert.equal(r.deniedBy, 'user-declined');
  assert.equal(asked.length, 1, '已经在跑也要先问');
  assert.equal(connects, 0, '拒绝后不许用那个后台连接');
  assert.equal(memory.get('s1'), 'no-real');
});

test('工具层: 没有提问通道（子代理/测试台）不问、也不擅自接真 Edge', async () => {
  const navCalls = [];
  const tools = navTools({
    askUser: null,
    browserUse: { async navigate(url, o) { navCalls.push(o); return { ok: true, url }; } },
    real: { realIsConnected: () => false, PLATFORM_PLAYBOOKS: {} }
  });
  const r = await tools.browser_navigate({ url: 'https://a.test/', mode: 'real' });
  assert.equal(r.ok, false);
  assert.equal(r.deniedBy, 'real-edge-needs-consent');
  assert.ok(r.error.includes(NO_CHANNEL_REAL_DENY));
  assert.equal(navCalls.length, 0, '拒绝时不能偷偷跑内置浏览器（会让模型以为在用真登录态）');
});

test('工具层: browser_connect_real 拒绝后记住，第二次不再弹卡', async () => {
  const asked = [];
  let connectCalled = false;
  const memory = new Map();
  const tools = createAgentTools({
    repoRoot,
    askUser: async (a) => { asked.push(a.question); return { answer: '不用，用内置浏览器' }; },
    getDesktopToolsAsync: async () => ({ browserUse: {}, computerUse: {} }),
    getBrowserRealAsync: async () => ({
      realIsConnected: () => false,
      PLATFORM_PLAYBOOKS: { github: { home: 'https://github.com' } },
      async connectReal() { connectCalled = true; return { ok: true }; }
    }),
    browserChoice: { get: () => memory.get('k') || '', set: (m) => memory.set('k', m) }
  });
  const r = await tools.browser_connect_real({ platforms: ['github'] });
  assert.equal(r.ok, false);
  assert.equal(r.deniedBy, 'user-declined');
  assert.equal(connectCalled, false, '用户拒绝后绝不能真的连');
  assert.equal(memory.get('k'), 'no-real', '拒绝要记住');
  assert.match(r.note, /不要重试/, '要明确让模型不要反复弹');
  const r2 = await tools.browser_connect_real({ platforms: ['github'] });
  assert.equal(r2.deniedBy, 'user-declined');
  assert.equal(asked.length, 1, '本会话不再弹同一张卡');
});

/* ---------------- schema / 提示 / 技能文件契约 ---------------- */

test('schema: browser_navigate 描述默认内置浏览器 + 长期保留，不再要求 ask_user', () => {
  const nav = AGENT_TOOLS_SCHEMA.find((x) => x.function.name === 'browser_navigate').function;
  assert.deepEqual(nav.parameters.properties.mode.enum, ['local', 'persistent', 'oneshot', 'real']);
  assert.match(nav.description, /默认用内置浏览器/);
  assert.match(nav.description, /长期保留登录/);
  assert.match(nav.description, /不要问用户「用哪个浏览器」/);
  assert.equal(/第一步先 ask_user/.test(nav.description), false, '三选一卡片必须彻底移除');
  assert.match(nav.description, /不要用 computer_\* 去拍或聚焦浏览器窗口/, '混用禁令');
  assert.match(nav.description, /扫码登录是用户自己的动作，不要代劳/);
  assert.ok(!/const AUTOMATION_GUIDANCE/.test(promptSrc), '系统提示词里没有自动化细则常量');
});

test('schema: browser_connect_real 只在用户明确要求时用', () => {
  const c = AGENT_TOOLS_SCHEMA.find((x) => x.function.name === 'browser_connect_real').function;
  assert.match(c.description, /只有用户明确要求/);
  assert.match(c.description, /默认用内置浏览器/);
});

test('技能文件: 默认内置浏览器 + 长期保留；真 Edge 只在用户明确要求时', () => {
  assert.match(skillSrc, /## 默认：内置浏览器 \+ 长期保留登录（0\.38\.4 起）/);
  assert.match(skillSrc, /\*\*不要问用户「用哪个浏览器」。\*\*/);
  assert.match(skillSrc, /只有用户明确要求「用我自己的 Edge \/ 真实登录态」时才走模式③/);
  assert.match(skillSrc, /用户拒绝过接真 Edge 后，\*\*本会话不要再问\*\*/);
  assert.match(skillSrc, /绝不要用 `computer_\*` 操作这个 Edge 窗口/);
  assert.match(skillSrc, /扫码是他自己的动作，不要代劳/, '登录必须用户自己扫');
  assert.equal(/先问用户三选一/.test(skillSrc), false, '旧的「先问三选一」硬规则必须消失');
});

test('源码钉: 三选一卡片与解析函数已删除，不再有第二处提问路径', () => {
  assert.equal(/buildChoicePrompt|parseBrowserChoice|choiceOptions/.test(toolsSrc), false, '工具层不再引用卡片');
  const question = /AI 要打开网页/;
  assert.equal(question.test(toolsSrc), false, '不再生成「用哪种浏览器」提问');
  // 默认写盘：会话策略必须默认持久
  assert.match(readFileSync(path.join(repoRoot, 'desktop/src/main/browser-session.mjs'), 'utf8'),
    /const mode = raw === 'oneshot' \? 'oneshot' : 'persistent';/);
});

test('设置页与提示条: 默认长期保留、可切一次性、可清空数据', () => {
  assert.match(settingsSrc, /label: '长期保留（默认）'/);
  assert.match(settingsSrc, /label: '一次性（无痕）'/);
  assert.equal(/每次问我/.test(settingsSrc), false, '「每次问我」选项必须移除');
  assert.match(settingsSrc, /t\('清空浏览器数据'\)/);
  assert.match(appSrc, /网页操作默认用内置浏览器，并长期保留登录/);
});

test('0.38.4 新增文案：英文界面全部有非中文译文', () => {
  setLanguage('en');
  const keys = [
    buildRealConsentPrompt({ purpose: 'X' }).question.replace('X', '{purpose}'),
    ...buildRealConsentPrompt({ purpose: 'X' }).options.flatMap((o) => [o.label, o.description]),
    choiceNote('real', { asked: true }),
    choiceNote('persistent', { asked: true }),
    choiceNote('oneshot', { asked: true }),
    realEdgeRedirect({ foreground: { process: 'msedge', pid: 1 }, realPid: 1, realConnected: true }).error,
    NO_CHANNEL_REAL_DENY,
    '网页操作默认用内置浏览器，并长期保留登录（Cookie 存在本机，重启 FC 后仍有效）。共享电脑可在设置里改成一次性，或清空浏览器数据。',
    '内置浏览器记不记登录、清空它的数据。默认长期保留：登录一次，之后一直有效；共享电脑可改成一次性（无痕）。',
    '长期保留（默认）',
    '登录态与 Cookie 写进本机磁盘，重启 FinalCheck 后仍保留。登录一次，之后一直有效。',
    '每次关闭浏览器就清空登录态与 Cookie，不写磁盘。共享电脑、临时抓取用这一项。'
  ];
  for (const k of keys) {
    if (!CJK.test(k)) continue; // 纯英文条目（如 'Long-term' 的 key 本身）跳过
    assert.ok(hasTranslation(k), `缺英文译文：${k.slice(0, 60)}`);
    const en = t(k);
    assert.ok(en.trim(), `英文译文为空：${k.slice(0, 40)}`);
    assert.ok(!CJK.test(en), `英文译文仍含中文：${en.slice(0, 80)}`);
    assert.notEqual(en, k, `英文译文回退成中文原文：${k.slice(0, 40)}`);
  }
});

test('0.33.4 英文界面同意接真 Edge：「Use my own Edge」算同意，「No, use the built-in browser」算拒绝', async () => {
  setLanguage('en');
  try {
    const [agree, decline] = buildRealConsentPrompt().options.map((o) => o.label);
    assert.equal(agree, 'Use my own Edge');
    assert.equal(decline, 'No, use the built-in browser');
    assert.equal(parseRealConsent(agree), true);
    assert.equal(parseRealConsent(decline), false, '「No, use the built-in browser」含 use，也必须是拒绝');
    assert.equal(parseRealConsent('use my own edge'), true);
    assert.equal(parseRealConsent('Connect it'), true);
    assert.equal(parseRealConsent("don't connect"), false);
    // 全链路：英文界面点了拒绝 → 本会话记住 no-real，第二次不再问
    let asks = 0;
    let stored = '';
    const tools = createAgentTools({
      repoRoot,
      askUser: async () => { asks++; return { answer: decline }; },
      getDesktopToolsAsync: async () => ({ browserUse: {}, computerUse: {} }),
      getBrowserRealAsync: async () => ({
        realIsConnected: () => false,
        PLATFORM_PLAYBOOKS: { github: { home: 'https://github.com' } },
        async connectReal() { throw new Error('declined path must not connect'); }
      }),
      browserChoice: { get: () => stored, set: (m) => { stored = m; } }
    });
    const r = await tools.browser_connect_real({ platforms: ['github'] });
    assert.equal(r.deniedBy, 'user-declined');
    assert.equal(stored, 'no-real');
    await tools.browser_connect_real({ platforms: ['github'] });
    assert.equal(asks, 1, '同一会话只问一次（拒绝也算答过）');
  } finally {
    setLanguage('zh');
  }
});
