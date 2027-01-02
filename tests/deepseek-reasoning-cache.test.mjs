import { test } from 'node:test';
import assert from 'node:assert/strict';
import { runAgentTurn, extractCachedTokens } from '../desktop/src/main/agent-service.mjs';
import { extractCachedTokens as extractCachedTokensFromHelpers } from '../desktop/src/main/agent/turn-helpers.mjs';

const BASE_CONFIG = {
  baseUrl: 'https://mock.deepseek.local/v1',
  apiKey: 'sk-test-deepseek',
  model: 'deepseek-reasoner'
};

function sseResponse(chunks) {
  const enc = new TextEncoder();
  const payload = chunks.map((c) => `data: ${JSON.stringify(c)}\n\n`).join('') + 'data: [DONE]\n\n';
  return new Response(new ReadableStream({
    start(ctl) {
      ctl.enqueue(enc.encode(payload));
      ctl.close();
    }
  }), {
    status: 200,
    headers: { 'content-type': 'text/event-stream' }
  });
}

function toolCallChunk({ id, name, args, reasoning, content = null, usage = null }) {
  const chunks = [];
  if (reasoning) {
    chunks.push({ choices: [{ delta: { reasoning_content: reasoning } }] });
  }
  if (content) {
    chunks.push({ choices: [{ delta: { content } }] });
  }
  chunks.push({
    choices: [{
      delta: {
        tool_calls: [{ index: 0, id, type: 'function', function: { name, arguments: JSON.stringify(args) } }]
      },
      finish_reason: 'tool_calls'
    }]
  });
  if (usage) {
    chunks.push({ choices: [], usage });
  }
  return sseResponse(chunks);
}

function finalTextChunk({ content, reasoning = '', usage = null }) {
  const chunks = [];
  if (reasoning) {
    chunks.push({ choices: [{ delta: { reasoning_content: reasoning } }] });
  }
  chunks.push({
    choices: [{
      delta: { content },
      finish_reason: 'stop'
    }]
  });
  if (usage) {
    chunks.push({ choices: [], usage });
  }
  return sseResponse(chunks);
}

test('deepseek: 多轮工具调用在同回合内保留 assistant(tool_calls) 的 reasoning_content', async () => {
  const seenBodies = [];
  let reqIdx = 0;

  const fetchImpl = async (_url, init) => {
    const body = JSON.parse(init.body);
    seenBodies.push(body);
    reqIdx += 1;
    if (reqIdx === 1) {
      return toolCallChunk({
        id: 'call_r1',
        name: 'read_file',
        args: { path: 'a.txt' },
        reasoning: '第一轮思考：先读取 a.txt 确认内容。'
      });
    }
    if (reqIdx === 2) {
      return toolCallChunk({
        id: 'call_r2',
        name: 'read_file',
        args: { path: 'b.txt' },
        reasoning: '第二轮思考：a.txt 正常，接着读取 b.txt。'
      });
    }
    return finalTextChunk({
      reasoning: '第三轮思考：两个文件都已确认，可以给出最终结论。',
      content: '检查完毕：a.txt 与 b.txt 均正常。'
    });
  };

  const tools = {
    read_file: async ({ path }) => ({ ok: true, content: `content of ${path}` })
  };

  const out = await runAgentTurn({
    config: BASE_CONFIG,
    messages: [{ role: 'user', content: '帮我检查 a.txt 和 b.txt' }],
    tools,
    fetchImpl,
    retryBaseMs: 1
  });

  assert.equal(out.error, undefined);
  assert.equal(out.answer, '检查完毕：a.txt 与 b.txt 均正常。');
  assert.equal(seenBodies.length, 3);

  // 第 2 轮请求：第 1 轮 assistant(tool_calls) 准确带有 reasoning_content
  const r2Assistants = seenBodies[1].messages.filter((m) => m.role === 'assistant' && Array.isArray(m.tool_calls));
  assert.equal(r2Assistants.length, 1);
  assert.equal(r2Assistants[0].tool_calls[0].id, 'call_r1');
  assert.equal(r2Assistants[0].reasoning_content, '第一轮思考：先读取 a.txt 确认内容。');

  // 第 3 轮请求：前两轮 assistant(tool_calls) 的 reasoning_content 均保留
  const r3Assistants = seenBodies[2].messages.filter((m) => m.role === 'assistant' && Array.isArray(m.tool_calls));
  assert.equal(r3Assistants.length, 2);
  assert.equal(r3Assistants[0].tool_calls[0].id, 'call_r1');
  assert.equal(r3Assistants[0].reasoning_content, '第一轮思考：先读取 a.txt 确认内容。');
  assert.equal(r3Assistants[1].tool_calls[0].id, 'call_r2');
  assert.equal(r3Assistants[1].reasoning_content, '第二轮思考：a.txt 正常，接着读取 b.txt。');
});

