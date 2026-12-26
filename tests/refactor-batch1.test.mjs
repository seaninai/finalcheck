import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import os from 'node:os';
import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises';
import { createSerializer, withTimeout, atomicWriteFile } from '../desktop/src/main/async-utils.mjs';
import {
  countOverlapping,
  looksLikeCode,
  countTrailingRepeats,
  detectReasoningLoop,
  extractFailureSig,
  toolCallSig
} from '../desktop/src/main/agent-loop-detect.mjs';
import {
  detectReasoningLoop as svcDetectReasoningLoop,
  extractFailureSig as svcExtractFailureSig,
  toolCallSig as svcToolCallSig
} from '../desktop/src/main/agent-service.mjs';

test('createSerializer executes operations strictly FIFO and isolates errors', async () => {
  const serialize = createSerializer();
  const order = [];
  const p1 = serialize(async () => {
    await new Promise((r) => setTimeout(r, 20));
    order.push(1);
    return 'a';
  });
  const p2 = serialize(async () => {
    order.push(2);
    throw new Error('boom');
  });
  const p3 = serialize(async () => {
    order.push(3);
    return 'c';
  });

  assert.equal(await p1, 'a');
  await assert.rejects(p2, /boom/);
  assert.equal(await p3, 'c');
  assert.deepEqual(order, [1, 2, 3]);
});

test('withTimeout resolves fast promises and rejects slow promises with custom message', async () => {
  assert.equal(await withTimeout(Promise.resolve(42), 200, 'slow'), 42);
  await assert.rejects(
    withTimeout(new Promise(() => {}), 25, '操作 超时'),
    /操作 超时/
  );
  await assert.rejects(
    withTimeout(Promise.reject(new Error('inner')), 200, 'outer'),
    /inner/
  );
});

test('atomicWriteFile writes target cleanly without leftover temp files', async (t) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'fc-atomic-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const target = path.join(dir, 'state.json');

  await atomicWriteFile(target, JSON.stringify({ v: 1 }));
  await atomicWriteFile(target, JSON.stringify({ v: 2 }));

  assert.equal(await readFile(target, 'utf8'), '{"v":2}');
  const entries = await readdir(dir);
  assert.deepEqual(entries, ['state.json']);
});

test('agent-loop-detect preserves behavior and re-exports identically from agent-service', () => {
  assert.equal(svcDetectReasoningLoop, detectReasoningLoop);
  assert.equal(svcExtractFailureSig, extractFailureSig);
  assert.equal(svcToolCallSig, toolCallSig);

  assert.equal(countOverlapping('aaaaa', 'aa'), 4);
  assert.equal(countTrailingRepeats('xxababab', 'ab', 5), 3);
  assert.equal(looksLikeCode('  const a = { x: 1, y: 2 };\n  return a;'), true);
  assert.equal(looksLikeCode('我现在需要重新检查一下刚才那段中文说明是否准确。'), false);

  // Positive reasoning loop (plain prose repeated >= 4 times at tail, total >= 3000 chars)
  const sentence = '我现在再确认一遍刚才那一步的结果是不是已经写入文件了。';
  const looping = '前情提要：' + '正常思考内容。'.repeat(400) + sentence.repeat(8);
  assert.equal(detectReasoningLoop(looping), true);
  assert.equal(detectReasoningLoop('太短的文本'), false);

  // Failure signature normalization
  const sig1 = extractFailureSig([{ error: 'SyntaxError at C:\\repo\\a.js:12:34 on 2026-12-26T01:00:00Z' }]);
  const sig2 = extractFailureSig([{ error: 'SyntaxError at /home/u/a.js:99:1 on 2026-12-27T02:00:00Z' }]);
  assert.equal(sig1, sig2);
  assert.equal(extractFailureSig([{ ok: true }]), null);

  // Tool call signature ignores JSON key order and parallel call order
  const a = toolCallSig([
    { function: { name: 'read_file', arguments: '{"b":2,"a":1}' } },
    { function: { name: 'list_dir', arguments: '{"path":"."}' } }
  ]);
  const b = toolCallSig([
    { function: { name: 'list_dir', arguments: '{"path":"."}' } },
    { function: { name: 'read_file', arguments: '{"a":1,"b":2}' } }
  ]);
  assert.equal(a, b);
});
