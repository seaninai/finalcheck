// SSE 流式解析、tool_call 分片归属、空回复证据摘要与静默看门狗（从 agent-service.mjs 抽离）
import { countOverlapping, detectReasoningLoop, REASONING_DUP_MIN } from './agent-loop-detect.mjs';

export const EMPTY_NUDGE_DIGEST_ITEMS = 12;
const EMPTY_NUDGE_DIGEST_LINE_MAX = 200;
const EMPTY_NUDGE_DIGEST_MAX = 2400;
const REASONING_LOOP_CAP = 80000;
const REASONING_DUP_CHECK = 800;
const ARGS_LOOP_CAP = 100000;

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

/**
 * 合并一条流式 tool_call delta（原地修改 toolCalls，meta 只用于本次流内的归属判断）。
 * 旧实现把 index 当唯一键：有网关把多个并行调用的 index 都写成 0，`name +=` / `arguments +=`
 * 会把两个调用粘成 `audit_projectdownload_gate` + 两段 JSON 首尾相接，参数必然非法。
 * 归属规则：id 相同 → 同一条；否则看同一 index 的最近一条；出现新 id、或已有 name 又出现新 name
 * → 新建 entry（宁可按顺序拆成两条，也不把不同调用拼在一起）。
 * @param {Array<any>} toolCalls 对外输出的调用数组（顺序 = 首次出现顺序）
 * @param {Array<{index:number|null,id:string,call:any}>} meta 本次流内的归属表
 * @param {any} tc 流式 delta
 */
export function mergeStreamingToolCall(toolCalls, meta, tc) {
  const id = tc?.id == null ? '' : String(tc.id);
  const rawIndex = Number(tc?.index);
  const index = Number.isFinite(rawIndex) ? Math.max(0, Math.trunc(rawIndex)) : null;
  const name = typeof tc?.function?.name === 'string' ? tc.function.name : '';
  const args = typeof tc?.function?.arguments === 'string' ? tc.function.arguments : '';
  const append = (call) => {
    if (name) call.function.name += name;
    if (args) call.function.arguments += args;
  };
  // 1) id 是权威键：同 id 的后续分片（含 name/arguments 分片）都追加到同一条
  if (id) {
    const same = meta.find((m) => m.id === id);
    if (same) { append(same.call); return same.call; }
  }
  // 2) 没有匹配 id：找同一 index 上最近的一条，冲突（新 id / 已有 name 又出现 name）就新建
  // 连 index 都没有的网关：退回「最近一条」，避免参数续片被当成新调用
  const lastAtIdx = index == null
    ? (meta.length ? meta[meta.length - 1] : null)
    : [...meta].reverse().find((m) => m.index === index);
  const idConflict = !!(id && lastAtIdx?.id && lastAtIdx.id !== id);
  const nameConflict = !!(name && lastAtIdx?.call?.function?.name);
  if (lastAtIdx && !idConflict && !nameConflict) {
    if (id && !lastAtIdx.id) lastAtIdx.id = id; // 网关先给参数后给 id 时，认领同一条
    append(lastAtIdx.call);
    return lastAtIdx.call;
  }
  const call = { id, type: 'function', function: { name: '', arguments: '' } };
  meta.push({ index, id, call });
  toolCalls.push(call);
  append(call);
  return call;
}

