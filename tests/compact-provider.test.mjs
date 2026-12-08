// 0.37.4 回归：手动 /compact 必须用**会话自己的供应商**，不能用全局 activeProvider。
//
// 真机事故（2026-12-07）：用户配置里两个供应商指向同一网关——
//   legacy-default / opendesignS：Coding Plan 额度已耗尽，任何请求都 402
//   p-… / opendesignM：Key 正常
// 会话「接手accountant」的 modelConfig.providerId 是 opendesignM（聊天一直正常），
// 但 config.activeProviderId 还停在 legacy-default → /compact 用错 Key，界面报
// "Compaction failed: opendesignS / deepseek-v4.1-flash-eco: ... HTTP 402"。
//
// 这个测试真跑 IPC handler（临时会话库 + 假 store），断言摘要请求拿到的供应商就是会话指定的那个。
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import os from 'node:os';
import { mkdtemp, rm } from 'node:fs/promises';

const root = await mkdtemp(path.join(os.tmpdir(), 'fc-compact-provider-'));
process.env.FINALCHECK_SESSION_STORE = 'sqlite';
process.env.FINALCHECK_SESSIONS_DIR = root;
const sessions = await import('../desktop/src/main/sessions.mjs');
const { registerCompactIpc } = await import('../desktop/src/main/ipc/ipc-compact.mjs');

after(async () => {
  try { sessions.closeAllSessionDatabases(); } catch { /* 已关闭 */ }
  await rm(root, { recursive: true, force: true }).catch(() => {});
});

const providers = () => ([
  {
    id: 'legacy-default', name: 'opendesignS', baseUrl: 'https://gw.example/v1', apiKey: 'key-dead',
    models: [{ id: 'deepseek-v4.1-flash-eco' }], enabled: true, contextWindow: 1000000
  },
  {
    id: 'p-good', name: 'opendesignM', baseUrl: 'https://gw.example/v1', apiKey: 'key-good',
    models: [{ id: 'deepseek-v4.1-flash-eco' }, { id: 'other-good' }], enabled: true, contextWindow: 1000000
  }
]);

/** 挂上 IPC handler（假 store：摘要请求只记录供应商，不真的发网络请求）。 */
function mount({ activeProviderId = 'legacy-default', cfgProviders = providers(), summarize = null } = {}) {
  const handlers = {};
  const calls = [];
  const cfg = { activeProviderId, activeModel: '', providers: cfgProviders };
  const store = {
    loadConfig: async () => cfg,
    pickActiveProvider: (c) => (c.providers || []).find((p) => p.id === c.activeProviderId) || null,
    modelIdsOf: (p) => (p.models || []).map((m) => (typeof m === 'string' ? m : m?.id)).filter(Boolean),
    summarizeWithProvider: async (prov, text, opts) => {
      calls.push({ prov, text, opts });
      return summarize ? summarize(prov, text, opts) : '交接摘要：回归测试';
    }
  };
  registerCompactIpc({
    ipcMain: { handle: (name, fn) => { handlers[name] = fn; } },
    getWin: () => null,
    store,
    sessionProjectPathOf: () => '',
    sessionUsage: null
  });
  return { handlers, calls, cfg };
}

async function seedSession(modelConfig) {
  const s = await sessions.newSession('压缩供应商回归');
  await sessions.appendUserMessage(s.id, '把这件事做完');
  await sessions.appendAssistantMessage(s.id, { content: '已完成。', trace: [], interrupted: false, error: null });
  if (modelConfig) await sessions.setModelConfig(s.id, modelConfig);
  return s;
}

test('会话在 opendesignM、全局默认是 402 的 opendesignS → /compact 必须用会话的 Key', async () => {
  const s = await seedSession({ providerId: 'p-good', model: 'deepseek-v4.1-flash-eco', effort: 'max' });
  const { handlers, calls } = mount();
  const r = await handlers['finalcheck:compact-session']({}, s.id);
  assert.equal(r.ok, true, `压缩应成功：${JSON.stringify(r)}`);
  assert.equal(calls.length, 1, '转录摘要只发一次请求');
  assert.equal(calls[0].prov.id, 'p-good', '供应商必须跟会话走，不能是全局默认');
  assert.equal(calls[0].prov.apiKey, 'key-good');
  assert.equal(calls[0].opts.model, 'deepseek-v4.1-flash-eco', '模型也用会话 modelConfig 里的那个');
});

test('会话没有指定供应商 → 回落全局默认（老会话行为不变）', async () => {
  const s = await seedSession({});
  const { handlers, calls } = mount();
  const r = await handlers['finalcheck:compact-session']({}, s.id);
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.equal(calls[0].prov.id, 'legacy-default');
});

test('会话指定的供应商不可用（禁用/缺 BaseURL/缺 Key/无模型）→ 都回落全局默认', async () => {
  const cases = [
    ['enabled=false', (p) => { p.enabled = false; }],
    ['baseUrl 为空', (p) => { p.baseUrl = ''; }],
    ['apiKey 为空', (p) => { p.apiKey = ''; }],
    ['models 为空', (p) => { p.models = []; }],
    ['providerId 指向不存在的供应商', null]
  ];
  for (const [name, mutate] of cases) {
    const cfgProviders = providers();
    if (mutate) mutate(cfgProviders[1]);
    const s = await seedSession({ providerId: mutate ? 'p-good' : 'p-gone', model: 'deepseek-v4.1-flash-eco' });
    const { handlers, calls } = mount({ cfgProviders });
    const r = await handlers['finalcheck:compact-session']({}, s.id);
    assert.equal(r.ok, true, `${name}: ${JSON.stringify(r)}`);
    assert.equal(calls[0].prov.id, 'legacy-default', `${name}：不可用的会话供应商不能拿来发请求`);
    assert.equal(calls[0].opts.model, 'deepseek-v4.1-flash-eco', `${name}：全局供应商的模型`);
  }
});

test('没有任何可用供应商 → 明确报错，不发请求', async () => {
  const s = await seedSession({});
  const { handlers, calls } = mount({ cfgProviders: [] });
  const r = await handlers['finalcheck:compact-session']({}, s.id);
  assert.match(String(r.error || ''), /尚未配置模型供应商/);
  assert.equal(calls.length, 0);
});

test('摘要失败时错误信息指向会话供应商，不偷偷改用全局默认', async () => {
  const s = await seedSession({ providerId: 'p-good', model: 'deepseek-v4.1-flash-eco' });
  const { handlers, calls } = mount({
    summarize: async (prov) => { throw new Error(`${prov.name} / ${prov.models[0].id}: 余额或套餐不足（HTTP 402）：请充值或换一个可用模型`); }
  });
  const r = await handlers['finalcheck:compact-session']({}, s.id);
  assert.match(String(r.error || ''), /opendesignM/);
  assert.ok(!/opendesignS/.test(String(r.error || '')), '失败时不能偷偷回落到全局 opendesignS');
  assert.equal(calls.length, 1, '只允许向会话供应商发一次请求');
});

test('会话模型不在该供应商的模型列表 → 回落到供应商的第一个模型', async () => {
  const s = await seedSession({ providerId: 'p-good', model: '已下线的模型' });
  const { handlers, calls } = mount();
  const r = await handlers['finalcheck:compact-session']({}, s.id);
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.equal(calls[0].prov.id, 'p-good');
  assert.equal(calls[0].opts.model, 'deepseek-v4.1-flash-eco');
});
