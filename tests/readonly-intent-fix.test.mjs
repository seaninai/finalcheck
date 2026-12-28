// 只读误判修复（真机）：一条 4000 字的修改需求被判成只读，整轮所有 run_command 被拒。
//
// 真机原因：消息里有一句「遗留资源要按主人还活着吗来回收，而不只看存活时长」。
// READ_ONLY 里的 (?:只|仅)...看 匹配了「不只看」中的「只看」；
// 而 THEN_ACT 不认「改成 / 补测试 / 新增 / 加进 / 实现」这类明确的修改词，只读判定没被推翻。
//
// 这里锁住五件事：
//   ① 「不 / 并不 / 而不 / 不仅」+「只看」不算只读（负向后行断言）；
//   ② 明确的执行信号（改成 / 补测试 / 新增 / 加进 / 实现 / 修复 / 写测试 / 跑测试…）推翻只读；
//   ③ 真正的只读要求（「只看一下，不要改」「先别动代码，只分析」）仍然判只读；
//   ④ 只读回合里只读命令（git status / ls…）能跑，写命令与写重定向仍被拒；
//   ⑤ 只读回合里 ask_user 回答「可以，开始改并跑测试」→ 本回合解除只读，edit_file 能执行。
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import { mkdtemp, rm, writeFile, readFile } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';

const tmp = await mkdtemp(path.join(os.tmpdir(), 'fc-readonly-fix-'));
process.env.FINALCHECK_SESSIONS_DIR = tmp;
process.env.FINALCHECK_SESSION_STORE = 'json';
process.env.FINALCHECK_USAGE_FILE = path.join(tmp, 'usage.json');

const root = path.resolve(import.meta.dirname, '..');
const { analyzeTurnIntent } = await import('../desktop/src/main/desktop-intent.mjs');
const sessions = await import('../desktop/src/main/sessions.mjs');
const permissions = await import('../desktop/src/main/permissions.mjs');
const realService = await import('../desktop/src/main/agent-service.mjs');
const { registerAgentIpc } = await import('../desktop/src/main/ipc/ipc-agent.mjs');

const u = (content) => ({ role: 'user', content });

// ---- 假引擎：真实 agent-service 的 schema 照用，只把 runAgentTurn 换成测试桩 ----
const serviceUrl = pathToFileURL(path.join(root, 'desktop/src/main/agent-service.mjs')).href;
const passthrough = Object.keys(realService).filter((name) => name !== 'runAgentTurn');
const fakeService = 'data:text/javascript;base64,' + Buffer.from(
  `import * as real from ${JSON.stringify(serviceUrl)};\n`
  + 'export const runAgentTurn = (args) => globalThis.__fcReadOnlyEngine(args);\n'
  + passthrough.map((name) => `export const ${name} = real.${name};`).join('\n')
).toString('base64');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const schemaNames = (ctx) => (ctx?.toolsSchema || []).map((item) => item?.function?.name);

function harness() {
  const handlers = new Map();
  const packets = [];
  const state = Object.fromEntries(['activeChats', 'steerBuffers', 'workflowTranscripts', 'workflowControls', 'sessionUsage', 'hookSessionContext', 'browserChoices'].map((name) => [name, new Map()]));
  const provider = { id: 'test', name: 'test', baseUrl: 'https://test.invalid', apiKey: 'SECRET', models: ['m'], enabled: true, apiFormat: 'chat-completions' };
  const store = {
    // full：本测试只关心「只读闸」，不想让审批卡把流程卡住
    loadConfig: async () => ({ providers: [provider], permissionMode: 'full', permissionRules: '' }),
    pickActiveProvider: () => provider,
    modelIdsOf: () => ['m'],
    sandboxModeOf: () => 'workspace',
    sandboxAllowPathsOf: () => [],
    generateSessionTitle: async () => null,
    summarizeWithProvider: async () => ''
  };
  registerAgentIpc({
    durableRuns: null,
    attention: { markAttention: () => {} },
    ipcMain: { handle: (channel, callback) => handlers.set(channel, callback) },
    getWin: () => ({ isDestroyed: () => false, webContents: { send: (channel, payload) => packets.push({ channel, ...structuredClone(payload) }) } }),
    getHooksConfig: () => ({ enabled: false }),
    getDataRoot: () => tmp,
    repoRoot: root,
    imageMime: {},
    sessionProjectPathOf: () => tmp,
    registeredSessionProjectPathOf: async () => tmp,
    engineUrl: (rel) => rel.endsWith('/agent-service.mjs') ? fakeService : pathToFileURL(path.join(root, rel)).href,
    store,
    state
  });
  return { packets, call: (channel, ...args) => handlers.get('finalcheck:' + channel)({}, ...args) };
}

