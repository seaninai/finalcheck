import { app, BrowserWindow, globalShortcut, ipcMain, protocol, screen, shell } from 'electron';
import { registerMediaScheme, installMediaProtocol } from './media-protocol.mjs';
import { setSnapshotRenderer } from './capture.mjs';
// 注意：computer-use 模块与 agent-service 一样是运行时经 engineUrl 从 REPO_ROOT 加载的
// （bundle 不内联它）——这里不能用静态 import：electron-vite 会把整条 CU 遮罩订阅摇树掉
// （0.29.2-0.29.5 打包版金色遮罩从未显示过，根因即此）。订阅见下方 whenReady 里的动态加载。

// Windows 的「原生遮挡检测」会在窗口被别的窗口盖住时把页面判定为 hidden：
// Chromium 随即停掉 requestAnimationFrame、把定时器节流到 ~1s，用户切回来就觉得“卡”。
// 这里关掉遮挡检测与首帧可见性分发，窗口在后台也保持正常帧率（代价是后台也会画，可接受）。
app.commandLine.appendSwitch('disable-features', 'CalculateNativeWinOcclusion,WidgetInitVisibilityDispatch,FedCm');
// 0.35.4：内置浏览器的 HTTP 缓存设上限（以前不设，用户机器上一个月涨到 380MB）。Chromium 会按 LRU 自动淘汰。
app.commandLine.appendSwitch('disk-cache-size', String(200 * 1024 * 1024));
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { readdir, mkdir, stat, copyFile, unlink, writeFile } from 'node:fs/promises';
import { readFileSync } from 'node:fs';
import * as projects from './projects.mjs';
import { createConfigStore, registerConfigIpc } from './ipc/config-store.mjs';
import { registerProjectIpc } from './ipc/ipc-projects.mjs';
import { registerWorkspaceIpc } from './ipc/ipc-workspace.mjs';
import { createBackend, IMAGE_MIME } from './backend.mjs';
import { createMobileAccess } from './mobile/mobile-access.mjs';
import { registerDiagnosticsIpc } from './ipc/ipc-diagnostics.mjs';
import { registerUpdaterIpc } from './ipc/ipc-updater.mjs';
import { appendLogLine, installProcessGuards, installSafeIpc } from './error-guard.mjs';
import { installTray, attachHideOnClose, markQuitting, destroyTray, trayReady } from './tray.mjs';
import { attachWindowAttention } from './attention.mjs';
import { installZoomShortcuts, stepZoom } from './zoom.mjs';
import { sanitizeUserAgent } from './browser-fingerprint.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..', '..', '..'); // desktop/src/main → 仓库根
const engineUrl = (rel) => pathToFileURL(path.join(REPO_ROOT, rel)).href;
let DATA_ROOT = path.resolve(__dirname, '..', '..'); // dev 默认 desktop/；打包后在 whenReady 改到 userData
const getDataRoot = () => DATA_ROOT;
/** @type {ReturnType<typeof createMobileAccess> | null} */
let mobileAccess = null;
/** @type {ReturnType<typeof registerWorkspaceIpc> | null} */
let workspaceIpc = null;
const APP_ICON = path.join(__dirname, '..', '..', 'build', 'icon.ico'); // 打包后 exe 也用它
app.setName('FinalCheck'); // 进程/系统里显示 FinalCheck（不再显示 Electron）
process.title = 'FinalCheck';
// 清洗全局回退 UA，避免任意新建 webContents 或首跳请求携带 Electron/、FinalCheck/ 标识
if (typeof app.userAgentFallback === 'string' && app.userAgentFallback) {
  app.userAgentFallback = sanitizeUserAgent(app.userAgentFallback);
}

// 配置 / 供应商工具（含语言、沙箱模式、摘要与标题生成）
const configStore = createConfigStore({ app, getDataRoot, engineUrl });

// 后端接线（项目/会话目录、SessionStart、会话 IPC、agent IPC）：与无头模拟客户端测试台共用 backend.mjs。
// win / writeLog 在下面才定义，这里用箭头函数延迟取值。
const backend = createBackend({
  ipcMain,
  getWin: () => win,
  getDataRoot,
  engineUrl,
  repoRoot: REPO_ROOT,
  store: configStore,
  // 内置 Git Bash 的查找根：打包后 resources 目录的上级（resolveShell 会拼 resources/gitbash/...）
  shellAppRoot: process.resourcesPath || null,
  log: (line) => writeLog(line)
});

// 打包版数据目录 = userData（%APPDATA%/FinalCheck）：升级/重开不丢历史。
// 首次升级从旧 resources/app 目录迁移 config / sessions / memory / attachments。
async function migrateLegacyData(legacyRoot, dataRoot) {
  if (path.resolve(legacyRoot) === path.resolve(dataRoot)) return;
  await mkdir(dataRoot, { recursive: true });
  const copyIfMissing = async (src, dst) => {
    try { await stat(dst); } catch { try { await copyFile(src, dst); } catch { /* 旧文件不存在 */ } }
  };
  await copyIfMissing(path.join(legacyRoot, 'config.json'), path.join(dataRoot, 'config.json'));
  try {
    const srcDir = path.join(legacyRoot, 'sessions');
    const dstDir = path.join(dataRoot, 'sessions');
    const files = (await readdir(srcDir)).filter((f) => f.endsWith('.json'));
    await mkdir(dstDir, { recursive: true });
    const existing = (await readdir(dstDir)).filter((f) => f.endsWith('.json'));
    if (!existing.length) for (const f of files) await copyFile(path.join(srcDir, f), path.join(dstDir, f)).catch(() => {});
  } catch { /* 无旧会话 */ }
  try {
    await mkdir(path.join(dataRoot, 'memory'), { recursive: true });
    await copyIfMissing(path.join(legacyRoot, 'memory', 'projects.json'), path.join(dataRoot, 'memory', 'projects.json'));
  } catch { /* 无旧档案 */ }
  try {
    const srcDir = path.join(legacyRoot, 'attachments');
    const dstDir = path.join(dataRoot, 'attachments');
    const files = await readdir(srcDir);
    await mkdir(dstDir, { recursive: true });
    for (const f of files) await copyIfMissing(path.join(srcDir, f), path.join(dstDir, f));
  } catch { /* 无旧附件 */ }
}

// 首次升级：把旧 userData/sessions、userData/memory 搬进默认项目 .finalcheck/
async function migrateGlobalToProject(p) {
  // 老数据（全局 sessions）持续并入默认项目：只补缺不覆盖；并入后删源文件，避免删掉的会话被复活。
  // 用户实测「更新后信息没了」= 首次迁移时项目目录已有会话，旧会话被 if(!existing.length) 跳过，永远留在全局目录。
  const dstSessions = projects.sessionDirOf(p.path);
  const srcSessions = path.join(DATA_ROOT, 'sessions');
  await mkdir(dstSessions, { recursive: true });
  const existing = new Set((await readdir(dstSessions).catch(() => [])).filter((f) => f.endsWith('.json')));
  const files = (await readdir(srcSessions).catch(() => [])).filter((f) => f.endsWith('.json'));
  for (const f of files) {
    if (existing.has(f)) continue;
    const src = path.join(srcSessions, f);
    const dst = path.join(dstSessions, f);
    try {
      await copyFile(src, dst);
      await unlink(src).catch(() => {});
    } catch { /* 源不可读就留着，下次再试 */ }
  }
  const dstMem = projects.memoryDirOf(p.path);
  await mkdir(dstMem, { recursive: true });
  const dstFile = path.join(dstMem, 'projects.json');
  try { await stat(dstFile); } catch {
    await copyFile(path.join(DATA_ROOT, 'memory', 'projects.json'), dstFile).catch(() => {});
  }
  await writeFile(path.join(DATA_ROOT, '.project-migrated'), new Date().toISOString(), 'utf8').catch(() => {});
}

