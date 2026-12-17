// 0.40.4：跨站 iframe（Cloudflare 验证框）/ worker 也要套同一套 Edge 身份。
// 用户真机：x.com 的验证框里 navigator.userAgent 带「Electron/33」、品牌只有 Chromium，主页面却说 Edge
// → 点了「请验证您是真人」也一直「陷入循环」。根因两层：① 页面级覆盖管不到独立进程的 iframe；
// ② 新标签还没加载页面时 Emulation 命令会挂住，旧实现先 await 它，超时抛错后后面的步骤都没执行。
import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { applyEdgeIdentityToContents, edgeIdentity } from '../desktop/src/main/browser-fingerprint.mjs';

function fakeContents({ emulationHangs = false, childOverrideFails = false } = {}) {
  const dbg = new EventEmitter();
  const sent = [];
  let attached = false;
  dbg.isAttached = () => attached;
  dbg.attach = () => { attached = true; };
  dbg.sendCommand = (method, params, sid) => {
    sent.push({ method, sid: sid || null, params });
    if (method === 'Emulation.setUserAgentOverride' && !sid && emulationHangs) return new Promise(() => {});
    if (sid && /setUserAgentOverride/.test(method) && childOverrideFails) return Promise.reject(new Error('target closed'));
    return Promise.resolve({});
  };
  const wc = { debugger: dbg, isDestroyed: () => false, setUserAgent: (ua) => { wc.ua = ua; } };
  return { wc, dbg, sent };
}
const tick = () => new Promise((r) => setTimeout(r, 20));

test('新标签上 Emulation 挂住也照样开自动附着（旧实现在这里超时抛错，iframe 从没被覆盖）', async () => {
  const { wc, sent } = fakeContents({ emulationHangs: true });
  const id = edgeIdentity({ chromeVersion: '130.0.6723.191' });
  const ok = await applyEdgeIdentityToContents(wc, id);
  assert.equal(ok, true);
  const auto = sent.find((c) => c.method === 'Target.setAutoAttach' && !c.sid);
  assert.ok(auto, '必须发 Target.setAutoAttach');
  assert.deepEqual(auto.params, { autoAttach: true, waitForDebuggerOnStart: true, flatten: true });
  assert.ok(sent.findIndex((c) => c.method === 'Target.setAutoAttach') < sent.findIndex((c) => c.method === 'Emulation.setUserAgentOverride'), '自动附着要先于页面级覆盖');
  assert.equal(wc.ua, id.userAgent, 'webContents 级 UA 基线也要设');
});

test('跨站 iframe：先下同一份 Edge 覆盖、子会话再开自动附着，最后放行', async () => {
  const { wc, dbg, sent } = fakeContents();
  const id = edgeIdentity({ chromeVersion: '130.0.6723.191' });
  await applyEdgeIdentityToContents(wc, id);
  dbg.emit('message', {}, 'Target.attachedToTarget', { sessionId: 'S1', targetInfo: { type: 'iframe', url: 'https://challenges.cloudflare.com/x' } });
  await tick();
  const child = sent.filter((c) => c.sid === 'S1').map((c) => c.method);
  assert.deepEqual(child, ['Emulation.setUserAgentOverride', 'Target.setAutoAttach', 'Runtime.runIfWaitingForDebugger']);
  const ov = sent.find((c) => c.sid === 'S1' && c.method === 'Emulation.setUserAgentOverride').params;
  assert.equal(ov.userAgent, id.userAgent);
  assert.equal(ov.userAgentMetadata.brands[0].brand, 'Microsoft Edge');
  assert.equal(ov.acceptLanguage, id.acceptLanguage, 'iframe 的 navigator.languages 要和主页面一致');
});

test('worker 用 Network 域覆盖；覆盖失败也一定放行（不能把子页面挂住）', async () => {
  const { wc, dbg, sent } = fakeContents({ childOverrideFails: true });
  await applyEdgeIdentityToContents(wc);
  dbg.emit('message', {}, 'Target.attachedToTarget', { sessionId: 'W1', targetInfo: { type: 'worker' } });
  dbg.emit('message', {}, 'Target.attachedToTarget', { sessionId: 'F1', targetInfo: { type: 'iframe' } });
  await tick();
  assert.deepEqual(sent.filter((c) => c.sid === 'W1').map((c) => c.method), ['Network.setUserAgentOverride', 'Runtime.runIfWaitingForDebugger']);
  assert.ok(sent.some((c) => c.sid === 'F1' && c.method === 'Runtime.runIfWaitingForDebugger'));
});

test('同一个 webContents 重复调用只挂一次监听', async () => {
  const { wc, dbg } = fakeContents();
  await applyEdgeIdentityToContents(wc);
  await applyEdgeIdentityToContents(wc);
  assert.equal(dbg.listenerCount('message'), 1);
});
