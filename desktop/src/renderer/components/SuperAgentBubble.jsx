// Super-Agent 对话气泡：
//   · 进行中：实时流式正文 + 底部原生 WorkingStatus（呼吸三点 + 人话动作 + 计时）+ 右侧「N 步 ▾」展开精致 EntryList
//   · 已完成：顶部极淡单行「已处理 N 步 · 耗时 ▾」（默认折叠），点开复用 ProcessTimeline 的细线纵轴 EntryList
//   · 用户附件缩略图 + 大图灯箱；底部自动汇报行可点击展开原文
import React, { useEffect, useMemo, useRef, useState } from 'react';
import { t } from '../i18n/core.mjs';
import { useLanguage } from '../i18n/index.jsx';
import { SA_TEXT, summarizeAgentActivity } from '../lib/orchestrator-view.mjs';
import { splitAttachmentBlock, baseName, IMG_EXT_RE, previewFromPath } from '../lib/app-helpers.mjs';
import { openLightbox } from '../lib/lightbox.mjs';
import { AssistantMarkdown } from '../chat/md.jsx';
import { EntryList, WorkingStatus } from '../chat/ProcessTimeline.jsx';
import { IconCopy } from './Icons.jsx';

function SuperAgentAttachments({ y, files }) {
  const [loaded, setLoaded] = useState({});
  const retriedRef = useRef(new Set());
  const key = (files || []).join('|');
  useEffect(() => {
    let alive = true;
    retriedRef.current = new Set();
    (async () => {
      for (const p of (files || []).filter((f) => IMG_EXT_RE.test(f))) {
        const url = await previewFromPath(y, p);
        if (alive && url) setLoaded((s) => ({ ...s, [p]: url }));
      }
    })();
    return () => { alive = false; };
  }, [y, key]);
  const handleImgError = (p) => {
    setLoaded((s) => { if (!s[p]) return s; const n = { ...s }; delete n[p]; return n; });
    if (retriedRef.current.has(p)) return;
    retriedRef.current.add(p);
    previewFromPath(y, p).then((url) => { if (url) setLoaded((s) => ({ ...s, [p]: url })); }).catch(() => {});
  };
  if (!files?.length) return null;
  const images = files.filter((p) => loaded[p]);
  const zoom = (p) => openLightbox({
    items: images.map((x) => ({ src: loaded[x], name: baseName(x), path: x })),
    index: images.indexOf(p)
  });
  return (
    <div className="mt-1.5 flex flex-wrap justify-end gap-1.5">
      {files.map((p) => loaded[p] ? (
        <button key={p} type="button" data-testid="sa-message-image" onClick={() => zoom(p)}
          title={`${baseName(p)} · ${t(SA_TEXT.clickZoom)}`}
          className="w-28 h-20 rounded-lg overflow-hidden border border-gold/30 hover:border-gold/70 bg-sunken transition-colors cursor-zoom-in">
          <img src={loaded[p]} alt={baseName(p)} className="w-full h-full object-cover" onError={() => handleImgError(p)} />
        </button>
      ) : (
        <span key={p} title={p}
          className="inline-flex items-center gap-1 rounded-md border border-gold/30 bg-gold/10 px-2 py-1 text-[10px] font-mono text-goldSoft/90">
          <span>▤</span><span className="max-w-[180px] truncate">{baseName(p)}</span>
        </span>
      ))}
    </div>
  );
}

