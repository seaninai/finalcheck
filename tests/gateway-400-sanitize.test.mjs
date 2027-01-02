// 网关 400 的两个真实根因（2026-12-18 修复的回归测试）：
//   ① 非 2xx 只记 "HTTP 400" 把网关给的原因丢掉了；400/422 还附「检查 Base URL / 网络 / 代理」的错误提示。
//   ② 历史里带着网关不接受的内容（残缺的 tool_call 配对 / 控制字符 / 截断切出来的半个字符），
//      每次整段重发都是同一个 400 —— 某个对话永久坏掉、新开对话却正常。
// 断言方式：把「发出去的请求体」当字节流，用严格解析器检查（不接受落单代理对、不接受控制字符）。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import os from 'node:os';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';

import {
  runAgentTurn, repairToolHistory, sanitizeConvo, gatewayErrorReason, isContextOverflowReason,
  TOOL_LOST_PLACEHOLDER
} from '../desktop/src/main/agent-service.mjs';
import { readFileTool } from '../src/fs-tools.mjs';
import { dispatchAgentEventRest } from '../desktop/src/renderer/app/use-agent-events.mjs';
import {
  sanitizeForGateway, safeSlice, safeHead, safeTail, hasLoneSurrogate, toWellFormed
} from '../src/text-safe.mjs';

const cfg = (extra = {}) => ({ baseUrl: 'https://mock.example/v1', apiKey: 'k', model: 'm', ...extra });

function sse(chunks) {
  const body = chunks.map((c) => 'data: ' + JSON.stringify(c) + '\n\n').join('') + 'data: [DONE]\n\n';
  return new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream' } });
}

const jsonResponse = (obj, status) => new Response(JSON.stringify(obj), { status, headers: { 'content-type': 'application/json' } });

// 严格校验请求体：落单代理对会让网关的 UTF-8 编码 / JSON 解析失败，控制字符同理。
// （JSON.parse 本身接受 "\ud83d" 这种单个代理转义，所以必须单独扫一遍，不能只靠 parse 通过。）
function assertGatewaySafeBody(raw) {
  const parsed = JSON.parse(raw); // 严格解析器：JSON 语法必须合法
  let lone = 0;
  let ctrl = 0;
  for (let i = 0; i < raw.length; i++) {
    const code = raw.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = raw.charCodeAt(i + 1);
      if (next >= 0xdc00 && next <= 0xdfff) { i++; continue; }
      lone++;
      continue;
    }
    if (code >= 0xdc00 && code <= 0xdfff) { lone++; continue; }
    if (code < 0x20 && code !== 0x09 && code !== 0x0a && code !== 0x0d) ctrl++;
    if (code >= 0x7f && code <= 0x9f) ctrl++;
  }
  // 请求体里的控制字符只能出现在 JSON 转义序列（\n 等在 raw 里是反斜杠 + 字母，不是真控制字符），
  // 真出现了就是历史里带进来的脏字符。
  assert.equal(lone, 0, `请求体里有 ${lone} 个落单代理（半个字符），网关会拒绝`);
  assert.equal(ctrl, 0, `请求体里有 ${ctrl} 个控制字符，网关会拒绝`);
  return parsed;
}

/* ---------------- ① 400 读正文 + 提示语对准 ---------------- */

test('gateway-400: 401/403/5xx 的提示保持原样（仍带网络/代理检查），只有 400/422 换成对准的说法', async () => {
  const out400 = await runAgentTurn({
    config: cfg(), messages: [{ role: 'user', content: 'hi' }], tools: {},
    fetchImpl: async () => jsonResponse({ error: { message: 'invalid image' } }, 400)
  });
  assert.match(out400.error, /invalid image/, '400 必须带上网关给的原因');
  assert.doesNotMatch(out400.error, /Base URL 是否含/, '400 不应再让人去查 Base URL');
  assert.doesNotMatch(out400.error, /测试连接/, '400 不应再让人去做测试连接');
  assert.match(out400.error, /网关拒绝了这次请求内容/);

  const out401 = await runAgentTurn({
    config: cfg(), messages: [{ role: 'user', content: 'hi' }], tools: {},
    fetchImpl: async () => jsonResponse({ error: { message: 'bad key' } }, 401)
  });
  assert.match(out401.error, /HTTP 401/);
  assert.match(out401.error, /Base URL 是否含/, '401 仍保留原有检查提示（不是这次要改的）');
});

