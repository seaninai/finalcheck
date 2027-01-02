// coding agent 式「过程时间线」：Working 计时 + Thought 闪出 + 具体工具条目 + 完成折叠（墨黑鎏金主题）
// 数据来源：实时 = window.finalcheck.onAgentEvent 事件流（applyAgentEvent 归约到流式消息上）；
//          历史 = msg.trace / msg.reasoning（落盘无耗时，合成条目）。
import React, { useEffect, useMemo, useState } from 'react';
import { CommandDetail, GenericToolDetail, BODY_CARD_TOOLS } from './TraceCards.jsx';
import { humanizeToolError, summarizeToolArgs } from '../lib/humanize.js';
import { describeToolActivity } from '../lib/tool-human-summary.mjs';
import { iconFor, IconBrain } from './ToolIcons.jsx';
import { DEFAULT_WORKING_LABEL } from './activity.mjs';
import { t } from '../i18n/core.mjs';
import { timelineEntries } from '../lib/process-events.mjs';
import { planTimelineWindow } from '../lib/timeline-window.mjs';
import { useLanguage } from '../i18n/index.jsx';
import { spawnAgentStepId, requestOpenStep } from '../lib/spawn-agent.mjs';

// 0.43.0：时间线里的「在右栏打开」/「打开子代理过程」要知道步骤属于哪条会话——
// 分屏那一栏的消息必须开进分屏自己的右栏。这里用 context 一次传下去，不用逐层加参数
// （EntryList 还被 Super-Agent 气泡复用，那里没有 Provider → null，行为和以前一致）。
const TimelineSession = React.createContext(null);
import { toolImagePaths, fileNameOf, requestOpenArtifact } from '../lib/tool-images.mjs';

/** 0.33.9 工具行里的图片文件名：点一下在右栏打开（悬停显示完整路径），不触发整行展开 */
function ToolImageLinks({ paths }) {
  const sessionId = React.useContext(TimelineSession);
  return (
    <span className="flex min-w-0 items-center gap-2.5">
      {paths.map((p) => (
        <span key={p} role="link" tabIndex={0} data-testid="tool-image-link" title={p}
          onClick={(ev) => { ev.stopPropagation(); requestOpenArtifact(p, sessionId); }}
          onKeyDown={(ev) => { if (ev.key === 'Enter' || ev.key === ' ') { ev.preventDefault(); ev.stopPropagation(); requestOpenArtifact(p, sessionId); } }}
          className="inline-flex min-w-0 cursor-pointer items-center gap-1 text-ink/80 underline decoration-mute/30 underline-offset-[3px] transition-colors hover:text-goldSoft hover:decoration-goldSoft/60 focus-visible:outline-none focus-visible:text-goldSoft">
          <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" className="shrink-0 text-jade/80">
            <rect x="3" y="4" width="18" height="16" rx="2.5" /><circle cx="9" cy="10" r="1.8" /><path d="m21 16-5-5-9 9" />
          </svg>
          <span className="truncate">{fileNameOf(p)}</span>
        </span>
      ))}
    </span>
  );
}

// 时长进位：60s → 1m，60m → 1h（不再出现 Working 152s / 3900s）
const fmtDur = (ms) => {
  const total = Math.max(0, Math.round((ms || 0) / 1000));
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  if (h) return `${h}h ${m}m`;
  if (m) return `${m}m ${s}s`;
  return `${s}s`;
};
const fmtToolMs = (ms) => ((ms ?? 0) < 1000 ? `${ms}ms` : `${(ms / 1000).toFixed(1)}s`);
const fmtThought = (ms) => {
  const s = Math.max(0, (ms || 0) / 1000);
  if (s < 0.05) return '0s';
  return s < 10 ? `${s.toFixed(1)}s` : `${Math.round(s)}s`;
};

const parseArgs = (v) => {
  if (v == null) return {};
  if (typeof v === 'object') return v;
  try { return JSON.parse(String(v)); } catch { return {}; }
};
const splitPath = (p) => {
  const n = String(p || '').replace(/\\/g, '/');
  const i = n.lastIndexOf('/');
  return i >= 0 ? { file: n.slice(i + 1), dir: n.slice(0, i) } : { file: n, dir: '' };
};
const oneLine = (s, max = 220) => {
  const str = String(s ?? '').replace(/\s+/g, ' ').trim();
  return str.length > max ? str.slice(0, max) + '…' : str;
};

