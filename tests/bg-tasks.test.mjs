// 0.33.5 后台任务：命令跑久了转后台（几秒内跑完的照常等）、后台子代理、background_task、完成后自动送达模型。
// 用户原话：「主 agent 跑了一个脚本，可以把进程挂后台，直接停下来再接收用户信息做其他事；
//           但如果这个脚本几秒钟跑完了，那就没必要停」「派出一个子 agent，主 agent 自己干自己的活」。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { appendFileSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createBgTaskManager, BG_MAX_RUNNING } from '../desktop/src/main/bg-tasks.mjs';
import { runCommandWithSignal, createAgentTools, tailLogFile } from '../desktop/src/main/agent-tools.mjs';
import { AGENT_TOOLS_SCHEMA, SUBAGENT_TOOLS_SCHEMA } from '../desktop/src/main/agent-service.mjs';
import * as permsMod from '../desktop/src/main/permissions.mjs';
import { bgChipSummary, cleanTerminalText } from '../desktop/src/renderer/lib/bg-tasks-view.mjs';
import { startGateway } from '../scripts/sim/gateway.mjs';
import { createSimClient } from '../scripts/sim/client.mjs';

const NODE = 'node'; // 走 PATH：绝对路径（C:/Program Files/...）会被项目外路径闸拒绝
const sleepCmd = (ms, msg) => `${NODE} -e "setTimeout(()=>{console.log('${msg}')},${ms})"`;

test('账本：登记 / 输出 / 完成 / 未送达只取一次 / 等待 / 停止 / 并发上限', async () => {
  const changes = [];
  const finished = [];
  const m = createBgTaskManager({ onChange: (sid, list) => changes.push([sid, list.length]), onFinish: (x) => finished.push(x.id) });
  const a = m.start({ sessionId: 's1', kind: 'command', title: 'npm test' });
  assert.equal(a.id, 'bg-1');
  m.append(a.id, 'line1\n');
  m.append(a.id, 'line2\n');
  assert.match(m.output(a.id), /line1\nline2/);
  assert.equal(m.hasUndelivered('s1'), false);
  const waiting = m.wait(a.id, 5000);
  m.finish(a.id, { status: 'failed', exitCode: 1 });
  const w = await waiting;
  assert.equal(w.done, true);
  assert.equal(w.task.status, 'failed');
  assert.deepEqual(finished, ['bg-1']);
  assert.equal(m.hasUndelivered('s1'), true);
  const got = m.takeUndelivered('s1');
  assert.equal(got.length, 1);
  assert.match(got[0].notice, /【后台任务完成】bg-1 命令失败.*退出码 1/);
  assert.match(got[0].notice, /line2/);
  assert.equal(m.takeUndelivered('s1').length, 0, '只送达一次');
  assert.equal(m.takeUndelivered('other').length, 0, '会话隔离');

  // 子代理：报告进通知
  const b = m.start({ sessionId: 's1', kind: 'agent', title: '调研 X' });
  m.finish(b.id, { status: 'done', result: '结论：X 很好' });
  assert.match(m.takeUndelivered('s1')[0].notice, /子代理「调研 X」已完成[\s\S]*结论：X 很好/);

  // 停止：调 stop 函数；用户停的要通知模型，模型自己停的不用
  let killed = 0;
  const c = m.start({ sessionId: 's1', title: 'server', stop: () => { killed++; } });
  assert.equal(m.stop(c.id).ok, true);
  assert.equal(killed, 1);
  assert.equal(m.get(c.id).status, 'stopped');
  assert.equal(m.takeUndelivered('s1').length, 1, '用户在面板停的要告诉模型');
  const d = m.start({ sessionId: 's1', title: 'x', stop: () => { killed++; } });
  m.stop(d.id, { by: 'model' });
  assert.equal(m.takeUndelivered('s1').length, 0, '模型自己停的不再通知');

  // 等待超时
  const e = m.start({ sessionId: 's2', title: 'slow' });
  const t0 = Date.now();
  const r = await m.wait(e.id, 120);
  assert.equal(r.done, false);
  assert.ok(Date.now() - t0 < 2000);

  // 并发上限
  for (let i = 1; i < BG_MAX_RUNNING; i++) assert.ok(m.start({ sessionId: 's2', title: `t${i}` }).id);
  assert.match(m.start({ sessionId: 's2', title: 'over' }).error, /上限/);
  assert.ok(changes.length > 5, '每次变化都推给界面');
});

