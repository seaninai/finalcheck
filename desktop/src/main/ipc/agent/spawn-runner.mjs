// 轻量子代理（spawn_agent）执行器（从 ../ipc-agent.mjs 拆出）
import { launchBackgroundSubagent } from './turn-bridges.mjs';
import { spawnAgentStepId } from '../../../renderer/lib/spawn-agent.mjs';

export const SPAWN_REPORT_MAX = 12000; // 报告进主 agent 上下文后会一直留着（0.25 起跨轮完整保留），必须有上限
export const SPAWN_READONLY_TOOLS = ['read_file', 'grep_code', 'glob_files', 'list_dir', 'web_fetch', 'web_search', 'run_command', 'read_playbook', 'list_playbooks', 'view_image', 'capture_screenshot', 'review_diff', 'audit_project', 'download_gate', 'get_report'];

export function spawnSystemPrompt(type, { browserSpawnNote = '浏览器模式已经定好，不用问用户、不要传 mode。' } = {}) {
  const common = '主 agent 派你去做一件事；你从空白上下文开始，看不到之前的对话，任务里写的就是全部信息。第一条回复必须是工具调用（不要先说「我将…」）。';
  const report = '做完只交回一份简洁报告：结论在前，然后是证据（文件:行 / 命令输出摘要），最后写没查到或没把握的部分。报告控制在 1500 字以内；不要复述任务、不要寒暄，主 agent 只看得到这份报告。';
  if (type === 'verify') return `你是 FinalCheck 子代理（独立复核）。${common}任务里给的是别人得出的结论和证据：不要相信它的推理，自己重新取证核实。逐条给出 confirmed / rejected / uncertain，并附你自己的证据（文件:行 / 命令输出）。不要修改任何文件。\n\n${report}`;
  if (type === 'browser') return `你是 FinalCheck 子代理（浏览器测试）。${common}你有自己独立的浏览器标签页（和其他子代理并行、互不干扰；标签显示在用户右栏里）。${browserSpawnNote}用 browser_navigate 打开页面（默认就返回页面结构和 ref），按 ref 用 browser_click / browser_type 操作，browser_console 查报错，需要看像素时 browser_screenshot。只测分给你的那部分；每个结论都要有证据（页面上实际看到的文字 / 控制台报错 / 截图），没测到的明确写没测到。不要修改项目文件，不要调用 browser_close（标签留给用户检查）。\n\n${report}报告按「功能点：通过 / 失败 / 没测到」逐条列，失败的写复现步骤和看到的现象。`;
  if (type === 'general') return `你是 FinalCheck 子代理（可改文件）。${common}需要证据就自己去跑；改文件前先 read_file，改完自己验证（跑测试 / 语法检查）。\n\n${report}报告里写清改了哪些文件、怎么验证的。`;
  return `你是 FinalCheck 子代理（只读调查）。${common}用工具取证（read_file / grep_code / 只读命令），不要修改任何文件。\n\n${report}`;
}

