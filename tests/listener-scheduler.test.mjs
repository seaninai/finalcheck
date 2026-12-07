// 0.37.0 监听器：存储 + 调度器。用假来源 / 假投递 / 显式时钟驱动，不联网、不跑真命令。
//
// 锁住的是几条「错了会静默坏掉」的语义：
//   基线不投递、投递成功才推进、投递失败重投、永久失败立刻停用、临时失败指数退避、
//   额度问题等重置不算失败、会话没了就停用、暂停 / 继续 / 删除、单次 tick 的并发上限。
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, rmSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { loadListeners, saveListeners, listenerFile } from '../desktop/src/main/listener-store.mjs';
import * as sched from '../desktop/src/main/listener-scheduler.mjs';
import { LISTENER_LIMITS } from '../desktop/src/main/listeners.mjs';

const tmpDir = () => mkdtempSync(path.join(tmpdir(), 'fc-listener-'));

function harness({ check, deliver, cancelRows = [] } = {}) {
  const calls = { checks: [], delivered: [], cancelled: [], enabled: [], notices: [] };
  return {
    calls,
    async start({ dir, sessionProjectPath = null, githubLimited = null, skipLoad = true } = {}) {
      // 调度器是模块级单例：上一个用例留下的条目会在启动时的自动 tick 里被当成「到期」查一遍。
      // 先清空，再启动，保证每个用例只看到自己放的条目。
      sched.__setItemsForTest([]);
      const r = await sched.startListenerScheduler({
        getDataRoot: () => dir,
        skipLoad,
        check: async (item) => {
          calls.checks.push(item.id);
          return check ? check(item) : { ok: true, items: [] };
        },
        deliver: async (listener, items, prompt) => {
          calls.delivered.push({ listener, items, prompt });
          return deliver ? deliver(listener, items, prompt) : { ok: true };
        },
        onCancel: async (id, ids) => {
          calls.cancelled.push(id ?? ids);
          return cancelRows;
        },
        onEnable: async (id) => { calls.enabled.push(id); },
        onNotify: async (sessionId, text) => { calls.notices.push({ sessionId, text }); },
        sessionProjectPath,
        githubLimited
      });
      await sched.__settleForTest(); // 启动时那次自动 tick 落定，后面的显式 tick 才不会被它吞掉
      return r;
    }
  };
}