test('runCommandWithSignal：几秒内跑完的照常等结果；跑久了转后台、输出继续收集、退出时回调', async () => {
  let detachCalls = 0;
  const onDetach = () => { detachCalls++; return { taskId: 'bg-x', note: 'n', onData() {}, onExit() {} }; };
  const quick = await runCommandWithSignal(`${NODE} -e "console.log('fast-ok')"`, { detachMs: 3000, onDetach });
  assert.equal(quick.code, 0);
  assert.match(quick.stdout, /fast-ok/);
  assert.equal(detachCalls, 0, '快命令不转后台');

  let data = '';
  let exitCode = null;
  const exited = new Promise((resolve) => {
    const t0 = Date.now();
    void runCommandWithSignal(sleepCmd(1500, 'slow-done'), {
      detachMs: 300,
      onDetach: ({ pid, reason }) => {
        assert.equal(reason, 'yield');
        assert.ok(pid > 0);
        return { taskId: 'bg-9', note: '已转后台', onData: (s) => { data += s; }, onExit: (c) => { exitCode = c; resolve(); } };
      }
    }).then((r) => {
      assert.equal(r.detached, true);
      assert.equal(r.taskId, 'bg-9');
      assert.equal(r.code, null);
      assert.ok(Date.now() - t0 < 1400, `应在约 300ms 返回，实际 ${Date.now() - t0}ms`);
    });
  });
  await exited;
  assert.equal(exitCode, 0);
  assert.match(data, /slow-done/, '转后台后的输出继续收集');
});

test('工具层：run_command 转后台登记成任务；background_task wait/output/list；子代理工具表没有 background_task', async () => {
  permsMod.setMode('full'); // 审批自动放行（这里测的是后台机制，不是审批）
  const bg = createBgTaskManager();
  const tools = createAgentTools({ repoRoot: process.cwd(), sessionId: 'sess-a', bgTasks: bg, commandYieldMs: 300, permissions: { noteTarget() {}, commandPrefix: (c) => permsMod.commandPrefix(c), consumeGrant: permsMod.consumeGrant, sessionAllowed: permsMod.sessionAllowed, requestApproval: permsMod.requestApproval } });
  const r = await tools.run_command({ command: sleepCmd(1200, 'bg-finished') }, {});
  assert.equal(r.detached, true, JSON.stringify(r).slice(0, 300));
  assert.match(r.note, /已转为后台任务 bg-1.*不要轮询/);
  const list = await tools.background_task({ action: 'list' });
  assert.equal(list.tasks[0].status, 'running');
  const w = await tools.background_task({ action: 'wait', id: 'bg-1', timeout_ms: 10000 });
  assert.equal(w.status, 'done');
  assert.match(w.result, /bg-finished/);
  assert.equal(bg.hasUndelivered('sess-a'), false, '原地等到的结果不再重复通知');
  const out = await tools.background_task({ action: 'output', id: 'bg-1' });
  assert.match(out.output, /bg-finished/);
  // yield_ms:0 = 一直等
  const r2 = await tools.run_command({ command: sleepCmd(600, 'waited'), yield_ms: 0 }, {});
  assert.equal(r2.code, 0);
  assert.match(r2.stdout, /waited/);
  // 别的会话看不到
  const other = createAgentTools({ repoRoot: process.cwd(), sessionId: 'sess-b', bgTasks: bg, permissions: { noteTarget() {}, commandPrefix: (c) => permsMod.commandPrefix(c), consumeGrant: permsMod.consumeGrant, sessionAllowed: permsMod.sessionAllowed, requestApproval: permsMod.requestApproval } });
  assert.match((await other.background_task({ action: 'output', id: 'bg-1' })).error, /没有这个后台任务/);
  // 没有 bgTasks（子代理 / 工作流）：命令照旧前台等，工具表没有 background_task
  const sub = createAgentTools({ repoRoot: process.cwd() });
  assert.equal(sub.background_task, undefined);
  assert.ok(AGENT_TOOLS_SCHEMA.some((s) => s.function.name === 'background_task'));
  assert.ok(!SUBAGENT_TOOLS_SCHEMA.some((s) => s.function.name === 'background_task'));
  const spawnSchema = AGENT_TOOLS_SCHEMA.find((s) => s.function.name === 'spawn_agent');
  assert.equal(spawnSchema.function.parameters.properties.background.type, 'boolean');
  assert.match(spawnSchema.function.description, /主动用后台子代理/);
});

