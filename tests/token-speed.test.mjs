import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { consumeStream, estimateStreamTokens } from '../desktop/src/main/agent-stream.mjs';
import {
  formatTokPerSec,
  buildTokenSpeedTooltip,
  resetTokenSpeed,
  setTokenSpeed,
  settleTokenSpeed,
  getTokenSpeed,
  dropTokenSpeed
} from '../desktop/src/renderer/lib/token-speed.mjs';
import { dispatchAgentEventRest } from '../desktop/src/renderer/app/use-agent-events.mjs';
import { setLanguage, t, hasTranslation } from '../desktop/src/renderer/i18n/core.mjs';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (rel) => readFileSync(path.join(repoRoot, rel), 'utf8');

function makeTimedSseResponse(steps) {
  const enc = new TextEncoder();
  let i = 0;
  return {
    body: {
      getReader() {
        return {
          async read() {
            if (i >= steps.length) return { done: true, value: undefined };
            const { delayMs = 0, chunk } = steps[i++];
            if (delayMs > 0) await new Promise((r) => setTimeout(r, delayMs));
            return { done: false, value: enc.encode(chunk) };
          }
        };
      }
    }
  };
}

const sse = (obj) => `data: ${JSON.stringify(obj)}\n\n`;

test('estimateStreamTokens: CJK 1 字≈1 token，非 CJK 4 字符≈1 token', () => {
  assert.equal(estimateStreamTokens(''), 0);
  assert.equal(estimateStreamTokens(null), 0);
  assert.equal(estimateStreamTokens('你好世界'), 4);
  assert.equal(estimateStreamTokens('abcdefgh'), 2);
  assert.equal(estimateStreamTokens('你好abcd'), 3);
});

test('consumeStream: 流式节流发射实时 token-speed，流结束用真实 usage.completion_tokens 精确校准', async () => {
  const events = [];
  const res = makeTimedSseResponse([
    { delayMs: 40, chunk: sse({ choices: [{ delta: { reasoning_content: '思考一下' } }] }) },
    { delayMs: 50, chunk: sse({ choices: [{ delta: { content: 'Hello world! ' } }] }) },
    { delayMs: 130, chunk: sse({ choices: [{ delta: { content: '这是第二段中文输出内容。' } }] }) },
    { delayMs: 80, chunk: sse({ choices: [{ delta: { content: 'throttled chunk' } }] }) },
    { delayMs: 200, chunk: sse({ choices: [{ delta: { content: '第三段内容继续流式输出' } }] }) },
    { delayMs: 20, chunk: sse({ usage: { prompt_tokens: 100, completion_tokens: 120 }, choices: [{ delta: {}, finish_reason: 'stop' }] }) }
  ]);

  const out = await consumeStream(res, () => {}, (ev) => events.push(ev), new AbortController());
  assert.equal(out.usage.completion_tokens, 120);

  const speedEvents = events.filter((e) => e.kind === 'token-speed');
  const liveEvents = speedEvents.filter((e) => e.live === true);
  const finalEvents = speedEvents.filter((e) => e.live === false);

  assert.ok(liveEvents.length >= 1, '流式过程应按节流发射实时速度');
  for (const ev of liveEvents) {
    assert.equal(ev.estimated, true);
    assert.ok(ev.tokPerSec > 0);
    assert.ok(ev.outputTokens > 0);
    assert.ok(ev.elapsedMs >= 150);
    assert.ok(ev.ttftMs >= 20, 'TTFT 应反映首字等待延迟');
  }

  assert.equal(finalEvents.length, 1, '流结束应发射 1 次终态速度');
  const fin = finalEvents[0];
  assert.equal(fin.live, false);
  assert.equal(fin.estimated, false, '有 usage.completion_tokens 时应标记为实测');
  assert.equal(fin.outputTokens, 120);
  assert.ok(fin.elapsedMs >= 450, '单次请求耗时应包含首字等待与完整流式耗时');
  assert.ok(fin.tokPerSec > 0 && fin.tokPerSec < 400);
});

