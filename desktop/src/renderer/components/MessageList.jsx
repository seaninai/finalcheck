// 消息区：滚动容器 + 用户/助手/Notice 气泡 + 回到底部按钮 + 右上角常驻验收单面板。
// 纯展示：消息、会话与滚动状态都在 App，这里只读 props 并按原有内联 JSX 渲染。
import React, { useEffect, useMemo, useRef, useState } from 'react';
import { api } from '../lib/ui.jsx';
import { t } from '../i18n/core.mjs';
import { useLanguage } from '../i18n/index.jsx';
import {
  splitAttachmentBlock, parseWorkflowPrompt, parseSkillSegments, baseName, IMG_EXT_RE, previewFromPath, modelDisplayLabel
} from '../lib/app-helpers.mjs';
import { latestTodoFromMessages } from '../lib/todo.mjs';
import { openLightbox } from '../lib/lightbox.mjs';
import { withModelDividers } from '../lib/model-switch.mjs';
import { ProcessTimeline, WorkingStatus } from '../chat/ProcessTimeline.jsx';
import { TraceBlock, WorkflowLiveCard } from '../chat/TraceCards.jsx';
import { ArtifactChips, collectArtifacts } from '../chat/ArtifactPanel.jsx';
import { AssistantMarkdown } from '../chat/md.jsx';
import { IconChevron, IconCopy, IconEdit, IconRewind } from './Icons.jsx';
import AskUserCard from './AskUserCard.jsx';
import CompactionStatus from './CompactionStatus.jsx';
import { TodoPanel, TodoHistoryRow } from './TodoCard.jsx';
import BgTasksPanel from './BgTasksPanel.jsx';
import { useFlag } from '../lib/flag-store.mjs';

// AI 回答底部低干扰复制按钮：点后短暂显示 ✓，卸载时清理定时器
function CopyReplyButton({ text, onCopy }) {
  const [copied, setCopied] = useState(false);
  const timerRef = useRef(null);
  useEffect(() => () => { if (timerRef.current) clearTimeout(timerRef.current); }, []);
  return (
    <button
      type="button"
      data-testid="assistant-copy-btn"
      title={copied ? t('已复制') : t('复制')}
      aria-label={copied ? t('已复制') : t('复制')}
      onClick={() => {
        onCopy?.(text);
        setCopied(true);
        if (timerRef.current) clearTimeout(timerRef.current);
        timerRef.current = setTimeout(() => setCopied(false), 1500);
      }}
      className="p-1 rounded-md text-mute/45 hover:text-ink hover:bg-lift/[0.06] transition-[color,background-color,transform] duration-150 active:scale-95 focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-gold/50">
      {copied ? (
        <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round" className="text-jade"><path d="M20 6 9 17l-5-5" /></svg>
      ) : <IconCopy />}
    </button>
  );
}

// 技能 chip：金色符号 + 名称，细底无边框（不是药丸）；title 只在 hover 时暴露 playbook id
function SkillChips({ skills }) {
  if (!skills?.length) return null;
  return (
    <div className="flex flex-wrap items-center gap-x-2 gap-y-1.5">
      {skills.map((s, k) => (
        <span key={`${s.id}-${k}`} title={`playbook ${s.id}`}
          className="inline-flex items-center gap-1 whitespace-nowrap rounded-[5px] bg-gold/[0.10] px-1.5 py-[1px] text-[12.5px] leading-relaxed text-goldSoft shadow-[inset_0_1px_0_rgba(255,255,255,0.07)]">
          <span aria-hidden="true" className="text-[10px] leading-none text-gold">✦</span>
          <span className="font-medium">{s.name}</span>
        </span>
      ))}
    </div>
  );
}

