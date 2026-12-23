// 0.41：用户一次发多张附件图，客户端不再截断（以前 attachImagesToLastUser 写死只发前 4 张、
// 单张 > 10 MB 跳过）。用户原话：「就不设上限，因为我们是客户端 用户接任意api都可以」。
// 这里走和真机同一条 rest 链路（sim 客户端 → 主进程 → 假网关），断言请求体里真的带上了全部图片。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { startGateway } from '../scripts/sim/gateway.mjs';
import { createSimClient } from '../scripts/sim/client.mjs';

// 最小 PNG（1x1 透明）头 + 自定义尾巴，保证每张内容不同（便于断言）
const PNG = Buffer.from('89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000d4944415478da63f8cfc0f01f0005000197d8c6b80000000049454e44ae426082', 'hex');
const pngOf = (n) => Buffer.concat([PNG, Buffer.from(`chunk-${n}`)]);

const imageParts = (content) => (Array.isArray(content) ? content.filter((p) => p && p.type === 'image_url') : []);

test('一次发 7 张附件图：请求体里 7 张全部带 image_url（不再只取前 4 张）', async () => {
  const gw = await startGateway({ mode: 'script', respond: async () => ({ content: '看到全部了' }) });
  const sim = await createSimClient({ label: 'attach-7', gateway: gw, config: { permissionMode: 'full' } });
  try {
    const dir = path.join(sim.env.dataRoot, 'attachments-test');
    mkdirSync(dir, { recursive: true });
    const files = [];
    for (let i = 1; i <= 7; i += 1) {
      const f = path.join(dir, `img-${i}.png`);
      writeFileSync(f, pngOf(i));
      files.push(f);
    }
    const s = await sim.newSession();
    const text = `看看这些题\n\n[附件]\n${files.map((f) => `- ${f}`).join('\n')}`;
    const turn = await sim.send(s, text);
    assert.ok(!turn.error, String(turn.error || ''));
    const main = gw.requests.filter((r) => r.kind === 'main');
    assert.ok(main.length >= 1, '要有主请求');
    const lastUser = [...main[0].messages].reverse().find((m) => m.role === 'user');
    const imgs = imageParts(lastUser?.content);
    assert.equal(imgs.length, 7, `7 张附件都要转成 image_url，实际 ${imgs.length}`);
    assert.ok(imgs.every((p) => /^data:image\/png;base64,/.test(p.image_url?.url || '')));
    // 文本部分仍包含原始消息（含 [附件] 清单）
    const textPart = Array.isArray(lastUser.content) ? lastUser.content.find((p) => p.type === 'text') : null;
    assert.match(textPart?.text || '', /\[附件\]/, '文本 part 仍带原消息');
    assert.ok(files.every((f) => (textPart?.text || '').includes(f)), '7 条附件路径都在文本里');
  } finally {
    await sim.backend()?.shutdown?.();
    await sim.close();
    await gw.close();
  }
});

test('单张超过 10 MB 的图也照发（不再按大小跳过）', async () => {
  const gw = await startGateway({ mode: 'script', respond: async () => ({ content: '大图也看到了' }) });
  const sim = await createSimClient({ label: 'attach-big', gateway: gw, config: { permissionMode: 'full' } });
  try {
    const dir = path.join(sim.env.dataRoot, 'attachments-test');
    mkdirSync(dir, { recursive: true });
    const big = path.join(dir, 'big.png');
    // 10.5 MB：旧逻辑 buf.length > 10MB 会 continue 跳过
    writeFileSync(big, Buffer.concat([PNG, Buffer.alloc(10.5 * 1024 * 1024, 7)]));
    const s = await sim.newSession();
    await sim.send(s, `看大图\n\n[附件]\n- ${big}`);
    const main = gw.requests.filter((r) => r.kind === 'main');
    const lastUser = [...main[0].messages].reverse().find((m) => m.role === 'user');
    const imgs = imageParts(lastUser?.content);
    assert.equal(imgs.length, 1, '超过 10MB 的图也要附上');
    assert.ok(imgs[0].image_url.url.length > 13 * 1024 * 1024, 'base64 长度对应 10.5MB 原图');
  } finally {
    await sim.backend()?.shutdown?.();
    await sim.close();
    await gw.close();
  }
});

test('源码守卫：attachImagesToLastUser 不再有 张数/大小 的 slice 或 continue 截断', async () => {
  const { readFileSync } = await import('node:fs');
  const src = readFileSync(new URL('../desktop/src/main/ipc/ipc-agent.mjs', import.meta.url), 'utf8');
  const start = src.indexOf('async function attachImagesToLastUser');
  const end = src.indexOf('// 运行期模型解析器', start);
  const body = src.slice(start, end);
  assert.ok(start > 0 && end > start, '找得到 attachImagesToLastUser 函数');
  assert.equal(/images\.slice\(/.test(body), false, '不能再按张数 slice');
  assert.equal(/10 \* 1024 \* 1024/.test(body), false, '不能再按 10MB 跳过单张');
  assert.equal(/buf\.length\s*>/.test(body), false, '不再有大小判断');
  assert.match(body, /for \(const p of images\)/, '要遍历全部附件图片');
});
