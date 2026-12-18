// 用量账本：%APPDATA%/FinalCheck/usage.json（FINALCHECK_USAGE_FILE 可覆盖，测试/便携场景用）
//
// 形状（version 2，两层存储）：
//   {
//     version: 2,
//     events: [{ at, model, providerId, prompt, completion, cached }],   // 最近 14 天逐条
//     daily:  [{ date, model, providerId, prompt, completion, cached, requests }] // 更早的按日汇总，保留 3 年
//   }
//
// 为什么改（2026-12-18 真机）：原来只有 events 且 MAX_EVENTS=5000 按条数裁剪。一天近 3000 次模型请求，
// 5000 条只够 1~2 天，「保留 180 天」形同虚设 —— 用户看到的统计页只剩最近几天，更早的数据被直接删掉。
// 现在：逐条事件只保留最近 EVENT_RETENTION_DAYS 天（统计页明细、会话时长要用），更早的转成日桶；
// 逐条事件另有很高的安全上限 MAX_EVENTS，超限时**先把最旧的汇进日桶**再裁，绝不直接丢。
//
// 写入走 tmp+rename 原子替换；文件损坏时回退空账本并 warning，绝不阻塞对话。
import { readFile, writeFile, mkdir, rename, stat, rm } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import os from 'node:os';
import path from 'node:path';

export const USAGE_VERSION = 2;
/** 逐条事件保留天数（统计页的明细与会话时长用） */
export const EVENT_RETENTION_DAYS = 14;
/** 日桶保留天数（三年的长期总量 / 峰值 / 模型占比） */
export const BUCKET_RETENTION_DAYS = 365 * 3;
/** 逐条事件条数的安全上限：只为防文件过大，超限时先把最旧的汇进日桶 */
export const MAX_EVENTS = 200000;
/**
 * 旧名字兼容：0.40 以前账本只按「保留 N 天 + 最多 N 条」裁剪。
 * 现在逐条事件的保留天数是 EVENT_RETENTION_DAYS、长期汇总靠日桶（BUCKET_RETENTION_DAYS）。
 * 这个导出只为旧调用/旧测试不炸，新代码请用 EVENT_RETENTION_DAYS / BUCKET_RETENTION_DAYS。
 */
export const RETENTION_DAYS = EVENT_RETENTION_DAYS;
/** 相邻请求间隔超过这么久就算新会话（会话时长按请求间隔算，不用会话行的时间跨度） */
export const SESSION_GAP_MS = 30 * 60 * 1000;

const DAY_MS = 24 * 60 * 60 * 1000;
const warnedFiles = new Set();

/** 账本文件路径：env 覆盖优先，否则 %APPDATA%/FinalCheck/usage.json */
export function usageFilePath() {
  const envFile = process.env.FINALCHECK_USAGE_FILE;
  if (envFile && envFile.trim()) return path.resolve(envFile.trim());
  if (process.platform === 'win32') {
    const appData = process.env.APPDATA || path.join(os.homedir(), 'AppData', 'Roaming');
    return path.join(appData, 'FinalCheck', 'usage.json');
  }
  return path.join(os.homedir(), 'FinalCheck', 'usage.json');
}

// 进程内缓存（file + mtime/size 签名）：连续 append 不必每次都重读整个账本。
// 文件被外部改写/删除时签名变化，自动失效，不会把旧内容写回去。
let cache = { file: null, sig: null, events: null, daily: null };

const fileSig = async (file) => {
  try {
    const st = await stat(file);
    return `${st.mtimeMs}:${st.size}`;
  } catch {
    return 'missing';
  }
};

const setCache = (file, sig, events, daily) => { cache = { file, sig, events, daily }; };

const numOrNull = (v) => {
  if (typeof v === 'number' && Number.isFinite(v)) return v;
  if (typeof v === 'string' && v.trim() !== '' && Number.isFinite(Number(v))) return Number(v);
  return null;
};

const emptyLedger = () => ({ version: USAGE_VERSION, events: [], daily: [] });