/* ---------- 事件归约 ---------- */
export { applyAgentEvent, mergeTraceIntoEvents } from '../lib/process-events.mjs';

function Chevron({ open }) {
  return (
    <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"
      className={`shrink-0 transition-transform duration-200 ${open ? 'rotate-180' : ''}`}>
      <polyline points="6 9 12 15 18 9" />
    </svg>
  );
}

/* 进行中状态：金色小方点呼吸 + 秒数实时走。
   可复用组件：主会话/子代理面板都把它放在消息底部（顶部入口随内容变长会滚出视野）。
   间距由调用方通过 className 决定，组件本身不带外边距。 */
export function WorkingStatus({ startedAt, label = null, tone = 'activity', className = '' }) {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 500);
    return () => clearInterval(timer);
  }, []);
  if (!startedAt) return null;
  const elapsed = Math.max(0, now - startedAt);
  // label 只来自真实事件（Writing / Calling / Thinking / 重试）；没有事件时保持默认 Working（中文显示「处理中…」）
  const rawText = typeof label === 'string' && label.trim() ? label.trim() : DEFAULT_WORKING_LABEL;
  const text = rawText === DEFAULT_WORKING_LABEL ? t('处理中…') : rawText;
  const retry = tone === 'retry';
  return (
    // 0.33.7：用户不喜欢发光的金色方块 → 三个错峰呼吸的小圆点；文字不再整行金色，计时降成次要灰
    <div data-testid="working-status" className={`flex items-center gap-2.5 text-xs min-w-0 ${className}`}>
      <span aria-hidden="true" className="fc-compact-dots inline-flex shrink-0 items-center gap-[3px]">
        <span className={`fc-compact-dot h-[5px] w-[5px] rounded-full ${retry ? 'bg-amber-400' : 'bg-goldSoft'}`} />
        <span className={`fc-compact-dot h-[5px] w-[5px] rounded-full ${retry ? 'bg-amber-400' : 'bg-goldSoft'}`} />
        <span className={`fc-compact-dot h-[5px] w-[5px] rounded-full ${retry ? 'bg-amber-400' : 'bg-goldSoft'}`} />
      </span>
      <span className={`truncate min-w-0 ${retry ? 'text-amber-300/90' : 'text-ink/70'}`}>{text}</span>
      <span className="shrink-0 font-mono tabular-nums text-mute/60">{fmtDur(elapsed)}</span>
    </div>
  );
}

/* Thought：dsh/ZCode 式「Thought · Ns」；流式时自动展开淡灰思考字，结束折叠 */
function ThoughtEntry({ e }) {
  // 默认折叠（ZCode 风格：一行 Thought · Ns + 一句预览，点开才看全文），避免思考正文占满一屏
  const [open, setOpen] = useState(false);
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!e.live) return undefined;
    const timer = setInterval(() => setNow(Date.now()), 500);
    return () => clearInterval(timer);
  }, [e.live]);
  const text = String(e.text || '').trim();
  const ms = e.live ? (e.startedAt ? now - e.startedAt : 0) : e.ms;
  return (
    <div className="min-w-0">
      <button onClick={() => text && setOpen(!open)}
        className={`group w-full flex items-center gap-1.5 min-w-0 text-[12px] transition-colors duration-150 ${text ? 'cursor-pointer hover:text-ink/85' : 'cursor-default'} ${e.live ? 'text-goldSoft/85' : 'text-mute/80'}`}>
        <IconBrain className={`shrink-0 ${e.live ? 'animate-pulse text-goldSoft' : 'text-mute/65'}`} />
        <span className="shrink-0 tracking-wide">{t('思考')}</span>
        {ms != null ? <span className="shrink-0 font-mono tabular-nums text-mute/60">· {fmtThought(ms)}</span> : null}
        {text && !open ? <span className="truncate min-w-0 text-[11px] text-mute/55">{oneLine(text, 90)}</span> : null}
        {text ? <span className={`ml-auto shrink-0 text-[10px] text-mute/50 transition-transform duration-200 ${open ? 'rotate-180' : ''}`}>▾</span> : null}
      </button>
      {text && open && (
        <div className="mt-1 ml-[5px] border-l border-edge/70 pl-3 py-0.5 text-[12px] leading-relaxed text-mute/80 whitespace-pre-wrap break-words max-h-40 overflow-y-auto animate-[fadeIn_.18s_ease]">
          {text}
        </div>
      )}
    </div>
  );
}

