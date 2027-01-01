import path from 'node:path';
import { mkdir, writeFile } from 'node:fs/promises';
import { resolveTurnTarget } from '../../model-config.mjs';
import { gpuLine } from '../../gpu-info.mjs';

/** 0.34.5：每回合注入的「今天 + 运行环境」。只到天，同一天内文本不变（前缀缓存友好）。 */
export function runtimeEnvNote(now = new Date(), platform = process.platform, gpu = undefined) {
  const pad = (n) => String(n).padStart(2, '0');
  const date = `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`;
  const week = '日一二三四五六'[now.getDay()];
  const osName = platform === 'win32' ? 'Windows' : platform === 'darwin' ? 'macOS' : 'Linux';
  const shell = platform === 'win32' ? 'run_command 在 Git Bash 里执行（bash 语法；路径写 D:/x 或 /d/x）' : 'run_command 在 bash/sh 里执行';
  const base = `【运行环境】今天是 ${date}（星期${week}，本机时间）。系统：${osName}；${shell}。`;
  return gpu === undefined ? base : `${base}\n${gpuLine(gpu)}`;
}

/**
 * 运行期模型解析器：每次（工作流的一步 / 主 agent 的一次模型请求）开始时重读配置 + 会话模型选择。
 */
export function createLiveModelResolver({ store, sessionsStore, sessionId = null, initial = null }) {
  let last = initial && initial.provider && initial.model ? { provider: initial.provider, model: initial.model } : null;
  const resolve = async () => {
    let cfg = null;
    try { cfg = await store.loadConfig(); } catch { /* 配置读失败：按上一次目标继续 */ }
    let mc = null;
    if (sessionId) {
      try { mc = await sessionsStore.getModelConfig(sessionId); } catch { /* 无会话/读失败：用全局默认 */ }
    }
    const r = cfg ? resolveTurnTarget({ cfg, modelConfig: mc }) : { provider: null, model: '', reason: 'no-provider' };
    const ok = !!(r.provider && r.model);
    if (ok) last = { provider: r.provider, model: r.model };
    const effort = String((mc && mc.effort) || cfg?.thinkingEffort || '').trim();
    return {
      cfg,
      provider: ok ? r.provider : (last?.provider || null),
      model: ok ? r.model : (last?.model || ''),
      effort,
      fellBack: !ok,
      reason: r.reason || (ok ? null : 'no-provider')
    };
  };
  return { resolve, current: () => last };
}

/** 读取当前运行中的会话快照（供渲染层重连轮询）。 */
export function readAgentRunState(run, cursor) {
  if (!run) return null;
  const { runId, seq } = run.snapshot;
  const stopping = run.signal.aborted;
  if (cursor?.runId === runId && cursor.seq === seq) {
    return { unchanged: true, runId, seq, stopping };
  }
  return structuredClone({ ...run.snapshot, stopping });
}

/** 工具调用级落库回调（主回合与工作流子代理共用）。 */
export function createToolLifecycleHandler(sessions, sessionId, { workflow = false, runId = null, stepId = null } = {}) {
  if (!sessionId) return null;
  return (ev) => {
    if (!ev) return;
    const base = { callId: ev.id ?? null, name: ev.name ?? '', args: ev.args ?? '' };
    if (workflow) {
      if (ev.phase === 'start') {
        void sessions.appendWorkflowToolStart(sessionId, { runId, stepId, tool: base })
          .catch(() => { /* 落库失败不阻断子代理执行 */ });
      } else if (ev.phase === 'end') {
        void sessions.appendWorkflowToolEnd(sessionId, {
          runId,
          stepId,
          tool: {
            ...base,
            status: ev.status === 'ok' ? 'ok' : 'fail',
            result: ev.result === undefined ? null : ev.result,
            error: ev.error ?? null,
            ms: ev.ms ?? null
          }
        }).catch(() => { /* 落库失败不阻断子代理执行 */ });
      }
      return;
    }
    if (ev.phase === 'start') {
      void sessions.appendToolStart(sessionId, { ...base, thought: ev.thought, say: ev.say, round: ev.round })
        .catch(() => { /* 落库失败不阻断对话 */ });
    } else if (ev.phase === 'end') {
      void sessions.appendToolEnd(sessionId, {
        ...base,
        status: ev.status === 'ok' ? 'ok' : 'fail',
        result: ev.result === undefined ? null : ev.result,
        error: ev.error ?? null,
        ms: ev.ms ?? null
      }).catch(() => { /* 落库失败不阻断对话 */ });
    }
  };
}