const pad2 = (n) => String(n).padStart(2, '0');
const dateKey = (ts) => {
  const d = new Date(ts);
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;
};
const parseDayKey = (key) => {
  const [y, m, d] = String(key).split('-').map(Number);
  return new Date(y, m - 1, d);
};
/** 今天本地零点的毫秒数 */
const startOfToday = (now = Date.now()) => {
  const d = new Date(now);
  d.setHours(0, 0, 0, 0);
  return d.getTime();
};

const tokensOf = (e) => (e.prompt || 0) + (e.completion || 0);

function normalizeEvent(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const at = Number(raw.at);
  if (!Number.isFinite(at) || at <= 0) return null;
  return {
    at,
    model: String(raw.model ?? '').trim() || 'unknown',
    providerId: String(raw.providerId ?? '').trim(),
    prompt: numOrNull(raw.prompt),
    completion: numOrNull(raw.completion),
    cached: numOrNull(raw.cached)
  };
}

/** 日桶：date 是本地日期键；同一天 + 同模型 + 同 providerId 合成一个 */
function normalizeBucket(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const date = String(raw.date ?? '').trim();
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return null;
  const requests = Number(raw.requests);
  return {
    date,
    model: String(raw.model ?? '').trim() || 'unknown',
    providerId: String(raw.providerId ?? '').trim(),
    prompt: numOrNull(raw.prompt),
    completion: numOrNull(raw.completion),
    cached: numOrNull(raw.cached),
    requests: Number.isFinite(requests) && requests > 0 ? Math.trunc(requests) : 1
  };
}

const bucketKey = (b) => `${b.date}\u0000${b.model}\u0000${b.providerId}`;

/** 把一批事件合并进日桶（同一 (date,model,providerId) 累加）；纯函数，返回新数组 */
export function mergeIntoBuckets(buckets, events) {
  const byKey = new Map();
  for (const b of Array.isArray(buckets) ? buckets : []) {
    const n = normalizeBucket(b);
    if (!n) continue;
    const key = bucketKey(n);
    const prev = byKey.get(key);
    if (prev) {
      prev.prompt = sumOrNull(prev.prompt, n.prompt);
      prev.completion = sumOrNull(prev.completion, n.completion);
      prev.cached = sumOrNull(prev.cached, n.cached);
      prev.requests += n.requests;
    } else {
      byKey.set(key, { ...n });
    }
  }
  for (const e of Array.isArray(events) ? events : []) {
    const ev = normalizeEvent(e);
    if (!ev) continue;
    const date = dateKey(ev.at);
    const key = `${date}\u0000${ev.model}\u0000${ev.providerId}`;
    const prev = byKey.get(key);
    if (prev) {
      prev.prompt = sumOrNull(prev.prompt, ev.prompt);
      prev.completion = sumOrNull(prev.completion, ev.completion);
      prev.cached = sumOrNull(prev.cached, ev.cached);
      prev.requests += 1;
    } else {
      byKey.set(key, {
        date,
        model: ev.model,
        providerId: ev.providerId,
        prompt: ev.prompt,
        completion: ev.completion,
        cached: ev.cached,
        requests: 1
      });
    }
  }
  // 日期升序，同日按模型 / provider 稳定排序（写盘后读回顺序一致，diff 友好）
  return [...byKey.values()].sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : 0)
    || a.model.localeCompare(b.model)
    || a.providerId.localeCompare(b.providerId));
}

// null 表示「这个桶里没有任何一条带该字段」，与 0 区分（和逐条事件同一口径）
function sumOrNull(a, b) {
  if (a == null && b == null) return null;
  return (a || 0) + (b || 0);
}

/**
 * 按保留策略把「逐条事件 + 日桶」规整成可落盘的两层结构（纯函数）。
 * 顺序：① 超 14 天的逐条事件 → 日桶；② 超 3 年的日桶丢弃；③ 逐条超过 MAX_EVENTS 时，
 * 从最旧的开始继续转日桶（保留区里同日同模型同 provider 会自然合并），绝不直接丢。
 * @returns {{events:Array, daily:Array, demoted:number}}
 */