after(async () => {
  delete globalThis.__fcReadOnlyEngine;
  permissions.resetLedger();
  await rm(tmp, { recursive: true, force: true });
});

/* ---------------- ① + ②：真机原句与显式执行信号 ---------------- */

test('真机原句：4000 字修改需求里的「而不只看存活时长」不再被判只读', () => {
  const filler = '这段需求写得比较长，用来复现真机里那条 4000 字的消息。'.repeat(160);
  const realWorld = `这个回收策略要改成：主人离线时不要立刻回收；${filler}
遗留资源要按主人还活着吗来回收，而不只看存活时长。`;
  assert.ok(realWorld.length > 4000, `要复现真机长度（实际 ${realWorld.length}）`);
  const intent = analyzeTurnIntent([u(realWorld)]);
  assert.equal(intent.readOnly, false, '「而不只看」意思是「不仅看」，不能当成只读要求');
});

test('「不 / 并不 / 而不 / 不仅」+ 只看：都不是只读要求', () => {
  for (const s of [
    '不只看存活时长，还要看引用关系',
    '并不只看日志，也要看指标',
    '而不只看名字，得看内容',
    '不仅看结果，还要看过程'
  ]) {
    assert.equal(analyzeTurnIntent([u(s)]).readOnly, false, s);
  }
});

test('明确的执行信号推翻只读（中英文）', () => {
  for (const s of [
    '改成：主人离线时按引用关系回收',
    '把这里改为惰性删除',
    '先补测试，再动手',
    '新增一个孤儿检测函数',
    '把这段加进回收队列里',
    '实现按引用计数回收',
    '修复这个泄漏',
    '写测试覆盖这个分支',
    '跑测试确认没坏',
    'change it to a refcount check',
    'add a test for orphaned blocks',
    'implement lazy deletion',
    'fix the leak',
    'write tests for this'
  ]) {
    assert.equal(analyzeTurnIntent([u(s)]).readOnly, false, s);
  }
});

test('真正的只读要求仍然判只读', () => {
  for (const s of [
    '只看一下，不要改',
    '先别动代码，只分析',
    '只看日志，别修改',
    '只解释这段逻辑，不要动手',
    'read-only please, do not change anything'
  ]) {
    assert.equal(analyzeTurnIntent([u(s)]).readOnly, true, s);
  }
});

test('只读判定里的原话能取出来（拒绝文案要用它说明依据）', () => {
  const intent = analyzeTurnIntent([u('只看一下这个回收逻辑，不要改')]);
  assert.equal(intent.readOnly, true);
  assert.match(String(intent.readOnlyEvidence || ''), /只看/, '要给出被判只读的那句原话');
});

test('明确的禁止动手（强只读）不被执行信号推翻：6 句真机用例', () => {
  // 审核实测：这些句子里的「修复」「实现」「新增」命中了 EXPLICIT_ACT，把明确的禁止推翻成了 readOnly=false。
  // 强只读（明确禁止动手）优先于任何执行信号——用户说的是「别改，只告诉我」。
  for (const s of [
    '只分析一下怎么修复，先别改代码',
    '你看看为什么没实现，不要改，只告诉我原因',
    '不要改代码，只解释一下新增的这个函数干嘛的',
    "just explain, don't fix it",
    '只看一下这个 bug 怎么修复，别动文件',
    '代码别动，只读一下，然后告诉我该加到哪'
  ]) {
    assert.equal(analyzeTurnIntent([u(s)]).readOnly, true, s);
  }
});

test('强只读 vs 弱只读：禁止动手优先，单纯的「只看」仍可被执行信号推翻', () => {
  // 弱只读（只看 / 只分析）+ 明确的执行信号 → 不算只读（用户在提修改需求）
  for (const s of ['只看一下这个回收逻辑，然后改成按引用计数', '先只分析问题，再补测试']) {
    assert.equal(analyzeTurnIntent([u(s)]).readOnly, false, s);
  }
  // 强只读（明确禁止动手）+ 执行信号 → 仍是只读
  for (const s of ['把这里实现一下，但是先别改代码', '新增这个函数，但不要动手，只解释思路']) {
    assert.equal(analyzeTurnIntent([u(s)]).readOnly, true, s);
  }
  // 原 4000 字真机原文（无任何禁止动手）仍然是 false
  const filler = '这段需求写得比较长，用来复现真机里那条 4000 字的消息。'.repeat(160);
  const realWorld = `这个回收策略要改成：主人离线时不要立刻回收；${filler}
遗留资源要按主人还活着吗来回收，而不只看存活时长。`;
  assert.equal(analyzeTurnIntent([u(realWorld)]).readOnly, false);
  // 「不要立刻回收」是业务规则句，不是禁止动手：不能被当成强只读
  assert.equal(analyzeTurnIntent([u('这段逻辑里，主人离线后不要立刻回收资源')]).readOnly, false);
});