/* ---------- 工具条目元信息：每类工具都有具体名字，不再千篇一律 run_command ---------- */
export function toolMeta(e) {
  const a = parseArgs(e.args);
  const r = e.result && typeof e.result === 'object' ? e.result : {};
  const p = splitPath(a.path || r.path);
  switch (e.name) {
    case 'run_command':
    {
      // 0.35.1：有目的就显示目的（一眼看懂在干什么），原始命令在展开面板里
      const purpose = String(a.label || a.description || '').trim();
      return purpose
        ? { icon: 'terminal', label: 'Terminal', detail: oneLine(purpose, 120) }
        : { icon: 'terminal', label: 'Terminal', detail: oneLine(a.command || '', 260), mono: true };
    }
    case 'read_file':
      return { icon: 'file', label: 'Read', file: p.file, dir: p.dir, extra: r.totalLines != null ? t('{n} 行', { n: r.totalLines }) : '' };
    case 'edit_file':
      return { icon: 'edit', label: 'Edit', file: p.file, dir: p.dir, added: r.added, removed: r.removed };
    case 'write_file':
      return { icon: 'file', label: 'Write', file: p.file, dir: p.dir, added: r.added, removed: r.removed };
    case 'read_playbook': {
      // 技能加载（0.34.9）：行内要能看出「读了哪一类」——以前写死 'Skill' + 空 detail，
      // 用户只看到一排一模一样的 "Skill" 行，完全不知道读了什么。
      // 类目名优先取结果里的 dir（去掉 02- 这种编号前缀后仍保留编号，便于对照目录），
      // 结果还没回来（running）时用参数里的 topic 兜底。
      const dirName = String(r.dir || '').trim();
      const topic = String(a.topic || '').trim();
      const file = String(a.file || r.file || '').trim();
      const label = dirName || topic || 'Skill';
      const extra = r.totalChars != null ? t('{n} 字符', { n: r.totalChars }) : '';
      return { icon: 'skill', label, detail: file && file.toLowerCase() !== 'skill.md' ? oneLine(file, 80) : '', extra };
    }
    case 'list_playbooks':
      return { icon: 'skill', label: 'Skills', detail: r.total ? t('{n} 类', { n: r.total }) : t('40 类') };
    case 'remember_project':
      return { icon: 'edit', label: 'Memory', detail: oneLine(a.fact || '', 200) };
    case 'present_artifact':
      return { icon: 'file', label: 'Artifact', file: p.file, dir: p.dir };
    case 'view_image':
      return { icon: 'file', label: 'View', detail: oneLine(a.path || (Array.isArray(a.paths) ? a.paths.join(', ') : ''), 200), mono: true };
    case 'capture_screenshot':
      return { icon: 'search', label: 'Screenshot', detail: `${oneLine(a.target || '', 160)}${a.page ? ` · p${a.page}` : ''}${a.time != null ? ` · ${a.time}s` : ''}`, mono: true };
    case 'audit_project':
    case 'get_report':
      return { icon: 'shield', label: 'Audit', detail: oneLine(a.dir || '', 200), mono: true };
    case 'probe_target':
      return { icon: 'search', label: 'Probe', detail: oneLine(a.url || '', 200), mono: true };
    case 'stress_target':
      return { icon: 'stress', label: 'Stress', detail: `${oneLine(a.url || '', 160)}${a.duration ? ` · ${a.duration}s` : ''}`, mono: true };
    case 'download_gate':
      return { icon: 'download', label: 'Download gate', detail: oneLine(a.dir || '', 200), mono: true };
    case 'spawn_agent':
      // 轻量子代理（0.26）：行内只露任务标题；报告与「打开子代理过程」在展开面板里
      return { icon: 'tool', label: 'Agent', detail: oneLine(a.description || a.prompt || '', 120), extra: r?.toolCount ? t('{n} 次工具', { n: r.toolCount }) : '' };
    case 'run_workflow':
      // 工作流：同样紧凑——行内只露 "Workflow"，步数/目标收进展开面板
      return { icon: 'tool', label: 'Workflow', detail: '' };
    case 'listener':
      // 0.37.0 监听器：行内显示名字 / 仓库 / 命令，别只显示一个工具名
      return { icon: 'list', label: 'Listener', detail: oneLine(a.name || a.repo || a.command || '', 120) };
    case 'session_overview':
      return { icon: 'list', label: t('总览会话'), detail: a.projectId ? oneLine(a.projectId, 80) : t('全部工作区') };
    case 'session_detail':
      return { icon: 'file', label: t('查看会话'), detail: oneLine(a.sessionId || '', 80) };
    case 'plan_create':
      return { icon: 'edit', label: t('新建计划'), detail: oneLine(a.title || a.goal || '', 120) };
    case 'plan_status':
      return { icon: 'list', label: t('查看计划'), detail: oneLine(a.planId || '', 80) };
    case 'finish_plan':
      return { icon: 'edit', label: t('完成计划'), detail: oneLine(a.summary || a.planId || '', 120) };
    case 'dispatch_task':
      return { icon: 'tool', label: t('派发任务'), detail: oneLine(a.label || a.prompt || '', 120) };
    case 'cancel_task':
      return { icon: 'tool', label: t('取消任务'), detail: oneLine(a.taskId || '', 80) };
    case 'resolve_task':
      return { icon: 'edit', label: t('结案任务'), detail: oneLine(a.summary || a.status || a.taskId || '', 100) };
    case 'answer_question':
      return { icon: 'edit', label: t('转达回答'), detail: oneLine(a.answer || '', 120) };
    case 'decide_approval':
      return { icon: 'shield', label: t('转达审批'), detail: oneLine(a.decision || '', 80) };
    case 'set_project_state':
      return { icon: 'edit', label: t('更新项目状态'), detail: oneLine(a.note || a.state || '', 100) };
    case 'steer_session':
      return { icon: 'edit', label: t('中途纠偏'), detail: oneLine(a.message || a.sessionId || '', 120) };
    case 'stop_session':
      return { icon: 'shield', label: t('中止会话'), detail: oneLine(a.reason || a.sessionId || '', 120) };
    case 'create_session':
      return { icon: 'edit', label: t('新建会话'), detail: oneLine(a.title || a.projectId || '', 120) };
    default:
      // 0.35.1 桌面 / 浏览器动作：有 action_summary 就显示它
      return a.action_summary
        ? { icon: 'tool', label: e.name, detail: oneLine(String(a.action_summary), 120) }
        : { icon: 'tool', label: e.name, detail: summarizeToolArgs(e.name, e.args), mono: true };
  }
}