// 安全边界（DESKTOP-ACCEPTANCE §2）已收敛进 permissions.mjs 台账：
// 本机目标默认放行，其他 host 必须先经 confirm-host IPC 写入台账；renderer/agent 透传的
// confirmedHosts 参数一律不再采信（fail-closed，主进程单一事实源）

// UI 自动化自检模式（FINALCHECK_UI_SELFCHECK=1）：隔离 userData。必须在 requestSingleInstanceLock
// 之前 setPath——单例锁按 userData 计算，隔离后才能与用户正开着的实例并行跑；专供截图/冒烟验收
// （安装形态冒烟一直缺这条自动化通道），正常启动完全不进此分支。
// 固定目录名（不带 pid）：自检脚本要在启动前预置 config.json/projects.json；自检串行跑，不冲突。
if (process.env.FINALCHECK_UI_SELFCHECK === '1') {
  app.setPath('userData', path.join(process.env.TEMP || process.env.TMP || '/tmp', 'fc-ui-selfcheck'));
}

// 单实例锁：二次启动聚焦已有窗口，不再堆僵尸进程（用户实测教训）
const gotLock = app.requestSingleInstanceLock();
// 任务栏图标：dev 模式 Windows 默认跟 electron.exe 的内嵌图标，设 AppUserModelID 让窗口图标生效（打包后由 exe 内嵌 logo 彻底接管）
app.setAppUserModelId('com.finalcheck.terminal');
if (!gotLock) {
  app.quit();
} else {
  // 0.34.0：第二次启动时窗口可能已被收到托盘（隐藏），要 show 回来再聚焦
  app.on('second-instance', (_e, argv) => {
    // FinalCheck.exe --mobile-pair-code：远程（SSH）时生成手机配对码写进数据目录，不弹窗口
    if (Array.isArray(argv) && argv.includes('--mobile-pair-code')) { try { mobileAccess?.writePairCodeFile(); } catch (e) { writeLog('[mobile] 生成配对码失败：' + (e?.message || e)); } return; }
    if (!win || win.isDestroyed()) return;
    if (win.isMinimized()) win.restore();
    if (!win.isVisible()) win.show();
    win.focus();
  });
}

let win = null;

// ---- 进程级错误边界：未捕获异常/未处理 Promise 只记日志 + 给界面一条 notice，不静默死 ----
// 装得越早越好（启动阶段就崩时也要有记录）；日志文件路径在 whenReady 里按平台确定。
let logFile = null;
const writeLog = (line) => { if (logFile) void appendLogLine(logFile, line); };
installProcessGuards({ proc: process, getWin: () => win, log: writeLog });

// 启动期读一次主题：窗口底板色要用（config.json 由 configStore 管理，但那时还没 ready）。
// 读不到/解析失败一律按深色——与 normalizeConfig 的默认值保持一致。
function startupTheme() {
  try {
    const f = process.env.FINALCHECK_CONFIG_FILE || path.join(DATA_ROOT, 'config.json');
    const raw = JSON.parse(readFileSync(f, 'utf8'));
    return raw?.theme === 'light' ? 'light' : 'dark';
  } catch { return 'dark'; }
}

/**
 * 外部链接一律交给系统浏览器（2026-11-20 用户实机反馈）。
 *
 * 以前完全没拦：点消息里的 http(s) 链接，Electron 默认让**主窗口自己导航过去**，
 * 界面就变成一个网页，用户只能关掉重开——看起来像「点了链接就进了 Electron」。
 * 现在：应用自己的 origin（dev 的 vite / 打包后的 file://）放行，其它 http(s) 一律
 * shell.openExternal 交给默认浏览器，并且拒绝在主窗口里导航。
 *
 * 只在 http/https 里放行外部打开（其它 scheme 如 file:/javascript: 直接拒绝）。
 */
function installExternalLinkGuards() {
  const APP_ORIGIN = process.env.ELECTRON_RENDERER_URL
    ? new URL(process.env.ELECTRON_RENDERER_URL).origin
    : 'file://';
  const isAppUrl = (u) => {
    try {
      const s = String(u || '');
      if (s.startsWith('file://')) return true;      // 打包后的渲染层
      if (s.startsWith('fc-media://')) return true;   // 视频/媒体协议
      if (s.startsWith('fc-snapshot')) return true;
      return s.startsWith(APP_ORIGIN);
    } catch { return false; }
  };
  const openOutside = (url) => {
    try {
      const parsed = new URL(String(url || ''));
      if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return false;
      void shell.openExternal(parsed.href);
      return true;
    } catch { return false; }
  };

  // ① 主窗口自己不许被导航到外部站点
  win?.webContents.on('will-navigate', (event, url) => {
    if (isAppUrl(url)) return; // 应用内跳转（如 hash 路由）放行
    event.preventDefault();
    openOutside(url);
  });

  // ② target=_blank / window.open：不开新 Electron 窗口，交系统浏览器
  win?.webContents.setWindowOpenHandler(({ url }) => {
    if (openOutside(url)) return { action: 'deny' };
    return { action: 'deny' }; // 非 http(s) 一律不开窗
  });

  // ③ 以后新建的任何 webContents（含截图隐藏窗口）同样遵守。
  // 注：右栏内嵌浏览器（browser-view-host.mjs 的 WebContentsView）会在自己创建后**立刻覆盖**
  // setWindowOpenHandler 并摘掉这里的 will-navigate 监听——那边才是它的正确行为
  // （页面内的 window.open 要变成新标签，而不是跳去系统浏览器）。见该文件 createEmbeddedGuard。
  app.on('web-contents-created', (_event, contents) => {
    contents.setWindowOpenHandler(({ url }) => { openOutside(url); return { action: 'deny' }; });
    const navGuard = (event, url) => {
      if (isAppUrl(url)) return;
      event.preventDefault();
      openOutside(url);
    };
    contents.on('will-navigate', navGuard);
    // 记下这个监听器，方便内嵌浏览器显式摘除（Electron 没有 removeAllListeners('will-navigate') 的语义保证）
    try { contents.__fcNavGuard = navGuard; } catch { /* 只读对象：忽略 */ }
  });
}