test('全链路：命令转后台 → 模型结束本轮 → 完成通知界面 → 下一轮把结果注入给模型；后台子代理不阻塞主回合', async () => {
  const seen = []; // 每个主请求的最后几条消息
  let subCalls = 0;
  let releaseResearch;
  const researchReady = new Promise((resolve) => { releaseResearch = resolve; });
  const gw = await startGateway({
    mode: 'script',
    respond: async (body, { kind }) => {
      const msgs = body.messages;
      const last = msgs[msgs.length - 1];
      if (kind === 'subagent') {
        subCalls++;
        if (last.role === 'tool') {
          await researchReady;
          return { content: '子代理报告：仓库里有 3 处调用。' };
        }
        return { toolCalls: [{ name: 'list_dir', args: {} }] };
      }
      if (kind !== 'main') return null;
      const users = msgs.filter((m) => m.role === 'user').map((m) => String(m.content));
      seen.push(users.slice(-3));
      if (users.some((u) => u.startsWith('【后台任务】')) && users.at(-1)?.startsWith('【')) return { content: '已查看后台结果。' };
      const q = users.filter((u) => !u.startsWith('【')).at(-1) || '';
      if (q.includes('跑脚本')) {
        if (last.role === 'tool') { return { content: '脚本还在后台跑，跑完我再看。' }; }
        const command = `${NODE} -e "const fs=require('node:fs');const timer=setInterval(()=>{if(fs.existsSync('ready.flag')){console.log('SCRIPT-RESULT-42');process.exit(0)}},50);setTimeout(()=>{clearInterval(timer);process.exit(2)},30000)"`;
        return { toolCalls: [{ name: 'run_command', args: { command, yield_ms: 300 } }] };
      }
      if (q.includes('后台调研')) {
        if (last.role === 'tool') return { content: '已派后台子代理去查，你可以继续问别的。' };
        return { toolCalls: [{ name: 'spawn_agent', args: { description: '查调用', prompt: '找出所有调用 foo 的地方', background: true } }] };
      }
      return { content: '收到。' };
    }
  });
  const sim = await createSimClient({ label: 'bg-tasks', gateway: gw, config: { permissionMode: 'full' } });
  sim.backend().startDurableRuns();
  const done = [];
  const off = sim.onWin((ch, p) => { if (ch === 'finalcheck:bg-task-done') done.push(p); });
  try {
    const s = await sim.newSession();
    const r1 = await sim.send(s, '帮我跑脚本');
    assert.match(r1.answer, /后台跑/);
    const listed = await sim.invoke('finalcheck:bg-tasks-list', s);
    assert.equal(listed.tasks[0].kind, 'command');
    assert.equal(listed.tasks[0].status, 'running', '主回合完成时，后台命令仍在等测试释放');
    writeFileSync(path.join(sim.projectDir, 'ready.flag'), '');
    // 等脚本结束：会话空闲 → 通知界面
    const deadline = Date.now() + 8000;
    while (!done.length && Date.now() < deadline) await new Promise((r) => setTimeout(r, 50));
    assert.equal(done[0]?.sessionId, s, '空闲时完成仍推送被动通知');
    // 主进程调度后续回合，界面没有代发消息。
    let injected;
    while (!injected && Date.now() < deadline + 8000) {
      injected = seen.flat().find((u) => u.startsWith('【后台任务完成】') && u.includes('SCRIPT-RESULT-42'));
      if (!injected) await new Promise((r) => setTimeout(r, 50));
    }
    assert.ok(injected, JSON.stringify(seen.at(-1)));
    assert.match(injected, /SCRIPT-RESULT-42/);
    assert.match(injected, /退出码 0/);
    assert.equal((await sim.invoke('finalcheck:bg-tasks-list', s)).pending, false);

    // 后台子代理：主回合立刻结束（子代理 800ms 后才交报告）
    const settledAt = Date.now() + 8000;
    while (Date.now() < settledAt) {
      const history = (await sim.loadSession(s)).messages;
      const active = await sim.invoke('finalcheck:agent-run-state', s);
      if (!active && history.some((message) => message.role === 'assistant' && message.content === '已查看后台结果。')) break;
      await new Promise((r) => setTimeout(r, 50));
    }
    const autoHistory = (await sim.loadSession(s)).messages;
    assert.ok(autoHistory.some((message) => message.role === 'assistant' && message.content === '已查看后台结果。'));
    assert.ok(autoHistory.some((message) => message.role === 'user' && message.source === 'background-task'));
    assert.equal(await sim.invoke('finalcheck:agent-run-state', s), null);
    const r2 = await sim.send(s, '后台调研一下 foo');
    assert.match(r2.answer, /后台子代理/);
    releaseResearch();
    const d2 = Date.now() + 10000;
    while ((await sim.invoke('finalcheck:bg-tasks-list', s)).tasks.find((x) => x.kind === 'agent')?.status !== 'done' && Date.now() < d2) {
      await new Promise((r) => setTimeout(r, 50));
    }
    assert.ok(subCalls >= 2, '子代理确实跑了');
    let inj2;
    while (!inj2 && Date.now() < d2 + 8000) {
      inj2 = seen.flat().find((u) => u.includes('子代理「查调用」') && u.includes('仓库里有 3 处调用'));
      if (!inj2) await new Promise((r) => setTimeout(r, 50));
    }
    assert.ok(inj2, JSON.stringify(seen.at(-1)));
    assert.match(inj2, /仓库里有 3 处调用/);
  } finally {
    releaseResearch();
    off();
    await sim.backend()?.shutdown?.();
    await sim.close();
    await gw.close?.();
  }
});

