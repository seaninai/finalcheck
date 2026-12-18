// 2026-12-18 评审意见的回归测试（承接 gateway-400-sanitize.test.mjs）：
//   ① GBK 等非 UTF-8 文件：read_file 不报错（返回内容 + encoding:'unknown' + 提示），
//      write_file 允许整体重写，edit_file 明确拒绝（改一笔写回去会毁文件）。
//   ② UTF-16 不再两头被拒：edit_file 按原编码读→改→写回，BOM 与 LE/BE 保持一致；write_file 覆盖同样保编码。
//   ③ 4xx 降级不再要求网关正文提到字段名：先读正文 → 先判上下文超长 → 其余照旧去掉字段重发一次；
//      重发成功才关字段，重发仍失败时用**第一次**响应的原因报错。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import os from 'node:os';
import { mkdtemp, writeFile, readFile, rm } from 'node:fs/promises';

import { runAgentTurn } from '../desktop/src/main/agent-service.mjs';
import { readFileTool, editFileTool, writeFileTool } from '../src/fs-tools.mjs';

const cfg = (extra = {}) => ({ baseUrl: 'https://mock.example/v1', apiKey: 'k', model: 'm', ...extra });
const json = (obj, status) => new Response(JSON.stringify(obj), { status, headers: { 'content-type': 'application/json' } });
const emptyBody = (status) => new Response('', { status, headers: { 'content-type': 'application/json' } });
function sse(chunks) {
  const body = chunks.map((c) => 'data: ' + JSON.stringify(c) + '\n\n').join('') + 'data: [DONE]\n\n';
  return new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream' } });
}
const tmp = async (t) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'fc-review-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
};

/* ---------------- ① GBK 等非 UTF-8 ---------------- */

test('review: GBK 文件 read_file 不报错，返回 encoding:unknown 与提示', async (t) => {
  const dir = await tmp(t);
  const file = path.join(dir, 'gbk.txt');
  // 典型 GBK 字节：C4 E3 BA C3 A3 AC CA C0 BD E7（"你好，世界"）
  await writeFile(file, Buffer.from([0xc4, 0xe3, 0xba, 0xc3, 0xa3, 0xac, 0xca, 0xc0, 0xbd, 0xe7]));
  const r = await readFileTool({ path: file });
  assert.equal(r.error, undefined, `GBK 文件不该被拒：${r.error}`);
  assert.equal(r.encoding, 'unknown');
  assert.match(String(r.hint || ''), /GBK|非 UTF-8/);
  assert.ok(String(r.content || '').length > 0, '内容要返回（按 UTF-8 解码的乱码也算），不能变成空串');
});

test('review: GBK 文件 write_file 可以整体重写（结果是 UTF-8）', async (t) => {
  const dir = await tmp(t);
  const file = path.join(dir, 'gbk-overwrite.txt');
  await writeFile(file, Buffer.from([0xc4, 0xe3, 0xba, 0xc3]));
  const w = await writeFileTool({ path: file, content: '重写后的 UTF-8 内容\n' });
  assert.equal(w.error, undefined, `write_file 不该拒绝整体重写：${w.error}`);
  assert.equal(w.created, false);
  assert.equal(await readFile(file, 'utf8'), '重写后的 UTF-8 内容\n');
  const r = await readFileTool({ path: file });
  assert.equal(r.encoding, undefined, '重写后应是普通 UTF-8（不再带 encoding 标记）');
});

test('review: GBK 文件 edit_file 明确拒绝（避免写坏原编码）', async (t) => {
  const dir = await tmp(t);
  const file = path.join(dir, 'gbk-edit.txt');
  await writeFile(file, Buffer.from([0xc4, 0xe3, 0xba, 0xc3, 0xa3, 0xac, 0xca, 0xc0, 0xbd, 0xe7]));
  const before = await readFile(file);
  const r = await editFileTool({ path: file, old_string: 'x', new_string: 'y' });
  assert.match(String(r.error || ''), /GBK|非 UTF-8|write_file/, `edit_file 应拒绝：${r.error}`);
  assert.equal(r.encoding, 'unknown');
  assert.deepEqual(await readFile(file), before, '拒绝时文件不能被改动');
});

/* ---------------- ② UTF-16 按原编码写回 ---------------- */

test('review: UTF-16LE 带 BOM 的文件 edit_file 改完仍是 FF FE 开头，中文正确', async (t) => {
  const dir = await tmp(t);
  const file = path.join(dir, 'le-edit.txt');
  const origin = '第一行\r\n第二行\r\n';
  await writeFile(file, Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(origin, 'utf16le')]));
  const r = await editFileTool({ path: file, old_string: '第二行', new_string: '第二行已修改' });
  assert.equal(r.error, undefined, `edit_file 不该拒绝 UTF-16：${r.error}`);
  assert.equal(r.encoding, 'utf-16le');
  const bytes = await readFile(file);
  assert.equal(bytes[0], 0xff);
  assert.equal(bytes[1], 0xfe);
  const text = bytes.subarray(2).toString('utf16le');
  assert.equal(text, '第一行\r\n第二行已修改\r\n', `实际=${JSON.stringify(text)}`);
  // 再读一次确认 read_file 也认得
  const back = await readFileTool({ path: file });
  assert.equal(back.encoding, 'utf-16le');
  assert.match(back.content, /第二行已修改/);
});

