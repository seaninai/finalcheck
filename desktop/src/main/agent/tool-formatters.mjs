// Agent 纯工具格式化、摘要、并发限流、上下文裁剪与图片注入函数（从 ../agent-service.mjs 拆出）
import { estimateMessagesTokens, microcompact, fullCompact, contextBudget } from '../context.mjs';

const CONVO_BUDGET = 120000; // 旧字符口径预算：仅在没有 contextWindow 配置时作为 pruneConvo 的兜底
const TOOL_KEEP_RECENT = 4; // 旧 pruneConvo 口径：最近 4 条工具结果始终原文保留（新逻辑用 5，见 microcompact）
export const EMPTY_NUDGE_DIGEST_ITEMS = 12;
const EMPTY_NUDGE_DIGEST_LINE_MAX = 200;
const EMPTY_NUDGE_DIGEST_MAX = 2400;

/**
 * 把最近 N 条工具结果压成「证据摘要」：每条只取第一行（≤200 字），总长 ≤2400 字。
 * 第二次补交（tool_choice='none'）时把模型自己跑出来的证据再摆到眼前，避免它「忘了干过什么」。
 * @param {any[]} [messages] chat/completions 消息数组（只看 role==='tool'）
 * @param {{items?:number,lineMax?:number,maxChars?:number}} [opts]
 * @returns {string} 空串表示没有可用证据
 */
export function buildEmptyNudgeDigest(messages, {
  items = EMPTY_NUDGE_DIGEST_ITEMS,
  lineMax = EMPTY_NUDGE_DIGEST_LINE_MAX,
  maxChars = EMPTY_NUDGE_DIGEST_MAX
} = {}) {
  const list = Array.isArray(messages) ? messages : [];
  const tools = list.filter((m) => m?.role === 'tool');
  const take = Math.max(1, Math.trunc(Number(items) || EMPTY_NUDGE_DIGEST_ITEMS));
  const lines = [];
  for (const m of tools.slice(-take)) {
    const raw = typeof m.content === 'string' ? m.content : '';
    const line = raw.replace(/\r\n/g, '\n').split('\n').map((x) => x.trim()).find(Boolean) || '';
    if (!line) continue;
    lines.push(`- ${line.length > lineMax ? `${line.slice(0, lineMax)}…` : line}`);
  }
  if (!lines.length) return '';
  const text = lines.join('\n');
  return text.length > maxChars ? `${text.slice(0, maxChars)}…` : text;
}

// 兼容旧调用/旧测试：没有窗口配置时仍用旧的字符预算 CONVO_BUDGET 判断是否超限；
// 给了 contextWindow/maxOutputTokens 时走 token 单阈值（与 runAgentTurn 内部同一套）。
export function pruneConvo(list, config) {
  const hasWindow = Number(config?.contextWindow) > 0 || Number(config?.maxOutputTokens) > 0;
  if (hasWindow) {
    const budget = contextBudget(config);
    const tokens = estimateMessagesTokens(list);
    if (tokens < budget.compactThreshold) return false;
    // 2026-11-17 步 2：单阈值，到线就两步都做（不再有 micro/full 分支）
    const microChanged = microcompact(list);
    return fullCompact(list) || microChanged;
  }
  const size = (m) => String(m?.content ?? '').length + (Array.isArray(m?.tool_calls) ? JSON.stringify(m.tool_calls).length : 0);
  const total = list.reduce((n, m) => n + size(m), 0);
  if (total <= CONVO_BUDGET) return false;
  return microcompact(list, { keepRecentTool: TOOL_KEEP_RECENT });
}

// ---------- 工具并行调度（Wave 2） ----------
// 只有「等待型」工具值得并行：read_file / read_playbook 是磁盘读，probe_target / stress_target 是网络等待；
// 这类调用大部分时间在等 IO（让出事件循环），凑一批并发能显著缩短一轮耗时。
// 其余全部串行：run_command / edit_file / write_file 有写顺序依赖；audit_project / download_gate / quality_gate /
// get_report / run_workflow 是主线程 CPU 或子进程任务，并行只会堵事件循环，甚至让 UI 卡住。
// spawn_agent（0.26）：一次回复里的多个子代理同时跑（对齐 Claude Code 的 Agent 工具）
const PARALLEL_TOOLS = new Set(['read_file', 'read_playbook', 'probe_target', 'stress_target', 'review_diff', 'grep_code', 'glob_files', 'list_dir', 'web_fetch', 'web_search', 'view_image', 'capture_screenshot', 'spawn_agent']);