test('强只读的原话也能取出来（拒绝文案要用它）', () => {
  const intent = analyzeTurnIntent([u('代码别动，只读一下，然后告诉我该加到哪')]);
  assert.equal(intent.readOnly, true);
  assert.ok(String(intent.readOnlyEvidence || '').length > 0, '要给出被判只读的那段原话');
  assert.match(String(intent.readOnlyEvidence), /别动|只读/, '依据要指向禁止动手或只读那句');
});

test('禁止附带动作不等于禁止动手（6 句真机用例）', () => {
  // 审核实测：「修一下这个 bug，不要提交」被判成了只读。
  // 原因：STRONG_READ_ONLY 把「禁止某个具体附带动作」（提交 / 发布 / 安装 / 运行 / 执行 / 写注释 / 删测试）
  // 也当成了「禁止动手」。禁止修改本身才是强只读；附带限制只在没有动手词时才按只读处理。
  for (const s of [
    '修一下这个 bug，不要提交',
    '别提交，直接修复这个 bug',
    '把按钮改成红色，不要运行 npm install',
    '实现登录功能，先别发布',
    '修复这个函数，不要写注释',
    '不要删测试，修复这个bug'
  ]) {
    assert.equal(analyzeTurnIntent([u(s)]).readOnly, false, s);
  }
});

test('只有附带限制、没有任何动手词时才保持旧行为（按只读）', () => {
  // 旧版就是只读；这里锁住它不被这次修正弄丢。
  for (const s of ['不要提交', '先别发布，等我确认', '不要运行 npm install']) {
    assert.equal(analyzeTurnIntent([u(s)]).readOnly, true, s);
  }
  // 有动手词就不算只读
  assert.equal(analyzeTurnIntent([u('修复这个 bug，但不要提交')]).readOnly, false);
});

test('禁止改具体对象 ≠ 禁止动手（4 句真机用例，且 8 句强只读仍须成立）', () => {
  // 审核实测：STRONG_READ_ONLY 的宾语可选，于是「不要改 + 具体对象」也被当成了禁止修改本身。
  // 规则：「禁止词 + 改/动」后面跟泛指词（代码/文件/项目/任何东西…）或直接标点/句尾 = 强只读；
  //       跟具体对象（接口签名 / 公共 API / README / 测试）= 附带限制，有动手词就不判只读。
  for (const s of [
    '修复这个 bug，不要改动接口签名',
    '不要改测试，修复实现让测试通过',
    '别动 README，把 CHANGELOG 补上 0.40.6',
    '不要修改公共 API，新增一个内部函数'
  ]) {
    assert.equal(analyzeTurnIntent([u(s)]).readOnly, false, s);
  }
  // 下面 8 句必须仍然是只读（宾语是泛指词或直接标点/句尾）
  for (const s of [
    '只分析一下怎么修复，先别改代码',
    '你看看为什么没实现，不要改，只告诉我原因',
    '不要改代码，只解释一下新增的这个函数干嘛的',
    "just explain, don't fix it",
    '只看一下这个 bug 怎么修复，别动文件',
    '代码别动，只读一下，然后告诉我该加到哪',
    '只看一下，不要改',
    '别改任何东西，告诉我原因'
  ]) {
    assert.equal(analyzeTurnIntent([u(s)]).readOnly, true, s);
  }
});

/* ---------------- ③：只读回合里只读命令能跑、写操作仍被拒 ---------------- */