/* 轻量子代理：任务 + 报告 + 打开右侧子代理面板看完整过程 */
function SpawnAgentDetail({ e }) {
  const sessionId = React.useContext(TimelineSession);
  let a = {};
  try { a = typeof e.args === 'string' ? JSON.parse(e.args) : (e.args || {}); } catch { /* 参数还在流式写入 */ }
  const r = e.result || {};
  const stepId = r.agentId || spawnAgentStepId(e.id ?? e.callId);
  const typeLabel = a.type === 'verify' ? t('独立复核') : a.type === 'general' ? t('子代理') : t('只读调查');
  return (
    <div className="space-y-2 text-[11px]">
      <div className="flex items-center gap-2 text-mute/60">
        <span className="badge text-[9px] bg-gold/10 text-goldSoft">{typeLabel}</span>
        <button type="button" className="text-goldSoft hover:underline" onClick={() => requestOpenStep({ id: stepId, name: a.description || 'Agent', role: typeLabel, sessionId })}>{t('打开子代理过程')}</button>
      </div>
      {a.prompt ? <div className="text-ink/60 whitespace-pre-wrap break-words max-h-24 overflow-y-auto">{a.prompt}</div> : null}
      {r.error ? <div className="text-red-400/80">{humanizeToolError(r.error)}</div> : null}
      {r.report ? <pre className="rounded-md bg-sunken px-2.5 py-2 text-ink/75 whitespace-pre-wrap break-words max-h-72 overflow-y-auto font-sans">{r.report}</pre> : null}
    </div>
  );
}

