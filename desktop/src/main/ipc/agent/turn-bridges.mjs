import path from 'node:path';
import { listJournals, pickResumableRun } from '../../workflow-journal.mjs';
import { writeStepTranscript, readStepTranscript, pruneRuns, trimTranscriptMessages } from '../../transcripts.mjs';

/** 会话运行态控制（Steer / 中止 / 强停）。 */
export function createSessionTurnControls({
  state,
  liveRuns,
  askUsers,
  heldBackground,
  backgroundBatch,
  claimedRuns,
  durableRuns,
  scheduleDurablePump,
  t
}) {
  function steerSessionTurn(sessionId = null, text = '') {
    const sid = typeof sessionId === 'string' ? sessionId.trim() : '';
    const steerText = String(text ?? '').trim();
    if (!steerText) return { ok: false, error: t('Steer 内容为空') };
    if (!sid || (!state.activeChats.has(sid) && !liveRuns.has(sid))) {
      return { ok: false, error: t('当前没有运行中的回合，无法 Steer'), code: 'NOT_RUNNING' };
    }
    const list = state.steerBuffers.get(sid) || [];
    list.push(steerText);
    state.steerBuffers.set(sid, list);
    return { ok: true, queued: list.length };
  }

  function abortSessionActiveTurn(sid, { holdBackground = true } = {}) {
    if (holdBackground) heldBackground.add(sid);
    backgroundBatch.delete(sid);
    askUsers.cancelSession(sid);
    const active = liveRuns.get(sid) || state.activeChats.get(sid);
    let aborted = false;
    if (active && !active.signal?.aborted) { active.abort(); aborted = true; }
    state.activeChats.delete(sid);
    state.steerBuffers.delete(sid);
    return { aborted, hadActive: Boolean(active) };
  }

  async function stopSessionTurn(sessionId = null, reason = '') {
    const sid = typeof sessionId === 'string' ? sessionId.trim() : '';
    if (!sid) return { ok: false, error: '缺少 sessionId' };
    const claimedForSession = [...claimedRuns.entries()].filter(([, entry]) => entry?.sessionId === sid);
    const hasLive = liveRuns.has(sid) || state.activeChats.has(sid) || claimedForSession.length > 0;
    if (!hasLive) {
      return { ok: false, error: '目标会话当前未在运行，无需强停', code: 'NOT_RUNNING' };
    }
    const { aborted } = abortSessionActiveTurn(sid, { holdBackground: false });
    let abortedClaimed = false;
    for (const [runId, entry] of claimedForSession) {
      if (entry?.controller && !entry.controller.signal?.aborted) {
        entry.controller.abort();
        abortedClaimed = true;
      }
      if (durableRuns) await durableRuns.cancel(runId).catch(() => null);
    }
    scheduleDurablePump();
    const cleanReason = typeof reason === 'string' ? reason.trim().slice(0, 300) : '';
    return { ok: true, sessionId: sid, stopped: aborted || abortedClaimed || hasLive, ...(cleanReason ? { reason: cleanReason } : {}) };
  }

  return { steerSessionTurn, abortSessionActiveTurn, stopSessionTurn };
}