// ---- CU 模式（0.29.2，对标 Claude Code 桌面端）：操控期间全屏遮罩提示 + 主窗缩到右上角固定 ----
// 遮罩必须 focusable:false + 点击穿透，否则会抢走目标应用的前台，CU 的前台校验会全线拒绝。
// 停止入口在右上角迷你窗的红色横幅（finalcheck.cuStop → ipc-agent 撤授权 + 中止回合）。
let cuOverlay = null;
let cuSavedBounds = null;
let cuSavedMinSize = null; // 进 CU 模式前的窗口尺寸下限（minWidth=980 必须先放宽才能缩到 360）
let cuWasMaximized = false;
let cuModeOn = false; // 遮罩/横幅重注入的开关（渲染层 reload 后 did-finish-load 会重注入，审查 P1-2）
let cuCursorTimer = null;
let cuLastCursorX = null;
let cuLastCursorY = null;
const CU_OVERLAY_HTML = `<!doctype html><html><head><meta charset="utf-8"><style>
  html,body{margin:0;height:100%;background:rgba(214,158,52,.15);overflow:hidden;
    font-family:system-ui,'Segoe UI','Microsoft YaHei',sans-serif;user-select:none;
    box-sizing:border-box;box-shadow:inset 0 0 0 2px rgba(242,197,102,.65),inset 0 0 26px rgba(242,197,102,.20)}
  .banner{position:fixed;top:18px;left:50%;transform:translateX(-50%);display:flex;align-items:center;gap:10px;
    background:rgba(26,20,8,.88);color:#f2c566;padding:10px 18px;border-radius:10px;
    font-size:14px;font-weight:600;letter-spacing:.5px;box-shadow:0 4px 18px rgba(0,0,0,.45);
    border:1px solid rgba(242,197,102,.4);z-index:10000}
  .dot{width:10px;height:10px;border-radius:50%;background:#f2c566;animation:pulse 1.1s infinite}
  .hint{font-size:11px;font-weight:400;opacity:.85;margin-left:6px}
  #fc-fx-layer{position:fixed;inset:0;pointer-events:none;overflow:hidden;z-index:9998}
  #fc-gold-cursor{position:fixed;left:0;top:0;pointer-events:none;z-index:9999;will-change:transform;
    opacity:0;transition:opacity 120ms ease}
  #fc-gold-cursor.visible{opacity:1}
  .fc-cursor-body{position:relative;transform-origin:0 0;transition:transform 110ms cubic-bezier(.22,1,.36,1)}
  #fc-gold-cursor.pressed .fc-cursor-body{transform:scale(.84)}
  .fc-cursor-svg{display:block;position:relative;left:-1px;top:-1px;width:28px;height:32px;
    filter:drop-shadow(0 0 8px rgba(245,200,92,.85)) drop-shadow(0 2px 4px rgba(0,0,0,.45))}
  .fc-cursor-tag{position:absolute;left:16px;top:20px;background:rgba(20,15,6,.94);color:#f5c85c;
    border:1px solid rgba(245,200,92,.78);border-radius:999px;padding:1px 5px;
    font-size:9px;font-weight:700;letter-spacing:.6px;line-height:1.25;
    box-shadow:0 0 8px rgba(245,200,92,.45),0 2px 6px rgba(0,0,0,.5)}
  .fc-ripple-wrap{position:fixed;left:0;top:0;width:0;height:0;pointer-events:none}
  .fc-ripple-ring{position:absolute;left:0;top:0;width:16px;height:16px;border-radius:50%;
    transform:translate(-50%,-50%) scale(.35);border:2px solid rgba(245,200,92,.95);
    box-shadow:0 0 12px rgba(245,200,92,.75),inset 0 0 6px rgba(255,243,196,.45);
    animation:fc-ripple-outer 450ms cubic-bezier(.16,1,.3,1) forwards}
  .fc-ripple-ring.inner{width:10px;height:10px;border-color:rgba(255,243,196,.95);
    background:rgba(245,200,92,.22);animation:fc-ripple-inner 450ms cubic-bezier(.16,1,.3,1) forwards}
  .fc-drag-svg{position:fixed;inset:0;width:100%;height:100%;pointer-events:none;
    animation:fc-drag-fade 900ms ease-out forwards}
  .fc-fx-badge{position:fixed;left:0;top:0;pointer-events:none;white-space:nowrap;
    background:rgba(20,15,6,.92);color:#f5c85c;border:1px solid rgba(245,200,92,.72);
    border-radius:999px;padding:3px 9px;font-size:11px;font-weight:600;letter-spacing:.3px;
    box-shadow:0 0 10px rgba(245,200,92,.4),0 3px 10px rgba(0,0,0,.45);
    animation:fc-badge-pop 850ms cubic-bezier(.16,1,.3,1) forwards}
  @keyframes pulse{0%,100%{opacity:1}50%{opacity:.25}}
  @keyframes fc-ripple-outer{0%{opacity:1;transform:translate(-50%,-50%) scale(.35)}
    100%{opacity:0;transform:translate(-50%,-50%) scale(3.4)}}
  @keyframes fc-ripple-inner{0%{opacity:.95;transform:translate(-50%,-50%) scale(.3)}
    100%{opacity:0;transform:translate(-50%,-50%) scale(2.1)}}
  @keyframes fc-drag-fade{0%{opacity:1}70%{opacity:.85}100%{opacity:0}}
  @keyframes fc-badge-pop{0%{opacity:0;transform:translate(14px,-4px) scale(.9)}
    15%{opacity:1;transform:translate(18px,-12px) scale(1)}
    75%{opacity:1;transform:translate(18px,-16px) scale(1)}
    100%{opacity:0;transform:translate(18px,-24px) scale(.96)}}
</style></head><body>
  <div class="banner"><span class="dot"></span><span id="fc-cu-title">FinalCheck 正在操控电脑</span>
    <span class="hint" id="fc-cu-hint">动鼠标、按 ESC 或点右上角小窗「停止」可中止</span></div>
  <div id="fc-fx-layer"></div>
  <div id="fc-gold-cursor">
    <div class="fc-cursor-body">
      <svg class="fc-cursor-svg" viewBox="0 0 28 32" fill="none" xmlns="http://www.w3.org/2000/svg">
        <defs>
          <linearGradient id="fcGoldGrad" x1="2" y1="1" x2="22" y2="27" gradientUnits="userSpaceOnUse">
            <stop offset="0%" stop-color="#fff3c4"/>
            <stop offset="48%" stop-color="#f5c85c"/>
            <stop offset="100%" stop-color="#c98b1f"/>
          </linearGradient>
        </defs>
        <path d="M1.5 1.5L1.5 25.2L7.8 19.4L12.6 29.2L16.3 27.4L11.6 17.8L20.4 17.2L1.5 1.5Z"
          fill="url(#fcGoldGrad)" stroke="#1a1205" stroke-width="1.8" stroke-linejoin="round"/>
      </svg>
      <span class="fc-cursor-tag">FC</span>
    </div>
  </div>
  <script>(function(){
    const MAX_FX_NODES = 24;
    const cursor = document.getElementById('fc-gold-cursor');
    const fxLayer = document.getElementById('fc-fx-layer');
    let curX = Math.round(window.innerWidth / 2);
    let curY = Math.round(window.innerHeight / 2);
    let pressTimer = null;
    function trimFx(){
      while (fxLayer && fxLayer.children.length >= MAX_FX_NODES) {
        fxLayer.firstElementChild.remove();
      }
    }
    function appendFx(el, ttl){
      if (!fxLayer || !el) return;
      trimFx();
      fxLayer.appendChild(el);
      setTimeout(() => { try { el.remove(); } catch {} }, ttl);
    }
    function move(x, y){
      if (!Number.isFinite(x) || !Number.isFinite(y) || !cursor) return;
      curX = Math.round(x);
      curY = Math.round(y);
      cursor.style.transform = 'translate3d(' + curX + 'px,' + curY + 'px,0)';
      if (!cursor.classList.contains('visible')) cursor.classList.add('visible');
    }
    function spawnRipple(x, y){
      const wrap = document.createElement('div');
      wrap.className = 'fc-ripple-wrap';
      wrap.style.transform = 'translate3d(' + Math.round(x) + 'px,' + Math.round(y) + 'px,0)';
      const outer = document.createElement('div');
      outer.className = 'fc-ripple-ring';
      const inner = document.createElement('div');
      inner.className = 'fc-ripple-ring inner';
      wrap.appendChild(outer);
      wrap.appendChild(inner);
      appendFx(wrap, 480);
    }
    function click(x, y, isDouble){
      move(x, y);
      if (cursor) {
        cursor.classList.remove('pressed');
        void cursor.offsetWidth;
        cursor.classList.add('pressed');
        clearTimeout(pressTimer);
        pressTimer = setTimeout(() => cursor.classList.remove('pressed'), 140);
      }
      spawnRipple(x, y);
      if (isDouble) setTimeout(() => spawnRipple(x, y), 115);
    }
    function drag(x1, y1, x2, y2){
      if (![x1, y1, x2, y2].every(Number.isFinite)) return;
      move(x2, y2);
      const ns = 'http://www.w3.org/2000/svg';
      const svg = document.createElementNS(ns, 'svg');
      svg.setAttribute('class', 'fc-drag-svg');
      svg.setAttribute('viewBox', '0 0 ' + window.innerWidth + ' ' + window.innerHeight);
      const line = document.createElementNS(ns, 'line');
      line.setAttribute('x1', String(Math.round(x1)));
      line.setAttribute('y1', String(Math.round(y1)));
      line.setAttribute('x2', String(Math.round(x2)));
      line.setAttribute('y2', String(Math.round(y2)));
      line.setAttribute('stroke', '#f5c85c');
      line.setAttribute('stroke-width', '2.5');
      line.setAttribute('stroke-dasharray', '6 5');
      line.setAttribute('stroke-linecap', 'round');
      line.style.filter = 'drop-shadow(0 0 6px rgba(245,200,92,.85))';
      svg.appendChild(line);
      for (const [cx, cy, r] of [[x1, y1, 4.5], [x2, y2, 5.5]]) {
        const dot = document.createElementNS(ns, 'circle');
        dot.setAttribute('cx', String(Math.round(cx)));
        dot.setAttribute('cy', String(Math.round(cy)));
        dot.setAttribute('r', String(r));
        dot.setAttribute('fill', '#fff3c4');
        dot.setAttribute('stroke', '#c98b1f');
        dot.setAttribute('stroke-width', '1.8');
        dot.style.filter = 'drop-shadow(0 0 6px rgba(245,200,92,.9))';
        svg.appendChild(dot);
      }
      appendFx(svg, 920);
    }
    function badge(text, x, y){
      const label = String(text || '').trim();
      if (!label) return;
      const bx = Number.isFinite(x) ? Math.round(x) : curX;
      const by = Number.isFinite(y) ? Math.round(y) : curY;
      const el = document.createElement('div');
      el.className = 'fc-fx-badge';
      el.textContent = label;
      el.style.left = Math.max(8, Math.min(window.innerWidth - 140, bx)) + 'px';
      el.style.top = Math.max(36, Math.min(window.innerHeight - 36, by)) + 'px';
      appendFx(el, 880);
    }
    function setLang(lang){
      const titleEl = document.getElementById('fc-cu-title');
      const hintEl = document.getElementById('fc-cu-hint');
      if (lang === 'en') {
        if (titleEl) titleEl.textContent = 'FinalCheck is controlling the computer';
        if (hintEl) hintEl.textContent = 'Move mouse, press ESC, or click Stop';
      } else {
        if (titleEl) titleEl.textContent = 'FinalCheck 正在操控电脑';
        if (hintEl) hintEl.textContent = '动鼠标、按 ESC 或点右上角小窗「停止」可中止';
      }
    }
    window.__fcCuFx = { move, click, drag, badge, setLang };
  })();</script>
</body></html>`;

