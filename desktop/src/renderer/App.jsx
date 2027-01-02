// DeepSeek 式对话主界面：左栏品牌 + 会话列表，中央聊天流（工具调用渲染富卡片）
// 仅两个视图：「对话」（默认）与「模型设置」（左下角齿轮进入）
// 拆分后 App 只保留状态 / effects / handler 与编排；展示与弹层在 components/ 下按职责分开。
import React, { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { createFlag } from './lib/flag-store.mjs';
import SettingsPage from './pages/SettingsPage.jsx';
// 0.42.1 Super-Agent 独立整页（page === 'superagent'）：不再走右栏 tab
import SuperAgentPage from './pages/SuperAgentPage.jsx';
import { useApprovalQueue } from './lib/use-approval-queue.mjs';
import { useQueueAndRewind } from './lib/use-queue-and-rewind.mjs';
import { api } from './lib/ui.jsx';
import { shouldReloadSessionFromDisk } from './lib/session-restore.mjs';
import { reattachedRun } from './lib/agent-resume.mjs';
import { filterAskCardsByTrace, hideAskTracesForCards } from './lib/ask-cards.mjs';
import { RightRail } from './chat/RightRail.jsx';
// 0.32.0 右栏多标签归约（产物 / 内嵌浏览器 / 子代理并存）
import { emptyRail, openRailTab, activateRailTab, closeRailTab, shouldShowRail, activeRailTab, patchRailTab, railForSession, snapshotRail, ensureBrowserRailTab, browserRailOpen, openLauncherTab, chooseFromLauncher } from './lib/rail-tabs.mjs';
import { shouldShowStepPanel } from './lib/panel-visibility.mjs';
// 0.43.0：两条右栏的宽度分配（纯函数）+ 窗口宽度（行宽 = 窗口 − 侧栏）
import { planTwoRailLayout } from './lib/panel-layout.mjs';
import { useWindowWidth } from './lib/use-window-width.mjs';
import { LIGHTBOX_EVENT } from './lib/lightbox.mjs';
// 0.41.3：发送闸门（只有图片也能发） + 上下文用量按会话缓存（切会话立刻有值）的纯函数
import { hasSendableContent, composeFinalText } from './lib/send-gate.mjs';
import { getCtxStats, putCtxStats, dropCtxStats, ctxRefreshDelay } from './lib/ctx-stats-cache.mjs';
import { getTokenSpeed, dropTokenSpeed } from './lib/token-speed.mjs';
// 双语：t() 在英文模式查词典、中文模式原样返回；useLanguage() 只负责切换语言时触发重渲染
import { t } from './i18n/core.mjs';
import { useLanguage } from './i18n/index.jsx';
import { readCachedTheme } from './lib/theme.mjs';
import {
  modelIdsOf, prettyTitle, baseName, expandSkill, modelDisplayLabel,
  parseWatchCommand,
  formatEvery
} from './lib/app-helpers.mjs';
import TitleBar from './components/TitleBar.jsx';
import Sidebar from './components/Sidebar.jsx';
import ChatHeader from './components/ChatHeader.jsx';
import MessageList from './components/MessageList.jsx';
import EmptyState from './components/EmptyState.jsx';
import Composer from './components/Composer.jsx';
import Dialogs from './components/Dialogs.jsx';
import RewindFilesDialog from './components/RewindFilesDialog.jsx';
import { IDLE as COMPACTION_IDLE, reduce as reduceCompaction } from './lib/compaction.mjs';
import { SIDEBAR_UPDATE_INITIAL, reduceSidebarUpdateEvent } from './lib/sidebar-update.mjs';
import ImageLightbox from './components/ImageLightbox.jsx';
import SplitChatPane from './components/SplitChatPane.jsx';
// 兼容原来的模块出口（外部若按旧路径取这两个函数/组件仍可用）
export { needsFirstRunSetup, formatDemoAuditSummary } from './lib/app-helpers.mjs';
export { default as FirstRunCard } from './components/FirstRunCard.jsx';

import ChatStatusBanners from './components/ChatStatusBanners.jsx';
import { railKeyOf, collapsedInMap, unwrapIpc, deriveDraftRunners } from './lib/app-runtime-helpers.mjs';
import { holdsQueue } from './lib/queue-steer.mjs';
import {
  formatWatchAddedNotice,
  insertBeforeStreaming,
  applySlashChoice,
  resolveSubagentTarget
} from './app/app-helpers.mjs';
import { runLongCommand, runWakeCommand, runWatchList, runWatchStop } from './app/slash-commands.mjs';
import { useAppShortcuts } from './app/use-app-shortcuts.mjs';
import { useRemoteSync } from './app/use-remote-sync.mjs';
import { useProjectSessions } from './app/use-project-sessions.mjs';
import { useAppBoot } from './app/use-app-boot.mjs';
import { useSessionLifecycle } from './app/use-session-lifecycle.mjs';
import { dispatchAgentEventRest } from './app/use-agent-events.mjs';
import { useSplitView } from './app/use-split-view.mjs';
import { useChatSend } from './app/use-chat-send.mjs';
import { useSuperAgentSync } from './app/use-super-agent-sync.mjs';
import { useChromeHelpers } from './app/use-chrome-helpers.mjs';
import SplitDropOverlay from './app/SplitDropOverlay.jsx';

export default function App() {
  if (typeof window !== 'undefined') window.__appRenders = (window.__appRenders || 0) + 1; // 探针计数（滚动 / 打字卡顿定位用）
  const y = api(); // window.finalcheck（浏览器直开时为空 → 仅壳）
  useLanguage(); // 订阅语言状态：设置页切换语言后整棵界面重渲染（t() 读的是最新语言）
  const [page, setPage] = useState('chat');
  const pageRef = useRef(page);
  pageRef.current = page;
  // 0.35：自己发起过的回合（runId）。手机和电脑各收一份结束包，自己的那份不当成「别人的回合」
  const ownRunIdsRef = useRef(new Set());
  // 会话侧栏折叠：开关做在标题栏的 FC logo 上（悬停显示侧栏图标，点一下收起/展开）。
  // 状态记在 localStorage，重启保持；侧栏收起后正文拿回 212px。
  const [sidebarCollapsed, setSidebarCollapsed] = useState(() => {
    try { return localStorage.getItem('fc.sidebarCollapsed') === '1'; } catch { return false; }
  });
  const toggleSidebar = () => setSidebarCollapsed((v) => {
    const next = !v;
    try { localStorage.setItem('fc.sidebarCollapsed', next ? '1' : '0'); } catch { /* 忽略 */ }
    return next;
  });
  // 右栏宽度计算要读「侧栏当前真实宽度」，而不是折叠状态的真假值——
  // 否则折叠瞬间 sidebarWidth 从 212 直接跳到 0，右栏会跟着跳一下，
  // 和侧栏的 220ms 过渡对不上。用 ResizeObserver 跟随实际像素。
  const [sidebarPx, setSidebarPx] = useState(() => {
    try { return localStorage.getItem('fc.sidebarCollapsed') === '1' ? 0 : 212; } catch { return 212; }
  });
  useEffect(() => {
    if (typeof ResizeObserver === 'undefined') return undefined;
    // Sidebar 是函数组件（没转 forwardRef），直接按类名取它的根节点；
    // 侧栏只在 chat 页挂载，所以依赖 page 重新绑定。
    const el = document.querySelector('.fc-sidebar');
    if (!el) return undefined;
    setSidebarPx(Math.round(el.getBoundingClientRect().width));
    const ro = new ResizeObserver((entries) => {
      const w = Math.round(entries[0]?.contentRect?.width || 0);
      setSidebarPx((prev) => (prev === w ? prev : w));
    });
    ro.observe(el);
    return () => ro.disconnect();
  }, [page]);
  const [sessions, setSessions] = useState([]);       // 当前项目的会话 [{id,title,updatedAt,turns}]
  const [projects, setProjects] = useState([]);       // [{id,name,path,isDefault,sessionCount}]
  const [activeProjectId, setActiveProjectId] = useState(null);
  // 当前「所在会话/草稿」所属的项目：顶部 New Session 默认开在这里，
  // 不跟着侧栏展开/收起别的 Workspace 漂移；openSession / 新建草稿 / 切项目时写入。
  const [activeSessionProjectId, setActiveSessionProjectId] = useState(null);
  // 每个项目的会话缓存：{ [projectId]: sessions[] }。展开 Workspace 时按需拉一次；
  // 当前项目的刷新（发消息/归档/重命名/删除）同步写回这里的当前项目桶。
  const [projectSessions, setProjectSessions] = useState({});
  const projectSessionsRef = useRef({});       // 与 projectSessions 同步：异步回调里读最新缓存
  const loadingProjectsRef = useRef(new Set()); // 正在请求中的项目（防重复 IPC）
  const [activeId, setActiveId] = useState(null);     // 当前会话 ID（agentChat 第三参）
  // 0.43.0 分屏：把另一条会话拉到当前对话右侧。只存会话 id；面板自己读档、自己订阅那条会话的流，
  // 主对话这一整套状态一行不动。splitDrag = 正把侧栏会话行拖到对话区上方（显示「松开分屏」提示层）。
  const [splitId, setSplitId] = useState(null);
  const splitIdRef = useRef(null);
  splitIdRef.current = splitId;
  const [splitDrag, setSplitDrag] = useState(false);
  const splitDragDepth = useRef(0);
  const [messages, setMessages] = useState([]);       // 当前会话消息（含流式助手占位）
  const [input, setInput] = useState('');
  const [editing, setEditing] = useState(null); // {index, keepTurns}：编辑历史消息，发送后从该条重开
  const [planModes, setPlanModes] = useState({}); // 0.33.1 计划模式：{ [sessionId]: true }
  const planModesRef = useRef({});
  planModesRef.current = planModes;
  const [rewindBox, setRewindBox] = useState(null); // 0.33.0「恢复文件到这条消息之前」：{ keepTurns, plan, loading, applying, result, error }
  const [runningIds, setRunningIds] = useState({}); // 会话 id → 是否正在跑（多会话可同时跑）
  const [stoppingIds, setStoppingIds] = useState({}); // 会话 id → 已点停止、等待主进程收尾
  const [steeringIds, setSteeringIds] = useState({}); // 会话 id → 正在 Steer（中断旧回合 → 起新回合），按钮禁用
  const [sessCfg, setSessCfg] = useState({ providerId: '', model: '', effort: '' }); // 当前会话自己的模型配置
  const [effortPos, setEffortPos] = useState(null); // 拖动中的连续位置（0-4，可为小数；松手后按最近档位落库）
  const activeIdRef = useRef(null);   // 供异步回调判断「现在看的是哪个会话」
  const activeProjectIdRef = useRef(null); // 同上：异步回调里判断「当前项目」
  const activeSessionProjectIdRef = useRef(null); // 同上：当前会话/草稿的项目归属
  const runsRef = useRef(new Map());  // sid → { content, events, startedAt }（后台会话的实时流）
  const stoppedRef = useRef(new Set()); // 手动停止过的会话：屏蔽迟到的流式事件把消息变回 streaming
  const stoppingRef = useRef(new Set()); // 已发出停止请求的会话：阻止重复点击
  const steerRef = useRef(new Set()); // 正在 Steer 的会话：连点不能并发起两个新回合
  const pumpingRef = useRef(false);   // 正在消费队首 → 防止 effect 在 runningIds 落定前重复派发
  const turnOutcomeRef = useRef(new Map()); // sid → 上一轮收尾类型（ok/stopped/error）：stopped/error 不自动发队列
  const inflightRef = useRef(new Set()); // 仍在 send 里的会话：回合收尾前不自动发下一条（防旧 finally 清掉新一轮状态）
  const jumpingRef = useRef(false);   // 平滑回到底部动画中：滚动事件不要重新弹出箭头
  const [queueBySession, setQueueBySession] = useState({}); // 会话 id → 待发消息 FIFO：[{id,text,pasted,previews}]（必须先于 queueItems 声明）
  const busy = !!runningIds[activeId];
  const stopping = !!stoppingIds[activeId];
  const queueItems = queueBySession[activeId || 'draft'] || []; // 当前会话的排队消息（切会话各自独立）
  // 上下文压缩的进行中状态（idle/running/done/failed）：只表示「当前会话」的压缩，
  // 由主进程 compact-start/compact-end 事件驱动，手动 /compact 另有本地兜底（reducer 幂等）。
  const [compaction, setCompaction] = useState(COMPACTION_IDLE);
  const compactionRef = useRef(COMPACTION_IDLE); // 异步回调（stop / runCompact）里读最新值
  const [askCards, setAskCards] = useState([]); // 回合中途提问卡（实时）：[{callId,sessionId,question,options,multiSelect,status,...}]
  const askCardsRef = useRef([]); // 与 askCards 同步：回合收尾/停止回调里读最新值
  const [confirmBox, setConfirmBox] = useState(null); // 自定义确认框：{text, resolve}
  const [browserFirstUseNote, setBrowserFirstUseNote] = useState(false); // 浏览器首次使用提示条（一次性）
  const browserFirstUseShownRef = useRef(false);
  const [rowMenu, setRowMenu] = useState(null); // 会话右键菜单：{x,y,session,project}
  const [renameBox, setRenameBox] = useState(null); // {session,value}
  const [moveOpen, setMoveOpen] = useState(false);
  // 0.37.1：全屏遮罩（图片大图 / 重命名 / 确认 / 恢复文件）打开时，要求主进程把右栏的原生浏览器视图藏起来。
  // WebContentsView 画在渲染层上面，DOM 遮罩永远盖不住它（真机：大图和浏览器同时出现在页面、重命名弹窗旁还亮着网页）。
  const [lightboxOpen, setLightboxOpen] = useState(false);
  useEffect(() => {
    const onLightbox = (e) => setLightboxOpen(!!e.detail);
    window.addEventListener(LIGHTBOX_EVENT, onLightbox);
    return () => window.removeEventListener(LIGHTBOX_EVENT, onLightbox);
  }, []);
  useEffect(() => {
    // 用布尔值做依赖：重命名输入时值每敲一个字都变，不能每敲一下都发一次 IPC
    void y?.browserOverlay?.(lightboxOpen || !!renameBox || !!confirmBox || !!rewindBox);
  }, [lightboxOpen, !!renameBox, !!confirmBox, !!rewindBox, y]);
  // 工作区展开状态（{ [projectId]: boolean }）：可同时展开多个；当前项目默认展开，别的项目点开才展开。
  // undefined = 默认值（当前项目展开 / 其它项目折叠），显式 true/false 覆盖。
  const [expandedProjects, setExpandedProjects] = useState({});
  const [showAllSessions, setShowAllSessions] = useState({});     // 每个工作区：默认 5 条，Show more 展开
  const [showArchived, setShowArchived] = useState({});           // 每个工作区：归档会话默认隐藏，点 Archived 才展开
  const [permMode, setPermMode] = useState('ask'); // 'ask'=标准审批 | 'full'=完全权限（仿 ZCode）
  const [menu, setMenu] = useState(null); // 'perm' | 'model' | 'context' | null
  const [providerMenu, setProviderMenu] = useState(false); // 模型面板右侧的供应商列表
  const [cfg, setCfg] = useState(null);
  // 主题：先用本地缓存立即上屏（与 index.html 内联脚本同一个 key，避免闪白），
  // 等 config.json 读回来再以磁盘为准纠正。
  const [theme, setThemeState] = useState(() => readCachedTheme(typeof localStorage !== 'undefined' ? localStorage : null));
  // 事件回调（onAgentEvent 等）注册时只捕获一次闭包：要读最新供应商名必须走 ref，
  // 否则切了供应商之后回调里拿到的还是旧列表（模型名显示成内部 id 就是这样发生的）。
  const providersRef = useRef([]);
  useEffect(() => { providersRef.current = (cfg?.providers || []); }, [cfg]);
  const [cfgLoaded, setCfgLoaded] = useState(false);
  const [sidebarUpdate, setSidebarUpdate] = useState(SIDEBAR_UPDATE_INITIAL); // 侧栏金色 Update 按钮（0.29.4 起替代红点）
  // 首次使用向导状态由 useAppBoot 管理
  const [demoBusy, setDemoBusy] = useState(false);
  const [ctxStatsBySession, setCtxStatsBySession] = useState({});
  // 0.41.3：上下文用量按会话分开存（切回看过的会话当场就有值，不再先显示上一个会话的数字）
  const ctxStats = useMemo(() => getCtxStats(ctxStatsBySession, activeId), [ctxStatsBySession, activeId]);
  const writeCtxStats = useCallback((sessionId, stats) => {
    setCtxStatsBySession((map) => putCtxStats(map, sessionId, stats));
  }, []);
  const [tokenSpeedBySession, setTokenSpeedBySession] = useState({});
  const tokenSpeed = useMemo(() => getTokenSpeed(tokenSpeedBySession, activeId), [tokenSpeedBySession, activeId]);
  useEffect(() => {
    if (activeId == null) setTokenSpeedBySession((map) => dropTokenSpeed(map, null));
  }, [activeId]);
  const [attachments, setAttachments] = useState([]); // [{path,name,size,preview}]
  // 点评：先攒在输入框上方（带各自的截图附件），最后和正文一起发；按会话分开存，切会话不串。
  const [commentsBySession, setCommentsBySession] = useState({});
  const commentsKey = activeId || 'draft';
  const activeComments = commentsBySession[commentsKey] || [];
  const [pastedBlocks, setPastedBlocks] = useState([]); // 长粘贴文本块：[{id,text,lines,expanded}]（发送时并入正文）
  // 0.36.3 用户实测：在会话 A 输入框打了字没发，点会话 B，字还在 B 的输入框里（输入框只有一份全局状态）。
  // 每个会话各存一份草稿（正文 / 附件 / 粘贴块）：切走时存下，切回来恢复；没建会话的草稿页用 key=draft。
  // 编辑历史消息的状态（editing.index 指向旧会话的消息）切会话时也作废。
  // 用 layout effect：在浏览器绘制前换掉，不会闪一下旧会话的字。
  const composerDraftsRef = useRef(new Map());
  const composerLastRef = useRef({ key: 'draft', input: '', attachments: [], pastedBlocks: [] });
  useLayoutEffect(() => {
    const key = activeId || 'draft';
    const prev = composerLastRef.current;
    if (prev.key === key) return;
    if (String(prev.input || '').trim() || prev.attachments.length || prev.pastedBlocks.length) {
      composerDraftsRef.current.set(prev.key, { input: prev.input, attachments: prev.attachments, pastedBlocks: prev.pastedBlocks });
    } else composerDraftsRef.current.delete(prev.key);
    const next = composerDraftsRef.current.get(key) || { input: '', attachments: [], pastedBlocks: [] };
    composerDraftsRef.current.delete(key);
    setInput(next.input);
    setAttachments(next.attachments);
    setPastedBlocks(next.pastedBlocks);
    setEditing(null);
    composerLastRef.current = { key, ...next, justSwitched: true };
  }, [activeId]);
  useLayoutEffect(() => {
    const key = activeId || 'draft';
    // 切换那一次提交里 input 等还是旧会话的值：跳过这一次，等恢复后的值渲染出来再记
    if (composerLastRef.current.justSwitched) { composerLastRef.current = { ...composerLastRef.current, justSwitched: false }; return; }
    composerLastRef.current = { key, input, attachments, pastedBlocks };
  }, [activeId, input, attachments, pastedBlocks]);
  // 聊天区不在底部时显示「回到底部」按钮。0.35.1：不再是 App 级 state——底部附近滑动时箭头反复显隐，
  // 每次都让整个 App + 消息列表重渲染（用户长会话一次约 200ms，底部滑动卡顿的根因）。改成只有箭头自己订阅的小开关。
  const jumpFlagRef = useRef(null);
  if (!jumpFlagRef.current) jumpFlagRef.current = createFlag(false);
  const setShowJump = jumpFlagRef.current.set;
  const [stepView, setStepView] = useState(null); // 右侧子代理上下文面板：{sessionId, stepId, name, role}
  // ---- 0.43.0 右栏：每个会话都有自己的右栏，主对话与分屏各一列、并排同时可见（用户拍板） ----
  // 存的是 sessionId → rail（tabs / activeKey），草稿用 '' 键。以前是一条「会跟随会话的 rail」，
  // 切会话要手工存档 / 恢复（还踩过「事件早于 activeId 提交、新 tab 被当成旧会话存档」的坑）；
  // 改成按会话存之后，切会话不再搬数据，两个视图各读自己那一份，谁也不会覆盖谁。
  const railStoreRef = useRef(new Map());
  const [, setRailEpoch] = useState(0); // 存储变了 → 两个右栏视图重渲染（存储本身在 ref 里）
  const railFor = (sid) => railForSession(railStoreRef.current.get(railKeyOf(sid)) || null);
  const railUpdate = useCallback((sid, fn) => {
    const key = railKeyOf(sid);
    const cur = railStoreRef.current.get(key) || emptyRail();
    const next = snapshotRail(fn(cur));
    // 值没变就不写（patchRailTab 幂等时会返回同一份内容，省一次重渲染）
    if (JSON.stringify(next) === JSON.stringify(cur)) return;
    railStoreRef.current.set(key, next);
    setRailEpoch((e) => (e + 1) % 1e9);
  }, []);
  // 每栏自己的折叠状态（记本机）；老版本只有一个全局开关，没单独记录的会话沿用它
  const [railCollapsedBy, setRailCollapsedBy] = useState(() => {
    try {
      const raw = JSON.parse(localStorage.getItem('fc.railCollapsedBy') || '{}');
      if (raw && typeof raw === 'object' && !Array.isArray(raw)) return raw;
    } catch { /* 坏数据当没有 */ }
    let legacy = false;
    try { legacy = localStorage.getItem('fc.railCollapsed') === '1'; } catch { /* 隐私模式 */ }
    return { __default: legacy };
  });
  useEffect(() => {
    try { localStorage.setItem('fc.railCollapsedBy', JSON.stringify(railCollapsedBy)); } catch { /* 隐私模式 */ }
  }, [railCollapsedBy]);
  const railCollapsedRef = useRef(railCollapsedBy);
  railCollapsedRef.current = railCollapsedBy;
  const railCollapsedFor = (sid) => collapsedInMap(railCollapsedBy, sid);
  const setRailCollapsedFor = (sid, v) => setRailCollapsedBy((prev) => ({ ...prev, [railKeyOf(sid)]: !!v }));
  // 两条右栏的「期望宽度」是同一个用户偏好（拖任何一条都是在调它）；实际渲染多宽由 App 统一分配
  const [railDesired, setRailDesired] = useState(() => {
    try {
      const v = Number(localStorage.getItem('fc.railWidth'));
      return Number.isFinite(v) && v >= 300 ? Math.min(1280, Math.round(v)) : 620;
    } catch { return 620; }
  });
  const setRailDesiredPersist = useCallback((w) => {
    const n = Math.max(300, Math.min(1280, Math.round(Number(w) || 620)));
    setRailDesired(n);
    try { localStorage.setItem('fc.railWidth', String(n)); } catch { /* 隐私模式 */ }
  }, []);
  // 两条右栏都要空间、又不够同时展开时，优先给「你正在操作的那一栏」
  const [focusedPane, setFocusedPane] = useState('main');
  // 原生网页画面同一时刻只能挂在一栏：记录它现在归谁（UI 据此在另一栏显示「切过来」占位）
  const [panelOwner, setPanelOwner] = useState(null);
  const claimPanel = useCallback((sid) => {
    if (sid == null) return;
    setPanelOwner(String(sid));
    void Promise.resolve(y?.browserPanelSession?.(sid)).then(() => { void y?.railVisible?.(true, sid); }).catch(() => {});
  }, [y]);
  const [superAgentVisited, setSuperAgentVisited] = useState(false);
  useEffect(() => { if (page === 'superagent') setSuperAgentVisited(true); }, [page]);
  const refreshSessionsRef = useRef(null);
  const refreshProjectSessionsRef = useRef(null);
  const { superAgent, setSuperAgent, superAgentModel } = useSuperAgentSync({
    y, page, refreshSessionsRef, refreshProjectSessionsRef
  });
  // 0.39.0 P0：把 rail 认领到当前会话。（0.43.0 起右栏按会话存，不再需要「认领/存档」；
  // 原生画面归属统一由下面「从实际显示浏览器的槽位推导」的那个 effect 负责。）
  // 0.37.6：present_artifact 自动打开右栏的「本回合已打开过」记忆（同回合不反复抢）
  const artifactAutoRef = useRef({ runKey: '', path: '' });
  // 离开 / 换到别的会话时把上一栏的原生画面收掉（两栏各一条；认领统一走下面的推导）
  useLayoutEffect(() => {
    if (page !== 'chat' || activeId == null) return undefined;
    return () => { void y?.railVisible?.(false, activeId); };
  }, [activeId, page, y]);
  useLayoutEffect(() => {
    if (page !== 'chat' || splitId == null) return undefined;
    return () => { void y?.railVisible?.(false, splitId); };
  }, [splitId, page, y]);
  // 子代理面板只属于它绑定的那次对话：进设置/用量或切工作区（换会话）就置空，
  // 返回聊天时不会又自动弹回来（渲染侧另有 shouldShowStepPanel 兜底）。
  useEffect(() => {
    setStepView((cur) => (cur && !shouldShowStepPanel({ view: page, stepView: cur, activeSessionId: activeId }) ? null : cur));
  }, [page, activeId]);
  const [skills, setSkills] = useState([]); // 40 类方法论（slash 菜单）
  const [slashIndex, setSlashIndex] = useState(0);
  const [dragging, setDragging] = useState(false);
  const [compacting, setCompacting] = useState(false);
  const [openWorkflowRaw, setOpenWorkflowRaw] = useState(null); // 哪条 workflow 消息展开了原始指令
  // 切换会话时清掉「编辑中」状态（避免把上一条会话的内容发到新会话）
  useEffect(() => { setEditing(null); }, [activeId]);
  // 压缩状态只属于某个会话：切走就清空（事件层已按会话过滤，这里防「切回来还挂着上一条的动画」）
  useEffect(() => { compactionRef.current = COMPACTION_IDLE; setCompaction(COMPACTION_IDLE); }, [activeId]);
  useEffect(() => { activeIdRef.current = activeId; }, [activeId]);

  const [booted, setBooted] = useState(false);
  const scrollRef = useRef(null);
  const inputRef = useRef(null);
  const stickRef = useRef(true);
  const modelMenuRef = useRef(null);
  const rowMenuRef = useRef(null);
  const followRafRef = useRef(0);
  const scrollDown = () => {
    stickRef.current = true;
    setShowJump(false);
    requestAnimationFrame(() => { const el = scrollRef.current; if (el) el.scrollTop = el.scrollHeight; });
  };
  const autoScroll = () => {
    if (!stickRef.current) return;
    const el = scrollRef.current;
    if (!el) { setShowJump(false); return; }
    cancelAnimationFrame(followRafRef.current);
    let frames = 0;
    const pin = () => {
      followRafRef.current = 0;
      if (!stickRef.current || scrollRef.current !== el) return;
      el.scrollTop = el.scrollHeight;
      if (++frames < 3) followRafRef.current = requestAnimationFrame(pin);
    };
    pin();
    setShowJump(false);
  };
  useEffect(() => {
    autoScroll();
    return () => cancelAnimationFrame(followRafRef.current);
  }, [messages, askCards]);

  const pushNotice = (content, kind = null) => {
    const text = String(content || '').trim();
    if (!text) return;
    const row = kind ? { role: 'notice', kind, content: text } : { role: 'notice', content: text };
    setMessages((prev) => insertBeforeStreaming(prev, row));
  };
  const patchAskCard = (callId, patch) => {
    askCardsRef.current = askCardsRef.current.map((c) => (c.callId === callId ? { ...c, ...patch } : c));
    setAskCards(askCardsRef.current);
  };

  const persistTheme = (next) => {
    Promise.resolve(y?.getConfig?.())
      .then((c) => y?.setConfig?.({ ...(c || {}), theme: next }))
      .catch(() => {});
  };
  const {
    cfgDefaults, applySessionCfg, setTheme, toggleTheme, answerAskUser
  } = useChromeHelpers({ y, cfg, theme, setThemeState, setSessCfg, askCardsRef, patchAskCard, persistTheme });

  // 更新提示：后台检查发现新版本时，左下角 Settings 行出金色「Update v{version}」按钮
  useEffect(() => {
    if (!y?.onUpdateEvent) return undefined;
    return y.onUpdateEvent((ev) => {
      if (!ev || typeof ev !== 'object') return;
      setSidebarUpdate((prev) => reduceSidebarUpdateEvent(prev, ev));
    });
  }, [y]);
  const handleSidebarUpdateAction = async (action) => {
    if (action === 'download') {
      if (!y?.updateDownload) return;
      setSidebarUpdate((prev) => ({ ...prev, phase: 'downloading', percent: 0 }));
      try {
        const r = await y.updateDownload();
        if (r && !r.ok) setSidebarUpdate((prev) => reduceSidebarUpdateEvent(prev, { type: 'error', message: r.error }));
      } catch { /* error 事件兜底 */ }
    } else if (action === 'install') {
      if (!y?.updateInstall) return;
      try { await y.updateInstall(); } catch { /* 忽略 */ }
    }
  };

  const openSessionRef = useRef(null);
  const switchProjectRef = useRef(null);
  const resetDraftStateRef = useRef(null);
  const openStepRef = useRef(null);
  const openArtifactRef = useRef(null);

  const {
    refreshSessions, refreshProjectSessions, loadProjectSessions, projectIdOfSession, patchSessionsOf,
    refreshProjects, firstOpenable, isProjectExpanded, activateProject, rememberSessionProject, toggleProject,
    addProject, removeProject, copyText, patchFlags, moveSession, saveRename, openSuperAgent,
    toggleSuperAgentListen, openTaskSession, newSession, newSessionInProject
  } = useProjectSessions({
    y, projects, setProjects, activeProjectId, setActiveProjectId, activeProjectIdRef, activeSessionProjectIdRef,
    setActiveSessionProjectId, setSessions, setProjectSessions, projectSessionsRef, loadingProjectsRef,
    expandedProjects, setExpandedProjects, activeIdRef, setActiveId, setMessages, setPage, setConfirmBox,
    setRowMenu, setMoveOpen, renameBox, setRenameBox, setSuperAgent, superAgent, refreshSessionsRef,
    refreshProjectSessionsRef, openSessionRef, switchProjectRef, resetDraftStateRef, pushNotice
  });

  const mapLoadedMessage = (m, hasLiveAsk) => {
    const legacyCancel = m.error === '已取消' || m.error === '已中断';
    const trace = Array.isArray(m.trace) && hasLiveAsk
      ? m.trace.filter((x) => !(x?.tool === 'ask_user' && (x.status === 'running' || x.status == null)))
      : (m.trace || []);
    return { role: m.role, id: m.id ?? null, content: m.content ?? '', error: legacyCancel ? null : (m.error ?? null), interrupted: !!m.interrupted || legacyCancel, reasoning: m.reasoning || '', trace, workedMs: m.workedMs ?? null, model: m.model ?? null, ...(m.kind ? { kind: m.kind } : {}), ...(m.source ? { source: m.source } : {}) };
  };
  const filterRestoredQueue = (stored) => (Array.isArray(stored) ? stored : []).filter((it) => !it?.bgAuto);

  const { resetDraftState, hydrateOpenedSession } = useSessionLifecycle({
    y, activeIdRef, activeProjectIdRef, runsRef, stoppedRef, askCardsRef, stickRef, inputRef, queueBySession,
    setActiveId, setMessages, setEditing, setAttachments, setInput, setPastedBlocks, setStepView, setSessCfg, setPage, setQueueBySession,
    cfgDefaults, applySessionCfg, rememberSessionProject, projectIdOfSession, refreshSessions, resetDraftStateRef, mapLoadedMessage, filterRestoredQueue
  });

  const switchProject = async (p) => {
    if (!p) return;
    try { unwrapIpc(await y.projects.select(p.id)); }
    catch (e) { setMessages((prev) => [...prev, { role: 'notice', content: t('切换项目失败：{msg}', { msg: e?.message || e }) }]); return; }
    activateProject(p.id);
    rememberSessionProject(p.id);
    const list = await refreshSessions(p.id);
    const pick = firstOpenable(list);
    if (pick) await openSession(pick.id, p.id);
    else resetDraftState();
    setPage('chat');
  };
  switchProjectRef.current = switchProject;

  const openSeqRef = useRef(0);
  const openSession = async (id, projectId = null, { stayOnCurrent = false } = {}) => {
    if (!y || (stayOnCurrent && (activeIdRef.current !== id || pageRef.current !== 'chat'))) return;
    const seq = stayOnCurrent ? openSeqRef.current : ++openSeqRef.current;
    if (id != null && String(splitIdRef.current) === String(id)) setSplitId(null);
    if (!shouldReloadSessionFromDisk({
      activeId: activeIdRef.current, sessionId: id,
      liveRun: runsRef.current.has(id), inflight: inflightRef.current.has(id)
    })) {
      if (!stayOnCurrent && pageRef.current !== 'chat') setPage('chat');
      return;
    }
    try {
      let queriedRun = null;
      const diskFirst = Promise.resolve().then(() => y.sessions.open(id));
      diskFirst.catch(() => {});
      if (!runsRef.current.has(id) && y.agentRunState) {
        queriedRun = reattachedRun(unwrapIpc(await y.agentRunState(id)));
        if (queriedRun) {
          runsRef.current.set(id, queriedRun);
          inflightRef.current.add(id);
          setRunningIds((prev) => ({ ...prev, [id]: true }));
          if (queriedRun.stopping) {
            stoppedRef.current.add(id);
            stoppingRef.current.add(id);
            setStoppingIds((prev) => ({ ...prev, [id]: Date.now() }));
          }
        }
      }
      let s = unwrapIpc(await diskFirst);
      // 有回合在跑：在快照之后重读存档
      if (queriedRun) s = unwrapIpc(await y.sessions.open(id));
      if (!stayOnCurrent && openSeqRef.current !== seq) return;
      if (stayOnCurrent && (activeIdRef.current !== id || pageRef.current !== 'chat')) return;
      await hydrateOpenedSession(s, id, projectId);
    } catch (e) {
      if (!stayOnCurrent && openSeqRef.current !== seq) return;
      setMessages((prev) => [...prev, { role: 'notice', content: t('打开会话失败：{msg}', { msg: e?.message || e }) }]);
      refreshSessions(projectId || activeProjectIdRef.current);
    }
  };
  openSessionRef.current = openSession;

  const openProjectSession = async (p, s) => {
    if (!y) return;
    if (p.id !== activeProjectIdRef.current) {
      try { await y.projects.select(p.id); activateProject(p.id); } catch { return; }
      await refreshSessions(p.id);
    }
    await openSession(s.id, p.id);
  };

  const archiveSession = async (s, projectId = null) => {
    if (!y?.sessions?.flags) return;
    const pid = projectId || projectIdOfSession(s.id) || activeProjectIdRef.current;
    const next = !s.archived;
    try { await y.sessions.flags(s.id, { archived: next }); } catch { return; }
    if (next && splitIdRef.current === s.id) setSplitId(null);
    const list = await refreshProjectSessions(pid);
    refreshProjects();
    if (next && activeId === s.id && pid === activeProjectIdRef.current && page === 'chat') {
      const pick = (list || []).find((x) => !x.archived && x.id !== s.id);
      if (pick) openSession(pick.id); else resetDraftState();
    }
  };

  const removeSession = async (s, projectId = null) => {
    if (!y) return;
    const pid = projectId || projectIdOfSession(s.id) || activeProjectIdRef.current;
    const ok = await new Promise((resolve) => {
      setConfirmBox({ text: t('删除会话「{title}」？此操作不可恢复。', { title: prettyTitle(s.title) || t('未命名') }), resolve });
    });
    setConfirmBox(null);
    if (!ok) return;
    try { unwrapIpc(await y.sessions.remove(s.id)); } catch { return; }
    railStoreRef.current.delete(railKeyOf(s.id));
    setRailEpoch((e) => (e + 1) % 1e9);
    setPanelOwner((cur) => (String(cur) === String(s.id) ? null : cur));
    if (splitIdRef.current === s.id) setSplitId(null);
    setCtxStatsBySession((map) => dropCtxStats(map, s.id));
    setTokenSpeedBySession((map) => dropTokenSpeed(map, s.id));
    const wasActive = activeIdRef.current === s.id;
    if (wasActive) resetDraftState();
    await y.browserPanelClose?.(s.id, true);
    const list = await refreshProjectSessions(pid);
    refreshProjects();
    if (wasActive && activeIdRef.current == null && pid === activeProjectIdRef.current) {
      const pick = firstOpenable(list);
      if (pick) void openSession(pick.id);
    }
  };

  const messagesRef = useRef(messages);
  messagesRef.current = messages;

  const { showSetup, skipSetup, finishSetup } = useAppBoot({
    y,
    page,
    theme,
    cfg,
    cfgLoaded,
    activeId,
    activeIdRef,
    messagesRef,
    inputRef,
    setBooted,
    setCfg,
    setCfgLoaded,
    setPermMode,
    setThemeState,
    setSkills,
    setSessCfg,
    setPage,
    writeCtxStats,
    refreshProjects,
    activateProject,
    refreshSessions,
    firstOpenable,
    openSessionRef
  });

  const ctxPrevSidRef = useRef(activeId);
  useEffect(() => {
    if (!y?.contextStats) return undefined;
    const sid = activeId;
    const delay = ctxRefreshDelay(ctxPrevSidRef.current, sid);
    ctxPrevSidRef.current = sid;
    const run = () => {
      y.contextStats({ messages: messages.filter((m) => !m.steer), sessionId: sid })
        .then((s) => writeCtxStats(sid, s)).catch(() => {});
    };
    if (!delay) { run(); return undefined; }
    const timer = setTimeout(run, delay);
    return () => clearTimeout(timer);
  }, [messages, activeId, cfg, y, writeCtxStats]);

  const { attachRemoteRun, settleReattachedRun, stop } = useRemoteSync({
    y,
    activeId,
    activeIdRef,
    activeProjectIdRef,
    pageRef,
    runsRef,
    inflightRef,
    stoppingRef,
    stoppedRef,
    turnOutcomeRef,
    compactionRef,
    askCardsRef,
    projectSessionsRef,
    openSessionRef,
    browserFirstUseShownRef,
    queueBySession,
    stoppingIds,
    setMessages,
    setSessions,
    setProjectSessions,
    setRunningIds,
    setStoppingIds,
    setCompaction,
    setCompacting,
    setAskCards,
    setQueueBySession,
    setCfg,
    setPermMode,
    setThemeState,
    setBrowserFirstUseNote,
    patchAskCard,
    pushNotice,
    refreshProjects,
    refreshSessions,
    loadProjectSessions
  });

  const attachRemoteRunRef = useRef(null);
  const settleReattachedRunRef = useRef(null);
  const pushNoticeRef = useRef(null);
  attachRemoteRunRef.current = attachRemoteRun;
  settleReattachedRunRef.current = settleReattachedRun;
  pushNoticeRef.current = pushNotice;

  useEffect(() => {
    if (!y?.onAgentEvent) return undefined;
    return y.onAgentEvent((p) => {
      const sid = p && typeof p === 'object' ? p.sessionId : null;
      const ev = p && typeof p === 'object' ? p.ev : p;
      if (!ev) return;
      if (ev.kind === 'artifact-present') {
        if (!sid || !paneOf(sid) || !ev.path) return;
        const runKey = `${sid}:${p.runId || ''}`;
        if (artifactAutoRef.current.runKey !== runKey) artifactAutoRef.current = { runKey, path: '' };
        if (artifactAutoRef.current.path) {
          const tab = activeRailTab(railForSession(railStoreRef.current.get(railKeyOf(sid)) || null));
          if (tab && tab.kind !== 'launcher') return;
        }
        setRailCollapsedFor(sid, false);
        if (openArtifactRef.current?.(ev.path, sid) === false) return;
        artifactAutoRef.current = { runKey, path: String(ev.path) };
        return;
      }
      if (ev.kind === 'browser-rail-open') {
        showBrowserInRail(sid, { tabId: ev.tabId || '', url: ev.url || '' });
        return;
      }
      if (ev.kind === 'compact-start' || ev.kind === 'compact-end') {
        if (!sid || activeIdRef.current !== sid) return;
        const next = reduceCompaction(compactionRef.current, ev);
        compactionRef.current = next;
        setCompaction(next);
        if (ev.kind === 'compact-end' && !ev.cancelled && !ev.error) {
          const msgs = messagesRef.current;
          const setCtxStats = (stats) => writeCtxStats(sid, stats);
          window.setTimeout(() => {
            y?.contextStats?.({ messages: Array.isArray(msgs) ? msgs.filter((m) => !m.steer) : [], sessionId: sid })
              .then(setCtxStats).catch(() => {});
          }, 0);
        }
        return;
      }
      if (ev.kind === 'plan-mode') {
        if (sid && ev.active === false) {
          setPlanModes((m) => ({ ...m, [sid]: false }));
          if (activeIdRef.current === sid) pushNotice(t('计划已批准，开始执行'));
        }
        return;
      }
      if (ev.kind === 'model-switch') {
        if (sid && activeIdRef.current === sid) {
          const label = modelDisplayLabel(ev.providerId ? `${ev.providerId}/${ev.model}` : ev.model, providersRef.current);
          pushNotice(t('已从这一步起切换为 {model}', { model: label }), 'model-switch');
        }
        if (!sid) return;
      }
      dispatchAgentEventRest({
        p, sid, ev, activeIdRef, runsRef, inflightRef, ownRunIdsRef, compactionRef,
        stoppingRef, stoppedRef, openSessionRef, attachRemoteRunRef, settleReattachedRunRef,
        setRunningIds, setStoppingIds, setCompaction, setPlanModes, setMessages, setTokenSpeedBySession, pushNoticeRef
      });
    });
  }, [y, writeCtxStats]);

  // 权限审批队列（含跨端同步关闭、会话标题查找与决策回传，抽离至 lib/use-approval-queue.mjs）
  const { approval, approvalSessionTitle, decideApproval, clearApprovals } = useApprovalQueue({
    y,
    superAgentProjects: superAgentModel.model?.projects,
    pushNotice
  });

  // 这条会话现在显示在哪一栏（主对话 / 分屏）；两边都不是 = 后台会话，不抢右栏
  const paneOf = (sid) => {
    if (sid == null) return null;
    if (String(sid) === String(activeIdRef.current)) return 'main';
    if (String(sid) === String(splitIdRef.current)) return 'split';
    return null;
  };
  // AI 或用户打开了网页：tab 落在「这条会话自己的右栏」，并把原生画面与空间优先给它
  const showBrowserInRail = (sid, payload = {}) => {
    if (sid == null || !paneOf(sid)) return;
    const collapsedNow = collapsedInMap(railCollapsedRef.current, sid);
    const railNow = railForSession(railStoreRef.current.get(railKeyOf(sid)) || null);
    if (browserRailOpen(railNow, { collapsed: collapsedNow }).expand) setRailCollapsedFor(sid, false);
    railUpdate(sid, (cur) => ensureBrowserRailTab(cur, payload));
    claimPanel(sid);
    setFocusedPane(String(sid) === String(splitIdRef.current) ? 'split' : 'main');
  };

  // 0.32.0：AI 或用户打开网页时，右栏自动跳到浏览器 tab。
  // 回合内的导航走 agent-event。独立的浏览器入口也绑定到发起时的会话。
  useEffect(() => {
    if (!y?.onBrowserRailOpen) return undefined;
    return y.onBrowserRailOpen((p) => {
      showBrowserInRail(p?.sessionId ?? null, { tabId: p?.tabId || '', url: p?.url || '' });
    });
  }, [y]);




  // ---- 0.43.0：两条右栏的槽位与宽度分配 ----
  // 每条会话一份右栏（railStoreRef）；哪条会话显示在界面上，就把它的那份渲染成一列。
  // 宽度一起分：两块对话各自最小宽 + 两条右栏窄条（放不下 → 隐藏或只留聚焦那一条，见 planTwoRailLayout）。
  const winW = useWindowWidth();
  const rowW = Math.max(0, winW - sidebarPx);
  const splitPaneW = splitId ? Math.max(340, Math.min(620, Math.round(rowW * 0.42))) : 0;
  const mainRail = railFor(activeId);
  const splitRailObj = splitId ? railFor(splitId) : null;
  const mainRailShown = page === 'chat' && activeId != null && shouldShowRail(mainRail);
  const splitRailShown = page === 'chat' && splitId != null && shouldShowRail(splitRailObj);
  const railSlotsBase = [];
  if (mainRailShown) railSlotsBase.push({ key: 'main', sessionId: activeId, rail: mainRail, collapsed: railCollapsedFor(activeId) });
  if (splitRailShown) railSlotsBase.push({ key: 'split', sessionId: splitId, rail: splitRailObj, collapsed: railCollapsedFor(splitId) });
  const railLayout = railSlotsBase.length
    ? planTwoRailLayout({
      rowWidth: rowW,
      splitWidth: splitId ? splitPaneW : 0,
      rails: railSlotsBase.map((s) => ({
        sessionId: s.key, collapsed: s.collapsed, desired: railDesired,
        focused: (s.key === 'main') === (focusedPane === 'main')
      }))
    })
    : [];
  const railSlotOf = (key) => {
    const i = railSlotsBase.findIndex((s) => s.key === key);
    if (i < 0) return null;
    const alloc = railLayout[i];
    return { ...railSlotsBase[i], width: alloc.width, collapsed: alloc.collapsed, hidden: alloc.hidden };
  };
  const mainRailSlot = railSlotOf('main');
  const splitRailSlot = railSlotOf('split');
  // 分屏那一栏正打开着的产物：让分屏里消息的产物 chip 高亮到对的 tab
  const splitRailActiveArtifact = splitRailSlot
    ? (() => { const tab = activeRailTab(splitRailSlot.rail); return tab?.kind === 'artifact' ? (tab.payload?.path || null) : null; })()
    : null;
  const currentRailTab = mainRailSlot ? activeRailTab(mainRailSlot.rail) : null;
  // 每一栏只有在「显示着浏览器 tab、且展开」时才允许原生网页画面挂在它上面
  const mainRailTab = mainRailSlot && !mainRailSlot.hidden && !mainRailSlot.collapsed ? activeRailTab(mainRailSlot.rail) : null;
  const splitRailTab = splitRailSlot && !splitRailSlot.hidden && !splitRailSlot.collapsed ? activeRailTab(splitRailSlot.rail) : null;
  const mainBrowserShowing = page === 'chat' && mainRailTab?.kind === 'browser';
  const splitBrowserShowing = page === 'chat' && splitRailTab?.kind === 'browser';
  useEffect(() => {
    if (mainBrowserShowing || activeId == null) return;
    void y?.railVisible?.(false, activeId);
  }, [mainBrowserShowing, activeId, y]);
  useEffect(() => {
    if (splitBrowserShowing || splitId == null) return;
    void y?.railVisible?.(false, splitId);
  }, [splitBrowserShowing, splitId, y]);
  // 0.43.0 P1（reviewer）：原生网页画面的归属**从「实际在显示浏览器 tab、且已展开」的槽位推导**，
  // 而不是只在切会话时认领一次。少了它：关掉分屏、分配器把归属栏收成窄条、之后窗口拉宽自动展开，
  // 都会留下「画面在另一栏」的占位而没人重新认领——用户看着一个活着的浏览器 tab，页面却不见了。
  // 规则：现有归属还有效就保持；否则交给聚焦的那一栏；一栏都不显示浏览器 → 释放。
  useEffect(() => {
    if (page === 'superagent') {
      const saSid = superAgent?.sessionId ? String(superAgent.sessionId) : null;
      if (panelOwner !== saSid) setPanelOwner(saSid);
      void y?.browserPanelSession?.(saSid);
      return;
    }
    if (page !== 'chat') {
      if (panelOwner != null) setPanelOwner(null);
      void y?.browserPanelSession?.(null);
      return;
    }
    const showing = [];
    if (mainBrowserShowing) showing.push({ key: 'main', sid: activeId });
    if (splitBrowserShowing) showing.push({ key: 'split', sid: splitId });
    if (!showing.length) {
      if (panelOwner != null) setPanelOwner(null);
      void y?.browserPanelSession?.(null);
      return;
    }
    const owner = showing.find((s) => String(s.sid) === String(panelOwner))
      || showing.find((s) => (s.key === 'main') === (focusedPane === 'main'))
      || showing[0];
    if (String(panelOwner) !== String(owner.sid)) claimPanel(owner.sid);
  }, [page, superAgent?.sessionId, mainBrowserShowing, splitBrowserShowing, activeId, splitId, focusedPane, panelOwner, claimPanel, y]);



  // 回合中途提问：主进程推一张卡（不是 modal），本回合暂停等回答；卡状态按 callId 存。
  useEffect(() => {
    if (!y?.onAskUser) return undefined;
    return y.onAskUser((p) => {
      if (!p || !p.callId) return;
      if (askCardsRef.current.some((c) => c.callId === p.callId)) return;
      const card = {
        callId: String(p.callId),
        sessionId: p.sessionId == null ? null : String(p.sessionId),
        question: String(p.question || ''),
        options: Array.isArray(p.options) ? p.options : [],
        multiSelect: p.multiSelect === true,
        // 0.33.4：计划审批卡（kind=plan）要带上，否则实时卡按普通提问显示 → 计划 Markdown 原样露符号
        ...(p.kind ? { kind: String(p.kind) } : {}),
        askedAt: p.askedAt || Date.now(),
        status: 'pending',
        selected: [],
        text: ''
      };
      askCardsRef.current = [...askCardsRef.current, card];
      setAskCards(askCardsRef.current);
      if (activeIdRef.current === card.sessionId) scrollDown();
    });
  }, [y]);



  const isHtmlArtifactPath = (p) => /\.html?$/i.test(String(p || '').trim());

  // HTML 产物默认在右栏内置浏览器（BrowserPane）打开：经本地 127.0.0.1 预览服务生成 URL，
  // 并在同会话的内置浏览器里复用/切回对应标签页（不自动拉起系统浏览器、不新开窗口）。
  const openHtmlArtifactInBrowser = (path, sid) => {
    setRailCollapsedFor(sid, false);
    railUpdate(sid, (cur) => openRailTab(cur, {
      kind: 'browser', payload: { pageTitle: baseName(path) }
    }).rail);
    claimPanel(sid);
    setFocusedPane(String(sid) === String(splitIdRef.current) ? 'split' : 'main');
    void (async () => {
      try {
        const preview = await y.artifactHtmlUrl(path);
        if (!preview?.ok || !preview.url) {
          pushNotice(t('打开 HTML 预览失败：{error}', { error: preview?.error || t('无法生成预览地址') }));
          return;
        }
        const tabRes = await y.browserTabOpenOrFocus(preview.url, sid);
        if (!tabRes?.ok) {
          pushNotice(t('打开 HTML 预览失败：{error}', { error: tabRes?.error || t('内置浏览器不可用') }));
          return;
        }
        railUpdate(sid, (cur) => ensureBrowserRailTab(cur, { tabId: tabRes.id || '', url: preview.url }));
      } catch (e) {
        pushNotice(t('打开 HTML 预览失败：{error}', { error: e?.message || String(e) }));
      }
    })();
  };

  // 产物 tab 开在「这条会话自己的右栏」（默认当前会话；分屏里的产物 chips 传自己的 sessionId）
  const openArtifact = (path, sid = activeIdRef.current) => {
    if (!path || sid == null) return false;
    if (isHtmlArtifactPath(path) && y?.artifactHtmlUrl && y?.browserTabOpenOrFocus) {
      openHtmlArtifactInBrowser(path, sid);
      return true;
    }
    if (!y?.artifactRead) return false;
    railUpdate(sid, (cur) => openRailTab(cur, {
      kind: 'artifact', artifactPath: path, title: baseName(path), payload: { path }
    }).rail);
    return true;
  };

  // 0.41.3：PDF 页码写回它自己那个产物 tab 的 payload（显式页码才覆盖，值不变 patchRailTab 返回同一 rail、零重渲染）
  const handleArtifactPage = useCallback((sid, key, n) => {
    railUpdate(sid, (cur) => patchRailTab(cur, key, { payload: { pdfPage: n } }).rail);
  }, [railUpdate]);

  // 每栏的浏览器页标题只写回它自己那份
  const updateBrowserTitle = useCallback((pageTitle, sid) => {
    if (sid == null) return;
    railUpdate(sid, (cur) => patchRailTab(cur, 'browser', { payload: { pageTitle } }).rail);
  }, [railUpdate]);

  // 关一个 tab / 清空整栏：只动这条会话自己的那份；关浏览器时顺带收起原生画面
  const closeRailPanel = (sid, key) => {
    if (sid == null) return;
    const rail = railForSession(railStoreRef.current.get(railKeyOf(sid)) || null);
    if ((key === 'browser' || key == null) && rail.tabs.some((tab) => tab.kind === 'browser')) {
      void y?.browserPanelClose?.(sid);
      if (String(panelOwner) === String(sid)) setPanelOwner(null);
    }
    if (key == null || key.startsWith('subagent:')) {
      // 子代理面板只有主对话那一栏在用；分屏栏关自己的标签不该把主对话的子代理面板收掉
      if (String(sid) === String(activeIdRef.current)) setStepView(null);
    }
    railUpdate(sid, (cur) => (key == null ? emptyRail() : closeRailTab(cur, key).rail));
  };

  useAppShortcuts({
    y,
    menu,
    providerMenu,
    rowMenu,
    modelMenuRef,
    rowMenuRef,
    setMenu,
    setEffortPos,
    setProviderMenu,
    setRowMenu,
    setMoveOpen,
    activeIdRef,
    setRailCollapsedFor,
    openStepRef,
    openArtifactRef
  });

  const sendRef = useRef(null);
  const {
    waitTurnSettled, removeQueueItem, moveQueueItemToInput, sendQueueItemNow,
    steerQueueItem, startEdit, openRewindFiles, confirmRewindFiles, cancelEdit, editMessage
  } = useQueueAndRewind({
    y, activeId, activeIdRef, queueBySession, setQueueBySession,
    messages, setMessages, runningIds, stoppingIds, setSteeringIds,
    inflightRef, stoppingRef, runsRef, pumpingRef, steerRef, sendRef,
    inputRef, input, setInput, attachments, setAttachments, pastedBlocks, setPastedBlocks,
    editing, setEditing, rewindBox, setRewindBox, setMenu, scrollDown, pushNotice, stop
  });

  const anyRunning = Object.values(runningIds).some(Boolean);
  const providers = useMemo(() => (cfg?.providers || []).filter((p) => p.enabled !== false), [cfg]);
  const activeProv = (cfg?.providers || []).find((p) => p.id === sessCfg.providerId) || providers[0] || null;
  const activeModel = (sessCfg.model && modelIdsOf(activeProv).includes(sessCfg.model)) ? sessCfg.model : (modelIdsOf(activeProv)[0] || '');

  const addComment = (payload) => {
    if (!payload?.text) return;
    const key = activeIdRef.current || 'draft';
    const item = { id: `cm-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`, ...payload };
    setCommentsBySession((prev) => ({ ...prev, [key]: [...(prev[key] || []), item] }));
  };
  const removeComment = (id) => {
    const key = activeIdRef.current || 'draft';
    setCommentsBySession((prev) => ({ ...prev, [key]: (prev[key] || []).filter((c) => c.id !== id) }));
  };

  // 手动 /compact：只由 sendOnce 在「整条消息就是 /compact」时调用
  const runCompact = async (sid = activeId) => {
    if (!y?.compactSession || !sid || busy || compacting) return;
    const mark = (ev) => {
      const next = reduceCompaction(compactionRef.current, { at: Date.now(), ...ev });
      compactionRef.current = next;
      setCompaction(next);
    };
    setCompacting(true);
    mark({ kind: 'compact-start', scope: 'manual' });
    setRunningIds((prev) => ({ ...prev, [sid]: true }));
    try {
      const r = await y.compactSession(sid);
      if (activeIdRef.current !== sid) return;
      if (r?.cancelled) mark({ kind: 'compact-end', scope: 'manual', cancelled: true });
      else if (r?.error) mark({ kind: 'compact-end', scope: 'manual', error: r.reason || r.error });
      else {
        compactionRef.current = COMPACTION_IDLE;
        setCompaction(COMPACTION_IDLE);
        await openSession(sid, null, { stayOnCurrent: true });
      }
    } catch (e) {
      if (activeIdRef.current === sid) mark({ kind: 'compact-end', scope: 'manual', error: e?.message || String(e) });
    } finally {
      setCompacting(false);
      setMenu(null);
      setRunningIds((prev) => { if (!prev[sid]) return prev; const n = { ...prev }; delete n[sid]; return n; });
    }
  };
  const chooseSlash = (item) => {
    if (!item) return;
    const next = applySlashChoice(input, item);
    setInput(next);
    setMenu(null);
    requestAnimationFrame(() => {
      const el = inputRef.current;
      el?.focus();
      try { el?.setSelectionRange(next.length, next.length); } catch { /* 忽略 */ }
    });
  };

  const { enqueueCurrent, createSessionForSend, executeAgentTurn } = useChatSend({
    y, activeId, activeIdRef, activeProjectIdRef, planModesRef, compactionRef,
    runsRef, inflightRef, stoppingRef, stoppedRef, turnOutcomeRef, pumpingRef, steerRef,
    ownRunIdsRef, askCardsRef, inputRef, sendRef,
    busy, stopping, compacting, input, attachments, pastedBlocks, commentsBySession, queueBySession,
    setActiveId, setSessions, setMessages, setInput, setPastedBlocks, setAttachments,
    setCommentsBySession, setEditing, setPlanModes, setRunningIds, setStoppingIds,
    setQueueBySession, setCompaction, setCompacting, setAskCards, setMenu,
    rememberSessionProject, patchSessionsOf, projectIdOfSession, refreshProjects,
    refreshProjectSessions, refreshSessions, openSession, scrollDown,
    onCompactReset: () => { compactionRef.current = COMPACTION_IDLE; setCompaction(COMPACTION_IDLE); },
    onTurnCleared: () => clearApprovals()
  });

  const send = async (override = null, opts = null) => {
    try { await sendOnce(override, opts || {}); return { ok: true }; }
    catch (e) { setMessages((prev) => [...prev, { role: 'notice', content: t('发送失败：{msg}（消息未发出，可直接重试）', { msg: e?.message || e }) }]); return { ok: false, error: String(e?.message || e) }; }
    finally { pumpingRef.current = false; }
  };
  sendRef.current = send;

  const sendOnce = async (override = null, opts = {}) => {
    const sendProjectId = activeProjectIdRef.current;
    const queued = !!override;
    const sendKey = activeId || 'draft';
    const comments = queued ? (override.comments || []) : (commentsBySession[sendKey] || []);
    const typedRaw = String(queued ? (override.text || '') : input).trim();
    const pastedTexts = queued ? (override.pasted || []) : pastedBlocks.map((b) => b.text);
    const raw = [typedRaw, ...pastedTexts, ...comments.map((c) => c.text)].filter((x) => String(x || '').trim()).join('\n\n').trim();
    const rawFiles = queued ? (override.previews || []) : attachments;
    if (!y || !hasSendableContent({ text: raw, files: rawFiles })) { pumpingRef.current = false; return; }
    if (!comments.length && !pastedTexts.length && /^\/long(?:\s|$)/i.test(typedRaw)) {
      await runLongCommand({ y, typedRaw, sendProjectId, sessCfg, activeIdRef, planModesRef, queued, input, setInput, setMessages, createSessionForSend, t });
      return;
    }
    if (runningIds[activeId] || stoppingIds[activeId]) {
      if (!queued && editing && activeId && !opts.afterEditStop) {
        const sid = activeId;
        pumpingRef.current = false;
        if (!stoppingRef.current.has(sid)) await stop();
        if (!(await waitTurnSettled(sid)) || activeIdRef.current !== sid) {
          setMessages((prev) => [...prev, { role: 'notice', content: t('当前回合没有及时停下，编辑的内容还在输入框里；停下后再点发送') }]);
          return;
        }
        await sendRef.current?.(null, { afterEditStop: true });
        return;
      }
      if (!queued) enqueueCurrent();
      else if (activeId) setQueueBySession((prev) => ({ ...prev, [activeId]: [override, ...(prev[activeId] || [])] }));
      pumpingRef.current = false;
      return;
    }
    if (!comments.length && !pastedTexts.length && /^\/compact$/i.test(typedRaw)) {
      if (!queued) { setInput(''); setPastedBlocks([]); setAttachments([]); }
      pumpingRef.current = false;
      if (!activeId) setMessages((prev) => [...prev, { role: 'notice', content: t('请先打开一个会话') }]);
      else if (compacting) setMessages((prev) => [...prev, { role: 'notice', content: t('正在压缩当前上下文，请稍候…') }]);
      else runCompact();
      return;
    }
    if (!comments.length && !pastedTexts.length && /^\/?wake\s/i.test(typedRaw)) {
      if (!queued) { setInput(''); setPastedBlocks([]); setAttachments([]); }
      pumpingRef.current = false;
      runWakeCommand({ y, activeId, typedRaw, setMessages, t });
      return;
    }
    if (!pastedTexts.length && /^\/watch(?:\s|$)/i.test(typedRaw)) {
      if (!queued) { setInput(''); setPastedBlocks([]); setAttachments([]); }
      pumpingRef.current = false;
      if (!activeId) { setMessages((prev) => [...prev, { role: 'notice', content: t('请先打开一个会话，再设监听器') }]); return; }
      const parsed = parseWatchCommand(typedRaw);
      if (!parsed.ok) { setMessages((prev) => [...prev, { role: 'notice', content: parsed.error }]); return; }
      void (async () => {
        try {
          if (parsed.action === 'list') { await runWatchList({ y, activeId, setMessages, t }); return; }
          if (parsed.action === 'stop') { await runWatchStop({ y, activeId, parsed, setMessages, t }); return; }
          const r = await y.listeners?.add({ sessionId: activeId, type: parsed.type, repo: parsed.repo, command: parsed.command, every: parsed.every, labels: parsed.labels });
          if (!r || r.ok === false) setMessages((prev) => [...prev, { role: 'notice', content: t('监听器没建成：{msg}', { msg: String(r?.error || t('未知错误')) }) }]);
          else setMessages((prev) => [...prev, { role: 'notice', content: formatWatchAddedNotice(r.item, parsed, r.baseline, t, formatEvery) }]);
        } catch (e) { setMessages((prev) => [...prev, { role: 'notice', content: t('监听器没建成：{msg}', { msg: String(e?.message || e) }) }]); }
      })();
      return;
    }
    if (!activeModel) {
      setMessages((prev) => [...prev, { role: 'notice', content: t('供应商「{name}」还没有可用模型：请在模型面板里添加/选择模型后再发送。', { name: activeProv?.name || t('未选择') }) }]);
      pumpingRef.current = false;
      return;
    }
    let baseMessages = messages;
    if (!queued && editing) {
      baseMessages = messages.slice(0, editing.index);
      if (activeId && editing.restoreFiles && y.checkpointRestore) {
        try {
          const r = await y.checkpointRestore(activeId, editing.keepTurns);
          if (r?.error) setMessages((prev) => [...prev, { role: 'notice', content: String(r.error) }]);
          else pushNotice(t('已恢复 {r} 个、删除 {d} 个文件', { r: r.restored || 0, d: r.deleted || 0 }) + (r.failed ? t('，{n} 个失败', { n: r.failed }) : ''));
        } catch { /* 恢复失败不阻断发送 */ }
      }
      if (activeId && y.sessions?.rewind) { try { await y.sessions.rewind(activeId, editing.keepTurns); } catch { /* 忽略 */ } }
      setEditing(null);
    }
    const typedText = expandSkill(typedRaw, skills);
    const text = [typedText, ...pastedTexts, ...comments.map((c) => c.text)].filter((x) => String(x || '').trim()).join('\n\n---\n\n');
    const files = queued ? (override.previews || []) : [...attachments, ...comments.flatMap((c) => (Array.isArray(c.previews) ? c.previews : (c.preview ? [c.preview] : [])))];
    const finalText = composeFinalText(text, files);
    if (!queued) {
      setInput(''); setPastedBlocks([]); setAttachments([]);
      if (comments.length) setCommentsBySession((prev) => ({ ...prev, [sendKey]: [] }));
    }
    let sid = activeId;
    if (!sid) {
      try { sid = await createSessionForSend(sendProjectId); }
      catch (error) { if (!queued) setInput(typedRaw); setMessages((prev) => [...prev, { role: 'notice', content: t('新建会话失败，消息未发送：{msg}', { msg: error?.message || error }) }]); }
    }
    if (!sid) return;
    if (!queued && y.sessions?.setModel) { try { await y.sessions.setModel(sid, sessCfg); } catch { /* 忽略 */ } }
    await executeAgentTurn({
      sid, sendProjectId, baseMessages, finalText, pastedTexts, typedText,
      callAgentChat: (wireHistory, targetSid) => y.agentChat(wireHistory, [], targetSid, { planMode: !!planModesRef.current[sid] })
    });
  };

  const openStep = (s) => {
    const sid = s?.sessionId || activeId;
    if (sid == null) return;
    setStepView({ sessionId: sid, stepId: s.id, name: s.name, role: s.role, kind: s.kind || null, opType: s.opType || s.op || null, key: Date.now() });
    railUpdate(sid, (cur) => openRailTab(cur, {
      kind: 'subagent', stepId: s.id, title: s.role || s.name || '',
      payload: { sessionId: sid, stepId: s.id, name: s.name, role: s.role, kind: s.kind || null }
    }).rail);
  };
  openStepRef.current = openStep;
  openArtifactRef.current = openArtifact;
  const openSettingsPage = useCallback(() => setPage('settings'), []);

  useEffect(() => { if (splitId && splitId === activeId) setSplitId(null); }, [splitId, activeId]);
  useEffect(() => {
    if (!splitDrag) return undefined;
    const reset = () => { splitDragDepth.current = 0; setSplitDrag(false); };
    window.addEventListener('dragend', reset);
    return () => window.removeEventListener('dragend', reset);
  }, [splitDrag]);

  const { splitTitle, splitAskCards, splitSession, splitDrop, openRailLauncherFor, openRailLauncher } = useSplitView({
    activeId, activeIdRef, pageRef, splitId, setSplitId, splitIdRef, setSplitDrag, splitDragDepth,
    sessions, projectSessions, askCards, setPage, setFocusedPane, setRailCollapsedFor, railUpdate,
    openProjectSession, openSessionRef
  });

  const splitApiRef = useRef(null);
  splitApiRef.current = {
    close: () => setSplitId(null),
    switchPane: async () => {
      const sid = splitIdRef.current;
      if (!sid) return;
      const prevMain = activeIdRef.current ? String(activeIdRef.current) : '';
      setSplitId(null);
      const pid = projectIdOfSession(sid);
      const host = pid ? projects.find((p) => p.id === pid) : null;
      if (host && host.id !== activeProjectIdRef.current) await openProjectSession(host, { id: sid });
      else await openSessionRef.current?.(sid, pid);
      if (prevMain && prevMain !== sid && activeIdRef.current === sid) setSplitId(prevMain);
    },
    settled: (sid) => { const pid = projectIdOfSession(sid); if (pid) void refreshProjectSessions(pid); },
    openRail: () => { const sid = splitIdRef.current; if (sid != null) openRailLauncherFor(sid); },
    focus: () => setFocusedPane('split')
  };
  const splitApi = useMemo(() => ({
    onClose: () => splitApiRef.current.close(),
    onSwitch: () => void splitApiRef.current.switchPane(),
    onSettled: (sid) => splitApiRef.current.settled(sid),
    onOpenRail: () => splitApiRef.current.openRail(),
    onFocus: () => splitApiRef.current.focus()
  }), []);
  const splitOpenArtifact = useMemo(() => ((path) => {
    const sid = splitIdRef.current;
    if (sid != null) openArtifactRef.current?.(path, sid);
  }), []);


  const hasMsgs = messages.length > 0;
  // 草稿页横幅：New Session 清屏后，还在跑的会话要「看得见、点得回」——记录没丢，别让用户以为清屏=丢失
  const draftRunners = deriveDraftRunners({
    activeId,
    page,
    runningIds,
    projects,
    projectSessionsMap: projectSessionsRef.current,
    activeProjectId,
    sessions,
    formatTitle: prettyTitle,
    untitledLabel: t('未命名'),
    untitledSessionLabel: t('未命名会话'),
  });
  // 实时提问卡与历史 trace 的互斥渲染（同 callId 只出一张卡）：
  // - 已收尾的 ask 以历史卡为准，藏掉实时卡；
  // - 仍在进行的 ask 以实时卡为准，从展示用消息里摘掉它的历史 trace 条目。
  // 0.34.6 打字回显提速：这三个派生数组每个键击都会重算一次（O(消息数)），且每次的新引用
  // 会把 memo 后的 MessageList 拖进重渲染——按依赖 memo（两个函数都是纯函数，依赖齐全）。
  const activeAskCards = useMemo(() => (activeId ? askCards.filter((c) => c.sessionId == null || c.sessionId === activeId) : []), [askCards, activeId]);
  const visibleAskCards = useMemo(() => filterAskCardsByTrace(activeAskCards, messages), [activeAskCards, messages]);
  const chatMessages = useMemo(() => hideAskTracesForCards(messages, visibleAskCards), [messages, visibleAskCards]);
  // 0.32.0：右栏里显示的那个子代理 tab 用哪份 target。
  // 优先用当前 active 的子代理 tab 自己的 payload（用户可能在多个子代理 tab 间切换）；
  // 拿不到再退回 stepView（保持与旧行为一致）。
  const activeRail = activeRailTab(mainRail);
  const subagentTargetForRail = resolveSubagentTarget(activeRail, stepView);
  const splitActiveRail = splitRailSlot ? activeRailTab(splitRailSlot.rail) : null;
  const subagentTargetForSplitRail = resolveSubagentTarget(splitActiveRail, stepView, splitId, true);
  // 一列右栏的全部接线（主对话 / 分屏各一份；每条会话自己的 tab、折叠、宽度、网页画面归属）
  const railView = (slot) => (
    <RightRail
      key={`rail-${slot.key}-${slot.sessionId}`}
      rail={slot.rail}
      collapsed={slot.collapsed}
      width={slot.width}
      desired={railDesired}
      onDesiredWidth={setRailDesiredPersist}
      onToggleCollapsed={(v) => {
        setRailCollapsedFor(slot.sessionId, v);
        setFocusedPane(slot.key);
        // 展开后正显示着浏览器 → 把原生画面交给这一栏（否则用户看到的是「在另一栏」占位）
        if (!v) {
          const tab = activeRailTab(railForSession(railStoreRef.current.get(railKeyOf(slot.sessionId)) || null));
          if (tab?.kind === 'browser') claimPanel(slot.sessionId);
        }
      }}
      onFocusPane={() => setFocusedPane(slot.key)}
      sidebarWidth={sidebarPx}
      y={y}
      sessionId={slot.sessionId}
      subagentTarget={slot.key === 'main' ? subagentTargetForRail : subagentTargetForSplitRail}
      onActivate={(key) => {
        setFocusedPane(slot.key);
        if (key === 'browser') claimPanel(slot.sessionId);
        railUpdate(slot.sessionId, (cur) => activateRailTab(cur, key).rail);
      }}
      onBrowserTitle={updateBrowserTitle}
      onComment={slot.key === 'main' ? addComment : null}
      onCloseTab={(key) => closeRailPanel(slot.sessionId, key)}
      onClose={() => closeRailPanel(slot.sessionId, null)}
      onNewTab={() => railUpdate(slot.sessionId, (cur) => openLauncherTab(cur))}
      onChooseLaunch={(kind) => {
        railUpdate(slot.sessionId, (cur) => chooseFromLauncher(cur, { kind }));
        if (kind === 'browser') claimPanel(slot.sessionId); // 从「新标签」里选浏览器 = 立刻把画面给它
      }}
      onOpenFile={(file) => openArtifactRef.current?.(file, slot.sessionId)}
      onOpenStep={slot.key === 'main' ? openStep : (s) => openStep({ ...s, sessionId: slot.sessionId })}
      onArtifactPage={(key, n) => handleArtifactPage(slot.sessionId, key, n)}
      isPanelOwner={String(panelOwner) === String(slot.sessionId)}
      onClaimPanel={() => claimPanel(slot.sessionId)}
    />
  );
  // 0.34.6 打字回显提速：MessageList 套 React.memo，回调走 latest-ref——包装函数引用稳定（memo 生效，
  // 敲键盘 setInput 不再把整棵消息树拖进重渲染），每次 render 仍把最新闭包挂进 ref（不会调到过期闭包）。
  const msgApiRef = useRef(null);
  const msgApi = useMemo(() => ({
    onSendRecover: (text) => msgApiRef.current?.send({ text, pasted: [] }),
    onOpenArtifact: (...a) => msgApiRef.current?.openArtifact(...a),
    onEditMessage: (...a) => msgApiRef.current?.editMessage(...a),
    onOpenStep: (...a) => msgApiRef.current?.openStep(...a),
    onRewindFiles: (...a) => msgApiRef.current?.openRewindFiles(...a),
    onAskUserAnswer: (...a) => msgApiRef.current?.answerAskUser(...a),
  }), []);
  msgApiRef.current = { send, openArtifact, editMessage, startEdit, openStep, openRewindFiles, answerAskUser };

  return (
    <div className="app-root h-full flex flex-col bg-base text-ink">
      {/* 液态玻璃的底：两团极暗的金色/青色光晕（玻璃要有东西可以折射） */}
      <div className="app-ambient" aria-hidden="true" />
      <TitleBar y={y} theme={theme} onToggleTheme={toggleTheme}
        sidebarCollapsed={sidebarCollapsed} onToggleSidebar={toggleSidebar} />
      <div className="relative z-[1] flex-1 min-h-0 flex text-ink">
      {/* ---- 左栏（液态玻璃）：设置/用量页改全屏布局，不露会话侧栏 ---- */}
      {/* 侧栏始终挂载：折叠用宽度过渡而不是卸载——卸载会让主区瞬间跳 212px，
          没有任何过渡；而且侧栏里的滚动位置/展开状态都会丢。 */}
      {(page === 'chat' || page === 'superagent') && <Sidebar
        collapsed={sidebarCollapsed}
        y={y} booted={booted} page={page} projects={projects} activeProjectId={activeProjectId}
        activeId={activeId} sessions={sessions} projectSessions={projectSessions}
        showAllSessions={showAllSessions} showArchived={showArchived}
        runningIds={runningIds} sidebarUpdate={sidebarUpdate} onUpdateAction={handleSidebarUpdateAction}
        isProjectExpanded={isProjectExpanded}
        setShowAllSessions={setShowAllSessions} setShowArchived={setShowArchived}
        onNewSession={newSession} onAddProject={addProject} onToggleProject={toggleProject}
        onOpenSession={openProjectSession} onNewSessionInProject={newSessionInProject}
        onSplitSession={page === 'chat' ? splitSession : null}
        onRemoveProject={removeProject} onArchiveSession={archiveSession}
        onOpenRowMenu={(x, y2, s, p) => { setMoveOpen(false); setRowMenu({ x, y: y2, session: s, project: p }); }}
        onSettings={() => setPage('settings')}
        onMobileSettings={() => setPage('settings-mobile')}
        superAgent={superAgent} onOpenSuperAgent={openSuperAgent}
        superAgentSummary={superAgentModel.summary} superAgentProjectId={superAgentModel.model?.superAgentProjectId || ''}
      />}

      {/* ---- 主区 + 右侧产物预览 ----
          relative 是必需的：窗口不够宽时右栏降级为浮层（absolute right-0），
          浮层相对这块定位，不再把正文压没。 */}
      <div className="relative flex-1 min-w-0 flex min-h-0">
      {/* 0.43.0 分屏：主对话和分屏面板并排在同一行。.fc-chat-row 同时是容器查询的容器——
          行宽不够（主对话最小宽 + 分屏最小宽）时分屏面板整体隐藏，组件不卸载、状态不丢。 */}
      <div className="fc-chat-row flex-1 min-w-0 flex min-h-0" {...splitDrop}>
      <main className="chat-veil flex-1 min-w-0 min-h-0 flex flex-col"
        onPointerDownCapture={() => setFocusedPane('main')}>
        {!y && (
          <div className="m-4 mb-0 rounded-lg bg-amber-500/10 border border-amber-500/40 text-amber-300 text-sm px-4 py-3 transition-all duration-200">
            {t('请在 Electron 中运行：当前未检测到 window.finalcheck（浏览器直开），仅展示 UI 壳，功能不可用。')}
          </div>
        )}

        {page === 'chat' ? (
          <>
            <ChatHeader
              sessions={sessions} activeId={activeId} activeProjectId={activeProjectId} projects={projects}
              busy={busy} showSetup={showSetup} y={y} cfg={cfg}
              onArchiveSession={archiveSession} onSaved={finishSetup} onSkip={skipSetup}
              onOpenRail={mainRailShown || activeId == null ? null : openRailLauncher}
            />

            {/* 对话区顶部状态横幅：浏览器首次提示 + 草稿页后台运行会话 */}
            <ChatStatusBanners
              browserFirstUseNote={browserFirstUseNote}
              onGoSettings={() => setPage('settings')}
              onDismissBrowserNote={() => setBrowserFirstUseNote(false)}
              activeId={activeId}
              draftRunners={draftRunners}
              onOpenProjectSession={openProjectSession}
              onOpenSession={openSession}
            />

            {hasMsgs ? (
              <MessageList
                messages={chatMessages} activeId={activeId} providers={providers} artifactPath={currentRailTab?.kind === 'artifact' ? currentRailTab.payload.path : null}
                openWorkflowRaw={openWorkflowRaw} setOpenWorkflowRaw={setOpenWorkflowRaw}
                scrollRef={scrollRef} stickRef={stickRef} jumpingRef={jumpingRef}
                jumpFlag={jumpFlagRef.current} y={y}
                onSendRecover={msgApi.onSendRecover}
                onOpenArtifact={msgApi.onOpenArtifact} onEditMessage={msgApi.onEditMessage} onOpenStep={msgApi.onOpenStep} onRewindFiles={busy ? null : msgApi.onRewindFiles}
                compaction={compaction}
                askCards={visibleAskCards}
                onAskUserAnswer={msgApi.onAskUserAnswer}
              />
            ) : (
              <EmptyState y={y} demoBusy={demoBusy} setDemoBusy={setDemoBusy}
                setMessages={setMessages} setInput={setInput} inputRef={inputRef} />
            )}

            {/* 上下文压缩已移到 MessageList 内部作为正文分隔线（0.32.9）：
                压缩是会话事件（改的是这条会话的历史长度），完成后的分隔线要留在历史里；
                挂在输入框上方会随状态消失，自动压缩更是完全无痕。 */}

            {/* 输入区（与消息区同宽） */}
            <Composer
              y={y} input={input} setInput={setInput} attachments={attachments} setAttachments={setAttachments}
              comments={activeComments} onRemoveComment={removeComment}
              pastedBlocks={pastedBlocks} setPastedBlocks={setPastedBlocks}
              editing={editing} dragging={dragging} busy={busy} stopping={stopping} compacting={compacting}
              onToggleEditRestore={(on) => setEditing((e) => (e ? { ...e, restoreFiles: on } : e))}
              planMode={!!planModes[activeId || '__draft__']}
              onTogglePlan={() => setPlanModes((m) => { const k = activeId || '__draft__'; return { ...m, [k]: !m[k] }; })}
              steering={!!steeringIds[activeId]}
              approval={approval} approvalSessionTitle={approvalSessionTitle} queueItems={queueItems} menu={menu} providerMenu={providerMenu}
              permMode={permMode} ctxStats={ctxStats} tokenSpeed={tokenSpeed} skills={skills} cfg={cfg} sessCfg={sessCfg}
              effortPos={effortPos} activeId={activeId} slashIndex={slashIndex} setSlashIndex={setSlashIndex}
              onNotice={pushNotice}
              inputRef={inputRef} modelMenuRef={modelMenuRef}
              setDragging={setDragging} setMenu={setMenu} setProviderMenu={setProviderMenu} setEffortPos={setEffortPos}
              setSessCfg={setSessCfg} setCfg={setCfg} setPermMode={setPermMode}
              cancelEdit={cancelEdit} chooseSlash={chooseSlash} decideApproval={decideApproval}
              steerQueueItem={steerQueueItem} moveQueueItemToInput={moveQueueItemToInput}
              removeQueueItem={removeQueueItem} sendQueueItemNow={sendQueueItemNow}
              queueHeld={queueItems.length > 0 && (queueItems[0]?.hold === true || holdsQueue(turnOutcomeRef.current.get(activeId)))}
              send={send} stop={stop}
              onGoSettings={() => setPage('settings')}
            />
          </>
        ) : page !== 'superagent' ? (
          <SettingsPage
            onBack={() => setPage('chat')}
            running={anyRunning}
            initialSection={page === 'usage' ? 'usage' : page === 'settings-mobile' ? 'mobile' : 'models'}
            theme={theme}
            onThemeChange={setTheme}
          />
        ) : null}
        {/* 0.42.1 Super-Agent 独立整页：访问过即保持挂载，切去其他会话/设置页时仅 hidden 隐藏，
            不丢失排队消息、输入框草稿与右栏 tabs，且后台 run-settled 后可自动发出排队消息 */}
        {(page === 'superagent' || superAgentVisited) ? (
          <SuperAgentPage
            hidden={page !== 'superagent'}
            y={y}
            superAgent={superAgent}
            model={superAgentModel.model}
            error={superAgentModel.error}
            hasApi={superAgentModel.hasApi}
            onToggleListen={toggleSuperAgentListen}
            onOpenTaskSession={openTaskSession}
            onRefresh={superAgentModel.refresh}
            railSidebarWidth={sidebarPx}
            approval={approval}
            approvalSessionTitle={approvalSessionTitle}
            decideApproval={decideApproval}
            cfg={cfg} setCfg={setCfg} permMode={permMode} setPermMode={setPermMode} skills={skills}
            onGoSettings={() => setPage('settings')}
          />
        ) : null}
      </main>
      {/* 0.43.0 两条右栏：主对话一列（紧跟主对话）、分屏一列（紧跟分屏），每条会话读自己那份；
          放不下时由 planTwoRailLayout 决定谁收成窄条 / 隐藏 */}
      {mainRailSlot && !mainRailSlot.hidden ? railView(mainRailSlot) : null}
      {/* 分屏面板：离开对话页只是隐藏（不卸载）——排队消息、正在跑的回合都要留着。
          key = 会话 id：换一条会话分屏就整个重建，上一条没返回的异步结果随旧实例作废，不会串进新会话 */}
      {splitId ? (
        <SplitChatPane
          key={splitId}
          y={y} sessionId={splitId} title={splitTitle} hidden={page !== 'chat'}
          providers={providers} cfg={cfg} setCfg={setCfg} permMode={permMode} setPermMode={setPermMode}
          askCards={splitAskCards} onAskUserAnswer={msgApi.onAskUserAnswer}
          onOpenArtifact={splitOpenArtifact} onGoSettings={openSettingsPage}
          onSwitch={splitApi.onSwitch} onClose={splitApi.onClose} onSettled={splitApi.onSettled}
          onOpenRail={splitApi.onOpenRail}
          onFocus={splitApi.onFocus}
          artifactPath={splitRailActiveArtifact}
          widthPx={splitPaneW}
        />
      ) : null}
      {splitRailSlot && !splitRailSlot.hidden ? railView(splitRailSlot) : null}
      </div>
      {/* 正把侧栏会话行拖到对话区上方：提示层。pointer-events-none，拖动事件照常落到下面的元素 */}
      <SplitDropOverlay visible={splitDrag} />
      </div>
      </div>
      {/* 会话右键菜单 / 重命名 / 确认框（顺序与拆分前一致） */}
      <RewindFilesDialog state={rewindBox} onConfirm={confirmRewindFiles} onClose={() => setRewindBox(null)} />
      {/* 0.33.9：图片大图（输入框附件 / 你发出去的图片点开） */}
      <ImageLightbox onOpenInRail={(p) => { const sid = activeIdRef.current; if (sid == null) return; setRailCollapsedFor(sid, false); openArtifact(p, sid); }} />
      <Dialogs
        y={y} rowMenu={rowMenu} moveOpen={moveOpen} renameBox={renameBox} confirmBox={confirmBox}
        projects={projects} activeModel={activeModel} ctxStats={ctxStats} rowMenuRef={rowMenuRef}
        onCloseRowMenu={() => setRowMenu(null)}
        onDismissRowMenu={() => { setRowMenu(null); setMoveOpen(false); }}
        onToggleMove={() => setMoveOpen((v) => !v)}
        onMoveSession={moveSession} onPatchFlags={patchFlags}
        onStartRename={(session, projectId) => { setRenameBox({ session, value: session.title, projectId }); setRowMenu(null); }}
        onRemoveSession={removeSession} onCopyText={copyText}
        onOpenArtifact={openArtifact} onGoSettings={() => setPage('settings')} onSplitSession={page === 'chat' ? splitSession : null}
        onNotice={(content) => setMessages((prev) => [...prev, { role: 'notice', content }])}
        onRenameChange={(value) => setRenameBox({ ...renameBox, value })}
        onSaveRename={saveRename} onCloseRename={() => setRenameBox(null)}
      />
    </div>
  );
}
