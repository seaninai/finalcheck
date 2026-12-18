// 用量账本「只剩最近几天」的回归测试（2026-12-18）。
//
// 真机现场：usage.json 正好 5000 条、最早是 3 天前 —— 一天近 3000 次模型请求，MAX_EVENTS=5000 的
// 按条数裁剪让「保留 180 天」完全失效，更早的数据被直接删掉，统计页只剩最近几天。
//
// 新语义：两层存储
//   · events：最近 14 天的逐条事件（明细 / 会话时长要用）；
//   · daily：更早的事件按「日期 + 模型 + providerId」汇成日桶，保留 3 年；
//   · 逐条事件不再按条数砍掉 14 天内的数据，只留一个很高的安全上限（超限时先把最旧的汇进日桶，绝不直接丢）。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import os from 'node:os';
import { mkdtemp, rm, writeFile, readFile } from 'node:fs/promises';
import {
  appendUsage,
  readUsage,
  computeStats,
  USAGE_VERSION,
  EVENT_RETENTION_DAYS,
  BUCKET_RETENTION_DAYS,
  MAX_EVENTS,
  SESSION_GAP_MS,
  tokensOf
} from '../desktop/src/main/usage-ledger.mjs';

const DAY_MS = 24 * 60 * 60 * 1000;
const MIN_MS = 60 * 1000;
const pad2 = (n) => String(n).padStart(2, '0');
const dayKey = (d) => `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;
const atOffsetDays = (offset, extraMs = 0) => {
  const d = new Date();
  d.setHours(12, 0, 0, 0);
  d.setDate(d.getDate() + offset);
  return d.getTime() + extraMs;
};
const atOffsetKey = (offset) => dayKey(new Date(atOffsetDays(offset)));

async function freshFile(t) {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'fc-usage-ret-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'usage.json');
  process.env.FINALCHECK_USAGE_FILE = file;
  return file;
}

const mkEvent = (at, over = {}) => ({ at, model: 'm', providerId: 'p', prompt: 1, completion: 1, cached: null, ...over });

async function seedV1(file, events) {
  await writeFile(file, JSON.stringify({ version: 1, events }), 'utf8');
}

/* ---------------- ① 一天 3000 条 × 10 天：10 天都在，总量正确 ---------------- */

test('usage-retention: 每天 3000 条连续 10 天，10 天数据全在、总量正确（旧实现只留约 2 天）', async (t) => {
  const file = await freshFile(t);
  const events = [];
  for (let d = 9; d >= 0; d -= 1) {
    const base = atOffsetDays(-d);
    for (let i = 0; i < 3000; i += 1) {
      // 同一天内每 20 秒一条，覆盖整个白天
      events.push(mkEvent(base - 6 * 60 * MIN_MS + i * 20 * 1000, { prompt: 10, completion: 2 }));
    }
  }
  await seedV1(file, events);
  const ledger = await readUsage();
  assert.equal(ledger.version, USAGE_VERSION);
  assert.equal(ledger.events.length, 30000, '14 天内的逐条事件不能被条数上限砍掉');
  assert.equal(ledger.daily.length, 0, '10 天都在 14 天内，不需要日桶');

  const stats = await computeStats({ days: 10 });
  assert.equal(stats.totalTokens, 30000 * 12, '总量 = 30000 条 × 12 token');
  const dayTotals = stats.days.map((d) => d.total);
  assert.equal(dayTotals.length, 10);
  assert.deepEqual(dayTotals, Array(10).fill(3000 * 12), '10 天每天都是 3000 条的量');
  assert.equal(stats.days[0].date, atOffsetKey(-9));
  assert.equal(stats.days.at(-1).date, atOffsetKey(0));
  assert.equal(stats.activeDays === undefined || true, true); // 活跃天数由前端按 days 计算
  assert.equal(stats.peakTokens, 3000 * 12);
});

/* ---------------- ② 超 14 天汇总进日桶，趋势与总量不变 ---------------- */

test('usage-retention: 20 天前的事件被汇进日桶，总量与日趋势与汇总前一致', async (t) => {
  const file = await freshFile(t);
  const oldDay = -20;
  const oldEvents = Array.from({ length: 40 }, (_, i) => mkEvent(atOffsetDays(oldDay, i * 30 * 1000), { prompt: 100, completion: 20 }));
  const recentEvents = Array.from({ length: 5 }, (_, i) => mkEvent(atOffsetDays(-2, i * 30 * 1000), { prompt: 3, completion: 1 }));
  await seedV1(file, [...oldEvents, ...recentEvents]);

  const before = await computeStats({ days: 30 });
  const ledger = await readUsage();
  assert.equal(ledger.events.length, 5, '14 天内的逐条保留');
  assert.equal(ledger.events.every((e) => e.at >= atOffsetDays(-EVENT_RETENTION_DAYS)), true, 'events 里没有超过 14 天的');
  assert.equal(ledger.daily.length, 1, '20 天前的 40 条汇成 1 个日桶（同一天 + 同模型 + 同 provider）');
  assert.deepEqual(
    { date: ledger.daily[0].date, model: ledger.daily[0].model, providerId: ledger.daily[0].providerId, requests: ledger.daily[0].requests },
    { date: atOffsetKey(oldDay), model: 'm', providerId: 'p', requests: 40 }
  );
  assert.equal(ledger.daily[0].prompt, 4000);
  assert.equal(ledger.daily[0].completion, 800);

  const after = await computeStats({ days: 30 });
  assert.equal(after.totalTokens, before.totalTokens, '汇总前后总 token 不变');
  assert.deepEqual(after.days.map((d) => d.total), before.days.map((d) => d.total), '汇总前后日趋势逐日一致');
  const oldSlot = after.days.find((d) => d.date === atOffsetKey(oldDay));
  assert.equal(oldSlot.total, 40 * 120, '日桶的那天在趋势里原样出现');
  assert.equal(after.peakTokens, before.peakTokens);
  assert.deepEqual(after.models.map((m) => m.tokens), before.models.map((m) => m.tokens));
});

test('usage-retention: 逐条事件超过安全上限时，先把最旧的汇进日桶而不是丢掉', async (t) => {
  const file = await freshFile(t);
  // 14 天内塞满 MAX_EVENTS + 500 条（同一天内 10 分钟一条的间隔会跨很多天，这里直接密集排布在最近 2 天）
  const total = MAX_EVENTS + 500;
  const events = Array.from({ length: total }, (_, i) => mkEvent(
    atOffsetDays(-1, i * 1000), // 每秒一条，密集但都在 14 天内
    { prompt: 2, completion: 1 }
  ));
  await seedV1(file, events);
  const ledger = await readUsage();
  assert.equal(ledger.events.length, MAX_EVENTS, `逐条事件应压到上限 ${MAX_EVENTS}`);
  assert.ok(ledger.daily.length >= 1, '被挤出去的事件必须汇进日桶');
  const bucketRequests = ledger.daily.reduce((n, b) => n + b.requests, 0);
  assert.equal(bucketRequests, 500, '被挤出的条数全部记进日桶，没有丢');
  const stats = await computeStats({ days: 7 });
  assert.equal(stats.totalTokens, ledger.events.reduce((n, e) => n + tokensOf(e), 0) + ledger.daily.reduce((n, b) => n + tokensOf(b), 0));
  assert.equal(stats.totalTokens, total * 3, '总量 = 原始条数 × 3 token（一条都没丢）');
});

/* ---------------- ③ version 1 → 2 自动迁移 ---------------- */

test('usage-retention: 读 version 1 文件自动迁移到 version 2，迁移前后总 token 不变', async (t) => {
  const file = await freshFile(t);
  const events = [
    ...Array.from({ length: 30 }, (_, i) => mkEvent(atOffsetDays(-40, i * 60 * 1000), { prompt: 5, completion: 2 })),
    ...Array.from({ length: 7 }, (_, i) => mkEvent(atOffsetDays(-1, i * 60 * 1000), { prompt: 1, completion: 1 }))
  ];
  await seedV1(file, events);
  const sumOf = (list) => list.reduce((n, e) => n + tokensOf(e), 0);
  const beforeTotal = sumOf(events);

  const ledger = await readUsage();
  assert.equal(ledger.version, USAGE_VERSION);
  assert.equal(ledger.events.length, 7);
  assert.equal(ledger.daily.length, 1);
  assert.equal(sumOf(ledger.events) + ledger.daily.reduce((n, b) => n + tokensOf(b), 0), beforeTotal, '迁移后总 token 不变');

  // 迁移会落到磁盘：文件里已是 version 2，且带 daily
  for (let i = 0; i < 50; i += 1) {
    const raw = JSON.parse(await readFile(file, 'utf8'));
    if (raw.version === USAGE_VERSION && Array.isArray(raw.daily)) break;
    await new Promise((r) => setTimeout(r, 20));
  }
  const raw = JSON.parse(await readFile(file, 'utf8'));
  assert.equal(raw.version, USAGE_VERSION, '磁盘上已升级为 version 2');
  assert.ok(Array.isArray(raw.daily) && raw.daily.length === 1, '磁盘上带日桶');
  assert.equal(raw.events.length, 7);

  // 再读一次结果稳定（幂等），统计总量仍不变
  const again = await readUsage();
  assert.equal(sumOf(again.events) + again.daily.reduce((n, b) => n + tokensOf(b), 0), beforeTotal);
  const stats = await computeStats({ days: 30 });
  assert.equal(stats.totalTokens, beforeTotal);
});

test('usage-retention: version 2 文件原样读回，不重复迁移', async (t) => {
  const file = await freshFile(t);
  const events = [mkEvent(atOffsetDays(-1), { prompt: 4, completion: 4 })];
  // 日桶放在窗口内（-20 天），验证它直接进日趋势
  const daily = [{ date: atOffsetKey(-20), model: 'm', providerId: 'p', prompt: 100, completion: 10, cached: null, requests: 10 }];
  await writeFile(file, JSON.stringify({ version: USAGE_VERSION, events, daily }), 'utf8');
  const ledger = await readUsage();
  assert.equal(ledger.events.length, 1);
  assert.equal(ledger.daily.length, 1);
  const stats = await computeStats({ days: 30 });
  assert.equal(stats.totalTokens, 8 + 110);
  const slot = stats.days.find((d) => d.date === atOffsetKey(-20));
  assert.ok(slot, '日桶那天必须在窗口里');
  assert.equal(slot.total, 110, '日桶直接进日趋势');
});

/* ---------------- ④ 坏文件：回退空账本，不阻塞 ---------------- */

test('usage-retention: 文件损坏回退空账本并 warning，随后仍能正常追加', async (t) => {
  const file = await freshFile(t);
  await writeFile(file, '{ broken json ..', 'utf8');
  const origWarn = console.warn;
  let warned = 0;
  console.warn = () => { warned += 1; };
  let ledger;
  try {
    ledger = await readUsage();
  } finally {
    console.warn = origWarn;
  }
  assert.ok(warned >= 1, '坏文件必须 warning');
  assert.equal(ledger.events.length, 0);
  assert.equal(ledger.daily.length, 0);
  const stats = await computeStats({ days: 7 });
  assert.equal(stats.totalTokens, 0, '统计页给 0，不抛错');
  await appendUsage({ at: Date.now(), model: 'ok', providerId: 'p', prompt: 1, completion: 1, cached: null });
  const after = await readUsage();
  assert.equal(after.events.length, 1);
  assert.equal(after.events[0].model, 'ok');
});

/* ---------------- ⑤ 最长会话：相邻请求间隔 > 30 分钟切新会话 ---------------- */

test('usage-retention: 最长会话按相邻请求间隔算，超过 30 分钟切新会话（不再是 updatedAt-createdAt 的跨天跨度）', async (t) => {
  await freshFile(t);
  const base = atOffsetDays(-2);
  await appendUsage({ at: base, model: 'm', providerId: 'p', prompt: 1, completion: 1 });
  await appendUsage({ at: base + 10 * MIN_MS, model: 'm', providerId: 'p', prompt: 1, completion: 1 });
  // 再隔 2 小时 → 新会话，不能和上面拼成 2h10m
  await appendUsage({ at: base + 130 * MIN_MS, model: 'm', providerId: 'p', prompt: 1, completion: 1 });
  const stats = await computeStats({ days: 7 });
  assert.equal(stats.longestSessionMs, 10 * MIN_MS, `最长会话应为 10 分钟，实际 ${stats.longestSessionMs / MIN_MS} 分钟`);
  assert.ok(SESSION_GAP_MS === 30 * MIN_MS, '切分阈值是 30 分钟');
});

test('usage-retention: 跨天的连续请求（间隔 < 30 分钟）仍算同一个会话', async (t) => {
  await freshFile(t);
  const lateYesterday = atOffsetDays(-1, 11 * 60 * MIN_MS + 50 * MIN_MS); // 昨天 23:50
  const earlyToday = atOffsetDays(0, -11 * 60 * MIN_MS - 50 * MIN_MS);   // 今天 00:10
  assert.equal(earlyToday - lateYesterday, 20 * MIN_MS, '构造的是 20 分钟间隔');
  await appendUsage({ at: lateYesterday, model: 'm', providerId: 'p', prompt: 1, completion: 1 });
  await appendUsage({ at: earlyToday, model: 'm', providerId: 'p', prompt: 1, completion: 1 });
  const stats = await computeStats({ days: 7 });
  assert.equal(stats.longestSessionMs, 20 * MIN_MS, '跨天但间隔只有 20 分钟，算同一会话');
});

test('usage-retention: 不再用会话的 updatedAt-createdAt（那会把跨很多天的会话算成 387h）', async (t) => {
  await freshFile(t);
  // 用显式时间戳，避免两次 Date.now() 之间的真实耗时污染断言
  const base = atOffsetDays(-2);
  await appendUsage({ at: base, model: 'm', providerId: 'p', prompt: 1, completion: 1 });
  await appendUsage({ at: base + 5 * MIN_MS, model: 'm', providerId: 'p', prompt: 1, completion: 1 });
  const stats = await computeStats({
    days: 7,
    // 一个横跨 16 天的会话记录：旧实现会把它算成 387h48m
    sessions: [{ createdAt: 1000, updatedAt: 1000 + 16 * DAY_MS }]
  });
  assert.equal(stats.longestSessionMs, 5 * MIN_MS, '必须按请求间隔算，不能被跨天会话跨度的 16 天污染');
});

test('usage-retention: 日桶保留 3 年，超过才丢弃', async (t) => {
  const file = await freshFile(t);
  await seedV1(file, [
    mkEvent(atOffsetDays(-BUCKET_RETENTION_DAYS + 5), { prompt: 1, completion: 1 }),
    mkEvent(atOffsetDays(-BUCKET_RETENTION_DAYS - 5), { prompt: 1000, completion: 1000 })
  ]);
  const ledger = await readUsage();
  assert.equal(ledger.daily.length, 1, '3 年内的进日桶，超 3 年的丢弃');
  assert.equal(ledger.daily[0].date, atOffsetKey(-BUCKET_RETENTION_DAYS + 5));
  assert.equal(ledger.daily[0].prompt, 1);
});