// 用户消息里的附件：图片直接出缩略图（点开右侧预览），其它类型保留文件名 chip
function UserAttachments({ files, onOpen }) {
  const y = api();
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
  }, [key]);
  // data URL 也加载失败（文件损坏/已删除）：先回 ▤ 占位，再按路径重读一次；仍失败保持占位，不显示破图
  const handleImgError = (p) => {
    setLoaded((s) => { if (!s[p]) return s; const n = { ...s }; delete n[p]; return n; });
    if (retriedRef.current.has(p)) return;
    retriedRef.current.add(p);
    previewFromPath(y, p).then((url) => { if (url) setLoaded((s) => ({ ...s, [p]: url })); }).catch(() => {});
  };
  if (!files?.length) return null;
  // 0.33.9：图片点开是大图（同一条消息里的几张可以左右切），不再直接塞进右栏
  const images = files.filter((p) => loaded[p]);
  const zoom = (p) => openLightbox({ items: images.map((x) => ({ src: loaded[x], name: baseName(x), path: x })), index: images.indexOf(p) });
  return (
    <div className="mt-1.5 flex flex-wrap justify-end gap-1.5">
      {files.map((p) => loaded[p] ? (
        <button key={p} data-testid="message-image" onClick={() => zoom(p)} title={`${baseName(p)} · ${t('点击查看大图')}`}
          className="w-28 h-20 rounded-lg overflow-hidden border border-gold/30 hover:border-gold/70 bg-sunken transition-[border-color,transform] duration-150 active:scale-[0.98] focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-gold/60 cursor-zoom-in">
          <img src={loaded[p]} alt={baseName(p)} className="w-full h-full object-cover" onError={() => handleImgError(p)} />
        </button>
      ) : (
        <button key={p} onClick={() => onOpen?.(p)} title={p}
          className="inline-flex items-center gap-1 rounded-md border border-gold/30 bg-gold/10 px-2 py-1 text-[10px] font-mono text-goldSoft/90 hover:border-gold/60 hover:bg-gold/15 transition-[border-color,background-color,transform] duration-150 active:scale-[0.98] focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-gold/60">
          <span>▤</span><span className="max-w-[180px] truncate">{baseName(p)}</span>
        </button>
      ))}
    </div>
  );
}

// 用户消息里的粘贴文本块：纯文本 + 等宽字体，不做 markdown/着色/链接识别；内部滚动、深色底
function PastedTextBlock({ text }) {
  return (
    <pre data-testid="pasted-text-block"
      className="mt-1.5 max-h-[280px] overflow-auto overscroll-contain whitespace-pre-wrap break-words rounded-lg border border-edge bg-base px-3 py-2 font-mono text-[12px] leading-6 text-ink/80 select-text">
      {String(text || '')}
    </pre>
  );
}

const isPhone = () => typeof window !== 'undefined' && !!window.__FC_MOBILE__; // 渲染时再读：桥在界面模块之前挂这个标记
const PHONE_WINDOW = 30;