function currentUiLang() {
  try {
    const raw = JSON.parse(readFileSync(path.join(getDataRoot(), 'config.json'), 'utf8'));
    if (raw?.language === 'en') return 'en';
    if (raw?.language === 'zh') return 'zh';
  } catch { /* ignore */ }
  return /^zh\b/i.test(app.getLocale?.() || '') ? 'zh' : 'en';
}

function getPrimaryDisplayMetrics() {
  const display = screen.getPrimaryDisplay();
  const bounds = display?.bounds || { x: 0, y: 0, width: 1920, height: 1080 };
  const scaleFactor = Number.isFinite(display?.scaleFactor) && display.scaleFactor > 0 ? display.scaleFactor : 1;
  return { bounds, scaleFactor };
}

function getCursorDipPoint() {
  const { bounds } = getPrimaryDisplayMetrics();
  const pt = screen.getCursorScreenPoint();
  return {
    x: Math.round((pt?.x ?? bounds.x) - bounds.x),
    y: Math.round((pt?.y ?? bounds.y) - bounds.y)
  };
}

function physicalToOverlayDip(px, py) {
  const { bounds, scaleFactor } = getPrimaryDisplayMetrics();
  return {
    x: Math.round(px / scaleFactor - bounds.x),
    y: Math.round(py / scaleFactor - bounds.y)
  };
}

function runOverlayFx(code) {
  if (!cuOverlay || cuOverlay.isDestroyed()) return;
  try {
    cuOverlay.webContents.executeJavaScript(code).catch(() => {});
  } catch { /* ignore */ }
}

function syncCuCursor() {
  if (!cuModeOn || !cuOverlay || cuOverlay.isDestroyed()) return;
  try {
    const { x, y } = getCursorDipPoint();
    if (x === cuLastCursorX && y === cuLastCursorY) return;
    cuLastCursorX = x;
    cuLastCursorY = y;
    runOverlayFx(`window.__fcCuFx&&window.__fcCuFx.move(${x},${y})`);
  } catch { /* ignore */ }
}

function stopCuCursorTracker() {
  if (cuCursorTimer) {
    clearInterval(cuCursorTimer);
    cuCursorTimer = null;
  }
  cuLastCursorX = null;
  cuLastCursorY = null;
}