/** 工作流控制台 IPC 处理器（暂停/继续/停止/改配置 + 读子代理 transcript）。 */
export function createWorkflowIpcHandlers({ state, workflowRunsDir, t }) {
  function handleWorkflowControl(_e, sessionId, payload = {}) {
    const wf = sessionId ? state.workflowControls.get(sessionId) : null;
    if (!wf) return { error: t('当前会话没有正在运行的工作流') };
    const action = payload?.action;
    if (action === 'pause') wf.paused = true;
    else if (action === 'resume') wf.paused = false;
    else if (action === 'stop') wf.aborted = true;
    else if (action === 'config') {
      if (payload.maxConcurrency != null) wf.maxConcurrency = Math.max(1, Math.min(14, Number(payload.maxConcurrency) || wf.maxConcurrency));
      if (payload.providerId !== undefined) wf.providerId = payload.providerId || null;
      if (payload.model !== undefined) wf.model = payload.model || null;
    } else return { error: t('未知操作：{action}', { action }) };
    return { ok: true, paused: wf.paused, maxConcurrency: wf.maxConcurrency, providerId: wf.providerId, model: wf.model };
  }

  async function handleWorkflowStep(_e, sessionId, stepId) {
    const bag = sessionId ? state.workflowTranscripts.get(sessionId) : null;
    const step = (bag && bag[stepId]) || null;
    if (!step) {
      try {
        const fromDisk = await readStepTranscript(workflowRunsDir(), stepId, {});
        if (!fromDisk) return null;
        return { ...fromDisk, fromDisk: true, done: true, ms: fromDisk.ms || 0 };
      } catch { return null; }
    }
    return { ...step, ms: step.done ? step.ms : Date.now() - (step.startedAt || Date.now()) };
  }

  return { handleWorkflowControl, handleWorkflowStep };
}

/** 子代理 transcript 内存快照 + 1.5s 节流落盘管理器。 */
export function createSubagentTranscriptManager({ state, sessionId, runId, id, name, role, stepStartedAt, workflowRunsDir }) {
  let diskTimer = null;
  let diskPending = false;

  const snapshotMessages = (transcript) => transcript.map((m) => ({
    ...m,
    ...(Array.isArray(m.toolCalls) ? { toolCalls: m.toolCalls.map((c) => ({ ...c })) } : {})
  }));

  const persistTranscript = (force = false) => {
    if (!runId || !sessionId) return;
    const write = async () => {
      diskPending = false;
      try {
        const entry = (state.workflowTranscripts.get(sessionId) || {})[id];
        if (!entry) return;
        await writeStepTranscript(workflowRunsDir(), runId, id, {
          ...entry,
          messages: trimTranscriptMessages(entry.messages),
          persistedAt: Date.now()
        });
      } catch { /* 落盘失败不影响执行 */ }
    };
    if (force) {
      if (diskTimer) { clearTimeout(diskTimer); diskTimer = null; }
      void write();
      return;
    }
    if (diskPending) return;
    diskPending = true;
    diskTimer = setTimeout(() => { diskTimer = null; void write(); }, 1500);
  };

  const save = ({ transcript, toolCount, truncated, warnings, done = false }) => {
    try {
      if (!sessionId || !transcript.length) return;
      const bag = state.workflowTranscripts.get(sessionId) || {};
      bag[id] = {
        stepId: id,
        name: name || id,
        role: role || '',
        startedAt: stepStartedAt,
        ms: Date.now() - stepStartedAt,
        toolCount: toolCount || transcript.filter((x) => x.role === 'tool').length,
        truncated,
        warnings,
        messages: snapshotMessages(transcript),
        done: !!done
      };
      state.workflowTranscripts.set(sessionId, bag);
      persistTranscript(!!done);
    } catch { /* 忽略 */ }
  };

  const finalize = ({ transcript, toolCount, truncated, warnings, mayContinue }) => {
    try {
      if (sessionId && transcript.length) {
        const bag = state.workflowTranscripts.get(sessionId) || {};
        const prev = bag[id] || {};
        bag[id] = {
          ...prev,
          stepId: id,
          name: name || id,
          role: role || '',
          startedAt: stepStartedAt,
          ms: Date.now() - stepStartedAt,
          toolCount,
          truncated,
          warnings,
          messages: snapshotMessages(transcript),
          done: !mayContinue
        };
        state.workflowTranscripts.set(sessionId, bag);
      }
    } catch { /* 上下文记录失败不影响执行 */ }
  };

  return { save, finalize };
}

