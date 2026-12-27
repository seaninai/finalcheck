import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  mergeStreamingToolCall,
  consumeStream,
  startSilenceWatchdog,
  REASONING_LOOP_CAP
} from '../desktop/src/main/agent-stream.mjs';
import { consumeStream as serviceConsumeStream } from '../desktop/src/main/agent-service.mjs';
import { repairToolHistory } from '../desktop/src/main/agent-convo-safety.mjs';

function makeSseResponse(chunks) {
  const enc = new TextEncoder();
  let i = 0;
  return {
    body: {
      getReader() {
        return {
          async read() {
            if (i >= chunks.length) return { done: true, value: undefined };
            return { done: false, value: enc.encode(chunks[i++]) };
          }
        };
      }
    }
  };
}

test('agent-service re-exports the exact consumeStream implementation from agent-stream', () => {
  assert.equal(serviceConsumeStream, consumeStream);
});

test('mergeStreamingToolCall merges by id, index continuation, late id, and splits on id/name conflicts', () => {
  const toolCalls = [];
  const meta = [];

  // Same id fragments concat cleanly
  mergeStreamingToolCall(toolCalls, meta, { index: 0, id: 'call_1', function: { name: 'read_', arguments: '{"path":' } });
  mergeStreamingToolCall(toolCalls, meta, { index: 0, id: 'call_1', function: { name: 'file', arguments: '"a.txt"}' } });
  assert.equal(toolCalls.length, 1);
  assert.equal(toolCalls[0].function.name, 'read_file');
  assert.equal(toolCalls[0].function.arguments, '{"path":"a.txt"}');

  // Same index with different id starts a new call
  mergeStreamingToolCall(toolCalls, meta, { index: 0, id: 'call_2', function: { name: 'list_dir', arguments: '{}' } });
  assert.equal(toolCalls.length, 2);
  assert.equal(toolCalls[1].id, 'call_2');

  // Late id claims an id-less entry at the same index
  mergeStreamingToolCall(toolCalls, meta, { index: 1, function: { name: 'glob', arguments: '{"p":' } });
  mergeStreamingToolCall(toolCalls, meta, { index: 1, id: 'call_3', function: { arguments: '"*.js"}' } });
  assert.equal(toolCalls.length, 3);
  assert.equal(meta[2].id, 'call_3');
  assert.equal(toolCalls[2].id, 'call_3');
  assert.equal(toolCalls[2].function.arguments, '{"p":"*.js"}');

  // Missing index falls back to most recent entry when no conflict, splits on name conflict
  mergeStreamingToolCall(toolCalls, meta, { function: { arguments: '' } });
  assert.equal(toolCalls.length, 3);
  mergeStreamingToolCall(toolCalls, meta, { function: { name: 'grep', arguments: '{}' } });
  assert.equal(toolCalls.length, 4);
  assert.equal(toolCalls[3].function.name, 'grep');
});

test('consumeStream parses SSE content, reasoning, tool_calls, usage, trailing line, and chunk progress', async () => {
  const tokens = [];
  const events = [];
  const progressFlags = [];
  const res = makeSseResponse([
    ': keepalive\n\n',
    'data: {"choices":[{"delta":{"reasoning_content":"step1"}}]}\n\n',
    'data: {"choices":[{"delta":{"content":"hello "}}]}\n\n',
    'data: {"choices":[{"delta":{"content":"world","tool_calls":[{"index":0,"id":"c1","function":{"name":"ping","arguments":"{\\"a\\":1}"}}]}}]}\n\n',
    'data: {"usage":{"prompt_tokens":10,"completion_tokens":5},"choices":[{"delta":{},"finish_reason":"tool_calls"}]}'
  ]);
  const out = await consumeStream(
    res,
    (t) => tokens.push(t),
    (ev) => events.push(ev),
    new AbortController(),
    (p) => progressFlags.push(p)
  );
  assert.equal(out.content, 'hello world');
  assert.equal(out.reasoning, 'step1');
  assert.equal(out.toolCalls.length, 1);
  assert.equal(out.toolCalls[0].function.name, 'ping');
  assert.deepEqual(out.usage, { prompt_tokens: 10, completion_tokens: 5 });
  assert.equal(out.finishReason, 'tool_calls');
  assert.deepEqual(tokens, ['hello ', 'world']);
  assert.equal(progressFlags[0], false, 'SSE comment keepalive should not count as progress');
  assert.equal(progressFlags[1], true);
  assert.ok(events.some((e) => e.kind === 'reasoning' && e.text === 'step1'));
  assert.ok(events.some((e) => e.kind === 'activity'));
});

