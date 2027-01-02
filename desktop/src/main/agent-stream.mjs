// 流式响应消费、工具调用分片归并、复读/超长思考熔断与静默看门狗
// （从 agent-service.mjs 抽离，无 Electron/IO 依赖，便于独立测试）
import { countOverlapping, detectReasoningLoop, REASONING_DUP_MIN } from './agent-loop-detect.mjs';

export const REASONING_LOOP_CAP = 80000;    // 思考流硬帽（兜底）：80k 触帽不判死，走「想太久」催收要求立即出动作
export const REASONING_DUP_CHECK = 800;     // 每新增这么多字扫一次（避免每块都跑 indexOf）
export const ARGS_LOOP_CAP = 100000;        // 单轮工具参数总量帽：正常 write 大文件也远够不着，读到这基本是参数复读

const SPEED_THROTTLE_MS = 250;
const SPEED_MIN_ELAPSED_MS = 150;

const isCjkCode = (c) =>
  (c >= 0x2e80 && c <= 0x303f) ||
  (c >= 0x3040 && c <= 0x30ff) ||
  (c >= 0x3400 && c <= 0x4dbf) ||
  (c >= 0x4e00 && c <= 0x9fff) ||
  (c >= 0xf900 && c <= 0xfaff) ||
  (c >= 0xff00 && c <= 0xffef) ||
  (c >= 0xac00 && c <= 0xd7af);

/** 轻量流式 token 估算：CJK 字符 1 字≈1 token，其余 4 字符≈1 token。 */
export function estimateStreamTokens(text) {
  const s = String(text ?? '');
  if (!s) return 0;
  let cjk = 0;
  for (let i = 0; i < s.length; i++) if (isCjkCode(s.charCodeAt(i))) cjk++;
  return cjk + Math.ceil((s.length - cjk) / 4);
}