test('gateway-400: 读正文优先取 error.message，超过 2000 字会被截断；读正文失败不影响报错', async () => {
  const long = 'x'.repeat(2500);
  const out = await runAgentTurn({
    config: cfg(), messages: [{ role: 'user', content: 'hi' }], tools: {},
    fetchImpl: async () => jsonResponse({ error: { message: long } }, 400)
  });
  assert.match(out.error, /网关拒绝了这次请求内容/);
  assert.ok(!out.error.includes(long), '超长原因必须截断（最多 2000 字）');

  const throwOnBody = await runAgentTurn({
    config: cfg(), messages: [{ role: 'user', content: 'hi' }], tools: {},
    fetchImpl: async () => ({
      ok: false, status: 400, statusText: 'Bad Request',
      text: async () => { throw new Error('body stream broken'); }
    })
  });
  assert.match(throwOnBody.error, /HTTP 400/, '读正文失败也要照常报错，不能因此挂住');
  assert.match(throwOnBody.error, /网关没有给出原因/);
});

test('gateway-400: gatewayErrorReason 解析三种常见正文形态', () => {
  assert.equal(gatewayErrorReason('{"error":{"message":"maximum context length exceeded"}}'), 'maximum context length exceeded');
  assert.equal(gatewayErrorReason('{"message":"bad request"}'), 'bad request');
  assert.equal(gatewayErrorReason('<html><body>Bad Request</body></html>').includes('Bad Request'), true);
  assert.equal(gatewayErrorReason(''), '');
  assert.equal(gatewayErrorReason('   '), '');
});

test('gateway-400: 上下文超长关键词识别（中英都认）', () => {
  for (const s of [
    'maximum context length exceeded', "This model's maximum context length is 8192 tokens",
    'too many tokens', 'Prompt is too long', '超出上下文长度', '上下文超长'
  ]) assert.equal(isContextOverflowReason(s), true, s);
  for (const s of ['invalid image', 'bad request', 'model not found', '']) assert.equal(isContextOverflowReason(s), false, s);
});

/* ---------------- ② 400 自动处理：上下文超长只压一次 ---------------- */

test('gateway-400: 网关报上下文超长 → 压缩一次并重发，第二次成功', async () => {
  const bodies = [];
  const mockFetch = async (_url, opts) => {
    const body = JSON.parse(opts.body);
    bodies.push(body);
    if (bodies.length === 1) return jsonResponse({ error: { message: 'maximum context length exceeded' } }, 400);
    if (bodies.length === 2 && String(body.messages.at(-1)?.content || '').includes('[压缩上下文]')) {
      // 压缩请求本身：给一份交接摘要
      return sse([{ choices: [{ delta: { content: '<summary>压缩后的交接摘要</summary>' } }] }]);
    }
    return sse([{ choices: [{ delta: { content: '压缩后拿到了回答' } }] }]);
  };
  const events = [];
  // 造一段够长的历史，让 compactInTurn 真的有可压缩的内容（否则它按设计不压）
  const history = [];
  for (let i = 0; i < 6; i++) {
    history.push({ role: 'user', content: `第 ${i} 轮问题 ` + 'q'.repeat(4000) });
    history.push({ role: 'assistant', content: `第 ${i} 轮回答 ` + 'a'.repeat(4000) });
  }
  history.push({ role: 'user', content: '继续' });
  const out = await runAgentTurn({
    config: cfg(), messages: history, tools: {}, fetchImpl: mockFetch, retryBaseMs: 1,
    summarize: async () => '<summary>转写摘要</summary>',
    onEvent: (e) => events.push(e)
  });
  assert.equal(out.error, undefined, String(out.error));
  assert.match(out.answer, /压缩后拿到了回答/);
  assert.ok(bodies.some((b) => JSON.stringify(b.messages).includes('[历史摘要]')), '重发的请求里应出现压缩边界');
  assert.ok(events.some((e) => e.kind === 'compact-start'), '应触发一次压缩');
  assert.ok(out.warnings.some((w) => /上下文超长/.test(w)), `warnings=${JSON.stringify(out.warnings)}`);
  for (const b of bodies) assertGatewaySafeBody(JSON.stringify(b));
});

