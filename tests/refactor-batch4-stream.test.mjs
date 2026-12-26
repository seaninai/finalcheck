import test from 'node:test';
import assert from 'node:assert/strict';

import {
  EMPTY_NUDGE_DIGEST_ITEMS,
  buildEmptyNudgeDigest,
  mergeStreamingToolCall,
  consumeStream,
  startSilenceWatchdog,
} from '../desktop/src/main/agent-stream.mjs';

import * as agentService from '../desktop/src/main/agent-service.mjs';

test('buildEmptyNudgeDigest: takes latest N tool messages first non-empty lines and truncates', () => {
  assert.equal(EMPTY_NUDGE_DIGEST_ITEMS, 12);
  assert.equal(buildEmptyNudgeDigest([]), '');
  const out = buildEmptyNudgeDigest([
    { role: 'user', content: 'ignored' },
    { role: 'tool', content: '\n  first line\nsecond line' },
    { role: 'tool', content: 'x'.repeat(30) },
  ], { items: 2, lineMax: 10, maxChars: 100 });
  assert.equal(out, '- first line\n- xxxxxxxxxx…');
});

test('mergeStreamingToolCall: splits conflicting index-0 parallel calls instead of gluing names/args', () => {
  const toolCalls = [];
  const meta = [];
  mergeStreamingToolCall(toolCalls, meta, { index: 0, id: 'c1', function: { name: 'read_file', arguments: '{"path":' } });
  mergeStreamingToolCall(toolCalls, meta, { index: 0, id: 'c1', function: { arguments: '"a.js"}' } });
  mergeStreamingToolCall(toolCalls, meta, { index: 0, id: 'c2', function: { name: 'list_dir', arguments: '{"path":"."}' } });

  assert.equal(toolCalls.length, 2);
  assert.equal(toolCalls[0].function.name, 'read_file');
  assert.equal(toolCalls[0].function.arguments, '{"path":"a.js"}');
  assert.equal(toolCalls[1].function.name, 'list_dir');
  assert.equal(toolCalls[1].function.arguments, '{"path":"."}');
});

test('startSilenceWatchdog: triggers abort on silence, resets on touch, and cancels cleanly on stop', async () => {
  let aborted = 0;
  const wd = startSilenceWatchdog(40, { abort: () => { aborted += 1; } });
  await new Promise((r) => setTimeout(r, 20));
  wd.touch();
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(aborted, 0);
  wd.stop();
  await new Promise((r) => setTimeout(r, 55));
  assert.equal(aborted, 0);

  let deadlineHit = 0;
  const wd2 = startSilenceWatchdog(500, {
    abort: () => { aborted += 1; },
    onDeadline: () => { deadlineHit += 1; },
    deadline: Date.now() + 30,
  });
  await new Promise((r) => setTimeout(r, 60));
  wd2.stop();
  assert.equal(deadlineHit, 1);
  assert.equal(aborted, 0);
});

test('agent-service re-exports buildEmptyNudgeDigest and consumeStream with exact reference identity', () => {
  assert.equal(agentService.buildEmptyNudgeDigest, buildEmptyNudgeDigest);
  assert.equal(agentService.consumeStream, consumeStream);
});