export function createSpawnRunner({
  browserTools,
  readonlyTools = SPAWN_READONLY_TOOLS,
  browserSpawnNote,
  releaseBrowserAgent,
  bgTasks,
  state,
  sessionId,
  turnProjectPath,
  engineUrl,
  chatAbort,
  sendEvent,
  callSubagent,
  loadDesktopTools,
  t
}) {
  let spawnSeq = 0;

  const runSpawn = async (
    { description, prompt, type, isolation = null, browserIsolation = 'shared' },
    ctx = {},
    { detached = false, onStart = null, idOverride = null, mayContinue = false, wt: wtIn = undefined, finalizeWorktree = true } = {}
  ) => {
    spawnSeq++;
    const id = idOverride || spawnAgentStepId(ctx.callId, spawnSeq); // 界面按同一规则推出 id，点「打开子代理过程」直接对上
    const t0 = Date.now();
    try { onStart?.(id); } catch { /* 忽略 */ }
    // 后台子代理在回合结束后才收尾：那时回合事件流已经关了，不再往里推事件
    const turnAlive = () => !detached || state.activeChats.get(sessionId) === chatAbort;
    // 0.33.1 worktree 隔离：先建好 worktree，失败就直接告诉模型（不悄悄退回主工作区去改）
    // 0.40.8：调用方可以传入已建好的 wt（后台子代理跨 steer 轮次共用同一个 worktree，不重建）。
    let wt = null;
    if (wtIn !== undefined) {
      wt = wtIn;
      if (wt && wt.ok === false) return { agentId: id, description, type, error: wt.error };
    } else if (isolation === 'worktree') {
      const { createAgentWorktree } = await import(engineUrl('desktop/src/main/worktree.mjs'));
      wt = await createAgentWorktree({ projectPath: turnProjectPath, id: `${Date.now().toString(36)}-${spawnSeq}` });
      if (!wt.ok) return { agentId: id, description, type, error: wt.error };
    }
    sendEvent({ kind: 'subagent-start', id, name: description, type, callId: ctx.callId || null, ...(wt ? { worktree: wt.branch } : {}) });
    const wtNote = wt
      ? `\n\n【隔离工作区】你在独立的 git worktree 里工作：${wt.projectDir}（分支 ${wt.branch}）。所有读写和命令都在这里进行（相对路径就是相对它），不要碰原项目目录 ${turnProjectPath}。改完不用自己提交，结束后会自动提交到该分支。`
      : '';
    const r = await callSubagent({
      id,
      name: description,
      role: type === 'verify' ? t('独立复核') : type === 'general' ? t('子代理') : type === 'browser' ? t('浏览器测试') : t('只读调查'),
      prompt,
      runId: `spawn-${chatAbort.snapshot.runId}`,
      signal: ctx.signal || null,
      detached,
      mayContinue,
      spawn: {
        systemPrompt: spawnSystemPrompt(type, { browserSpawnNote }) + wtNote,
        toolNames: type === 'general' ? null : type === 'browser' ? browserTools : readonlyTools,
        requireTools: true,
        ...(type === 'browser' ? { browserAgent: { agent: id, isolate: browserIsolation === 'isolated' }, schemaPool: 'agent' } : {}),
        ...(wt ? { projectPath: wt.projectDir } : {})
      }
    });
    if (type === 'browser') {
      if (releaseBrowserAgent) await releaseBrowserAgent(id);
      else {
        try { (await loadDesktopTools())?.browserUse?.releaseAgent?.(sessionId, id); } catch { /* 纯 Node */ }
      }
    }
    let worktree = null;
    if (wt && finalizeWorktree) {
      try {
        const { finishAgentWorktree, worktreeSummary } = await import(engineUrl('desktop/src/main/worktree.mjs'));
        const fin = await finishAgentWorktree(wt, { message: `fc-agent: ${description}` });
        worktree = { ...fin, summary: worktreeSummary(fin) };
      } catch (e) {
        worktree = { error: String(e?.message || e), branch: wt.branch, dir: wt.dir };
      }
    }
    const full = String(r?.content || '');
    const reportText = full.length > SPAWN_REPORT_MAX
      ? `${full.slice(0, SPAWN_REPORT_MAX)}\n…[报告过长，已截到前 ${SPAWN_REPORT_MAX} 字符；原长 ${full.length}]`
      : full;
    const out = {
      agentId: id,
      description,
      type,
      report: reportText,
      toolCount: Number(r?.toolCount) || 0,
      ms: Date.now() - t0,
      ...(r?.error ? { error: String(r.error) } : {}),
      ...(r?.salvaged ? { salvaged: true } : {}),
      ...(worktree ? { worktree } : {})
    };
    if (turnAlive()) sendEvent({ kind: 'subagent-end', id, name: description, ok: !r?.error, toolCount: out.toolCount, ms: out.ms });
    return out;
  };

  const spawnAgent = async ({ description, prompt, type, isolation = null, background = false, browserIsolation = 'shared' }, ctx = {}) => {
    if (!background || !sessionId) return runSpawn({ description, prompt, type, isolation, browserIsolation }, ctx);
    return launchBackgroundSubagent({
      description, prompt, type, isolation, browserIsolation, ctx,
      bgTasks, state, sessionId, turnProjectPath, engineUrl, runSpawn,
      nextSeqHint: spawnSeq + 1
    });
  };

  return { spawnAgent, runSpawn };
}
