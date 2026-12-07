// 监听器的调度器：常驻一个很轻的定时器，到点查一次来源，有新条目就**投递**到绑定的会话。
//
// 架构与 wakeup-scheduler.mjs 一致，那边注释里的两条在这里同样成立，另外多几条自己的：
//   ① 投递成功才推进：新内容没送进会话就不记进 seen，下一轮重投。事件用内容哈希作 occurrence key
//      （listeners.mjs 的 eventOccurrence），同一批内容重投不会起第二个回合。
//   ② 真正去查来源（网络 / 命令，可能要几十秒）**放在队列外面**，查完再进队列落状态——
//      否则一条慢命令会把「删除 / 暂停」这些用户操作堵在后面。
//   ③ 查的过程中被删除或暂停的监听器，这次结果作废：暂停之后不该再往会话里送东西。
//   ④ 失败分三类（见 listener-sources.mjs 顶部）：永久失败立刻停用；额度问题等重置；临时失败指数退避，
//      连续 MAX_TRANSIENT_ERRORS 次才停用。不区分的话，电脑离线十几分钟监听器就全停了。
//   ⑤ 每次检查前先确认会话还活着——没新事件可投递时也要能发现会话被删，然后停用（不再定时去查）。
//
// 调度器只负责计时、去重、投递，不自己起回合：回合由 ipc-agent.mjs 的 executeDurable 执行（和定时唤醒同一条路）。
import { loadListeners, saveListeners } from './listener-store.mjs';
import { sanitizeListeners, freshItems, eventPrompt, eventOccurrence, publicListener, githubHourlyLoad, LISTENER_LIMITS } from './listeners.mjs';

const TICK_MS = 15_000;
const CHECK_CONCURRENCY = 2;            // 一次 tick 里同时查几个来源（同时打 10 个 GitHub 请求会被二级限流）
const MAX_TRANSIENT_ERRORS = 10;        // 临时失败连续这么多次才停用
const MAX_BACKOFF_MS = 6 * 3600_000;
const RETRY_DELIVERY_MS = 60_000;       // 新内容没送进会话时，多久后再试（不等满一个间隔）

let timer = null;
let items = [];
let running = false;
let getDataRootFn = null;
let source = async () => ({ ok: false, transient: true, error: '监听器的来源没有接上' });
let deliver = async () => ({ ok: false, error: '监听器的投递队列没有接上' });
let cancel = async () => {};
let enable = async () => {};
let notify = async () => {};
let changed = () => {};
let sessionProjectPath = null;
let githubBudgetLimited = () => false;   // 没配 GitHub 令牌 → 要控制每小时请求次数
let queue = Promise.resolve();
let tickPending = null;
const inflight = new Set();               // 正在查的监听器 id（tick 之间不重复查同一个）

function serialize(operation) {
  const result = queue.then(operation);
  queue = result.catch(() => {});
  return result;
}

const isDue = (item, at) => item.enabled !== false && Number(item.nextAt) > 0 && Number(item.nextAt) <= at;

/** 面板 / 工具用的列表。带 sessionId 就只看那个会话的。 */
export function listListeners(sessionId = null) {
  const sid = sessionId == null ? null : String(sessionId);
  return items.filter((it) => !sid || it.sessionId === sid).map(publicListener);
}

export function isRunning() { return running; }

export function startListenerScheduler({
  getDataRoot = null, check: checkFn = null, deliver: deliverFn = null, onCancel = null, onEnable = null,
  onNotify = null, onChange = null, sessionProjectPath: sessionProjectPathFn = null, githubLimited = null, skipLoad = false
} = {}) {
  return serialize(async () => {
    if (running) return { ok: true, already: true, count: items.length };
    getDataRootFn = getDataRoot;
    source = checkFn || source;
    deliver = deliverFn || deliver;
    cancel = onCancel || (async () => {});
    enable = onEnable || (async () => {});
    notify = onNotify || (async () => {});
    changed = onChange || (() => {});
    sessionProjectPath = typeof sessionProjectPathFn === 'function' ? sessionProjectPathFn : null;
    githubBudgetLimited = typeof githubLimited === 'function' ? githubLimited : () => false;
    const loaded = skipLoad ? null : await loadListeners(getDataRootFn);
    if (loaded) items = loaded.items;
    running = true;
    timer = setInterval(() => { void tick(); }, TICK_MS);
    void tick();
    return { ok: true, count: items.length, ...(loaded ? { file: loaded.file, loadError: loaded.error || null } : { skipLoad: true }) };
  });
}