test('全链路：主 agent 中途给后台子代理改方向（background_task steer）→ 直接中断当前这一轮，用新指示开新回合', async () => {
  const subBodies = [];      // 每一轮子代理请求的 messages
  const firstReady = { release: null };
  const firstHold = new Promise((r) => { firstReady.release = r; });
  const gw = await startGateway({
    mode: 'script',
    respond: async (body, { kind }) => {
      const msgs = body.messages;
      const last = msgs[msgs.length - 1];
      if (kind === 'subagent') {
        subBodies.push(msgs);
        if (subBodies.length === 1) {
          await firstHold; // 第一轮子代理卡在请求里（hang），等主 agent 来 steer 把它打断
          return { hang: true };
        }
        // 新回合首轮会强制 tool_choice=required（取证要求）：先回一个工具调用，再回正文
        if (subBodies.length === 2) return { toolCalls: [{ name: 'list_dir', args: {} }] };
        return { content: '按新指示改成查 B 了' };
      }
      if (kind !== 'main') return null;
      const users = msgs.filter((m) => m.role === 'user').map((m) => String(m.content));
      const q = users.filter((u) => !u.startsWith('【')).at(-1) || '';
      if (q.includes('后台调研')) {
        if (last.role === 'tool') return { content: '已派后台子代理。' };
        return { toolCalls: [{ name: 'spawn_agent', args: { description: '查调用', prompt: '找出所有调用 foo 的地方', background: true } }] };
      }
      if (q.includes('改查 B')) {
        if (last.role === 'tool') return { content: '已让它改方向。' };
        return { toolCalls: [{ name: 'background_task', args: { action: 'steer', id: 'bg-1', message: '别查 A 了，改查 B' } }] };
      }
      return { content: '收到。' };
    }
  });
  const sim = await createSimClient({ label: 'bg-steer', gateway: gw, config: { permissionMode: 'full' } });
  try {
    const s = await sim.newSession();
    const r1 = await sim.send(s, '后台调研一下 foo');
    assert.match(r1.answer, /后台子代理/);
    const listed = await sim.invoke('finalcheck:bg-tasks-list', s);
    const sub = listed.tasks.find((x) => x.kind === 'agent');
    assert.ok(sub, '后台子代理已登记');
    // 主 agent 让子代理改方向：bgTasks.steer → steerFn → ac.abort() → 中断 + 新回合
    const r2 = await sim.send(s, '让那个子代理改查 B');
    assert.match(r2.answer, /改方向/);
    firstReady.release();
    const deadline = Date.now() + 10000;
    while (subBodies.length < 2 && Date.now() < deadline) await new Promise((r) => setTimeout(r, 50));
    assert.ok(subBodies.length >= 2, '第一轮被中断后，子代理开了新的一轮（第二个请求）');
    const firstUser = String(subBodies[0].find((m) => m.role === 'user')?.content || '');
    assert.ok(!firstUser.includes('中途改方向'), '第一轮还是原任务');
    const newRound = subBodies[1];
    const secondUser = String(newRound.find((m) => m.role === 'user')?.content || '');
    assert.ok(secondUser.includes('【中途改方向】'), '新回合的提示要标明是中途改方向：' + secondUser.slice(0, 120));
    assert.ok(secondUser.includes('别查 A 了，改查 B'), '新回合要带上新指示');
    assert.ok(secondUser.includes('找出所有调用 foo 的地方'), '新回合要带上原任务');
    assert.ok(!newRound.some((m) => m.role === 'tool'), '新回合是干净上下文（不带上一轮的工具消息）');
    // 等子代理结束，确认状态 done（不是 failed / stopped）
    const d2 = Date.now() + 10000;
    while ((await sim.invoke('finalcheck:bg-tasks-list', s)).tasks.find((x) => x.kind === 'agent')?.status !== 'done' && Date.now() < d2) {
      await new Promise((r) => setTimeout(r, 50));
    }
    const after = (await sim.invoke('finalcheck:bg-tasks-list', s)).tasks.find((x) => x.kind === 'agent');
    assert.equal(after?.status, 'done');
  } finally {
    firstReady.release();
    await sim.backend()?.shutdown?.();
    await sim.close();
    await gw.close?.();
  }
});