test('gateway-400: 一直返回「上下文超长」→ 只自动压缩重试一次就停，报错带上网关原因', async () => {
  let calls = 0;
  const mockFetch = async () => {
    calls += 1;
    return jsonResponse({ error: { message: 'maximum context length exceeded' } }, 400);
  };
  const history = [];
  for (let i = 0; i < 6; i++) {
    history.push({ role: 'user', content: `第 ${i} 轮问题 ` + 'q'.repeat(4000) });
    history.push({ role: 'assistant', content: `第 ${i} 轮回答 ` + 'a'.repeat(4000) });
  }
  history.push({ role: 'user', content: '继续' });
  const out = await runAgentTurn({
    config: cfg(), messages: history, tools: {}, fetchImpl: mockFetch, retryBaseMs: 1,
    summarize: async () => '<summary>转写摘要</summary>'
  });
  assert.equal(out.answer, undefined);
  assert.match(out.error, /网关拒绝了这次请求内容/);
  assert.match(out.error, /maximum context length exceeded/, '报错必须带上网关给的真实原因');
  // 2026-12-18 评审：上下文超长分支**不做字段降级**，只压缩一次并重发；
  // 压缩后仍超长就直接报错 ⇒ 请求数上限 = 首次 + 压缩请求 + 重发 = 3。
  assert.ok(calls <= 3, `压缩后仍超长应直接停（上限 3 次），实际 ${calls} 次`);
});

/* ---------------- ③ 历史残缺：发请求前就修好 ---------------- */

test('gateway-400: assistant 的 tool_call 没有结果 → 发出去的请求里补上占位 tool 消息', async () => {
  const bodies = [];
  const mockFetch = async (_url, opts) => {
    bodies.push(JSON.parse(opts.body));
    return sse([{ choices: [{ delta: { content: '好' } }] }]);
  };
  const messages = [
    { role: 'user', content: '读一下文件' },
    { role: 'assistant', content: null, tool_calls: [{ id: 'lost_call', type: 'function', function: { name: 'read_file', arguments: '{"path":"a.txt"}' } }] },
    // 注意：这里故意没有 tool 结果（中断 / 旧库 / 压缩边界都可能造成）
    { role: 'user', content: '继续' }
  ];
  const events = [];
  const out = await runAgentTurn({ config: cfg(), messages, tools: {}, fetchImpl: mockFetch, onEvent: (e) => events.push(e) });
  assert.equal(out.error, undefined, String(out.error));
  const sent = bodies[0].messages;
  const toolMsg = sent.find((m) => m.role === 'tool' && m.tool_call_id === 'lost_call');
  assert.ok(toolMsg, '缺失的 tool 结果必须被补上，否则网关校验配对直接 400');
  assert.match(toolMsg.content, /该工具调用未完成，结果丢失/);
  assert.ok(out.warnings.some((w) => /工具调用不完整/.test(w)));
  const repairEv = events.find((e) => e.kind === 'notice' && /工具调用不完整/.test(e.message || ''));
  assert.ok(repairEv && repairEv.internal === true, '孤立/残缺工具调用修补提示应标记 internal: true');
});