export function rebalanceLedger({ events = [], daily = [], now = Date.now(), maxEvents = MAX_EVENTS } = {}) {
  const cutoff = startOfToday(now) - (EVENT_RETENTION_DAYS - 1) * DAY_MS;
  const bucketFloor = dateKey(now - BUCKET_RETENTION_DAYS * DAY_MS);
  const sorted = (Array.isArray(events) ? events : []).map(normalizeEvent).filter(Boolean).sort((a, b) => a.at - b.at);
  let demoted = 0;

  const keep = [];
  const toBucket = [];
  for (const e of sorted) {
    if (e.at >= cutoff) keep.push(e);
    else { toBucket.push(e); demoted += 1; }
  }
  // 逐条上限：仍超限时把最旧的继续转日桶（不是丢）
  if (keep.length > maxEvents) {
    const overflow = keep.length - maxEvents;
    toBucket.push(...keep.slice(0, overflow));
    keep.splice(0, overflow);
    demoted += overflow;
  }

  let buckets = mergeIntoBuckets(daily, toBucket);
  const before = buckets.length;
  buckets = buckets.filter((b) => b.date >= bucketFloor);
  return { events: keep, daily: buckets, demoted, droppedBuckets: before - buckets.length };
}

function warnCorrupt(file, err) {
  if (warnedFiles.has(file)) return;
  warnedFiles.add(file);
  console.warn(`[usage-ledger] 账本损坏/不可读，已回退空账本（${file}）：${(err && err.message) || err}`);
}

/**
 * 读取账本；文件不存在返回空账本，损坏文件 warning 后回退空账本。
 * version 1（只有 events）会被自动迁移成 version 2（超 14 天的转日桶），并把迁移结果写回磁盘。
 */
export async function readUsage() {
  const file = usageFilePath();
  const sig = await fileSig(file);
  let text;
  try {
    text = await readFile(file, 'utf8');
  } catch (e) {
    if (e && e.code !== 'ENOENT') warnCorrupt(file, e);
    setCache(file, sig, [], []);
    return emptyLedger();
  }
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch (e) {
    warnCorrupt(file, e);
    setCache(file, sig, [], []);
    return emptyLedger();
  }
  const rawEvents = Array.isArray(parsed?.events) ? parsed.events : [];
  const rawDaily = Array.isArray(parsed?.daily) ? parsed.daily : [];
  const cleanEvents = rawEvents.map(normalizeEvent).filter(Boolean);
  const cleanDaily = rawDaily.map(normalizeBucket).filter(Boolean);
  const version = Number(parsed?.version);
  const rebalanced = rebalanceLedger({ events: cleanEvents, daily: cleanDaily });

  // version 1（或缺少 daily / 有该下沉却没下沉的事件）→ 迁移并写回磁盘；写回失败不影响读取
  const needsMigration = version !== USAGE_VERSION
    || !Array.isArray(parsed?.daily)
    || rebalanced.demoted > 0;
  if (needsMigration) {
    setCache(file, sig, rebalanced.events, rebalanced.daily);
    try {
      await writeLedger({ version: USAGE_VERSION, events: rebalanced.events, daily: rebalanced.daily });
      const nextSig = await fileSig(file);
      setCache(file, nextSig, rebalanced.events, rebalanced.daily);
    } catch (e) {
      // 只读环境 / 文件被占用：照样返回迁移后的视图，下次追加时再落盘
      console.warn('[usage-ledger] 迁移写回失败（已忽略，按内存视图返回）：' + (e?.message || e));
    }
  } else {
    setCache(file, sig, rebalanced.events, rebalanced.daily);
  }
  return { version: USAGE_VERSION, events: rebalanced.events, daily: rebalanced.daily };
}