test('deepseek: 跨回合传入的历史消息不会泄漏旧 reasoning_content', async () => {
  const seenBodies = [];
  const history = [
    { role: 'user', content: '上一回合的问题' },
    {
      role: 'assistant',
      content: '上一回合的回答',
      reasoning_content: '上一回合不应带入新回合的旧思考'
    },
    { role: 'user', content: '新一回合的问题' }
  ];

  const fetchImpl = async (_url, init) => {
    seenBodies.push(JSON.parse(init.body));
    return finalTextChunk({ content: '收到新问题。' });
  };

  const out = await runAgentTurn({
    config: BASE_CONFIG,
    messages: history,
    tools: {},
    fetchImpl,
    retryBaseMs: 1
  });

  assert.equal(out.error, undefined);
  assert.equal(out.answer, '收到新问题。');
  assert.equal(seenBodies.length, 1);
  for (const msg of seenBodies[0].messages) {
    assert.equal(Object.prototype.hasOwnProperty.call(msg, 'reasoning_content'), false);
  }
  // 不破坏调用方传入的原历史对象
  assert.equal(history[1].reasoning_content, '上一回合不应带入新回合的旧思考');
});

test('deepseek: 网关 400 拒绝 reasoning_content 时自动剥离并重试，后续轮次不再发送', async () => {
  const seenBodies = [];
  let roundSuccess = 0;

  const fetchImpl = async (_url, init) => {
    const body = JSON.parse(init.body);
    seenBodies.push(body);
    const hasReasoning = body.messages.some((m) => Object.prototype.hasOwnProperty.call(m, 'reasoning_content'));
    if (hasReasoning) {
      return new Response(JSON.stringify({
        error: { message: 'Invalid request: unknown field "reasoning_content" in messages[2]' }
      }), {
        status: 400,
        statusText: 'Bad Request',
        headers: { 'content-type': 'application/json' }
      });
    }
    roundSuccess += 1;
    if (roundSuccess === 1) {
      return toolCallChunk({
        id: 'call_1',
        name: 'read_file',
        args: { path: 'x.txt' },
        reasoning: '第一轮思考：准备读 x.txt'
      });
    }
    if (roundSuccess === 2) {
      return toolCallChunk({
        id: 'call_2',
        name: 'read_file',
        args: { path: 'y.txt' },
        reasoning: '第二轮思考：网关已降级，后续不应再回传这条'
      });
    }
    return finalTextChunk({ content: '降级后完成全部步骤。' });
  };

  const warnMessages = [];
  const origWarn = console.warn;
  console.warn = (...args) => warnMessages.push(args.join(' '));
  try {
    const out = await runAgentTurn({
      config: BASE_CONFIG,
      messages: [{ role: 'user', content: '测试严格网关自动降级' }],
      tools: { read_file: async ({ path }) => ({ ok: true, content: `ok:${path}` }) },
      fetchImpl,
      retryBaseMs: 1
    });

    assert.equal(out.error, undefined);
    assert.equal(out.answer, '降级后完成全部步骤。');
    // 请求顺序：R1(ok) → R2(含 reasoning_content 被 400) → R2 重试(剥离后 ok) → R3(不再携带 reasoning_content，一次 ok)
    assert.equal(seenBodies.length, 4);

    // R2 首次请求带有 reasoning_content
    assert.equal(seenBodies[1].messages.some((m) => Object.prototype.hasOwnProperty.call(m, 'reasoning_content')), true);
    // R2 重试请求已完全剥离 reasoning_content，且保留 tool_calls 与 stream_options
    assert.equal(seenBodies[2].messages.some((m) => Object.prototype.hasOwnProperty.call(m, 'reasoning_content')), false);
    assert.equal(seenBodies[2].messages.some((m) => m.role === 'assistant' && m.tool_calls?.[0]?.id === 'call_1'), true);
    assert.deepEqual(seenBodies[2].stream_options, { include_usage: true });
    // R3 请求也不再携带 reasoning_content（没有二次 400）
    assert.equal(seenBodies[3].messages.some((m) => Object.prototype.hasOwnProperty.call(m, 'reasoning_content')), false);
    assert.equal(seenBodies[3].messages.filter((m) => m.role === 'assistant' && Array.isArray(m.tool_calls)).length, 2);
    // 记录了 console.warn
    assert.equal(warnMessages.some((w) => w.includes('reasoning_content')), true);
  } finally {
    console.warn = origWarn;
  }
});