function ReadDetail({ result }) {
  if (result?.error) return <div className="text-xs text-ink/70">{humanizeToolError(result.error)}</div>;
  return (
    <div className="space-y-1.5 text-[11px]">
      <div className="flex items-center gap-2 font-mono text-mute/60">
        <span>{result?.path}</span>
        <span className="text-mute/40">{t('{n} 行', { n: result?.totalLines })}</span>
        {result?.truncated ? <span className="text-goldDeep">{t('已截断，nextOffset={offset}', { offset: result.nextOffset })}</span> : null}
      </div>
      <pre className="rounded-md bg-sunken px-2.5 py-2 font-mono text-ink/75 whitespace-pre-wrap break-all max-h-72 overflow-y-auto">{result?.content || ''}</pre>
    </div>
  );
}

function PlaybookDetail({ result, args }) {
  if (result?.error) return <div className="text-xs text-ink/70">{humanizeToolError(result.error)}</div>;
  const r = result && typeof result === 'object' ? result : {};
  const a = parseArgs(args);
  // 字段可能被上游摘要裁掉（结果过大时只保留白名单）。任何一项缺失都不许渲染成 undefined：
  // 用户实测看到「undefined chars」——那比不显示更糟，会让人以为工具坏了。
  const dir = String(r.dir || a.topic || '').trim();
  const file = String(r.file || a.file || '').trim();
  // 注意：不能只写 Number.isFinite(Number(x))——Number(null) 和 Number('') 都是 0，
  // 会把「字段缺失」渲染成「0 字符」。先排掉 null/''，再转数字。
  const num = (v) => (v == null || v === '' ? null : (Number.isFinite(Number(v)) ? Number(v) : null));
  const chars = num(r.totalChars);
  const content = typeof r.content === 'string' ? r.content : (typeof r.preview === 'string' ? r.preview : '');
  const offset = num(r.offset) ?? 0;
  const missing = !dir && !file;
  return (
    <div className="space-y-1.5 text-[11px]">
      <div className="flex items-center gap-2 font-mono text-mute/60">
        {dir ? <span>{dir}</span> : null}
        {file ? <span className="text-goldSoft/80">{file}</span> : null}
        {chars != null ? <span className="text-mute/40" data-testid="playbook-chars">{t('{n} 字符', { n: chars })}</span> : null}
        {offset > 0 ? <span className="text-mute/40">{t('从第 {n} 字符起', { n: offset })}</span> : null}
        {r.nextOffset != null ? <span className="text-goldDeep">{t('还有未读部分')}</span> : null}
      </div>
      {missing && !content ? (
        <div className="text-mute/50">{t('这次读取的信息没有随事件传来（内容不影响对话，模型那边是完整的）')}</div>
      ) : null}
      {content ? <pre className="rounded-md bg-sunken px-2.5 py-2 font-mono text-ink/75 whitespace-pre-wrap break-all max-h-72 overflow-y-auto">{content}</pre> : null}
    </div>
  );
}

/* diff 详情：+ 绿底 / - 红底 / 上下文灰字 */
function DiffDetail({ result }) {
  if (result?.error) return <div className="text-xs text-ink/70">{humanizeToolError(result.error)}</div>;
  const lines = result?.diff || [];
  return (
    <div className="space-y-1.5">
      <div className="flex items-center gap-3 text-[11px] font-mono">
        <span className="text-jade">+{result?.added ?? 0}</span>
        <span className="text-red-400">-{result?.removed ?? 0}</span>
        <span className="text-mute/50 truncate">{result?.path}</span>
        {result?.created ? <span className="text-goldSoft/80">{t('新建')}</span> : null}
      </div>
      <div className="rounded-md bg-sunken max-h-72 overflow-auto font-mono text-[11px] leading-5">
        {lines.length ? lines.map((l, i) => (
          <div key={i} className={
            l.type === 'add' ? 'bg-jade/10 text-jade/90'
              : l.type === 'del' ? 'bg-red-500/10 text-red-300/90'
                : 'text-mute/55'
          }>
            <span className="inline-block w-5 text-center select-none opacity-60">{l.type === 'add' ? '+' : l.type === 'del' ? '-' : ' '}</span>
            <span className="whitespace-pre-wrap break-all">{l.text === '' ? ' ' : l.text}</span>
          </div>
        )) : <div className="px-2.5 py-2 text-mute/40">{t('无行级改动')}</div>}
      </div>
      {result?.diffTruncated ? <div className="text-[10px] text-goldDeep/70">{t('diff 过长，仅显示前 200 行')}</div> : null}
    </div>
  );
}