test('consumeStream: 网关瞬间攒包突发（genMs 极短但请求真实耗时较长）不会算出 759+ tok/s 虚高', async () => {
  const burstEvents = [];
  const burstRes = makeTimedSseResponse([
    { delayMs: 500, chunk: sse({ choices: [{ delta: { content: '网关缓存后瞬间吐出的整段回复内容' } }] }) },
    { delayMs: 5, chunk: sse({ usage: { prompt_tokens: 200, completion_tokens: 120 }, choices: [{ delta: {}, finish_reason: 'stop' }] }) }
  ]);
  await consumeStream(burstRes, () => {}, (ev) => burstEvents.push(ev), new AbortController());
  const burstFin = burstEvents.filter((e) => e.kind === 'token-speed' && e.live === false);
  assert.equal(burstFin.length, 1);
  assert.ok(burstFin[0].elapsedMs >= 450, `应按整次请求真实耗时统计，实得 ${burstFin[0].elapsedMs}ms`);
  assert.ok(burstFin[0].tokPerSec < 350, `攒包突发不应算出虚高速度，实得 ${burstFin[0].tokPerSec} tok/s`);

  const preHeaderEvents = [];
  const preHeaderRes = makeTimedSseResponse([
    { delayMs: 5, chunk: sse({ choices: [{ delta: { content: 'buffered reply' } }] }) },
    { delayMs: 5, chunk: sse({ usage: { prompt_tokens: 200, completion_tokens: 180 }, choices: [{ delta: {}, finish_reason: 'stop' }] }) }
  ]);
  await consumeStream(preHeaderRes, () => {}, (ev) => preHeaderEvents.push(ev), new AbortController(), null, {
    requestStartAt: Date.now() - 1200
  });
  const preFin = preHeaderEvents.filter((e) => e.kind === 'token-speed' && e.live === false);
  assert.equal(preFin.length, 1);
  assert.ok(preFin[0].elapsedMs >= 1150, `应计入 fetch 发起到流结束的真实耗时，实得 ${preFin[0].elapsedMs}ms`);
  assert.ok(preFin[0].tokPerSec > 80 && preFin[0].tokPerSec < 200, `速度应贴近真实 ~150 tok/s，实得 ${preFin[0].tokPerSec}`);
});

test('consumeStream: 无 usage 时使用估算兜底，支持 output_tokens / 裸 JSON / aborted 终态校准且回调异常不中断流', async () => {
  const estEvents = [];
  const resNoUsage = makeTimedSseResponse([
    { delayMs: 10, chunk: sse({ choices: [{ delta: { content: '测试输出' } }] }) },
    { delayMs: 60, chunk: sse({ choices: [{ delta: { tool_calls: [{ index: 0, id: 'c1', function: { name: 'read', arguments: '{"path":"src/index.js"}' } }] } }] }) }
  ]);
  await consumeStream(resNoUsage, () => {}, (ev) => estEvents.push(ev), new AbortController());
  const finEst = estEvents.filter((e) => e.kind === 'token-speed' && e.live === false);
  assert.equal(finEst.length, 1);
  assert.equal(finEst[0].estimated, true);
  assert.equal(finEst[0].outputTokens, estimateStreamTokens('测试输出{"path":"src/index.js"}'));

  const rawEvents = [];
  const rawPayload = JSON.stringify({
    usage: { output_tokens: 48 },
    choices: [{ finish_reason: 'stop', message: { content: 'raw json reply' } }]
  });
  const rawOut = await consumeStream(makeTimedSseResponse([{ delayMs: 20, chunk: rawPayload }]), () => {}, (ev) => rawEvents.push(ev), null);
  assert.equal(rawOut.content, 'raw json reply');
  const finRaw = rawEvents.filter((e) => e.kind === 'token-speed' && e.live === false);
  assert.equal(finRaw.length, 1);
  assert.equal(finRaw[0].estimated, false);
  assert.equal(finRaw[0].outputTokens, 48);

  const ctl = new AbortController();
  const abortEvents = [];
  let readCount = 0;
  const enc = new TextEncoder();
  const abortRes = {
    body: {
      getReader() {
        return {
          async read() {
            readCount++;
            if (readCount === 1) return { done: false, value: enc.encode(sse({ choices: [{ delta: { content: '已生成的一段中文' } }] })) };
            ctl.abort();
            const err = new Error('Aborted');
            err.name = 'AbortError';
            throw err;
          },
          cancel() {}
        };
      }
    }
  };
  const abortOut = await consumeStream(abortRes, () => {}, (ev) => abortEvents.push(ev), ctl);
  assert.equal(abortOut.aborted, true);
  const finAbort = abortEvents.filter((e) => e.kind === 'token-speed' && e.live === false);
  assert.equal(finAbort.length, 1);
  assert.equal(finAbort[0].estimated, true);
  assert.ok(finAbort[0].outputTokens > 0);

  const throwingRes = makeTimedSseResponse([
    { delayMs: 10, chunk: sse({ choices: [{ delta: { content: 'safe output' } }] }) }
  ]);
  const safeOut = await consumeStream(throwingRes, () => {}, (ev) => {
    if (ev.kind === 'token-speed') throw new Error('boom');
  }, new AbortController());
  assert.equal(safeOut.content, 'safe output');
});

