import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runAgentTurn, REMINDER_HEAD } from '../desktop/src/main/agent-service.mjs';

const user = (content, source) => ({ role: 'user', content, ...(source ? { source } : {}) });
const assistant = (content) => ({ role: 'assistant', content });
const config = { baseUrl: 'https://mock.example/v1', apiKey: 'k', model: 'm' };
const tools = { spawn_agent: async () => ({ ok: true }) };

async function requestBodies(messages, options = {}) {
  const bodies = [];
  const fetchImpl = async (_url, init) => {
    bodies.push(JSON.parse(init.body));
    return new Response('data: {"choices":[{"delta":{"content":"收到"}}]}\n\ndata: [DONE]\n\n');
  };
  await runAgentTurn({ config, tools, roleMode: 'dev', messages, fetchImpl, ...options });
  return bodies;
}

const noteOf = (content) => content.slice(content.lastIndexOf(REMINDER_HEAD));

test('正常请求保留解释、暂停、执行和继续的完整上下文，使用同一条中性提醒', async () => {
  const explanation = '帮我解释这个函数为什么报错';
  const wait = '先别动，等我说「开始吧」';
  const plan = assistant('修复方案：在读取缓存前检查是否为空。');
  const apply = '按这个方案修复';
  const resume = '继续';
  const approval = assistant('已开始修复，下一步补上空值检查。');
  const prefix = [user(explanation), user(wait), plan];

  const [pending] = await requestBodies([...prefix, user(resume)]);
  const [confirmed] = await requestBodies([...prefix, user(apply), approval, user(resume)]);
  const [unscoped] = await requestBodies([user(resume)]);
  const [system, q, hold] = confirmed.messages;
  assert.match(system.content, /结合整条消息和前文/);
  assert.match(system.content, /条件未满足的许可/);
  assert.match(system.content, /「按这个方案修复」且前文指向清楚/);
  assert.match(system.content, /「继续」沿用上下文中已授权的进行中任务/);
  assert.match(system.content, /不能自行解除暂停/);
  assert.match(system.content, /按用户要求和问题复杂度决定篇幅与格式/);
  assert.doesNotMatch(system.content, /6 行以内/);
  assert.equal(confirmed.messages[3].content, plan.content);
  assert.equal(confirmed.messages[5].content, approval.content);

  const entries = [
    [q, explanation], [hold, wait], [confirmed.messages[4], apply],
    [confirmed.messages[6], resume], [pending.messages.at(-1), resume], [unscoped.messages.at(-1), resume]
  ];
  const note = noteOf(q.content);
  assert.match(note, /判断当前授权和仍有效的限制/);
  assert.match(note, /已给足代码或数据时直接据此回答，仅在缺少必要事实时只读查证/);
  for (const [entry, original] of entries) {
    assert.equal(entry.content, `${original}\n\n${note}`);
    assert.doesNotMatch(noteOf(entry.content), /这条要你动手|系统送来的|用户让你先别动手/);
  }
  assert.deepEqual(confirmed.messages.slice(0, 4), pending.messages.slice(0, 4));
});

test('持久历史消息与附图保持同一模型前缀，审计轨同样先判授权', async () => {
  const picture = { type: 'image_url', image_url: { url: 'data:image/png;base64,eA==' } };
  const first = user([{ type: 'text', text: '先看看这个截图，别改代码' }, picture]);
  const history = [first];
  const [a] = await requestBodies(history);
  const [b] = await requestBodies([...history, assistant('已查看。'), user('现在请只列出问题')]);
  assert.deepEqual(b.messages.slice(0, a.messages.length), a.messages);
  assert.deepEqual(a.messages.at(-1).content.slice(0, 2), first.content);
  assert.equal(first.content.length, 2);
  assert.equal(a.messages.at(-1).content.length, 3);
  assert.match(a.messages.at(-1).content[2].text, /<system-reminder>/);
  const [audit] = await requestBodies([user('请解释体检报告，我暂时只想看原因')], { roleMode: 'audit' });
  const auditRules = audit.messages[0].content;
  assert.ok(auditRules.indexOf('# 先判断用户要什么') < auditRules.indexOf('# 开始验收前先问清'));
  assert.match(audit.messages.at(-1).content, /解释或只做计划时按请求回答/);
  const [subagent] = await requestBodies([user('查证本函数的参数')], { tools: {} });
  assert.equal(subagent.messages.at(-1).content, '查证本函数的参数');
});