test('全链路：被 steer 的后台子代理，新一轮还在跑时 transcript 的 done 必须是 false（面板不提前停轮询）', async () => {
  const subBodies = [];
  const firstReady = { release: null };
  const firstHold = new Promise((r) => { firstReady.release = r; });
  const secondReady = { release: null };
  const secondHold = new Promise((r) => { secondReady.release = r; });
  const gw = await startGateway({
    mode: 'script',
    respond: async (body, { kind }) => {
      const msgs = body.messages;
      const last = msgs[msgs.length - 1];
      if (kind === 'subagent') {
        subBodies.push(msgs);
        if (subBodies.length === 1) { await firstHold; return { hang: true }; }
        if (subBodies.length === 2) { await secondHold; return { toolCalls: [{ name: 'list_dir', args: {} }] }; }
        return { content: '按新指示改成查 B 了' };
      }
      if (kind !== 'main') return null;
      const users = msgs.filter((m) => m.role === 'user').map((m) => String(m.content));
      const q = users.filter((u) => !u.startsWith('【')).at(-1) || '';
      if (q.includes('后台调研')) {
        if (last.role === 'tool') return { content: '已派后台子代理。' };
        return { toolCalls: [{ name: 'spawn_agent', args: { description: '查调用', prompt: '找出所有调用 foo 的地方', background: true } }] };
      }
      if (q.includes('改查 B')) {
        if (last.role === 'tool') return { content: '已让它改方向。' };
        return { toolCalls: [{ name: 'background_task', args: { action: 'steer', id: 'bg-1', message: '别查 A 了，改查 B' } }] };
      }
      return { content: '收到。' };
    }
  });
  const sim = await createSimClient({ label: 'bg-steer-done', gateway: gw, config: { permissionMode: 'full' } });
  try {
    const s = await sim.newSession();
    await sim.send(s, '后台调研一下 foo');
    const sub = (await sim.invoke('finalcheck:bg-tasks-list', s)).tasks.find((x) => x.kind === 'agent');
    assert.ok(sub?.agentId, '后台子代理已登记，带 agentId');
    await sim.send(s, '让那个子代理改查 B');
    firstReady.release();
    const d1 = Date.now() + 10000;
    while (subBodies.length < 2 && Date.now() < d1) await new Promise((r) => setTimeout(r, 50));
    assert.ok(subBodies.length >= 2, '第一轮被中断后开了新回合');
    // 新回合卡在模型请求里（还在跑）：这时 transcript 不能是 done
    const mid = await sim.invoke('finalcheck:workflow-step', s, sub.agentId);
    assert.ok(mid, 'workflow-step 能读到子代理的 transcript');
    assert.equal(mid.done, false, '新回合仍在跑时 done 必须为 false（否则面板停止轮询、显示已完成）');
    secondReady.release();
    let status = '';
    const d2 = Date.now() + 10000;
    while (Date.now() < d2) {
      status = (await sim.invoke('finalcheck:bg-tasks-list', s)).tasks.find((x) => x.kind === 'agent')?.status || '';
      if (status === 'done') break;
      await new Promise((r) => setTimeout(r, 50));
    }
    assert.equal(status, 'done');
    const end = await sim.invoke('finalcheck:workflow-step', s, sub.agentId);
    assert.equal(end?.done, true, '子代理真的结束后 done 才变 true');
  } finally {
    firstReady.release();
    secondReady.release();
    await sim.backend()?.shutdown?.();
    await sim.close();
    await gw.close?.();
  }
});