export function stopListenerScheduler() {
  if (timer) clearInterval(timer);
  timer = null;
  running = false;
  return { ok: true };
}

async function replaceItems(next) {
  const result = await saveListeners(next, getDataRootFn);
  if (!result.ok) throw new Error(result.error);
  items = next;
  try { changed(listListeners()); } catch { /* 通知界面失败不影响调度 */ }
}

/** 到点的一批一起查（最多 CHECK_CONCURRENCY 个并行），全部落完状态才算这次 tick 结束。测试里直接传时间。 */
export function tick(at = Date.now()) {
  if (!running) return Promise.resolve({ checked: 0 });
  if (tickPending) return tickPending;
  tickPending = (async () => {
    const due = await serialize(() => items.filter((it) => isDue(it, at) && !inflight.has(it.id)));
    if (!due.length) return { checked: 0 };
    await mapLimit(due, CHECK_CONCURRENCY, (item) => runCheck({ ...item }, Number(at)));
    return { checked: due.length };
  })().finally(() => { tickPending = null; });
  return tickPending;
}

async function mapLimit(list, limit, fn) {
  const work = list.slice();
  const workers = Array.from({ length: Math.min(limit, work.length) }, async () => {
    while (work.length) await fn(work.shift());
  });
  await Promise.all(workers);
}

async function runCheck(snapshot, at) {
  inflight.add(snapshot.id);
  try {
    // 会话没了就不必再去查来源了：没人接收的监听器不该继续定时给外部接口发请求。
    // 会话被移到别的项目时：命令监听器停用（它的 cwd 语义已经变了，继续在旧目录跑是错的）；
    // issue 监听器只跟着仓库走，把记录的项目路径更新一下继续看。
    if (sessionProjectPath) {
      const pathNow = await Promise.resolve().then(() => sessionProjectPath(snapshot.sessionId)).catch(() => undefined);
      if (pathNow === null) {
        await serialize(() => retire(snapshot.id, '会话已删除，监听器已自动停用'));
        return;
      }
      if (typeof pathNow === 'string' && pathNow !== snapshot.projectPath) {
        if (snapshot.type === 'command') {
          await serialize(() => retire(snapshot.id, '会话已移到其它项目，命令监听器已停用；需要的话在新项目里重新 /watch run'));
          return;
        }
        await serialize(() => replaceItems(items.map((it) => (it.id === snapshot.id ? { ...it, projectPath: pathNow } : it))));
      }
    }
    let result;
    try { result = await source(snapshot); } catch (error) { result = { ok: false, transient: true, error: String(error?.message || error) }; }
    await serialize(() => applyResult(snapshot, result, at));
  } catch (error) {
    console.warn('[listeners] ' + String(error?.message || error));
  } finally {
    inflight.delete(snapshot.id);
  }
}

/** 停用一条监听器并写清原因（会话没了、永久失败）。 */
async function retire(id, reason) {
  if (!running) return;
  const current = items.find((it) => it.id === id);
  if (!current || current.enabled === false) return;
  const updated = { ...current, enabled: false, lastError: String(reason).slice(0, 500), nextAt: 0 };
  await replaceItems(items.map((it) => (it === current ? updated : it)));
  try { await notify(current.sessionId, `监听器「${current.name}」已停用：${reason}`); } catch { /* 会话可能已经不存在 */ }
}

/**
 * 一次检查的结果落状态。
 * success：记 seen、清错误、把 nextAt 推到「现在 + 间隔」。
 * failure：按类型处理（永久失败停用、额度问题等重置、临时失败退避）。
 */