test('gateway-400: 找不到对应调用的 tool 消息 → 发出去的请求里已被删掉', async () => {
  const bodies = [];
  const mockFetch = async (_url, opts) => {
    bodies.push(JSON.parse(opts.body));
    return sse([{ choices: [{ delta: { content: '好' } }] }]);
  };
  const messages = [
    { role: 'user', content: '开始' },
    { role: 'assistant', content: '我先看看', tool_calls: [{ id: 'ok_call', type: 'function', function: { name: 'read_file', arguments: '{}' } }] },
    { role: 'tool', tool_call_id: 'ok_call', content: '{"ok":true}' },
    { role: 'tool', tool_call_id: 'ghost_call', content: '{"orphan":true}' }, // 没有对应调用
    { role: 'user', content: '继续' }
  ];
  const out = await runAgentTurn({ config: cfg(), messages, tools: {}, fetchImpl: mockFetch });
  assert.equal(out.error, undefined, String(out.error));
  const sent = bodies[0].messages;
  assert.equal(sent.filter((m) => m.role === 'tool' && m.tool_call_id === 'ghost_call').length, 0, '孤立 tool 消息必须删掉');
  assert.equal(sent.filter((m) => m.role === 'tool' && m.tool_call_id === 'ok_call').length, 1, '正常的配对不能动');
});

test('gateway-400: repairToolHistory 纯函数语义（不动原数组、幂等）', () => {
  const input = [
    { role: 'user', content: 'q' },
    { role: 'assistant', content: null, tool_calls: [{ id: 'a1', type: 'function', function: { name: 'x', arguments: '{}' } }, { id: 'a2', type: 'function', function: { name: 'y', arguments: '{}' } }] },
    { role: 'tool', tool_call_id: 'a1', content: 'r1' },
    { role: 'tool', tool_call_id: 'orphan', content: 'r3' },
    { role: 'user', content: 'q2' }
  ];
  const r = repairToolHistory(input);
  assert.equal(r.added, 1, 'a2 没有结果');
  assert.equal(r.removed, 1, 'orphan 没有调用');
  assert.equal(input.length, 5, '不能改原数组');
  const roles = r.messages.map((m) => m.role);
  assert.deepEqual(roles, ['user', 'assistant', 'tool', 'tool', 'user']);
  assert.equal(r.messages[3].tool_call_id, 'a2');
  assert.equal(r.messages[3].content, TOOL_LOST_PLACEHOLDER);
  const again = repairToolHistory(r.messages);
  assert.equal(again.changed, false, '修好之后必须幂等，否则每轮都改历史（前缀缓存全断）');
});

/* ---------------- ④ 脏字符：控制字符 / 半个字符 ---------------- */

test('text-safe: 去控制字符但保留 \\t \\n \\r', () => {
  const dirty = 'a\u0000b\u0001c\u0008d\t e\nf\rg\u007f';
  assert.equal(sanitizeForGateway(dirty), 'abcd\t e\nf\rg');
});

test('text-safe: 落单代理修成 U+FFFD，合法 emoji 原样保留', () => {
  const emoji = '\u{1F600}';
  const lone = 'x' + emoji.slice(0, 1) + 'y'; // 只有高代理
  assert.equal(hasLoneSurrogate(lone), true);
  const fixed = toWellFormed(lone);
  assert.equal(hasLoneSurrogate(fixed), false);
  assert.equal(fixed.includes('\uFFFD'), true);
  assert.equal(toWellFormed('a' + emoji + 'b'), 'a' + emoji + 'b');
});

test('text-safe: 按长度截断不会切在代理对中间', () => {
  const emoji = '\u{1F600}';
  const text = 'a' + emoji.repeat(5) + 'b';
  for (let n = 0; n <= text.length; n++) {
    assert.equal(hasLoneSurrogate(safeHead(text, n)), false, `safeHead(${n})`);
    assert.equal(hasLoneSurrogate(safeTail(text, n)), false, `safeTail(${n})`);
  }
  // 切点落在半个 emoji 上时，宁可少一个字符也不出半个
  assert.equal(safeHead('a' + emoji, 2), 'a');
  assert.equal(safeTail(emoji + 'b', 2), 'b');
  assert.equal(safeSlice('a' + emoji + 'b', 1, 3).includes('\uFFFD'), false);
  assert.equal(hasLoneSurrogate(safeSlice('a' + emoji + 'b', 1, 3)), false);
});