test('只读回合：run_command 在 schema 里，git status / ls 能跑，rm 与写重定向仍被拒', async () => {
  permissions.resetLedger();
  const h = harness();
  const session = await sessions.newSession('readonly commands');
  let ctx = null;
  globalThis.__fcReadOnlyEngine = async (turn) => {
    ctx = turn;
    return { answer: '只读检查完了', trace: [] };
  };
  await h.call('agent-chat', [u('只看一下，不要改')], [], session.id);
  const names = schemaNames(ctx);
  assert.ok(names.includes('run_command'), '只读回合也要能看到 run_command（否则模型根本不会调）');
  assert.ok(!names.includes('edit_file'), '只读回合不给写文件');

  const status = await ctx.tools.run_command({ command: 'git status', label: '看仓库状态' });
  assert.notEqual(status?.deniedBy, 'user-intent', 'git status 不该被只读闸整条拒绝：' + JSON.stringify(status));
  assert.doesNotMatch(String(status?.error || ''), /本回合被判为只读|用户要求本回合只读/);

  const ls = await ctx.tools.run_command({ command: 'ls -la', label: '列目录' });
  assert.notEqual(ls?.deniedBy, 'user-intent', 'ls 不该被只读闸拒绝：' + JSON.stringify(ls));

  const rmCmd = await ctx.tools.run_command({ command: 'rm -rf build', label: '删目录' });
  assert.equal(rmCmd?.deniedBy, 'user-intent', 'rm 仍必须被拒：' + JSON.stringify(rmCmd));

  const redirect = await ctx.tools.run_command({ command: 'echo hi > out.txt', label: '写文件' });
  assert.equal(redirect?.deniedBy, 'user-intent', '写重定向仍必须被拒：' + JSON.stringify(redirect));

  const edit = await ctx.tools.edit_file({ path: path.join(tmp, 'x.txt'), old_string: 'a', new_string: 'b' });
  assert.equal(edit?.deniedBy, 'user-intent', '只读回合不给改文件');
});

/* ---------------- ④：ask_user 同意后解除只读 ---------------- */

test('只读回合中 ask_user 回答「可以，开始改并跑测试」→ 本回合解除只读，edit_file 能执行', async () => {
  permissions.resetLedger();
  const h = harness();
  const session = await sessions.newSession('readonly ask');
  const target = path.join(tmp, 'readonly-ask.txt');
  await writeFile(target, 'old');
  const seen = {};
  globalThis.__fcReadOnlyEngine = async (turn) => {
    seen.schemaBefore = schemaNames(turn);
    const asking = turn.tools.ask_user({ question: '要我直接改吗？', options: [{ label: '可以，开始改' }] });
    // 等确认卡真的推出来，再像用户一样点「可以，开始改并跑测试」
    for (let i = 0; i < 100 && !h.packets.some((p) => p.channel === 'finalcheck:ask-user'); i++) await sleep(20);
    const card = h.packets.find((p) => p.channel === 'finalcheck:ask-user');
    assert.ok(card, '确认卡要弹出来');
    await h.call('ask-user-answer', { callId: card.callId, answer: '可以，开始改并跑测试' });
    await asking;
    seen.schemaAfter = schemaNames(turn);
    const edited = await turn.tools.edit_file({ path: target, old_string: 'old', new_string: 'new' });
    seen.edited = edited;
    return { answer: edited?.error ? '没改成' : '改好了', trace: [] };
  };
  await h.call('agent-chat', [u('只看看这个文件，不要改')], [], session.id);
  assert.ok(!seen.schemaBefore.includes('edit_file'), '解除前不该给写文件工具');
  assert.ok(seen.schemaAfter.includes('edit_file'), '用户同意动手后要原地换上完整工具表');
  assert.ok(!seen.edited?.error, '同意后 edit_file 要真的执行：' + JSON.stringify(seen.edited));
  assert.equal(await readFile(target, 'utf8'), 'new', '文件要真的被改');
});

test('只读回合中 ask_user 只答「对」→ 仍然只读（不能凭一个「对」就解禁）', async () => {
  for (const answer of ['对', '好', 'ok']) {
    permissions.resetLedger();
    const h = harness();
    const session = await sessions.newSession('readonly bare ack ' + answer);
    const target = path.join(tmp, `readonly-ack-${encodeURIComponent(answer)}.txt`);
    await writeFile(target, 'old');
    let edited = null;
    globalThis.__fcReadOnlyEngine = async (turn) => {
      const asking = turn.tools.ask_user({ question: '这个分析对吗？' });
      for (let i = 0; i < 100 && !h.packets.some((p) => p.channel === 'finalcheck:ask-user'); i++) await sleep(20);
      const card = h.packets.filter((p) => p.channel === 'finalcheck:ask-user').at(-1);
      assert.ok(card, '确认卡要弹出来');
      await h.call('ask-user-answer', { callId: card.callId, answer });
      await asking;
      edited = await turn.tools.edit_file({ path: target, old_string: 'old', new_string: 'new' });
      return { answer: '收到', trace: [] };
    };
    await h.call('agent-chat', [u('只看一下这个文件，不要改')], [], session.id);
    assert.equal(edited?.deniedBy, 'user-intent', `回答「${answer}」不能解除只读：` + JSON.stringify(edited));
    assert.equal(await readFile(target, 'utf8'), 'old', '文件不该被改');
  }
});