/** 构造子代理正常返回载体（含 salvage / 诊断字段透传）。 */
export function formatSubagentResult(result, { toolCount, truncated, warnings }) {
  const content = result.content || result.partialContent || '';
  const passthrough = {
    ...(result.errorCode ? { errorCode: result.errorCode } : {}),
    ...(result.salvaged ? { salvaged: true, salvageReason: result.salvageReason || null } : {}),
    ...(Array.isArray(result.transcript) ? { transcript: result.transcript } : {}),
    ...(result.finishReason != null ? { finishReason: result.finishReason } : {}),
    ...(Number.isFinite(result.roundsUsed) ? { roundsUsed: result.roundsUsed } : {})
  };
  if (result.error) {
    return { error: result.error, ...(content ? { content } : {}), ...passthrough, toolCount, truncated, warnings };
  }
  return { content, ...passthrough, toolCount, truncated, warnings };
}

/** 子代理 catch 分支的确定性 salvage 兜底（不能交白卷）。 */
export function formatSubagentCatchResult({ err, ctl, salvage, transcript, toolCount, truncated, warnings, t }) {
  const aborted = err?.name === 'AbortError' || ctl.signal.aborted;
  const error = aborted ? t('子代理被中断') : (err?.message || t('子代理调用失败'));
  const content = salvage
    ? salvage({ transcript, toolCount, reason: aborted ? 'aborted' : 'empty', error })
    : t('【未完成·{state}】\n原因：{error}。\n已调用工具：{count} 次。\n交付状态：未完成，下游报告必须在 ## Not covered 点名本步。', {
      state: aborted ? t('已中断') : t('无最终结论'),
      error,
      count: toolCount
    });
  const nextTranscript = content
    ? [
      ...transcript,
      { role: 'assistant', content, final: true, ms: null, salvaged: true, salvageReason: aborted ? 'aborted' : 'empty' }
    ]
    : transcript;
  return {
    transcript: nextTranscript,
    result: {
      error,
      ...(content ? { content } : {}),
      errorCode: aborted ? 'INTERRUPTED' : 'STEP_FAIL',
      ...(content ? { salvaged: true, salvageReason: aborted ? 'aborted' : 'empty' } : {}),
      transcript: nextTranscript,
      toolCount,
      truncated,
      warnings
    }
  };
}

/** 保存网页点选元素的整页缩略图与局部元素 PNG 附件。 */
export async function saveBrowserPickImages({ full, shot, getDataRoot }) {
  const size = full.getSize();
  const fullImg = size.width > 1600 ? full.resize({ width: 1600, quality: 'best' }) : full;
  const image = 'data:image/png;base64,' + fullImg.toPNG().toString('base64');
  const png = shot.toPNG();
  const dir = path.join(getDataRoot(), 'attachments');
  await mkdir(dir, { recursive: true });
  const shotName = 'comment-element-' + Date.now() + '.png';
  const shotPath = path.join(dir, shotName);
  await writeFile(shotPath, png);
  return { image, shotPath, shotName, shotSize: png.length };
}

/** 计算网页点选元素的截图裁剪区域（带 8px 边距）。 */
export function computePickCaptureRect(picked, pad = 8) {
  const x = Math.max(0, Math.floor(picked.rect.x - pad));
  const y = Math.max(0, Math.floor(picked.rect.y - pad));
  const width = Math.max(1, Math.min(Math.ceil(picked.rect.width + pad * 2), Math.max(1, picked.viewport.width - x)));
  const height = Math.max(1, Math.min(Math.ceil(picked.rect.height + pad * 2), Math.max(1, picked.viewport.height - y)));
  return { x, y, width, height };
}

/** 判断用户是否在本会话历史中亲口定过 L1/L2/L3 档位。 */
export function hasUserStatedTier(messages, sessionTierAnswered) {
  return sessionTierAnswered || (messages || []).some(
    (m) => m?.role === 'user' && /(^|[^A-Za-z0-9])L\s*[123](?![0-9])/i.test(typeof m.content === 'string' ? m.content : JSON.stringify(m.content ?? ''))
  );
}