test('存储：写读回环、原子写不留 tmp；坏档备份成 .bad 并按空列表启动', async () => {
  const dir = tmpDir();
  try {
    const items = [{ id: 'lis-a', sessionId: 's', type: 'github-issues', repo: 'o/r', everyMs: 300_000, seen: ['issue:1'], primed: true, floorAt: 1000 }];
    const saved = await saveListeners(items, () => dir);
    assert.equal(saved.ok, true);
    assert.equal(readdirSync(dir).filter((f) => f.includes('.tmp-')).length, 0);
    const back = await loadListeners(() => dir);
    assert.equal(back.ok, true);
    assert.equal(back.items[0].seen[0], 'issue:1');
    assert.equal(back.items[0].floorAt, 1000);
    // 坏档
    writeFileSync(listenerFile(() => dir), '{ not json', 'utf8');
    const bad = await loadListeners(() => dir);
    assert.equal(bad.ok, false);
    assert.equal(bad.items.length, 0);
    assert.equal(readdirSync(dir).filter((f) => f.includes('.bad-')).length, 1);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('基线：建的时候查一次只记「已见」，同一份内容不再投递；出现新条目才投递一次', async () => {
  const dir = tmpDir();
  let feed = ['a', 'b'];
  const h = harness({ check: async () => ({ ok: true, items: feed.map((key) => ({ key, title: key, at: 1_000_000 })) }) });
  try {
    await h.start({ dir });
    const made = await sched.addListener(
      { sessionId: 's1', type: 'github-issues', repo: 'o/r', everyMs: 60_000, at: 500_000, id: 'lis-a' },
      { prime: true }
    );
    assert.equal(made.ok, true, JSON.stringify(made));
    assert.equal(made.baseline, 2);
    assert.equal(h.calls.delivered.length, 0, '基线检查不投递');
    assert.deepEqual(sched.listListeners('s1')[0].seenCount, 2);
    // 同一份内容：不投递
    feed = ['b', 'a'];
    await sched.tick(Date.now() + 61_000);
    assert.equal(h.calls.delivered.length, 0);
    // 新条目：投递一次，带固定的 occurrence key
    feed = ['c', 'a', 'b'];
    await sched.tick(Date.now() + 122_000);
    assert.equal(h.calls.delivered.length, 1);
    const sent = h.calls.delivered[0];
    assert.deepEqual(sent.items.map((x) => x.key), ['c']);
    assert.match(sent.listener.occurrence, /^listener:lis-a:1:/);
    assert.match(sent.prompt, /【监听器】/);
    // 投递之后推进了 seen：再查一次同样的内容，不再投递
    await sched.tick(Date.now() + 183_000);
    assert.equal(h.calls.delivered.length, 1);
    const back = await loadListeners(() => dir);
    assert.ok(back.items[0].seen.includes('c'), '投递成功后才记 seen');
  } finally { sched.stopListenerScheduler(); rmSync(dir, { recursive: true, force: true }); }
});

test('投递成功才推进：投递抛错 / 返回非 ok 都不记 seen，下一轮重投', async () => {
  const dir = tmpDir();
  let fail = true;
  const h = harness({
    check: async () => ({ ok: true, items: [{ key: 'a', title: 'a' }, { key: 'b', title: 'b' }] }),
    deliver: async () => { if (fail) throw new Error('队列不可用'); return { ok: true }; }
  });
  try {
    await h.start({ dir });
    sched.__setItemsForTest([{
      id: 'lis-a', sessionId: 's1', type: 'github-issues', repo: 'o/r', everyMs: 60_000,
      nextAt: 1000, enabled: true, primed: true, seen: ['a'], floorAt: 0, createdAt: 1, lastCheckAt: 0, lastNew: 0, runCount: 0, lastError: '', consecutiveErrors: 0
    }]);
    await sched.tick(2000); // 投递失败
    let item = sched.listListeners()[0];
    assert.equal(item.lastError.includes('队列不可用'), true);
    assert.equal(item.seenCount, 1, '投递失败不能推进 seen');
    assert.ok(item.nextAt >= 2000 + 60_000, '投递失败一分钟后再试（不超过间隔）');
    fail = false;
    await sched.tick(999_999); // 重投成功
    assert.equal(h.calls.delivered.at(-1).items.length, 1, '只重投 b（a 已在 seen）');
    item = sched.listListeners()[0];
    assert.equal(item.seenCount, 2);
    assert.equal(item.lastError, '');
  } finally { sched.stopListenerScheduler(); rmSync(dir, { recursive: true, force: true }); }
});

test('投递返回 fatal（会话没了）→ 立刻停用并写明原因', async () => {
  const dir = tmpDir();
  const h = harness({
    check: async () => ({ ok: true, items: [{ key: 'x', title: 'x' }] }),
    deliver: async () => ({ ok: false, fatal: true, error: '这个会话已经不存在了' })
  });
  try {
    await h.start({ dir });
    sched.__setItemsForTest([{ id: 'lis-a', sessionId: 'gone', type: 'github-issues', repo: 'o/r', everyMs: 60_000, nextAt: 1000, enabled: true, primed: true, seen: [], floorAt: 0 }]);
    await sched.tick(2000);
    const item = sched.listListeners()[0];
    assert.equal(item.enabled, false);
    assert.match(item.lastError, /会话/);
    assert.ok(h.calls.notices.some((n) => n.text.includes('已停用')));
  } finally { sched.stopListenerScheduler(); rmSync(dir, { recursive: true, force: true }); }
});

test('会话被删（即使没有新事件）：检查前发现 → 不再查来源，直接停用', async () => {
  const dir = tmpDir();
  const h = harness({ check: async () => ({ ok: true, items: [] }) });
  try {
    await h.start({ dir, sessionProjectPath: async () => null });
    sched.__setItemsForTest([{ id: 'lis-a', sessionId: 'gone', type: 'github-issues', repo: 'o/r', everyMs: 60_000, nextAt: 1000, enabled: true, primed: true, seen: [], floorAt: 0 }]);
    await sched.tick(2000);
    assert.equal(h.calls.checks.length, 0, '会话没了就不该再去查来源');
    const item = sched.listListeners()[0];
    assert.equal(item.enabled, false);
    assert.match(item.lastError, /会话/);
  } finally { sched.stopListenerScheduler(); rmSync(dir, { recursive: true, force: true }); }
});

test('会话被移到别的项目：命令监听器停用（不再在旧目录跑），issue 监听器更新项目路径继续看', async () => {
  const dir = tmpDir();
  const h = harness({ check: async () => ({ ok: true, items: [] }) });
  try {
    await h.start({ dir, sessionProjectPath: async () => 'D:/new-project' });
    sched.__setItemsForTest([
      { id: 'lis-cmd', sessionId: 's1', type: 'command', projectPath: 'D:/old-project', command: 'echo 1', everyMs: 60_000, nextAt: 1000, enabled: true, primed: true, seen: [], floorAt: 0 },
      { id: 'lis-gh', sessionId: 's2', type: 'github-issues', projectPath: 'D:/old-project', repo: 'o/r', everyMs: 60_000, nextAt: 1000, enabled: true, primed: true, seen: [], floorAt: 0 }
    ]);
    await sched.tick(2000);
    const cmd = sched.listListeners().find((x) => x.id === 'lis-cmd');
    const gh = sched.listListeners().find((x) => x.id === 'lis-gh');
    assert.equal(cmd.enabled, false, '命令监听器的 cwd 语义变了 → 停用');
    assert.match(cmd.lastError, /移到其它项目/);
    assert.equal(h.calls.checks.includes('lis-cmd'), false, '不该在旧目录里执行命令');
    assert.equal(gh.enabled, true, 'issue 监听器只跟仓库走');
    assert.equal(gh.projectPath, 'D:/new-project', '记录的项目路径要跟着更新');
    assert.equal(h.calls.checks.filter((id) => id === 'lis-gh').length, 1);
  } finally { sched.stopListenerScheduler(); rmSync(dir, { recursive: true, force: true }); }
});

test('只读模式：命令监听器这次跳过（不算失败、不投递），切回来能自己恢复', async () => {
  const dir = tmpDir();
  const h = harness({
    check: async () => ({ ok: true, skipped: true, reason: '当前是只读模式，命令监听器这次没有执行' }),
    deliver: async () => ({ ok: true })
  });
  try {
    await h.start({ dir });
    sched.__setItemsForTest([{ id: 'lis-a', sessionId: 's1', type: 'command', projectPath: 'D:/p', command: 'echo 1', everyMs: 60_000, nextAt: 1000, enabled: true, primed: true, seen: [], floorAt: 0, consecutiveErrors: 2 }]);
    await sched.tick(2000);
    const item = sched.listListeners()[0];
    assert.equal(item.enabled, true);
    assert.equal(item.consecutiveErrors, 0, '跳过不算连续失败');
    assert.match(item.lastError, /只读模式/);
    assert.equal(h.calls.delivered.length, 0);
    assert.ok(item.nextAt > 2000, '照常排下一次');
  } finally { sched.stopListenerScheduler(); rmSync(dir, { recursive: true, force: true }); }
});

test('暂停时撤掉被取消回合里的 key：继续后下一次检查会重送，不会因为点了一次暂停就丢内容', async () => {
  const dir = tmpDir();
  const h = harness({
    check: async () => ({ ok: true, items: [{ key: 'a', title: 'a' }, { key: 'b', title: 'b' }, { key: 'c', title: 'c' }] }),
    deliver: async () => ({ ok: true }),
    // 假装 ipc-agent 的 cancelListener 返回了被取消的行，里面带着这批事件的 key
    cancelRows: [{ timerId: 'lis-a', seenKeys: ['b', 'c'] }]
  });
  try {
    await h.start({ dir });
    sched.__setItemsForTest([{ id: 'lis-a', sessionId: 's1', type: 'github-issues', repo: 'o/r', everyMs: 60_000, nextAt: 1000, enabled: true, primed: true, seen: ['a'], floorAt: 0 }]);
    await sched.tick(2000); // 投递 b、c（seen 变成 a,b,c）
    assert.equal(h.calls.delivered.length, 1);
    const off = await sched.setListenerEnabled('lis-a', false);
    assert.equal(off.ok, true);
    assert.equal(off.item.seenCount, 1, '被取消的 b、c 要撤回 seen');
    // 继续后下一次检查：b、c 作为新内容重送
    await sched.setListenerEnabled('lis-a', true);
    await sched.tick(Date.now() + 4000);
    const resent = h.calls.delivered.at(-1);
    assert.deepEqual(resent.items.map((x) => x.key), ['b', 'c'], '继续后重送被取消的那批');
  } finally { sched.stopListenerScheduler(); rmSync(dir, { recursive: true, force: true }); }
});

test('失败分类：永久失败一次就停用；额度问题等重置且不算失败；临时失败退避、连续 10 次才停用', async () => {
  const dir = tmpDir();
  let mode = 'fatal';
  const h = harness({ check: async () => {
    if (mode === 'fatal') return { ok: false, fatal: true, error: '仓库不存在或没有权限' };
    if (mode === 'rate') return { ok: false, rateLimited: true, retryAtMs: 30_000, error: '额度用完了' };
    return { ok: false, transient: true, error: '连不上 GitHub' };
  } });
  try {
    await h.start({ dir });
    // 永久失败
    sched.__setItemsForTest([{ id: 'lis-a', sessionId: 's1', type: 'github-issues', repo: 'o/r', everyMs: 60_000, nextAt: 1000, enabled: true, primed: true, seen: [], floorAt: 0 }]);
    await sched.tick(2000);
    assert.equal(sched.listListeners()[0].enabled, false, '仓库不存在 → 停用');

    // 临时失败
    mode = 'transient';
    sched.__setItemsForTest([{ id: 'lis-b', sessionId: 's1', type: 'github-issues', repo: 'o/r', everyMs: 60_000, nextAt: 1000, enabled: true, primed: true, seen: [], floorAt: 0 }]);
    let at = 2000;
    let prevNext = 0;
    for (let i = 1; i <= 5; i += 1) {
      await sched.tick(at);
      const item = sched.listListeners()[0];
      assert.equal(item.enabled, true, `第 ${i} 次临时失败不该停用`);
      assert.ok(item.nextAt > prevNext, '退避时间逐步变长');
      prevNext = item.nextAt;
      at = item.nextAt;
    }
    for (let i = 6; i <= 10; i += 1) {
      await sched.tick(at);
      at = sched.listListeners()[0].nextAt;
    }
    assert.equal(sched.listListeners()[0].enabled, false, '连续 10 次临时失败才停用');

    // 额度问题
    mode = 'rate';
    sched.__setItemsForTest([{ id: 'lis-c', sessionId: 's1', type: 'github-issues', repo: 'o/r', everyMs: 60_000, nextAt: 1000, enabled: true, primed: true, seen: [], floorAt: 0, consecutiveErrors: 0 }]);
    await sched.tick(2000);
    const item = sched.listListeners()[0];
    assert.equal(item.enabled, true);
    assert.equal(item.nextAt, 30_000, '等到额度重置时刻');
    assert.ok(item.consecutiveErrors === 0, '额度问题不算「连续失败」');
    assert.match(item.lastError, /额度/);
  } finally { sched.stopListenerScheduler(); rmSync(dir, { recursive: true, force: true }); }
});

test('暂停 / 继续 / 删除：暂停取消排队回合且不再检查；继续清错误并立刻查；删除后不再有它', async () => {
  const dir = tmpDir();
  const h = harness({ check: async () => ({ ok: true, items: [] }) });
  try {
    await h.start({ dir });
    sched.__setItemsForTest([
      { id: 'lis-a', sessionId: 's1', type: 'github-issues', repo: 'o/r', everyMs: 60_000, nextAt: 1000, enabled: true, primed: true, seen: [], floorAt: 0, lastError: '连不上 GitHub', consecutiveErrors: 4 },
      { id: 'lis-b', sessionId: 's2', type: 'github-issues', repo: 'o/r2', everyMs: 60_000, nextAt: 1, enabled: true, primed: true, seen: [], floorAt: 0 }
    ]);
    const off = await sched.setListenerEnabled('lis-a', false);
    assert.equal(off.ok, true);
    assert.ok(h.calls.cancelled.some((x) => x === 'lis-a'), '暂停要取消它排队中的回合');
    await sched.tick(999_999);
    assert.deepEqual(h.calls.checks.filter((id) => id === 'lis-a'), [], '暂停的不再检查');
    const on = await sched.setListenerEnabled('lis-a', true);
    assert.equal(on.ok, true);
    assert.equal(on.item.consecutiveErrors, 0, '继续时清掉连续失败');
    assert.equal(on.item.lastError, '');
    assert.ok(on.item.nextAt <= Date.now() + 1000, '继续后立刻查一次');
    assert.ok(h.calls.enabled.includes('lis-a'));
    const del = await sched.removeListener('lis-b');
    assert.equal(del.ok, true);
    assert.equal(sched.listListeners().some((x) => x.id === 'lis-b'), false);
  } finally { sched.stopListenerScheduler(); rmSync(dir, { recursive: true, force: true }); }
});

test('并发：一次 tick 同时到期多个来源，同时进行的检查不超过 2 个', async () => {
  const dir = tmpDir();
  let active = 0;
  let peak = 0;
  const h = harness({ check: async () => {
    active += 1; peak = Math.max(peak, active);
    await new Promise((r) => setTimeout(r, 15));
    active -= 1;
    return { ok: true, items: [] };
  } });
  try {
    await h.start({ dir });
    sched.__setItemsForTest(Array.from({ length: 5 }, (_, i) => ({
      id: `lis-${i}`, sessionId: `s${i}`, type: 'github-issues', repo: `o/r${i}`, everyMs: 60_000,
      nextAt: 1, enabled: true, primed: true, seen: [], floorAt: 0
    })));
    await sched.tick(Date.now() + 1000);
    assert.equal(h.calls.checks.length, 5);
    assert.equal(peak, 2, '同时最多 2 个来源');
  } finally { sched.stopListenerScheduler(); rmSync(dir, { recursive: true, force: true }); }
});

test('没有 GitHub 令牌时的额度账：全部 issue 监听器加起来每小时不超过上限', async () => {
  const dir = tmpDir();
  const h = harness({ check: async () => ({ ok: true, items: [] }) });
  try {
    await h.start({ dir, githubLimited: () => true });
    // 先放 49/h 的量：每 2 分钟一次 = 30/h，再来一个每 2 分钟 = 60/h > 50 → 拒绝
    sched.__setItemsForTest([{ id: 'lis-a', sessionId: 's1', type: 'github-issues', repo: 'o/r', everyMs: 2 * 60_000, enabled: true, primed: true, seen: [], floorAt: 0 }]);
    const denied = await sched.addListener({ sessionId: 's2', type: 'github-issues', repo: 'o/r2', everyMs: 2 * 60_000, id: 'lis-b' }, { prime: false });
    assert.equal(denied.ok, false);
    assert.match(denied.error, new RegExp(`${LISTENER_LIMITS.MAX_ANON_REQ_PER_HOUR}`));
    // 间隔拉长到 10 分钟（6/h）就允许
    const allowed = await sched.addListener({ sessionId: 's2', type: 'github-issues', repo: 'o/r2', everyMs: 10 * 60_000, id: 'lis-c' }, { prime: false });
    assert.equal(allowed.ok, true);
  } finally { sched.stopListenerScheduler(); rmSync(dir, { recursive: true, force: true }); }
});

test('重启：读档后同一份内容不会被当成新的（seen 落盘了）', async () => {
  const dir = tmpDir();
  const h = harness({ check: async () => ({ ok: true, items: [{ key: 'a', title: 'a' }, { key: 'b', title: 'b' }] }) });
  try {
    await saveListeners([{
      id: 'lis-a', sessionId: 's1', type: 'github-issues', repo: 'o/r', everyMs: 60_000, nextAt: 1000,
      enabled: true, primed: true, seen: ['a', 'b'], floorAt: 0, createdAt: 1, lastCheckAt: 0, lastNew: 0, runCount: 0, lastError: '', consecutiveErrors: 0
    }], () => dir);
    await h.start({ dir, skipLoad: false });
    await sched.tick(Date.now() + 1000);
    assert.equal(h.calls.delivered.length, 0);
    assert.equal(h.calls.checks.length, 1, '重启后照常按 nextAt 到期检查');
  } finally { sched.stopListenerScheduler(); rmSync(dir, { recursive: true, force: true }); }
});

test('列表按会话过滤；一键全停取消所有排队回合', async () => {
  const dir = tmpDir();
  const h = harness({ check: async () => ({ ok: true, items: [] }) });
  try {
    await h.start({ dir });
    sched.__setItemsForTest([
      { id: 'lis-a', sessionId: 's1', type: 'github-issues', repo: 'o/r', everyMs: 60_000, nextAt: 999_999, enabled: true, primed: true, seen: [], floorAt: 0 },
      { id: 'lis-b', sessionId: 's2', type: 'github-issues', repo: 'o/r2', everyMs: 60_000, nextAt: 999_999, enabled: true, primed: true, seen: [], floorAt: 0 }
    ]);
    assert.deepEqual(sched.listListeners('s1').map((x) => x.id), ['lis-a']);
    assert.equal(sched.listListeners().length, 2);
    const all = await sched.disableAllListeners();
    assert.equal(all.disabled, 2);
    assert.ok(sched.listListeners().every((x) => x.enabled === false));
    assert.ok(h.calls.cancelled.some((x) => Array.isArray(x) && x.includes('lis-a')), '全停要取消排队中的回合');
  } finally { sched.stopListenerScheduler(); rmSync(dir, { recursive: true, force: true }); }
});