test('token-speed.mjs: formatTokPerSec 与 buildTokenSpeedTooltip（纯单语中英文，含累计输出/模型耗时/请求次数/首字）', () => {
  assert.equal(formatTokPerSec(179.54), '179.5 tok/s');
  assert.equal(formatTokPerSec(42), '42.0 tok/s');
  assert.equal(formatTokPerSec(1000), '1000 tok/s');
  assert.equal(formatTokPerSec(1284.7), '1285 tok/s');
  assert.equal(formatTokPerSec(0), '');
  assert.equal(formatTokPerSec(-5), '');
  assert.equal(formatTokPerSec(NaN), '');
  assert.equal(formatTokPerSec(Infinity), '');
  assert.equal(formatTokPerSec(null), '');

  const prevLang = 'zh';
  setLanguage('zh');
  const zhLive = buildTokenSpeedTooltip({ tokPerSec: 179.5, outputTokens: 320, elapsedMs: 1780, ttftMs: 420, requests: 2, live: true, estimated: true }, t);
  assert.match(zhLive, /本轮平均速度（实时估算）：179\.5 tok\/s/);
  assert.match(zhLive, /累计输出 320 tokens/);
  assert.match(zhLive, /模型耗时 1\.78s/);
  assert.match(zhLive, /2 次请求/);
  assert.match(zhLive, /首字 420ms/);

  const zhMeasured = buildTokenSpeedTooltip({ tokPerSec: 1250, outputTokens: 500, elapsedMs: 400, ttftMs: 1200, requests: 1, live: false, estimated: false }, t);
  assert.match(zhMeasured, /本轮平均速度（实测）：1250 tok\/s/);
  assert.match(zhMeasured, /模型耗时 400ms/);
  assert.match(zhMeasured, /1 次请求/);
  assert.match(zhMeasured, /首字 1\.20s/);

  setLanguage('en');
  const enMeasured = buildTokenSpeedTooltip({ tokPerSec: 88.2, outputTokens: 200, elapsedMs: 2270, ttftMs: 310, requests: 1, live: false, estimated: false }, t);
  assert.match(enMeasured, /Turn average speed \(measured\): 88\.2 tok\/s/);
  assert.match(enMeasured, /Total output 200 tokens/);
  assert.match(enMeasured, /Model time 2\.27s/);
  assert.match(enMeasured, /1 request\b/);
  assert.match(enMeasured, /TTFT 310ms/);
  assert.doesNotMatch(enMeasured, /[\u4e00-\u9fff：（）]/, '英文提示不应混入中文字符或中文标点');

  const enMulti = buildTokenSpeedTooltip({ tokPerSec: 81.7, outputTokens: 380, elapsedMs: 4650, ttftMs: 300, requests: 3, live: true, estimated: true }, t);
  assert.match(enMulti, /Turn average speed \(live estimate\): 81\.7 tok\/s/);
  assert.match(enMulti, /3 requests/);
  assert.doesNotMatch(enMulti, /[\u4e00-\u9fff：（）]/, '英文提示不应混入中文字符或中文标点');
  setLanguage(prevLang);

  assert.equal(buildTokenSpeedTooltip(null, t), '');
  assert.equal(buildTokenSpeedTooltip({ tokPerSec: 0 }, t), '');
});