/** 对话里的一个气泡（user 右、assistant 左） */
export function SuperAgentBubble({ y, message, avatar = '' }) {
  const language = useLanguage();
  const [stepsOpen, setStepsOpen] = useState(false);
  const fallbackStartRef = useRef(0);
  if (message?.streaming && !message.startedAt && !fallbackStartRef.current) {
    fallbackStartRef.current = Date.now();
  }
  const act = useMemo(() => summarizeAgentActivity(message), [message, language]);

  const isUser = message.role === 'user';
  if (isUser) {
    const u = splitAttachmentBlock(message.content || '');
    return (
      <div data-testid="sa-chat-user" className="flex flex-col items-end">
        {u.text ? (
          <div className="glass-bubble max-w-[80%] rounded-2xl rounded-br-md px-3.5 py-2 text-sm break-words leading-relaxed whitespace-pre-wrap">
            {u.text}
          </div>
        ) : null}
        <SuperAgentAttachments y={y} files={u.files} />
      </div>
    );
  }

  const hasEntries = act.entries.length > 0;
  const startedAt = message.startedAt || fallbackStartRef.current;

  return (
    <div data-testid="sa-chat-assistant" className="group relative flex items-start gap-2.5">
      {avatar
        ? <img data-testid="sa-chat-avatar" src={avatar} alt="" className="mt-0.5 w-6 h-6 shrink-0 rounded-full object-cover" />
        : <span aria-hidden="true" className="mt-0.5 w-6 h-6 shrink-0 rounded-full flex items-center justify-center bg-gold/[0.14] text-[11px] text-goldSoft">◎</span>}
      <div className="min-w-0 flex-1 text-[13.5px] leading-relaxed text-ink/85">
        {/* 完成态：顶部极淡单行折叠触发器（默认收起）；自动汇报带轻标签 */}
        {!message.streaming && ((act.visible && act.label) || message.autoReport) ? (
          <div data-testid="sa-activity-fold" className="mb-1.5 flex items-center gap-1.5">
            {message.autoReport ? (
              <span data-testid="sa-auto-report-tag" className="text-[11px] text-goldSoft/75">
                {t(SA_TEXT.autoReportTag)}
              </span>
            ) : null}
            {message.autoReport && act.visible && act.label ? (
              <span aria-hidden="true" className="text-[11px] text-mute/35">·</span>
            ) : null}
            {act.visible && act.label ? (
              <button type="button" onClick={() => hasEntries && setStepsOpen((v) => !v)}
                aria-expanded={stepsOpen}
                className={`inline-flex items-center gap-1.5 text-[12px] text-mute/65 ${hasEntries ? 'hover:text-ink/85 cursor-pointer' : 'cursor-default'} transition-colors`}>
                <span>{act.label}</span>
                {hasEntries ? (
                  <span aria-hidden="true" className={`text-[10px] text-mute/45 transition-transform duration-150 ${stepsOpen ? 'rotate-180' : ''}`}>▾</span>
                ) : null}
              </button>
            ) : null}
          </div>
        ) : null}

        {/* 展开态：复用普通会话原生 ProcessTimeline 的精致细线纵轴 EntryList */}
        {stepsOpen && hasEntries ? (
          <div data-testid="sa-activity-timeline" className="mb-2.5 animate-[fadeIn_.18s_ease]">
            <EntryList entries={act.entries} offset={0} cardInBody={!message.streaming && !message.error} language={language} />
          </div>
        ) : null}

        {/* 正文（含调工具前模型自然说出的过渡语，实时流式显示） */}
        {message.error
          ? <div role="alert" className="text-[12px] text-red-300">{message.error}</div>
          : (message.content
            ? <AssistantMarkdown text={message.content} />
            : (!message.streaming ? <span className="text-mute/45 text-[12px]">{t(SA_TEXT.liveThinking)}</span> : null))}

        {/* 进行中：底部原生 WorkingStatus 呼吸三点 + 人话当前动作 + 右侧轻量步骤展开按钮 */}
        {message.streaming ? (
          <div data-testid="sa-activity-fold" className={`flex items-center gap-2 min-w-0 ${message.content ? 'mt-2.5' : 'mt-0.5'}`}>
            <WorkingStatus
              startedAt={startedAt}
              label={act.workingLabel}
              tone={message.activityTone || 'activity'}
              className="min-w-0 flex-1"
            />
            {hasEntries ? (
              <button type="button" onClick={() => setStepsOpen((v) => !v)} aria-expanded={stepsOpen}
                className="shrink-0 inline-flex items-center gap-1 rounded-md border border-lift/[0.08] bg-lift/[0.035] px-2 py-0.5 text-[11px] text-mute/70 hover:text-ink/90 hover:border-lift/[0.15] transition-colors tabular-nums">
                <span>{stepsOpen ? t(SA_TEXT.hideSteps) : t(SA_TEXT.liveStepCount, { n: act.stepCount || act.entries.length })}</span>
                <span aria-hidden="true" className={`text-[9px] transition-transform duration-150 ${stepsOpen ? 'rotate-180' : ''}`}>▾</span>
              </button>
            ) : null}
          </div>
        ) : null}

        {/* 完成态悬停复制 */}
        {!message.streaming && message.content ? (
          <div className="mt-1 flex items-center gap-0.5 opacity-0 group-hover:opacity-100 transition-opacity">
            <button type="button" title={t('复制')} onClick={() => y?.copyText?.(message.content)}
              className="p-1 rounded-md text-mute/55 hover:text-goldSoft hover:bg-lift/5 transition-colors">
              <IconCopy />
            </button>
          </div>
        ) : null}
      </div>
    </div>
  );
}

/** 底部自动汇报折叠行：默认折叠成单行，点击展开看原文与快捷进入会话 */
export function SuperAgentReportRows({ reports = [], onOpenTaskSession }) {
  useLanguage();
  const [openId, setOpenId] = useState('');
  if (!Array.isArray(reports) || reports.length === 0) return null;
  return (
    <div data-testid="sa-report-row" className="shrink-0 px-5 pb-1 space-y-0.5">
      {reports.slice(0, 3).map((r) => {
        const expanded = openId === r.id;
        return (
          <div key={r.id} className="text-[11.5px] text-mute/60">
            <button type="button" onClick={() => setOpenId((cur) => (cur === r.id ? '' : r.id))}
              aria-expanded={expanded} title={r.text || ''}
              className="w-full flex items-center gap-1.5 py-1 text-left hover:text-ink/85 transition-colors">
              <span aria-hidden="true" className="shrink-0 text-mute/45 text-[10px]">{expanded ? '▾' : '▸'}</span>
              <span className="min-w-0 flex-1 truncate">
                {t(SA_TEXT.reportLine, { project: r.projectName || t(SA_TEXT.groupSessions), label: r.taskLabel })}
              </span>
              {r.timeText ? <span className="shrink-0 text-[10.5px] text-mute/40 tabular-nums">{t(r.timeText)}</span> : null}
            </button>
            {expanded ? (
              <div className="mb-1.5 ml-3.5 rounded-lg border border-lift/[0.06] bg-lift/[0.03] px-2.5 py-2 text-[11.5px] text-ink/75 leading-relaxed">
                <div className="whitespace-pre-wrap break-words">{r.text || '—'}</div>
                {r.sessionId ? (
                  <button type="button" onClick={() => onOpenTaskSession?.(r.sessionId, null)}
                    className="mt-1.5 text-[11px] text-goldSoft/85 hover:text-goldSoft transition-colors">
                    {t(SA_TEXT.openSession)}
                  </button>
                ) : null}
              </div>
            ) : null}
          </div>
        );
      })}
    </div>
  );
}