function pushCuVisualEvent(ev) {
  if (!cuModeOn || !cuOverlay || cuOverlay.isDestroyed() || !ev) return;
  const en = currentUiLang() === 'en';
  const hasCoords = Number.isFinite(ev.x) && Number.isFinite(ev.y);
  const pt = hasCoords ? physicalToOverlayDip(ev.x, ev.y) : getCursorDipPoint();
  if (ev.type === 'click') {
    const isDouble = Number(ev.count) >= 2 || ev.action === 'double_click' || ev.action === 'triple_click';
    runOverlayFx(`window.__fcCuFx&&window.__fcCuFx.click(${pt.x},${pt.y},${isDouble ? 'true' : 'false'})`);
    if (ev.action === 'right_click') {
      runOverlayFx(`window.__fcCuFx&&window.__fcCuFx.badge(${JSON.stringify(en ? 'Right Click' : '右键点击')},${pt.x},${pt.y})`);
    } else if (ev.action === 'middle_click') {
      runOverlayFx(`window.__fcCuFx&&window.__fcCuFx.badge(${JSON.stringify(en ? 'Middle Click' : '中键点击')},${pt.x},${pt.y})`);
    }
    return;
  }
  if (ev.type === 'drag' && Number.isFinite(ev.x2) && Number.isFinite(ev.y2)) {
    const pt2 = physicalToOverlayDip(ev.x2, ev.y2);
    runOverlayFx(`window.__fcCuFx&&window.__fcCuFx.drag(${pt.x},${pt.y},${pt2.x},${pt2.y})`);
    return;
  }
  if (ev.type === 'move') {
    cuLastCursorX = pt.x;
    cuLastCursorY = pt.y;
    runOverlayFx(`window.__fcCuFx&&window.__fcCuFx.move(${pt.x},${pt.y})`);
    return;
  }
  if (ev.type === 'scroll') {
    const dirMap = en
      ? { up: 'Scroll ↑', down: 'Scroll ↓', left: 'Scroll ←', right: 'Scroll →' }
      : { up: '向上滚动', down: '向下滚动', left: '向左滚动', right: '向右滚动' };
    const label = dirMap[ev.direction] || (en ? 'Scroll ↓' : '向下滚动');
    runOverlayFx(`window.__fcCuFx&&window.__fcCuFx.badge(${JSON.stringify(label)},${pt.x},${pt.y})`);
    return;
  }
  if (ev.type === 'key') {
    const rawLabel = String(ev.label || '').trim();
    const label = rawLabel === 'Typing…' && !en ? '输入中…' : rawLabel;
    if (label) {
      runOverlayFx(`window.__fcCuFx&&window.__fcCuFx.badge(${JSON.stringify(label)},${pt.x},${pt.y})`);
    }
  }
}

function injectCuBanner() {
  const stopText = currentUiLang() === 'en'
    ? '● Controlling · Click to stop (Move mouse / ESC)'
    : '● 操控中 · 点此停止（动鼠标 / 按 ESC）';
  win?.webContents.executeJavaScript(`(function(){
    if (document.getElementById('fc-cu-stop')) return 'exists';
    const bar = document.createElement('div');
    bar.id = 'fc-cu-stop';
    bar.style.cssText = 'position:fixed;top:0;left:0;right:0;height:28px;z-index:2147483647;background:rgba(26,20,8,.92);color:#f2c566;border-bottom:1px solid rgba(242,197,102,.4);box-sizing:border-box;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;padding:0 8px;display:flex;align-items:center;justify-content:center;font:600 11.5px/28px system-ui,sans-serif;text-align:center;cursor:pointer;user-select:none';
    bar.textContent = ${JSON.stringify(stopText)};
    bar.onclick = function(){ window.finalcheck && window.finalcheck.cuStop && window.finalcheck.cuStop(); };
    document.body.appendChild(bar);
    document.body.classList.add('fc-cu-mini'); // 迷你形态：隐藏侧栏，只留对话流+输入框
    window.dispatchEvent(new CustomEvent('fc-cu-mini-enter'));
    const sc = document.querySelector('[data-testid="message-scroll"]');
    if (sc) sc.scrollTop = sc.scrollHeight;
    return 'injected';
  })()`).catch(() => { /* 渲染层未就绪：cuModeOn 期间 did-finish-load 会重注入 */ });
}

function registerCuEscapeShortcut() {
  try {
    globalShortcut.register('Escape', () => {
      try { win?.webContents.executeJavaScript('window.finalcheck&&window.finalcheck.cuStop&&window.finalcheck.cuStop()').catch(() => {}); } catch { /* ignore */ }
    });
  } catch { /* 注册失败不影响 CU 本体 */ }
}

function enterCuMode() {
  try {
    if (process.env.FINALCHECK_WINDOW_BG === '1') return; // 后台驱动模式：不建遮罩、不动窗口
    if (!win || win.isDestroyed()) return;
    cuModeOn = true;
    const { width, height } = screen.getPrimaryDisplay().bounds;
    if (!cuOverlay || cuOverlay.isDestroyed()) {
      cuOverlay = new BrowserWindow({
        x: 0, y: 0, width, height,
        frame: false, transparent: true, resizable: false, movable: false,
        hasShadow: false, skipTaskbar: true,
        focusable: false, // 关键：绝不抢前台，否则 CU 的前台校验拒绝一切动作
        alwaysOnTop: true,
        webPreferences: { sandbox: true, backgroundThrottling: false }
      });
      cuOverlay.setAlwaysOnTop(true, 'screen-saver');
      cuOverlay.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true });
      cuOverlay.setIgnoreMouseEvents(true, { forward: true }); // 全屏点击穿透：你的鼠标照常用，事件照达底层窗口
      try { cuOverlay.setContentProtection(true); } catch { /* ignore */ }
      cuOverlay.webContents.once('did-finish-load', () => {
        cuLastCursorX = null;
        cuLastCursorY = null;
        runOverlayFx(`window.__fcCuFx&&window.__fcCuFx.setLang(${JSON.stringify(currentUiLang())})`);
        if (cuModeOn) syncCuCursor();
      });
      cuOverlay.loadURL('data:text/html;charset=utf-8,' + encodeURIComponent(CU_OVERLAY_HTML));
    }
    cuOverlay.showInactive();
    runOverlayFx(`window.__fcCuFx&&window.__fcCuFx.setLang(${JSON.stringify(currentUiLang())})`);
    stopCuCursorTracker();
    syncCuCursor();
    cuCursorTimer = setInterval(syncCuCursor, 16);
    // 主窗缩到右上角固定（对话照常可用：会话状态在主进程，窗口变小不影响聊天）
    if (!cuSavedBounds) {
      cuWasMaximized = win.isMaximized();
      if (cuWasMaximized) win.unmaximize();
      cuSavedBounds = win.getBounds();
      cuSavedMinSize = win.getMinimumSize();
    }
    const wa = screen.getPrimaryDisplay().workArea;
    win.setAlwaysOnTop(true, 'screen-saver');
    // 关键：主窗创建时 minWidth=980，不先放宽尺寸下限，下面的 360px setBounds 会被
    // Windows 直接拒绝（窗口停在 980 宽、只挪了位置）——0.29.7/0.29.8 的迷你样式因此全白做。
    try { win.setMinimumSize(300, 200); } catch { /* 旧窗口/平台不支持则跳过 */ }
    const miniW = 360;
    // 位置：右上角、距右边缘留 12px；但避开任务栏与屏幕顶部的操控横幅（banner 高约 60px）
    win.setBounds({
      x: Math.max(wa.x, wa.x + wa.width - miniW - 12),
      y: wa.y + 64,
      width: miniW,
      height: Math.min(560, wa.height - 80)
    });
    // CU 期间让主迷你窗对截屏隐身（Windows WDA_EXCLUDEFROMCAPTURE）：人眼照常可见可点停止，
    // 但 AI 截屏 / 实时帧环完全看不到 FinalCheck 自己，避免挡画面或干扰视觉判断。
    try { win.setContentProtection(true); } catch { /* ignore */ }
    injectCuBanner();
    // 用户拍板：ESC = 全局退出操控（等同点「停止」）。仅在 CU 模式期间注册，退出即注销。
    // 代价：CU 期间你在任何应用里按 ESC 都会停止操控——这是明确的取舍。
    // AI 自己发送 Escape（如关闭微信截图工具/弹窗）期间会短暂摘下热键，发完立刻恢复。
    registerCuEscapeShortcut();
  } catch { /* 遮罩/迷你化失败不影响 CU 本体动作 */ }
}