test('全链路：worktree 隔离的后台子代理被 steer 后，新回合同一个 worktree（分支与路径不变）', async () => {
  const firstReady = { release: null };
  const firstHold = new Promise((r) => { firstReady.release = r; });
  let round1Sys = '';
  let round2Sys = '';
  const gw = await startGateway({
    mode: 'script',
    respond: async (body, { kind }) => {
      const msgs = body.messages;
      const last = msgs[msgs.length - 1];
      if (kind === 'subagent') {
        const sys = String(msgs.find((m) => m.role === 'system')?.content || '');
        const isRound2 = msgs.some((m) => m.role === 'user' && String(m.content || '').includes('中途改方向'));
        if (!isRound2) {
          round1Sys = sys;
          await firstHold;
          return { hang: true };
        }
        round2Sys = sys;
        if (last.role === 'tool') return { content: '改好了' };
        return { toolCalls: [{ name: 'list_dir', args: {} }] };
      }
      if (kind !== 'main') return null;
      const users = msgs.filter((m) => m.role === 'user').map((m) => String(m.content));
      const q = users.filter((u) => !u.startsWith('【')).at(-1) || '';
      if (q.includes('后台改文件')) {
        if (last.role === 'tool') return { content: '已派后台子代理。' };
        return { toolCalls: [{ name: 'spawn_agent', args: { description: '改文件', prompt: '写点东西', type: 'general', isolation: 'worktree', background: true } }] };
      }
      if (q.includes('换个方向')) {
        if (last.role === 'tool') return { content: '已让它改方向。' };
        return { toolCalls: [{ name: 'background_task', args: { action: 'steer', id: 'bg-1', message: '换个方向' } }] };
      }
      return { content: '收到。' };
    }
  });
  const sim = await createSimClient({ label: 'bg-steer-wt', gateway: gw, config: { permissionMode: 'full' }, project: { name: 'wtproj', files: { 'a.txt': 'main' } } });
  const g = (cwd, ...a) => execFileSync('git', a, { cwd, encoding: 'utf8' });
  try {
    g(sim.projectDir, 'init', '-q');
    g(sim.projectDir, '-c', 'user.name=t', '-c', 'user.email=t@t', 'add', '-A');
    g(sim.projectDir, '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '-m', 'init');
    const s = await sim.newSession();
    await sim.send(s, '后台改文件');
    const sub = (await sim.invoke('finalcheck:bg-tasks-list', s)).tasks.find((x) => x.kind === 'agent');
    assert.ok(sub?.agentId, '后台子代理已登记');
    await sim.send(s, '让它换个方向');
    firstReady.release();
    let status = '';
    const d2 = Date.now() + 10000;
    while (Date.now() < d2) {
      status = (await sim.invoke('finalcheck:bg-tasks-list', s)).tasks.find((x) => x.kind === 'agent')?.status || '';
      if (status === 'done') break;
      await new Promise((r) => setTimeout(r, 50));
    }
    assert.equal(status, 'done');
    assert.match(round1Sys, /隔离工作区/, '第一轮应该在隔离 worktree 里跑');
    const m1 = round1Sys.match(/git worktree 里工作：(.+?)（分支 (.+?)）/);
    assert.ok(m1, '第一轮提示词带 worktree 路径与分支：' + round1Sys.slice(0, 200));
    const m2 = round2Sys.match(/git worktree 里工作：(.+?)（分支 (.+?)）/);
    assert.ok(m2, '新回合也要在隔离工作区里（不能退回主工作区）：' + round2Sys.slice(0, 200));
    assert.equal(m2[1], m1[1], 'steer 重开的新回合必须复用同一个 worktree 路径');
    assert.equal(m2[2], m1[2], '分支也不能变（不能换一个新 worktree）');
  } finally {
    firstReady.release();
    await sim.backend()?.shutdown?.();
    await sim.close();
    await gw.close?.();
  }
});

test('界面：胶囊统计与面板保留，后台任务由主进程安排只读续跑', () => {
  assert.deepEqual(bgChipSummary([{ status: 'running' }, { status: 'failed' }, { status: 'done' }]), { total: 3, running: 1, failed: 1, done: 2 });
  const ml = readFileSync(new URL('../desktop/src/renderer/components/MessageList.jsx', import.meta.url), 'utf8');
  assert.match(ml, /top=\{activeId \? <BgTasksPanel/);
  const app = readFileSync(new URL('../desktop/src/renderer/App.jsx', import.meta.url), 'utf8');
  assert.doesNotMatch(app, /onBgTaskDone\(|bgAuto: true/);
  const main = readFileSync(new URL('../desktop/src/main/ipc/ipc-agent.mjs', import.meta.url), 'utf8');
  assert.match(main, /queueBackground\(task.sessionId\)/);
  assert.match(main, /kind: 'background'/);
});


test('账本：后台子代理中途改方向（steer）= 调 steerFn 中断重开；后台命令 / 已结束 / 没注入 steerFn → 报错', () => {
  const m = createBgTaskManager();
  const calls = [];
  const a = m.start({ sessionId: 's1', kind: 'agent', title: '调研 X', stop() {}, steer: (msg) => calls.push(msg) });
  const r1 = m.steer(a.id, '改成只看 C 盘');
  assert.deepEqual(r1, { ok: true, steering: true });
  assert.deepEqual(calls, ['改成只看 C 盘'], 'steer 把新指示交给 steerFn（由它 abort 并重开）');
  assert.equal(m.get(a.id).status, 'running', 'steer 本身不改任务状态（重开由调用方接管）');
  // 空消息 / 后台命令 / 已结束 / 不存在 / 没注入 steerFn → 明确报错
  assert.match(m.steer(a.id, '   ').error, /不能为空/);
  const c = m.start({ sessionId: 's1', kind: 'command', title: 'npm test' });
  assert.match(m.steer(c.id, 'x').error, /只有后台子代理/);
  const noFn = m.start({ sessionId: 's1', kind: 'agent', title: '无 steerFn' });
  assert.match(m.steer(noFn.id, 'x').error, /不支持中途改方向/);
  m.finish(a.id, { status: 'done', result: '完了' });
  assert.match(m.steer(a.id, 'x').error, /已经结束/);
  assert.match(m.steer('bg-999', 'x').error, /没有这个后台任务/);
});

test('工具层：background_task steer 调 bgTasks.steer（中断重开），不是收件箱', async () => {
  permsMod.setMode('full');
  const bg = createBgTaskManager();
  const tools = createAgentTools({ repoRoot: process.cwd(), sessionId: 'sess-steer', bgTasks: bg, permissions: { noteTarget() {}, commandPrefix: (c) => permsMod.commandPrefix(c), consumeGrant: permsMod.consumeGrant, sessionAllowed: permsMod.sessionAllowed, requestApproval: permsMod.requestApproval } });
  const steered = [];
  const sub = bg.start({ sessionId: 'sess-steer', kind: 'agent', title: '调研', stop() {}, steer: (msg) => steered.push(msg) });
  const r = await tools.background_task({ action: 'steer', id: sub.id, message: '别查 A 了，改查 B' });
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.equal(r.steering, true);
  assert.deepEqual(steered, ['别查 A 了，改查 B']);
  assert.match(r.note, /中断/);
  assert.match((await tools.background_task({ action: 'steer', id: sub.id })).error, /需要 message/);
  // schema 里 action 枚举含 steer、message 字段存在
  const schema = AGENT_TOOLS_SCHEMA.find((s) => s.function.name === 'background_task');
  assert.ok(schema.function.parameters.properties.action.enum.includes('steer'));
  assert.ok(schema.function.parameters.properties.message);
});

// 0.33.7：「完成就是完成，中断是中断」——停掉的任务记下是谁停的；面板终端窗口要显示真实命令
test('0.33.7 账本：stopped 记录是谁中断的（你 / AI），命令原文保留给终端窗口', () => {
  const m = createBgTaskManager();
  const a = m.start({ sessionId: 's', title: 'npm run dev', command: 'npm run dev -- --port 5173', stop() {} });
  assert.equal(m.get(a.id).command, 'npm run dev -- --port 5173');
  assert.ok(!m.get(a.id).stoppedBy);
  m.stop(a.id);
  assert.equal(m.get(a.id).stoppedBy, 'user');
  assert.match(m.takeUndelivered('s')[0].notice, /已中断/);
  const b = m.start({ sessionId: 's', title: 'x', stop() {} });
  m.stop(b.id, { by: 'model' });
  assert.equal(m.get(b.id).stoppedBy, 'model');
  const c = m.start({ sessionId: 's', title: 'y', command: 'z'.repeat(9000) });
  assert.ok(m.get(c.id).command.length <= 4000, '命令原文有上限');
});

test('0.33.7 tailLogFile：按偏移读新增内容，stop 时补读最后一段', async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'fc-tail-'));
  const f = path.join(dir, 'a.log');
  writeFileSync(f, 'one\n');
  let got = '';
  const tail = tailLogFile(f, (s) => { got += s; }, { intervalMs: 50 });
  await new Promise((r) => setTimeout(r, 150));
  assert.equal(got, 'one\n');
  appendFileSync(f, 'two\n');
  appendFileSync(f, 'three-final\n');
  tail.stop();
  assert.equal(got, 'one\ntwo\nthree-final\n', '不重复、不漏');
  rmSync(dir, { recursive: true, force: true });
});