export async function consumeStream(res, onToken, onEvent, ctl, onChunk = null) {
  let content = '';
  let reasoning = '';
  const toolCalls = [];
  const toolCallMeta = []; // 流式分片的归属表：{index,id,call}，不写进最终 toolCalls
  let raw = '';
  let usage = null;
  let finishReason = null;
  let lastCheckLen = 0;
  let lastThinkCheck = 0; // reasoning 重复检测的检查点（避免每块都扫）
  let repetitive = false;
  // 复读熔断专用标记：熔断也走 ctl.abort()，如果不与「用户停止」区分，
  // catch 会把 AbortError 归成 aborted（中断），repetitive 分支永远不可达——
  // round8 实测：20 分钟的同义复述被当成「已中断」照单全收（用户截图为证）。
  let loopAbort = false;
  // 「想太久」单独一条路径（2026-11-20）：reasoning 触及硬帽但没检测到周期复读时，
  // 不能说它是复读（会诱导模型误报「我之前循环了」），也不能直接判死（开放式任务会全军覆没）。
  let longThink = false;
  let longAbort = false;
  // 活动提示（WorkingStatus 实时文案）：真实增量驱动，不伪造进度。
  // 首 token → Writing…；tool_calls 参数流 → Writing <tool>…；参数继续增长时
  // 每累计 ≥512 字符且距上次提示 ≥500ms 才再发一条（带 chars），避免刷屏。
  const ACTIVITY_CHARS_STEP = 512;
  const ACTIVITY_THROTTLE_MS = 500;
  const act = { toolSeen: false, lastTool: '', lastChars: 0, lastAt: 0, contentSeen: false };
  const emitActivity = (label, extra = {}) => {
    try { onEvent?.({ kind: 'activity', label, ...extra }); } catch { /* 观测回调失败不影响流 */ }
  };
  const toolArgsTotal = () => toolCalls.reduce((n, tc) => n + String(tc?.function?.arguments || '').length, 0);
  const toolNameOf = () => {
    for (let i = toolCalls.length - 1; i >= 0; i--) {
      const n = String(toolCalls[i]?.function?.name || '').trim();
      if (n) return n;
    }
    return '';
  };
  const noteToolDelta = () => {
    const total = toolArgsTotal();
    const name = toolNameOf();
    if (name) act.lastTool = name;
    const at = Date.now();
    if (!act.toolSeen) {
      act.toolSeen = true;
      act.lastChars = total;
      act.lastAt = at;
      emitActivity(`Writing ${act.lastTool || 'script'}…`, { tool: act.lastTool || null, chars: total });
      return;
    }
    if (total - act.lastChars >= ACTIVITY_CHARS_STEP && at - act.lastAt >= ACTIVITY_THROTTLE_MS) {
      act.lastChars = total;
      act.lastAt = at;
      emitActivity(`Writing ${act.lastTool || 'script'}…`, { tool: act.lastTool || null, chars: total });
    }
  };
  const reader = res.body.getReader();
  const dec = new TextDecoder();
  let lineBuf = '';
  let aborted = false;
  // 当前数据块的「真实进度」：解析到 content / reasoning / tool_calls / usage 才置 true。
  let chunkProgress = false;
  const handleLine = (line) => {
    const s = line.trim();
    if (!s.startsWith('data:')) return;
    const data = s.slice(5).trim();
    if (data === '[DONE]') return;
    let j;
    try { j = JSON.parse(data); } catch { return; }
    if (j.usage) { usage = j.usage; chunkProgress = true; }
    if (j.choices?.[0]?.finish_reason) finishReason = j.choices[0].finish_reason;
    const d = j.choices?.[0]?.delta || {};
    // 思考流：不同网关字段名不同（DeepSeek reasoning_content / 本网关 reasoning / thinking）
    const think = [d.reasoning_content, d.reasoning, d.thinking].find((x) => typeof x === 'string' && x);
    if (think) {
      reasoning += think;
      chunkProgress = true;
      onEvent?.({ kind: 'reasoning', text: think });
      // 思考频道的闸（2026-11-20 重写）：先判「周期复读」——那才是真复读；长度帽只做兜底并且
      // 归到「想太久」，交给上层用另一套话术催收（不判死、不消耗复读催收额度）。
      if (!repetitive && reasoning.length >= REASONING_DUP_MIN && reasoning.length - lastThinkCheck >= REASONING_DUP_CHECK) {
        lastThinkCheck = reasoning.length;
        if (detectReasoningLoop(reasoning)) { repetitive = true; loopAbort = true; ctl?.abort(); }
      }
      if (!repetitive && !longThink && reasoning.length > REASONING_LOOP_CAP) { longThink = true; longAbort = true; ctl?.abort(); }
    }
    if (d.content) {
      chunkProgress = true;
      if (!act.contentSeen) {
        act.contentSeen = true;
        // 正文开始流式输出；同一响应里已经在流工具参数时（少数网关先给参数后给话）按「写脚本」提示
        emitActivity(act.toolSeen ? 'Writing script…' : 'Writing…');
      }
      content += d.content;
      onToken?.(d.content);
      // 用户实测教训：模型复读循环 harness 曾照单全收 → 熔断
      if (content.length - lastCheckLen >= 400) {
        lastCheckLen = content.length;
        const tail = content.slice(-200);
        if (tail.length >= 50 && countOverlapping(content, tail) >= 4) { repetitive = true; loopAbort = true; ctl?.abort(); }
      }
      if (content.length > 20000) { repetitive = true; loopAbort = true; ctl?.abort(); }
    }
    let sawToolDelta = false;
    for (const tc of d.tool_calls || []) {
      mergeStreamingToolCall(toolCalls, toolCallMeta, tc);
      sawToolDelta = true;
    }
    if (sawToolDelta && toolArgsTotal() > ARGS_LOOP_CAP) {
      // 工具参数流的复读（round8 实测「Writing read_file… 21m57s」：参数无限增长）同样熔断
      repetitive = true;
      loopAbort = true;
      ctl?.abort();
    }
    if (sawToolDelta) { chunkProgress = true; noteToolDelta(); } // 首次出现 → Writing <tool>…；之后按 512 字符/500ms 节流更新
  };
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      chunkProgress = false; // 每块重新判定：心跳块（SSE 注释/空 data）不算进度
      const chunk = dec.decode(value, { stream: true });
      raw += chunk;
      lineBuf += chunk;
      const lines = lineBuf.split('\n');
      lineBuf = lines.pop();
      for (const line of lines) handleLine(line);
      try { onChunk?.(chunkProgress); } catch { /* 观测回调失败不影响流 */ }
    }
  } catch (e) {
    if (loopAbort || longAbort) {
      // 内部熔断：不冒充用户中断（否则重复/超长标志丢失，输出被当成「已中断」落账）
    } else if (ctl?.signal?.aborted || e?.name === 'AbortError' || /abort/i.test(e?.message || '')) {
      // dsh 语义：中断不截断——已流出的内容原样保留，返回 aborted 标记交给上层合成「已中断」收尾
      aborted = true;
    } else {
      throw e;
    }
  }
  if (lineBuf) handleLine(lineBuf); // 末行没有换行（网关直接断流）时也要解析，否则 usage/内容丢
  // 收尾补检：节流节奏（每 400 字查一次）会漏掉流末尾不足 400 字的最后一段——
  // 「整轮复读刚好卡在阈值下收尾」会被放行（单测构造 912 字复读实测踩中）
  if (!repetitive && content.length >= 400) {
    const tail = content.slice(-200);
    if (tail.length >= 50 && countOverlapping(content, tail) >= 4) repetitive = true;
  }
  if (aborted) return { content, reasoning, toolCalls: [], raw, aborted: true, usage, finishReason };
  if (repetitive) return { content, reasoning, toolCalls: [], raw, repetitive: true, usage, finishReason };
  // 想太久（触了 reasoning 硬帽但没有周期复读）：同样这一轮不算数，但标记不同，
  // 上层要走「催收继续」而不是「你复读了」——也不能消耗复读的催收额度。
  if (longThink) return { content, reasoning, toolCalls: [], raw, longThink: true, usage, finishReason };
  // 终审 P2#4：非标准网关返回裸 JSON（无视 stream）时兜底解析
  let out = { content, reasoning, toolCalls: toolCalls.filter(Boolean), raw, usage, finishReason };
  if (!out.content && !out.toolCalls.length) {
    try {
      const j = JSON.parse(raw.trim());
      if (j.usage) out.usage = j.usage;
      if (j.choices?.[0]?.finish_reason) out.finishReason = j.choices[0].finish_reason;
      const msg = j.choices?.[0]?.message;
      if (msg?.content) { out.content = msg.content; onToken?.(msg.content); }
      const think = [msg?.reasoning_content, msg?.reasoning, msg?.thinking].find((x) => typeof x === 'string' && x);
      if (think) out.reasoning = (out.reasoning || '') + think;
      if (msg?.tool_calls?.length) out.toolCalls = msg.tool_calls;
    } catch { /* 非 JSON 保持空 */ }
  }
  return out;
}