function MessageList({
  messages, activeId, providers, artifactPath, openWorkflowRaw, setOpenWorkflowRaw,
  scrollRef, stickRef, jumpingRef, jumpFlag,
  y, onSendRecover, onOpenArtifact, onEditMessage, onOpenStep, onRewindFiles,
  askCards = [], onAskUserAnswer = null, compaction = null,
  allowEdit = true // 0.43.0 分屏面板不提供「编辑并从这条重开」（那边没有回退语义），不留点了没反应的按钮
}) {
  // 当前会话最新一份验收单：面板只显示这一份；消息流里同一份不再内联渲染（避免一屏两份）。
  const language = useLanguage();
  const latestTodo = useMemo(() => latestTodoFromMessages(messages), [messages]);
  // 模型切换分隔线（round9，对齐 ZCode）：相邻回合的模型/厂商不同 → 中间插一条居中分隔线。
  // 显示用 modelDisplayLabel 换成「供应商名 · 模型名」，不暴露内部 providerId（2026-11-16 用户反馈）。
  const shown = useMemo(
    () => withModelDividers(
      messages,
      (from, to) => `⇄ ${t('模型切换')}：${modelDisplayLabel(from, providers)} → ${modelDisplayLabel(to, providers)}`
    ),
    [messages, providers, language]
  );
  // 0.34.7 手机端只先画最近 PHONE_WINDOW 条：长会话（179 条、两千多步工具）一次全画完，手机上切会话要卡好几秒。
  // 更早的点顶部按钮再画；下标保持原样（data-midx、编辑跳转都按原下标找）。电脑端照旧全画。
  const [olderShown, setOlderShown] = useState(0);
  useEffect(() => { setOlderShown(0); }, [activeId]);
  const renderFrom = isPhone() ? Math.max(0, shown.length - PHONE_WINDOW - olderShown) : 0;
  // 0.37.0：系统自动消息（监听器 / 定时唤醒 / 后台任务）默认折起，点「展开全文」看原文。
  // 监听器事件的正文可能很长（issue 正文），铺满一屏会把人自己发的消息挤走。
  const [openAuto, setOpenAuto] = useState(null);
  useEffect(() => { setOpenAuto(null); }, [activeId]);

  // 贴底滚动期间临时关掉 content-visibility 的收尾函数（幂等）。
  // 存 ref 是为了让「再点一次」和「组件卸载」都先把上一轮收尾：上一轮的定时器若迟到，
  // 会把这一轮刚加上的 cv-off 摘掉 → 又按 400px 估计滚 → 又停在半路。
  const cvOffReleaseRef = useRef(null);
  useEffect(() => () => { cvOffReleaseRef.current?.(); }, []); // 卸载时摘掉（DOM 一起没了，但定时器要清）

  // 只有用户本来就在底部附近才自动跟随；往上看历史时保持不动（判定逻辑与拆分前一致）
  const setShowJump = jumpFlag.set; // 0.35.1：箭头显隐只刷新箭头自己（见 lib/flag-store.mjs）
  const handleScroll = (e) => {
    const el = e.currentTarget;
    const stuck = el.scrollHeight - el.scrollTop - el.clientHeight < 80;
    stickRef.current = stuck;
    if (jumpingRef.current) { if (stuck) setShowJump(false); }
    else setShowJump(!stuck);
  };
  // 一键回到底部：平滑滚动，立刻隐藏按钮（滚动事件里会再兜底校正）。
  // 0.33.3 用户实测「滚到半路就停」的根因：消息行带 content-visibility:auto（styles.css 的 .cv-auto），
  // 屏幕外的行只按 400px 占位，而一条含大标题/表格的 AI 回答真实高度有 1500-2500px
  // → scrollHeight 被严重低估 → 平滑滚到「假底部」停住；停稳后视口内消息按真实内容撑开，人又离底部很远
  // （消息越长越明显）。所以：滚动期间给容器挂 .cv-off，让所有行按真实高度参与布局，量到真 scrollHeight 再滚。
  // 摘掉 .cv-off 后高度不会缩回去——contain-intrinsic-size:auto 已把这一轮实测的真实高度记住了。
  const jumpToBottom = () => {
    const el = scrollRef.current;
    if (!el) { jumpingRef.current = false; return; } // 没有滚动容器：别留下「动画中」的悬空状态
    // 上一轮（若有）先收尾：它的定时器/scrollend 若迟到，会把这一轮刚加的 cv-off 摘掉。
    // 必须在置 jumpingRef=true **之前**调：release 里会把它复位成 false，
    // 顺序反了就变成「正在平滑滚动，但 jumpingRef 是 false」→ 滚动事件会把箭头又弹出来。
    cvOffReleaseRef.current?.();
    stickRef.current = true;
    jumpingRef.current = true;
    setShowJump(false);
    el.classList.add('cv-off');
    let released = false;
    let timer = 0;
    const release = () => {
      if (released) return; // 幂等：scrollend / 兜底定时器 / 卸载 三条路径谁先到谁干活
      released = true;
      clearTimeout(timer);
      el.removeEventListener('scrollend', release);
      el.classList.remove('cv-off'); // 必须摘：留着等于整条会话永久全量渲染，长会话滚动会卡
      if (cvOffReleaseRef.current === release) cvOffReleaseRef.current = null;
      jumpingRef.current = false;
      // 摘掉后高度理论上不变（已记住实测值），但字体/图片可能正好在这一刻才落位：
      // 只要用户还在跟随态就再贴一次底；已经贴底时这句是 no-op，不会造成可见跳动。
      if (stickRef.current) el.scrollTop = el.scrollHeight;
    };
    cvOffReleaseRef.current = release;
    // 兜底定时器先挂上，再排 rAF：下面任何一步抛异常都不会把 .cv-off 永久留在容器上
    // （永久留着 = 整条会话全量渲染，长会话每帧多排 14k 节点，滚动会明显发卡）。
    // 时长必须盖住整段平滑滚动——实测 Chromium 的 smooth 与距离无关，
    // 3.6 万 px 和 21.6 万 px 都是 ~1500ms 停住（见 .tmp 验证），所以给 1600ms。
    // 本来就在底部时不会产生滚动、scrollend 不来；系统开了「减少动效」时 smooth 被降级成
    // 瞬间跳，同样可能不来——这两种情况都靠这个定时器兜底。
    timer = setTimeout(release, 1600);
    try {
      el.addEventListener('scrollend', release, { passive: true });
      // 等一帧再滚：class 刚加上，浏览器还没重新布局，同一任务里读到的 scrollHeight 仍是旧的估计值。
      requestAnimationFrame(() => {
        if (released) return; // 这一帧到来前已被收尾（重新点过 / 容器被卸载）
        el.scrollTo({ top: el.scrollHeight, behavior: 'smooth' });
        // 本来就在底部（连点/已在底部）：不会产生滚动，也就没有 scrollend，不必白等那 1.6s
        if (el.scrollHeight - el.scrollTop - el.clientHeight < 2) release();
      });
    } catch (err) {
      release(); // 异常路径也一定摘掉 .cv-off，再把错误抛回去（不吞，免得掩盖真 bug）
      throw err;
    }
  };
  // CU 迷你窗 / 容器缩放用的轻量瞬时贴底：挂 .cv-off 等一帧按真实高度贴底后立即摘掉。
  const snapToBottomInstant = () => {
    const el = scrollRef.current;
    if (!el) return;
    cvOffReleaseRef.current?.();
    stickRef.current = true;
    jumpingRef.current = true;
    setShowJump(false);
    el.classList.add('cv-off');
    let released = false;
    let rafId = 0;
    const release = () => {
      if (released) return;
      released = true;
      if (rafId) cancelAnimationFrame(rafId);
      el.classList.remove('cv-off');
      if (cvOffReleaseRef.current === release) cvOffReleaseRef.current = null;
      jumpingRef.current = false;
      if (stickRef.current) el.scrollTop = el.scrollHeight;
    };
    cvOffReleaseRef.current = release;
    try {
      rafId = requestAnimationFrame(() => {
        rafId = 0;
        if (released) return;
        el.scrollTop = el.scrollHeight;
        release();
      });
    } catch (err) {
      release();
      throw err;
    }
  };
  // 进入 CU 迷你窗时立即贴底，并在 Electron setBounds 重排完成后补一次二次贴底。
  useEffect(() => {
    let cuTimer = 0;
    const onCuMiniEnter = () => {
      snapToBottomInstant();
      clearTimeout(cuTimer);
      cuTimer = setTimeout(() => { snapToBottomInstant(); }, 140);
    };
    window.addEventListener('fc-cu-mini-enter', onCuMiniEnter);
    return () => {
      clearTimeout(cuTimer);
      window.removeEventListener('fc-cu-mini-enter', onCuMiniEnter);
    };
  }, [scrollRef, stickRef, jumpingRef, jumpFlag]);
  // 滚动容器尺寸变化（窗口缩放、进出 CU 迷你窗）且原本在底部时自动保持贴底。
  useEffect(() => {
    const el = scrollRef.current;
    if (!el || typeof ResizeObserver === 'undefined') return;
    const ro = new ResizeObserver(() => {
      if (stickRef.current && !jumpingRef.current) {
        el.scrollTop = el.scrollHeight;
        setShowJump(false);
      }
    });
    ro.observe(el);
    return () => { ro.disconnect(); };
  }, [scrollRef, stickRef, jumpingRef, jumpFlag]);
  // 点消息上的「编辑」先回到那条消息：滚动到视口中央 + 金圈高亮，再回填输入框。
  // 与回到底部相反的方向：跳去历史消息必须主动退出跟随态（stickRef=false），
  // 否则流式输出下一帧就把视口拽回底部，用户根本看不到自己正在编辑哪条。
  // cv-off 同 jumpToBottom：屏幕外的行按 400px 占位，不挂 .cv-off 量/滚都会停在半路。
  const jumpToMessage = (idx) => {
    const el = scrollRef.current;
    if (!el) return;
    const target = el.querySelector(`[data-midx="${idx}"]`);
    if (!target) return;
    // 高亮每次点击都重放：先摘 class，强制重绘再挂回（同一元素连点两次也要闪）
    target.classList.remove('fc-msg-flash');
    void target.offsetWidth;
    target.classList.add('fc-msg-flash');
    const host = el.getBoundingClientRect();
    const box = target.getBoundingClientRect();
    // 已经完整在视口内就不动滚动条（只高亮），避免无谓的滚动跳动
    if (box.top >= host.top && box.bottom <= host.bottom) return;
    cvOffReleaseRef.current?.();
    stickRef.current = false; // 离开跟随态：流式输出不再抢滚动条（与手动往上滚同一语义）
    jumpingRef.current = true; // 滚动期间不弹「回到底部」箭头
    setShowJump(false);
    el.classList.add('cv-off');
    let released = false;
    let timer = 0;
    const release = () => {
      if (released) return; // 幂等：scrollend / 兜底定时器 / 卸载 三条路径谁先到谁干活
      released = true;
      clearTimeout(timer);
      el.removeEventListener('scrollend', onScrollEnd);
      el.classList.remove('cv-off'); // 必须摘：留着等于整条会话永久全量渲染
      if (cvOffReleaseRef.current === release) cvOffReleaseRef.current = null;
      jumpingRef.current = false;
      setShowJump(true); // 停在历史消息处、不在底部：「回到底部」箭头要回来
    };
    cvOffReleaseRef.current = release;
    timer = setTimeout(release, 1600); // 与 jumpToBottom 同款兜底：smooth 不来 scrollend 时也收尾
    // armed 门：点击**之前**别人滚动（探针设 scrollTop / 流式跟随每帧贴底）残留的 scrollend
    // 是异步补发的，会落在监听注册之后、rAF 之前——不挡住它 release 就提前跑完，
    // rAF 里 `if (released) return` 会把 scrollIntoView 整个跳掉（真机自检 2791→2791 的根因）。
    let armed = false;
    const onScrollEnd = () => { if (armed) release(); };
    try {
      el.addEventListener('scrollend', onScrollEnd, { passive: true });
      // 等一帧再滚：class 刚加上，浏览器还没按真实高度重排（同 jumpToBottom 的理由）
      requestAnimationFrame(() => {
        if (released) return;
        armed = true;
        target.scrollIntoView({ behavior: 'smooth', block: 'center' });
      });
    } catch (err) {
      release(); // 异常路径也一定摘掉 .cv-off
      throw err;
    }
  };
  return (
    <div className="flex-1 min-h-0 flex" data-testid="message-host">
      {/* 消息滚动列：验收单浮层 absolute 覆盖在本列内，不占布局宽度 */}
      <div className="relative min-w-0 flex-1">
      <div ref={scrollRef} data-testid="message-scroll" className="h-full overflow-y-auto overflow-x-hidden overscroll-contain px-5 pt-4 pb-6"
        onScroll={handleScroll}>
        {/* 优雅居中聊天列：宽屏收窄至 800px，CU 迷你窗自动回落 100% */}
        <div className="fc-chat-col space-y-5">
          {renderFrom > 0 && (
            <div className="flex justify-center">
              <button type="button" data-testid="show-older" onClick={() => setOlderShown((n) => n + PHONE_WINDOW)}
                className="rounded-full border border-lift/10 px-4 py-1.5 text-[12px] text-[rgb(var(--fc-muted,155_149_138))] hover:border-gold/40 hover:bg-lift/[0.05] hover:text-ink transition-[color,background-color,border-color,transform] duration-150 active:scale-[0.98] focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-gold/50">
                {t('显示更早的 {n} 条消息', { n: renderFrom })}
              </button>
            </div>
          )}
          {shown.map((m, i) => {
            if (i < renderFrom) return null;
            // React 身份键：绝不能用数组下标——切会话时两条会话的消息数组重叠，
            // 下标相同会让 React 复用组件实例，ProcessTimeline 的展开 state 就被跨会话继承，
            // 表现为「切回来所有过程全收起」（round9 用户实测根因之②）。
            // 会话 id 始终参与身份：旧 JSON 可能没有 id，且不同会话可能有相同开头。
            // 整条消息及其 Timeline/TodoHistoryRow 等子树均随会话切换重建，避免继承展开/分页状态。
            const mk = JSON.stringify([activeId ?? null, m.mid || m.id || `local-${m.role}-${m.startedAt || ''}-${String(m.content || '').slice(0, 24)}-${i}`]);
            return (
          m.role === 'notice' ? (
            <div key={mk} data-testid={m.kind === 'model-switch' ? 'model-switch-notice' : undefined}
              className={`flex items-center gap-3 py-1 text-[11px] ${m.kind === 'model-switch' ? 'text-goldSoft/70' : 'text-mute/60'}`}>
              <span className="h-px flex-1 bg-edge" />
              <span className="max-w-[80%] text-center whitespace-pre-wrap">{m.content}</span>
              <span className="h-px flex-1 bg-edge" />
            </div>
          ) : m.role === 'user' ? (() => {
            // 0.37.0：系统自动写入的消息（监听器事件 / 定时唤醒 / 后台任务通知）不是用户打的字：
            // 给一个来源标识、默认折起正文，也不提供「编辑并从这条重开」（重发一条系统消息没有意义）。
            const autoKind = m.source === 'listener-event' ? 'listener'
              : m.source === 'scheduled-wakeup' ? 'wake'
                : m.source === 'background-task' ? 'background' : null;
            if (autoKind) {
              const text = splitAttachmentBlock(m.content).text;
              const open = openAuto === i;
              const label = autoKind === 'listener' ? t('监听器') : autoKind === 'wake' ? t('定时唤醒') : t('后台任务');
              const icon = autoKind === 'listener' ? '👂' : autoKind === 'wake' ? '⏰' : '⏱';
              return (
                <div key={mk} data-midx={i} data-testid="auto-message" data-auto-kind={autoKind} className="group flex flex-col items-start">
                  <div className="w-full max-w-[85%] rounded-xl border border-gold/25 bg-gold/[0.05] px-3.5 py-2">
                    <div className="flex items-center gap-1.5 text-[11px] text-goldSoft/90">
                      <span aria-hidden="true">{icon}</span>
                      <span>{label}</span>
                      <span className="text-mute/50">{t('（系统自动消息）')}</span>
                    </div>
                    <div className={`mt-1.5 whitespace-pre-wrap break-words text-[12.5px] leading-relaxed text-ink/85 ${open ? '' : 'max-h-24 overflow-hidden'}`}>
                      {text}
                    </div>
                    <div className="mt-1 flex items-center gap-2">
                      <button onClick={() => setOpenAuto(open ? null : i)}
                        className="rounded-md px-1 py-0.5 text-[11px] text-mute/60 hover:text-goldSoft transition-colors">
                        {open ? t('收起') : t('展开全文')}
                      </button>
                      <button title={t('复制')} onClick={() => y?.copyText?.(text)}
                        className="p-1 rounded-md text-mute/50 hover:text-goldSoft hover:bg-lift/5 transition-colors"><IconCopy /></button>
                    </div>
                  </div>
                </div>
              );
            }
            const u = splitAttachmentBlock(m.content);
            const wf = parseWorkflowPrompt(u.text);
            const wfText = wf ? (`/workflow ${wf.task}`.trim()) : null;
            // 技能段：展示时摘掉内部 read_playbook 指令，只剩 chip；复制/编辑还原成 /id token
            const sk = parseSkillSegments(u.text);
            const typedSk = m.pasted?.length ? parseSkillSegments(m.typed || '') : null;
            const hasSkills = !wf && sk.skills.length > 0;
            const restoreText = m.pasted?.length
              ? [typedSk?.tokenText, ...(m.pasted || [])].filter((x) => String(x || '').trim()).join('\n\n')
              : (wf ? wfText : (sk.skills.length ? sk.tokenText : u.text));
            const keepTurns = shown.slice(0, i).filter((x) => x.role === 'user' && !x.steer).length;
            // Steer 气泡：不是会话历史，只展示「已注入当前回合」；不给编辑/回退入口
            if (m.steer) {
              return (
                <div key={mk} className="flex flex-col items-start gap-1 border-l-2 border-gold/70 pl-3" data-testid="steer-bubble">
                  <div className="inline-flex items-center gap-1.5">
                    <span className="badge bg-gold/20 text-goldSoft border border-gold/50">Steer</span>
                    <span className="text-[10px] text-mute/60">{t('已注入当前回合')}</span>
                  </div>
                  <div className="max-w-[82%] whitespace-pre-wrap break-words rounded-[16px] rounded-bl-[6px] border border-gold/25 bg-gold/[0.06] px-3.5 py-2.5 text-[14px] leading-[1.65] text-ink/90">
                    {m.content}
                  </div>
                </div>
              );
            }
            return (
              <div key={mk} data-midx={i} className={`group flex flex-col items-end ${i >= shown.length - 2 ? 'fc-msg-in' : ''}`}>
                {/* 0.41.3：只有图片（没打字）的消息——没有正文就不画空气泡，只展示附件（以前玻璃气泡里是空的） */}
                {(u.text || m.pasted?.length || wf || hasSkills) ? (
                <div className={`glass-bubble max-w-[82%] rounded-[16px] rounded-br-[6px] px-4 py-2.5 text-[14px] break-words leading-[1.65] ${wf || m.pasted?.length || hasSkills ? '' : 'whitespace-pre-wrap'}`}>
                  {m.pasted?.length ? (
                    <div className="min-w-0">
                      {m.typed ? (typedSk.skills.length ? (
                        <div className="min-w-0">
                          <SkillChips skills={typedSk.skills} />
                          {typedSk.text ? <div className="mt-2 whitespace-pre-wrap break-words">{typedSk.text}</div> : null}
                        </div>
                      ) : <div className="whitespace-pre-wrap">{m.typed}</div>) : null}
                      {m.pasted.map((text, k) => <PastedTextBlock key={k} text={text} />)}
                    </div>
                  ) : wf ? (
                    // Workflow：金色符号 + 标题，正文另起一行；不用药丸/边框，原始指令折叠区低调内滚
                    <div className="min-w-0">
                      <div className="flex items-center gap-1.5">
                        <span aria-hidden="true" className="text-[12px] leading-none text-goldSoft/90 [text-shadow:0_0_10px_rgba(227,197,107,0.35)]">✦</span>
                        <span className="fc-title text-[14px] leading-none">Workflow</span>
                      </div>
                      <div className="mt-2 text-[13.5px] leading-relaxed text-ink/90 break-words">{wf.task || t('多 agent 并行执行')}</div>
                      {openWorkflowRaw === i ? (
                        <div className="mt-2.5 max-h-36 overflow-y-auto border-t border-gold/15 pt-2 pr-1 text-[11px] leading-relaxed text-mute/70 whitespace-pre-wrap break-words">
                          {u.text}
                        </div>
                      ) : null}
                    </div>
                  ) : hasSkills ? (
                    <div className="min-w-0">
                      <SkillChips skills={sk.skills} />
                      {sk.text ? <div className="mt-2 whitespace-pre-wrap break-words">{sk.text}</div> : null}
                    </div>
                  ) : u.text}
                </div>
                ) : null}
                <UserAttachments files={u.files} onOpen={onOpenArtifact} />
                <div className="mt-1 flex items-center gap-0.5 opacity-0 group-hover:opacity-100 group-focus-within:opacity-100 transition-opacity duration-150">
                  {wf ? (
                    <button title={openWorkflowRaw === i ? t('收起原始指令') : t('查看原始指令')}
                      onClick={() => setOpenWorkflowRaw((v) => (v === i ? null : i))}
                      className="p-1 rounded-md text-mute/45 hover:text-ink hover:bg-lift/[0.06] transition-[color,background-color,transform] duration-150 active:scale-95 focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-gold/50"><IconChevron /></button>
                  ) : null}
                  <button title={t('复制')} onClick={() => y?.copyText?.(restoreText)}
                    className="p-1 rounded-md text-mute/45 hover:text-ink hover:bg-lift/[0.06] transition-[color,background-color,transform] duration-150 active:scale-95 focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-gold/50"><IconCopy /></button>
                  {allowEdit ? (
                    <button title={t('编辑并从这条重开')}
                      onClick={() => {
                        jumpToMessage(i); // 先回到那条消息（滚动+高亮），再回填输入框
                        const rawIdx = messages.indexOf(m);
                        const editIdx = rawIdx >= 0 ? rawIdx : i;
                        if (m.pasted?.length) {
                          onEditMessage(editIdx, typedSk?.tokenText || m.typed || '', keepTurns, u.files, m.pasted);
                        } else {
                          onEditMessage(editIdx, restoreText, keepTurns, u.files, null);
                        }
                      }}
                      className="p-1 rounded-md text-mute/45 hover:text-ink hover:bg-lift/[0.06] transition-[color,background-color,transform] duration-150 active:scale-95 focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-gold/50"><IconEdit /></button>
                  ) : null}
                  {onRewindFiles ? (
                    <button title={t('恢复文件到这条消息之前')} onClick={() => onRewindFiles(keepTurns)}
                      className="p-1 rounded-md text-mute/45 hover:text-ink hover:bg-lift/[0.06] transition-[color,background-color,transform] duration-150 active:scale-95 focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-gold/50"><IconRewind /></button>
                  ) : null}
                </div>
              </div>
            );
          })() : (
            /* AI 回答去气泡：无底色卡片，仅左侧金竖线（错误消息换红线）区分 */
            <div key={mk} className={`w-full border-l-2 pl-4 transition-colors duration-200 cv-auto group py-0.5 text-[14px] ${i >= shown.length - 2 ? 'fc-msg-in' : ''} ${m.error ? 'border-red-500/50' : m.interrupted ? 'border-gold/30' : 'border-lift/[0.07]'}`}>
              <ProcessTimeline msg={m} sessionId={activeId} />
              {/* 验收单：最新一份钉在右上角面板；这里只在旧回合留一行只读摘要（同一份不渲染两次） */}
              {latestTodo?.index === i ? null : <TodoHistoryRow msg={m} />}
              {m.streaming && m.workflow ? <WorkflowLiveCard data={m.workflow} sessionId={activeId} providers={providers}
                onRecover={(text) => onSendRecover(text)}
                onOpenStep={(s) => onOpenStep(s)} /> : null}
              {m.interrupted && !m.error && (
                <div className="mb-1.5 inline-flex items-center gap-1.5 text-[11px] text-mute/80">
                  <svg aria-hidden="true" width="11" height="11" viewBox="0 0 24 24" fill="currentColor" className="text-mute/70"><rect x="6" y="5" width="4" height="14" rx="1.2" /><rect x="14" y="5" width="4" height="14" rx="1.2" /></svg>
                  {t('已中断 · 输出已保留')}
                </div>
              )}
              {/* 0.33.7：回答过的提问收成一行，放在正文上面（它发生在回复之前） */}
              {!m.streaming && m.trace?.length > 0 && <TraceBlock trace={m.trace} only="ask" />}
              {m.content && <AssistantMarkdown text={m.content} />}
              {m.streaming && (
                m.startedAt
                  ? <WorkingStatus startedAt={m.startedAt} label={m.activityLabel} tone={m.activityTone || 'activity'} className="mt-2" />
                  : (
                    <span className="inline-flex gap-1 items-center h-4 mt-1">
                      <span className="w-1.5 h-1.5 rounded-full bg-goldSoft fc-compact-dot" style={{ animationDelay: '0ms' }} />
                      <span className="w-1.5 h-1.5 rounded-full bg-goldSoft fc-compact-dot" style={{ animationDelay: '180ms' }} />
                      <span className="w-1.5 h-1.5 rounded-full bg-goldSoft fc-compact-dot" style={{ animationDelay: '360ms' }} />
                    </span>
                  )
              )}
              {m.error && (
                <div className="text-red-300">
                  <div className="font-medium mb-1">{t('出错了')}</div>
                  <div className="text-xs leading-relaxed">{m.error}</div>
                  {/* 恢复键在工作流卡片底栏（只在中断/失败时出现）；这里只留说明文字 */}
                </div>
              )}
              {/* 出错的回合也可能是「工作流跑完了、总结被打断」：trace 照样要渲染（否则卡片/证据全看不到） */}
              {!m.streaming && m.trace?.length > 0 && <TraceBlock trace={m.trace} only="cards" onRecover={(text) => onSendRecover(text)} onOpenStep={(s) => onOpenStep(s)} />}
              <ArtifactChips artifacts={collectArtifacts(m.trace)} activePath={artifactPath} onOpen={onOpenArtifact} />
              {!m.streaming && m.content ? (
                <div className="mt-1.5 flex items-center gap-1 opacity-0 group-hover:opacity-100 group-focus-within:opacity-100 transition-opacity duration-150">
                  <CopyReplyButton text={m.content} onCopy={(txt) => y?.copyText?.(txt)} />
                </div>
              ) : null}
            </div>
          ));
          })}
          {/* 回合中途提问卡（实时）：在消息流末尾；回答后本回合继续，历史卡由 assistant.trace 还原 */}
          {askCards.map((card) => (
            <AskUserCard key={card.callId} payload={card}
              onSubmit={onAskUserAnswer ? ({ selected, text }) => onAskUserAnswer(card.callId, { selected, text }) : null} />
          ))}
          {/* 上下文压缩：作为**正文流里的一条分隔线**（CC/ZCode 观感）。
              放在消息末尾而不是输入框上方——压缩是会话事件，改的是这条会话的历史，
              完成后那条线要留在历史里，让人回头能看见「这里压过一次、上下文为什么变短」。
              自动压缩不落 notice（只有手动 /compact 落），所以 done 态必须自己渲染。 */}
          <CompactionStatus state={compaction} lang={language} />
        </div>
      </div>
      {/* 不在底部时：底部居中的回到底部箭头（不挡输入框、不压 WorkingStatus） */}
      <JumpToBottom flag={jumpFlag} onClick={jumpToBottom} />
      {/* 验收单浮层：absolute 覆盖在消息列右上角，不占宽、不随消息滚动；
          透明区域 pointer-events-none（可穿透滚动），只有卡片/chip 可交互。 */}
      {/* 0.33.5：后台任务胶囊放在验收单上面（同一个右上角浮层列） */}
      <TodoPanel items={latestTodo?.items || []} error={latestTodo?.error || null} sessionId={activeId}
        live={latestTodo ? latestTodo.live : true}
        top={activeId ? <BgTasksPanel y={y} sessionId={activeId} onOpenStep={onOpenStep} /> : null} />
      </div>
    </div>
  );
}

