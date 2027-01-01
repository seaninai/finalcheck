// 子代理单步执行器（非流式）、取证判定与工具结果裁剪（从 workflow.mjs 拆出，由 workflow.mjs 原样 re-export）
import { parseAgentJson, stepRequiresToolEvidence } from './swarm.mjs';
import { t } from '../renderer/i18n/core.mjs';

export const SUBAGENT_MAX_OUTPUT_TOKENS = 8000;
export const SUBAGENT_MAX_TURNS = Number.POSITIVE_INFINITY;
export const SUBAGENT_MAX_TOOLS = Number.POSITIVE_INFINITY;
export const SUBAGENT_STEP_BUDGET_MS = Number.POSITIVE_INFINITY;
export const SUBAGENT_TOOL_RETRY_REMINDER = '你还没有调用任何工具。现在必须调用工具取证，只回复一句话会被判为失败。';
export const SUBAGENT_TRUNCATED_WARNING = '输出被截断（finish_reason=length）：结果可能不完整';

export const SUBAGENT_CONTEXT_MAX_CHARS = 120000;
export const SUBAGENT_TOOL_RESULT_HEAD = 800;
export const SUBAGENT_TOOL_RESULT_TAIL = 300;
export const SUBAGENT_TOOL_RESULT_MIN = 1200;

function messageText(msg) {
  return String(msg?.content || msg?.reasoning_content || msg?.reasoning || '').trim();
}

export function trimToolResults(msgs, {
  maxChars = SUBAGENT_CONTEXT_MAX_CHARS,
  keepHead = SUBAGENT_TOOL_RESULT_HEAD,
  keepTail = SUBAGENT_TOOL_RESULT_TAIL,
  minChars = SUBAGENT_TOOL_RESULT_MIN
} = {}) {
  if (!Array.isArray(msgs)) return msgs;
  let size;
  try { size = JSON.stringify(msgs).length; } catch { return msgs; }
  if (size <= maxChars) return msgs;
  const out = msgs.slice();
  for (let i = 0; i < out.length && size > maxChars; i += 1) {
    const m = out[i];
    if (!m || m.role !== 'tool') continue;
    const content = String(m.content ?? '');
    if (content.length < minChars) continue;
    const omitted = content.length - keepHead - keepTail;
    if (omitted <= 0) continue;
    out[i] = { ...m, content: `${content.slice(0, keepHead)}…[已截断 ${omitted} 字]…${content.slice(-keepTail)}` };
    size = JSON.stringify(out).length;
  }
  return out;
}

const EVIDENCE_CN_KEYWORDS = ['审查', '体检', '核验', '取证', '检查', '测试', '扫描', '审计', '验证', '复核', '排查', '定位', '复现', '分析'];
const EVIDENCE_EN_RE = /\b(?:review|audit|scan|check|probe|test|verif)[a-z]*\b/i;

export function needsEvidence(step = {}) {
  const s = step && typeof step === 'object' ? step : {};
  const kind = String(s.kind || '').trim().toLowerCase();
  if (kind === 'report' || kind === 'arbitrate') return false;
  if (kind === 'find' || kind === 'verify') return true;
  const nameForEvidence = Object.prototype.hasOwnProperty.call(s, 'originalName') ? s.originalName : s.name;
  const text = [nameForEvidence, s.role, s.prompt].filter(Boolean).map(String).join('\n');
  if (EVIDENCE_CN_KEYWORDS.some((k) => text.includes(k))) return true;
  if (EVIDENCE_EN_RE.test(text)) return true;
  return stepRequiresToolEvidence(kind, s.prompt);
}

export function judgeSubagentOutcome({ kind = null, content = '', toolCount = 0, toolCountKnown = true, truncated = false, requiresTools = false } = {}) {
  const text = String(content || '').trim();
  const k = String(kind || '').trim().toLowerCase();
  if (requiresTools && toolCountKnown && Math.max(0, Math.trunc(Number(toolCount) || 0)) === 0) {
    return { ok: false, error: t('未产生任何工具调用：该步没有取证（疑似空转）') };
  }
  if (k === 'report' && text.length < 80) {
    return { ok: false, error: t('汇总为空：report 步骤内容不足 80 字（{n}）', { n: text.length }) };
  }
  if (truncated && (k === 'find' || k === 'verify')) {
    const parsed = parseAgentJson(text);
    if (parsed?.error) return { ok: false, error: t('输出被截断，取证不完整') };
  }
  return { ok: true, error: null };
}