/** 后台子代理脱离当前回合执行（支持 steer 中断重开 + 跨轮共用 worktree）。 */
export async function launchBackgroundSubagent({
  description,
  prompt,
  type,
  isolation,
  browserIsolation,
  ctx,
  bgTasks,
  state,
  sessionId,
  turnProjectPath,
  engineUrl,
  runSpawn,
  nextSeqHint
}) {
  let ac = new AbortController();
  let pendingSteer = null;
  let stopped = false;
  const reg = bgTasks.start({
    sessionId,
    kind: 'agent',
    title: description,
    detail: String(prompt).slice(0, 400),
    stop: () => { stopped = true; pendingSteer = null; ac.abort(); },
    steer: (msg) => {
      const steerText = String(msg || '').trim();
      if (steerText) pendingSteer = pendingSteer ? `${pendingSteer}\n${steerText}` : steerText;
      if (pendingSteer) ac.abort();
    }
  });
  if (reg.error) return { description, type, error: reg.error };
  let agentIdOut = '';
  let resolveStarted = null;
  const started = new Promise((resolve) => { resolveStarted = resolve; });
  let sharedWt;
  if (isolation === 'worktree' && turnProjectPath) {
    const { createAgentWorktree } = await import(engineUrl('desktop/src/main/worktree.mjs'));
    sharedWt = await createAgentWorktree({ projectPath: turnProjectPath, id: `${Date.now().toString(36)}-${nextSeqHint}` });
  }
  if (sharedWt && sharedWt.ok === false) {
    try { resolveStarted?.(); } catch { /* 忽略 */ }
    bgTasks.finish(reg.id, { status: 'failed', error: String(sharedWt.error) });
    await started;
    return { description, type, error: sharedWt.error };
  }
  const runRound = async (roundPrompt) => {
    ac = new AbortController();
    let roundOut = null;
    try {
      roundOut = await runSpawn(
        { description, prompt: roundPrompt, type, isolation, browserIsolation },
        { ...ctx, signal: ac.signal },
        {
          detached: true,
          idOverride: agentIdOut || null,
          mayContinue: true,
          wt: sharedWt,
          finalizeWorktree: false,
          onStart: (agentId) => {
            if (!agentIdOut) agentIdOut = agentId;
            bgTasks.patch(reg.id, { agentId });
            try { resolveStarted?.(); } catch { /* 忽略 */ }
          }
        }
      );
    } catch (e) {
      roundOut = { error: String(e?.message || e) };
    }
    return roundOut;
  };
  void (async () => {
    let currentPrompt = prompt;
    let lastOut = null;
    let lastError = '';
    try {
      for (;;) {
        const roundOut = await runRound(currentPrompt);
        lastOut = roundOut;
        if (pendingSteer && !stopped) {
          const taskHint = String(prompt || '').replace(/\s+/g, ' ').slice(0, 1200);
          const digest = String(lastOut?.report || '').trim().slice(0, 4000);
          currentPrompt = `【中途改方向】你上一轮被中断了。\n原任务：${taskHint}\n`
            + (digest ? `上一轮中断前的进度摘要：\n${digest}\n` : '')
            + `新的指示（按这个来）：${pendingSteer}`;
          pendingSteer = null;
          continue;
        }
        if (roundOut?.error && !ac.signal.aborted) lastError = String(roundOut.error);
        break;
      }
    } catch (e) {
      lastError = String(e?.message || e);
    }
    try { resolveStarted?.(); } catch { /* 忽略 */ }
    let wtLine = '';
    if (sharedWt && sharedWt.ok) {
      try {
        const { finishAgentWorktree, worktreeSummary } = await import(engineUrl('desktop/src/main/worktree.mjs'));
        const fin = await finishAgentWorktree(sharedWt, { message: `fc-agent: ${description}` });
        wtLine = `\n\n${worktreeSummary(fin)}`;
      } catch (e) {
        wtLine = `\n\nworktree 收尾失败：${String(e?.message || e)}`;
      }
    }
    try {
      const bag = state.workflowTranscripts.get(sessionId) || {};
      if (agentIdOut && bag[agentIdOut]) {
        state.workflowTranscripts.set(sessionId, { ...bag, [agentIdOut]: { ...bag[agentIdOut], done: true } });
      }
    } catch { /* 标记 done 失败不影响任务收尾 */ }
    bgTasks.finish(reg.id, {
      status: stopped ? 'stopped' : lastError ? 'failed' : 'done',
      result: `${String(lastOut?.report || '')}${wtLine}`,
      error: lastError
    });
  })();
  await started;
  return {
    agentId: agentIdOut,
    taskId: reg.id,
    description,
    type,
    background: true,
    status: 'running',
    note: `子代理已在后台运行（任务 ${reg.id}）。不要等它、不要轮询：它做完系统会自动把报告送给你。现在继续你手头的事；没有别的要做就直接结束本轮，简短告诉用户后台在跑什么（用户可以接着和你聊别的）。`
  };
}