test('只读回合中 ask_user 答「可以，开始改」→ 解除只读', async () => {
  permissions.resetLedger();
  const h = harness();
  const session = await sessions.newSession('readonly explicit ack');
  const target = path.join(tmp, 'readonly-ack-yes.txt');
  await writeFile(target, 'old');
  let edited = null;
  globalThis.__fcReadOnlyEngine = async (turn) => {
    const asking = turn.tools.ask_user({ question: '要我直接改吗？' });
    for (let i = 0; i < 100 && !h.packets.some((p) => p.channel === 'finalcheck:ask-user'); i++) await sleep(20);
    const card = h.packets.filter((p) => p.channel === 'finalcheck:ask-user').at(-1);
    assert.ok(card, '确认卡要弹出来');
    await h.call('ask-user-answer', { callId: card.callId, answer: '可以，开始改' });
    await asking;
    edited = await turn.tools.edit_file({ path: target, old_string: 'old', new_string: 'new' });
    return { answer: edited?.error ? '没改成' : '改好了', trace: [] };
  };
  await h.call('agent-chat', [u('只看看这个文件，不要改')], [], session.id);
  assert.ok(!edited?.error, '明确的动手词要解除只读：' + JSON.stringify(edited));
  assert.equal(await readFile(target, 'utf8'), 'new', '文件要真的被改');
});

test('只读回合中 ask_user 回答「先不要动」→ 仍然只读，edit_file 仍被拒', async () => {
  permissions.resetLedger();
  const h = harness();
  const session = await sessions.newSession('readonly ask refuse');
  const target = path.join(tmp, 'readonly-refuse.txt');
  await writeFile(target, 'old');
  let edited = null;
  globalThis.__fcReadOnlyEngine = async (turn) => {
    const asking = turn.tools.ask_user({ question: '要我直接改吗？' });
    for (let i = 0; i < 100 && !h.packets.some((p) => p.channel === 'finalcheck:ask-user'); i++) await sleep(20);
    const card = h.packets.filter((p) => p.channel === 'finalcheck:ask-user').at(-1);
    assert.ok(card, '确认卡要弹出来');
    await h.call('ask-user-answer', { callId: card.callId, answer: '先不要动，继续只分析' });
    await asking;
    edited = await turn.tools.edit_file({ path: target, old_string: 'old', new_string: 'new' });
    return { answer: '按你说的只分析', trace: [] };
  };
  await h.call('agent-chat', [u('只看看这个文件，不要改')], [], session.id);
  assert.equal(edited?.deniedBy, 'user-intent', '用户没同意动手，仍要只读：' + JSON.stringify(edited));
  assert.equal(await readFile(target, 'utf8'), 'old', '文件不该被改');
});

/* ---------------- ⑤：真机 0.44 回归：只读名词定语 + 靶场派活 + 只读回合放行手册工具 ---------------- */

test('「只读」作技术名词定语（只读接口/只读权限/只读模式/只读闸）不触发只读闸', () => {
  for (const s of [
    '测一下这个只读接口有没有越权',
    '检查一下只读权限和管理员权限的边界',
    '刚才那个回合被客户端误判成只读闸了，立刻重打靶场',
    '把数据库切换成只读副本测试一下'
  ]) {
    assert.equal(analyzeTurnIntent([u(s)]).readOnly, false, s);
  }
});

test('先只读手册再打靶/重打/跑脚本等主动实测指令不被「只读」误判', () => {
  for (const s of [
    '先只读 21/22/25/26 这几本手册，再照着手册把靶场打一遍',
    '只读这两本指南，然后立刻重打并跑脚本验证并发竞态',
    '先只读一遍接口清单，再测一下越权和超卖漏洞'
  ]) {
    assert.equal(analyzeTurnIntent([u(s)]).readOnly, false, s);
  }
});

test('只读回合：list_playbooks 与 read_playbook 属于纯只读工具，必须放行', async () => {
  permissions.resetLedger();
  const h = harness();
  const session = await sessions.newSession('readonly playbooks');
  let ctx = null;
  globalThis.__fcReadOnlyEngine = async (turn) => {
    ctx = turn;
    return { answer: '查完手册了', trace: [] };
  };
  await h.call('agent-chat', [u('只看一下，不要改')], [], session.id);
  const names = schemaNames(ctx);
  assert.ok(names.includes('list_playbooks'), '只读回合必须保留 list_playbooks');
  assert.ok(names.includes('read_playbook'), '只读回合必须保留 read_playbook');
  const listed = await ctx.tools.list_playbooks({});
  assert.notEqual(listed?.deniedBy, 'user-intent', 'list_playbooks 不该被只读闸拦截');
});