/**
 * 合并一条流式 tool_calls delta 到 toolCalls。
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
    if (id && !lastAtIdx.id) {
      lastAtIdx.id = id; // 网关先给参数后给 id 时，认领同一条，并回写 call.id 避免配对丢失
      lastAtIdx.call.id = id;
    }
    append(lastAtIdx.call);
    return lastAtIdx.call;
  }
  const call = { id, type: 'function', function: { name: '', arguments: '' } };
  meta.push({ index, id, call });
  toolCalls.push(call);
  append(call);
  return call;
}

export async function consumeStream(res, onToken, onEvent, ctl, onChunk = null, opts = null) {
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
  // catch 会把 AbortError 归成 aborted（中断），repetitive 分支永远不可达。
  let loopAbort = false;
  // 「想太久」单独一条路径：reasoning 触及硬帽但没检测到周期复读时，
  // 不能说它是复读，也不能直接判死。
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
  const streamStartAt = Date.now();
  const reqStartRaw = Number(opts?.requestStartAt);
  const requestStartAt = Number.isFinite(reqStartRaw) && reqStartRaw > 0
    ? Math.min(streamStartAt, reqStartRaw)
    : streamStartAt;
  let firstOutputAt = 0;
  let lastSpeedEmitAt = 0;
  const emitTokenSpeed = (payload) => {
    try { onEvent?.({ kind: 'token-speed', ...payload }); } catch { /* 观测回调失败不影响流 */ }
  };
  const estimateOutputTokens = (r, c, tcs) => {
    let args = '';
    for (const tc of tcs || []) args += String(tc?.function?.arguments || '');
    return estimateStreamTokens(`${r || ''}${c || ''}${args}`);
  };
  const noteOutputDelta = () => {
    try {
      const now = Date.now();
      if (!firstOutputAt) firstOutputAt = now;
      const elapsedMs = now - requestStartAt;
      if (elapsedMs < SPEED_MIN_ELAPSED_MS || now - lastSpeedEmitAt < SPEED_THROTTLE_MS) return;
      const outputTokens = estimateOutputTokens(reasoning, content, toolCalls);
      if (outputTokens <= 0) return;
      lastSpeedEmitAt = now;
      const tokPerSec = Math.round((outputTokens * 10000) / elapsedMs) / 10;
      const ttftMs = Math.max(0, firstOutputAt - requestStartAt);
      emitTokenSpeed({ tokPerSec, outputTokens, elapsedMs, ttftMs, live: true, estimated: true });
    } catch { /* 速度采样失败不影响流 */ }
  };
  const emitFinalTokenSpeed = (finalUsage, finalReasoning, finalContent, finalToolCalls) => {
    try {
      const exactRaw = finalUsage?.completion_tokens ?? finalUsage?.output_tokens;
      const exactTokens = exactRaw == null ? NaN : Number(exactRaw);
      const hasExactUsage = Number.isFinite(exactTokens) && exactTokens > 0;
      const outputTokens = hasExactUsage
        ? Math.round(exactTokens)
        : estimateOutputTokens(finalReasoning, finalContent, finalToolCalls);
      if (outputTokens <= 0) return;
      const now = Date.now();
      // 按该次 LLM 请求真实耗时（从发出请求到流结束，含首字等待/隐式思考/网关攒包）统计，
      // 避免中转网关缓存后瞬间吐包导致 now - firstOutputAt 仅几十毫秒而算出 759+ tok/s 虚高。
      const elapsedMs = Math.max(50, now - requestStartAt);
      const ttftMs = firstOutputAt ? Math.max(0, firstOutputAt - requestStartAt) : 0;
      const tokPerSec = Math.round((outputTokens * 10000) / elapsedMs) / 10;
      emitTokenSpeed({ tokPerSec, outputTokens, elapsedMs, ttftMs, live: false, estimated: !hasExactUsage });
    } catch { /* 终态速度采样失败不影响流 */ }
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
  const onCtlAbort = () => { try { Promise.resolve(reader.cancel?.()).catch(() => {}); } catch { /* mock reader */ } };
  if (ctl?.signal) {
    if (ctl.signal.aborted) onCtlAbort();
    else ctl.signal.addEventListener('abort', onCtlAbort, { once: true });
  }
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
      // 模型复读循环熔断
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
      // 工具参数流的复读同样熔断
      repetitive = true;
      loopAbort = true;
      ctl?.abort();
    }
    if (sawToolDelta) { chunkProgress = true; noteToolDelta(); }
    if (think || d.content || sawToolDelta) noteOutputDelta();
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
      for (const line of lines) {
        handleLine(line);
        if (loopAbort || longAbort) break;
      }
      try { onChunk?.(chunkProgress); } catch { /* 观测回调失败不影响流 */ }
      if (loopAbort || longAbort) break;
    }
  } catch (e) {
    if (loopAbort || longAbort) {
      // 内部熔断：不冒充用户中断（否则重复/超长标志丢失，输出被当成「已中断」落账）
    } else if (ctl?.signal?.aborted || e?.name === 'AbortError' || /abort/i.test(e?.message || '')) {
      // 中断不截断——已流出的内容原样保留，返回 aborted 标记交给上层合成「已中断」收尾
      aborted = true;
    } else {
      throw e;
    }
  } finally {
    ctl?.signal?.removeEventListener('abort', onCtlAbort);
    try { reader.releaseLock?.(); } catch { /* mock reader */ }
  }
  if (lineBuf) handleLine(lineBuf); // 末行没有换行（网关直接断流）时也要解析，否则 usage/内容丢
  // 收尾补检：节流节奏（每 400 字查一次）会漏掉流末尾不足 400 字的最后一段
  if (!repetitive && content.length >= 400) {
    const tail = content.slice(-200);
    if (tail.length >= 50 && countOverlapping(content, tail) >= 4) repetitive = true;
  }
  if (aborted) { emitFinalTokenSpeed(usage, reasoning, content, toolCalls); return { content, reasoning, toolCalls: [], raw, aborted: true, usage, finishReason }; }
  if (repetitive) { emitFinalTokenSpeed(usage, reasoning, content, toolCalls); return { content, reasoning, toolCalls: [], raw, repetitive: true, usage, finishReason }; }
  if (longThink) { emitFinalTokenSpeed(usage, reasoning, content, toolCalls); return { content, reasoning, toolCalls: [], raw, longThink: true, usage, finishReason }; }
  // 非标准网关返回裸 JSON（无视 stream）时兜底解析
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
  emitFinalTokenSpeed(out.usage, out.reasoning, out.content, out.toolCalls);
  return out;
}

/**
 * 静默看门狗：只统计「距上一个字节」的时间——任何数据块都会 touch() 重置，连续 ms 毫秒
 * 一个字节都没有才 abort。这不是工作时长上限：只要还有字节在流动，跑多久都不杀。
 * ms<=0 且无 deadline 时完全关闭。半程只发一次 activity 提示，不中断。
 * 可选 deadline（绝对时间戳）：回合墙钟（显式 maxTurnMs）到点触发 onDeadline。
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
    if (!Number.isFinite(delay)) return;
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