test('token-speed.mjs: 多步回合累计平均速度计算（不覆盖前序请求）、跨会话隔离与新回合重置', () => {
  let m = {};
  m = setTokenSpeed(m, 's1', { tokPerSec: 80.0, outputTokens: 80, elapsedMs: 1000, ttftMs: 300, live: true, estimated: true });
  assert.equal(getTokenSpeed(m, 's1').tokPerSec, 80.0);
  assert.equal(getTokenSpeed(m, 's1').requests, 1);
  assert.equal(getTokenSpeed(m, 's1').live, true);

  const mSame = setTokenSpeed(m, 's1', { tokPerSec: 80.0, outputTokens: 80, elapsedMs: 1000, ttftMs: 300, live: true, estimated: true });
  assert.equal(mSame, m);

  m = setTokenSpeed(m, 's1', { tokPerSec: 80.0, outputTokens: 200, elapsedMs: 2500, ttftMs: 300, live: false, estimated: false });
  assert.equal(getTokenSpeed(m, 's1').tokPerSec, 80.0);
  assert.equal(getTokenSpeed(m, 's1').outputTokens, 200);
  assert.equal(getTokenSpeed(m, 's1').elapsedMs, 2500);
  assert.equal(getTokenSpeed(m, 's1').requests, 1);
  assert.equal(getTokenSpeed(m, 's1').estimated, false);

  m = setTokenSpeed(m, 's2', { tokPerSec: 65.2, outputTokens: 30, elapsedMs: 460, ttftMs: 80, live: true, estimated: true });
  assert.equal(getTokenSpeed(m, 's1').tokPerSec, 80.0);
  assert.equal(getTokenSpeed(m, 's2').tokPerSec, 65.2);

  m = setTokenSpeed(m, 's1', { tokPerSec: 120.0, outputTokens: 60, elapsedMs: 500, ttftMs: 220, live: true, estimated: true });
  assert.equal(getTokenSpeed(m, 's1').outputTokens, 260);
  assert.equal(getTokenSpeed(m, 's1').elapsedMs, 3000);
  assert.equal(getTokenSpeed(m, 's1').tokPerSec, 86.7);
  assert.equal(getTokenSpeed(m, 's1').requests, 2);
  assert.equal(getTokenSpeed(m, 's1').ttftMs, 300, '首字耗时保留本轮首次请求 TTFT');
  assert.equal(getTokenSpeed(m, 's1').live, true);
  assert.equal(getTokenSpeed(m, 's1').estimated, true);

  m = setTokenSpeed(m, 's1', { tokPerSec: 80.0, outputTokens: 160, elapsedMs: 2000, ttftMs: 220, live: false, estimated: false });
  assert.equal(getTokenSpeed(m, 's1').outputTokens, 360);
  assert.equal(getTokenSpeed(m, 's1').elapsedMs, 4500);
  assert.equal(getTokenSpeed(m, 's1').tokPerSec, 80.0);
  assert.equal(getTokenSpeed(m, 's1').requests, 2);
  assert.equal(getTokenSpeed(m, 's1').estimated, false);

  m = setTokenSpeed(m, 's1', { tokPerSec: 200.0, outputTokens: 40, elapsedMs: 200, ttftMs: 90, live: false, estimated: false });
  assert.equal(getTokenSpeed(m, 's1').outputTokens, 400);
  assert.equal(getTokenSpeed(m, 's1').elapsedMs, 4700);
  assert.equal(getTokenSpeed(m, 's1').tokPerSec, 85.1);
  assert.equal(getTokenSpeed(m, 's1').requests, 3);

  m = settleTokenSpeed(m, 's1');
  assert.equal(getTokenSpeed(m, 's1').live, false);
  assert.equal(getTokenSpeed(m, 's1').tokPerSec, 85.1);
  assert.equal(getTokenSpeed(m, 's2').live, true);
  assert.equal(settleTokenSpeed(m, 's1'), m, '已锁定终态再次 settle 返回原引用');

  m = setTokenSpeed(m, 's1', { tokPerSec: 50.0, outputTokens: 50, elapsedMs: 1000, ttftMs: 180, live: true, estimated: true });
  assert.equal(getTokenSpeed(m, 's1').outputTokens, 50);
  assert.equal(getTokenSpeed(m, 's1').elapsedMs, 1000);
  assert.equal(getTokenSpeed(m, 's1').tokPerSec, 50.0);
  assert.equal(getTokenSpeed(m, 's1').requests, 1);

  // 新回合 resetTokenSpeed：视觉上保留上一轮最终速度（live: false, settled: true）避免等待首字期间消失，
  // 同时锁定上一轮累计器，确保新回合首个 token-speed 到达时从 0 独立累计
  const mReset = resetTokenSpeed(m, 's1');
  assert.equal(getTokenSpeed(mReset, 's1').tokPerSec, 50.0);
  assert.equal(getTokenSpeed(mReset, 's1').live, false);
  assert.equal(getTokenSpeed(mReset, 's1').settled, true);
  assert.equal(getTokenSpeed(mReset, 's2').tokPerSec, 65.2);
  assert.equal(resetTokenSpeed(mReset, 's1'), mReset, '已锁定状态再次 reset 返回原引用');

  const mNextTurn = setTokenSpeed(mReset, 's1', { tokPerSec: 120.0, outputTokens: 60, elapsedMs: 500, ttftMs: 120, live: true, estimated: true });
  assert.equal(getTokenSpeed(mNextTurn, 's1').outputTokens, 60, '新回合不应混入上一轮 tokens');
  assert.equal(getTokenSpeed(mNextTurn, 's1').elapsedMs, 500, '新回合不应混入上一轮耗时');
  assert.equal(getTokenSpeed(mNextTurn, 's1').tokPerSec, 120.0);
  assert.equal(getTokenSpeed(mNextTurn, 's1').requests, 1);
  assert.equal(getTokenSpeed(mNextTurn, 's1').live, true);
  assert.equal(getTokenSpeed(mNextTurn, 's1').settled, false);

  const mDropped = dropTokenSpeed(mReset, 's1');
  assert.equal(getTokenSpeed(mDropped, 's1'), null);
  assert.equal(dropTokenSpeed(mReset, 'missing'), mReset);
});

