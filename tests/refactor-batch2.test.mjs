import test from 'node:test';
import assert from 'node:assert/strict';

import {
  normalizeProviderLimits,
  providerFamily,
  resolveWorkflowStepModel,
  computeCrossFamilyWarnings
} from '../desktop/src/main/agent-provider-model.mjs';

import {
  TOOL_LOST_PLACEHOLDER,
  repairToolHistory,
  sanitizeConvo,
  gatewayErrorReason,
  readGatewayReason,
  isContextOverflowReason
} from '../desktop/src/main/agent-convo-safety.mjs';

import * as agentService from '../desktop/src/main/agent-service.mjs';

test('normalizeProviderLimits: clamps valid fields and drops invalid ones', () => {
  assert.deepEqual(normalizeProviderLimits(null), {});
  assert.deepEqual(normalizeProviderLimits({ contextWindow: 1000, maxOutputTokens: 4096.9, toolConcurrency: 99 }), {
    contextWindow: 8000,
    maxOutputTokens: 4096,
    toolConcurrency: 16
  });
  assert.deepEqual(normalizeProviderLimits({ contextWindow: 5_000_000, maxOutputTokens: -1, toolConcurrency: 0 }), {
    contextWindow: 2_000_000
  });
});

test('providerFamily: prefers family > name > baseUrl hostname', () => {
  assert.equal(providerFamily({ family: 'anthropic', name: 'Claude', baseUrl: 'https://api.anthropic.com/v1' }), 'anthropic');
  assert.equal(providerFamily({ name: 'OpenAI', baseUrl: 'https://api.openai.com/v1' }), 'OpenAI');
  assert.equal(providerFamily({ baseUrl: 'https://openrouter.ai/api/v1' }), 'openrouter.ai');
  assert.equal(providerFamily({ baseUrl: 'not-a-url' }), '');
  assert.equal(providerFamily(null), '');
});

test('resolveWorkflowStepModel: resolves exact model, object model entries, and falls back with warning', () => {
  const providers = [
    { id: 'p1', enabled: true, baseUrl: 'https://a.example/v1', apiKey: 'k1', models: ['m1', { id: 'm2' }] },
    { id: 'p2', enabled: false, baseUrl: 'https://b.example/v1', apiKey: 'k2', models: ['m3'] }
  ];
  const fallback = { baseUrl: 'https://fb.example/v1', apiKey: 'kfb', model: 'm-fb', providerId: 'p1' };

  assert.deepEqual(resolveWorkflowStepModel({ step: { id: 's0' }, providers, fallback }), {
    override: null,
    warning: null
  });

  const ok = resolveWorkflowStepModel({ step: { id: 's1', providerId: 'p1', model: 'm2' }, providers, fallback });
  assert.equal(ok.warning, null);
  assert.deepEqual(ok.override, { baseUrl: 'https://a.example/v1', apiKey: 'k1', model: 'm2', providerId: 'p1' });

  const disabled = resolveWorkflowStepModel({ step: { id: 's2', providerId: 'p2', model: 'm3' }, providers, fallback });
  assert.ok(disabled.warning);
  assert.deepEqual(disabled.override, fallback);

  const missingModel = resolveWorkflowStepModel({ step: { id: 's3', providerId: 'p1', model: 'nope' }, providers, fallback });
  assert.ok(missingModel.warning);
  assert.deepEqual(missingModel.override, fallback);
});

test('computeCrossFamilyWarnings: flags verify/arbitrate sharing family with find', () => {
  const providers = [
    { id: 'p-a', family: 'openai' },
    { id: 'p-b', family: 'anthropic' }
  ];
  const sameFam = computeCrossFamilyWarnings({
    providers,
    results: [
      { id: 'f1', kind: 'find', providerId: 'p-a' },
      { id: 'v1', kind: 'verify', providerId: 'p-a' }
    ]
  });
  assert.equal(sameFam.length, 1);

  const diffFam = computeCrossFamilyWarnings({
    providers,
    results: [
      { id: 'f1', kind: 'find', providerId: 'p-a' },
      { id: 'v1', kind: 'verify', providerId: 'p-b' }
    ]
  });
  assert.equal(diffFam.length, 0);
});