async function writeLedger(ledger) {
  const file = usageFilePath();
  await mkdir(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.${randomUUID().slice(0, 8)}.tmp`;
  await writeFile(tmp, JSON.stringify(ledger), 'utf8');
  // Windows：账本正被读句柄占着时 rename 会 EPERM/EBUSY（Usage 页刷新与「按请求记账」并发写入）。
  // 短暂退避重试，避免一条真实用量事件因瞬时占用被丢掉；重试仍失败交给调用方 catch（绝不阻塞对话）。
  for (let attempt = 0; ; attempt += 1) {
    try {
      await rename(tmp, file);
      return;
    } catch (e) {
      const retryable = e && (e.code === 'EPERM' || e.code === 'EBUSY' || e.code === 'EACCES');
      if (!retryable || attempt >= 8) {
        await rm(tmp, { force: true }).catch(() => {});
        throw e;
      }
      await new Promise((r) => setTimeout(r, 20 * (attempt + 1)));
    }
  }
}

// 进程内追加队列：并发 append 串行执行，避免读改写互相覆盖。
let appendQueue = Promise.resolve();
function enqueue(task) {
  const run = appendQueue.then(task, task);
  appendQueue = run.then(() => undefined, () => undefined);
  return run;
}

/**
 * 追加一条用量事件。
 * @param {{at?:number, model?:string, providerId?:string, prompt?:number|null, completion?:number|null, cached?:number|null}} evt
 * @returns {Promise<{ok:true, count:number, buckets:number, event:object}>}
 */
export function appendUsage(evt = {}) {
  return enqueue(async () => {
    const event = normalizeEvent({ at: Date.now(), ...evt });
    if (!event) throw new Error('非法用量事件：at 必须是有效时间戳');
    const file = usageFilePath();
    const sig = await fileSig(file);
    const ledger = (cache.file === file && cache.sig === sig && cache.events && cache.daily)
      ? { events: cache.events, daily: cache.daily }
      : await readUsage();
    const rebalanced = rebalanceLedger({
      events: [...ledger.events, event],
      daily: ledger.daily
    });
    await writeLedger({ version: USAGE_VERSION, events: rebalanced.events, daily: rebalanced.daily });
    setCache(file, await fileSig(file), rebalanced.events, rebalanced.daily);
    return { ok: true, count: rebalanced.events.length, buckets: rebalanced.daily.length, event };
  });
}

/* ---------------- 统计 ---------------- */

const dayDiff = (aKey, bKey) => Math.round((parseDayKey(aKey) - parseDayKey(bKey)) / DAY_MS);

/**
 * 从逐条事件里按「相邻请求间隔 > SESSION_GAP_MS 切新会话」切分，返回最长会话时长（毫秒）。
 * 旧实现用会话行的 updatedAt-createdAt：一个隔几天才回来继续聊的会话会被算成几百小时
 * （真机「最长会话 387h 48m」就是这么来的）。现在按请求间隔，跨天但连续操作仍算一个会话。
 * @param {Array<{at:number}>} events
 * @returns {number}
 */
export function longestSessionFromEvents(events) {
  const list = (Array.isArray(events) ? events : [])
    .map((e) => Number(e?.at))
    .filter((at) => Number.isFinite(at) && at > 0)
    .sort((a, b) => a - b);
  if (list.length < 2) return 0;
  let longest = 0;
  let start = list[0];
  let prev = list[0];
  for (let i = 1; i < list.length; i += 1) {
    const at = list[i];
    if (at - prev > SESSION_GAP_MS) {
      longest = Math.max(longest, prev - start);
      start = at;
    }
    prev = at;
  }
  longest = Math.max(longest, prev - start);
  return longest;
}

/**
 * 计算用量统计。日桶与逐条事件合并后再算：总量、峰值日、每日趋势、活跃天数、连续天数、模型占比。
 * @param {{days?:number, sessions?:Array<{createdAt?:number, updatedAt?:number}>}} opts
 *   days 默认 7（统计页窗口）；sessions 仅为兼容旧调用保留，**不再**用于 longestSessionMs
 *   （那个改为按请求间隔算，见 longestSessionFromEvents）。
 */
export async function computeStats({ days = 7 } = {}) {
  const windowDays = Math.min(Math.max(Math.floor(Number(days)) || 7, 1), 365);
  const { events, daily } = await readUsage();

  let totalTokens = 0;
  const dailyMap = new Map(); // dateKey → { byModel, total }
  const modelTotals = new Map();

  const addTokens = (date, model, tokens, requests) => {
    totalTokens += tokens;
    const day = dailyMap.get(date) || { byModel: {}, total: 0, requests: 0 };
    day.byModel[model] = (day.byModel[model] || 0) + tokens;
    day.total += tokens;
    day.requests += requests;
    dailyMap.set(date, day);
    modelTotals.set(model, (modelTotals.get(model) || 0) + tokens);
  };

  // 日桶先加（更早的历史），再加逐条（最近 14 天），两者按 (date,model) 自然叠加
  for (const b of daily) addTokens(b.date, b.model, tokensOf(b), b.requests);
  for (const e of events) addTokens(dateKey(e.at), e.model, tokensOf(e), 1);

  // peakTokens：全部历史里单日最高（日桶与逐条合并后）
  let peakTokens = 0;
  for (const d of dailyMap.values()) if (d.total > peakTokens) peakTokens = d.total;

  // streak：按有事件的自然日；当前连续天数允许最后一次活动是今天或昨天
  const allKeys = [...dailyMap.keys()].sort();
  let longestStreakDays = 0;
  let run = 0;
  for (let i = 0; i < allKeys.length; i++) {
    run = i > 0 && dayDiff(allKeys[i], allKeys[i - 1]) === 1 ? run + 1 : 1;
    if (run > longestStreakDays) longestStreakDays = run;
  }
  let currentStreakDays = 0;
  if (allKeys.length) {
    const latest = allKeys[allKeys.length - 1];
    if (dayDiff(dateKey(Date.now()), latest) <= 1) {
      currentStreakDays = 1;
      for (let i = allKeys.length - 2; i >= 0; i--) {
        if (dayDiff(allKeys[i + 1], allKeys[i]) !== 1) break;
        currentStreakDays++;
      }
    }
  }

  // days：窗口内补齐缺失日期为 0（按自然日，最新一天在末尾）
  const today = new Date();
  today.setHours(12, 0, 0, 0);
  const windowDates = [];
  for (let i = windowDays - 1; i >= 0; i--) {
    const d = new Date(today);
    d.setDate(today.getDate() - i);
    windowDates.push(dateKey(d.getTime()));
  }
  const daysOut = windowDates.map((date) => {
    const hit = dailyMap.get(date);
    return { date, byModel: hit ? { ...hit.byModel } : {}, total: hit ? hit.total : 0, requests: hit ? hit.requests : 0 };
  });

  // 活跃天数（窗口内）/ 窗口总量：给统计页「活跃天数」直接读，不用前端再算
  const activeDays = daysOut.filter((d) => d.total > 0).length;
  const windowTokens = daysOut.reduce((n, d) => n + d.total, 0);

  // models：全部历史（日桶 + 逐条），按总量降序，share 为 0–1
  const models = [...modelTotals.entries()]
    .map(([model, tokens]) => ({ model, tokens, share: totalTokens > 0 ? tokens / totalTokens : 0 }))
    .sort((a, b) => (b.tokens - a.tokens) || a.model.localeCompare(b.model));

  // longestSessionMs：按逐条事件的相邻间隔算（日桶没有时间精度，不参与）
  const longestSessionMs = longestSessionFromEvents(events);

  return {
    totalTokens,
    peakTokens,
    longestSessionMs,
    currentStreakDays,
    longestStreakDays,
    activeDays,
    windowTokens,
    days: daysOut,
    models,
    // 给界面/诊断看的存储口径
    retention: {
      version: USAGE_VERSION,
      eventDays: EVENT_RETENTION_DAYS,
      bucketDays: BUCKET_RETENTION_DAYS,
      events: events.length,
      buckets: daily.length
    }
  };
}

/** 供测试/统计页共用：单条事件或日桶的 token 总量 */
export { tokensOf, dateKey };