test('consumeStream falls back to non-streaming raw JSON body', async () => {
  const tokens = [];
  const payload = JSON.stringify({
    usage: { total_tokens: 42 },
    choices: [{
      finish_reason: 'stop',
      message: { content: 'plain json reply', reasoning: 'brief thought' }
    }]
  });
  const out = await consumeStream(makeSseResponse([payload]), (t) => tokens.push(t), () => {}, null);
  assert.equal(out.content, 'plain json reply');
  assert.equal(out.reasoning, 'brief thought');
  assert.equal(out.finishReason, 'stop');
  assert.deepEqual(out.usage, { total_tokens: 42 });
  assert.deepEqual(tokens, ['plain json reply']);
});

test('consumeStream flags longThink when reasoning exceeds REASONING_LOOP_CAP without aborting as user cancel', async () => {
  const ctl = new AbortController();
  // Distinct characters so it does not trigger periodic repetition, only length cap
  const uniqueChunk = Array.from({ length: 12000 }, (_, i) => String.fromCharCode(65 + (i % 26)) + i).join(' ');
  const chunks = [];
  while (chunks.join('').length < REASONING_LOOP_CAP + 4000) {
    chunks.push(`data: ${JSON.stringify({ choices: [{ delta: { reasoning: uniqueChunk.slice(0, 10000) + chunks.length } }] })}\n\n`);
  }
  const out = await consumeStream(makeSseResponse(chunks), () => {}, () => {}, ctl);
  assert.equal(out.longThink, true);
  assert.notEqual(out.aborted, true);
  assert.equal(ctl.signal.aborted, true);
});

test('startSilenceWatchdog fires abort on silence, resets on touch, and respects absolute deadline', async () => {
  let aborted = 0;
  let deadlineHit = 0;
  const wd = startSilenceWatchdog(60, { abort: () => { aborted++; } });
  await new Promise((r) => setTimeout(r, 35));
  wd.touch();
  await new Promise((r) => setTimeout(r, 35));
  assert.equal(aborted, 0, 'touch() should reset silence timer');
  await new Promise((r) => setTimeout(r, 50));
  assert.equal(aborted, 1, 'silence beyond limit should trigger abort');
  wd.stop();

  const dlWd = startSilenceWatchdog(5000, {
    abort: () => { aborted++; },
    onDeadline: () => { deadlineHit++; },
    deadline: Date.now() + 40
  });
  await new Promise((r) => setTimeout(r, 70));
  dlWd.stop();
  assert.equal(deadlineHit, 1, 'absolute deadline should fire onDeadline');

  // Disabled when ms<=0 and no deadline
  const noop = startSilenceWatchdog(0, { abort: () => { aborted++; } });
  noop.touch();
  noop.stop();
  assert.equal(aborted, 1);
});

test('consumeStream backfills call.id on late-id tool_calls so downstream history pairing stays intact', async () => {
  const sse = (obj) => `data: ${JSON.stringify(obj)}\n\n`;
  const res = makeSseResponse([
    sse({ choices: [{ delta: { tool_calls: [{ index: 0, function: { name: 'read_file', arguments: '{"path":' } }] } }] }),
    sse({ choices: [{ delta: { tool_calls: [{ index: 0, id: 'call_late_1', function: { arguments: '"a.txt"' } }] } }] }),
    sse({ choices: [{ delta: { tool_calls: [{ id: 'call_late_1', function: { arguments: '}' } }] } }] }),
    sse({ choices: [{ delta: {}, finish_reason: 'tool_calls' }] })
  ]);
  const out = await consumeStream(res, () => {}, () => {}, new AbortController());
  assert.equal(out.toolCalls.length, 1);
  assert.equal(out.toolCalls[0].id, 'call_late_1');
  assert.equal(out.toolCalls[0].function.name, 'read_file');
  assert.equal(out.toolCalls[0].function.arguments, '{"path":"a.txt"}');

  // Verify repairToolHistory keeps the paired tool message instead of dropping it as orphaned
  const repaired = repairToolHistory([
    { role: 'assistant', content: null, tool_calls: out.toolCalls },
    { role: 'tool', tool_call_id: 'call_late_1', content: '{"ok":true}' }
  ]);
  assert.equal(repaired.changed, false);
  assert.equal(repaired.removed, 0);
  assert.equal(repaired.added, 0);
  assert.equal(repaired.messages.length, 2);
});
