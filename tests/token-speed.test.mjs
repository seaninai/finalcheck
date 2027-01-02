import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';

import { consumeStream, estimateStreamTokens } from '../desktop/src/main/agent-stream.mjs';
import {
  formatTokPerSec,
  buildTokenSpeedTooltip,
  setTokenSpeed,
  settleTokenSpeed,
  getTokenSpeed,
  dropTokenSpeed
} from '../desktop/src/renderer/lib/token-speed.mjs';
import { dispatchAgentEventRest } from '../desktop/src/renderer/app/use-agent-events.mjs';
import { setLanguage, t, hasTranslation } from '../desktop/src/renderer/i18n/core.mjs';

const repoRoot = path.resolve(import.meta.dirname, '..');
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
  assert.ok(fin.elapsedMs >= 50);
  assert.ok(fin.tokPerSec > 0);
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

test('token-speed.mjs: formatTokPerSec 与 buildTokenSpeedTooltip（纯单语中英文）', () => {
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
  const zhLive = buildTokenSpeedTooltip({ tokPerSec: 179.5, outputTokens: 320, elapsedMs: 1780, ttftMs: 420, live: true, estimated: true }, t);
  assert.match(zhLive, /生成速度（实时估算）：179\.5 tok\/s/);
  assert.match(zhLive, /输出 320 tokens/);
  assert.match(zhLive, /耗时 1\.78s/);
  assert.match(zhLive, /首字 420ms/);

  const zhMeasured = buildTokenSpeedTooltip({ tokPerSec: 1250, outputTokens: 500, elapsedMs: 400, ttftMs: 1200, live: false, estimated: false }, t);
  assert.match(zhMeasured, /生成速度（实测）：1250 tok\/s/);
  assert.match(zhMeasured, /耗时 400ms/);
  assert.match(zhMeasured, /首字 1\.20s/);

  setLanguage('en');
  const enMeasured = buildTokenSpeedTooltip({ tokPerSec: 88.2, outputTokens: 200, elapsedMs: 2270, ttftMs: 310, live: false, estimated: false }, t);
  assert.match(enMeasured, /Generation speed \(measured\): 88\.2 tok\/s/);
  assert.match(enMeasured, /Output 200 tokens/);
  assert.match(enMeasured, /Elapsed 2\.27s/);
  assert.match(enMeasured, /TTFT 310ms/);
  assert.doesNotMatch(enMeasured, /：/, '英文提示不应混入中文冒号');
  setLanguage(prevLang);

  assert.equal(buildTokenSpeedTooltip(null, t), '');
  assert.equal(buildTokenSpeedTooltip({ tokPerSec: 0 }, t), '');
});

test('token-speed.mjs: 按会话不可变隔离、幂等引用与 settle/drop 行为', () => {
  const m0 = {};
  const m1 = setTokenSpeed(m0, 's1', { tokPerSec: 120.5, outputTokens: 50, elapsedMs: 415, ttftMs: 120, live: true, estimated: true });
  assert.notEqual(m1, m0);
  assert.equal(getTokenSpeed(m0, 's1'), null, '原 map 不可变');
  assert.equal(getTokenSpeed(m1, 's1').tokPerSec, 120.5);
  assert.equal(getTokenSpeed(m1, 's2'), null, '不同会话互相隔离');

  const m1Same = setTokenSpeed(m1, 's1', { tokPerSec: 120.5, outputTokens: 50, elapsedMs: 415, ttftMs: 120, live: true, estimated: true });
  assert.equal(m1Same, m1);

  const m2 = setTokenSpeed(m1, 's2', { tokPerSec: 65.2, outputTokens: 30, elapsedMs: 460, ttftMs: 80, live: true, estimated: true });
  assert.equal(getTokenSpeed(m2, 's1').tokPerSec, 120.5);
  assert.equal(getTokenSpeed(m2, 's2').tokPerSec, 65.2);

  const m3 = settleTokenSpeed(m2, 's1');
  assert.equal(getTokenSpeed(m3, 's1').live, false);
  assert.equal(getTokenSpeed(m3, 's1').tokPerSec, 120.5);
  assert.equal(getTokenSpeed(m3, 's2').live, true);
  assert.equal(settleTokenSpeed(m3, 's1'), m3, '已终态再次 settle 返回原引用');

  const m4 = dropTokenSpeed(m3, 's1');
  assert.equal(getTokenSpeed(m4, 's1'), null);
  assert.equal(getTokenSpeed(m4, 's2').tokPerSec, 65.2);
  assert.equal(dropTokenSpeed(m4, 'missing'), m4);
});

test('use-agent-events.mjs: token-speed 不触发 setMessages、不污染 run.events；turn-end 置 live=false 保留终态速度；缺省回调不报错', () => {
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

  dispatchAgentEventRest(makeArgs({
    kind: 'token-speed', tokPerSec: 179.5, outputTokens: 200, elapsedMs: 1114, ttftMs: 250, live: true, estimated: true
  }));
  assert.equal(setMessagesCalls, 0, 'token-speed 绝不能触发 setMessages 重渲染消息列表');
  assert.equal(runs.get('s1').events.length, 0, 'token-speed 不应污染 run.events 时间线');
  assert.equal(getTokenSpeed(speedMap, 's1')?.tokPerSec, 179.5);
  assert.equal(getTokenSpeed(speedMap, 's1')?.live, true);

  dispatchAgentEventRest(makeArgs({ kind: 'turn-end', ms: 1400 }));
  assert.equal(getTokenSpeed(speedMap, 's1')?.tokPerSec, 179.5);
  assert.equal(getTokenSpeed(speedMap, 's1')?.live, false);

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
    '生成速度（实时估算）',
    '生成速度（估算）',
    '生成速度（实测）',
    '输出 {n} tokens',
    '耗时 {d}',
    '首字 {d}'
  ]) {
    assert.equal(hasTranslation(key), true, `i18n/en/app.js 缺少英文翻译: ${key}`);
  }
});