// 思考强度 → 请求参数。界面上的「Default（跟随模型默认）」= 不发这个参数；
// 0.26 以前会把 reasoning_effort: 'default' 原样发出去，有的网关直接回 HTTP 400（模拟客户端真模型评测抓到的）。
export function effortParam(effort) {
  const e = String(effort ?? '').trim().toLowerCase();
  if (!e || e === 'default' || e === 'auto') return {};
  return { reasoning_effort: e };
}

export function classifyTool(name) {
  return PARALLEL_TOOLS.has(String(name ?? '')) ? 'parallel' : 'serial';
}

export const SOLO_NUDGE_CALLS = 8;
const SOLO_NUDGE = '已经做了 {n} 次工具调用。仅当用户已授权执行、允许分工且仍有互不依赖的工作时，考虑并行；解释、只读计划或仍在等待授权时，保持用户要求的范围。';
function automationFamily(name) {
  if (name.startsWith('browser_')) return 'browser';
  if (name.startsWith('computer_')) return 'computer';
  return null;
}

// 并发上限 clamp 1–16，默认 10；undefined/非数字回落默认
export function clampToolConcurrency(value, fallback = 10) {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(16, Math.max(1, Math.trunc(n)));
}

// 限流 map：最多 limit 路并发，结果按输入下标回填（调用顺序不因完成先后而变化）
async function mapLimited(items, limit, worker) {
  const results = new Array(items.length);
  let cursor = 0;
  const runners = Array.from({ length: Math.min(limit, items.length) }, async () => {
    for (;;) {
      const idx = cursor++;
      if (idx >= items.length) return;
      results[idx] = await worker(items[idx], idx);
    }
  });
  await Promise.all(runners);
  return results;
}

export { SOLO_NUDGE, automationFamily, mapLimited };

// 推给渲染层的 tool-end 结果摘要上限：只让「用户该看见的东西」（note/error/code…）过 IPC，
// 大对象截成 preview。没有它，运行中的工具行只能显示静态文字，用户不知道「已转后台」。
export const UI_RESULT_MAX_CHARS = 400;

// 「元信息 + 长正文」型工具：正文必然超限，但定位信息是这张卡片的全部意义，必须活下来。
// 白名单只放短标量/数组，正文（content）不进白名单——它照旧压成 preview。
// 覆盖两类结果：
//   · read_playbook  → topic / dir / file / totalChars（技能行要显示读了哪一类）
//   · web_fetch      → url / status / title（抓取行要显示抓了哪个地址、结果如何）
// 两个工具都用 totalChars 标记「正文被裁剪」，不能只按 totalChars 判断是哪一类。
export const PLAYBOOK_SUMMARY_FIELDS = [
  'topic', 'dir', 'name', 'cn', 'file', 'path', 'files', 'totalChars', 'offset', 'nextOffset', 'error', 'hint',
  'url', 'finalUrl', 'status', 'contentType', 'title', 'source', 'warning'
];

/**
 * tool-end 的结果摘要（≤ max 字）。小对象原样返回（note 等结构化字段都保留）；
 * 大对象只留 note，或截断 preview —— 绝不把整块 stdout / 大 JSON 塞进事件流。
 * @param {any} result
 * @param {number} [max]
 */
