// 工作流子代理单步流式执行器与 transcript 快照（从 ../agent-service.mjs 拆出）
import { deriveNodeErrorCode } from '../swarm.mjs';
import { salvageSubagentContent } from '../subagent-salvage.mjs';
import { t } from '../../renderer/i18n/core.mjs';

export function snapshotTranscript(messages) {
  return (Array.isArray(messages) ? messages : []).map((m) => {
    const copy = { ...m };
    if (Array.isArray(m.toolCalls)) copy.toolCalls = m.toolCalls.map((c) => ({ ...(c || {}) }));
    return copy;
  });
}

export function createRunSubagentTurn(runAgentTurn, defaultMaxTurns) {
  return async function runSubagentTurn({
    config,
    systemPrompt = '',
    prompt = '',
    kind = null,
    name = '',
    role = '',
    tools = {},
    toolsSchema = null,
    requiresTools = null,
    forceFirstToolChoice = null,
    signal = null,
    fetchImpl = fetch,
    maxTurns = defaultMaxTurns,
    maxTurnMs,
    maxTurnTokens,
    retryBaseMs = 600,
    onTranscript = null,
    onToken: onTokenHook = null,
    onToolLifecycle = null,
    onUsage = null,
    saveIntervalMs = 200,
    now = Date.now
  } = {}) {
    void maxTurnMs;
    const { needsEvidence, judgeSubagentOutcome, SUBAGENT_TRUNCATED_WARNING } = await import('../workflow.mjs');
    const requires = requiresTools === null || requiresTools === undefined
      ? needsEvidence({ kind, name, role, prompt })
      : !!requiresTools;
    const forceFirst = forceFirstToolChoice === null || forceFirstToolChoice === undefined
      ? requires
      : !!forceFirstToolChoice;
    const startedAt = now();
    const transcript = [
      { role: 'system', content: String(systemPrompt || '') },
      { role: 'user', content: String(prompt || '') }
    ];
    let current = null;
    let currentStartedAt = 0;
    let saveTimer = null;
    let lastFlushAt = 0;

    const flush = (done = false) => {
      if (typeof onTranscript !== 'function') return;
      if (saveTimer) { clearTimeout(saveTimer); saveTimer = null; }
      try { onTranscript(snapshotTranscript(transcript), { done }); } catch { /* 面板落盘失败不影响执行 */ }
      lastFlushAt = now();
    };
    const scheduleFlush = () => {
      if (typeof onTranscript !== 'function' || saveTimer) return;
      const wait = Math.max(0, Number(saveIntervalMs) - (now() - lastFlushAt));
      saveTimer = setTimeout(() => { saveTimer = null; flush(); }, Number.isFinite(wait) ? wait : 200);
      saveTimer?.unref?.();
    };
    const ensureAssistant = () => {
      if (current) return current;
      currentStartedAt = now();
      current = { role: 'assistant', content: '', startedAt: currentStartedAt };
      transcript.push(current);
      return current;
    };
    const closeAssistant = (final = false) => {
      if (!current) return null;
      const entry = current;
      entry.ms = Math.max(0, now() - currentStartedAt);
      entry.final = !!final;
      current = null;
      return entry;
    };

    const onToken = (text) => {
      if (typeof text !== 'string' || !text) return;
      ensureAssistant().content += text;
      if (typeof onTokenHook === 'function') { try { onTokenHook(text); } catch { /* 观测回调失败不影响执行 */ } }
      scheduleFlush();
    };
    const onEvent = (ev) => {
      if (!ev || typeof ev !== 'object') return;
      if (ev.kind === 'reasoning' && typeof ev.text === 'string' && ev.text) {
        const entry = ensureAssistant();
        entry.reasoning = (entry.reasoning || '') + ev.text;
        scheduleFlush();
        return;
      }
      if (ev.kind === 'system' && typeof ev.content === 'string' && ev.content) {
        closeAssistant(false);
        transcript.push({ role: 'system', content: ev.content });
        flush();
        return;
      }
      if (ev.kind === 'tool-start') {
        const entry = ensureAssistant();
        entry.toolCalls = Array.isArray(entry.toolCalls) ? entry.toolCalls : [];
        entry.toolCalls.push({ name: ev.name || 'tool', args: ev.args || '', ...(ev.id ? { id: ev.id } : {}) });
        closeAssistant(false);
        transcript.push({
          role: 'tool',
          name: ev.name || 'tool',
          args: ev.args || '',
          content: '',
          pending: true,
          startedAt: now(),
          ...(ev.id ? { id: ev.id } : {})
        });
        flush();
        return;
      }
      if (ev.kind === 'tool-end') {
        const next = {
          role: 'tool',
          name: ev.name || 'tool',
          content: '',
          ms: ev.ms,
          ok: ev.ok !== false,
          pending: false,
          ...(ev.cancelled ? { cancelled: true } : {}),
          ...(ev.id ? { id: ev.id } : {})
        };
        let idx = -1;
        for (let i = transcript.length - 1; i >= 0; i -= 1) {
          const m = transcript[i];
          if (m?.role !== 'tool' || !m.pending) continue;
          if (ev.id && m.id) { if (m.id === ev.id) { idx = i; break; } continue; }
          if (m.name === next.name) { idx = i; break; }
        }
        if (idx >= 0) {
          const prev = transcript[idx];
          transcript[idx] = { ...prev, ...next, args: prev.args, startedAt: prev.startedAt };
        } else {
          transcript.push(next);
        }
        scheduleFlush();
      }
    };

    let out = null;
    let thrown = null;
    try {
      out = await runAgentTurn({
        config,
        messages: [{ role: 'user', content: String(prompt || '') }],
        systemPrompt: String(systemPrompt || ''),
        tools,
        toolsSchema,
        forceFirstToolChoice: forceFirst,
        onToken,
        onEvent,
        onToolLifecycle,
        onUsage,
        signal,
        fetchImpl,
        maxTurns,
        noLimits: true,
        retryBaseMs,
        ...(maxTurnTokens != null ? { maxTurnTokens } : {})
      });
    } catch (e) {
      thrown = e;
    }

    const finalEntry = closeAssistant(true);
    const rawAnswer = String(out?.answer ?? '');
    const answer = (rawAnswer.trim() === '(空回复)' ? '' : rawAnswer).trim();
    if (!out?.error && answer) {
      if (finalEntry) finalEntry.content = answer;
      else transcript.push({ role: 'assistant', content: answer, final: true, ms: null });
    }
    const toolEntries = transcript.filter((m) => m.role === 'tool');
    for (const m of toolEntries) {
      if (m.pending) { m.pending = false; m.ok = false; m.cancelled = true; }
    }
    const trace = Array.isArray(out?.trace) ? out.trace : [];
    let cursor = 0;
    for (const tr of trace) {
      let idx = -1;
      for (let i = cursor; i < toolEntries.length; i += 1) {
        if (toolEntries[i].name === tr?.tool) { idx = i; break; }
      }
      if (idx < 0 && cursor < toolEntries.length) idx = cursor;
      if (idx < 0) continue;
      let text = '';
      try { text = JSON.stringify(tr?.result ?? null); } catch { text = ''; }
      toolEntries[idx].content = String(text ?? '').slice(0, 16000);
      cursor = idx + 1;
    }

    const toolCount = trace.length;
    const finishReason = out?.finishReason || null;
    const truncated = finishReason === 'length';
    const warnings = [];
    for (const w of Array.isArray(out?.warnings) ? out.warnings : []) warnings.push(String(w));
    if (truncated) warnings.push(SUBAGENT_TRUNCATED_WARNING);
    let error = out?.error || null;
    const aborted = !!out?.cancelled || !!out?.interrupted || (!!signal?.aborted && !out?.error);
    if (!error && aborted) error = t('子代理被中断');
    if (!error) {
      const judged = judgeSubagentOutcome({ kind, content: answer, toolCount, toolCountKnown: true, truncated, requiresTools: requires });
      if (!judged.ok) error = judged.error;
      else if (!answer) error = t('子代理没有返回内容');
    }
    let salvaged = false;
    let salvageReason = null;
    let content = answer;
    if (error && (!answer || aborted)) {
      content = salvageSubagentContent({
        transcript,
        toolCount,
        reason: aborted ? 'aborted' : 'empty',
        partialContent: answer,
        error,
      });
      salvaged = true;
      salvageReason = aborted ? 'aborted' : 'empty';
    }
    const emptyReply = !!out?.emptyReply;
    const errorCode = error
      ? (aborted
        ? 'INTERRUPTED'
        : (emptyReply
          ? 'EMPTY_CONTENT'
          : deriveNodeErrorCode({
            errorText: out?.error || '',
            content: answer,
            toolCount,
            toolCountKnown: true,
            truncated,
            requiresTools: requires,
          })))
      : null;
    if (salvaged && content) {
      transcript.push({ role: 'assistant', content, final: true, ms: null, salvaged: true, salvageReason });
    }

    flush(true);
    if (thrown) throw thrown;
    return {
      content,
      ...(error ? { error } : {}),
      ...(errorCode ? { errorCode } : {}),
      ...(salvaged ? { salvaged: true, salvageReason } : {}),
      toolCount,
      truncated,
      warnings,
      finishReason,
      ...(Number.isFinite(out?.roundsUsed) ? { roundsUsed: out.roundsUsed } : {}),
      ...(out?.budgetStop ? { budgetStop: out.budgetStop } : {}),
      transcript: snapshotTranscript(transcript),
      ...(out?.reasoning ? { reasoning: out.reasoning } : {}),
      ...(out?.usageTotal ? { usageTotal: out.usageTotal } : {}),
      ...(out?.usage ? { usage: out.usage } : {}),
      ms: now() - startedAt
    };
  };
}