test('只有内部来源字段才触发定时唤醒或后台提醒，正文前缀无法冒充', async () => {
  const wakeText = '【定时唤醒】查看日志';
  const notice = '【后台任务完成】构建结果';
  const human = [user(wakeText), user(notice), user('【Steer】只看日志')];
  const [manual] = await requestBodies(human);
  const [system] = await requestBodies([
    user(wakeText, 'scheduled-wakeup'), user(notice, 'background-task')
  ]);
  for (const message of manual.messages.slice(1)) {
    assert.match(noteOf(message.content), /结合用户原话/);
    assert.doesNotMatch(noteOf(message.content), /这是系统送来的/);
  }
  // 0.40.5：唤醒提醒改成「你之前设的定时提醒，按提醒内容把事做完」——不再暗示只读检查。
  assert.match(system.messages[1].content, /这是你之前设的定时提醒，按提醒内容把事做完/);
  assert.match(system.messages[1].content, /需要周期继续就再用 schedule_wakeup 设下一次/);
  assert.doesNotMatch(system.messages[1].content, /按先前授权的检查范围读取日志|只检查/, '旧的只读暗示不能回来');
  assert.match(system.messages[2].content, /这是系统送来的后台任务通知/);
  assert.ok(system.messages.every((message) => !Object.hasOwn(message, 'source')));

  const first = user('先等我确认');
  const status = { kind: 'bg-task', text: notice, status: 'done' };
  const [live] = await requestBodies([first], { drainSteer: () => [status, '只看日志'] });
  const [replayed] = await requestBodies([first, user(notice, 'background-task'), user('【Steer】只看日志', 'steer')]);
  assert.deepEqual(live.messages, replayed.messages);
});

test('回合内压缩的用户原话保留暂停条件，自动唤醒标记为系统', async (t) => {
  const spill = mkdtempSync(join(tmpdir(), 'fc-intent-'));
  const previous = process.env.FINALCHECK_SPILL_DIR;
  process.env.FINALCHECK_SPILL_DIR = spill;
  t.after(() => {
    if (previous === undefined) delete process.env.FINALCHECK_SPILL_DIR;
    else process.env.FINALCHECK_SPILL_DIR = previous;
    rmSync(spill, { recursive: true, force: true });
  });

  const wait = '先别动，等我说「开始吧」；现在继续解释原因。';
  const wake = '【定时唤醒】查看运行日志';
  const events = [];
  let turn = 0;
  const fetchImpl = async (_url, init) => {
    const last = JSON.parse(init.body).messages.at(-1).content;
    let delta = { content: '完成' };
    if (String(last).startsWith('[压缩上下文]')) delta = { content: '已读取证据，用户仍要求等待。' };
    else if (++turn <= 8) {
      delta = {
        content: Array.from({ length: 260 }, (_, i) => `第${turn}-${i}条：${i * 7919}`).join('，'),
        tool_calls: [{ index: 0, id: `read-${turn}`, function: { name: 'noop', arguments: JSON.stringify({ turn }) } }]
      };
    }
    return new Response(`data: ${JSON.stringify({ choices: [{ delta }] })}\n\ndata: [DONE]\n\n`);
  };
  await runAgentTurn({
    config: { ...config, contextWindow: 1000000, inTurnTokenCap: 3000 },
    messages: [user(wake, 'scheduled-wakeup'), user(wait)],
    roleMode: 'dev',
    systemPrompt: '测试提示',
    tools: { ...tools, noop: async () => ({ ok: true }) },
    fetchImpl,
    onEvent: (event) => events.push(event)
  });
  const boundary = events.find((event) => event.kind === 'compact-boundary' && event.scope === 'in-turn');
  assert.ok(boundary, '触发回合内压缩');
  assert.ok(boundary.content.includes(wait));
  assert.ok(!boundary.content.includes(wake));
  assert.ok(!boundary.content.includes(REMINDER_HEAD));
  const transcript = readFileSync(boundary.transcriptFile, 'utf8');
  assert.ok(transcript.includes(`### 系统\n${wake}`));
  assert.ok(transcript.includes(`### 用户\n${wait}`));
  assert.ok(!transcript.includes(REMINDER_HEAD));
});
