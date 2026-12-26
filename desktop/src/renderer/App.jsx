// DeepSeek 式对话主界面：左栏品牌 + 会话列表，中央聊天流（工具调用渲染富卡片）
// 仅两个视图：「对话」（默认）与「模型设置」（左下角齿轮进入）
// 拆分后 App 只保留状态 / effects / handler 与编排；展示与弹层在 components/ 下按职责分开。
import React, { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { createFlag } from './lib/flag-store.mjs';
import SettingsPage from './pages/SettingsPage.jsx';
// 0.42.1 Super-Agent 独立整页（page === 'superagent'）：不再走右栏 tab
import SuperAgentPage from './pages/SuperAgentPage.jsx';
import { useSuperAgentModel } from './lib/use-super-agent-model.mjs';
import { SA_TEXT } from './lib/orchestrator-view.mjs';
import { api } from './lib/ui.jsx';
import { mergeRunningRun, shouldReloadSessionFromDisk } from './lib/session-restore.mjs';
import { acceptRunPacket, createReattachPoller, reattachedRun } from './lib/agent-resume.mjs';
import { classifyPacket, isOwnSync, sameQueue, selfOrigin } from './lib/remote-sync.mjs';
import { filterAskCardsByTrace, hideAskTracesForCards } from './lib/ask-cards.mjs';
import { applyAgentEvent, mergeTraceIntoEvents } from './lib/process-events.mjs';
import { RightRail } from './chat/RightRail.jsx';
// 0.32.0 右栏多标签归约（产物 / 内嵌浏览器 / 子代理并存）
import { emptyRail, openRailTab, activateRailTab, closeRailTab, shouldShowRail, activeRailTab, patchRailTab, railForSession, snapshotRail, ensureBrowserRailTab, browserRailOpen, openLauncherTab, chooseFromLauncher } from './lib/rail-tabs.mjs';
import { shouldShowStepPanel } from './lib/panel-visibility.mjs';
// 0.43.0：两条右栏的宽度分配（纯函数）+ 窗口宽度（行宽 = 窗口 − 侧栏）
import { planTwoRailLayout } from './lib/panel-layout.mjs';
import { useWindowWidth } from './lib/use-window-width.mjs';
import { buildSendHistory } from './lib/interrupted-digest.mjs';
import { LIGHTBOX_EVENT } from './lib/lightbox.mjs';
// 0.41.3：发送闸门（只有图片也能发） + 上下文用量按会话缓存（切会话立刻有值）的纯函数
import { hasSendableContent, composeFinalText } from './lib/send-gate.mjs';
import { getCtxStats, putCtxStats, dropCtxStats, ctxRefreshDelay } from './lib/ctx-stats-cache.mjs';
// 双语：t() 在英文模式查词典、中文模式原样返回；useLanguage() 只负责切换语言时触发重渲染
import { t, setLanguage, resolveLanguage } from './i18n/core.mjs';
import { useLanguage } from './i18n/index.jsx';
// 主题：dark（墨黑鎏金，默认）/ light（宣纸暖白）。颜色本体在 styles.css 的 CSS 变量里，
// 这里只管状态、持久化与落到 <html data-theme>。
import { readCachedTheme, writeCachedTheme, applyThemeToDocument, normalizeTheme, nextTheme } from './lib/theme.mjs';
import {
  modelIdsOf, nextQueueId, nextPasteId, countLines, needsFirstRunSetup, prettyTitle, baseName, expandSkill, modelDisplayLabel,
  parseWakeCommand,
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
import { OPEN_STEP_EVENT } from './lib/spawn-agent.mjs';
import { OPEN_ARTIFACT_EVENT } from './lib/tool-images.mjs';
import ImageLightbox from './components/ImageLightbox.jsx';
import SplitChatPane from './components/SplitChatPane.jsx';
import { canSplitWith, findSessionRecord, isSplitDrag, splitIdFromDrop } from './lib/split-view.mjs';
import { ZOOM_EVENT } from './components/ZoomSettings.jsx';
import { zoomActionForKey } from './lib/zoom-keys.mjs';
// 兼容原来的模块出口（外部若按旧路径取这两个函数/组件仍可用）
export { needsFirstRunSetup, formatDemoAuditSummary } from './lib/app-helpers.mjs';
export { default as FirstRunCard } from './components/FirstRunCard.jsx';

// 右栏存储的键：草稿（activeId 为 null）用 ''
const railKeyOf = (sid) => String(sid ?? '');
// 某个会话的右栏折叠状态；没有单独记录的会话沿用它（__default 是旧版全局开关的迁移值）
const collapsedInMap = (map, sid) => {
  const key = railKeyOf(sid);
  const m = map && typeof map === 'object' ? map : {};
  return Object.prototype.hasOwnProperty.call(m, key) ? m[key] === true : m.__default === true;
};

// ---- 排队（AI 回合进行中还能继续发消息）的纯函数 ----
// 注释段 + BEGIN/END 标记供 tests/queue-steer.test.mjs 提取单测：这里不要写副作用、不要依赖 React/JSX。
/* QUEUE-HELPERS-BEGIN */
const enqueue = (list, item) => [...(Array.isArray(list) ? list : []), item];
const takeNext = (list) => {
  const l = Array.isArray(list) ? list : [];
  return l.length ? { item: l[0], rest: l.slice(1) } : { item: null, rest: l };
};
const removeById = (list, id) => {
  const l = Array.isArray(list) ? list : [];
  return l.some((x) => x && x.id === id) ? l.filter((x) => x && x.id !== id) : l;
};
const moveToInput = (list, id) => {
  const l = Array.isArray(list) ? list : [];
  const item = l.find((x) => x && x.id === id) || null;
  return { item, rest: item ? l.filter((x) => x && x.id !== id) : l };
};
/* QUEUE-HELPERS-END */

// ---- Steer（照 ZCode：消息立刻上屏 + 中断当前回合 + 用这条消息重开一回合）的纯函数 ----
// 同样用 BEGIN/END 标记隔离，供 tests/queue-steer.test.mjs 提取单测：无副作用、无 React、无 JSX。
/* STEER-HELPERS-BEGIN */
// 排队项 → 真正发出去的正文（与 sendOnce 的组装顺序一致：正文 → 粘贴块 → 附件清单）
const steerMessageText = (item) => {
  const typed = String((item && item.text) || '').trim();
  const pasted = ((item && item.pasted) || []).filter((x) => String(x || '').trim());
  const previews = (item && item.previews) || [];
  const attach = previews.length ? '[附件]\n' + previews.map((a) => `- ${a.path}`).join('\n') : '';
  return [typed, ...pasted, attach].filter((x) => String(x || '').trim()).join('\n\n');
};
// 乐观上屏：插在「正在流式的助手气泡」之前（保持「最后一条是 assistant」的归约约定），
// local:true 表示只是本地占位——sendOnce 组织 wire history 时会过滤掉它，
// 真实消息随后由 sendOnce 自己入列，避免同一条消息出现两条。
const insertUserBubble = (messages, text) => {
  const list = Array.isArray(messages) ? messages : [];
  const bubble = { role: 'user', content: String(text || ''), local: true };
  const i = list.length - 1;
  if (i >= 0 && list[i] && list[i].role === 'assistant' && list[i].streaming) {
    return [...list.slice(0, i), bubble, list[i]];
  }
  return [...list, bubble];
};
// Steer 的一次原子状态迁移：取排队项 → 出队 + 上屏。item=null 表示这条已经不在了（幂等）。
const planSteer = (queue, messages, id) => {
  const list = Array.isArray(queue) ? queue : [];
  const item = list.find((x) => x && x.id === id) || null;
  if (!item) return { item: null, queue: list, messages: Array.isArray(messages) ? messages : [], text: '' };
  const text = steerMessageText(item);
  return { item, queue: list.filter((x) => x && x.id !== id), messages: insertUserBubble(messages, text), text };
};
/* STEER-HELPERS-END */

// ---- 队列泵闸门 / 停止看门狗（纯函数，供 tests/queue-steer.test.mjs 提取单测） ----
// 事故：用户点了停止（或回合以报错收尾）后，队列泵只看「不忙」就自动发下一条，
// 于是「停止」之后又自己跑起来一轮；另外 stoppingIds 若因窄竞态没被 turn-end 清掉，
// 会话会永久停在「停止中…」，之后每次发送只入队、永不发出。
/* PUMP-HELPERS-BEGIN */
// 回合收尾类型：'ok' 正常结束 / 'stopped' 用户停止 / 'error' 失败收尾
const turnOutcomeOf = (r) => {
  if (!r || typeof r !== 'object') return 'ok';
  if (r.cancelled || r.error === '已取消') return 'stopped';
  if (r.error) return 'error';
  return 'ok';
};
// 是否允许自动发队首（用户没在看时也不抢跑）：stopped / error 收尾必须由用户手动点发送
const holdsQueue = (outcome) => outcome === 'stopped' || outcome === 'error';
const canAutoPump = ({ sid, busy, stopping, pumping, inflight, steering, outcome, headHeld } = {}) => {
  if (!sid || busy || stopping || pumping || inflight || steering) return false;
  if (headHeld) return false; // 重启后恢复的「待发送」：必须用户点发送，不能自己跑
  return !holdsQueue(outcome);
};
// 「停止中…」看门狗：超过 timeoutMs 还没等到 turn-end 的会话 id
const STOPPING_WATCHDOG_MS = 15000;
const expiredStopping = (stoppingAt, now, timeoutMs = STOPPING_WATCHDOG_MS) => {
  const map = stoppingAt && typeof stoppingAt === 'object' ? stoppingAt : {};
  const at = Number(now) || 0;
  return Object.keys(map).filter((id) => at - Number(map[id] || 0) >= timeoutMs);
};
/* PUMP-HELPERS-END */

// 主进程 error-guard 的失败返回体（{ error, code:'IPC_FAILED' }）→ 抛成异常：
// 调用点已有的 catch 就能给出可见提示，而不是把错误对象当数据继续渲染（= 界面空白/卡住）。
// 其他业务对象里的 .error（如 /compact 的 { error }）保持原样，由各调用点自己判断。
const unwrapIpc = (r) => {
  if (r && typeof r === 'object' && !Array.isArray(r) && r.code === 'IPC_FAILED' && typeof r.error === 'string') {
    throw new Error(r.error);
  }
  return r;
};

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
  const approvalsRef = useRef([]);    // 排队中的审批（并行子代理可能同时要命令审批）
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
  const [approval, setApproval] = useState(null); // 待审批：{callId, tool, summary}（主进程 fail-closed 推送）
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
  // 首次使用向导：本会话内可「稍后配置」跳过（存 localStorage）
  const [setupDismissed, setSetupDismissed] = useState(() => {
    try { return typeof localStorage !== 'undefined' && localStorage.getItem('fc.setupSkipped') === '1'; } catch { return false; }
  });
  const [demoBusy, setDemoBusy] = useState(false);
  const [ctxStatsBySession, setCtxStatsBySession] = useState({});
  // 0.41.3：上下文用量按会话分开存（切回看过的会话当场就有值，不再先显示上一个会话的数字）
  const ctxStats = useMemo(() => getCtxStats(ctxStatsBySession, activeId), [ctxStatsBySession, activeId]);
  const writeCtxStats = useCallback((sessionId, stats) => {
    setCtxStatsBySession((map) => putCtxStats(map, sessionId, stats));
  }, []);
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
  // 0.42.0 Super-Agent（总控）设置：{ enabled, name, avatarPath, avatarDataUrl, sessionId }
  // 主进程是权威值：挂载时拉一次 + 订阅 onChanged（主进程 set 之后也会推，两边不会不同步）
  const [superAgent, setSuperAgent] = useState(null);
  // 0.42.0 首次点开关：主进程会新建「总控会话」——侧栏列表得跟着刷新，否则那条会话要等下次切项目才出现
  // （refreshSessions 定义在下方；用 ref 存最新函数，避免 effect 依赖顺序问题）
  const refreshSessionsRef = useRef(null);
  useEffect(() => {
    if (!y?.superAgent?.get) return undefined;
    let alive = true;
    const prevSessionId = { current: null };
    Promise.resolve(y.superAgent.get()).then((r) => {
      if (!alive || !r || typeof r !== 'object') return;
      prevSessionId.current = r.sessionId || null;
      setSuperAgent(r);
    }).catch(() => {});
    const off = y.superAgent.onChanged?.((p) => {
      if (!alive || !p || typeof p !== 'object') return;
      setSuperAgent(p);
      // 主进程新建/换了总控会话 → 刷新当前项目的会话列表，让侧栏立刻出现那一行
      if (p.sessionId && p.sessionId !== prevSessionId.current) {
        prevSessionId.current = p.sessionId;
        try { refreshSessionsRef.current?.(); } catch { /* 刷新失败不阻断 */ }
      }
    });
    return () => { alive = false; try { off?.(); } catch { /* 取消订阅失败不影响卸载 */ } };
  }, [y]);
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

  // 会话级模型默认值：新会话继承全局默认，之后各会话互不影响
  const cfgDefaults = () => {
    const list = (cfg?.providers || []).filter((p) => p.enabled && p.baseUrl && p.apiKey && p.models?.length);
    const p = list.find((x) => x.id === cfg?.activeProviderId) || list[0] || null;
    const ids = modelIdsOf(p);
    const model = (p && cfg?.activeModel && ids.includes(cfg.activeModel)) ? cfg.activeModel : (ids[0] || '');
    return { providerId: p?.id || '', model, effort: cfg?.thinkingEffort || 'max' };
  };
  const applySessionCfg = (s) => {
    const mc = s?.modelConfig || {};
    const d = cfgDefaults();
    setSessCfg({ providerId: mc.providerId || d.providerId, model: mc.model || d.model, effort: mc.effort || d.effort });
  };
  useEffect(() => {
    if (!cfg) return;
    setSessCfg((prev) => {
      if (prev.providerId && prev.model) return prev;
      const d = cfgDefaults();
      return { providerId: prev.providerId || d.providerId, model: prev.model || d.model, effort: prev.effort || d.effort };
    });
  }, [cfg]);
  const [booted, setBooted] = useState(false);
  const scrollRef = useRef(null);
  const inputRef = useRef(null);
  const stickRef = useRef(true); // 是否跟随输出（用户往上翻时不再抢滚动条）
  const modelMenuRef = useRef(null); // 模型菜单 + 供应商子菜单 + 触发按钮
  const rowMenuRef = useRef(null);   // 会话右键菜单内容

  // 0.33.3：自动跟随的补滚帧（见 autoScroll）。每个 token 都会走一次 autoScroll，
  // 不先取消上一帧就会叠出一串排队 rAF，长会话里这些帧互相踩，滚动位置来回抖。
  const followRafRef = useRef(0);

  const scrollDown = () => {
    stickRef.current = true;
    setShowJump(false);
    requestAnimationFrame(() => {
      const el = scrollRef.current;
      if (el) el.scrollTop = el.scrollHeight;
    });
  };
  // 只有用户本来就在底部附近才自动跟随；往上看历史时保持不动。
  // 0.33.3（用户实测「流式输出跟不到底」）：不能再只写一次 `scrollTop = scrollHeight`。
  // 消息行带 content-visibility:auto（styles.css 的 .cv-auto），视口外的行只按 400px 记账，
  // 而一条含大标题/表格的回答真实高度 1500-2500px；新长出来的那段在视口下方、按估计值参与布局，
  // 赋值那一刻读到的 scrollHeight 是「假底部」，下一帧真实布局追上来才撑开 → 人总被落下一屏。
  // 这里改成连续贴几帧：**每帧都重新读 scrollHeight 再赋值**，让刚滚进视口的行按真实高度撑开，
  // 下一帧再把这段新高度吃掉；连续 3 帧足够走完「进入视口 → 真实布局 → 再贴一次」。
  //
  // 两个都试过、被实测否掉的写法（别再改回去）：
  //   · 最后一个节点 scrollIntoView({block:'end'})：目标节点自身在视口外时几何同样是 400px 估计值，
  //     实测 1800px 的新块之后仍然落后 1768px（和单次赋值一模一样）；还会顺带滚外层容器。
  //   · 同帧内循环「赋值 → 读回 gap 判断要不要再来一次」：刚赋值完 gap 恒为 0，
  //     判定必然当场收手，等于没修；必须跨帧判定（下一帧的重排结果才是真的）。
  // 为什么不在流式期间常挂 .cv-off：那等于每来一个 token 把整条会话（实测一个会话 14k DOM 节点）
  // 全量布局一次，输入框和动画会明显发卡。这里每批 token 只多花 2 帧的滚动赋值。
  const autoScroll = () => {
    if (!stickRef.current) return;
    const el = scrollRef.current;
    if (!el) { setShowJump(false); return; }
    // 每个 token 都走一次：先取消上一批排着的帧，免得几串帧互相踩、滚动位置来回抖
    cancelAnimationFrame(followRafRef.current);
    let frames = 0;
    const pin = () => {
      followRafRef.current = 0;
      // 用户在这几帧之间往上翻了：立刻停手，别把人家拽回底部
      if (!stickRef.current || scrollRef.current !== el) return;
      el.scrollTop = el.scrollHeight;
      if (++frames < 3) followRafRef.current = requestAnimationFrame(pin);
    };
    pin();
    setShowJump(false);
  };
  useEffect(autoScroll, [messages, askCards]);

  const cacheProjectSessions = (projectId, list) => {
    if (!projectId) return;
    projectSessionsRef.current = { ...projectSessionsRef.current, [projectId]: Array.isArray(list) ? list : [] };
    setProjectSessions(projectSessionsRef.current);
  };

  // 当前项目列表的读写都走这里：同一份数据写进 sessions 与对应项目缓存
  const refreshSessions = async (projectId = activeProjectIdRef.current) => {
    if (!y) return [];
    try {
      // 0.35：按项目 id 列（只读、不看主进程的「当前项目」）。手机和电脑可以各看各的项目，
      // 主进程那个全局「当前项目」随时可能被另一端切走，不能再当事实源。
      const list = projectId && y.projects?.sessions
        ? unwrapIpc(await y.projects.sessions(projectId))
        : unwrapIpc(await y.sessions.list());
      // IPC 期间用户切走了：sessions.list() 读的是主进程「那一刻」的当前项目，
      // 不能把它写进旧项目的缓存；按只读 IPC 重新核对一次归属。
      if (projectId && projectId !== activeProjectIdRef.current) {
        return loadProjectSessions(projectId, { force: true });
      }
      setSessions(list);
      cacheProjectSessions(projectId, list);
      return list;
    } catch { return []; }
  };
  // 0.42.0：Super-Agent 的 onChanged 回调要能触发刷新（它在 effect 里先于本定义注册）——把最新函数挂到 ref 上
  refreshSessionsRef.current = refreshSessions;

  // 刷新某个项目：当前项目沿用 sessions.list()（和聊天区同一份事实源），
  // 别的项目走只读 IPC（finalcheck:projects:sessions），不切当前项目、不动环境变量。
  const refreshProjectSessions = async (projectId) => {
    if (!y || !projectId) return [];
    if (projectId === activeProjectIdRef.current) return refreshSessions(projectId);
    try {
      const list = y.projects?.sessions ? unwrapIpc(await y.projects.sessions(projectId)) : [];
      cacheProjectSessions(projectId, list);
      return list;
    } catch { return []; }
  };

  // 展开别的项目时才拉会话（惰性 + 缓存）：已缓存/in-flight 都不再发 IPC
  const loadProjectSessions = async (projectId, { force = false } = {}) => {
    if (!projectId) return [];
    if (!y?.projects?.sessions) { cacheProjectSessions(projectId, []); return []; }
    if (!force && projectSessionsRef.current[projectId] !== undefined) return projectSessionsRef.current[projectId];
    if (loadingProjectsRef.current.has(projectId)) return projectSessionsRef.current[projectId] || [];
    loadingProjectsRef.current.add(projectId);
    try {
      const list = unwrapIpc(await y.projects.sessions(projectId));
      cacheProjectSessions(projectId, list);
      return projectSessionsRef.current[projectId];
    } catch {
      cacheProjectSessions(projectId, []);
      return [];
    } finally {
      loadingProjectsRef.current.delete(projectId);
    }
  };

  // 按会话 id 找它属于哪个项目（缓存里的会话只属于一个项目）
  const projectIdOfSession = (sessionId) => {
    if (!sessionId) return null;
    for (const [pid, list] of Object.entries(projectSessionsRef.current)) {
      if (Array.isArray(list) && list.some((s) => s.id === sessionId)) return pid;
    }
    return null;
  };

  // 局部更新某个项目的会话列表（标题/轮数）；当前项目同时更新 sessions
  const patchSessionsOf = (projectId, fn) => {
    if (!projectId) return;
    const prev = projectSessionsRef.current[projectId] || [];
    const next = fn(prev);
    cacheProjectSessions(projectId, next);
    if (projectId === activeProjectIdRef.current) setSessions(next);
  };

  const refreshProjects = async () => {
    if (!y?.projects) return [];
    try { const list = unwrapIpc(await y.projects.list()); setProjects(list); return list; } catch { return []; }
  };

  // 0.42.1：总控会话不进任何会话列表，也不该被「自动打开」（切项目 / 启动 / 删会话后）
  const superAgentSessionId = String(superAgent?.sessionId || '');
  const firstOpenable = (list) => (
    Array.isArray(list)
      ? list.find((x) => !x.archived && String(x.id) !== superAgentSessionId)
      : null
  ) || null;

  // 0.42.1 Super-Agent 模型（独立整页的「任务进度」+ 左栏那一行的副标题/徽标；进入页面即标已读清掉旧红点）
  const [superAgentSeenAt, setSuperAgentSeenAt] = useState(() => {
    try { return Number(localStorage.getItem('fc.superAgentSeenAt')) || 0; } catch { return 0; }
  });
  const superAgentModel = useSuperAgentModel(y, superAgent?.sessionId || null, { lastSeenReportAt: superAgentSeenAt });
  useEffect(() => {
    if (page !== 'superagent') return;
    const latest = (superAgentModel.model?.reports || []).reduce((m, r) => Math.max(m, Number(r?.at) || 0), 0);
    const mark = Math.max(Date.now(), latest);
    if (mark > superAgentSeenAt) {
      setSuperAgentSeenAt(mark);
      try { localStorage.setItem('fc.superAgentSeenAt', String(mark)); } catch { /* 忽略 */ }
    }
  }, [page, superAgentModel.model?.reports, superAgentSeenAt]);

  // 当前项目默认展开；显式状态优先（可同时展开多个 Workspace）
  const isProjectExpanded = (p) => {
    const v = expandedProjects[p.id];
    if (typeof v === 'boolean') return v;
    return p.id === activeProjectId;
  };

  // 切「当前项目」只影响模型/权限/New Session 的归属，并保持所有已展开的 Workspace 展开
  const activateProject = (id) => {
    const prev = activeProjectIdRef.current;
    setExpandedProjects((s) => {
      const next = { ...s };
      if (prev && isProjectExpanded({ id: prev })) next[prev] = true; // 已展开的项目离开后不折叠
      if (id) next[id] = true; // 切过去/点会话的项目保持展开
      return next;
    });
    activeProjectIdRef.current = id || null;
    setActiveProjectId(id || null);
  };

  // 记录「当前所在会话/草稿」的项目归属；顶栏 New Session 的默认归属靠它，
  // 即使侧栏只是展开/收起其它 Workspace（不切当前项目）也不会跟着漂。
  const rememberSessionProject = (projectId) => {
    const id = projectId || null;
    activeSessionProjectIdRef.current = id;
    setActiveSessionProjectId(id);
  };

  // 切项目只切 UI 视角（ZCode 语义）：不中断任何在跑的回合，runsRef 里的后台流原样保留
  const switchProject = async (p) => {
    if (!p) return;
    // 失败必须可见：以前这里没有 catch，主进程一拒就是一整条未处理的 Promise + 界面毫无反应
    try {
      unwrapIpc(await y.projects.select(p.id));
    } catch (e) {
      setMessages((prev) => [...prev, { role: 'notice', content: t('切换项目失败：{msg}', { msg: e?.message || e }) }]);
      return;
    }
    activateProject(p.id);
    rememberSessionProject(p.id); // 项目里没有可打开的会话时，空白草稿也属于这个项目
    // 0.36.5：这里不再提前清空输入框。草稿按会话存取（见上面 composerDraftsRef）：会话一切换，
    // 那个 layout effect 会先存下当前会话的草稿再换成目标会话的。提前 setInput('') 发生在 activeId
    // 还是旧会话的时候，草稿记录会把旧会话记成「空的」——跨项目点会话，刚离开那个会话的草稿就丢了。
    const list = await refreshSessions(p.id);
    const pick = firstOpenable(list);
    if (pick) await openSession(pick.id, p.id);
    else { resetDraftState(); }
    setPage('chat');
  };

  // 工作区行：只展开/收起它自己的会话，不再切「当前项目」（切项目发生在点会话时）
  const toggleProject = (p) => {
    const expanded = isProjectExpanded(p);
    setExpandedProjects((s) => ({ ...s, [p.id]: !expanded }));
    if (!expanded) loadProjectSessions(p.id); // 首次展开才拉；有缓存直接命中
  };

  // 展开的「非当前」项目：惰性拉一次（缓存命中不重复 IPC）；当前项目由 refreshSessions 维护
  useEffect(() => {
    if (!y?.projects?.sessions) return;
    for (const p of projects) {
      if (p.id === activeProjectIdRef.current) continue;
      if (!isProjectExpanded(p)) continue;
      loadProjectSessions(p.id);
    }
    // eslint 不扫 JSX 文件；loadProjectSessions 每次都重新创建，靠缓存/in-flight 去重
  }, [projects, expandedProjects, activeProjectId]);

  const addProject = async () => {
    if (!y?.pickDirectory || !y?.projects) return;
    const dir = await y.pickDirectory();
    if (!dir) return;
    try {
      const p = unwrapIpc(await y.projects.add(dir));
      await refreshProjects();
      await switchProject(p);
    } catch (e) {
      setMessages((prev) => [...prev, { role: 'notice', content: t('添加项目失败：{msg}', { msg: e?.message || e }) }]);
    }
  };

  const removeProject = async (p) => {
    if (!y?.projects) return;
    const ok = await new Promise((resolve) => setConfirmBox({
      text: t('从项目列表移除「{name}」？不会删除磁盘文件夹，只移除这里的入口。', { name: p.name }),
      resolve
    }));
    setConfirmBox(null);
    if (!ok) return;
    try {
      const r = await y.projects.remove(p.id);
      // 移除的项目：展开状态与缓存一起清掉
      const restCache = { ...projectSessionsRef.current };
      delete restCache[p.id];
      projectSessionsRef.current = restCache;
      setProjectSessions(restCache);
      setExpandedProjects((s) => { if (!(p.id in s)) return s; const n = { ...s }; delete n[p.id]; return n; });
      const list = await refreshProjects();
      if (activeSessionProjectIdRef.current === p.id) rememberSessionProject(null); // 当前会话的项目已移除：归属先清空
      if (activeProjectId === p.id) {
        const next = list[0] || r.projects?.[0];
        if (next) await switchProject(next);
        else { activateProject(null); setSessions([]); setMessages([]); setActiveId(null); }
      }
    } catch { /* 忽略 */ }
  };

  const copyText = (text) => { const p = y?.copyText?.(text); if (p?.catch) p.catch(() => {}); };
  const patchFlags = async (s, flags, projectId = null) => {
    setRowMenu(null);
    try {
      await y.sessions.flags(s.id, flags);
      await refreshProjectSessions(projectId || projectIdOfSession(s.id) || activeProjectIdRef.current);
    } catch { /* 忽略 */ }
  };
  const moveSession = async (s, targetProjectId, sourceProjectId = null) => {
    setRowMenu(null);
    setMoveOpen(false);
    try {
      unwrapIpc(await y.sessions.move(s.id, targetProjectId));
      await refreshProjectSessions(sourceProjectId || projectIdOfSession(s.id) || activeProjectIdRef.current);
      await refreshProjectSessions(targetProjectId); // 目标项目缓存同步（未展开也保持最新）
      await refreshProjects();
      if (activeIdRef.current === s.id) rememberSessionProject(targetProjectId); // 当前会话被移动：归属跟着走
    } catch (e) { setMessages((prev) => [...prev, { role: 'notice', content: t('移动失败：{msg}', { msg: e?.message || e }) }]); }
  };
  const saveRename = async () => {
    if (!renameBox) return;
    const { session, value } = renameBox;
    setRenameBox(null);
    if (!String(value || '').trim()) return;
    try {
      await y.sessions.rename(session.id, value);
      await refreshProjectSessions(renameBox.projectId || projectIdOfSession(session.id) || activeProjectIdRef.current);
    } catch { /* 忽略 */ }
  };
  // 切项目不再走「先停掉所有回合」：主进程按会话所属项目继续跑，切 Workspace 只换 UI 视角
  // projectId：这条会话所属项目（跨项目点会话时先 select 再 open，刷新缓存也落到该项目）
  const openSession = async (id, projectId = null, { stayOnCurrent = false } = {}) => {
    if (!y || (stayOnCurrent && (activeIdRef.current !== id || pageRef.current !== 'chat'))) return;
    // 0.43.0 P2（reviewer）：把正在分屏的那条会话点成主对话时，在这里同步收起分屏。
    // 只靠「提交之后」的 effect 收尾会有一帧同一会话挂两列右栏（两个 BrowserPane 对同一会话
    // 抢原生画面；分屏栏卸载时的 railVisible(false) 还会把主栏刚显示的画面一起关掉）。
    if (id != null && String(splitIdRef.current) === String(id)) setSplitId(null);
    // 这条会话已经激活且本进程还在跑这一回合：不再从磁盘重建（否则磁盘 pending 副本
    // 会和内存实时副本叠成两份，pending assistant 还会被误标「已停止」）。
    if (!shouldReloadSessionFromDisk({
      activeId: activeIdRef.current,
      sessionId: id,
      liveRun: runsRef.current.has(id),
      inflight: inflightRef.current.has(id)
    })) {
      // 0.42.6：在 Super-Agent / 设置页点击侧栏里「上次激活且仍在跑」的会话时，
      // 虽无需从磁盘重建，但必须把 page 切回 'chat'，否则画面卡在原页面切不过去。
      if (!stayOnCurrent && pageRef.current !== 'chat') setPage('chat');
      return;
    }
    try {
      let queriedRun = null;
      // 0.34.4 手机上每次调用都要绕服务器一个来回（约 0.3 秒）：运行状态和存档同时去取，不再一个等一个。
      // 查到有回合在跑时下面会在快照之后再读一次存档（保持「存档不比快照旧」），所以这里先读的那份只在没回合时用。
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
      // 有回合在跑：在快照之后重读存档（并发读到的那份可能比快照旧）；很短的回合也可能在两次之间结束，同样靠这次重读
      if (queriedRun) s = unwrapIpc(await y.sessions.open(id));
      if (stayOnCurrent && (activeIdRef.current !== id || pageRef.current !== 'chat')) return;
      // 归属：调用方传入的项目 → 会话缓存里的目录登记 → 当前项目（老会话/未登记时兜底）
      rememberSessionProject(projectId || projectIdOfSession(s.id) || activeProjectIdRef.current);
      setActiveId(s.id);
      activeIdRef.current = s.id;
      applySessionCfg(s);
      stickRef.current = true; // 切会话回到最新位置
      // 该会话还有实时提问卡时：从磁盘历史里去掉仍在 running 的 ask_user 卡片，
      // 避免「实时卡 + 历史里同一张未完成卡」重复显示。
      const hasLiveAsk = askCardsRef.current.some((c) => c.sessionId === s.id);
      const loaded = (s.messages || []).map((m) => {
        // 旧版本把「用户点停止」写成了 error='已取消' → 读档时按「已中断」还原，不再显示红色报错
        const legacyCancel = m.error === '已取消' || m.error === '已中断';
        const trace = Array.isArray(m.trace) && hasLiveAsk
          ? m.trace.filter((x) => !(x?.tool === 'ask_user' && (x.status === 'running' || x.status == null)))
          : (m.trace || []);
        return { role: m.role, id: m.id ?? null, content: m.content ?? '', error: legacyCancel ? null : (m.error ?? null), interrupted: !!m.interrupted || legacyCancel, reasoning: m.reasoning || '', trace, workedMs: m.workedMs ?? null, model: m.model ?? null, ...(m.kind ? { kind: m.kind } : {}), ...(m.source ? { source: m.source } : {}) };
      });
      // 后台还在跑的会话：把实时流叠加到磁盘历史后面（切回来能继续看到输出 + 工作流卡片）
      const run = runsRef.current.get(id);
      const merged = mergeRunningRun(loaded, run, { stopped: stoppedRef.current.has(id) });
      setMessages(merged.messages);
      setStepView(null); // 面板属于某个会话的某一步：切会话就收起，别留着上一条的上下文
      setPage('chat');
      // 排队消息存档：重启后恢复成「待发送」（hold=true），并明确告知；绝不自动发送/静默丢。
      // 本进程里已经有更新的队列时不覆盖（用户刚入队的那几条更可信）。
      try {
        const hadLocal = (queueBySession[s.id] || []).length > 0;
        if (!hadLocal && y.sessions?.queueGet) {
          const stored = await y.sessions.queueGet(s.id);
          // 0.34.5：「后台任务已结束，请继续」这种自动续跑不恢复——后台任务只活在内存里，FC 一重启就没了，
          // 恢复出来再发，模型只会收到「任务完成」却看不到任何结果（用户实测：两次「报告没有回到我这里」）。
          const restored = (Array.isArray(stored) ? stored : []).filter((it) => !it?.bgAuto);
          if (restored.length) {
            setQueueBySession((prev) => {
              if ((prev[s.id] || []).length) return prev;
              return { ...prev, [s.id]: restored.map((it) => ({ ...it, hold: true })) };
            });
            setMessages((prev) => [...prev, { role: 'notice', content: t('已恢复 {n} 条排队消息为「待发送」：点「发送」才会发出', { n: restored.length }) }]);
          }
        }
      } catch { /* 读档失败不阻断打开会话 */ }
      refreshSessions(projectId || activeProjectIdRef.current); // markRead 已在主进程清掉 unread → 绿点消失
    } catch (e) {
      // 会话打不开（文件损坏/被外部删掉）：明确说一句，别让用户以为「点了没反应」
      setMessages((prev) => [...prev, { role: 'notice', content: t('打开会话失败：{msg}', { msg: e?.message || e }) }]);
      refreshSessions(projectId || activeProjectIdRef.current);
    }
  };

  // 0.42.1 Super-Agent：点左栏那一行 → 进独立整页（page === 'superagent'），不再打开普通会话。
  // 总控会话还没建（开关没开过）时先让主进程建一个，页面才有会话数据可读。
  const openSuperAgent = async () => {
    setPage('superagent');
    try {
      let cur = await y?.superAgent?.get?.();
      if (!cur?.sessionId) {
        await y?.superAgent?.open?.();
        cur = await y?.superAgent?.get?.();
      }
      if (cur && typeof cur === 'object') setSuperAgent(cur);
    } catch (e) {
      // 建会话失败：页面自己空态就行（不把总控会话当普通会话打开，也不往聊天流里塞 notice）
      pushNotice?.(t('打开会话失败：{msg}', { msg: e?.message || e }));
    }
  };
  // 0.42.1 独立整页的「自动监听」开关
  const toggleSuperAgentListen = async (next) => {
    try {
      const r = await y?.superAgent?.set?.({ enabled: !!next });
      if (r && typeof r === 'object') setSuperAgent(r);
    } catch (e) {
      pushNotice?.(t(SA_TEXT.saveFailed, { msg: e?.message || e }));
    }
  };
  // 0.42.1 任务卡片上的「进入会话查看」→ 切到所属项目（若跨工作区）并回到对话页打开那个会话
  const openTaskSession = async (sessionId, projectId = null) => {
    if (!sessionId) return;
    const pid = projectId || projectIdOfSession(sessionId) || activeProjectIdRef.current;
    if (pid && pid !== activeProjectIdRef.current) {
      try {
        await y?.projects?.select?.(pid);
        activateProject(pid);
        await refreshSessions(pid);
      } catch { /* 回退直接打开会话 */ }
    }
    await openSession(sessionId, pid);
  };

  // 0.35 手机访问：另一端发起的回合，这边正看着那个会话 → 用和「页面重载后接回」同一条路接上
  // （openSession 会查 agentRunState 拿快照，之后的流式包按 runId/seq 续上）。同一会话同时只接一次。
  const attachingRef = useRef(new Set());
  const attachRemoteRun = (sid) => {
    if (!sid || attachingRef.current.has(sid) || pageRef.current !== 'chat') return;
    attachingRef.current.add(sid);
    void openSession(sid, null, { stayOnCurrent: true }).finally(() => { attachingRef.current.delete(sid); });
  };

  const settleReattachedRun = async (sid, runId, outcome = 'error') => {
    const run = runsRef.current.get(sid);
    if (!run?.reattached || run.runId !== runId || run.settling) return;
    run.settling = true;
    // Keep busy until disk has been reread; a queued/new turn must not race this reload.
    runsRef.current.delete(sid);
    inflightRef.current.delete(sid);
    turnOutcomeRef.current.set(sid, outcome);
    stoppingRef.current.delete(sid);
    stoppedRef.current.delete(sid);
    setStoppingIds((prev) => { const next = { ...prev }; delete next[sid]; return next; });
    askCardsRef.current = askCardsRef.current.filter((c) => c.sessionId !== sid);
    setAskCards(askCardsRef.current);
    try {
      if (activeIdRef.current === sid) await openSession(sid, null, { stayOnCurrent: true });
    } finally {
      // The refresh can already have attached a new invocation for the same session.
      if (!runsRef.current.has(sid) && !inflightRef.current.has(sid)) {
        setRunningIds((prev) => { const next = { ...prev }; delete next[sid]; return next; });
      }
    }
  };

  // The query also covers a lost completion notification during reload/reattach. Only
  // reattached runs poll; normal agentChat Promise finalization remains unchanged.
  useEffect(() => {
    if (!y?.agentRunState) return undefined;
    const poller = createReattachPoller({
      runs: runsRef.current,
      read: async (sid, cursor) => unwrapIpc(await y.agentRunState(sid, cursor)),
      onSettle: settleReattachedRun,
      onChange: (sid, run, startedStopping) => {
        if (startedStopping && !stoppedRef.current.has(sid)) {
          stoppedRef.current.add(sid);
          stoppingRef.current.add(sid);
          setStoppingIds((prev) => ({ ...prev, [sid]: Date.now() }));
        }
        if (activeIdRef.current !== sid) return;
        // React can run the updater after another packet arrives. Capture this revision.
        const revision = { ...run };
        const stopped = stoppedRef.current.has(sid);
        setMessages((prev) => mergeRunningRun(prev, revision, { stopped }).messages);
      }
    });
    const timer = setInterval(() => {
      for (const [sid, run] of runsRef.current) void poller.poll(sid, run);
    }, 1000);
    return () => { poller.dispose(); clearInterval(timer); };
  }, [y]);

  // 点某个 Workspace 下的会话：不属于当前项目 → 先切到它所属项目（模型/权限/New Session 跟着走），再打开。
  // 0.36.5：切项目时不再清空输入框——草稿的存取交给 activeId 那个 layout effect（原因见 switchProject）。
  const openProjectSession = async (p, s) => {
    if (!y) return;
    if (p.id !== activeProjectIdRef.current) {
      try {
        await y.projects.select(p.id);
        activateProject(p.id);
      } catch { return; }
      await refreshSessions(p.id); // 切过去后当前项目列表就位（同时写缓存）
    }
    await openSession(s.id, p.id);
  };

  // 清空「草稿页」的界面状态：不读取任何「当前项目」，项目归属由调用方决定
  const resetDraftState = () => {
    setActiveId(null);
    activeIdRef.current = null;
    stickRef.current = true;
    setMessages([]);
    setEditing(null);
    setAttachments([]);
    setInput('');
    setPastedBlocks([]);
    setStepView(null); // 新建草稿时必须收起子代理面板：否则会把上一条会话的子代理对话留在右边栏
    // 0.43.0：右栏按会话存（railStoreRef），草稿用 '' 键。新草稿不需要清谁——上一个会话的右栏
    // 还留在自己那份里，切回去原样恢复；草稿本身没有会话，右栏视图不显示（不会露出旧会话的网页/图片）。
    setSessCfg(cfgDefaults());
    setPage('chat');
    requestAnimationFrame(() => inputRef.current?.focus());
  };

  // dsh 语义：New Session 只是「开一张空白草稿」，不落盘；
  // 真正创建会话文件是在第一次发送消息那一刻（send() 里 sid 为空时 create）
  // 默认归属顺序：当前打开会话/草稿的项目 → 当前激活项目 → 第一个项目（已删除的跳过）
  const newSession = async () => {
    if (!y) { resetDraftState(); return; }
    const target = [activeSessionProjectIdRef.current, activeProjectIdRef.current]
      .map((id) => projects.find((p) => p.id === id))
      .find(Boolean) || projects[0] || null;
    if (target) {
      if (target.id !== activeProjectIdRef.current) {
        try { await y.projects.select(target.id); } catch { /* 项目已失效：仍按 UI 归属开草稿 */ }
        activateProject(target.id);
        await refreshProjectSessions(target.id); // 换到新项目后侧栏会话列表就位
      }
      rememberSessionProject(target.id); // 连续 New Session 留在同一个项目
    } else {
      rememberSessionProject(null);
    }
    resetDraftState();
  };

  // 项目行 hover 的 ＋：在该项目里开一个新对话（不触发行本身的展开/收起）
  const newSessionInProject = async (p) => {
    if (!p) return;
    if (y?.projects?.select) {
      try { await y.projects.select(p.id); } catch { /* 项目已失效：仍按 UI 归属开草稿 */ }
    }
    activateProject(p.id);
    rememberSessionProject(p.id);
    setExpandedProjects((s) => ({ ...s, [p.id]: true })); // 点 ＋ 后项目保持展开
    resetDraftState();
    await refreshProjectSessions(p.id); // 拉一次该项目的会话列表
  };

  const archiveSession = async (s, projectId = null) => {
    if (!y?.sessions?.flags) return;
    const pid = projectId || projectIdOfSession(s.id) || activeProjectIdRef.current;
    const next = !s.archived;
    try { await y.sessions.flags(s.id, { archived: next }); } catch { return; }
    if (next && splitIdRef.current === s.id) setSplitId(null); // 0.43.0：归档的正是分屏里那条 → 分屏一起收起
    const list = await refreshProjectSessions(pid);
    refreshProjects();
    // 归档正在看的那条（只在它所属项目就是当前项目时）：自动打开下一条未归档的
    if (next && activeId === s.id && pid === activeProjectIdRef.current && page === 'chat') {
      const pick = (list || []).find((x) => !x.archived && x.id !== s.id);
      if (pick) openSession(pick.id);
      else { resetDraftState(); }
    }
  };

  const removeSession = async (s, projectId = null) => {
    if (!y) return;
    const pid = projectId || projectIdOfSession(s.id) || activeProjectIdRef.current;
    // 自定义黑金确认框（原生 window.confirm 太丑，用户实测点名）
    const ok = await new Promise((resolve) => {
      setConfirmBox({
        text: t('删除会话「{title}」？此操作不可恢复。', { title: prettyTitle(s.title) || t('未命名') }),
        resolve
      });
    });
    setConfirmBox(null);
    if (!ok) return;
    try { unwrapIpc(await y.sessions.remove(s.id)); } catch { return; }
    // 0.43.0：会话删了 → 它那份右栏 / 折叠状态 / 网页画面归属一起清掉
    railStoreRef.current.delete(railKeyOf(s.id));
    setRailEpoch((e) => (e + 1) % 1e9);
    // 归属会话被删了 → 释放原生画面（用函数式更新：确认框 await 之后渲染闭包里的 panelOwner 可能已经过期）
    setPanelOwner((cur) => (String(cur) === String(s.id) ? null : cur));
    if (splitIdRef.current === s.id) setSplitId(null); // 0.43.0：删掉的正是分屏里那条 → 分屏一起收起
    setCtxStatsBySession((map) => dropCtxStats(map, s.id)); // 0.41.3：会话删了，它缓存的用量也清掉
    const wasActive = activeIdRef.current === s.id;
    if (wasActive) {
      resetDraftState();
    }
    await y.browserPanelClose?.(s.id, true);
    const list = await refreshProjectSessions(pid);
    refreshProjects();
    if (wasActive && activeIdRef.current == null && pid === activeProjectIdRef.current) {
      const pick = firstOpenable(list);
      if (pick) void openSession(pick.id);
    }
  };

  // 启动：加载项目列表，选中默认/当前项目，再加载该项目下的会话
  useEffect(() => {
    if (!y) { setBooted(true); return; }
    (async () => {
      const plist = await refreshProjects();
      const curId = await y.projects?.current?.();
      const p = plist.find((x) => x.id === curId) || plist[0] || null;
      if (p) {
        try { await y.projects.select(p.id); activateProject(p.id); } catch { /* 忽略 */ }
        const list = await refreshSessions(p.id);
        const pick = firstOpenable(list);
        if (pick) await openSession(pick.id, p.id);
      }
      setBooted(true);
    })();
    // 权限模式 / 模型 / 思考强度：启动时从配置载入（仿 ZCode Full access）
    Promise.resolve(y.getConfig?.())
      .then((c) => {
        setCfg(c || null);
        setPermMode(c?.permissionMode === 'full' ? 'full' : 'ask');
        setLanguage(resolveLanguage(c?.language, navigator.language));
        setThemeState(normalizeTheme(c?.theme)); // config.json 是权威值，覆盖本地缓存
      })
      .catch(() => {})
      .finally(() => setCfgLoaded(true));
    y.skillsList?.().then((list) => setSkills(Array.isArray(list) ? list : [])).catch(() => {});
  }, []);

  // 从设置页回到对话：重新读配置（模型/effort/主题可能在设置页改过）
  useEffect(() => {
    if (page !== 'chat' || !y) return;
    y.getConfig?.().then((c) => {
      setCfg(c);
      setPermMode(c?.permissionMode === 'full' ? 'full' : 'ask');
      setLanguage(resolveLanguage(c?.language, navigator.language));
      setThemeState(normalizeTheme(c?.theme));
    }).catch(() => {});
  }, [page]);

  // 主题落到 DOM：state 一变就改 <html data-theme>，CSS 变量整棵树跟随。
  // 同时写一份 localStorage，供下次首屏（index.html 内联脚本）防闪。
  useEffect(() => {
    applyThemeToDocument(document, theme);
    writeCachedTheme(typeof localStorage !== 'undefined' ? localStorage : null, theme);
  }, [theme]);

  // 切换主题：立即改内存 + DOM，并同步写回 config.json。
  // 为什么必须写盘：设置页读的是 config.json，标题栏读的是内存——只改内存会让两处
  // 打架（实测外观页显示「深色已选」而界面是浅色）。主题是纯界面偏好，不值得要求用户
  // 再点一次「保存」，所以这里和权限模式一样直接落盘。
  // 注意：落盘不能写在 setState 的 updater 里——StrictMode 会把 updater 跑两遍，等于写两次盘。
  const persistTheme = (next) => {
    Promise.resolve(y?.getConfig?.())
      .then((c) => y?.setConfig?.({ ...(c || {}), theme: next }))
      .catch(() => { /* 写盘失败：界面已经切了，下次启动回落深色，不阻塞用户 */ });
  };
  const setTheme = (value) => {
    const next = normalizeTheme(value);
    setThemeState(next);
    persistTheme(next);
  };
  const toggleTheme = () => {
    const next = nextTheme(theme);
    setThemeState(next);
    persistTheme(next);
  };

  // 首次使用向导：没有供应商（或全部 disabled）时显示；有可用供应商后清掉跳过标记
  const needsSetup = needsFirstRunSetup(cfg);
  useEffect(() => {
    if (!cfgLoaded || needsSetup) return; // 只有已经配好供应商时才清掉跳过标记
    setSetupDismissed(false);
    try { localStorage.removeItem('fc.setupSkipped'); } catch { /* 忽略 */ }
  }, [cfgLoaded, needsSetup]);
  const showSetup = !!y && cfgLoaded && !setupDismissed && needsSetup;

  const skipSetup = () => {
    setSetupDismissed(true);
    try { localStorage.setItem('fc.setupSkipped', '1'); } catch { /* 忽略 */ }
  };
  const finishSetup = (nextCfg, provider) => {
    setCfg(nextCfg || null);
    setSetupDismissed(true);
    try { localStorage.removeItem('fc.setupSkipped'); } catch { /* 忽略 */ }
    setSessCfg({
      providerId: provider?.id || '',
      model: modelIdsOf(provider)[0] || '',
      effort: nextCfg?.thinkingEffort || cfg?.thinkingEffort || 'max'
    });
    setPage('chat');
    requestAnimationFrame(() => inputRef.current?.focus());
  };

  // Context 指示器（2026-11-20 用户实机反馈：以前只在消息变化后才重算，压缩完上下文、
  // 或者模型在长时间跑工具时，面板上的数字一直停在旧值，看起来像「压缩没生效」）。
  // 现在两层：
  //   ① 消息/会话/配置变化后 500ms 防抖重算（保持原有的即时性）；
  //   ② 每 5 分钟定时重算一次（即使不发消息也能看到最新估算；页面隐藏时跳过，省 CPU）。
  // 0.41.3：切会话时不再等 500ms 防抖（ctxRefreshDelay 返回 0 立刻拉），结果写回「请求时那个会话」的格子，
  // 不会把旧会话的响应写进新会话。看过的会话直接从缓存显示（ctxStatsBySession）。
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

  // 定时轮询复用已有的 activeIdRef（第 182 行声明、255 行同步），不要再声明一次
  const CTX_REFRESH_MS = 5 * 60 * 1000;
  const messagesRef = useRef(messages);
  messagesRef.current = messages;
  useEffect(() => {
    if (!y?.contextStats) return undefined;
    const id = setInterval(() => {
      if (typeof document !== 'undefined' && document.hidden) return; // 后台窗口隐藏时不算
      const msgs = messagesRef.current;
      if (!Array.isArray(msgs) || !msgs.length) return; // 空会话没必要算
      const sid = activeIdRef.current;
      y.contextStats({ messages: msgs.filter((m) => !m.steer), sessionId: sid })
        .then((s) => writeCtxStats(sid, s)).catch(() => {});
    }, CTX_REFRESH_MS);
    return () => clearInterval(id);
  }, [y, activeId, writeCtxStats]);

  // 全局提示气泡：主进程进程级异常（sessionId=null 的 notice）与回合 warning 都要看得见。
  // 插入规则（2026-11-16 用户反馈「切换提示跑到了错误消息之后」）：
  //   ① 末尾有流式 assistant → 插在它之前（token 归约依赖「最后一条是 assistant」）
  //   ② 末尾是 error / notice 行 → 插在它们之后：那些行属于刚结束的这一轮，
  //      提示属于「下一轮开始前的状态」，夹在轮与轮之间的分隔位置最合理，
  //      也不会把报错顶到视野外、让用户以为错误消失了。
  //   ③ 其他情况 → 追加到末尾
  const pushNotice = (content, kind = null) => {
    const text = String(content || '').trim();
    if (!text) return;
    // kind === 'model-switch'：模型切换提示，发消息重建消息列表时要保留（见 buildSendHistory）
    const row = kind ? { role: 'notice', kind, content: text } : { role: 'notice', content: text };
    setMessages((prev) => {
      const last = prev[prev.length - 1];
      if (last?.role === 'assistant' && last.streaming) {
        return [...prev.slice(0, -1), row, last];
      }
      return [...prev, row];
    });
  };

  // 流式 token：按 sessionId 路由（多会话可同时跑；看不到的会话先攒在 runsRef 里）
  useEffect(() => {
    if (!y?.onAgentToken) return undefined;
    return y.onAgentToken((p) => {
      try {
        const sid = p && typeof p === 'object' ? p.sessionId : null;
        const txt = p && typeof p === 'object' ? p.text : '';
        if (!sid || typeof txt !== 'string' || !txt) return;
        const run = runsRef.current.get(sid);
        if (p.runId && !acceptRunPacket(run, p)) return;
        if (run) run.content += txt;
        if (activeIdRef.current !== sid) return;
        setMessages((prev) => {
          const next = [...prev];
          const last = next[next.length - 1];
          if (last?.role !== 'assistant' || last.error) return prev;
          if (last.streaming) next[next.length - 1] = { ...last, content: last.content + txt };
          // 已手动停止：只补内容，绝不把消息变回 streaming
          else if (stoppedRef.current.has(sid) && last.interrupted) next[next.length - 1] = { ...last, content: (last.content || '') + txt, streaming: false };
          return next;
        });
      } catch { /* 单个 token 异常不能让后续 token 全部丢失（否则界面停在半句） */ }
    });
  }, [y]);

  // 过程时间线：主进程 agent 事件流（含 sessionId）→ 归约到对应会话的流式消息
  useEffect(() => {
    if (!y?.onAgentEvent) return undefined;
    return y.onAgentEvent((p) => {
      const sid = p && typeof p === 'object' ? p.sessionId : null;
      const ev = p && typeof p === 'object' ? p.ev : p;
      if (!ev) return;
      // 0.43.0：右栏事件先处理——主对话一栏、分屏一栏，各自接收自己会话的「AI 开网页 / 登记产物」。
      // 必须先于下面的 classify / acceptRunPacket：分屏那一栏的回合是 SplitChatPane 自己发起的，
      // App 不跟踪它的 run，会被当成「后台会话」整条丢掉（真机自检：AI 产出文件了，分屏栏却没多出产物 tab）。
      // 这两类事件只影响右栏，处理完就返回，不参与主对话的流式归约。
      if (ev.kind === 'artifact-present') {
        if (!sid || !paneOf(sid) || !ev.path) return;
        // 按「回合」重置：同一会话的第二次定时唤醒也该自动打开，不能因为上一回合开过一次就再也不开。
        // runId 由主进程每回合生成；没有 runId 的老数据退化按会话记。
        const runKey = `${sid}:${p.runId || ''}`;
        if (artifactAutoRef.current.runKey !== runKey) artifactAutoRef.current = { runKey, path: '' };
        if (artifactAutoRef.current.path) {
          const tab = activeRailTab(railForSession(railStoreRef.current.get(railKeyOf(sid)) || null));
          if (tab && tab.kind !== 'launcher') return; // 用户正看着东西：不顶掉
        }
        setRailCollapsedFor(sid, false);
        // 先真的开出去再记账：artifactRead 没接好时不要把它标成「已自动开过」
        if (openArtifactRef.current?.(ev.path, sid) === false) return;
        artifactAutoRef.current = { runKey, path: String(ev.path) };
        return;
      }
      // 0.32.0：AI 打开了网页 → 右栏自动跳出并切到浏览器 tab（用户明确要求"自动跳到右栏"）。
      // 以前页面画在从不显示的隐藏窗口上，用户只看到白框，还被告知去扫一个看不见的二维码。
      if (ev.kind === 'browser-rail-open') {
        showBrowserInRail(sid, { tabId: ev.tabId || '', url: ev.url || '' });
        return;
      }
      // 0.35 手机访问：这条回合可能是另一端（手机 / 电脑）发起的——正看着就接上，没在看就让侧栏转圈
      const who = classifyPacket({
        sid, runId: p.runId, kind: ev.kind, run: sid ? runsRef.current.get(sid) : null,
        inflight: sid ? inflightRef.current.has(sid) : false, active: !!sid && activeIdRef.current === sid,
        ownRunIds: ownRunIdsRef.current
      });
      if (who === 'settle-reattached') { void settleReattachedRun(sid, p.runId, ev.outcome); return; }
      if (who === 'remote-settled' || who === 'mark-idle') {
        setRunningIds((prev) => { if (!prev[sid]) return prev; const n = { ...prev }; delete n[sid]; return n; });
        if (who === 'remote-settled') void openSession(sid, null, { stayOnCurrent: true });
        return;
      }
      if (who === 'attach') { attachRemoteRun(sid); return; }
      if (who === 'mark-running') { setRunningIds((prev) => (prev[sid] ? prev : { ...prev, [sid]: true })); return; }
      if (who === 'ignore') return;
      if (ev.kind === 'run-settled') return;
      if (sid && p.runId && !acceptRunPacket(runsRef.current.get(sid), p)) return;
      // 上下文压缩：只更新「当前会话」的活动行状态，不并进过程时间线（它不是一个工具步骤）
      if (ev.kind === 'compact-start' || ev.kind === 'compact-end') {
        if (!sid || activeIdRef.current !== sid) return; // 后台会话的压缩不打扰当前对话
        const next = reduceCompaction(compactionRef.current, ev);
        compactionRef.current = next;
        setCompaction(next);
        // 0.31.2 P0：压缩改变了「下一轮真正要发的内容」，面板必须立刻重算。
        // 此前只等 500ms 的消息防抖 / 5 分钟轮询，压缩完数字一动不动——
        // 用户实测：压缩提示写 908451→16411，面板还停在旧值，看起来像压缩没生效。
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
      // 主进程 notice（进程级异常兜底，sessionId 可能为 null）与回合 warning：
      // 以前这些事件被 reducer 的 default 分支丢掉，用户完全看不到「主进程出事了」。
      // 0.33.1：计划被批准 → 这个会话的计划模式自动关掉（同一回合已经在接着执行了）
      // 0.33.1 @文件引用：有没附上的给个提示（附上的模型自己看得到，不打扰）
      if (ev.kind === 'mentions') {
        const skipped = Array.isArray(ev.skipped) ? ev.skipped : [];
        if (skipped.length && activeIdRef.current === sid) pushNotice(t('有 {n} 个 @ 引用没附上：{list}', { n: skipped.length, list: skipped.map((s) => `${s.path}（${s.reason}）`).join('；') }));
        return;
      }
      if (ev.kind === 'plan-mode') {
        if (sid && ev.active === false) {
          setPlanModes((m) => ({ ...m, [sid]: false }));
          if (activeIdRef.current === sid) pushNotice(t('计划已批准，开始执行'));
        }
        return;
      }
      if (ev.kind === 'notice' || ev.kind === 'warning') {
        const message = String(ev.message || (ev.kind === 'warning' ? ev.text : '') || '').trim();
        // 0.33.7：给模型的内部催促（「连续 N 轮单工具调用…已提醒直接行动」这类）不再给用户看
        if (message && !ev.internal) pushNotice(sid && activeIdRef.current !== sid ? t('（后台会话）{msg}', { msg: message }) : message);
        if (!sid) return;
      }
      // 运行中切换模型真正生效的那一刻（主进程在下一次模型请求前重解析后发出）。
      // 界面必须说清「从这一步开始换成了哪个」——否则用户看到底部标签已经变了、
      // 但当前回合的输出来自旧模型，会以为切换没生效（2026-11-16 用户反馈 A3）。
      if (ev.kind === 'model-switch') {
        if (sid && activeIdRef.current === sid) {
          const label = modelDisplayLabel(ev.providerId ? `${ev.providerId}/${ev.model}` : ev.model, providersRef.current);
          pushNotice(t('已从这一步起切换为 {model}', { model: label }), 'model-switch');
        }
        if (!sid) return;
      }
      if (!sid) return;
      try {
        const run = runsRef.current.get(sid);
        if (run) {
          // 前台和后台缓存使用同一个 reducer；切回时不再把 raw kind 事件当成 type 条目。
          Object.assign(run, applyAgentEvent(run, ev));
        }
        if (ev.kind === 'turn-end' && !run?.reattached) {
          setStoppingIds((prev) => { if (!prev[sid]) return prev; const n = { ...prev }; delete n[sid]; return n; });
          stoppingRef.current.delete(sid);
          // 兜底：回合已收尾但压缩的 end 事件丢了（极端情况）→ 不能留一个永远转的圈
          if (activeIdRef.current === sid && compactionRef.current.phase === 'running') {
            const next = reduceCompaction(compactionRef.current, { kind: 'compact-end', scope: compactionRef.current.scope, cancelled: true });
            compactionRef.current = next;
            setCompaction(next);
          }
        }
        if (activeIdRef.current !== sid) return;
        // Steer：用户中途注入当前回合。插在流式助手消息之前，画一条带徽标的用户气泡；
        // 它不属于会话历史（主进程只把它并进本轮上下文），所以不参与编辑/回退。
        // 0.33.5：后台任务的结果送进了本轮上下文 → 画一条通知（结果本身给模型看，不铺在对话里）
        if (ev.kind === 'bg-task-notice') {
          const what = ev.taskKind === 'agent' ? t('后台子代理「{title}」', { title: String(ev.title || '') }) : t('后台命令 {id}', { id: String(ev.id || '') });
          const status = ev.status === 'done' ? t('已完成') : ev.status === 'failed' ? t('失败') : t('已停止');
          const bubble = { role: 'notice', content: t('⚙ {what} {status}，结果已交给 AI', { what, status }) };
          setMessages((prev) => {
            const i = prev.length - 1;
            if (i >= 0 && prev[i]?.role === 'assistant' && prev[i]?.streaming) return [...prev.slice(0, i), bubble, prev[i]];
            return [...prev, bubble];
          });
          return;
        }
        if (ev.kind === 'steer') {
          const bubble = { role: 'user', content: String(ev.text || ''), steer: true };
          setMessages((prev) => {
            const i = prev.length - 1;
            if (i >= 0 && prev[i]?.role === 'assistant' && prev[i]?.streaming) return [...prev.slice(0, i), bubble, prev[i]];
            return [...prev, bubble];
          });
          return;
        }
        setMessages((prev) => {
          const i = prev.length - 1;
          if (i < 0 || prev[i]?.role !== 'assistant') return prev;
          if (stoppedRef.current.has(sid)) {
            // 手动停止后：只接受 turn-end 收尾耗时，其余迟到事件一律不套用，防止消息重新变回 streaming
            if (ev.kind !== 'turn-end') return prev;
            const next = [...prev];
            next[i] = { ...applyAgentEvent(prev[i], ev), streaming: false, interrupted: true };
            return next;
          }
          if (!prev[i].streaming) return prev;
          const next = [...prev];
          next[i] = applyAgentEvent(prev[i], ev);
          return next;
        });
      } catch {
        // 单个畸形事件不能让整条事件流失效（否则后面的 turn-end 收不到 → 界面一直「运行中」）
        pushNotice(t('有一个过程事件渲染失败（已跳过，不影响本轮结果）'));
      }
    });
  }, [y]);

  // 更新提示：后台检查发现新版本时，左下角 Settings 行出金色「Update v{version}」按钮（不打断对话）。
  // 下载/安装状态跟随主进程既有 update 事件（progress / downloaded / error），不新增协议；
  // 事件 → 状态是纯函数 reduceSidebarUpdateEvent（lib/sidebar-update.mjs，tests/ 直测）。
  useEffect(() => {
    if (!y?.onUpdateEvent) return undefined;
    return y.onUpdateEvent((ev) => {
      if (!ev || typeof ev !== 'object') return;
      setSidebarUpdate((prev) => reduceSidebarUpdateEvent(prev, ev));
    });
  }, [y]);

  // 侧栏 Update 按钮动作：download → 既有 finalcheck:update:download 流程（与 SettingsPage 同一 IPC）；
  // install → finalcheck:update:install。不 openExternal、不硬编码 owner/repo（updater-state.mjs 红线）。
  const handleSidebarUpdateAction = async (action) => {
    if (action === 'download') {
      if (!y?.updateDownload) return;
      setSidebarUpdate((prev) => ({ ...prev, phase: 'downloading', percent: 0 })); // 与 SettingsPage 一致：不等首个 progress 事件
      try {
        const r = await y.updateDownload();
        if (r && !r.ok) setSidebarUpdate((prev) => reduceSidebarUpdateEvent(prev, { type: 'error', message: r.error }));
      } catch { /* 失败态由 error 事件兜底；按钮回「Update v{v}」可重试 */ }
    } else if (action === 'install') {
      if (!y?.updateInstall) return;
      try { await y.updateInstall(); } catch { /* 安装失败由主进程日志记录 */ }
    }
  };

  // 权限审批：主进程推送待确认条目（run_command 等）→ 聊天流渲染确认条；多条排队（并行子代理）
  useEffect(() => {
    if (!y?.onApprovalRequest) return undefined;
    return y.onApprovalRequest((p) => {
      if (!p || !p.callId) return;
      setApproval((cur) => {
        if (!cur) return p;
        approvalsRef.current.push(p);
        return cur;
      });
    });
  }, [y]);

  // 0.42.1：审批条上显示「来自会话：{名称}」——用 Super-Agent 看板那份会话列表（含所有项目）查标题
  const approvalSessionTitle = (() => {
    const sid = approval && typeof approval === 'object' ? String(approval.sessionId || '') : '';
    if (!sid) return '';
    for (const p of (superAgentModel.model?.projects || [])) {
      const hit = (p.sessions || []).find((s) => String(s.id) === sid);
      if (hit) return String(hit.title || '').trim();
    }
    return '';
  })();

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
    // 0.39.0 P0：折叠的右栏必须展开，否则 AI 说「打开了」用户只看到 38px 窄条
    if (browserRailOpen(railNow, { collapsed: collapsedNow }).expand) setRailCollapsedFor(sid, false);
    // 0.32.6：用 ensureBrowserRailTab——已有浏览器 tab 时不抢走用户正在看的产物/图片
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

  useEffect(() => {
    return y?.onWakeupDue?.(({ sessionId }) => {
      if (sessionId && !inflightRef.current.has(sessionId)) {
        void openSessionRef.current?.(sessionId, null, { stayOnCurrent: true });
      }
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
    if (page !== 'chat') return;
    const showing = [];
    if (mainBrowserShowing) showing.push({ key: 'main', sid: activeId });
    if (splitBrowserShowing) showing.push({ key: 'split', sid: splitId });
    if (!showing.length) {
      if (panelOwner != null) setPanelOwner(null);
      return;
    }
    const owner = showing.find((s) => String(s.sid) === String(panelOwner))
      || showing.find((s) => (s.key === 'main') === (focusedPane === 'main'))
      || showing[0];
    if (String(panelOwner) !== String(owner.sid)) claimPanel(owner.sid);
  }, [page, mainBrowserShowing, splitBrowserShowing, activeId, splitId, focusedPane, panelOwner, claimPanel]);

  // 浏览器首次使用提示（0.38.4）：默认内置浏览器 + 长期保留登录（会写盘）。
  // 这里只做一次告知（不是提问、不打断回合），共享电脑想不写盘可去设置改成一次性。
  useEffect(() => {
    if (!y?.onBrowserFirstUse) return undefined;
    return y.onBrowserFirstUse((p) => {
      if (!p || browserFirstUseShownRef.current) return;
      browserFirstUseShownRef.current = true;
      setBrowserFirstUseNote(true);
    });
  }, [y]);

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

  // 更新一张实时卡（按 callId）：answered / cancelled / expired
  const patchAskCard = (callId, patch) => {
    askCardsRef.current = askCardsRef.current.map((c) => (c.callId === callId ? { ...c, ...patch } : c));
    setAskCards(askCardsRef.current);
  };

  // 回填回答：主进程 resolve pending → 本回合继续；答完卡片变「已提交：X」
  const answerAskUser = async (callId, { selected = [], text = '' } = {}) => {
    const card = askCardsRef.current.find((c) => c.callId === callId);
    if (!card || card.status !== 'pending') return;
    try {
      const r = await y?.askUserAnswer?.({ callId, selected, text });
      if (r?.ok) patchAskCard(callId, { status: 'answered', answer: r.answer || '', selected, text });
      else patchAskCard(callId, { status: 'expired', answer: '', error: r?.error || t('该提问已失效') });
    } catch {
      // IPC 失败：保持 pending，用户可重试
    }
  };

  // AI 命名：首轮结束后主进程生成标题 → 侧栏和顶栏即时更新（不用刷新）
  useEffect(() => {
    if (!y?.onSessionTitle) return undefined;
    return y.onSessionTitle((p) => {
      if (!p?.sessionId || !p?.title) return;
      // 后台会话可能属于任意已展开的项目：所有缓存桶里同名会话一起改名
      let touched = false;
      const next = {};
      for (const [pid, list] of Object.entries(projectSessionsRef.current)) {
        if (!Array.isArray(list) || !list.some((s) => s.id === p.sessionId)) { next[pid] = list; continue; }
        touched = true;
        next[pid] = list.map((s) => (s.id === p.sessionId ? { ...s, title: p.title } : s));
      }
      if (touched) {
        projectSessionsRef.current = next;
        setProjectSessions(next);
      }
      setSessions((prev) => prev.map((s) => (s.id === p.sessionId ? { ...s, title: p.title } : s)));
    });
  }, [y]);

  // 回填审批决定：点击即回传主进程并收起确认条（主进程侧超时 120s 兜底拒绝）
  const decideApproval = async (decision, { saveRule = false } = {}) => {
    if (!approval || !y?.approvalDecide) return;
    const { callId, rule } = approval;
    // 0.33.0「总是允许（存为规则）」：先写进 config.permissionRules（以后的会话都免审），本次按本会话总是允许放行
    if (saveRule && rule && y.permissionRulesAdd) {
      try {
        const r = await y.permissionRulesAdd('allow', rule);
        if (r?.ok) pushNotice(t('已存为长期规则：{rule}（可在设置 → 权限规则里改）', { rule }));
      } catch { /* 存规则失败不影响本次决定 */ }
    }
    // 并发子代理可能同时要审批：先弹下一个排队项，再回传决定
    const next = approvalsRef.current.shift() || null;
    setApproval(next);
    try { await y.approvalDecide(callId, decision); } catch { /* 决定回传失败由主进程超时兜底拒绝 */ }
  };

  // 产物 tab 开在「这条会话自己的右栏」（默认当前会话；分屏里的产物 chips 传自己的 sessionId）
  const openArtifact = (path, sid = activeIdRef.current) => {
    if (!y?.artifactRead || !path || sid == null) return false;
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

  // ---- / 技能（dsh 式：文字后面空格 + / 就能唤起，命令/技能可嵌在正文里） ----
  // 只由 send() 在「整条消息就是 /compact」时调用：没有活动会话不新建，直接提示用户先打开会话
  const runCompact = async (sid = activeId) => {
    if (!y?.compactSession || !sid || busy || compacting) return;
    // 语义上完全等同一次任务在跑：占住 runningIds → 输入区可停止、消息进队列（沿用现有规则），
    // 同时点亮活动行。主进程也会推 compact-start/end；本地这一份是兜底，reducer 对重复事件幂等。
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
      // 失败原因交给活动行显示（「压缩失败：…」），不再往消息流里塞一条重复提示
      if (r?.cancelled) mark({ kind: 'compact-end', scope: 'manual', cancelled: true });
      else if (r?.error) mark({ kind: 'compact-end', scope: 'manual', error: r.reason || r.error });
      else {
        // 手动 /compact 成功：主进程已落一条 'compact' notice（自带「约 X → Y token」详情），
        // openSession 会把它读回来渲染成同样的分隔线。这里把状态复位，
        // 否则界面会出现两条一模一样的「上下文已压缩」（0.32.9 分隔线改造时踩到）。
        compactionRef.current = COMPACTION_IDLE;
        setCompaction(COMPACTION_IDLE);
        await openSession(sid);
      }
    } catch (e) {
      mark({ kind: 'compact-end', scope: 'manual', error: e?.message || String(e) });
    } finally {
      setCompacting(false);
      setMenu(null);
      setRunningIds((prev) => { if (!prev[sid]) return prev; const n = { ...prev }; delete n[sid]; return n; });
    }
  };
  const chooseSlash = (item) => {
    if (!item) return;
    // 只替换「光标前那个 /token」，保留前面已经写好的文字（dsh 式）
    const m = input.match(/(^|\s)\/([a-z0-9-]*)$/i);
    const head = m ? input.slice(0, m.index) + (m[1] || '') : input;
    // 命令一律只插入文本、不立即执行（/compact 与 /workflow 一致）：用户点发送才真正压缩
    const next = head + `/${item.name} `;
    setInput(next);
    setMenu(null);
    requestAnimationFrame(() => {
      const el = inputRef.current;
      el?.focus();
      try { el?.setSelectionRange(next.length, next.length); } catch { /* 非 textarea 时忽略 */ }
    });
  };

  // Ctrl+T：打开当前会话的模型/思考强度面板（同 ZCode）
  useEffect(() => {
    if (menu !== 'model') {
      setEffortPos(null);     // 面板关掉后滑块回到落库档位
      setProviderMenu(false); // 供应商子菜单只存在于模型面板里
    }
  }, [menu]);
  useEffect(() => {
    const onKey = (e) => {
      if ((e.ctrlKey || e.metaKey) && String(e.key).toLowerCase() === 't') {
        e.preventDefault();
        setMenu((m) => (m === 'model' ? null : 'model'));
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);
  // 0.34.3 界面缩放快捷键兜底（主路径在主进程 before-input-event，拦到了页面就收不到这次按键）。
  // 手机网页不接：那里是浏览器自己的缩放 / 双指缩放。
  useEffect(() => {
    if (window.__FC_MOBILE__ || !y?.windowCtl) return undefined;
    const isMac = /Mac/i.test(navigator.platform || '');
    const onKey = (e) => {
      const action = zoomActionForKey(e, isMac);
      if (!action) return;
      e.preventDefault();
      y.windowCtl(action).then(() => window.dispatchEvent(new Event(ZOOM_EVENT))).catch(() => {});
    };
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  }, [y]);

  // 浮层（模型菜单 / 供应商子菜单 / 会话右键菜单）：点外部关闭；Esc 关闭任何打开的浮层
  useEffect(() => {
    if (!menu && !providerMenu && !rowMenu) return;
    const onDown = (e) => {
      if (menu === 'model' && modelMenuRef.current && !modelMenuRef.current.contains(e.target)) {
        setMenu(null);
        setProviderMenu(false);
      }
      if (rowMenu && rowMenuRef.current && !rowMenuRef.current.contains(e.target)) {
        setRowMenu(null);
        setMoveOpen(false);
      }
    };
    const onKey = (e) => {
      if (e.key !== 'Escape') return;
      setMenu(null);
      setProviderMenu(false);
      setRowMenu(null);
      setMoveOpen(false);
    };
    document.addEventListener('mousedown', onDown, true);
    window.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('mousedown', onDown, true);
      window.removeEventListener('keydown', onKey);
    };
  }, [menu, providerMenu, rowMenu]);

  // 手动入队：把当前输入（含粘贴块 / 附件）压进当前会话的队列，不打断正在跑的回合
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

  const enqueueCurrent = () => {
    const key = activeId || 'draft';
    const typed = input.trim();
    const previews = attachments.map((a) => ({ ...a }));
    const comments = commentsBySession[key] || [];
    setQueueBySession((prev) => ({
      ...prev,
      [key]: enqueue(prev[key], { id: nextQueueId(), text: typed, pasted: pastedBlocks.map((b) => b.text), previews, comments })
    }));
    setInput('');
    setPastedBlocks([]);
    setAttachments([]);
    if (comments.length) setCommentsBySession((prev) => ({ ...prev, [key]: [] }));
    setEditing(null); // 排队按「新消息」发送（编辑/回退意图不能跨回合保留，避免下一条手动消息误回退）
  };

  // send(override)：override = 队首消息（自动发送时使用，不改动输入框里的草稿）
  // 发送入口：内部对「可预期失败」各自 catch（建会话/落盘/agent-chat）；
  // 这里只兜住意外异常，保证不会出现「点了发送、界面既没消息也没提示」。
  // 返回值：{ ok }（成功派出去了没有）。
  // 为什么需要返回值（0.32.7 真机踩到）：send 内部自己 catch 掉异常只弹提示，
  // 调用方（定时唤醒）无法分辨"真的跑了"还是"失败了" → 失败了也提示"已执行"，是假成功。
  const send = async (override = null, opts = null) => {
    try {
      await sendOnce(override, opts || {});
      return { ok: true };
    } catch (e) {
      setMessages((prev) => [...prev, { role: 'notice', content: t('发送失败：{msg}（消息未发出，可直接重试）', { msg: e?.message || e }) }]);
      return { ok: false, error: String(e?.message || e) };
    } finally {
      pumpingRef.current = false; // 任何分支都要释放队列泵，否则排队消息永远不发出
    }
  };
  const createSessionForSend = async (sendProjectId, onlyIfDraft = false) => {
    // 0.35：带上项目 id——建在「这个界面」所在的项目里，而不是主进程此刻的当前项目（可能被另一端切走了）
    const s = unwrapIpc(await y.sessions.create(t('新会话'), sendProjectId || activeProjectIdRef.current || undefined));
    const sid = s.id;
    // 0.33.1：空白页上打开的计划模式跟着新会话走
    if (planModesRef.current.__draft__) {
      const { __draft__: _d, ...rest } = planModesRef.current;
      planModesRef.current = { ...rest, [sid]: true };
      setPlanModes(planModesRef.current);
    }
    if (onlyIfDraft && (activeIdRef.current || activeProjectIdRef.current !== sendProjectId)) return sid;
    setActiveId(sid);
    activeIdRef.current = sid;
    if (sendProjectId) rememberSessionProject(sendProjectId); // 草稿落盘后：会话归属与创建它的项目一致
    const fresh = { id: s.id, title: s.title, createdAt: s.createdAt, updatedAt: s.updatedAt, turns: 0 };
    if (sendProjectId) patchSessionsOf(sendProjectId, (list) => [fresh, ...list]);
    else setSessions((prev) => [fresh, ...prev]);
    setMessages([]);
    refreshProjects();
    return sid;
  };

  const sendOnce = async (override = null, opts = {}) => {
    const sendProjectId = activeProjectIdRef.current; // 本轮新建会话的归属：之后切项目也不串桶
    const queued = !!override;
    const sendKey = activeId || 'draft';
    const comments = queued ? (override.comments || []) : (commentsBySession[sendKey] || []);
    const typedRaw = String(queued ? (override.text || '') : input).trim();
    const pastedTexts = queued ? (override.pasted || []) : pastedBlocks.map((b) => b.text);
    const raw = [typedRaw, ...pastedTexts, ...comments.map((c) => c.text)].filter((x) => String(x || '').trim()).join('\n\n').trim();
    // 0.41.3：只有图片/附件（没打字）也能发；/long、/compact、/wake、/watch 这些命令仍须有正文，不能把附件消息吞成命令
    const rawFiles = queued ? (override.previews || []) : attachments;
    if (!y || !hasSendableContent({ text: raw, files: rawFiles })) { pumpingRef.current = false; return; }
    const longCommand = !comments.length && !pastedTexts.length && /^\/long(?:\s|$)/i.test(typedRaw);
    if (longCommand) {
      let sid = activeIdRef.current;
      const report = (content) => {
        if (activeIdRef.current === sid) setMessages((prev) => [...prev, { role: 'notice', content, local: true }]);
      };
      if (!y.durableRuns) { report(t('请先打开桌面端会话')); return; }
      const goal = typedRaw.slice(5).trim();
      const control = /^(resume|cancel)\s+(\S+)$/i.exec(goal);
      const action = goal.toLowerCase() === 'list' ? 'list' : control?.[1].toLowerCase() || 'enqueue';
      if (!goal) { report(t('用法：/long 任务目标 · /long list · /long cancel 任务 ID · /long resume 任务 ID（先核对已执行步骤）')); return; }
      try {
        if (!sid && action !== 'enqueue') { report(t('请先打开一个会话')); return; }
        if (!sid) {
          sid = await createSessionForSend(sendProjectId, true);
          if (y.sessions?.setModel) await y.sessions.setModel(sid, sessCfg);
        }
        const response = unwrapIpc(await y.durableRuns(sid, action, control?.[2] || goal, !!planModesRef.current[sid]));
        if (response?.error) throw new Error(response.error);
        if (!queued && activeIdRef.current === sid) setInput((current) => current === input ? '' : current);
        if (action === 'list') {
          const labels = { pending: '等待', running: '运行中', completed: '已完成', cancelled: '已取消', 'needs-review': '待核对' };
          const lines = (response?.items || []).map((row) => {
            const details = [row.result?.error, row.lastError, row.checkpoint?.tool && [row.checkpoint.tool, row.checkpoint.phase].join(' ')].filter(Boolean);
            return [`${labels[row.status] || row.status}  ${row.id}  ${row.label || ''}`, ...details].join('  ');
          });
          report(lines.join('\n') || t('本会话没有持久任务'));
        } else report(action === 'cancel' ? t('已取消持久任务：{id}', { id: response.item.id }) : t('已加入持久任务：{id}', { id: response.item.id }));
      } catch (error) { report(String(error?.message || error)); }
      return;
    }
    // 忙时不再丢弃：入队（FIFO），当前回合照常跑，回合结束由 effect 自动发队首
    if (runningIds[activeId] || stoppingIds[activeId]) {
      // 0.36.1 用户实测：回合在跑时编辑旧消息，旧版把它入队、丢掉编辑意图，回合结束后接在末尾当新消息发（不回退）。
      // 编辑 = 从那条重开：先停掉当前回合、等它收尾，再用新闭包重发（走下面的回退 + 发送）。只重试一次，防止死循环。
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
      else if (activeId) { // 自动发送碰上并发忙：把队首原样放回去，避免消息丢
        setQueueBySession((prev) => ({ ...prev, [activeId]: [override, ...(prev[activeId] || [])] }));
      }
      pumpingRef.current = false;
      return;
    }
    // 整条消息恰好是 /compact 才触发压缩；`/compact 保留结论` 这类带后续文字的按普通消息交给模型
    if (!comments.length && !pastedTexts.length && /^\/compact$/i.test(typedRaw)) {
      if (!queued) {
        setInput('');
        setPastedBlocks([]);
        setAttachments([]);
      }
      pumpingRef.current = false;
      if (!activeId) {
        setMessages((prev) => [...prev, { role: 'notice', content: t('请先打开一个会话') }]);
        return;
      }
      if (compacting) {
        setMessages((prev) => [...prev, { role: 'notice', content: t('正在压缩当前上下文，请稍候…') }]);
        return;
      }
      runCompact();
      return;
    }
    // 0.32.7：`/wake 25m 看一下网课进度` → 建一条定时唤醒，不立即发给模型。
    // 之所以做成命令：用户真实用法就是「一句话定」，比去设置页填表单少几步，
    // 而且天然带着当前会话的上下文（唤醒时就回到这个会话继续）。
    if (!comments.length && !pastedTexts.length && /^\/?wake\s/i.test(typedRaw)) {
      if (!queued) {
        setInput('');
        setPastedBlocks([]);
        setAttachments([]);
      }
      pumpingRef.current = false;
      if (!activeId) {
        setMessages((prev) => [...prev, { role: 'notice', content: t('请先打开一个会话，再设定时唤醒') }]);
        return;
      }
      const parsed = parseWakeCommand(typedRaw);
      if (!parsed.ok) {
        setMessages((prev) => [...prev, { role: 'notice', content: parsed.error }]);
        return;
      }
      void (async () => {
        try {
          const r = await y.wakeups?.add({
            sessionId: activeId, prompt: parsed.prompt, delay: parsed.delay, repeat: parsed.repeat
          });
          if (!r || r.ok === false) {
            setMessages((prev) => [...prev, { role: 'notice', content: t('定时唤醒没建成：{msg}', { msg: String(r?.error || t('未知错误')) }) }]);
            return;
          }
          const it = r.item || {};
          setMessages((prev) => [...prev, {
            role: 'notice',
            content: t('⏰ 已设定：{in}执行「{label}」{rep}（无人值守回合只做只读操作）', {
              // 倒计时文案用主进程算好的 humanIn（IPC 返回里已带），避免渲染层再维护一份格式化逻辑
              in: String(it.humanIn || '') || t('稍后'),
              label: String(it.label || parsed.prompt).slice(0, 40),
              rep: parsed.repeat === -1 ? t('，之后一直重复') : (parsed.repeat > 0 ? t('，共重复 {n} 次', { n: parsed.repeat }) : '')
            })
          }]);
        } catch (e) {
          setMessages((prev) => [...prev, { role: 'notice', content: t('定时唤醒没建成：{msg}', { msg: String(e?.message || e) }) }]);
        }
      })();
      return;
    }
    // 0.37.0：`/watch …` → 建监听器 / 列表 / 停掉，不发给模型。
    // 和 /wake 的区别：/wake 是「到点叫 AI」，/watch 是「有新内容才叫 AI」——内容由主进程取好、去重后递进来。
    // 只认带斜杠的写法：不带斜杠的 "watch ..." 是普通英文句子（watch the logs），不能当命令吞掉。
    if (!pastedTexts.length && /^\/watch(?:\s|$)/i.test(typedRaw)) {
      if (!queued) {
        setInput('');
        setPastedBlocks([]);
        setAttachments([]);
      }
      pumpingRef.current = false;
      if (!activeId) {
        setMessages((prev) => [...prev, { role: 'notice', content: t('请先打开一个会话，再设监听器') }]);
        return;
      }
      const parsed = parseWatchCommand(typedRaw);
      if (!parsed.ok) {
        setMessages((prev) => [...prev, { role: 'notice', content: parsed.error }]);
        return;
      }
      void (async () => {
        try {
          if (parsed.action === 'list') {
            const r = await y.listeners?.list(activeId);
            if (!r || r.ok === false) {
              setMessages((prev) => [...prev, { role: 'notice', content: t('拿不到监听器列表：{msg}', { msg: String(r?.error || t('未知错误')) }) }]);
              return;
            }
            const items = Array.isArray(r.items) ? r.items : [];
            setMessages((prev) => [...prev, {
              role: 'notice',
              content: items.length
                ? items.map((it) => t('· {name}（{every}，{state}）', {
                  name: String(it.name || it.id),
                  every: formatEvery(it.everyMs, t),
                  state: it.enabled === false ? t('已暂停') : t('监听中')
                })).join('\n')
                : t('这个会话还没有监听器：/watch issues owner/repo 盯一个新 issue，或 /watch run 10m -- 命令')
            }]);
            return;
          }
          if (parsed.action === 'stop') {
            let removed = 0;
            let error = '';
            if (parsed.id === 'all') {
              const listed = await y.listeners?.list(activeId);
              const ids = (Array.isArray(listed?.items) ? listed.items : []).filter((it) => it.sessionId === activeId).map((it) => it.id);
              for (const id of ids) {
                const one = await y.listeners?.remove(id);
                if (one?.ok === false) error = String(one.error || '');
                else removed += 1;
              }
            } else {
              const one = await y.listeners?.remove(parsed.id);
              if (one?.ok === false) error = String(one.error || '');
              else removed = 1;
            }
            setMessages((prev) => [...prev, {
              role: 'notice',
              content: error
                ? t('没有停掉：{msg}', { msg: error })
                : parsed.id === 'all'
                  ? t('已停掉本会话的 {n} 个监听器', { n: removed })
                  : t('已停掉监听器 {id}', { id: parsed.id })
            }]);
            return;
          }
          const r = await y.listeners?.add({
            sessionId: activeId,
            type: parsed.type,
            repo: parsed.repo,
            command: parsed.command,
            every: parsed.every,
            labels: parsed.labels
          });
          if (!r || r.ok === false) {
            setMessages((prev) => [...prev, { role: 'notice', content: t('监听器没建成：{msg}', { msg: String(r?.error || t('未知错误')) }) }]);
            return;
          }
          const it = r.item || {};
          setMessages((prev) => [...prev, {
            role: 'notice',
            content: parsed.type === 'command'
              ? t('👂 已开始监听：{every}执行「{name}」。有新输出会自动在这个会话里告诉你', { every: formatEvery(it.everyMs, t), name: String(it.name || parsed.command).slice(0, 60) })
              : t('👂 已开始监听 {repo} 的新 issue：{every}查一次，现有 {n} 条已记为基线；有新 issue 会自动在这个会话里告诉你', { repo: String(it.repo || parsed.repo), every: formatEvery(it.everyMs, t), n: r.baseline ?? 0 })
          }]);
        } catch (e) {
          setMessages((prev) => [...prev, { role: 'notice', content: t('监听器没建成：{msg}', { msg: String(e?.message || e) }) }]);
        }
      })();
      return;
    }
    if (!activeModel) {
      setMessages((prev) => [...prev, { role: 'notice', content: t('供应商「{name}」还没有可用模型：请在模型面板里添加/选择模型后再发送。', { name: activeProv?.name || t('未选择') }) }]);
      pumpingRef.current = false;
      return;
    }
    // 编辑历史消息：先把会话回退到被编辑那条之前（失败不阻断本次发送）；排队消息按普通新消息发送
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
      if (activeId && y.sessions?.rewind) {
        try { await y.sessions.rewind(activeId, editing.keepTurns); } catch { /* 回退失败不阻断 */ }
      }
      setEditing(null);
    }
    // 技能展开只作用于手输文本；粘贴块与点评原样进入上下文（避免误把内容里的 /token 当技能）
    const typedText = expandSkill(typedRaw, skills);
    const text = [typedText, ...pastedTexts, ...comments.map((c) => c.text)].filter((x) => String(x || '').trim()).join('\n\n---\n\n');
    // 0.41.3：点评的截图附件在 c.previews（数组），以前读 c.preview —— 点评截图一直没进 [附件] 清单（报「已作为附件发给你」但请求里没有）。
    // 列表拼装/正文合并走纯函数 lib/send-gate.mjs（与 splitAttachmentBlock 同一约定）。
    const files = queued ? (override.previews || []) : [...attachments, ...comments.flatMap((c) => (Array.isArray(c.previews) ? c.previews : (c.preview ? [c.preview] : [])))];
    const finalText = composeFinalText(text, files);
    if (!queued) {
      setInput('');
      setPastedBlocks([]);
      setAttachments([]);
      if (comments.length) setCommentsBySession((prev) => ({ ...prev, [sendKey]: [] }));
    }

    let sid = activeId;
    if (!sid) {
      try { sid = await createSessionForSend(sendProjectId); }
      catch (error) {
        if (!queued) setInput(typedRaw);
        setMessages((prev) => [...prev, { role: 'notice', content: t('新建会话失败，消息未发送：{msg}', { msg: error?.message || error }) }]);
      }
    }
    if (!sid) return;
    // 手动发送 / 新会话首次发送：把当前会话的模型配置落盘（主进程按它选模型）。
    // 排队消息出队时不回写：出队执行的回合由主进程在回合开始重读盘上最新配置，
    // 这条路径若拿入队时的状态回写，反而会把运行中刚改的新模型覆盖回旧值。
    if (!queued && y.sessions?.setModel) { try { await y.sessions.setModel(sid, sessCfg); } catch { /* 落盘失败用全局默认 */ } }

    // 本地显示历史：保留消息的完整显示字段（trace 工具明细 / reasoning / interrupted / workedMs / pasted）——
    // round9 用户实测事故：发一条消息，之前回合的 154 步工具明细从界面整段消失（库里数据完好），
    // 根因就是这里把历史重建成只剩 role+content。只剥掉流式瞬态字段（streaming/events/startedAt）。
    // 2026-11-18 用户实测：网关断开的回合（error）以前在这里被整条过滤——说「继续」后 10 分钟的工具记录
    // 从界面消失、模型也不知道做到哪。现在出错回合照常显示；发给模型时换成「中断前做了什么」的摘要。
    const sendHistory = buildSendHistory(baseMessages);
    const baseList = sendHistory.display;
    const wireHistory = [...sendHistory.wire, { role: 'user', content: finalText }]; // 发给主进程：只有 role/content
    const displayUser = { role: 'user', content: finalText, ...(pastedTexts.length ? { pasted: pastedTexts, typed: typedText } : {}) };
    const history = [...baseList, displayUser]; // 本地渲染：带 trace 等显示字段，明细不丢
    const startedAt = Date.now();
    inflightRef.current.add(sid);
    stoppedRef.current.delete(sid); // 新一轮开始：解除上一轮手动停止的迟到事件屏蔽
    turnOutcomeRef.current.delete(sid); // 新一轮开始：上一轮的 stopped/error 不再拦队列泵
    stoppingRef.current.delete(sid);
    setStoppingIds((prev) => { if (!prev[sid]) return prev; const n = { ...prev }; delete n[sid]; return n; });
    runsRef.current.set(sid, { content: '', events: [], startedAt, userMessage: finalText, mid: 'live-' + sid + '-' + startedAt });
    setRunningIds((prev) => ({ ...prev, [sid]: true }));
    const isActive = () => activeIdRef.current === sid;
    if (isActive()) {
      setMessages([...history, { role: 'assistant', content: '', streaming: true, events: [], startedAt, mid: runsRef.current.get(sid).mid }]);
      scrollDown();
    }

    try {
      const r = await y.agentChat(wireHistory, [], sid, { planMode: !!planModesRef.current[sid] });
      turnOutcomeRef.current.set(sid, turnOutcomeOf(r)); // 停止/报错收尾：队列泵不再自动发下一条
      if (isActive()) {
        setMessages((prev) => {
          const next = [...prev];
          const last = next.length - 1;
          const pm = next[last] || {};
          const fallbackMs = pm.startedAt ? Date.now() - pm.startedAt : undefined;
          const timeline = { // 过程时间线数据随消息固化（完成态折叠展示）；trace 全量 args/result 合并回条目供展开查看
            events: mergeTraceIntoEvents(pm.events || [], r.trace || [], r.workedMs, { interrupted: !!(r.cancelled || r.error) }),
            startedAt: pm.startedAt,
            workedMs: r.workedMs ?? pm.workedMs ?? fallbackMs,
            reasoning: r.reasoning || undefined,
            model: r.model || undefined, // 本轮模型（providerId/model）：模型切换分隔线据此判断
            mid: pm.mid || undefined // 稳定消息 id：时间线展开状态按它持久化
          };
          if (r.cancelled || r.error === '已取消') next[last] = { role: 'assistant', content: r.partialContent || pm.content || '', interrupted: true, trace: r.trace || [], ...timeline };
          else if (r.error) next[last] = { role: 'assistant', content: '', error: r.error, trace: r.trace || [], ...timeline };
          else next[last] = { role: 'assistant', content: r.answer || prev[last]?.content || t('(空回复)'), trace: r.trace || [], ...timeline };
          return next;
        });
      }
      if (r.persisted) {
        // 会话可能属于别的项目（回合中切走了）：只更新它自己的缓存桶，别动当前项目的列表
        patchSessionsOf(projectIdOfSession(sid) || sendProjectId, (list) => list
          .map((s) => (s.id === sid ? { ...s, title: r.persisted.title || s.title, updatedAt: r.persisted.updatedAt, turns: s.turns + 1 } : s))
          .sort((a, b) => (b.createdAt || b.updatedAt) - (a.createdAt || a.updatedAt)));
      }
    } catch (e) {
      turnOutcomeRef.current.set(sid, 'error'); // 意外异常收尾：同样不自动发下一条
      if (isActive()) {
        setMessages((prev) => {
          const next = [...prev];
          const pm = next[next.length - 1] || {};
          next[next.length - 1] = {
            role: 'assistant', content: '', error: t('Agent 调用失败：{msg}', { msg: e.message }), trace: [],
            events: mergeTraceIntoEvents(pm.events, pm.trace, pm.workedMs, { interrupted: true }), startedAt: pm.startedAt,
            workedMs: pm.workedMs ?? (pm.startedAt ? Date.now() - pm.startedAt : undefined)
          };
          return next;
        });
      }
    } finally {
      { const rid = runsRef.current.get(sid)?.runId; if (rid) { ownRunIdsRef.current.add(rid); if (ownRunIdsRef.current.size > 200) ownRunIdsRef.current.delete(ownRunIdsRef.current.values().next().value); } }
      inflightRef.current.delete(sid);
      runsRef.current.delete(sid);
      setRunningIds((prev) => { const n = { ...prev }; delete n[sid]; return n; });
      // 实时提问卡收尾：问答已随 assistant.trace（ask_user tool part）固化，下一帧由 TraceBlock 还原成只读卡
      if (askCardsRef.current.some((c) => c.sessionId === sid)) {
        askCardsRef.current = askCardsRef.current.filter((c) => c.sessionId !== sid);
        setAskCards(askCardsRef.current);
      }
      stoppingRef.current.delete(sid);
      stoppedRef.current.delete(sid);
      setStoppingIds((prev) => { if (!prev[sid]) return prev; const n = { ...prev }; delete n[sid]; return n; });
      pumpingRef.current = false; // 允许自动发送 effect 消费下一条排队消息
      if (isActive()) { setApproval(null); approvalsRef.current = []; } // 本轮结束清掉残留确认条（超时未决的主进程侧已按拒绝兜底）
      // 后台会话跑完 → 绿点（表示「已完成」）；当前正在看的会话不留点
      if (!isActive()) {
        try { await y?.sessions?.flags?.(sid, { unread: true }); } catch { /* 忽略 */ }
        const pid = projectIdOfSession(sid) || sendProjectId;
        if (pid) refreshProjectSessions(pid); else refreshSessions();
      }
    }
  };
  const sendRef = useRef(null);
  sendRef.current = send;

  // 0.35 手机访问：另一端改了会话 / 项目 / 设置 / 排队 → 这一端跟着刷新（自己发出的不重复刷）。
  // 多个同步包挤在一起时合并成一次刷新，避免流式期间侧栏来回闪。
  const syncPendingRef = useRef({ timer: 0, scopes: new Set(), sessions: new Set() });
  useEffect(() => {
    if (!y?.onSync) return undefined;
    const me = selfOrigin();
    const flush = async () => {
      const pend = syncPendingRef.current;
      const scopes = new Set(pend.scopes); const touched = new Set(pend.sessions);
      pend.scopes.clear(); pend.sessions.clear(); pend.timer = 0;
      if (scopes.has('projects')) await refreshProjects();
      if (scopes.has('sessions') || scopes.has('session') || scopes.has('projects')) {
        await refreshSessions();
        // 别的项目的缓存（侧栏展开着的）也刷一下：手机在另一个项目里开了会话，电脑侧栏要看得到
        for (const pid of Object.keys(projectSessionsRef.current)) if (pid !== activeProjectIdRef.current) void loadProjectSessions(pid, { force: true });
      }
      if (scopes.has('config')) {
        y.getConfig?.().then((c) => {
          setCfg(c);
          setPermMode(c?.permissionMode === 'full' ? 'full' : 'ask');
          setLanguage(resolveLanguage(c?.language, navigator.language));
          setThemeState(normalizeTheme(c?.theme));
        }).catch(() => {});
      }
      // 当前会话的内容被另一端改了（回退 / 压缩 / 恢复检查点）：重读
      const sid = activeIdRef.current;
      if (sid && scopes.has('session') && touched.has(sid) && !inflightRef.current.has(sid) && pageRef.current === 'chat') void openSession(sid);
    };
    return y.onSync((p) => {
      if (!p || isOwnSync(p, me)) return;
      if (p.scope === 'queue') {
        // 另一端的排队消息：这边显示成「待发送」（要点发送才发），绝不两边同时自动发
        const sid = String(p.sessionId || '');
        if (!sid || !y.sessions?.queueGet) return;
        void Promise.resolve(y.sessions.queueGet(sid)).then((stored) => {
          const list = Array.isArray(stored) ? stored : [];
          setQueueBySession((prev) => {
            if (sameQueue(prev[sid], list)) return prev;
            const next = list.map((it) => ({ ...it, hold: true }));
            queueSavedRef.current.set(sid, JSON.stringify(next)); // 不再原样写回去（否则两端互相触发）
            return { ...prev, [sid]: next };
          });
        }).catch(() => {});
        return;
      }
      const pend = syncPendingRef.current;
      pend.scopes.add(p.scope);
      if (p.sessionId) pend.sessions.add(String(p.sessionId));
      if (!pend.timer) pend.timer = window.setTimeout(() => { void flush(); }, 250);
    });
  }, [y]);

  // 审批 / 提问在另一端处理掉了：这边的卡片跟着收起（谁先点算谁的）
  useEffect(() => {
    if (!y?.onApprovalResolved) return undefined;
    const me = selfOrigin();
    return y.onApprovalResolved((p) => {
      if (!p?.callId || isOwnSync(p, me)) return;
      approvalsRef.current = approvalsRef.current.filter((a) => a?.callId !== p.callId);
      setApproval((cur) => (cur?.callId === p.callId ? (approvalsRef.current.shift() || null) : cur));
    });
  }, [y]);
  useEffect(() => {
    if (!y?.onAskUserResolved) return undefined;
    const me = selfOrigin();
    return y.onAskUserResolved((p) => {
      if (!p?.callId || isOwnSync(p, me)) return;
      const card = askCardsRef.current.find((c) => c.callId === p.callId);
      if (!card || card.status !== 'pending') return;
      patchAskCard(p.callId, p.ok ? { status: 'answered', answer: p.answer || '' } : { status: 'expired', answer: '', error: t('该提问已在另一台设备上处理') });
    });
  }, [y]);

  // 队列自动发送：当前会话空闲（且不在停止中、上一轮不是停止/报错收尾）时消费队首一条；
  // 切到别的会话不消费它的队列。停止/报错后必须由用户手动点「发送」，否则「停止」等于没停。
  useEffect(() => {
    const sid = activeId;
    if (!sid) return;
    const q = queueBySession[sid] || [];
    if (!q.length) return;
    const head = q[0];
    const ok = canAutoPump({
      sid,
      busy,
      stopping,
      pumping: pumpingRef.current,
      inflight: inflightRef.current.has(sid), // 上一轮 send 还没收尾（例如刚点停止），不抢跑
      steering: steerRef.current.has(sid),     // 正在 Steer（中断旧回合 → 重开一回合）：避免抢在 Steer 前发下一条
      outcome: turnOutcomeRef.current.get(sid),
      headHeld: head?.hold === true             // 重启后恢复的排队消息：等用户点发送
    });
    if (!ok) return;
    pumpingRef.current = true;
    setQueueBySession((prev) => {
      const cur = prev[sid] || [];
      if (cur[0]?.id !== head.id) return prev; // 已被手动移除/取回：放弃这次消费
      return { ...prev, [sid]: cur.slice(1) };
    });
    // 下一拍再发，让本次状态的 setRunningIds 先落定
    Promise.resolve().then(() => sendRef.current?.(head));
  }, [activeId, busy, stopping, queueBySession]);

  // 排队消息存档（F8）：任何会话的队列变化都写 session_meta（重启不丢）。
  // 草稿（还没建会话，key=draft）没有 id，不存。同一份内容不重复写（签名对比）。
  const queueSavedRef = useRef(new Map()); // sid → JSON 签名
  useEffect(() => {
    const save = y?.sessions?.queueSave;
    if (!save) return;
    for (const [sid, list] of Object.entries(queueBySession)) {
      if (!sid || sid === 'draft') continue;
      const sig = JSON.stringify(list || []);
      if (queueSavedRef.current.get(sid) === sig) continue;
      queueSavedRef.current.set(sid, sig);
      try {
        Promise.resolve(save(sid, list || [])).catch(() => { queueSavedRef.current.delete(sid); });
      } catch { queueSavedRef.current.delete(sid); }
    }
  }, [queueBySession, y]);

  // 「停止中…」看门狗：turn-end 因窄竞态丢了就永远发不出去（每次发送只入队）。
  // 15s 后强制解除停止态并明确提示；stoppedRef 保留，迟到事件仍然不能把消息变回 streaming。
  useEffect(() => {
    if (!Object.keys(stoppingIds).length) return undefined;
    const timer = setInterval(() => {
      const expired = expiredStopping(stoppingIds, Date.now());
      if (!expired.length) return;
      for (const id of expired) stoppingRef.current.delete(id);
      setStoppingIds((prev) => {
        const next = { ...prev };
        for (const id of expired) delete next[id];
        return next;
      });
      pushNotice(t('等待回合收尾超过 {n}s，已恢复可发送（若刚才的回合仍在后台运行，它的结果仍会落库）', { n: STOPPING_WATCHDOG_MS / 1000 }));
    }, 1000);
    return () => clearInterval(timer);
  }, [stoppingIds]);

  // ---- 队列卡片操作：Steer（中断当前回合并用这条消息重开）/ 取回编辑 / 移除 ----
  const removeQueueItem = (id) => {
    if (!activeId) return;
    setQueueBySession((prev) => ({ ...prev, [activeId]: removeById(prev[activeId], id) }));
  };
  const moveQueueItemToInput = (id) => {
    const sid = activeId;
    if (!sid) return;
    const { item } = moveToInput(queueBySession[sid] || [], id);
    if (!item) return;
    setQueueBySession((prev) => ({ ...prev, [sid]: removeById(prev[sid], id) }));
    if (item.text) setInput((prev) => (prev.trim() ? prev.replace(/\s+$/, '') + '\n' + item.text : item.text));
    if (item.pasted?.length) {
      setPastedBlocks((prev) => [...prev, ...item.pasted.map((text) => ({ id: nextPasteId(), text, lines: countLines(text), expanded: false }))]);
    }
    if (item.previews?.length) {
      setAttachments((prev) => {
        const have = new Set(prev.map((a) => a.path));
        return [...prev, ...item.previews.filter((a) => !have.has(a.path))];
      });
    }
    requestAnimationFrame(() => inputRef.current?.focus());
  };
  // 手动发送某条排队消息：停止/报错收尾后队列不再自动发，这条路径就是「点发送」。
  // 只发这一条，不打断任何回合；与自动泵共用 pumpingRef，避免同一拍抢队首。
  const sendQueueItemNow = (id) => {
    const sid = activeIdRef.current ?? activeId;
    if (!sid) return;
    const item = (queueBySession[sid] || []).find((x) => x && x.id === id);
    if (!item) return;
    if (runningIds[sid] || stoppingIds[sid] || inflightRef.current.has(sid)) {
      pushNotice(t('当前回合仍在运行，无法立即发送排队消息（可等它结束或点停止）'));
      return;
    }
    pumpingRef.current = true;
    setQueueBySession((prev) => ({ ...prev, [sid]: removeById(prev[sid], id) }));
    Promise.resolve().then(() => sendRef.current?.(item)); // send 的 finally 会释放 pumpingRef
  };
  // 等旧回合真正收尾：sendOnce 的 finally 会清 inflightRef/stoppingRef/runsRef。
  // 必须等（而不是只发 abort 就走），否则旧回合收尾时的 setMessages 会覆盖新回合的流式气泡，
  // 旧 finally 的 setRunningIds(delete) 也会把新回合的「运行中」误清掉（与队列泵的守卫同一个原因）。
  const waitTurnSettled = async (sid, timeoutMs = 8000) => {
    const t0 = Date.now();
    while (inflightRef.current.has(sid) || stoppingRef.current.has(sid) || runsRef.current.has(sid)) {
      if (Date.now() - t0 >= timeoutMs) return false;
      await new Promise((r) => setTimeout(r, 40));
    }
    return true;
  };
  // Steer（照 ZCode）：排队项立刻作为「用户消息」上屏 → 中断当前回合 → 用同一条消息重开一个回合。
  // 旧回合迟到的 token/turn-end 由 stop() 已有的 stoppedRef 机制屏蔽，这里不另造一套。
  const steerQueueItem = async (item) => {
    const sid = activeIdRef.current ?? activeId;
    const note = (content) => setMessages((prev) => [...prev, { role: 'notice', content }]);
    if (!sid || !item) return;
    if (steerRef.current.has(sid)) return; // 上一次 Steer 还在进行：连点直接忽略（不能并发起两个新回合）
    if (stoppingRef.current.has(sid)) return; // 正在中断：同一会话同一时刻只允许一条控制链
    const plan = planSteer(queueBySession[sid] || [], messages, item.id);
    if (!plan.item) return; // 已被取回/移除：幂等，什么都不做
    if (!plan.text) { note(t('这条排队消息是空的，无法 Steer')); return; }
    steerRef.current.add(sid);
    setSteeringIds((prev) => ({ ...prev, [sid]: true }));
    // ① 立刻可见：本地占位气泡（local:true，不参与 wire history）
    setMessages((prev) => insertUserBubble(prev, plan.text));
    scrollDown();
    // ④ 无论后面成败都出队：点过 Steer 的这条不再留在排队区
    setQueueBySession((prev) => ({ ...prev, [sid]: removeById(prev[sid], item.id) }));
    try {
      // ② 中断当前回合（stop() 会置 stoppedRef/stoppingRef 再 cancelChat，迟到事件只补内容不回退状态）
      if (runningIds[sid] || stoppingIds[sid] || inflightRef.current.has(sid)) await stop();
      // ③ 等旧回合收尾，再用同一条消息开新回合
      if (!(await waitTurnSettled(sid))) {
        note(t('旧回合没有及时停止，这条消息已保留在对话里；等它停下来后请手动重发'));
        return;
      }
      // 等旧回合的这段时间用户可能切走了：sendOnce 按「当前 activeId」发送，绝不能把这条发到别的会话
      if (activeIdRef.current !== sid) {
        note(t('会话已切换，这条 Steer 消息没有发送（已从排队区移除）'));
        return;
      }
      // 真实消息由 sendOnce 自己入列并上屏（占位气泡会被过滤掉），不 await 整轮以免锁死按钮
      const p = sendRef.current?.({ text: item.text || '', pasted: item.pasted || [], previews: item.previews || [] });
      if (p?.catch) p.catch(() => {}); // send 内部已兜异常，这里只防未处理的拒绝
    } catch (e) {
      note(t('Steer 失败：{msg}（这条消息已保留在对话里）', { msg: e?.message || e }));
    } finally {
      steerRef.current.delete(sid);
      setSteeringIds((prev) => { if (!prev[sid]) return prev; const n = { ...prev }; delete n[sid]; return n; });
    }
  };

  // 停止本回合：中断主进程里的流（用户实测：长回合无法中止=像卡死）
  // 点击即生效：先同步把 UI 切到「已中断/停止中」，再通知主进程杀工具进程树；
  // 迟到的 token / turn-end 用 stoppedRef 屏蔽，只能补内容，不能把消息变回 streaming。
  const stop = async () => {
    const sid = activeIdRef.current ?? activeId;
    if (!sid || stoppingRef.current.has(sid)) return; // 重复点击直接忽略
    // 压缩中且没有回合在跑：停止只收掉压缩（cancelChat 是给回合用的，误发会打掉下一轮）
    if (compactionRef.current.phase === 'running' && !inflightRef.current.has(sid)) {
      stoppingRef.current.add(sid);
      const next = reduceCompaction(compactionRef.current, { kind: 'compact-end', scope: compactionRef.current.scope, cancelled: true });
      compactionRef.current = next;
      setCompaction(next);
      setCompacting(false);
      setRunningIds((prev) => { if (!prev[sid]) return prev; const n = { ...prev }; delete n[sid]; return n; });
      try { await y?.compactCancel?.(sid); } catch { /* 取消失败：主进程最多 30s 超时自行收尾 */ }
      stoppingRef.current.delete(sid);
      return;
    }
    stoppingRef.current.add(sid);
    stoppedRef.current.add(sid);
    // 回合里正在压缩（自动路径的 LLM 摘要）→ 停止时一并收掉活动行，别让它在停止后还转
    if (compactionRef.current.phase === 'running') {
      const next = reduceCompaction(compactionRef.current, { kind: 'compact-end', scope: compactionRef.current.scope, cancelled: true });
      compactionRef.current = next;
      setCompaction(next);
    }
    setStoppingIds((prev) => ({ ...prev, [sid]: Date.now() })); // 值=点击时刻，供看门狗判断超时
    setMessages((prev) => {
      const next = [...prev];
      const last = next[next.length - 1];
      if (last?.role === 'assistant' && last.streaming) next[next.length - 1] = { ...last, streaming: false, interrupted: true };
      return next;
    });
    setRunningIds((prev) => { const n = { ...prev }; delete n[sid]; return n; });
    // 挂起的提问卡立即转为「用户取消」；主进程侧 pending 也会被 agent-cancel 同步 resolve
    askCardsRef.current = askCardsRef.current.map((c) => (
      c.sessionId === sid && c.status === 'pending' ? { ...c, status: 'cancelled', error: t('用户取消') } : c
    ));
    setAskCards(askCardsRef.current);
    try { await y?.cancelChat(sid); } catch { /* 忽略 */ }
  };

  // 编辑历史用户消息：回填输入框；发送时先把会话回退到该条之前
  const startEdit = (index, text, keepTurns, files = []) => {
    setEditing({ index, keepTurns, prevAttachments: attachments, prevPasted: pastedBlocks });
    // 0.33.0：算一下这条之后 AI 改过几个能恢复的文件（有才在横幅里给「同时恢复文件」的勾选，默认不勾）
    if (activeId && y?.checkpointPlan) {
      const sid = activeId;
      y.checkpointPlan(sid, keepTurns).then((plan) => {
        const n = (plan?.files || []).filter((f) => f.action === 'restore' || f.action === 'delete').length;
        setEditing((e) => (e && e.index === index && activeIdRef.current === sid ? { ...e, restorable: n } : e));
      }).catch(() => {});
    }
    setInput(text);
    // 被编辑的消息里如果有图片/附件，一起带回输入框（可删可加，和正常发送一致）
    setAttachments((files || []).map((p) => ({ path: p, name: baseName(p), preview: null })));
    setMenu(null);
    requestAnimationFrame(() => inputRef.current?.focus());
  };
  // 0.33.0：用户消息上的「恢复文件到这条消息之前」：先出计划给用户看，确认后执行（对话不动）
  const openRewindFiles = async (keepTurns) => {
    if (!activeId || !y?.checkpointPlan) return;
    const sid = activeId;
    setRewindBox({ sid, keepTurns, loading: true });
    try {
      const plan = await y.checkpointPlan(sid, keepTurns);
      setRewindBox((b) => (b && b.sid === sid ? { ...b, loading: false, plan } : b));
    } catch (e) {
      setRewindBox((b) => (b && b.sid === sid ? { ...b, loading: false, error: String(e?.message || e) } : b));
    }
  };
  const confirmRewindFiles = async () => {
    const box = rewindBox;
    if (!box) return;
    if (runningIds[box.sid]) { setRewindBox({ ...box, error: t('这个会话还在运行，先停止再恢复文件') }); return; }
    setRewindBox({ ...box, applying: true, error: '' });
    try {
      const r = await y.checkpointRestore(box.sid, box.keepTurns);
      if (r?.error) setRewindBox({ ...box, applying: false, error: String(r.error) });
      else {
        setRewindBox({ ...box, applying: false, result: r });
        pushNotice(t('已恢复 {r} 个、删除 {d} 个文件', { r: r.restored || 0, d: r.deleted || 0 }) + (r.failed ? t('，{n} 个失败', { n: r.failed }) : ''));
      }
    } catch (e) {
      setRewindBox({ ...box, applying: false, error: String(e?.message || e) });
    }
  };
  const cancelEdit = () => {
    setAttachments(editing?.prevAttachments || []);
    setPastedBlocks(editing?.prevPasted || []);
    setEditing(null);
    setInput('');
  };
  // 消息区的「编辑并从这条重开」：粘贴块也要一起回填（先回填正文与附件，再放粘贴块）
  const editMessage = (index, text, keepTurns, files, pasted) => {
    if (pasted) {
      startEdit(index, text, keepTurns, files);
      setPastedBlocks(pasted.map((x) => ({ id: nextPasteId(), text: x, lines: countLines(x), expanded: false })));
    } else {
      startEdit(index, text, keepTurns, files);
    }
  };
  const openStep = (s) => {
    const sid = s?.sessionId || activeId;
    if (sid == null) return;
    setStepView({ sessionId: sid, stepId: s.id, name: s.name, role: s.role, kind: s.kind || null, opType: s.opType || s.op || null, key: Date.now() });
    // 0.32.0：子代理也作为一个右栏 tab（同一个步骤重复点只切过去）
    railUpdate(sid, (cur) => openRailTab(cur, {
      kind: 'subagent', stepId: s.id, title: s.role || s.name || '',
      payload: { sessionId: sid, stepId: s.id, name: s.name, role: s.role, kind: s.kind || null }
    }).rail);
  };
  // 轻量子代理（spawn_agent）的「打开子代理过程」：时间线里用窗口事件请求打开右侧面板
  const openStepRef = useRef(openStep);
  openStepRef.current = openStep;
  // 0.32.7 定时唤醒要用「最新的」openSession / send，但那个 effect 只订阅一次（依赖 [y]）。
  // 直接用闭包会捕获首次渲染的旧函数（send 依赖 input/busy 等一堆状态），
  // 于是「唤醒时用旧 send」→ 拿着过期的 busy/activeId 判定，行为不可预期。
  // 所以走 ref 拿最新值（与 openStepRef 同一套做法）。
  const openSessionRef = useRef(openSession);
  openSessionRef.current = openSession;

  // ---- 0.43.0 分屏：把另一条会话拉到当前对话右侧（侧栏会话行的 ⫴：点一下 / 拖到对话区） ----
  // 分屏里那条被直接点成了当前会话（侧栏点的）→ 两边是同一条，分屏收起
  useEffect(() => {
    if (splitId && splitId === activeId) setSplitId(null);
  }, [splitId, activeId]);
  // 拖动总会结束：dragend 从源元素（侧栏那颗 ⫴）冒泡到 window，Esc 取消 / 拖到别处松手都走这里。
  // 有它兜底，「松开分屏」提示层不会因为漏收一次 dragleave 而卡住。
  useEffect(() => {
    if (!splitDrag) return undefined;
    const reset = () => { splitDragDepth.current = 0; setSplitDrag(false); };
    window.addEventListener('dragend', reset);
    return () => window.removeEventListener('dragend', reset);
  }, [splitDrag]);
  const splitTitle = useMemo(() => {
    const hit = splitId ? findSessionRecord([sessions, ...Object.values(projectSessions)], splitId) : null;
    return hit ? prettyTitle(hit.title) : '';
  }, [splitId, sessions, projectSessions]);
  const splitAskCards = useMemo(
    () => (splitId ? askCards.filter((c) => c?.sessionId === splitId) : []),
    [askCards, splitId]
  );
  const openSettingsPage = useCallback(() => setPage('settings'), []);
  // 面板用 memo 挡住 App 的重渲染（主对话打一个字就会重渲染），所以传进去的回调必须引用稳定 → 走 ref 拿最新闭包
  const splitApiRef = useRef(null);
  splitApiRef.current = {
    close: () => setSplitId(null),
    // 「⇄ 切换为主会话」= 两边对调：分屏那条变大，原来主对话去右边（主对话是草稿时只切不分屏）。
    // 顺序不能反：先把原主会话放进分屏的话，那一刻主对话还是它，上面「分屏 = 当前会话就收起」
    // 会立刻把分屏关掉（真机自检抓到过：点 ⇄ 分屏直接消失）。
    switchPane: async () => {
      const sid = splitIdRef.current;
      if (!sid) return;
      const prevMain = activeIdRef.current ? String(activeIdRef.current) : '';
      setSplitId(null);
      const pid = projectIdOfSession(sid);
      const host = pid ? projects.find((p) => p.id === pid) : null;
      if (host && host.id !== activeProjectIdRef.current) await openProjectSession(host, { id: sid }); // 先切项目（模型/权限跟会话走）
      else await openSessionRef.current?.(sid, pid);
      if (prevMain && prevMain !== sid && activeIdRef.current === sid) setSplitId(prevMain);
    },
    // 分屏那一栏跑完一轮（自己发的，或别处起的回合结束）：侧栏那一行的轮数 / 时间要跟着刷新
    settled: (sid) => {
      const pid = projectIdOfSession(sid);
      if (pid) void refreshProjectSessions(pid);
    },
    // 头部的「打开这条会话自己的右侧栏」/ 点分屏把空间焦点给它（走 ref 保持引用稳定 → SplitChatPane 的 memo 不被击穿）
    openRail: () => { const sid = splitIdRef.current; if (sid != null) openRailLauncherFor(sid); },
    focus: () => setFocusedPane('split')
  };
  const splitApi = useMemo(() => ({
    onClose: () => splitApiRef.current.close(),
    onSwitch: () => void splitApiRef.current.switchPane(),
    onSettled: (sid) => splitApiRef.current.settled(sid),
    // 这两个也保持引用稳定：SplitChatPane 是 React.memo 的，内联箭头会让主输入框每敲一个字都重渲染整块分屏
    onOpenRail: () => splitApiRef.current.openRail(),
    onFocus: () => splitApiRef.current.focus()
  }), []);
  // 侧栏会话行 / 右键菜单的入口：手机网页、或点的就是当前会话 → 不分屏（手机上按普通会话打开）
  const splitSession = async (s, p = null) => {
    const sid = String(s?.id || '');
    if (!sid || sid === splitIdRef.current) return;
    const mobile = typeof window !== 'undefined' && !!window.__FC_MOBILE__;
    if (!canSplitWith({ activeId: activeIdRef.current, sessionId: sid, mobile })) {
      if (mobile && sid !== String(activeIdRef.current || '')) {
        if (p) await openProjectSession(p, s);
        else await openSessionRef.current?.(sid);
      }
      return;
    }
    if (pageRef.current !== 'chat') setPage('chat');
    setSplitId(sid);
    setFocusedPane('split'); // 刚拉过来的一栏：右栏空间 / 网页画面优先给它
  };
  // 对话区的放置目标。只认「拖会话行」这一种拖动：拖文件 / 图片进来照旧走输入框自己的 onDrop。
  // dragenter / dragleave 在子元素之间移动时成对触发，用计数器判断「真正离开了这一行」。
  const splitDrop = {
    onDragEnter: (e) => {
      if (!isSplitDrag(e.dataTransfer)) return;
      e.preventDefault();
      splitDragDepth.current += 1;
      setSplitDrag(true);
    },
    onDragOver: (e) => {
      if (!isSplitDrag(e.dataTransfer)) return;
      e.preventDefault(); // 不阻止默认就松不开（浏览器按「不允许放置」处理）
      if (e.dataTransfer) e.dataTransfer.dropEffect = 'copy';
    },
    onDragLeave: (e) => {
      if (!isSplitDrag(e.dataTransfer)) return;
      splitDragDepth.current = Math.max(0, splitDragDepth.current - 1);
      if (splitDragDepth.current === 0) setSplitDrag(false);
    },
    onDrop: (e) => {
      if (!isSplitDrag(e.dataTransfer)) return;
      e.preventDefault();
      splitDragDepth.current = 0;
      setSplitDrag(false);
      const sid = splitIdFromDrop(e.dataTransfer);
      if (sid) void splitSession({ id: sid });
    }
  };
  // 注意：sendRef 在文件更早处（队列泵那段）**已经声明**（`const sendRef = useRef(null)` + 赋值）。
  // 这里绝不能再声明一次 —— 重复 const 会让渲染层直接编译失败（esbuild: symbol already declared）。
  useEffect(() => {
    const onOpen = (ev) => { if (ev?.detail?.id) openStepRef.current(ev.detail); };
    window.addEventListener(OPEN_STEP_EVENT, onOpen);
    return () => window.removeEventListener(OPEN_STEP_EVENT, onOpen);
  }, []);
  // 0.33.9：工具记录里点图片文件名 / 大图里点「在右栏打开」→ 右栏产物预览（右栏折叠着就展开）
  const openArtifactRef = useRef(null);
  openArtifactRef.current = openArtifact;
  // 0.33.9：顶栏「打开右栏」——右栏没东西时直接给新标签页（开在对应会话自己的那份右栏里）
  const openRailLauncherFor = (sid) => {
    if (sid == null) return;
    setRailCollapsedFor(sid, false);
    railUpdate(sid, (cur) => openLauncherTab(cur));
    setFocusedPane(String(sid) === String(splitIdRef.current) ? 'split' : 'main');
  };
  const openRailLauncher = () => openRailLauncherFor(activeId);
  // 分屏那一栏开产物：落进分屏会话自己的右栏（引用保持稳定，SplitChatPane 是 memo 的）
  const splitOpenArtifact = useMemo(() => ((path) => {
    const sid = splitIdRef.current;
    if (sid != null) openArtifactRef.current?.(path, sid);
  }), []);
  useEffect(() => {
    const onOpen = (ev) => {
      const p = ev?.detail?.path;
      if (!p) return;
      const sid = activeIdRef.current;
      if (sid == null) return;
      setRailCollapsedFor(sid, false);
      openArtifactRef.current?.(p, sid);
    };
    window.addEventListener(OPEN_ARTIFACT_EVENT, onOpen);
    return () => window.removeEventListener(OPEN_ARTIFACT_EVENT, onOpen);
  }, []);

  const hasMsgs = messages.length > 0;
  // 草稿页横幅：New Session 清屏后，还在跑的会话要「看得见、点得回」——记录没丢，别让用户以为清屏=丢失
  const draftRunners = (!activeId && page === 'chat')
    ? Object.keys(runningIds).map((sid) => {
        let hit = null;
        let host = null;
        for (const p of projects) {
          const list = projectSessionsRef.current[p.id] || (p.id === activeProjectId ? sessions : []);
          const found = list.find((s) => s.id === sid);
          if (found) { hit = found; host = p; break; }
        }
        if (hit) return { id: sid, label: prettyTitle(hit.title) || t('未命名'), session: hit, project: host };
        return { id: sid, label: t('未命名会话'), session: null, project: null };
      })
    : [];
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
  const subagentTargetForRail = (activeRail && activeRail.kind === 'subagent')
    ? { ...(activeRail.payload || {}), key: stepView?.key }
    : stepView;
  // 分屏那一栏的子代理 tab：状态来自它自己那份 rail 的活动 tab；stepView 只有属于这条分屏会话时才用
  const splitActiveRail = splitRailSlot ? activeRailTab(splitRailSlot.rail) : null;
  const subagentTargetForSplitRail = (splitActiveRail && splitActiveRail.kind === 'subagent')
    ? { ...(splitActiveRail.payload || {}), key: stepView?.key }
    : (stepView && splitId != null && String(stepView.sessionId) === String(splitId) ? stepView : null);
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
  // 用量页自动刷新开关：任一会话正在跑（含后台/工作流）就 5 秒轮询，全部停下即停
  const anyRunning = Object.values(runningIds).some(Boolean);
  // 0.34.6：providers 传给了 memo 后的 MessageList——内联 filter 每键新引用会打穿 memo，按 cfg memo
  const providers = useMemo(() => (cfg?.providers || []).filter((p) => p.enabled !== false), [cfg]);
  const activeProv = (cfg?.providers || []).find((p) => p.id === sessCfg.providerId) || providers[0] || null;
  const activeModel = (sessCfg.model && modelIdsOf(activeProv).includes(sessCfg.model)) ? sessCfg.model : (modelIdsOf(activeProv)[0] || '');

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
  msgApiRef.current = { send, openArtifact, editMessage, openStep, openRewindFiles, answerAskUser };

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

            {/* 草稿页运行横幅：New Session 只是清屏开草稿，后台回合没停、记录没丢——一键跳回 */}
            {browserFirstUseNote && (
              <div className="mx-4 mt-2 rounded-lg bg-sky-500/[0.08] border border-sky-500/30 px-3.5 py-2 flex items-start gap-2 text-[12px] shrink-0">
                <span className="min-w-0 flex-1 text-ink/75 leading-relaxed">
                  {t('网页操作默认用内置浏览器，并长期保留登录（Cookie 存在本机，重启 FC 后仍有效）。共享电脑可在设置里改成一次性，或清空浏览器数据。')}
                </span>
                <button onClick={() => setPage('settings')} className="shrink-0 text-sky-300 hover:text-sky-200 underline">{t('去设置')}</button>
                <button onClick={() => setBrowserFirstUseNote(false)} className="shrink-0 text-mute/60 hover:text-ink" aria-label={t('关闭提示')}>×</button>
              </div>
            )}
            {!activeId && draftRunners.length > 0 && (
              <div className="mx-4 mt-2 rounded-lg bg-goldSoft/[0.07] border border-goldSoft/25 px-3.5 py-2.5 flex items-center gap-2 text-[12px] shrink-0">
                <span className="w-1.5 h-1.5 shrink-0 rounded-full bg-goldSoft animate-pulse" />
                <span className="text-ink/60 shrink-0">{t('仍在后台运行（记录没丢）：')}</span>
                <div className="flex flex-wrap gap-1.5 min-w-0">
                  {draftRunners.map((r) => (
                    <button key={r.id} data-ui="draft-runner"
                      onClick={() => { r.session && r.project ? openProjectSession(r.project, r.session) : openSession(r.id); }}
                      className="px-2 py-0.5 rounded-md bg-lift/[0.06] hover:bg-lift/[0.12] text-goldSoft truncate max-w-[240px] transition-colors">
                      {r.label}
                    </button>
                  ))}
                </div>
              </div>
            )}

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
              permMode={permMode} ctxStats={ctxStats} skills={skills} cfg={cfg} sessCfg={sessCfg}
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
        ) : page === 'superagent' ? (
          /* 0.42.1 Super-Agent 独立整页：两栏（左对话 + 右任务进度），不再是右栏 tab */
          <SuperAgentPage
            y={y}
            superAgent={superAgent}
            model={superAgentModel.model}
            error={superAgentModel.error}
            hasApi={superAgentModel.hasApi}
            onToggleListen={toggleSuperAgentListen}
            onOpenTaskSession={openTaskSession}
            onRefresh={superAgentModel.refresh}
            cfg={cfg} setCfg={setCfg} permMode={permMode} setPermMode={setPermMode} skills={skills}
            onGoSettings={() => setPage('settings')}
          />
        ) : (
          <SettingsPage
            onBack={() => setPage('chat')}
            running={anyRunning}
            initialSection={page === 'usage' ? 'usage' : page === 'settings-mobile' ? 'mobile' : 'models'}
            theme={theme}
            onThemeChange={setTheme}
          />
        )}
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
      {splitDrag ? (
        <div data-testid="split-dropzone" aria-hidden="true"
          className="pointer-events-none absolute inset-0 z-40 flex items-center justify-center border-2 border-dashed border-gold/55 bg-base/55">
          <span className="rounded-full bg-gold/[0.16] px-4 py-1.5 text-[12.5px] text-goldSoft">{t('松开，在右侧分屏打开')}</span>
        </div>
      ) : null}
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