test('consumeStream: 纯思考（reasoning）与工具参数（tool_calls）流式阶段均按含 requestStartAt 实时更新 token-speed', async () => {
  const events = [];
  const res = makeTimedSseResponse([
    { delayMs: 20, chunk: sse({ choices: [{ delta: { reasoning_content: '先分析根因再制定修复方案' } }] }) },
    { delayMs: 260, chunk: sse({ choices: [{ delta: { reasoning: '继续深入思考边界条件与隔离逻辑' } }] }) },
    { delayMs: 260, chunk: sse({ choices: [{ delta: { tool_calls: [{ index: 0, id: 'tc1', function: { name: 'read_file', arguments: '{"path":"desktop/src/renderer/lib/token-speed.mjs"}' } }] } }] }) },
    { delayMs: 20, chunk: sse({ usage: { prompt_tokens: 80, completion_tokens: 90 }, choices: [{ delta: {}, finish_reason: 'tool_calls' }] }) }
  ]);
  await consumeStream(res, () => {}, (ev) => events.push(ev), new AbortController(), null, {
    requestStartAt: Date.now() - 300
  });
  const liveEvents = events.filter((e) => e.kind === 'token-speed' && e.live === true);
  const finalEvents = events.filter((e) => e.kind === 'token-speed' && e.live === false);
  assert.ok(liveEvents.length >= 2, `纯思考及工具参数流式阶段应持续发射 live token-speed，实得 ${liveEvents.length}`);
  assert.ok(liveEvents[0].elapsedMs >= 300, '实时耗时应计入 requestStartAt（含首字等待）');
  assert.ok(liveEvents[0].outputTokens >= estimateStreamTokens('先分析根因再制定修复方案'));
  assert.equal(finalEvents.length, 1);
  assert.equal(finalEvents[0].outputTokens, 90);
  assert.equal(finalEvents[0].estimated, false);
});