/** 运行工作流（控制台 + journal 续跑 + per-step 动态模型解析 + 跨家族复核）。 */
export async function executeAgentWorkflow({
  args,
  engineUrl,
  state,
  sessionId,
  store,
  cfg,
  prov,
  model,
  liveModels,
  turnProjectPath,
  getDataRoot,
  workflowRunsDir,
  gateTools,
  callSubagent,
  resolveWorkflowStepModel,
  computeCrossFamilyWarnings,
  sendEvent,
  t
}) {
  const { runWorkflow } = await import(engineUrl('desktop/src/main/workflow.mjs'));
  const isScriptMode = args && typeof args === 'object' && args.script != null;
  const isDagScript = isScriptMode && args.dag != null;
  const ctl = {
    paused: false,
    aborted: false,
    maxConcurrency: Number(args?.concurrency) > 0 ? Math.min(14, Number(args.concurrency)) : (isDagScript ? 10 : isScriptMode ? 10 : 14),
    providerId: null,
    model: null
  };
  if (sessionId) state.workflowTranscripts.set(sessionId, {});
  if (sessionId) state.workflowControls.set(sessionId, ctl);
  const controlOverride = (providersNow) => {
    if (!ctl.model) return null;
    const p = (providersNow || []).find((x) => x.id === ctl.providerId && x.enabled !== false && x.baseUrl && x.apiKey && store.modelIdsOf(x).includes(ctl.model));
    return p ? { baseUrl: p.baseUrl, apiKey: p.apiKey, model: ctl.model, providerId: p.id } : null;
  };
  const turnFallback = () => ({ baseUrl: prov.baseUrl, apiKey: prov.apiKey, model, providerId: prov.id });
  const stepWarnings = [];
  let finalCfg = cfg;
  let finalProv = prov;
  const runGate = async (tool, gateArgs) => {
    const fn = gateTools[tool];
    if (typeof fn !== 'function') return { error: t('不支持的程序闸工具：{tool}', { tool }) };
    const argsWithDir = { ...(gateArgs || {}) };
    if (!argsWithDir.dir) argsWithDir.dir = turnProjectPath;
    return fn(argsWithDir);
  };
  try {
    const workflowJournalDir = path.join(getDataRoot(), 'workflow-runs');
    let resumeFrom;
    try {
      const journals = await listJournals({ dir: workflowJournalDir });
      resumeFrom = pickResumableRun(journals, String(args?.goal || ''));
    } catch (e) {
      console.warn('[workflow] journal 目录不可读，按新运行处理：' + (e?.message || e));
    }
    const r = await runWorkflow({
      ...args,
      ...(resumeFrom ? { resumeFrom, journalDir: workflowJournalDir } : { journalDir: workflowJournalDir }),
      control: ctl,
      projectPath: turnProjectPath,
      runGate,
      callStep: async (ctx) => {
        const live = await liveModels.resolve();
        const providersNow = Array.isArray(live.cfg?.providers) ? live.cfg.providers : (cfg.providers || []);
        if (live.cfg) finalCfg = live.cfg;
        if (live.provider) finalProv = live.provider;
        let fallback;
        if (live.provider && live.model) {
          fallback = { baseUrl: live.provider.baseUrl, apiKey: live.provider.apiKey, model: live.model, providerId: live.provider.id };
        } else {
          fallback = controlOverride(providersNow) || turnFallback();
          stepWarnings.push(t('步骤 {label} 使用了回退模型：{reason}，沿用 {model}', {
            label: String(ctx?.id || '?'),
            reason: live.reason === 'no-model' ? t('最新配置里该供应商没有可用模型') : t('最新配置里没有可用的供应商'),
            model: fallback.model || '—'
          }));
        }
        const resolved = resolveWorkflowStepModel({
          step: { id: ctx?.id, providerId: ctx?.providerId, model: ctx?.model },
          providers: providersNow,
          fallback: controlOverride(providersNow) || fallback
        });
        if (resolved.warning) stepWarnings.push(resolved.warning);
        const used = resolved.override || fallback;
        const stepOut = await callSubagent(ctx, used);
        return stepOut && typeof stepOut === 'object'
          ? { ...stepOut, providerId: used.providerId || null, model: used.model || null }
          : stepOut;
      },
      onUpdate: (snap) => { if (sessionId) sendEvent(snap); }
    });
    if (r && !r.error) {
      const warnings = [
        ...stepWarnings,
        ...computeCrossFamilyWarnings({
          results: r.results || [],
          providers: finalCfg.providers || [],
          fallbackProvider: finalProv
        })
      ];
      if (warnings.length) r.warnings = [...(r.warnings || []), ...warnings];
    }
    return r;
  } finally {
    if (sessionId && state.workflowControls.get(sessionId) === ctl) state.workflowControls.delete(sessionId);
    pruneRuns(workflowRunsDir(), 5).catch(() => {});
  }
}