export function uiResultSummary(result, max = UI_RESULT_MAX_CHARS) {
  if (result == null) return null;
  if (typeof result !== 'object') return String(result).slice(0, max);
  let text = '';
  try { text = JSON.stringify(result) ?? ''; } catch { text = ''; }
  if (text.length <= max) return result; // 小结果：原样（含 note），不多造形状
  // 读技能手册 / 抓网页：正文一定超限，但「读到哪一类 / 抓了哪个地址」是这张卡片的全部意义。
  // 只留 preview 会让展开面板读到 undefined.dir / undefined.totalChars（0.34.8 用户实测
  // 「Skill 行没有名字、展开显示 undefined chars」）。这类结果按白名单保字段、正文照旧截断。
  if (result.topic != null || result.totalChars != null) {
    const out = { truncated: true, chars: text.length };
    for (const k of PLAYBOOK_SUMMARY_FIELDS) {
      const v = result[k];
      if (v == null) continue;
      // 短标量原样；路径裁 240；files 只留名字（面板只显示文件名，size 用不上）
      if (k === 'files' && Array.isArray(v)) {
        out.files = v.slice(0, 20).map((f) => (f && typeof f === 'object' ? String(f.name || '') : String(f))).filter(Boolean);
      } else if (typeof v === 'string') out[k] = v.slice(0, 240);
      else if (typeof v === 'number' || typeof v === 'boolean') out[k] = v;
    }
    // note 是「已转后台」「还有 N 字没读」这类提示，和定位字段同等重要（以前只有它活下来，现在别丢）
    if (typeof result.note === 'string' && result.note.trim()) out.note = result.note.slice(0, max);
    const body = typeof result.content === 'string' ? result.content : '';
    out.preview = body.slice(0, max) || text.slice(0, max);
    return out;
  }
  const out = { truncated: true, chars: text.length };
  if (typeof result.note === 'string' && result.note.trim()) out.note = result.note.slice(0, max);
  else out.preview = text.slice(0, max);
  return out;
}

const MAX_LIVE_IMAGE_MESSAGES = 4; // 带图消息最多同时 4 条；超了一次收回到 IMAGE_TRIM_TO 条（成批改，保护前缀缓存）
const IMAGE_TRIM_TO = 2;
// 0.38.1：一条消息里最多附 8 张图（4 张图 × 2 个 view_image 就够）。真机上出现过一次工具批返回
// 几十张图、整条消息变成十几万 token 的情况；超出部分只列文件名，下一批再看。
const MAX_IMAGES_PER_MESSAGE = 8;
const SEEN_IMAGES = Symbol('fc.seenImages'); // hash → 次数：本轮已经附给模型看过的图
/**
 * 把一批工具返回的图片变成一条给模型看的消息（OpenAI 多模态 content parts）。
 * 模型未开视觉（config.vision === false）→ 只给文字说明，不发图（网关会直接拒绝整个请求）。
 * 老的图片消息只保留最近 MAX_LIVE_IMAGE_MESSAGES 条，更早的换成文字占位，避免每轮重复计费、撑爆上下文。
 *
 * 0.38.1 去重：按内容 hash 记住「本轮已经附过哪些图」。同一张图（重抽帧、重新下载的同一帧）
 * 再被 view_image 时不再附上，只回一句「像素完全一致，没有新信息」——真机 fcloud 视频任务里
 * 同一张 stills/t24_40.png 一回合被看了 17 次，每次都要重新上传和计费。view_image 传 force:true 可绕过。
 */