/* 工具条目：图标 + 类型名 + 具体对象（文件/命令/URL）+ +N -M + 耗时，点开展开详情 */
// 运行中的秒数走表：没有它「正在跑」和「卡死」在界面上完全一样。
function useElapsedSince(startedAt, active) {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!active || !startedAt) return undefined;
    setNow(Date.now());
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [active, startedAt]);
  if (!startedAt || !active) return 0;
  return Math.max(0, now - startedAt);
}

function ToolEntry({ e, cardInBody }) {
  const [open, setOpen] = useState(false);
  const running = e.status === 'running';
  const elapsedMs = useElapsedSince(e.at, running);
  const expandable = running || !!e.args || e.result !== undefined;
  const activity = describeToolActivity(e, { running });
  const Icon = iconFor(activity.icon);
  const isCmd = e.name === 'run_command';
  const isDiff = e.name === 'edit_file' || e.name === 'write_file';
  const isRead = e.name === 'read_file';
  const isPlaybook = e.name === 'read_playbook';
  const isAgent = e.name === 'spawn_agent';
  const isCompact = isPlaybook || e.name === 'run_workflow';
  const showCardHint = cardInBody && !running && BODY_CARD_TOOLS.has(e.name);
  const failed = e.status === 'fail' || !!e.result?.error;
  const iconCls = running ? 'text-goldSoft animate-pulse' : failed ? 'text-red-400' : 'text-mute/65';
  const images = running ? [] : toolImagePaths(e);
  const cardHintText = activity.target ? `${activity.action} · ${activity.target}` : activity.action;

  return (
    <div className="min-w-0 fc-tool-entry">
      <button onClick={() => expandable && setOpen(!open)}
        className={`group w-full flex items-center gap-2 py-[1px] text-left text-[12.5px] leading-snug text-mute/75 min-w-0 transition-colors duration-150
          ${running ? 'animate-pulse' : ''} ${expandable ? 'hover:text-ink cursor-pointer' : 'cursor-default'}`}>
        <Icon className={`shrink-0 ${iconCls}`} />
        <span className="shrink-0 font-normal text-ink/85 group-hover:text-ink">{activity.action}</span>
        {images.length ? (
          <>
            <ToolImageLinks paths={images} />
            {/(screenshot)$/.test(e.name) && activity.target && e.name !== 'browser_screenshot' && e.name !== 'computer_screenshot'
              ? <span className={`truncate min-w-0 text-[12px] text-mute/60 ${activity.monoTarget ? 'font-mono' : ''}`}>{activity.target}</span> : null}
          </>
        ) : activity.target ? (
          <span className={`truncate min-w-0 text-[12px] text-mute/70 ${activity.monoTarget ? 'font-mono' : ''}`}>{activity.target}</span>
        ) : isCompact ? (
          <span className="shrink-0 select-none text-[11px] leading-none text-mute/25">|</span>
        ) : null}
        {activity.extra ? <span className="shrink-0 text-[11px] text-mute/50">{activity.extra}</span> : null}
        {activity.added != null ? <span className="shrink-0 font-mono text-[11px] text-jade">+{activity.added}</span> : null}
        {activity.removed != null ? <span className="shrink-0 font-mono text-[11px] text-red-400">-{activity.removed}</span> : null}
        {running ? <span className="ml-auto shrink-0 font-mono tabular-nums text-[10.5px] text-goldSoft/75" data-testid="tool-elapsed">{t('已耗时 {n}s', { n: Math.floor(elapsedMs / 1000) })}</span>
          : e.ms > 0 ? <span className="ml-auto shrink-0 font-mono text-[10.5px] tabular-nums text-mute/45">{fmtToolMs(e.ms)}</span> : null}
        {expandable ? <Chevron open={open} /> : null}
      </button>
      {expandable && open && (
        <div className="mt-1.5 rounded-lg bg-lift/[0.02] border border-edge/40 p-2.5 animate-[fadeIn_.2s_ease]">
          <div className="mb-1.5 flex items-center justify-between gap-2 text-[10.5px] font-mono text-mute/55">
            <span>{e.name}</span>
            {e.ms > 0 ? <span>{fmtToolMs(e.ms)}</span> : null}
          </div>
          {isCmd ? (
            <CommandDetail args={e.args} result={e.result} />
          ) : isDiff ? (
            <DiffDetail result={e.result} />
          ) : isRead ? (
            <ReadDetail result={e.result} />
          ) : isPlaybook ? (
            <PlaybookDetail result={e.result} args={e.args} />
          ) : isAgent ? (
            <SpawnAgentDetail e={e} />
          ) : showCardHint ? (
            <div className="space-y-2 text-[11px]">
              <div className="text-ink/80 break-words">{cardHintText}</div>
              <div className="flex items-center gap-1.5 text-jade"><span className="font-bold">✓</span>{t('成果已在下方卡片展示')}</div>
            </div>
          ) : (
            <GenericToolDetail name={e.name} args={e.args} result={e.result} running={running} />
          )}
        </div>
      )}
    </div>
  );
}