// 0.34.6 打字回显提速：消息树是大头（长会话上千节点），memo 掉「敲一个键整棵树重调和」——
// props 里值类型（messages/activeId/artifactPath/showJump/openWorkflowRaw…）浅比较即可挡住键击，
// 回调由 App 侧 latest-ref 包装保持引用稳定（见 App.jsx 的 msgApi）。流式/切会话等真变化照常触发。
// 0.35.1「回到底部」箭头单独订阅开关：底部附近滑动时它反复显隐，只重渲染这一个按钮，
// 不再连带 App 和整个消息列表（用户 434 条消息的会话以前每次约 200ms，底部滑动明显卡）。
function JumpToBottom({ flag, onClick }) {
  const show = useFlag(flag);
  if (!show) return null;
  return (
    <button type="button" data-testid="scroll-bottom" onClick={onClick} title={t('回到底部')} aria-label={t('回到底部')}
      className="absolute bottom-2 left-1/2 z-20 flex h-[30px] w-[30px] -translate-x-1/2 items-center justify-center rounded-full border border-gold/45 bg-cardHover/80 text-goldSoft shadow-lg backdrop-blur-md transition-[background-color,border-color,color,transform,opacity] duration-150 motion-reduce:transition-none hover:border-gold hover:bg-gold/20 hover:text-ink active:scale-95 focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-gold/60">
      <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round"><path d="M12 5v14M5 12l7 7 7-7" /></svg>
    </button>
  );
}

export default React.memo(MessageList);