export async function runSubagentStep({
  baseUrl,
  apiKey,
  model,
  name = '',
  role = '',
  systemPrompt = '',
  prompt = '',
  kind = null,
  tools = [],
  executeTool = null,
  requiresTools = null,
  maxTurns = SUBAGENT_MAX_TURNS,
  maxTools = SUBAGENT_MAX_TOOLS,
  stepBudgetMs = SUBAGENT_STEP_BUDGET_MS,
  maxOutputTokens = SUBAGENT_MAX_OUTPUT_TOKENS,
  temperature = 0.3,
  signal = null,
  fetchImpl = fetch,
  now = Date.now,
  onSystem = null,
  onAssistant = null,
  onToolStart = null,
  onToolEnd = null,
} = {}) {
  const warnings = [];
  let toolCount = 0;
  let truncated = false;
  let truncationWarned = false;
  let finishReason = null;
  const requires = requiresTools === null || requiresTools === undefined
    ? needsEvidence({ kind, name, role, prompt })
    : !!requiresTools;
  const endpoint = String(baseUrl || '').replace(/\/+$/, '') + '/chat/completions';
  const headers = { 'content-type': 'application/json', ...(apiKey ? { authorization: 'Bearer ' + apiKey } : {}) };
  let messages = [
    { role: 'system', content: String(systemPrompt || '') },
    { role: 'user', content: String(prompt || '') }
  ];
  let toolChoiceUnsupported = false;

  const noteTruncation = (reason) => {
    if (reason !== 'length') return;
    truncated = true;
    if (!truncationWarned) {
      truncationWarned = true;
      warnings.push(SUBAGENT_TRUNCATED_WARNING);
    }
  };
  const chat = async (msgs, toolChoice, { withTools = true } = {}) => {
    const body = {
      model,
      messages: msgs,
      ...(withTools ? { tools } : {}),
      temperature,
      max_tokens: maxOutputTokens,
      stream: false
    };
    if (toolChoice && !toolChoiceUnsupported) body.tool_choice = toolChoice;
    let res = await fetchImpl(endpoint, { method: 'POST', headers, body: JSON.stringify(body), signal });
    let text = await res.text();
    let json = null;
    try { json = JSON.parse(text); } catch { /* 非 JSON */ }
    if (!res.ok && (res.status === 400 || res.status === 422) && body.tool_choice) {
      delete body.tool_choice;
      toolChoiceUnsupported = true;
      warnings.push(t('网关不支持 tool_choice（HTTP {status}），已去掉该字段重试', { status: res.status }));
      res = await fetchImpl(endpoint, { method: 'POST', headers, body: JSON.stringify(body), signal });
      text = await res.text();
      json = null;
      try { json = JSON.parse(text); } catch { /* 非 JSON */ }
    }
    if (!res.ok) return { error: `HTTP ${res.status} ${String(json?.error?.message || text).slice(0, 160)}` };
    return { json };
  };

  const stepStart = now();
  let retriedForTools = false;
  for (let turn = 0; turn < maxTurns; turn += 1) {
    if (now() - stepStart > stepBudgetMs || toolCount >= maxTools) break;
    const turnStartedAt = now();
    const forceRequired = requires && (turn === 0 || retriedForTools);
    messages = trimToolResults(messages);
    const r = await chat(messages, forceRequired ? 'required' : null);
    if (r.error) return { error: r.error, toolCount, truncated, warnings };
    const choice = r.json?.choices?.[0];
    const msg = choice?.message;
    finishReason = choice?.finish_reason ?? null;
    noteTruncation(finishReason);
    const calls = Array.isArray(msg?.tool_calls) ? msg.tool_calls : [];
    const text = messageText(msg);
    if (!calls.length) {
      if (!text) {
        const judged = judgeSubagentOutcome({ kind, content: '', toolCount, requiresTools: requires });
        return { error: judged.error || '子代理没有返回内容', toolCount, truncated, warnings, finishReason };
      }
      if (requires && toolCount === 0 && !retriedForTools) {
        retriedForTools = true;
        messages.push({ role: 'system', content: SUBAGENT_TOOL_RETRY_REMINDER });
        if (typeof onSystem === 'function') onSystem(SUBAGENT_TOOL_RETRY_REMINDER);
        continue;
      }
      const judged = judgeSubagentOutcome({ kind, content: text, toolCount, truncated, requiresTools: requires });
      if (!judged.ok) return { error: judged.error, toolCount, truncated, warnings, finishReason };
      if (typeof onAssistant === 'function') {
        onAssistant({
          content: text,
          toolCalls: [],
          reasoning: String(msg?.reasoning_content || msg?.reasoning || ''),
          ms: now() - turnStartedAt,
          final: true
        });
      }
      return { content: text, toolCount, truncated, warnings, finishReason };
    }
    messages.push({ role: 'assistant', content: msg?.content || '', tool_calls: calls });
    if (typeof onAssistant === 'function') {
      onAssistant({
        content: String(msg?.content || ''),
        toolCalls: calls.map((c) => ({ name: c?.function?.name, args: c?.function?.arguments })),
        reasoning: String(msg?.reasoning_content || msg?.reasoning || ''),
        ms: now() - turnStartedAt,
        final: false
      });
    }
    for (const call of calls) {
      const toolName = call?.function?.name;
      let args = {};
      try { args = JSON.parse(call?.function?.arguments || '{}'); } catch { /* 参数坏了按空对象 */ }
      const toolStartedAt = now();
      const argsRaw = call?.function?.arguments || '';
      if (typeof onToolStart === 'function') onToolStart({ name: toolName, argsRaw });
      let out;
      try {
        out = typeof executeTool === 'function' ? await executeTool(toolName, args) : { error: '子代理不允许调用工具：' + toolName };
      } catch (e) {
        out = { error: e?.message || t('工具执行失败') };
      }
      toolCount += 1;
      const toolText = JSON.stringify(out ?? null).slice(0, 16000);
      messages.push({ role: 'tool', tool_call_id: call.id, content: toolText });
      if (typeof onToolEnd === 'function') {
        onToolEnd({ name: toolName, argsRaw, out, toolText, ms: now() - toolStartedAt });
      }
    }
  }

  messages.push({ role: 'user', content: '工具调用预算已用完（轮次或时间到上限）。请基于目前已经拿到的工具结果，直接输出本步骤的交付物（结论 + 证据），不要再请求工具；还没查完的部分如实标「未覆盖」。' });
  messages = trimToolResults(messages);
  const fin = await chat(messages, null, { withTools: false });
  if (fin.error) return { error: t('子代理收尾请求失败 {error}', { error: fin.error }), toolCount, truncated, warnings };
  const finChoice = fin.json?.choices?.[0];
  const finMsg = finChoice?.message;
  const finReason = finChoice?.finish_reason ?? null;
  noteTruncation(finReason);
  const finContent = messageText(finMsg);
  if (finContent) {
    const judged = judgeSubagentOutcome({ kind, content: finContent, toolCount, truncated, requiresTools: requires });
    if (!judged.ok) return { error: judged.error, toolCount, truncated, warnings, finishReason: finReason };
    if (typeof onAssistant === 'function') {
      onAssistant({
        content: finContent,
        toolCalls: [],
        reasoning: String(finMsg?.content ? (finMsg?.reasoning_content || '') : ''),
        ms: null,
        final: true
      });
    }
    return { content: finContent, toolCount, truncated, warnings, finishReason: finReason };
  }
  const lastText = [...messages].reverse().find((m) => m.role === 'assistant' && String(m.content || '').trim())?.content;
  if (lastText) {
    const partial = String(lastText).trim();
    const judged = judgeSubagentOutcome({ kind, content: partial, toolCount, truncated, requiresTools: requires });
    if (!judged.ok) return { error: judged.error, toolCount, truncated, warnings, finishReason };
    if (typeof onAssistant === 'function') onAssistant({ content: partial, toolCalls: [], reasoning: '', ms: null, final: true });
    return { content: partial, toolCount, truncated, warnings, finishReason };
  }
  return { error: t('子代理用完工具轮次仍没有给出结论'), toolCount, truncated, warnings };
}