/* 条目列：Thought / 工具 / 重试，左侧细线纵轴 */
export const EntryList = React.memo(function EntryList({ entries, cardInBody, offset, language }) {
  if (!entries.length) return null;
  return (
    <div className="ml-0.5 border-l border-edge/80 pl-3 space-y-1.5">
      {entries.map((e, i) => {
        const key = e.type === 'tool' && (e.id != null || e.callId != null) ? `tool-${e.id ?? e.callId}` : `${e.type}-${offset + i}`;
        if (e.type === 'thought') return <ThoughtEntry key={key} e={e} />;
        if (e.type === 'retry') {
          return <div key={key} className="text-[11px] text-goldSoft/80 font-mono">↻ {t('重试 {attempt}/{max}', { attempt: e.attempt, max: e.max })}{e.reason ? ` · ${humanizeToolError(e.reason)}` : ''}</div>;
        }
        return <ToolEntry key={key} e={e} cardInBody={cardInBody} />;
      })}
    </div>
  );
});

/**
 * assistant 消息内附属块：
 * - streaming：Working Ns + 实时条目（Thought 自动展开 / 工具 running→完成）
 * - 完成：默认展开（round9 用户实测：折叠后切会话回来「过程全看不到」）；点标题可收起/展开，
 *   状态按消息 id 持久化到 localStorage——切会话、重启都不重置用户的展开选择
 * - 历史恢复：无 events 时由 msg.trace + msg.reasoning 合成
 */
// 键前缀带版本号：round9 之前用户手动收起过的回合会在 localStorage 留下 "0"，
// 升级后这些旧记录会让「默认展开」失效（用户看到「还是收起的」）。带版本 = 旧记录自动作废。
const TL_OPEN_PREFIX = 'fc.timeline.open:v2:';
// 键：磁盘消息带 id（sessions.mjs buildMessage），实时回合带 mid（App.jsx 生成）。
// 两处都认——漏掉 id 会让「记住收起状态」静默失效（round9 自查发现的真字段错配）。
const timelineKey = (msg) => (msg?.mid || msg?.id || null);
function readTimelineOpen(msg) {
  try {
    const key = timelineKey(msg);
    if (key) {
      const v = localStorage.getItem(TL_OPEN_PREFIX + key);
      if (v === '0') return false;
      if (v === '1') return true;
    }
  } catch { /* localStorage 不可用（隐私模式等）→ 用默认值 */ }
  return true; // 默认展开：完成态也要看得到工具调用过程
}
function writeTimelineOpen(msg, open) {
  const key = timelineKey(msg);
  try { if (key) localStorage.setItem(TL_OPEN_PREFIX + key, open ? '1' : '0'); } catch { /* 忽略 */ }
}