test('repairToolHistory: fills missing tool results and drops orphaned tool messages without mutating input', () => {
  const input = [
    { role: 'tool', tool_call_id: 'orphan-1', content: 'stale' },
    { role: 'assistant', content: '', tool_calls: [{ id: 'c1' }, { id: 'c2' }] },
    { role: 'tool', tool_call_id: 'c1', content: 'ok' },
    { role: 'user', content: 'next' }
  ];
  const res = repairToolHistory(input);
  assert.equal(res.changed, true);
  assert.equal(res.removed, 1);
  assert.equal(res.added, 1);
  assert.equal(input.length, 4);
  assert.deepEqual(
    res.messages.map((m) => [m.role, m.tool_call_id || null, m.content]),
    [
      ['assistant', null, ''],
      ['tool', 'c1', 'ok'],
      ['tool', 'c2', TOOL_LOST_PLACEHOLDER],
      ['user', null, 'next']
    ]
  );
});

test('sanitizeConvo: strips control chars and lone surrogates while keeping clean convo untouched', () => {
  const clean = [{ role: 'user', content: 'hello\n\tworld\r\n' }];
  assert.equal(sanitizeConvo(clean), 0);

  const dirty = [
    { role: 'user', content: 'bad\u0000text' },
    { role: 'user', content: [{ type: 'text', text: 'lone\uD800end' }] },
    { role: 'assistant', tool_calls: [{ function: { arguments: '{"a":"x\u0007y"}' } }] }
  ];
  const changed = sanitizeConvo(dirty);
  assert.equal(changed, 3);
  assert.equal(dirty[0].content.includes('\u0000'), false);
  assert.equal(dirty[1].content[0].text.includes('\uD800'), false);
  assert.equal(dirty[2].tool_calls[0].function.arguments.includes('\u0007'), false);
});

test('gatewayErrorReason & readGatewayReason: extracts structured error and handles bad responses', async () => {
  assert.equal(gatewayErrorReason('{"error":{"message":"invalid tool_call_id"}}'), 'invalid tool_call_id');
  assert.equal(gatewayErrorReason('plain gateway text'), 'plain gateway text');
  assert.equal(gatewayErrorReason('x'.repeat(20), { maxChars: 10 }), 'xxxxxxxxxx…');
  assert.equal(await readGatewayReason(null), '');
  assert.equal(
    await readGatewayReason({ text: async () => '{"detail":"rate limit"}' }),
    'rate limit'
  );
});

test('isContextOverflowReason: detects English and Chinese context overflow errors', () => {
  assert.equal(isContextOverflowReason('maximum context length is 128000 tokens'), true);
  assert.equal(isContextOverflowReason('请求超出上下文长度限制'), true);
  assert.equal(isContextOverflowReason('invalid api key'), false);
  assert.equal(isContextOverflowReason(''), false);
});

test('agent-service re-exports extracted symbols with exact reference identity', () => {
  assert.equal(agentService.normalizeProviderLimits, normalizeProviderLimits);
  assert.equal(agentService.providerFamily, providerFamily);
  assert.equal(agentService.resolveWorkflowStepModel, resolveWorkflowStepModel);
  assert.equal(agentService.computeCrossFamilyWarnings, computeCrossFamilyWarnings);
  assert.equal(agentService.TOOL_LOST_PLACEHOLDER, TOOL_LOST_PLACEHOLDER);
  assert.equal(agentService.repairToolHistory, repairToolHistory);
  assert.equal(agentService.sanitizeConvo, sanitizeConvo);
  assert.equal(agentService.gatewayErrorReason, gatewayErrorReason);
  assert.equal(agentService.isContextOverflowReason, isContextOverflowReason);
});