test('gateway-400: 历史里的控制字符与半个字符 → 发出去的请求体严格可解析', async () => {
  const bodies = [];
  const mockFetch = async (_url, opts) => {
    // 用原始字符串校验，不预先 parse
    assertGatewaySafeBody(opts.body);
    bodies.push(JSON.parse(opts.body));
    return sse([{ choices: [{ delta: { content: '好' } }] }]);
  };
  const emoji = '\u{1F600}';
  const messages = [
    { role: 'user', content: '带空字节的历史\u0000还有\u0007响铃' },
    { role: 'assistant', content: null, tool_calls: [{ id: 'c1', type: 'function', function: { name: 'read_file', arguments: '{"path":"a\u0000.txt"}' } }] },
    { role: 'tool', tool_call_id: 'c1', content: '结果\u0001里' + '有半个字符:' + emoji.slice(0, 1) },
    { role: 'user', content: '继续' }
  ];
  const events = [];
  const out = await runAgentTurn({ config: cfg(), messages, tools: {}, fetchImpl: mockFetch, onEvent: (e) => events.push(e) });
  assert.equal(out.error, undefined, String(out.error));
  assert.equal(out.answer, '好');
  assert.ok(out.warnings.some((w) => /网关不接受的字符/.test(w)), `warnings=${JSON.stringify(out.warnings)}`);
  const cleanEv = events.find((e) => e.kind === 'notice' && /网关不接受的字符/.test(e.message || ''));
  assert.ok(cleanEv && cleanEv.internal === true, '非法字符自动清理提示应标记 internal: true');
  const toolMsg = bodies[0].messages.find((m) => m.role === 'tool');
  assert.ok(!toolMsg.content.includes('\u0001'));
  assert.equal(hasLoneSurrogate(toolMsg.content), false);
});

test('gateway-400: sanitizeConvo 只改脏内容（干净历史零改动）', () => {
  const clean = [{ role: 'user', content: '正常中文与 emoji ' + '\u{1F600}' }];
  assert.equal(sanitizeConvo(clean), 0);
  assert.equal(clean[0].content, '正常中文与 emoji ' + '\u{1F600}');
  const dirty = [{ role: 'tool', content: 'x\u0000y' }];
  assert.equal(sanitizeConvo(dirty), 1);
  assert.equal(dirty[0].content, 'xy');
});

/* ---------------- ⑤ read_file：UTF-16 识别 / 二进制拒绝 / 截断边界 ---------------- */

test('read_file: UTF-16LE（带 BOM）按正确编码解码，内容正确', async (t) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'fc-400-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'le.txt');
  const text = '第一行：中文 \u{1F600}\r\n第二行\r\n';
  // 手写 UTF-16LE + BOM，不依赖任何编码库
  const body = Buffer.from(text, 'utf16le');
  await writeFile(file, Buffer.concat([Buffer.from([0xff, 0xfe]), body]));
  const r = await readFileTool({ path: file });
  assert.equal(r.error, undefined, String(r.error));
  assert.equal(r.encoding, 'utf-16le');
  assert.equal(r.content.includes('第一行：中文'), true, `content=${JSON.stringify(r.content.slice(0, 60))}`);
  assert.equal(r.content.includes('\u0000'), false, '不能把 NUL 当正文塞进上下文');
  assert.equal(hasLoneSurrogate(r.content), false);
});

test('read_file: UTF-16BE（带 BOM）同样解码正确', async (t) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'fc-400-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'be.txt');
  const text = 'BE 编码的中文内容\n';
  const le = Buffer.from(text, 'utf16le');
  const be = Buffer.from(le);
  be.swap16();
  await writeFile(file, Buffer.concat([Buffer.from([0xfe, 0xff]), be]));
  const r = await readFileTool({ path: file });
  assert.equal(r.error, undefined, String(r.error));
  assert.equal(r.encoding, 'utf-16be');
  assert.equal(r.content.includes('BE 编码的中文内容'), true, `content=${JSON.stringify(r.content.slice(0, 60))}`);
});