/**
 * 静默看门狗：只统计「距上一个字节」的时间——任何数据块都会 touch() 重置，连续 ms 毫秒
 * 一个字节都没有才 abort。这不是工作时长上限：只要还有字节在流动，跑多久都不杀。
 * ms<=0 且无 deadline 时完全关闭。半程（如 180s 配置下的第 90s）只发一次 activity 提示，不中断。
 * 0.29.2 增加可选 deadline（绝对时间戳）：回合墙钟（显式 maxTurnMs）到点触发 onDeadline——
 * 即使字节还在流（慢思考）回合也不能越过墙钟；补上「maxTurnMs 只在回合间隙检查、
 * 卡在单个请求里永远到不了检查点」的洞（基准实测两场 46/51min 挂死即此洞）。
 */
export function startSilenceWatchdog(ms, { abort, onHint, onDeadline = null, deadline = null } = {}) {
  const limit = Number(ms);
  const hasDeadline = Number.isFinite(deadline);
  if ((!Number.isFinite(limit) || limit <= 0) && !hasDeadline) return { touch() {}, stop() {} };
  let timer = null;
  let hintTimer = null;
  let mode = 'silence';
  const half = Number.isFinite(limit) && limit > 0 ? Math.floor(limit / 2) : 0;
  const arm = () => {
    if (timer) clearTimeout(timer);
    const now = Date.now();
    let delay = Number.isFinite(limit) && limit > 0 ? limit : Infinity;
    mode = 'silence';
    if (hasDeadline) {
      const remaining = deadline - now;
      if (remaining < delay) { delay = Math.max(0, remaining); mode = 'deadline'; }
    }
    if (!Number.isFinite(delay)) return; // 双双无限 → 不武装（不可达：limit>0 与 hasDeadline 必居其一）
    timer = setTimeout(() => {
      timer = null;
      if (mode === 'deadline') onDeadline?.();
      else abort?.();
    }, delay);
  };
  const armHint = () => {
    if (hintTimer) clearTimeout(hintTimer);
    if (half < 1000) return; // 半程不足 1s 的测试/短配置不提示，避免「已静默 0s」噪音
    hintTimer = setTimeout(() => { hintTimer = null; onHint?.(); }, half);
  };
  arm();
  armHint();
  return {
    touch() { arm(); armHint(); },
    stop() {
      if (timer) clearTimeout(timer);
      if (hintTimer) clearTimeout(hintTimer);
      timer = null;
      hintTimer = null;
    }
  };
}