/** 构造人工核对后恢复长任务的提示词。 */
export function buildDurableResumePrompt(previous) {
  const steps = previous.steps?.length ? previous.steps : [previous.checkpoint].filter(Boolean);
  const lines = steps.slice(-12).map((step) => [step.tool, step.path, step.phase].filter(Boolean).join(' · ')).join('\n');
  const marker = previous.omittedSteps || steps.length > 12 ? '\n更多步骤见任务详情和会话记录。' : '';
  const preamble = '继续已人工核对的任务。先用会话历史和当前文件状态核对进度，再执行未完成的步骤。避免重复有副作用的操作。\n原任务：';
  const evidence = lines ? '\n已有工具记录：\n' + lines + marker : '';
  const room = 10000 - preamble.length - previous.prompt.length;
  return room >= 0 ? preamble + previous.prompt + evidence.slice(0, room) : previous.prompt;
}

/** 持久任务收尾落盘（含一次重试、needs-review 通知与总控回调）。 */
export async function finishDurableRun({ durableRuns, sessions, sendToWin, orchestrator, row, status, error, answerOut }) {
  if (status === 'pending') return;
  const finishPayload = {
    attempt: row.attempts,
    status,
    ...((error || answerOut) ? { result: { ...(error ? { error: String(error).slice(0, 800) } : {}), ...(answerOut ? { answer: answerOut } : {}) } } : {})
  };
  let finished = null;
  for (let tryNo = 0; tryNo < 2; tryNo += 1) {
    try {
      finished = await durableRuns.finish(row.id, finishPayload);
      break;
    } catch (finishErr) {
      if (tryNo === 0) await new Promise((r) => setTimeout(r, 200));
      else console.warn('[durable-runs] finish failed after retry:', row.id, finishErr?.message || finishErr);
    }
  }
  if (finished?.status === 'needs-review') {
    try {
      await sessions.appendNotice(row.sessionId, row.kind === 'listener'
        ? `监听器事件没能处理完：${error || '请检查会话记录'}。\n${String(row.prompt || '').slice(0, 300)}`
        : `持久任务 ${row.id} 待核对：${error || '请检查会话记录'}。使用 /long list 查看。`, row.kind === 'listener' ? 'listener' : 'wakeup');
      sendToWin('finalcheck:wakeup-due', { sessionId: row.sessionId, id: row.id });
    } catch { /* 任务状态以队列记录为准 */ }
  }
  try { await orchestrator?.onDurableFinished?.(row, status, error, finished); } catch { /* 总控记账失败不影响持久任务 */ }
}