test('read_file: 无 BOM 的 UTF-16LE（空字节很多）也能识别', async (t) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'fc-400-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'nobom.txt');
  await writeFile(file, Buffer.from('无 BOM 的中文内容，用来确认空字节判据\n', 'utf16le'));
  const r = await readFileTool({ path: file });
  assert.equal(r.error, undefined, String(r.error));
  assert.equal(r.encoding, 'utf-16le');
  assert.equal(r.content.includes('无 BOM 的中文内容'), true, `content=${JSON.stringify(r.content.slice(0, 60))}`);
});

test('read_file: 含空字节的二进制文件直接拒绝，原始字节不进上下文', async (t) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'fc-400-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const bin = path.join(dir, 'mixed.bin');
  // 前半是文本、后半塞一堆空字节：不是 UTF-16 的奇偶分布，应判二进制
  await writeFile(bin, Buffer.concat([Buffer.from('PNG-ish header text'), Buffer.from([0x00, 0x00, 0x00, 0x00, 0x01, 0x00, 0x02, 0x00])]));
  const r = await readFileTool({ path: bin });
  assert.match(r.error || '', /二进制/);
  assert.equal(r.content, undefined, '拒绝时不能返回原始字节内容');
});

test('read_file: 分页正好切在 emoji 中间时，输出不含半个字符', async (t) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'fc-400-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'emoji.txt');
  const text = 'x'.repeat(999) + '\u{1F600}' + 'y'.repeat(3000); // 第 1000~1001 位是 emoji
  await writeFile(file, text);
  const r = await readFileTool({ path: file, offset: 0, limit: 1001 }); // limit 最小 1000，这里正好把 emoji 切开
  assert.equal(r.error, undefined, String(r.error));
  assert.equal(hasLoneSurrogate(r.content), false, '分页切点不能留下半个代理对');
  assert.ok(r.nextOffset != null);
  const second = await readFileTool({ path: file, offset: r.nextOffset, limit: 1000 });
  assert.equal(hasLoneSurrogate(second.content), false);
});

/* ---------------- ⑥ 端到端：截断处正好有 emoji 的长工具结果 ---------------- */

test('gateway-400: 工具结果超长且截断处正好有 emoji → 请求体严格可解析且内容正确', async () => {
  // 长度刚好越过 MAX_INLINE_RESULT(20000)：旧实现在 12000 / 尾部 -4000 处切，切点可能落在 emoji 中间
  const emoji = '\u{1F600}';
  const payload = 'a'.repeat(11999) + emoji + 'b'.repeat(9000) + emoji.repeat(10);
  const bodies = [];
  let call = 0;
  const mockFetch = async (_url, opts) => {
    assertGatewaySafeBody(opts.body);
    bodies.push(JSON.parse(opts.body));
    call += 1;
    if (call === 1) {
      return sse([{ choices: [{ delta: { tool_calls: [{ index: 0, id: 'big', function: { name: 'big_tool', arguments: '{}' } }] } }] }]);
    }
    return sse([{ choices: [{ delta: { content: '看完了' } }] }]);
  };
  const out = await runAgentTurn({
    config: cfg(),
    messages: [{ role: 'user', content: '跑个大结果' }],
    tools: { big_tool: async () => ({ text: payload }) },
    fetchImpl: mockFetch
  });
  assert.equal(out.error, undefined, String(out.error));
  assert.equal(out.answer, '看完了');
  const toolMsg = bodies[1].messages.find((m) => m.role === 'tool');
  assert.ok(toolMsg, '第二次请求应带上工具结果');
  assert.equal(hasLoneSurrogate(toolMsg.content), false);
  assert.match(toolMsg.content, /结果过长/, '超长结果仍走「头+尾+落盘路径」策略');
  assert.match(toolMsg.content, /完整输出:/);
  // 内容正确性：开头那段 a 和尾部那段 emoji 都还在
  assert.ok(toolMsg.content.includes('aaaaaaaaaa'));
  assert.ok(toolMsg.content.includes(emoji));
});