function exitCuMode() {
  try {
    cuModeOn = false;
    stopCuCursorTracker();
    try { globalShortcut.unregister('Escape'); } catch { /* ignore */ }
    if (cuOverlay && !cuOverlay.isDestroyed()) cuOverlay.destroy();
    cuOverlay = null;
    if (win && !win.isDestroyed()) {
      try { win.setContentProtection(false); } catch { /* ignore */ }
      win.setAlwaysOnTop(false);
      win.webContents.executeJavaScript(`(function(){const b=document.getElementById('fc-cu-stop');if(b)b.remove();document.body.classList.remove('fc-cu-mini');})()`).catch(() => {});
      // 顺序：先放宽尺寸下限（进 CU 时被降过）→ 再还原 bounds → 最后按需最大化
      if (cuSavedMinSize) { try { win.setMinimumSize(cuSavedMinSize[0], cuSavedMinSize[1]); } catch { /* ignore */ } }
      if (cuSavedBounds) win.setBounds(cuSavedBounds);
      if (cuWasMaximized) win.maximize();
    }
    cuSavedBounds = null;
    cuSavedMinSize = null;
    cuWasMaximized = false;
  } catch { /* ignore */ }
}

// 界面缩放存进 config（跨窗口 / 跨重启都记得）。快捷键、设置页按钮都走这里；失败不影响缩放本身。
function saveZoom(z) {
  if (!Number.isFinite(Number(z))) return;
  void (async () => {
    try { const c = await configStore.load(); await configStore.saveConfig({ ...c, uiZoom: Number(z) }); } catch { /* 忽略 */ }
  })();
}
// 0.34.2 开机自动启动：带 --hidden 启动，有托盘就直接待在托盘里（手机随时能连），不弹窗口打扰
let startHidden = process.argv.includes('--hidden');
function createWindow() {
  const hideNow = startHidden && trayReady();
  startHidden = false; // 只管第一扇窗：之后从托盘唤回 / 重建窗口都正常显示
  const showWindow = process.env.FINALCHECK_WINDOW_BG !== '1' && !hideNow;
  win = new BrowserWindow({
    width: 1280, height: 820, minWidth: 980,
    // 后台驱动模式（FINALCHECK_WINDOW_BG=1）：不建可见窗口、不抢焦点，CDP 照常驱动
    // （自动化跑批/长任务验收用——窗口是真实的，只是不弹到用户面前）
    show: false,
    title: 'FinalCheck',
    // 窗口底板色：跟随主题，否则浅色主题启动/缩放时会闪一下黑边。
    // 这里读盘上的 config.json（同步、启动期一次），拿不到就按深色兜底。
    backgroundColor: startupTheme() === 'light' ? '#f7f5f0' : '#0a0a0c',
    autoHideMenuBar: true,
    frame: false, // 自绘标题栏（用户：原生标题栏丑）
    icon: APP_ICON, // 任务栏/窗口图标：build/icon.ico（由 logo 生成，打包后 exe 同源）
    webPreferences: {
      preload: path.join(__dirname, '../preload/index.mjs'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false,
      // 后台不节流：最小化/被遮挡时定时器与 rAF 仍按正常节奏跑，切回来不会“卡一下”
      backgroundThrottling: false
    }
  });
  attachWindowAttention(win);
  // 0.35：窗口收到的每个事件同时推给已连接的手机
  mobileAccess?.attachWindow(win);
  // 自绘窗口按钮通道（removeHandler 保证重复建窗不冲突）
  ipcMain.removeHandler('finalcheck:window-ctl');
  ipcMain.handle('finalcheck:window-ctl', (_e, action) => {
    if (!win) return { ok: false };
    if (action === 'minimize') win.minimize();
    else if (action === 'maximize') { win.isMaximized() ? win.unmaximize() : win.maximize(); }
    else if (action === 'close') win.close();
    // 0.34.1：缩放（快捷键本身走 before-input-event，这里给渲染层兜底与自动化验收用）
    else if (action === 'zoom-in') saveZoom(stepZoom(win, +1));
    else if (action === 'zoom-out') saveZoom(stepZoom(win, -1));
    else if (action === 'zoom-reset') saveZoom(stepZoom(win, 0));
    // 0.34.0：从托盘唤回（托盘 click 回调用的也是这条路径的语义）
    else if (action === 'show') {
      if (win.isMinimized()) win.restore();
      win.show();
      win.focus();
    }
    // 0.34.0：回一份真实窗口状态。
    //  • 渲染层据此在「关到托盘」后提示一次「还在后台运行」（见 App 的 tray 提示）
    //  • 验收脚本用它判断「窗口真的藏起来了」——不能靠 document.visibilityState：
    //    index.mjs 顶部关掉了 CalculateNativeWinOcclusion / WidgetInitVisibilityDispatch，
    //    页面永远看不到自己 hidden（那是为了后台不节流，代价就是 visibilityState 不可信）。
    return {
      ok: true,
      visible: win.isVisible(),
      minimized: win.isMinimized(),
      maximized: win.isMaximized(),
      zoom: (() => { try { return win.webContents.getZoomFactor(); } catch { return 1; } })()
    };
  });
  if (process.env.ELECTRON_RENDERER_URL) win.loadURL(process.env.ELECTRON_RENDERER_URL);
  else win.loadFile(path.join(__dirname, '../renderer/index.html'));
  // 0.34.0：关窗口 = 收到系统托盘，进程继续跑（定时唤醒 / 后台任务不再因为关窗而全没）。
  // 只在**托盘真的建起来了**才挂：图标缺失之类的极端情况退回「关窗即退出」，
  // 否则窗口一藏就再也叫不回来了（用户会以为程序卡死）。
  if (trayReady()) attachHideOnClose(win);
  // 0.29.2：CU 模式激活期间渲染层重载后重注入停止横幅（唯一停止入口不能丢）
  win.webContents.on('did-finish-load', () => { if (cuModeOn) injectCuBanner(); });
  // 0.41.1：渲染进程崩溃（整窗黑屏的另一种原因）也写日志，不再静默；崩溃后自动重载一次
  // （一分钟内最多 3 次，防崩溃循环）。
  let rendererReloads = [];
  win.webContents.on('render-process-gone', (_e, details) => {
    writeLog(`[renderer] 渲染进程异常退出：${details?.reason || 'unknown'} exitCode=${details?.exitCode ?? '?'}`);
    if (details?.reason === 'clean-exit') return;
    const now = Date.now();
    rendererReloads = rendererReloads.filter((t) => now - t < 60000);
    if (rendererReloads.length >= 3) { writeLog('[renderer] 一分钟内崩溃太多次，不再自动重载'); return; }
    rendererReloads.push(now);
    setTimeout(() => { try { if (win && !win.isDestroyed()) win.webContents.reload(); } catch { /* 已关 */ } }, 300);
  });
  win.webContents.on('unresponsive', () => writeLog('[renderer] 页面无响应'));
  if (process.env.FINALCHECK_WINDOW_BG === '1') {
    win.once('ready-to-show', () => { try { win?.showInactive(); } catch { /* 销毁竞态忽略 */ } });
  } else if (showWindow) win.show();
}

// 右侧预览的视频流协议：特权 scheme 必须在 ready 之前登记
registerMediaScheme(protocol);

app.whenReady().then(async () => {
  if (!gotLock) return; // 第二实例只让已有窗口聚焦，不再建窗（用户实测多开问题）
  if (app.isPackaged) {
    const legacyRoot = path.resolve(__dirname, '..', '..'); // resources/app（旧数据位置）
    DATA_ROOT = app.getPath('userData');
    await migrateLegacyData(legacyRoot, DATA_ROOT);
  }
  installMediaProtocol(protocol);
  // AI 截图通道（capture_screenshot）：隐藏窗口加载同一份渲染层的 #fc-snapshot 路由
  setSnapshotRenderer({
    url: process.env.ELECTRON_RENDERER_URL || null,
    file: path.join(__dirname, '../renderer/index.html'),
    preload: path.join(__dirname, '../preload/index.mjs'),
  });
  // 自检模式：数据根跟随隔离后的 userData——config.json（供应商）与 projects.json（指向独立测试项目）
  // 由自检脚本预置，绝不读写用户的真实会话/项目数据。
  if (process.env.FINALCHECK_UI_SELFCHECK === '1') {
    DATA_ROOT = app.getPath('userData');
  }
  // 统一稳定数据目录：会话/配置/记忆/附件/溢出文件都不随安装包升级丢失
  process.env.FINALCHECK_CONFIG_FILE ||= path.join(DATA_ROOT, 'config.json');
  process.env.FINALCHECK_SESSIONS_DIR ||= path.join(DATA_ROOT, 'sessions');
  process.env.FINALCHECK_MEMORY_DIR ||= path.join(DATA_ROOT, 'memory');
  process.env.FINALCHECK_SPILL_DIR ||= path.join(DATA_ROOT, 'spill');
  process.env.FINALCHECK_SNAPSHOTS_DIR ||= path.join(DATA_ROOT, 'snapshots'); // 修复回路（③）：edit/write 改前快照
  process.env.FINALCHECK_PROJECTS_FILE ||= path.join(DATA_ROOT, 'projects.json');
  await mkdir(DATA_ROOT, { recursive: true });
  // 崩溃/未捕获异常日志：与诊断包读的是同一个 main.log（app.getPath('logs')，拿不到就回落 DATA_ROOT）
  try {
    logFile = path.join(app.getPath('logs'), 'main.log');
  } catch {
    logFile = path.join(DATA_ROOT, 'logs', 'main.log');
  }
  // 0.35 手机访问：必须在任何 ipcMain.handle 之前装上——手机端调的就是这些处理函数本身（同一个引擎，天然同屏）。
  // 先于 installSafeIpc：这样记下来的是带错误边界的那一份，手机拿到的错误形态和窗口一致。
  mobileAccess = createMobileAccess({
    dataRoot: DATA_ROOT,
    staticDir: path.join(__dirname, '../mobile'),
    configFile: () => process.env.FINALCHECK_CONFIG_FILE,
    log: writeLog,
    // 开机自动启动（Windows 写的是当前用户的启动项）。只有正式打包的程序才写系统：
    // 开发 / UI 自检下写进去的会是 electron.exe 或临时目录里的程序，所以那里用内存里的假开关。
    loginItem: app.isPackaged && process.env.FINALCHECK_UI_SELFCHECK !== '1'
      ? {
          get: () => app.getLoginItemSettings({ args: ['--hidden'] }).openAtLogin,
          set: (on) => app.setLoginItemSettings({ openAtLogin: on, args: ['--hidden'] })
        }
      : (() => { let on = false; return { get: () => on, set: (v) => { on = !!v; } }; })()
  });
  mobileAccess.captureIpc(ipcMain);
  // 所有 IPC handler 统一错误边界：抛错 → { error, code: 'IPC_FAILED' }（不再把栈丢给用户）
  installSafeIpc(ipcMain, { log: writeLog });
  // 0.41.1：渲染层异常 / 崩溃日志——黑屏时能直接从 main.log 看到堆栈与原因
  ipcMain.handle('finalcheck:renderer-error', (_e, p = {}) => {
    const line = `[renderer] ${String(p.message || '').slice(0, 3000)}\n${String(p.componentStack || '').slice(0, 3000)}`;
    writeLog(line);
    return { ok: true };
  });

  // 项目文件夹：默认项目（D:\finalcheck 或 C:\Users\...\finalcheck），旧全局会话迁入；
  // 启动时恢复上次选中的项目
  const defaultProject = await projects.ensureDefaultProject();
  await migrateGlobalToProject(defaultProject);
  const activeProject = (await projects.getActiveProject()) || defaultProject;
  // 选中项目 + 登记会话目录 + 收尾上次崩溃遗留的运行中工具调用（见 backend.boot）
  await backend.boot({ project: activeProject });

  // ---- IPC 模块接线（顺序与拆分前一致；运行时状态通过 getter / 共享 Map 注入） ----
  registerProjectIpc({
    ipcMain,
    getWin: () => win,
    getActiveProjectId: () => backend.getActiveProjectId(),
    selectProjectEnv: (p) => backend.selectProjectEnv(p)
  });
  // 系统统计 / 会话 / agent：不依赖 Electron 的那部分，桌面端与测试台同一份
  await backend.registerCoreIpc();
  workspaceIpc = registerWorkspaceIpc({
    ipcMain,
    getWin: () => win,
    getDataRoot,
    imageMime: IMAGE_MIME,
    store: configStore
  });
  registerDiagnosticsIpc({
    ipcMain,
    getWin: () => win,
    getDataRoot,
    repoRoot: REPO_ROOT,
    app,
    store: configStore
  });
  registerConfigIpc({ ipcMain, store: configStore });
  mobileAccess.registerIpc(ipcMain);
  const updater = registerUpdaterIpc({ ipcMain, app, getWin: () => win });

  // 0.34.0 系统托盘：必须在 createWindow 之前建好——createWindow 里要靠 trayReady() 判断
  // 要不要把「关窗口」改成「收托盘」。
  // 无从托盘唤回的场景（后台驱动模式 FINALCHECK_WINDOW_BG=1、UI 自检）不建托盘：
  // 那些场景本来就不该有可见图标，建了反而会在 CI/无人值守机器上留下幽灵进程。
  const trayWanted = process.env.FINALCHECK_WINDOW_BG !== '1' && process.env.FINALCHECK_UI_SELFCHECK !== '1';
  if (trayWanted) {
    try {
      let labelLang = 'zh';
      try { labelLang = (await configStore.load()).language === 'en' ? 'en' : 'zh'; } catch { /* 读不到按中文 */ }
      installTray({
        getWin: () => win,
        iconPath: APP_ICON,
        tooltip: 'FinalCheck',
        labels: labelLang === 'en'
          ? { open: 'Open FinalCheck', quit: 'Quit FinalCheck' }
          : { open: '打开 FinalCheck', quit: '退出 FinalCheck' },
        showWindow: () => {
          if (!win || win.isDestroyed()) { createWindow(); return; }
          if (win.isMinimized()) win.restore();
          win.show();
          win.focus();
        },
        onQuit: () => {
          markQuitting();
          app.quit();
        }
      });
    } catch (e) {
      // 托盘建不起来不能让程序起不来：记一条日志，退回「关窗即退出」
      writeLog('[tray] 创建托盘失败，退回关窗即退出：' + (e?.message || e));
    }
  }

  // 0.34.1 界面缩放：Ctrl/Cmd + `+` / `-` / `0`。必须在 createWindow 之前装，
  // 这样第一扇窗创建（browser-window-created 事件）时就能挂上 before-input-event。
  try {
    let zoomStart = null;
    try { zoomStart = (await configStore.load()).uiZoom ?? null; } catch { /* 没配置就用默认 1 */ }
    installZoomShortcuts({
      getWin: () => win,
      start: zoomStart,
      persist: saveZoom
    });
  } catch (e) { try { console.warn('[zoom] 快捷键装不上：' + (e?.message || e)); } catch { /* 忽略 */ } }

  createWindow();
  // 0.35.4：启动 1 分钟后在后台清掉 30 天前的长输出存档 / 截图 / 后台日志 / 改前快照（不阻塞启动）
  setTimeout(() => {
    import(engineUrl('desktop/src/main/data-retention.mjs'))
      .then((m) => m.pruneOldFiles())
      .then((r) => { if (r.files) writeLog(`[retention] 清理 ${r.files} 个旧文件，${Math.round(r.bytes / 1048576)}MB`); })
      .catch((e) => writeLog('[retention] 失败：' + (e?.message || e)));
  }, 60_000).unref?.();
  // 手机访问：设置里开着（或测试用 FINALCHECK_MOBILE_PORT）就起服务；失败只记在设置页，不影响桌面端
  void mobileAccess.apply().then(() => {
    if (process.argv.includes('--mobile-pair-code')) mobileAccess.writePairCodeFile();
  }).catch((e) => writeLog('[mobile] 启动失败：' + (e?.message || e)));
  installExternalLinkGuards(); // 点消息里的链接要开系统浏览器，不能把主窗口导航走
  // 0.29.2：CU 模式开关 → 全屏遮罩 + 主窗右上角迷你化（computer-use 模块在首次可操作截图/动作时进入，
  // 撤销授权 / 回合收尾 / 用户点停止时退出）。
  // 必须动态加载与 agent-tools 同一个模块实例（engineUrl 指向 REPO_ROOT 的文件拷贝，
  // 和 backend.mjs:56 同款模式）——静态 import 的绑定会被摇树删除（0.29.5 及之前打包版遮罩不显示的根因）。
  void (async () => {
    try {
      const { onComputerUseModeChange, onEscapeSuspend, onHumanTakeover, onComputerUseVisualEvent } = await import(engineUrl('desktop/src/main/computer-use.mjs'));
      onComputerUseModeChange((active) => { try { active ? enterCuMode() : exitCuMode(); } catch { /* 遮罩故障不影响 CU 本体 */ } });
      onHumanTakeover?.(() => { try { exitCuMode(); } catch { /* ignore */ } });
      onComputerUseVisualEvent?.((ev) => { try { pushCuVisualEvent(ev); } catch { /* ignore */ } });
      onEscapeSuspend?.((suspended) => {
        try {
          if (suspended) globalShortcut.unregister('Escape');
          else setTimeout(() => { if (cuModeOn) registerCuEscapeShortcut(); }, 80);
        } catch { /* ignore */ }
      });
    } catch { /* 模块加载失败不影响 CU 本体（工具走 loadDesktopTools 自己的实例） */ }
  })();
  updater.ensureUpdater(); // dev 下内部直接返回 null（不 import、不联网）

  backend.startDurableRuns();
  void (async () => {
    try {
      const { startScheduler } = await import(engineUrl('desktop/src/main/wakeup-scheduler.mjs'));
      await startScheduler({
        getDataRoot: () => DATA_ROOT,
        onDue: (item) => backend.enqueueWakeup(item),
        onCancel: (id, timerIds) => backend.cancelWakeup(id, timerIds),
        onEnable: (id) => backend.enableWakeup(id)
      });
    } catch (error) {
      writeLog('[wakeups] 调度器启动失败：' + (error?.message || error));
    }
  })();
  // 0.37.0 监听器：到点查一次外部来源，有新内容就投递到绑定的会话（回合仍由持久任务队列执行）
  void (async () => {
    try {
      const { startListenerScheduler } = await import(engineUrl('desktop/src/main/listener-scheduler.mjs'));
      const { defaultCheck, githubTokenFromEnv } = await import(engineUrl('desktop/src/main/listener-sources.mjs'));
      await startListenerScheduler({
        getDataRoot: () => DATA_ROOT,
        // 只读模式是用户设的闸：命令监听器在只读模式下跳过执行（切回来自己恢复）
        check: (listener) => defaultCheck(listener, { policyMode: () => backend.getPolicyMode() }),
        deliver: (listener, items, prompt) => backend.enqueueListenerEvent({ listener, items, prompt }),
        onCancel: (id, knownIds) => backend.cancelListener(id, knownIds),
        onEnable: (id) => backend.enableListener(id),
        onNotify: (sessionId, text) => backend.listenerNotice(sessionId, text),
        // 没有令牌时建监听器的静态额度账由调度器把关；这里只回答「现在有没有令牌」
        githubLimited: () => !githubTokenFromEnv(),
        // 每次检查前确认会话还在、并拿到它当前所属的项目（会话被移走时命令监听器要停用）
        sessionProjectPath: (sessionId) => backend.sessionProjectPath(sessionId),
        onChange: (list) => { try { win?.webContents?.send('finalcheck:listeners-changed', { items: list }); } catch { /* 窗口未就绪 */ } }
      });
    } catch (error) {
      writeLog('[listeners] 调度器启动失败：' + (error?.message || error));
    }
  })();

  app.on('activate', () => { if (BrowserWindow.getAllWindows().length === 0) createWindow(); });
});
// 0.32.7：退出时停掉定时调度器（不停的话进程退出时定时器还挂在那儿，日志会很难看，
// 而且 before-quit 里停掉能保证不会在退出瞬间触发一次没必要的唤醒）
app.on('before-quit', () => {
  markQuitting(); // 0.34.0：放行 close —— 否则「退出」会被收托盘逻辑又拦回去，程序退不掉
  void (async () => {
    try {
      const { stopScheduler } = await import(engineUrl('desktop/src/main/wakeup-scheduler.mjs'));
      stopScheduler();
    } catch { /* 没启动过就没事 */ }
    try {
      const { stopListenerScheduler } = await import(engineUrl('desktop/src/main/listener-scheduler.mjs'));
      stopListenerScheduler();
    } catch { /* 没启动过就没事 */ }
  })();
  // 0.33.0：关掉 MCP 子进程（Windows 上父进程退出不会顺带结束 stdio 子进程）
  void backend.shutdown?.().catch?.(() => {});
  // 0.35：关掉手机访问服务（断开手机的事件流，端口立刻释放）
  void mobileAccess?.stop().catch(() => {});
  void workspaceIpc?.close?.().catch(() => {});
});

// 0.34.0：有托盘时窗口全关不退出（那是「收到托盘」），进程留着跑定时唤醒与后台任务。
// 退出只有两条路：托盘菜单的「退出 FinalCheck」、或 app.quit()（before-quit 会 markQuitting 放行）。
app.on('window-all-closed', () => {
  if (process.platform === 'darwin') return;   // macOS 本来就不退出
  if (trayReady()) return;                      // 托盘在：留在后台
  app.quit();
});

// 退出时销毁托盘图标（不销毁的话 Windows 托盘区会留一个点不动的僵尸图标，
// 直到鼠标划过才消失）
app.on('will-quit', () => { destroyTray(); });
