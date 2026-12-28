// 定时唤醒的调度器：常驻一个很轻的定时器，到点**投递**一条唤醒任务。
//
// ---- 架构（0.35.2 后的现状，别再照着 0.35.1 那段旧说明改）----
// 0.35.1 时这里的注释写的是「主进程只负责计时与到点通知，渲染层负责起回合；代价是强依赖窗口存在」。
// 那条说明到 0.35.2 已经不成立了，两点都变了：
//
//   ① 任务不再只活在调度器的内存里。0.35.2 引入 durable-runs.mjs（JSON 快照 + 原子 rename + fsync），
//      唤醒任务落库成一条 run 记录，进程重启后能读回来，running 状态崩溃的会被标成 needs-review
//      而不是假装完成。所以「重启就丢」不再是这个文件的属性。
//   ② 投递顺序反过来了。0.35.1 是「先推进时间再通知」，注释写「宁可漏一次也不能死循环」——
//      代价是通知那一刻窗口不在，这条唤醒就永久丢失。0.35.2 改成「投递成功才推进」：
//      抛错就保持原状，下一个 tick 重投（同一 occurrence key，不会重复跑），deliver 由调用方注入。
//
// 仍然成立的部分：调度器本身只做计时与投递，不自己起回合 —— 回合启动逻辑是 ipc-agent.mjs 里
// 一个依赖大量运行态的闭包，抽出来风险高。deliver 由 ipc-agent 注入，走的是同一条执行路径。
//
// 改动这个文件时请守住两条：① 投递失败不能推进时间（否则又变成「宁可漏一次」）；
// ② 所有写操作走 serialize()，别绕过队列直接改 items。
import { createSerializer } from './async-utils.mjs';
import { loadWakeups, saveWakeups } from './wakeup-store.mjs';
import { dueItems, advanceDue, sanitizeItems, REPEAT_ONCE } from './wakeups.mjs';

const TICK_MS = 15_000;
let timer = null;
let items = [];
let running = false;
let getDataRootFn = null;
let deliver = async () => {};
let cancel = async () => {};
let enable = async () => {};
const serialize = createSerializer();
let tickPending = null;

export function listWakeups() {
  return items.map((it) => ({ ...it }));
}

export function isRunning() { return running; }

export function startScheduler({ getDataRoot = null, onDue = null, onCancel = null, onEnable = null, skipLoad = false } = {}) {
  return serialize(async () => {
    if (running) return { ok: true, already: true, count: items.length };
    getDataRootFn = getDataRoot;
    deliver = onDue || (async () => { throw new Error('定时唤醒队列不可用'); });
    cancel = onCancel || (async () => {});
    enable = onEnable || (async () => {});
    const loaded = skipLoad ? null : await loadWakeups(getDataRootFn);
    if (loaded) items = loaded.items;
    running = true;
    timer = setInterval(() => { void tick(); }, TICK_MS);
    void tick();
    return { ok: true, count: items.length, ...(loaded ? { file: loaded.file, loadError: loaded.error || null } : { skipLoad: true }) };
  });
}

export function stopScheduler() {
  if (timer) clearInterval(timer);
  timer = null;
  running = false;
  return { ok: true };
}

async function replaceItems(next) {
  const result = await saveWakeups(next, getDataRootFn);
  if (!result.ok) throw new Error(result.error);
  items = next;
}

export function tick(at = Date.now()) {
  if (!running) return Promise.resolve({ fired: 0 });
  if (tickPending) return tickPending;
  tickPending = serialize(async () => {
    if (!running) return { fired: 0 };
    let fired = 0;
    let errorMessage;
    for (const item of dueItems(items, at)) {
      if (!running) break;
      try {
        // Repeated delivery after a crash uses the same occurrence key.
        await deliver({ ...item });
        const advanced = advanceDue(item, { at, outcome: 'ok' });
        const next = advanced
          ? items.map((entry) => entry.id === item.id ? advanced : entry)
          : items.filter((entry) => entry.id !== item.id);
        await replaceItems(next);
        fired += 1;
      } catch (error) {
        errorMessage = String(error?.message || error);
        console.warn('[wakeups] ' + errorMessage);
      }
    }
    return { fired, ...(errorMessage ? { error: errorMessage } : {}) };
  }).finally(() => { tickPending = null; });
  return tickPending;
}

export function addWakeup(item) {
  return serialize(async () => {
    const [valid] = sanitizeItems([item]);
    if (!valid) return { ok: false, error: '缺少任务' };
    if (items.length >= 50) return { ok: false, error: '定时任务已达上限（50 条），先删几条' };
    await replaceItems([...items, valid]);
    return { ok: true, item: { ...valid } };
  });
}

export function removeWakeup(id) {
  return serialize(async () => {
    const want = String(id ?? '');
    const next = items.filter((it) => it.id !== want);
    const removed = next.length !== items.length;
    const cancelled = await cancel(want);
    if (removed) await replaceItems(next);
    return { ok: removed || Boolean(cancelled?.length), count: items.length };
  });
}

export function setWakeupEnabled(id, enabled) {
  return serialize(async () => {
    const want = String(id ?? '');
    const item = items.find((it) => it.id === want);
    if (!item) return { ok: false, error: '任务不存在' };
    const updated = { ...item, enabled: enabled === true };
    if (updated.enabled) await enable(want);
    else await cancel(want);
    await replaceItems(items.map((it) => it === item ? updated : it));
    return { ok: true, item: updated };
  });
}

export function disableAllWakeups() {
  return serialize(async () => {
    const enabled = items.filter((it) => it.enabled !== false);
    await cancel(null, enabled.map((it) => it.id));
    await replaceItems(items.map((it) => ({ ...it, enabled: false })));
    return { ok: true, disabled: enabled.length, count: items.length };
  });
}

export function __setItemsForTest(next) {
  items = sanitizeItems(next);
  return items.length;
}

export { REPEAT_ONCE };