test('gateway-400: 正常工具结果逐字节不变（清理不能破坏前缀缓存）', async () => {
  const bodies = [];
  let call = 0;
  const mockFetch = async (_url, opts) => {
    bodies.push(JSON.parse(opts.body));
    call += 1;
    if (call === 1) {
      return sse([{ choices: [{ delta: { tool_calls: [{ index: 0, id: 'c1', function: { name: 'echo', arguments: '{}' } }] } }] }]);
    }
    return sse([{ choices: [{ delta: { content: '好' } }] }]);
  };
  const result = { ok: true, text: '中文结果 \u{1F600} 带 emoji，还有 tab\t与换行\n第二行' };
  const out = await runAgentTurn({
    config: cfg(), messages: [{ role: 'user', content: 'q' }], tools: { echo: async () => result }, fetchImpl: mockFetch
  });
  assert.equal(out.error, undefined, String(out.error));
  const toolMsg = bodies[1].messages.find((m) => m.role === 'tool');
  assert.equal(toolMsg.content, JSON.stringify(result), '干净结果必须逐字节原样（脏改动会断掉网关前缀缓存）');
});

test('gateway-400: 内部技术修补/降级提示均带 internal: true，渲染层不向聊天流推送干扰 notice', async () => {
  const events = [];
  const mockFetch = async (_url, opts) => {
    assertGatewaySafeBody(opts.body);
    const body = JSON.parse(opts.body);
    if (body.tool_choice) {
      return new Response('{"error":{"message":"tool_choice is not supported"}}', {
        status: 400, headers: { 'content-type': 'application/json' }
      });
    }
    return sse([{ choices: [{ delta: { content: '完成' } }] }]);
  };
  const emoji = '\u{1F600}';
  const messages = [
    { role: 'user', content: '测试\u0000' + emoji.slice(0, 1) },
    { role: 'assistant', content: null, tool_calls: [{ id: 'lost_1', type: 'function', function: { name: 'read_file', arguments: '{}' } }] },
    { role: 'user', content: '继续' }
  ];
  const out = await runAgentTurn({
    config: cfg(),
    messages,
    tools: {},
    forceFirstToolChoice: true,
    fetchImpl: mockFetch,
    onEvent: (e) => events.push(e)
  });
  assert.equal(out.error, undefined, String(out.error));
  assert.equal(out.answer, '完成');

  const noticeOrWarn = events.filter((e) => e.kind === 'notice' || e.kind === 'warning');
  assert.ok(noticeOrWarn.some((e) => /网关不接受的字符/.test(e.message || '')), '应保留字符清理内部事件');
  assert.ok(noticeOrWarn.some((e) => /工具调用不完整/.test(e.message || '')), '应保留工具配对修补内部事件');
  assert.ok(noticeOrWarn.some((e) => /tool_choice/.test(e.message || '')), '应保留 tool_choice 降级内部事件');
  assert.ok(noticeOrWarn.every((e) => e.internal === true), `内部技术修复事件必须全部 internal: true，实际=${JSON.stringify(noticeOrWarn)}`);

  const pushed = [];
  const makeArgs = (ev) => ({
    p: { sessionId: 's1', ev },
    sid: 's1',
    ev,
    activeIdRef: { current: 's1' },
    runsRef: { current: new Map([['s1', {}]]) },
    inflightRef: { current: new Set(['s1']) },
    ownRunIdsRef: { current: new Set() },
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
    setMessages: () => {},
    setTokenSpeedBySession: () => {},
    pushNoticeRef: { current: (msg) => pushed.push(msg) }
  });
  for (const ev of noticeOrWarn) dispatchAgentEventRest(makeArgs(ev));
  assert.deepEqual(pushed, [], '内部技术修复事件不应推送到聊天流 notice');

  dispatchAgentEventRest(makeArgs({ kind: 'warning', message: '预算还剩最后 1 轮' }));
  assert.deepEqual(pushed, ['预算还剩最后 1 轮'], '用户可见告警仍应正常推送到聊天流');
});
