// 0.37.2：验收单报告闸提前到「收尾之前」。
//
// 真机案例（ai-accounting 会话）：清单 2/7 完成、一条标了 skipped，模型却以一句
// 「`flat` 在 bundle.mjs 里不存在，需导出一个。」收尾。旧行为是回合结束后才判「报告不合格」，
// 用户看到的就是「它停住了，然后冒出一段 Report rejected」，模型下一轮还误以为「系统拦住了收尾」。
// 新行为：收尾前先过闸——本回合动过验收单（todo_write）且闸不通过 → 催它继续做完，
// 或把做不了/跳过的项写进 ## Not covered；催了一轮仍不补 → 按「验收单未完成」停下。
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { runAgentTurn } from '../desktop/src/main/agent-service.mjs';
import { lintTodoReport } from '../desktop/src/main/swarm.mjs';

const ROOT = path.resolve(import.meta.dirname, '..');
const read = (rel) => readFileSync(path.join(ROOT, rel), 'utf8').replace(/\r/g, '');

const config = { baseUrl: 'https://mock.example/v1', apiKey: 'k', model: 'm' };
const chunk = (delta, finish = null) => ({ id: 'x', object: 'chat.completion.chunk', choices: [{ index: 0, delta, finish_reason: finish }] });
const sse = (chunks) => `data: ${chunks.map((c) => JSON.stringify(c)).join('\n\ndata: ')}\n\ndata: [DONE]\n\n`;
const textBody = (text) => sse([chunk({ role: 'assistant' }), chunk({ content: text }), chunk({}, 'stop')]);
const toolCallBody = (name, args) => sse([
  chunk({ role: 'assistant' }),
  chunk({ tool_calls: [{ index: 0, id: 'c1', type: 'function', function: { name, arguments: '' } }] }),
  chunk({ tool_calls: [{ index: 0, function: { arguments: JSON.stringify(args) } }] }),
  chunk({}, 'tool_calls')
]);

const PROGRESS = '`flat` 在 bundle.mjs 里不存在，需导出一个。';
const COMPLETE = '改完了，`npx tsc --noEmit` 通过，没有遗留问题。';
const FINAL_WITH_COVER = '改完了，`npx tsc --noEmit` 通过。\n\n## Not covered\n- 导出 flat（p2）：跳过——已有等价导出，不再改动。';
const SKIPPED_ITEMS = [
  { id: 'p1', task: '改 Detail.tsx', status: 'done', evidence: 'npx tsc --noEmit 通过' },
  { id: 'p2', task: '导出 flat', status: 'skipped' }
];
const DONE_ITEMS = [
  { id: 'p1', task: '改 Detail.tsx', status: 'done', evidence: 'npx tsc --noEmit 通过' },
  { id: 'p2', task: '改 bundle.mjs', status: 'done', evidence: '单测 2599 全绿' }
];

/** 按请求内容脚本化：没有工具结果 → todo_write；有工具结果 → 进度句；收到验收单催办 → 按需收尾 */
function scriptedFetch(sequence) {
  const bodies = [];
  let step = 0;
  const fetchImpl = async (_url, init) => {
    const body = JSON.parse(init.body);
    bodies.push(body);
    const reply = sequence[Math.min(step, sequence.length - 1)](body);
    step += 1;
    return new Response(reply);
  };
  return { bodies, fetchImpl };
}

const run = (fetchImpl, { items, todoTouchedScript = true } = {}) => runAgentTurn({
  config, roleMode: 'dev', messages: [{ role: 'user', content: '按清单把这几处改完' }],
  tools: { todo_write: async () => ({ ok: true }) },
  fetchImpl, retryProgressReplies: () => true, maxTurns: 12,
  todoGate: (answer) => lintTodoReport(answer, { items })
});

test('收尾前过闸：动过验收单且有未完成项 → 先催继续，补上 ## Not covered 后才放行', async () => {
  const { bodies, fetchImpl } = scriptedFetch([
    () => toolCallBody('todo_write', { items: SKIPPED_ITEMS }),
    () => textBody(PROGRESS),
    () => textBody(FINAL_WITH_COVER)
  ]);
  const out = await run(fetchImpl, { items: SKIPPED_ITEMS });
  assert.equal(bodies.length, 3, '进度句后应被催一次，第三轮才是真正收尾');
  const nudge = bodies[2].messages.find((m) => m.role === 'user' && String(m.content).includes('[系统] 本回合的验收单自检没通过'));
  assert.ok(nudge, '催办里要写明闸没通过');
  assert.match(String(nudge.content), /跳过|failed|skipped|## Not covered/);
  assert.match(String(out.answer), /## Not covered/, '最终回答要带上未覆盖说明');
  assert.ok(!out.incompleteReply, '补上说明后正常收尾');
});

test('清单全部完成（有证据）→ 不催，一轮收尾', async () => {
  const { bodies, fetchImpl } = scriptedFetch([
    () => toolCallBody('todo_write', { items: DONE_ITEMS }),
    () => textBody(COMPLETE)
  ]);
  const out = await run(fetchImpl, { items: DONE_ITEMS });
  assert.equal(bodies.length, 2);
  assert.ok(!out.incompleteReply);
});

test('本回合没动验收单（没调 todo_write）→ 不按验收单催（避免把「顺嘴问一句」当成没做完的任务）', async () => {
  // 只做了一次 edit_file + 一句不含「接下来」句式的话：验收单里有 skipped 项，但这轮没碰它
  const { bodies, fetchImpl } = scriptedFetch([
    () => toolCallBody('edit_file', { path: 'web-react/src/views/Detail.tsx', old_string: 'a', new_string: 'b' }),
    () => textBody('这个字段现在会按分页显示。')
  ]);
  const out = await runAgentTurn({
    config, roleMode: 'dev', messages: [{ role: 'user', content: '这个字段是干嘛的？' }],
    tools: { todo_write: async () => ({ ok: true }), edit_file: async () => ({ ok: true, added: 1, removed: 1 }) },
    fetchImpl, retryProgressReplies: () => true, maxTurns: 12,
    todoGate: (answer) => lintTodoReport(answer, { items: SKIPPED_ITEMS })
  });
  assert.equal(bodies.length, 2, '没动验收单就不催');
  assert.ok(!out.incompleteReply);
});

test('催过一次仍不补、也没有新工作 → 按「验收单未完成」停下（不无限催）', async () => {
  const { bodies, fetchImpl } = scriptedFetch([
    () => toolCallBody('todo_write', { items: SKIPPED_ITEMS }),
    () => textBody(PROGRESS),
    () => textBody(PROGRESS) // 被催之后还是同一句、没有新的工具产出
  ]);
  const out = await run(fetchImpl, { items: SKIPPED_ITEMS });
  assert.equal(bodies.length, 3, '同一进度句第二次收尾不再催');
  assert.equal(out.incompleteReply, true);
  assert.match(String(out.answer), /本轮验收单未完成/);
});

test('接线：ipc-agent 把同一份闸（同一台账）传给收尾前检查', () => {
  const agent = read('desktop/src/main/ipc/ipc-agent.mjs');
  assert.match(agent, /const todoReportWarnings = async \(answer\) =>/, '要有一份共用的闸');
  assert.match(agent, /todoGate: sessionId \? todoReportWarnings : null/);
  assert.match(agent, /lintTodoReport\(String\(answer \|\| ''\), \{ items: todos\.list\(sessionId\) \}\)/, '收尾前与回合后用同一份台账');
  assert.match(read('desktop/src/main/agent-service.mjs'), /todoGate = null/, 'runAgentTurn 要能接收闸');
});