export const ProcessTimeline = React.memo(function ProcessTimeline({ msg, sessionId = null }) {
  const language = useLanguage();
  const [open, setOpen] = useState(() => readTimelineOpen(msg));
  const [page, setPage] = useState(null);
  const { events, trace, reasoning, streaming, interrupted, workedMs } = msg || {};
  // A typed character or streamed answer token does not change the tool timeline.
  // Keep the derived entries and visible segment stable until their actual inputs change.
  const liveEntries = useMemo(() => timelineEntries({ events, trace, reasoning, streaming, interrupted, workedMs }),
    [events, trace, reasoning, streaming, interrupted, workedMs]);
  const window = planTimelineWindow(liveEntries.length, page);
  const visibleEntries = useMemo(() => liveEntries.slice(window.start, window.end), [liveEntries, window.start, window.end]);
  if (!msg || msg.role !== 'assistant') return null;

  const live = !!streaming;
  const entryList = (
    <TimelineSession.Provider value={sessionId}>
    <div data-testid="timeline-segment" className="fc-timeline-list">
      {window.pages > 1 ? (
        <nav aria-label={t('过程记录分页')} className="mb-2 flex flex-wrap items-center gap-2 text-[11px] text-mute/70">
          <span className="font-mono tabular-nums">{t('过程 {from}–{to} / 共 {total} 条', { from: window.start + 1, to: window.end, total: window.total })}</span>
          <button type="button" disabled={!window.hasEarlier} onClick={() => setPage(0)} className="hover:text-goldSoft disabled:opacity-35">{t('最早记录')}</button>
          <button type="button" disabled={!window.hasEarlier} onClick={() => setPage(window.page - 1)} className="hover:text-goldSoft disabled:opacity-35">{t('更早记录')}</button>
          <button type="button" disabled={!window.hasLater} onClick={() => setPage(window.page + 1 === window.lastPage ? null : window.page + 1)} className="hover:text-goldSoft disabled:opacity-35">{t('更后记录')}</button>
          <button type="button" disabled={!window.hasLater} onClick={() => setPage(null)} className="hover:text-goldSoft disabled:opacity-35">{t('最新记录')}</button>
        </nav>
      ) : null}
      <EntryList entries={visibleEntries} offset={window.start} cardInBody={!live && !msg.error} language={language} />
    </div>
    </TimelineSession.Provider>
  );

  if (live) {
    // 进行中的 Working 计时不再放在这里（消息变长会滚出视野），由消息底部/子代理面板底部渲染 WorkingStatus
    const wfStarting = !!msg.workflowStarting && !(msg.workflow?.steps?.length);
    if (!liveEntries.length && !wfStarting) return null;
    return (
      <div className="mb-2.5">
        {liveEntries.length ? entryList : null}
        {wfStarting ? (
          <div className="flex items-center gap-2 text-[11px] text-goldSoft/70">
            <span className="w-1.5 h-1.5 shrink-0 bg-goldSoft/70 animate-pulse" />
            <span className="tracking-wide">{t('Workflow 已启动 · 等待第一个子代理…')}</span>
          </div>
        ) : null}
      </div>
    );
  }

  const entries = liveEntries;
  const expandable = entries.length > 0;
  if (!expandable && msg.workedMs == null) return null;

  const label = msg.workedMs != null
    ? t('耗时 {dur}', { dur: fmtDur(msg.workedMs) })
    : t('共执行 {n} 步', { n: entries.filter((e) => e.type === 'tool').length || 1 });
  return (
    <div className="mb-2.5">
      <button onClick={() => { if (!expandable) return; const v = !open; setOpen(v); writeTimelineOpen(msg, v); }} disabled={!expandable}
        className={`fc-btn-press flex items-center gap-1.5 rounded px-1 -mx-1 text-xs text-mute/85 ${expandable ? 'hover:text-goldSoft cursor-pointer' : 'cursor-default'}`}>
        <span className="font-mono tabular-nums">{label}</span>
        {expandable ? <Chevron open={open} /> : null}
      </button>
      {expandable && open && (
        <div className="mt-2 animate-[fadeIn_.2s_ease]">
          {entryList}
        </div>
      )}
    </div>
  );
});