async function applyResult(snapshot, result, at) {
  if (!running) return;
  const current = items.find((it) => it.id === snapshot.id);
  if (!current || current.enabled === false) return;
  const ran = { ...current, lastCheckAt: at, runCount: Number(current.runCount || 0) + 1 };
  // skipped：不算检查失败、不投递（比如用户切到了只读模式，命令监听器这次不执行）
  if (result?.skipped) {
    await replaceItems(items.map((it) => (it === current ? {
      ...ran,
      lastError: String(result.reason || '这次跳过了').slice(0, 500),
      consecutiveErrors: 0,
      nextAt: at + Number(current.everyMs)
    } : it)));
    return;
  }
  const diff = result?.ok ? freshItems(ran, result.items) : null;
  const failure = !diff
    ? {
      error: String(result?.error || '检查失败'),
      fatal: result?.fatal === true,
      rateLimited: result?.rateLimited === true,
      retryAtMs: Number(result?.retryAtMs) || 0,
      transient: result?.transient !== false
    }
    : await deliverFresh(ran, diff);
  if (!failure) {
    await replaceItems(items.map((it) => (it === current ? {
      ...ran,
      primed: true,
      seen: diff.nextSeen,
      lastNew: diff.priming ? 0 : diff.fresh.length + diff.overflow,
      lastError: '',
      consecutiveErrors: 0,
      nextAt: at + Number(current.everyMs)
    } : it)));
    return;
  }
  if (failure.fatal) {
    await retire(current.id, failure.error);
    return;
  }
  if (failure.rateLimited) {
    const nextAt = failure.retryAtMs > at ? failure.retryAtMs : at + Number(current.everyMs);
    await replaceItems(items.map((it) => (it === current ? { ...ran, lastError: String(failure.error).slice(0, 500), nextAt } : it)));
    return;
  }
  // 临时失败（含投递失败）：退避。投递失败一分钟后再试；查来源失败按 间隔×2^(n-1) 退避，封顶 6 小时
  const errors = Number(current.consecutiveErrors || 0) + 1;
  const backoff = failure.soon
    ? Math.min(RETRY_DELIVERY_MS, Number(current.everyMs))
    : Math.min(Number(current.everyMs) * 2 ** (errors - 1), MAX_BACKOFF_MS);
  const stopped = errors >= MAX_TRANSIENT_ERRORS;
  const lastError = String(failure.error).slice(0, 500);
  await replaceItems(items.map((it) => (it === current ? { ...ran, lastError, consecutiveErrors: errors, nextAt: at + backoff, ...(stopped ? { enabled: false } : {}) } : it)));
  if (stopped) {
    try {
      await notify(current.sessionId, `监听器「${current.name}」已暂停：${lastError}（连续失败 ${MAX_TRANSIENT_ERRORS} 次）。确认来源没问题后，可以在右侧「后台任务」里继续。`);
    } catch { /* 会话可能已经不存在 */ }
  }
}

/** 有新内容就投递。返回 null = 这一步算成功（包括「没有新内容」）；否则返回失败信息。 */
async function deliverFresh(ran, diff) {
  if (diff.priming || !diff.fresh.length) return null;
  const occurrence = eventOccurrence(ran, diff.fresh);
  try {
    const outcome = await deliver({ ...ran, occurrence }, diff.fresh, eventPrompt(ran, diff.fresh, { overflow: diff.overflow }));
    if (!outcome || outcome.ok !== true) {
      return { error: String(outcome?.error || '新内容没能送进会话'), fatal: outcome?.fatal === true, soon: true };
    }
  } catch (error) {
    return { error: `新内容没能送进会话：${String(error?.message || error)}`, soon: true };
  }
  return null;
}

async function probe(listener) {
  try { return await source(listener); } catch (error) { return { ok: false, transient: true, error: String(error?.message || error) }; }
}

const FULL_ERROR = `监听器已达上限（${LISTENER_LIMITS.MAX_ITEMS} 个），先删几条`;

/**
 * 新建监听器。
 * 基线检查放在建的那一步做：仓库写错、命令跑不通要**当场**告诉用户，而不是建完之后才发现它一直在出错。
 * 查得通才落档；查不通什么都不留。
 * @returns {Promise<{ok:true, item:object, baseline:number} | {ok:false, error:string}>}
 *   baseline：基线检查时已经存在、被记为「已见」的条目数
 */
