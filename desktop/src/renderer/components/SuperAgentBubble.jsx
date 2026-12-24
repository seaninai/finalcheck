// Super-Agent 对话气泡、单行实时工具折叠条、图片附件预览与可展开自动汇报行。
import React, { useEffect, useMemo, useRef, useState } from 'react';
import { t } from '../i18n/core.mjs';
import { SA_TEXT, summarizeAgentActivity } from '../lib/orchestrator-view.mjs';
import { splitAttachmentBlock, baseName, IMG_EXT_RE, previewFromPath } from '../lib/app-helpers.mjs';
import { openLightbox } from '../lib/lightbox.mjs';
import { AssistantMarkdown } from '../chat/md.jsx';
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

/** 单行可展开的思考/工具状态条：默认折叠，每次工具调用实时更新当前动作 */
function ActivityFold({ message }) {
  const [open, setOpen] = useState(false);
  const act = useMemo(() => summarizeAgentActivity(message), [message]);
  if (!act.visible) return null;
  const hasDetails = act.entries.length > 0 || !!message?.reasoning;
  return (
    <div data-testid="sa-activity-fold" className="mb-1.5">
      <button type="button" onClick={() => hasDetails && setOpen((v) => !v)}
        aria-expanded={open}
        className={`inline-flex items-center gap-1.5 text-[11.5px] text-mute/65 ${hasDetails ? 'hover:text-ink/85 cursor-pointer' : 'cursor-default'} transition-colors`}>
        <span aria-hidden="true" className="text-[10px] text-mute/45">{hasDetails ? (open ? '▾' : '▸') : '•'}</span>
        {act.running ? <span aria-hidden="true" className="w-1.5 h-1.5 rounded-full bg-goldSoft animate-pulse" /> : null}
        <span className="truncate max-w-[420px]">{act.label}</span>
        {act.running && act.stepCount > 0 ? (
          <span className="text-[10.5px] text-mute/45 tabular-nums">({t(SA_TEXT.liveStepCount, { n: act.stepCount })})</span>
        ) : null}
      </button>
      {open && hasDetails ? (
        <div className="mt-1.5 ml-1 border-l border-edge/60 pl-2.5 space-y-1 text-[11px] text-mute/65">
          {act.entries.map((e, idx) => (
            <div key={e.id || `${e.type}-${idx}`} className="flex items-baseline gap-1.5 min-w-0">
              {e.type === 'tool' ? (
                <>
                  <span className={`shrink-0 ${e.status === 'fail' ? 'text-red-400' : e.status === 'running' ? 'text-goldSoft' : 'text-emerald-400/80'}`}>
                    {e.status === 'fail' ? '✗' : e.status === 'running' ? '•' : '✓'}
                  </span>
                  <span className="font-mono text-ink/75 truncate">{e.name}</span>
                  {Number.isFinite(e.ms) ? <span className="shrink-0 text-[10px] text-mute/40 tabular-nums">{e.ms >= 1000 ? `${(e.ms / 1000).toFixed(1)}s` : `${e.ms}ms`}</span> : null}
                </>
              ) : e.type === 'retry' ? (
                <span className="text-amber-300/80 truncate">{`重试 ${e.attempt || ''}/${e.max || ''} ${e.reason || ''}`}</span>
              ) : (
                <span className="text-mute/55 truncate">{String(e.text || '').replace(/\s+/g, ' ').slice(0, 140) || 'Thought'}</span>
              )}
            </div>
          ))}
          {act.entries.length === 0 && message?.reasoning ? (
            <div className="text-mute/55 whitespace-pre-wrap break-words max-h-28 overflow-y-auto">
              {String(message.reasoning).slice(0, 400)}
            </div>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}

/** 对话里的一个气泡（user 右、assistant 左） */
export function SuperAgentBubble({ y, message, avatar = '' }) {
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
  return (
    <div data-testid="sa-chat-assistant" className="group relative flex items-start gap-2">
      {avatar
        ? <img data-testid="sa-chat-avatar" src={avatar} alt="" className="mt-0.5 w-5 h-5 shrink-0 rounded-full object-cover" />
        : <span aria-hidden="true" className="mt-0.5 w-5 h-5 shrink-0 rounded-full flex items-center justify-center bg-gold/[0.14] text-[11px] text-goldSoft">◎</span>}
      <div className="min-w-0 flex-1 text-[13px] leading-relaxed text-ink/85">
        <ActivityFold message={message} />
        {message.error
          ? <div role="alert" className="text-[12px] text-red-300">{message.error}</div>
          : (message.content
            ? <AssistantMarkdown text={message.content} />
            : (!message.streaming ? <span className="text-mute/45 text-[12px]">{t(SA_TEXT.liveThinking)}</span> : null))}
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