test('0.33.7 background:true 的常驻服务：输出写进日志并送到面板（以前是 no output），很快报错退出也能看到错误和退出码', async () => {
  let data = '';
  let logFile = '';
  const exited = new Promise((resolve) => {
    void runCommandWithSignal(`${NODE} -e "console.log('server listening on 5173');console.error('boom: port in use');process.exit(3)"`, {
      background: true,
      onDetach: (info) => {
        logFile = info.logFile;
        return { taskId: 'bg-s', note: 'n', onData: (s) => { data += s; }, onExit: (c) => resolve(c) };
      }
    });
  });
  const code = await exited;
  assert.equal(code, 3);
  assert.ok(logFile.includes('finalcheck-bg-logs'), logFile);
  assert.match(data, /server listening on 5173/);
  assert.match(data, /boom: port in use/);
});

test('0.33.7 终端窗口文本：去掉 ANSI 颜色码；回车覆盖的进度行只留最后一版', () => {
  assert.equal(cleanTerminalText('\x1b[32m✓ built\x1b[0m in 2s'), '✓ built in 2s');
  assert.equal(cleanTerminalText('a\r\nb'), 'a\nb');
  assert.equal(cleanTerminalText('10%\r55%\r100%\ndone'), '100%\ndone');
  assert.equal(cleanTerminalText('\x1b]0;title\x07hi'), 'hi');
  assert.equal(cleanTerminalText(null), '');
  const panel = readFileSync(new URL('../desktop/src/renderer/components/BgTasksPanel.jsx', import.meta.url), 'utf8');
  assert.match(panel, /data-testid="bg-task-terminal"/);
  assert.match(panel, /已中断（你）/);
  assert.match(panel, /已中断（AI）/);
  assert.ok(!panel.includes("'(no output)'"), '不再显示空洞的 (no output)');
});