export async function addListener(item, { prime = true } = {}) {
  const [valid] = sanitizeListeners([item]);
  if (!valid) return { ok: false, error: '监听器缺少必要信息，没建成' };
  if (prime) {
    const first = await probe(valid);
    if (!first.ok) return { ok: false, error: String(first.error || '第一次检查失败') };
    valid.primed = true;
    valid.seen = freshItems(valid, first.items).nextSeen;
    valid.lastCheckAt = Date.now();
    valid.runCount = 1;
    valid.nextAt = valid.lastCheckAt + valid.everyMs;
  }
  return serialize(async () => {
    if (items.length >= LISTENER_LIMITS.MAX_ITEMS) return { ok: false, error: FULL_ERROR };
    // 没有 GitHub 令牌时每个 IP 每小时只有 60 次请求：所有 issue 监听器加起来要留出余量
    if (valid.type === 'github-issues' && githubBudgetLimited()
      && githubHourlyLoad(items) + 3600_000 / valid.everyMs > LISTENER_LIMITS.MAX_ANON_REQ_PER_HOUR) {
      return {
        ok: false,
        error: `没有设置 GITHUB_TOKEN 时 GitHub 每小时只允许查 60 次，所有 issue 监听器加起来不能超过 ${LISTENER_LIMITS.MAX_ANON_REQ_PER_HOUR} 次。把间隔调长，或设置 GITHUB_TOKEN 环境变量后重启 FinalCheck`
      };
    }
    await replaceItems([...items, valid]);
    return { ok: true, item: publicListener(valid), baseline: valid.seen.length };
  });
}

export function removeListener(id) {
  return serialize(async () => {
    const want = String(id ?? '');
    const next = items.filter((it) => it.id !== want);
    const removed = next.length !== items.length;
    const cancelled = await cancel(want);
    if (removed) await replaceItems(next);
    return { ok: removed || Boolean(cancelled?.length), count: items.length };
  });
}

export function setListenerEnabled(id, enabled) {
  return serialize(async () => {
    const want = String(id ?? '');
    const item = items.find((it) => it.id === want);
    if (!item) return { ok: false, error: '监听器不存在' };
    const on = enabled === true;
    let canceled = [];
    if (on) await enable(want);
    else canceled = await cancel(want);
    // 继续时清掉「连续失败」并立刻查一次：刚修好来源，不该再干等一个间隔；
    // 暂停时把被取消的排队回合里的 key 撤回 seen（继续后下一次检查会重送）
    const updated = on
      ? { ...item, enabled: true, consecutiveErrors: 0, lastError: '', nextAt: Date.now() }
      : { ...item, enabled: false, seen: unseeCanceled(item.seen, canceled, item.id) };
    await replaceItems(items.map((it) => (it === item ? updated : it)));
    return { ok: true, item: publicListener(updated) };
  });
}

/**
 * 暂停 / 全停会取消已经排队但还没跑的监听器回合。那些回合里的内容还没被 AI 看过——
 * 把它们的 key 从 seen 里撤回来，继续监听后下一次检查会重新送来，不会因为「点了一次暂停」就永久丢掉。
 */
function unseeCanceled(seen, canceledRows, listenerId) {
  const drop = new Set();
  for (const row of Array.isArray(canceledRows) ? canceledRows : []) {
    if (!row || row.timerId !== listenerId) continue;
    for (const key of Array.isArray(row.seenKeys) ? row.seenKeys : []) drop.add(String(key));
  }
  if (!drop.size) return Array.isArray(seen) ? seen : [];
  return (Array.isArray(seen) ? seen : []).filter((key) => !drop.has(String(key)));
}

/** 一键全停：和定时唤醒一样，这是「额度刹车」，必须存在且好用 */
export function disableAllListeners() {
  return serialize(async () => {
    const on = items.filter((it) => it.enabled !== false);
    const canceled = await cancel(null, on.map((it) => it.id));
    await replaceItems(items.map((it) => (it.enabled === false ? it : { ...it, enabled: false, seen: unseeCanceled(it.seen, canceled, it.id) })));
    return { ok: true, disabled: on.length, count: items.length };
  });
}

export function __setItemsForTest(next) {
  items = sanitizeListeners(next);
  return items.length;
}

/** 测试用：等启动时自动跑的那一次 tick 落定（否则它会把紧接着的显式 tick 吞掉，测试结果取决于微任务顺序） */
export function __settleForTest() {
  return tickPending ? tickPending.then(() => {}) : Promise.resolve();
}