test('use-agent-events.mjs: 多步回合累计、turn-start 保留上轮占位不消失且隔离新轮、token-speed 不触发 setMessages', () => {
  let speedMap = {};
  let setMessagesCalls = 0;
  const runs = new Map([['s1', { content: '', events: [], runId: 'r1' }]]);

  const makeArgs = (ev, opts = {}) => ({
    p: { sessionId: 's1', runId: 'r1', ev },
    sid: 's1',
    ev,
    activeIdRef: { current: 's1' },
    runsRef: { current: runs },
    inflightRef: { current: new Set(['s1']) },
    ownRunIdsRef: { current: new Set(['r1']) },
    compactionRef: { current: { phase: 'idle' } },
    stoppingRef: { current: new Set() },
    stoppedRef: { current: new Set() },
    openSessionRef: { current: null },
    attachRemoteRunRef: { current: null },
    settleReattachedRunRef: { current: null },
    setRunningIds: () => {},
    setStoppingIds: () => {},
    setCompaction: () => {},
    setPlanModes: () => {},
    setMessages: () => { setMessagesCalls++; },
    ...(opts.omitSpeedSetter ? {} : { setTokenSpeedBySession: (fn) => { speedMap = fn(speedMap); } }),
    pushNoticeRef: { current: null }
  });

  dispatchAgentEventRest(makeArgs({ kind: 'turn-start', at: Date.now() }));
  const msgCallsAfterTurnStart = setMessagesCalls;
  const runEventsAfterTurnStart = runs.get('s1').events.length;

  dispatchAgentEventRest(makeArgs({
    kind: 'token-speed', tokPerSec: 100.0, outputTokens: 200, elapsedMs: 2000, ttftMs: 250, live: false, estimated: false
  }));
  dispatchAgentEventRest(makeArgs({
    kind: 'token-speed', tokPerSec: 300.0, outputTokens: 60, elapsedMs: 200, ttftMs: 80, live: false, estimated: false
  }));
  assert.equal(setMessagesCalls, msgCallsAfterTurnStart, 'token-speed 绝不能触发 setMessages 重渲染消息列表');
  assert.equal(runs.get('s1').events.length, runEventsAfterTurnStart, 'token-speed 不应污染 run.events 时间线');
  assert.equal(getTokenSpeed(speedMap, 's1')?.outputTokens, 260);
  assert.equal(getTokenSpeed(speedMap, 's1')?.elapsedMs, 2200);
  assert.equal(getTokenSpeed(speedMap, 's1')?.tokPerSec, 118.2, '应为两步累计平均 (200+60)/(2000+200)=118.2 而非最后一步 300.0');
  assert.equal(getTokenSpeed(speedMap, 's1')?.requests, 2);

  dispatchAgentEventRest(makeArgs({ kind: 'turn-end', ms: 5000 }));
  assert.equal(getTokenSpeed(speedMap, 's1')?.tokPerSec, 118.2);
  assert.equal(getTokenSpeed(speedMap, 's1')?.live, false);

  dispatchAgentEventRest(makeArgs({ kind: 'turn-start', at: Date.now() }));
  assert.equal(getTokenSpeed(speedMap, 's1')?.tokPerSec, 118.2, '新回合等待首字期间应保留上一轮最终速度占位，不凭空消失');
  assert.equal(getTokenSpeed(speedMap, 's1')?.live, false, '等待首字期间应保持静音态');
  assert.equal(getTokenSpeed(speedMap, 's1')?.settled, true, '等待首字期间应锁定为已结算，确保新回合隔离');

  dispatchAgentEventRest(makeArgs({
    kind: 'token-speed', tokPerSec: 75.0, outputTokens: 75, elapsedMs: 1000, ttftMs: 150, live: true, estimated: true
  }));
  assert.equal(getTokenSpeed(speedMap, 's1')?.tokPerSec, 75.0);
  assert.equal(getTokenSpeed(speedMap, 's1')?.outputTokens, 75, '新回合吐字后应从 0 独立累计，不混入上一轮 260 tokens');
  assert.equal(getTokenSpeed(speedMap, 's1')?.elapsedMs, 1000, '新回合吐字后不应混入上一轮 2200ms');
  assert.equal(getTokenSpeed(speedMap, 's1')?.requests, 1);
  assert.equal(getTokenSpeed(speedMap, 's1')?.live, true);
  assert.equal(getTokenSpeed(speedMap, 's1')?.settled, false);

  // 异常场景：上一轮未收到 turn-end（仍 live: true）就直接进入下一轮 turn-start
  dispatchAgentEventRest(makeArgs({ kind: 'turn-start', at: Date.now() }));
  assert.equal(getTokenSpeed(speedMap, 's1')?.tokPerSec, 75.0, '未结算直接开新轮时仍保留上轮值占位');
  assert.equal(getTokenSpeed(speedMap, 's1')?.live, false, '并切回静音态');
  assert.equal(getTokenSpeed(speedMap, 's1')?.settled, true, '同时强制锁定上轮，隔离下一轮累计');
  dispatchAgentEventRest(makeArgs({
    kind: 'token-speed', tokPerSec: 90.0, outputTokens: 90, elapsedMs: 1000, ttftMs: 200, live: true, estimated: true
  }));
  assert.equal(getTokenSpeed(speedMap, 's1')?.outputTokens, 90);
  assert.equal(getTokenSpeed(speedMap, 's1')?.elapsedMs, 1000);
  assert.equal(getTokenSpeed(speedMap, 's1')?.tokPerSec, 90.0);
  assert.equal(getTokenSpeed(speedMap, 's1')?.requests, 1);

  assert.doesNotThrow(() => {
    dispatchAgentEventRest(makeArgs(
      { kind: 'token-speed', tokPerSec: 99.1, outputTokens: 40, elapsedMs: 400, ttftMs: 100, live: true, estimated: true },
      { omitSpeedSetter: true }
    ));
  });
});