export function appendToolImages(convo, toolResults, { vision } = {}) {
  const imgs = toolResults.flatMap((r) => (r.images || []).map((im) => ({ ...im, tool: r.trace?.tool })));
  if (!imgs.length) return false;
  if (vision === false) {
    const label = imgs.map((im, i) => `${i + 1}. ${im.label || im.tool}`).join('；');
    convo.push({ role: 'user', content: `[系统] 工具返回了 ${imgs.length} 张图片（${label}），但当前模型没有开启视觉能力，无法查看。视觉自检到此为止：页面能打开、控制台无报错、关键区块都在就交付，不要写像素 / 几何 / 多宽度检测脚本代替眼睛；在回答里说明「图片未经肉眼核对」；用户可在「设置 → 模型」给支持看图的模型勾选 vision。` });
    return true;
  }
  const seen = convo[SEEN_IMAGES] || (convo[SEEN_IMAGES] = new Map());
  const batchKeys = new Set();
  const fresh = [];
  const repeated = [];
  for (const im of imgs) {
    const key = String(im?.hash || '');
    if (key && !im.force && (seen.has(key) || batchKeys.has(key))) { repeated.push(im); continue; }
    fresh.push(im);
    if (key) batchKeys.add(key);
  }
  const attach = fresh.slice(0, MAX_IMAGES_PER_MESSAGE);
  const overflow = fresh.slice(MAX_IMAGES_PER_MESSAGE);
  for (const im of attach) {
    const key = String(im?.hash || '');
    if (key) seen.set(key, (seen.get(key) || 0) + 1);
  }
  const notes = [];
  if (repeated.length) {
    const names = repeated.slice(0, 6).map((im) => im.label || '图片').join('、');
    notes.push(`其中 ${repeated.length} 张与本轮已经看过的像素完全相同（文件没有变化，重复看不会得到新信息），不再重复附上：${names}${repeated.length > 6 ? ' 等' : ''}。请直接基于上次看到的图下结论或去改代码。`);
  }
  if (overflow.length) {
    const names = overflow.slice(0, 6).map((im) => im.label || '图片').join('、');
    notes.push(`另有 ${overflow.length} 张本次未附上（一条消息最多 ${MAX_IMAGES_PER_MESSAGE} 张）：${names}${overflow.length > 6 ? ' 等' : ''}。下一批再看，或先用 capture_screenshot 的 times 拼成联系图。`);
  }
  if (!attach.length) {
    convo.push({ role: 'user', content: `[系统] ${notes.join('')}（本次没有新图片）` });
    return true;
  }
  const live = convo.filter((m) => m.__fcImages);
  const trim = live.length >= MAX_LIVE_IMAGE_MESSAGES ? live.length - (IMAGE_TRIM_TO - 1) : 0;
  for (const m of live.slice(0, Math.max(0, trim))) {
    m.content = m.content.map((p) => (p.type === 'image_url' ? { type: 'text', text: '[较早的图片已从上下文移除；同一张图本轮不再重复附上，请直接依据已经看到的结论。只有产物改了、出现了新版本，才重新调用 view_image / capture_screenshot]' } : p));
    delete m.__fcImages;
  }
  const label = attach.map((im, i) => `${i + 1}. ${im.label || im.tool}`).join('；');
  const msg = {
    role: 'user',
    content: [
      { type: 'text', text: `[系统] 以下是工具返回的 ${attach.length} 张图片（${label}）。请仔细看图本身（排版、文字是否溢出/重叠、配色、对齐、内容是否正确），不要只复述文件名；发现问题就指出具体位置并修。${notes.join('')}` },
      ...attach.map((im) => ({ type: 'image_url', image_url: { url: `data:${im.mime};base64,${im.base64}` } })),
    ],
  };
  Object.defineProperty(msg, '__fcImages', { value: true, enumerable: false, writable: true, configurable: true });
  convo.push(msg);
  return true;
}

const PROJECT_PROGRESS_TOOLS = new Set(['read_file', 'list_dir', 'grep_code', 'glob_files', 'write_file', 'edit_file', 'run_command']);
const REPLAY_SENSITIVE_TOOLS = new Set(['write_file', 'edit_file', 'run_command']);
const DISPLAY_ARGS = new Set(['label', 'parallel']);

function successfulWork({ tool, result }) {
  return PROJECT_PROGRESS_TOOLS.has(tool) && !result?.error && !result?.blocked && !result?.cancelled
    && result?.ok !== false && (result?.code == null || result.code === 0);
}

function workKey(tool, argsText) {
  try {
    const args = JSON.parse(argsText || '{}');
    const keys = Object.keys(args).filter((key) => tool !== 'run_command' || !DISPLAY_ARGS.has(key)).sort();
    return JSON.stringify([tool, keys.map((key) => [key, args[key]])]);
  } catch {
    return JSON.stringify([tool, argsText]);
  }
}

export { REPLAY_SENSITIVE_TOOLS, successfulWork, workKey };
