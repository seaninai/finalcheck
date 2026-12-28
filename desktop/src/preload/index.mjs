import { contextBridge, ipcRenderer } from 'electron';

contextBridge.exposeInMainWorld('finalcheck', {
  pickDirectory: () => ipcRenderer.invoke('finalcheck:pick-directory'),
  pickFiles: () => ipcRenderer.invoke('finalcheck:pick-files'),
  saveAttachment: (payload) => ipcRenderer.invoke('finalcheck:attachment:save', payload),
  artifactRead: (p) => ipcRenderer.invoke('finalcheck:artifact:read', p),
  artifactOpen: (p) => ipcRenderer.invoke('finalcheck:artifact:open', p),
  artifactHtmlUrl: (p) => ipcRenderer.invoke('finalcheck:artifact:html-url', p),
  artifactOpenBrowser: (p) => ipcRenderer.invoke('finalcheck:artifact:open-browser', p),
  artifactReveal: (p) => ipcRenderer.invoke('finalcheck:artifact:reveal', p),
  artifactBytes: (p) => ipcRenderer.invoke('finalcheck:artifact:bytes', p),
  copyText: (text) => ipcRenderer.invoke('finalcheck:clipboard:write', text),
  // 0.37.5：右栏图片右键「复制图片」——渲染层传过来已转好的 PNG data URL
  copyImage: (dataUrl) => ipcRenderer.invoke('finalcheck:clipboard:write-image', dataUrl),
  skillsList: () => ipcRenderer.invoke('finalcheck:skills:list'),
  compactSession: (id) => ipcRenderer.invoke('finalcheck:compact-session', id),
  compactCancel: (id) => ipcRenderer.invoke('finalcheck:compact-cancel', id),
  contextStats: (payload) => ipcRenderer.invoke('finalcheck:context:stats', payload),
  usageStats: (payload) => ipcRenderer.invoke('finalcheck:usage:stats', payload),
  exportDiagnostics: () => ipcRenderer.invoke('finalcheck:diagnostics:export'),
  demoPath: () => ipcRenderer.invoke('finalcheck:demo:path'),
  windowCtl: (action) => ipcRenderer.invoke('finalcheck:window-ctl', action),
  cuStop: () => ipcRenderer.invoke('finalcheck:cu-stop'),
  audit: (dir, opts) => ipcRenderer.invoke('finalcheck:audit', dir, opts),
  scanDownload: (dir) => ipcRenderer.invoke('finalcheck:scan-download', dir),
  probe: (url, opts) => ipcRenderer.invoke('finalcheck:probe', url, opts),
  stress: (url, opts) => ipcRenderer.invoke('finalcheck:stress', url, opts),
  // ⚠️ 必须透传第 4 参 opts（0.32.7 真机踩到）：只写 3 个参数时，渲染层传的
  // { unattended: true } 会被 contextBridge 静默丢弃 → 主进程收不到"这是定时回合"。
  durableRuns: (sessionId, action, value, planMode) => ipcRenderer.invoke('finalcheck:durable-runs', sessionId, action, value, planMode),
  agentChat: (messages, confirmedHosts, sessionId, opts) => ipcRenderer.invoke('finalcheck:agent-chat', messages, confirmedHosts, sessionId, opts ?? null),
  agentRunState: (sessionId, cursor = null) => ipcRenderer.invoke('finalcheck:agent-run-state', sessionId, cursor),
  agentSteer: (sessionId, text) => ipcRenderer.invoke('finalcheck:agent-steer', sessionId, text),
  // 0.33.5 后台任务（命令转后台 / 后台子代理）
  bgTasksList: (sessionId) => ipcRenderer.invoke('finalcheck:bg-tasks-list', sessionId),
  bgTaskStop: (id) => ipcRenderer.invoke('finalcheck:bg-task-stop', id),
  bgTaskOutput: (id) => ipcRenderer.invoke('finalcheck:bg-task-output', id),
  onBgTasks: (cb) => { const h = (_e, p) => cb(p); ipcRenderer.on('finalcheck:bg-tasks', h); return () => ipcRenderer.removeListener('finalcheck:bg-tasks', h); },
  onBgTaskDone: (cb) => { const h = (_e, p) => cb(p); ipcRenderer.on('finalcheck:bg-task-done', h); return () => ipcRenderer.removeListener('finalcheck:bg-task-done', h); },
  cancelChat: (sessionId) => ipcRenderer.invoke('finalcheck:agent-cancel', sessionId),
  workflowControl: (sessionId, payload) => ipcRenderer.invoke('finalcheck:workflow-control', sessionId, payload),
  workflowStepContext: (sessionId, stepId) => ipcRenderer.invoke('finalcheck:workflow-step', sessionId, stepId),
  // 0.32.7 定时唤醒（类似 cron 的单次/重复延时版）。
  // 到点由主进程推 finalcheck:wakeup-due；渲染层收到后用**现有的 send()** 起一个新回合
  // —— 不另造执行体系：定时唤醒走的就是「用户手打一条消息」完全相同的路径。
  wakeups: {
    list: () => ipcRenderer.invoke('finalcheck:wakeups:list'),
    add: (input) => ipcRenderer.invoke('finalcheck:wakeups:add', input),
    remove: (id) => ipcRenderer.invoke('finalcheck:wakeups:remove', id),
    enable: (id, enabled) => ipcRenderer.invoke('finalcheck:wakeups:enable', id, enabled === true),
    stopAll: () => ipcRenderer.invoke('finalcheck:wakeups:stop-all')
  },
  onWakeupDue: (cb) => { const h = (_e, p) => cb(p); ipcRenderer.on('finalcheck:wakeup-due', h); return () => ipcRenderer.removeListener('finalcheck:wakeup-due', h); },
  // 0.37.0 监听器：新建 / 列表 / 删除 / 暂停继续。到点查来源、投递回合都在主进程里，渲染层只负责显示与操作。
  listeners: {
    list: (sessionId) => ipcRenderer.invoke('finalcheck:listeners:list', sessionId ?? null),
    add: (input) => ipcRenderer.invoke('finalcheck:listeners:add', input),
    remove: (id) => ipcRenderer.invoke('finalcheck:listeners:remove', id),
    enable: (id, enabled) => ipcRenderer.invoke('finalcheck:listeners:enable', id, enabled === true),
    stopAll: () => ipcRenderer.invoke('finalcheck:listeners:stop-all')
  },
  onListenersChanged: (cb) => { const h = (_e, p) => cb(p); ipcRenderer.on('finalcheck:listeners-changed', h); return () => ipcRenderer.removeListener('finalcheck:listeners-changed', h); },
  sessions: {
    list: () => ipcRenderer.invoke('finalcheck:sessions:list'),
    open: (id) => ipcRenderer.invoke('finalcheck:sessions:open', id),
    create: (title, projectId) => ipcRenderer.invoke('finalcheck:sessions:new', title, projectId),
    remove: (id) => ipcRenderer.invoke('finalcheck:sessions:delete', id),
    rename: (id, title) => ipcRenderer.invoke('finalcheck:sessions:rename', id, title),
    flags: (id, flags) => ipcRenderer.invoke('finalcheck:sessions:flags', id, flags),
    rewind: (id, keepUserTurns) => ipcRenderer.invoke('finalcheck:sessions:rewind', id, keepUserTurns),
    setModel: (id, cfg) => ipcRenderer.invoke('finalcheck:sessions:set-model', id, cfg),
    move: (id, targetProjectId) => ipcRenderer.invoke('finalcheck:sessions:move', id, targetProjectId),
    // 排队消息存档：重启后恢复为「待发送」（不静默丢失）
    queueGet: (id) => ipcRenderer.invoke('finalcheck:sessions:queue-get', id),
    queueSave: (id, items) => ipcRenderer.invoke('finalcheck:sessions:queue-save', id, items),
    onChanged: (cb) => { const h = (_e, p) => cb(p); ipcRenderer.on('finalcheck:sessions:changed', h); return () => ipcRenderer.removeListener('finalcheck:sessions:changed', h); }
  },
  projects: {
    list: () => ipcRenderer.invoke('finalcheck:projects:list'),
    current: () => ipcRenderer.invoke('finalcheck:projects:current'),
    add: (dir) => ipcRenderer.invoke('finalcheck:projects:add', dir),
    remove: (id) => ipcRenderer.invoke('finalcheck:projects:remove', id),
    select: (id) => ipcRenderer.invoke('finalcheck:projects:select', id),
    sessions: (projectId) => ipcRenderer.invoke('finalcheck:projects:sessions', projectId)
  },
  onAgentToken: (cb) => { const h = (_e, t) => cb(t); ipcRenderer.on('finalcheck:agent-token', h); return () => ipcRenderer.removeListener('finalcheck:agent-token', h); },
  onAgentEvent: (cb) => { const h = (_e, ev) => cb(ev); ipcRenderer.on('finalcheck:agent-event', h); return () => ipcRenderer.removeListener('finalcheck:agent-event', h); },
  onSessionTitle: (cb) => { const h = (_e, p) => cb(p); ipcRenderer.on('finalcheck:session-title', h); return () => ipcRenderer.removeListener('finalcheck:session-title', h); },
  // 权限审批：主进程 fail-closed 闭集（allowed-once / always-session / rejected）
  onApprovalRequest: (cb) => { const h = (_e, p) => cb(p); ipcRenderer.on('finalcheck:approval-request', h); return () => ipcRenderer.removeListener('finalcheck:approval-request', h); },
  approvalDecide: (callId, decision) => ipcRenderer.invoke('finalcheck:approval-decide', callId, decision),
  // 回合中途提问：主进程推送卡片；回答走 invoke，回填后本回合继续
  onAskUser: (cb) => { const h = (_e, p) => cb(p); ipcRenderer.on('finalcheck:ask-user', h); return () => ipcRenderer.removeListener('finalcheck:ask-user', h); },
  askUserAnswer: (payload) => ipcRenderer.invoke('finalcheck:ask-user-answer', payload),
  // 0.35 手机访问：电脑和手机是同一个引擎上的两个界面，另一端做了事这一端跟着刷新
  onSync: (cb) => { const h = (_e, p) => cb(p); ipcRenderer.on('finalcheck:sync', h); return () => ipcRenderer.removeListener('finalcheck:sync', h); },
  onApprovalResolved: (cb) => { const h = (_e, p) => cb(p); ipcRenderer.on('finalcheck:approval-resolved', h); return () => ipcRenderer.removeListener('finalcheck:approval-resolved', h); },
  onAskUserResolved: (cb) => { const h = (_e, p) => cb(p); ipcRenderer.on('finalcheck:ask-user-resolved', h); return () => ipcRenderer.removeListener('finalcheck:ask-user-resolved', h); },
  mobile: {
    state: () => ipcRenderer.invoke('finalcheck:mobile:state'),
    set: (patch) => ipcRenderer.invoke('finalcheck:mobile:set', patch),
    pairCode: () => ipcRenderer.invoke('finalcheck:mobile:pair-code'),
    unpair: () => ipcRenderer.invoke('finalcheck:mobile:unpair'),
    tunnelRetry: () => ipcRenderer.invoke('finalcheck:mobile:tunnel-retry'),
    autostart: (on) => ipcRenderer.invoke('finalcheck:mobile:autostart', on),
    onChanged: (cb) => { const h = (_e, p) => cb(p); ipcRenderer.on('finalcheck:mobile:changed', h); return () => ipcRenderer.removeListener('finalcheck:mobile:changed', h); }
  },
  // 0.42.0 Super-Agent（总控）：设置项（enabled/name/avatarDataUrl）+ 右栏看板快照 + 总控会话
  // get/set 返回同一个形状：{ enabled, name, avatarPath, avatarDataUrl, sessionId }
  // dashboard 返回 { settings, at, projects:[...], plans:[...] }（渲染层做字段容错）
  superAgent: {
    get: () => ipcRenderer.invoke('finalcheck:super-agent:get'),
    set: (patch) => ipcRenderer.invoke('finalcheck:super-agent:set', patch),
    dashboard: () => ipcRenderer.invoke('finalcheck:super-agent:dashboard'),
    open: () => ipcRenderer.invoke('finalcheck:super-agent:open'),
    approve: (planId) => ipcRenderer.invoke('finalcheck:super-agent:approve', planId),
    complete: (planId) => ipcRenderer.invoke('finalcheck:super-agent:complete', planId),
    onChanged: (cb) => { const h = (_e, p) => cb(p); ipcRenderer.on('finalcheck:super-agent:changed', h); return () => ipcRenderer.removeListener('finalcheck:super-agent:changed', h); }
  },
  confirmHost: (host) => ipcRenderer.invoke('finalcheck:confirm-host', host),
  confirmDir: (dir) => ipcRenderer.invoke('finalcheck:confirm-dir', dir),
  getConfig: () => ipcRenderer.invoke('finalcheck:get-config'),
  // 0.33.0 MCP 服务器
  mcpStatus: () => ipcRenderer.invoke('finalcheck:mcp-status'),
  mcpSave: (servers) => ipcRenderer.invoke('finalcheck:mcp-save', servers),
  mcpRestart: (name) => ipcRenderer.invoke('finalcheck:mcp-restart', name),
  // 0.33.0 持久权限规则
  permissionRulesGet: () => ipcRenderer.invoke('finalcheck:permission-rules-get'),
  permissionRulesSave: (rules) => ipcRenderer.invoke('finalcheck:permission-rules-save', rules),
  permissionRulesTest: (req) => ipcRenderer.invoke('finalcheck:permission-rules-test', req),
  permissionRulesAdd: (kind, rule) => ipcRenderer.invoke('finalcheck:permission-rules-add', kind, rule),
  // 0.33.1 Hooks 设置页
  hooksGet: () => ipcRenderer.invoke('finalcheck:hooks-get'),
  projectFiles: (sessionId, query) => ipcRenderer.invoke('finalcheck:project-files', sessionId, query),
  projectBrowse: (sessionId, query) => ipcRenderer.invoke('finalcheck:project-browse', sessionId, query),
  hooksSave: (cfg) => ipcRenderer.invoke('finalcheck:hooks-save', cfg),
  hooksTest: (req) => ipcRenderer.invoke('finalcheck:hooks-test', req),
  // 0.33.0 文件检查点回退
  checkpointPlan: (sessionId, keepUserTurns) => ipcRenderer.invoke('finalcheck:checkpoint-plan', sessionId, keepUserTurns),
  checkpointRestore: (sessionId, keepUserTurns) => ipcRenderer.invoke('finalcheck:checkpoint-restore', sessionId, keepUserTurns),
  onMcpChanged: (cb) => { const h = () => cb(); ipcRenderer.on('finalcheck:mcp-changed', h); return () => ipcRenderer.removeListener('finalcheck:mcp-changed', h); },
  setConfig: (cfg) => ipcRenderer.invoke('finalcheck:set-config', cfg),
  // 0.31.0 浏览器会话（无痕 / 持久）：清空持久数据 + 读当前策略 + 首次使用提示事件
  browserClearData: () => ipcRenderer.invoke('finalcheck:browser-clear-data'),
  browserSessionInfo: () => ipcRenderer.invoke('finalcheck:browser-session-info'),
  onBrowserFirstUse: (cb) => { const h = (_e, p) => cb(p); ipcRenderer.on('finalcheck:browser-first-use', h); return () => ipcRenderer.removeListener('finalcheck:browser-first-use', h); },
  // 0.32.0 右栏内嵌浏览器：rect 上报（WebContentsView 不跟随窗口缩放）+ 显隐 + 多标签 + 用户自己输网址
  railRect: (rect, sessionId) => ipcRenderer.invoke('finalcheck:rail-rect', rect, sessionId),
  railVisible: (visible, sessionId) => ipcRenderer.invoke('finalcheck:rail-visible', visible === true, sessionId),
  // 0.37.1：全屏遮罩（大图 / 重命名 / 确认框）打开时把原生浏览器藏起来——原生视图盖在渲染层上面，DOM 遮罩挡不住它
  browserOverlay: (open) => ipcRenderer.invoke('finalcheck:browser-overlay', open === true),
  browserPanelSession: (sessionId) => ipcRenderer.invoke('finalcheck:browser-panel-session', sessionId),
  browserPanelClose: (sessionId, release) => ipcRenderer.invoke('finalcheck:browser-panel-close', sessionId, release),
  browserTabs: (sessionId) => ipcRenderer.invoke('finalcheck:browser-tabs', sessionId),
  browserPick: (sessionId) => ipcRenderer.invoke('finalcheck:browser-pick', sessionId),
  browserTabOpen: (url, sessionId) => ipcRenderer.invoke('finalcheck:browser-tab-open', url, sessionId),
  browserTabOpenOrFocus: (url, sessionId) => ipcRenderer.invoke('finalcheck:browser-tab-open-or-focus', url, sessionId),
  browserTabSwitch: (id, sessionId) => ipcRenderer.invoke('finalcheck:browser-tab-switch', id, sessionId),
  browserTabClose: (id, sessionId) => ipcRenderer.invoke('finalcheck:browser-tab-close', id, sessionId),
  browserTabReload: (id, sessionId, opts) => ipcRenderer.invoke('finalcheck:browser-tab-reload', id, sessionId, opts),
  browserTabNav: (id, dir, sessionId) => ipcRenderer.invoke('finalcheck:browser-tab-nav', id, dir, sessionId),
  browserGoto: (url, id, sessionId) => ipcRenderer.invoke('finalcheck:browser-goto', url, id, sessionId),
  browserOpenExternal: (url) => ipcRenderer.invoke('finalcheck:browser-open-external', url),
  browserTabFocus: (sessionId) => ipcRenderer.invoke('finalcheck:browser-tab-focus', sessionId),
  onBrowserTabsChanged: (cb) => { const h = (_e, sessionId) => cb(sessionId); ipcRenderer.on('finalcheck:browser-tabs-changed', h); return () => ipcRenderer.removeListener('finalcheck:browser-tabs-changed', h); },
  // AI 或用户打开网页时主进程推一次 → 右栏自动跳到浏览器 tab
  onBrowserRailOpen: (cb) => { const h = (_e, p) => cb(p); ipcRenderer.on('finalcheck:browser-rail-open', h); return () => ipcRenderer.removeListener('finalcheck:browser-rail-open', h); },
  testProvider: (p) => ipcRenderer.invoke('finalcheck:test-provider', p),
  // 0.41.1：渲染层异常上报（ErrorBoundary / 全局 error）→ 主进程 main.log
  rendererError: (payload) => ipcRenderer.invoke('finalcheck:renderer-error', payload),
  // 0.32.5：自检模式标记（主进程在 FINALCHECK_UI_SELFCHECK=1 时注入 __FC_SELFCHECK__）。
  // 渲染层据此打开「右栏更新轨迹」这类零成本排障（生产环境恒关）。
  uiSelfcheck: () => { try { return String(process.env.FINALCHECK_UI_SELFCHECK || '') === '1'; } catch { return false; } },
  // 自动更新（仅安装版生效；开发模式主进程返回友好错误）
  getVersion: () => ipcRenderer.invoke('finalcheck:update:version'),
  // 更新详情：读随包 CHANGELOG.md，返回 { version, entries, raw }
  changelogGet: () => ipcRenderer.invoke('finalcheck:update:changelog'),
  updateCheck: () => ipcRenderer.invoke('finalcheck:update:check'),
  updateDownload: () => ipcRenderer.invoke('finalcheck:update:download'),
  updateInstall: () => ipcRenderer.invoke('finalcheck:update:install'),
  onUpdateEvent: (cb) => { const h = (_e, ev) => cb(ev); ipcRenderer.on('finalcheck:update-event', h); return () => ipcRenderer.removeListener('finalcheck:update-event', h); }
});