test('Composer.jsx / Icons.jsx / App.jsx / i18n 接线与窄容器隐藏类检查', () => {
  const composer = read('desktop/src/renderer/components/Composer.jsx');
  const icons = read('desktop/src/renderer/components/Icons.jsx');
  const app = read('desktop/src/renderer/App.jsx');

  assert.match(composer, /<div className="fc-chat-col">/, 'Composer 外层应使用 fc-chat-col 对齐 800px 阅读列宽');
  assert.doesNotMatch(composer, /w-full max-w-\[96%\] mx-auto/, '旧的 max-w-[96%] 外层容器应已替换');
  assert.match(icons, /export function IconSpeed\(/, 'Icons.jsx 应导出 IconSpeed');
  assert.match(composer, /fc-hide-narrow text-\[11px\] font-mono tabular-nums text-mute\/65/, 'ContextRing 旁应有窄屏隐藏的百分比');
  assert.match(composer, /data-testid="token-speed"/, 'Composer 底部栏应渲染 data-testid="token-speed"');
  assert.match(composer, /fc-hide-narrow inline-flex items-center gap-1 px-1\.5 py-0\.5 rounded-md text-\[11px\] font-mono tabular-nums/, 'token-speed 应具备窄容器隐藏类与等宽排版');
  assert.match(composer, /tokenSpeed\?\.live \? 'text-goldSoft\/90' : 'text-mute\/70'/, '流式进行中暖金色，结束后克制次级色');
  assert.match(composer, /buildTokenSpeedTooltip\(tokenSpeed, t\)/);
  assert.match(app, /tokenSpeed=\{tokenSpeed\}/, 'App.jsx 应向 Composer 传入 tokenSpeed');
  assert.match(app, /setTokenSpeedBySession/, 'App.jsx 应维护按会话隔离的 tokenSpeedBySession');

  for (const key of [
    '{label}：{speed}',
    '本轮平均速度（实时估算）',
    '本轮平均速度（估算）',
    '本轮平均速度（实测）',
    '累计输出 {n} tokens',
    '模型耗时 {d}',
    '1 次请求',
    '{n} 次请求',
    '首字 {d}'
  ]) {
    assert.equal(hasTranslation(key), true, `i18n/en/app.js 缺少英文翻译: ${key}`);
  }
});