test('review: UTF-16BE 带 BOM 的文件 edit_file 保持 BE + BOM', async (t) => {
  const dir = await tmp(t);
  const file = path.join(dir, 'be-edit.txt');
  const le = Buffer.from('甲\r\n乙\r\n', 'utf16le');
  const be = Buffer.from(le);
  be.swap16();
  await writeFile(file, Buffer.concat([Buffer.from([0xfe, 0xff]), be]));
  const r = await editFileTool({ path: file, old_string: '乙', new_string: '丙' });
  assert.equal(r.error, undefined, String(r.error));
  const bytes = await readFile(file);
  assert.equal(bytes[0], 0xfe);
  assert.equal(bytes[1], 0xff);
  const body = Buffer.from(bytes.subarray(2));
  body.swap16();
  assert.equal(body.toString('utf16le'), '甲\r\n丙\r\n');
  assert.equal(r.encoding, 'utf-16be');
});

test('review: UTF-16LE 文件 write_file 覆盖仍按 UTF-16LE + BOM 写回', async (t) => {
  const dir = await tmp(t);
  const file = path.join(dir, 'le-write.txt');
  await writeFile(file, Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from('旧内容\r\n', 'utf16le')]));
  const w = await writeFileTool({ path: file, content: '新内容\r\n' });
  assert.equal(w.error, undefined, `write_file 不该拒绝 UTF-16：${w.error}`);
  assert.equal(w.encoding, 'utf-16le');
  const bytes = await readFile(file);
  assert.equal(bytes[0], 0xff);
  assert.equal(bytes[1], 0xfe);
  assert.equal(bytes.subarray(2).toString('utf16le'), '新内容\r\n');
});

/* ---------------- ③ 4xx 降级 ---------------- */

test('review: 网关 400 正文为空 → 去掉 stream_options 重发成功，本回合正常完成', async () => {
  const bodies = [];
  let n = 0;
  const mockFetch = async (_url, opts) => {
    const body = JSON.parse(opts.body);
    bodies.push(body);
    n += 1;
    if (n === 1) return emptyBody(400);          // 第一次 400，正文为空（没说原因）
    if (body.stream_options) return emptyBody(400); // 还带字段就继续 400
    return sse([{ choices: [{ delta: { content: '降级后成功' } }] }]);
  };
  const out = await runAgentTurn({
    config: cfg(), messages: [{ role: 'user', content: 'hi' }], tools: {}, fetchImpl: mockFetch, retryBaseMs: 1
  });
  assert.equal(out.error, undefined, `正文为空时也要能降级成功：${out.error}`);
  assert.match(out.answer, /降级后成功/);
  assert.equal(bodies[0].stream_options?.include_usage, true, '第一次必须带 stream_options');
  assert.equal(bodies[1].stream_options, undefined, '重发必须去掉该字段');
});

test('review: 两次都 400 {"error":{"message":"bad X"}} → 报错含 bad X（用第一次响应的原因）', async () => {
  let n = 0;
  const mockFetch = async () => {
    n += 1;
    return json({ error: { message: 'bad X' } }, 400);
  };
  const out = await runAgentTurn({
    config: cfg(), messages: [{ role: 'user', content: 'hi' }], tools: {}, fetchImpl: mockFetch, retryBaseMs: 1
  });
  assert.equal(out.answer, undefined);
  assert.match(String(out.error || ''), /bad X/, `报错必须带第一次响应的原因：${out.error}`);
  assert.match(String(out.error || ''), /网关拒绝了这次请求内容/);
  assert.doesNotMatch(String(out.error || ''), /Base URL 是否含/);
  assert.ok(n <= 2, `去掉字段重发一次后应停止，实际 ${n} 次`);
});

test('review: 上下文超长时不做字段降级（直接压缩，原因优先用第一次响应）', async () => {
  const bodies = [];
  const mockFetch = async (_url, opts) => {
    const body = JSON.parse(opts.body);
    bodies.push(body);
    const isCompact = String(body.messages.at(-1)?.content || '').includes('[压缩上下文]');
    if (!isCompact && bodies.filter((b) => !String(b.messages.at(-1)?.content || '').includes('[压缩上下文]')).length === 1) {
      return json({ error: { message: 'maximum context length exceeded' } }, 400);
    }
    if (isCompact) return sse([{ choices: [{ delta: { content: '<summary>摘要</summary>' } }] }]);
    return sse([{ choices: [{ delta: { content: '压缩后成功' } }] }]);
  };
  const history = [];
  for (let i = 0; i < 6; i++) {
    history.push({ role: 'user', content: `问题 ${i} ` + 'q'.repeat(4000) });
    history.push({ role: 'assistant', content: `回答 ${i} ` + 'a'.repeat(4000) });
  }
  history.push({ role: 'user', content: '继续' });
  const out = await runAgentTurn({
    config: cfg(), messages: history, tools: {}, fetchImpl: mockFetch, retryBaseMs: 1,
    summarize: async () => '<summary>转写摘要</summary>'
  });
  assert.equal(out.error, undefined, String(out.error));
  assert.match(out.answer, /压缩后成功/);
  assert.ok(out.warnings.some((w) => /上下文超长/.test(w)));
  // 超长分支里不应出现「去掉字段的重发」：除压缩请求外的请求都应带 stream_options
  const nonCompact = bodies.filter((b) => !String(b.messages.at(-1)?.content || '').includes('[压缩上下文]'));
  assert.ok(nonCompact.every((b) => b.stream_options?.include_usage === true), '超长分支不做字段降级');
});