test('deepseek: extractCachedTokens 与 usageTotal.cached_tokens 兼容三种主流网关格式', async () => {
  assert.equal(extractCachedTokens, extractCachedTokensFromHelpers);

  // 1) 纯函数单元测试：DeepSeek / OpenAI / Anthropic / 优先级 / 非法值过滤
  assert.equal(extractCachedTokens({ prompt_cache_hit_tokens: 1200 }), 1200);
  assert.equal(extractCachedTokens({ prompt_tokens_details: { cached_tokens: 850 } }), 850);
  assert.equal(extractCachedTokens({ cache_read_input_tokens: 640 }), 640);
  assert.equal(extractCachedTokens({
    prompt_cache_hit_tokens: 500,
    prompt_tokens_details: { cached_tokens: 400 },
    cache_read_input_tokens: 300
  }), 500);
  assert.equal(extractCachedTokens({
    prompt_cache_hit_tokens: -10,
    prompt_tokens_details: { cached_tokens: 1.5 },
    cache_read_input_tokens: 256
  }), 256);
  assert.equal(extractCachedTokens({ prompt_cache_hit_tokens: 0 }), 0);
  assert.equal(extractCachedTokens({ prompt_tokens: 100 }), 0);
  assert.equal(extractCachedTokens(null), 0);
  assert.equal(extractCachedTokens(undefined), 0);

  // 2) 端到端 runAgentTurn：三轮请求分别返回三种格式，usageTotal.cached_tokens 准确累计且既有字段不变
  let reqIdx = 0;
  const fetchImpl = async () => {
    reqIdx += 1;
    if (reqIdx === 1) {
      return toolCallChunk({
        id: 'c1',
        name: 'read_file',
        args: { path: '1.txt' },
        reasoning: 'r1',
        usage: { prompt_tokens: 1000, completion_tokens: 50, prompt_cache_hit_tokens: 600 }
      });
    }
    if (reqIdx === 2) {
      return toolCallChunk({
        id: 'c2',
        name: 'read_file',
        args: { path: '2.txt' },
        reasoning: 'r2',
        usage: { prompt_tokens: 1500, completion_tokens: 60, prompt_tokens_details: { cached_tokens: 900 } }
      });
    }
    return finalTextChunk({
      content: 'done',
      usage: { input_tokens: 2000, output_tokens: 40, cache_read_input_tokens: 1200 }
    });
  };

  const out = await runAgentTurn({
    config: BASE_CONFIG,
    messages: [{ role: 'user', content: '统计缓存命中' }],
    tools: { read_file: async () => ({ ok: true, content: 'ok' }) },
    fetchImpl,
    retryBaseMs: 1
  });

  assert.equal(out.error, undefined);
  assert.equal(out.usageTotal.requests, 3);
  assert.equal(out.usageTotal.prompt, 4500);
  assert.equal(out.usageTotal.completion, 150);
  assert.equal(out.usageTotal.cached, 2700);
  assert.equal(out.usageTotal.cached_tokens, 2700);
});
