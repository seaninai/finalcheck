# FinalCheck 客户端开发手记

> 这不是 API 文档，而是一份「为什么长成这样」的决策记录 + 踩坑档案。
> 读者是后来接手桌面端的人：你可以照着这里的设计理由继续做，也可以看到我们为哪些错误付过学费。
> 范围：Electron 主进程、React 渲染层、右栏、打包/更新、手机远控。验收引擎的规则见 [ACCEPTANCE.md](ACCEPTANCE.md)，实现边界见 [RELIABILITY.md](RELIABILITY.md)。

---

## 0. 一句话架构

**引擎是一个可嵌入的库，桌面端只是它的一个宿主。**

```
┌──────────────────── renderer（React 18）────────────────────┐
│ 聊天 / 工具时间线 / 右栏（产物·浏览器·子代理）/ 设置 / 斜杠菜单 │
└──────────────────────────▲──────────────────────────────────┘
                           │ preload（contextBridge，最小面）
┌──────────────────────────┴──── desktop main（Electron 33）───┐
│ IPC handlers / backend / 浏览器宿主 / 托盘 / 更新 / 打包缝     │
└──────────────────────────▲──────────────────────────────────┘
                           │ engineUrl：运行时从仓库根（安装包里是 resources 下的源码副本）加载
┌──────────────────────────┴───────────────────────────────────┐
│ Agent 运行时（desktop/src/main/*.mjs）：回合循环 agent-service、│
│ 工具 agent-tools、权限、压缩 compact/context、浏览器、子代理     │
├───────────────────────────────────────────────────────────────┤
│ 验收引擎（仓库根 src/）：audit / checks / dynamic / playbooks    │
└───────────────────────────────────────────────────────────────┘
```

> 注意：Agent 回合循环和工具**不在**仓库根 `src/`，而在 `desktop/src/main/`；它们同样经 `engineUrl` 在运行时加载，所以「不在 bundle 里」对它们同样成立。

同一套后端还被另外几个宿主复用：**无头测试台**（`scripts/sim/client.mjs`）、**命令行 agent**（`bin/fc-agent.mjs`，对齐 `claude -p`，走同一个 `backend.mjs`）、**MCP 服务**（`bin/finalcheck-mcp.js`）、**验收 CLI**（`bin/finalcheck.js`）。手机远控在本仓库里（`desktop/src/main/mobile/`），是桌面端的一个出口，不是另一个宿主。这条边界是客户端最重要的设计决定，后面很多坑也都来自「越过这条边界」。

---

## 1. 三层与宿主

### 1.1 为什么引擎不在 Electron bundle 里

`desktop/src/main/index.mjs` 里所有引擎模块都通过：

```js
const engineUrl = (rel) => pathToFileURL(path.join(REPO_ROOT, rel)).href;
const { runAgentTurn } = await import(engineUrl('desktop/src/main/agent-service.mjs'));
const { runAudit } = await import(engineUrl('src/audit.mjs'));
```

**不是**静态 `import`。

原因有三条，按重要性排序：

1. **同一份代码要被多个宿主用**。桌面端、sim 测试台、命令行 agent、MCP 服务不应该各自维护一份 Agent 循环。
2. **electron-vite 会摇树**。静态 import 的模块如果只被运行时逻辑使用，构建器会把「看起来没用」的副作用删掉。真机上踩过两次：CU 的金色遮罩在 0.29.2–0.29.5 的安装包里从未显示；截图通道的 `setSnapshotRenderer` 在 0.38.0 安装包里被摇成空函数（详见 §3.1）。
3. **开发时改引擎不用重建主进程**。`engineUrl` 直接指向源码文件，桌面端重启即生效；渲染层仍然需要 `electron-vite build`。

**代价**：同一个文件可能同时存在两个模块实例——bundle 里内联的一份、运行时加载的一份。模块级 `let` 状态互不相通。这不是理论问题：0.38.0 的安装包里，主进程给 bundled 的 `capture.mjs` 设置了截图渲染目标，而 `agent-tools` 加载的 src 副本仍然读到 `null`，于是视频/PDF 截图永远报「截图通道未初始化」。

**规则**：

- 主进程不要静态 import 引擎模块；用 `engineUrl`。
- 如果某个模块必须跨实例共享状态，把状态挂到 `globalThis` 的 `Symbol.for(...)` 上（`capture.mjs` 已这么做），不要指望模块级变量。
- 构建后必须验证「函数体还在」：`grep` 打包产物里的关键函数，而不是只看它被 import 了。
- **跑 A/B 基线要用旧 tag 的独立 worktree**：开发机上正在跑的桌面端也是经 `engineUrl` 读活的源码，你一边改 `desktop/src/main` 一边跑「旧版」基准，旧版其实已经吃到了新代码（0.36.x 踩过，整轮基线作废重跑）。worktree 里用目录联接借 `node_modules`，删 worktree 前先 `rmdir` 掉联接（见 §3.5）。

### 1.2 为什么有 `createBackend`

`desktop/src/main/backend.mjs` 只做「不依赖 Electron 的接线」：项目/会话目录切换、SessionStart hook、会话归属、启动收尾扫描，以及会话/agent/系统统计这些 IPC。

它接受一个 `ipcMain` 和一个 `getWin`。测试台给的是**假 ipcMain**（只收集 handler）和**假窗口**（`webContents.send` 收集事件），然后像渲染层一样调用 handler。

为什么值得这层抽象：

- 以前「桌面端一条链、测试台另一条链」，测试全绿但真人一用就崩。现在测试台走的就是用户走的那条链。
- 手机插件和 CLI 直接复用同一个 backend，不需要复制 IPC 逻辑。
- 出问题时可以在无窗口环境复现，不用起 Electron。

**代价**：凡是需要 Electron 的能力（弹窗、剪贴板、托盘、原生浏览器视图）都不能放进 backend，只能留在 `index.mjs` 或专门的 IPC 模块里。

### 1.3 渲染层只读 props，状态在 App

`App.jsx` 持有会话、消息、输入框、右栏、队列等全部状态；`Composer`、`ArtifactPanel`、`BrowserPane` 等只读 props、调回调。

为什么：

- 右栏、输入框、消息流需要看到同一份状态（例如「AI 打开网页 → 右栏切到浏览器 tab」），分散到各组件会立刻出现两份真相。
- 0.34.6 的打字卡顿就是反例：输入状态在 App，每次按键触发全量渲染，派生数组又是 O(N) 重算。修法是 `React.memo` + latest-ref + `useMemo`，把按键成本从 19.7ms 降到 2.5ms 且与消息数无关。

**代价**：App 很大。拆组件时优先拆「纯展示」，不要把状态拆出去；跨组件通信先想清楚谁拥有它。

---

## 2. 关键设计：做法、理由、代价

### 2.1 会话存储：每个项目一个 SQLite

生产默认：`<项目>/.finalcheck/finalcheck.db`，WAL 模式，参数绑定。旧的 JSON 会话只在首次打开项目时**只读导入**，永不删除/覆盖。

为什么：

- 数据跟着项目走：换电脑、拷项目目录，会话和审计记录一起走。
- 一个项目一个库，天然隔离；手机端按项目逐个查也不会串。
- SQLite 支持增量写：工具调用开始就落 `running`，进程被杀也能看到做到哪。
- 参数绑定避免 SQL 注入；`better-sqlite3` 是同步 API，IPC handler 里简单可靠。

**代价**：

- 取证时要同时拷 `.db`、`-wal`、`-shm`。只拷 `.db` 会读到旧快照（真机上吃过这个亏）。
- WAL 下并发读写要小心；不要用另一个进程长时间持有写锁。
- 旧 JSON 兼容层要一直保留，不能 assume 所有用户都已迁移。

### 2.2 回合循环与工具调度

一次模型回复可以带多个 `tool_calls`。调度规则：

1. **只读工具并行**：`read_file`、`grep_code`、`glob_files`、`list_dir`、`web_fetch`、`web_search`、`view_image`、`capture_screenshot` 等，连续出现时合成一批，限流并发。
2. **写文件工具并行但同文件串行**：`edit_file` / `write_file` 按 target 分组；不同文件并发，同一文件后来的等前面完成（否则各自 read→改→write 会互相覆盖）。
3. **其余串行**：需要审批、会改外部状态、自动化类工具，严格按顺序。

为什么不是「全并行」：

- 同一文件的读改写必须有序。
- 自动化工具（浏览器、桌面）有会话状态，乱序会互相打架。
- 并行会改变工具结果的顺序，模型可能依赖顺序推理；只对明确的只读/独立写开放。

**代价**：分组逻辑不直观，测试要锁住「同 target 串行」和「不同 target 并行」。0.38.0 的 `parallel-write` 分支就是为此写的。

### 2.3 上下文与压缩：一次性事件，不是滚动摘要

平时**全量保留、只追加**；达到阈值时做一次压缩：

- 生成九段式摘要（目标/约束/已完成/关键决策/文件与改动/错误与修复/待办/用户偏好/未覆盖），落库成一条 `[历史摘要]` 消息。
- 摘要之后重读最近改过的 5 个文件（按 mtime），把「现场」放回上下文。
- 压缩后不改写历史原文，只在发送时用摘要替换更早的部分。
- 超大会话改用有界转写（上限 10 万 token），避免把整段历史塞进一个超过窗口的请求。

为什么不是滚动摘要（每轮摘要+折叠）：

- 滚动摘要会不断改写前缀，**前缀缓存全废**，每轮都按全价重算。
- 每轮都摘要会让模型丢失原始措辞；「只留摘要」的三种典型错误是编数字、凭记忆改代码死循环、原话被转述。
- 一次性压缩是事件，不是常态；正常对话不需要动上下文。

**代价**：

- 压缩请求本身要调模型，可能失败（供应商额度/Key/窗口）。错误要人话化，并且要跟**当前会话的供应商**走，不能用全局默认（0.37.4 的真 bug）。
- 压缩不能在同一回合重复触发（0.34.5 的 `turnStartCompacted` 旗标）。
- 压缩后必须重读现场；摘要再准也是复述。

### 2.4 工具系统：Schema、校验、修复、权限、审计

每个工具是：JSON Schema（给模型看）+ JS 校验层（拒绝坏参数）+ 权限闸（能不能做）+ 审计/证据账本（做过什么）。

几个不显然的决定：

- **参数非法先尝试修复再拒绝**。流式 `tool_calls` 会把并行调用粘成一条，导致 `ARGS_INVALID_JSON`；能修的修，修不了才拒绝，并在结果里写清位置和前后文。
- **未知工具要给出可用清单和相近名字**。只说「Unknown tool」会让模型在同一个回合里连试三次；0.37.6 的真机案例就是自动回合里 `run_command` 被拒三次，最后写「我做不到」。
- **工具结果过长不整块喂模型**：头 12000 + 尾 4000 进上下文，全文落盘给 spill 路径；当轮和下一轮用同一份 inline 文本，避免前缀缓存断裂。
- **图片单独走多模态消息**：base64 不进 JSON 正文；最多 4 张一次，旧的图片消息只保留最近几条。

**代价**：工具层是最大的复杂度来源。每加一个工具，要考虑 schema、权限、审计、并行分类、错误文案、i18n、测试。

### 2.5 权限：ask / full + 持久规则 + 路径策略

默认 `ask`：读类工具通常放行，写/执行/跨目录要审批；用户可以选「本次允许」「本会话总是允许」。`full` 也不是无条件：灾难命令、真 Edge、桌面操作仍然有闸。

为什么不做更细的六档权限：

- 用户要的是「别烦我」和「别乱来」两件事；档位太多会让审批文案变成选择题。
- 真正的安全边界在**路径策略**和**命令语义**，不在档位名字。读权限不能顺带放开写（0.34.0 修过这个漏洞）。
- 持久规则按「目录/主机/程序家族」记，同目录问一次就够；敏感路径不退到父目录。

**代价**：`full` 下仍要维护「灾难命令」名单；手机端要单独 deny 一批会操作电脑的 IPC（剪贴板图片、资源管理器、浏览器窗口等）。

### 2.6 右栏：产物 / 浏览器 / 子代理，一条 tab 条

右栏是用户看 AI 干活的地方。三类内容共存：

- 产物预览：图片、HTML、视频、PDF/PPT/Word（转 PDF 分页）、文本/Markdown。
- 内嵌浏览器：每个会话独立的 `WebContentsView` 宿主，标签、cookie、登录态都按会话隔离。
- 子代理会话：一个步骤一个 tab。

为什么按会话隔离浏览器宿主：

- 用户可能同时开多个项目/会话，A 会话的登录态不能串到 B。
- 切会话时旧会话的产物/浏览器/子代理 tab 必须收起，切回才恢复（用户明确要求过的纪律）。

**代价**：`WebContentsView` 是原生层，永远画在渲染层上面。所有全屏遮罩（图片大图、重命名、确认框、恢复文件、点评冻结）都必须通知宿主把浏览器藏起来，否则会被盖住。0.37.1 的「大图和网页同时出现」、0.38.2 的「点评框选被网页盖住」都是这个原因。

### 2.7 浏览器：BU / 真 Edge / CU，三条腿

- **BU（内嵌浏览器）**：0.32 起是挂在主窗口上的 `WebContentsView`（`browser-view-host.mjs`），显示在右栏里，按会话独立 cookie 罐，可登录、可后台并行（不碰鼠标）。AI 的 `browser_*` 工具走这条。0.31 以前是 `offscreen:true` + `show:false` 的隐藏窗口——页面加载了但从不上屏，用户只看到「No content under offscreen mode」白框，AI 还让他扫一个看不见的二维码；这是换成 `WebContentsView` 的直接原因。
- **真 Edge**：需要用户真实浏览器环境（插件、企业登录）时用；会启动可见窗口。
- **CU（桌面操作）**：需要点原生应用（微信、资源管理器）时用。Windows 全局输入，不能和用户同时操作鼠标。

为什么不全用 Playwright：内嵌浏览器要跟着右栏布局走、要能登录、要能在后台跑；Playwright 的独立浏览器窗口无法嵌入，也会和用户的 Edge 抢会话。为什么不全用 CU：CU 会抢鼠标，网页活应该走 BU。

**代价**：三套能力边界不同，提示词和工具描述必须写清楚「什么时候用哪条」，否则模型会用错。

**0.40 起 BU 要「像人一样用」**（设计要点，细节见 3.7）：

- **一本账**：AI 操作的标签和用户正看着的标签必须是同一个。每个浏览器动作前 `syncWithUser()` 对账：AI 还没开过 → 接管用户正看着的标签；用户中途切了标签 → 跟过去；AI 自己切的（`markSeen()`）不算用户切的。
- **新标签跟过去**：点击前记下已有标签，点完出现「由 AI 这个标签打开」的新标签（`openerId`）就切过去，并把新页面前 3000 字正文附在点击结果里；之后拿旧页面的 ref 点，自动切回 ref 所属的标签（`rememberRefTab` / `routeRefToTab`）。
- **像人的动作集**：点击 / 输入 / 悬停（`browser_hover`）/ 滚轮（`browser_scroll`）/ 按键（`browser_press`）/ 后退 / 标签 / 读全文（`browser_read_text`），全部走 CDP 的真实输入事件（`isTrusted=true`）。`browser_evaluate` 只用来读和算。
- **给人看的鼠标**：页面里一个 `fc-ai-cursor` 元素（closed shadow root、`pointer-events:none`、挂在 `<html>` 下，不进快照和正文），每个动作移过去并显示 `action_summary`；截图前自动藏起来。
- **不动真实键鼠**：网页一律走 BU；run_command 里的键鼠脚本即使有桌面授权，前台是 FinalCheck 自己时也拒绝（见 3.7）。
- **加载有上限**：导航不等「全部资源加载完」——服务器回了页面后最多再等 8 秒，完全无响应 30 秒停止并说明。
- **身份要一致，不要更「新」**：内核就是 Chromium 130，只能把「Electron」换成「Edge 130」，不能冒充更新的版本（网站一测新 API 就穿帮）。但同一个页面里所有地方——主页面、跨站 iframe、worker——都必须说同一套话（UA、Client Hints 品牌、语言）。0.40.4 起用 CDP 自动附着给每个子 frame / worker 在启动前下同一份覆盖（见 3.7）。

**伪装 vs 不伪装：风控查的是「前后一致」，不是「是不是 Electron」**

对照：ZCode 的内置浏览器同样是 Electron 的网页视图，**完全不伪装**（UA 明写 `ZCode/4.x … Chrome/152 … Electron/44`），却能过 x.com 的 Cloudflare 验证；FC 0.40.3 及以前伪装成 Edge，反而过不了。

| | 内核 | 自称 | 主页面与验证框是否一致 | Cloudflare |
|---|---|---|---|---|
| ZCode | Chromium 152（Electron 44） | Electron（不伪装） | 一致 | 过 |
| FC ≤ 0.40.3 | Chromium 130（Electron 33） | 主页面 Edge 130，验证框露出 Electron 33 | **自相矛盾** | 循环 |
| FC 0.40.4 | Chromium 130（Electron 33） | 处处 Edge 130 | 一致 | 过（用户实测） |

结论：

- **半吊子伪装比不伪装更糟**。风控能接受「一个老实的 Chromium 程序」，接受不了「同一页面里两套说法」。要伪装就得覆盖到每一个执行环境（主页面、跨站 iframe、worker、请求头），漏一处就是最强的机器人信号。
- **为什么 FC 仍然保留伪装**：0.33.5 的用户反馈——同一台电脑、同一个网络，Edge 能登 Reddit，FC 内置浏览器被 reCAPTCHA 卡住；当时的信号是 UA 里的「Electron/33 FinalCheck」、品牌里没有 Microsoft Edge、`navigator.plugins` 为空。伪装修的是这一类「按特征判断不是正常浏览器」的站。
- **伪装修不了的**：Google 登录页专门拦嵌入式浏览器，靠的不只是 UA；这类站用「真 Edge 模式」（独立配置的真 Edge 窗口）。
- **内核新旧本身也是信号**：ZCode 能不伪装就过，一半是因为内核新。FC 只能如实报「Edge 130」（报更新的版本会被新 API 检测戳穿），所以真正的长期解法是**升级 Electron 内核**，升级后伪装成新版 Edge 也更像。这是单独一轮大升级（跨 11 个大版本：better-sqlite3 重编译、WebContentsView / debugger / 截图接口变化、安装包与自动更新重验），尚未做。

### 2.8 自动回合：按来源分权（0.40.5 起唤醒 = 正常回合）

定时唤醒、后台任务完成通知触发的回合，是「没人看着」的回合。0.40.5 之前默认只给只读工具集（下面是那段历史，现行规则见本节末尾）；写文件、删改、联网命令要审批，而审批没人点。

为什么后来放开只读命令：真机上视频渲染完了，AI 在唤醒回合里连发三次 `run_command` 都拿到「未知工具」，最后写「我做不到 ffprobe 校验」。修法是：

- 白名单加 `view_image` / `present_artifact` / `run_command`（只读语义）。
- 只读命令按**参数形态**校验（不是按命令前缀）：`cd 目录 && ffprobe …`、`ls | wc -l`、`2>/dev/null` 要放行；`ls & 程序`、`-o粘连`、`node --version -r 脚本` 要拒绝。
- 只读命令不再弹审批（以前会弹一条没人看的授权条，120 秒后自动拒绝——这就是「我做不到」的直接原因）。

**代价**：只读白名单是安全敏感代码，每个参数都要想「它能不能写文件/联网/执行别的程序」。0.37.6 的第一版白名单两头都错，0.37.7 才改成逐参数 `safeArgv`。

**0.40.5 改成按来源分权**。真机：用户让 AI「每隔 30–60 分钟去 X 账号互动」，AI 用 `schedule_wakeup` 设了闹钟，到点醒来却说「本回合没有浏览器工具」——唤醒回合只有只读白名单，连下一次 `schedule_wakeup` 都没有，周期任务第一轮就断。矛盾在于：系统允许模型设一个它到点根本做不了的闹钟。

想清楚的一点：**唤醒的授权来自用户当初设它的那句话**，不需要到点再授权一次。闹钟响了就该像用户本人发了一条「到点了，做 XX」——同样的工具、上下文、权限模式。所以现在：

| 来源 | 回合能力 | 理由 |
|---|---|---|
| 定时唤醒（`wakeup`）、后台任务事件 / `[ALERT]`（`background`） | 与正常回合相同：全工具、MCP、权限模式、allow 规则、沙箱、hooks、askUser | 是用户或本会话自己设的，授权在设的时候已经给了 |
| 同上，但 `computer_*` | **不给** | 到点时用户可能正在用电脑 / 打游戏，桌面操控会抢真实键鼠；`browser_*` 不动真实鼠标，照常给 |
| 监听器（`listener`） | 仍只读 | 递进来的是外人写的 issue / 网页正文，给全工具 = 让陌生人指挥电脑 |
| 持久任务 `long` / 无人值守 | 不变 | 不在这次范围 |

权限确认的处理：平时会自动放行的照样放行，平时会弹确认的照样弹，但多两件事——弹出时任务栏提醒（`onPrompt`）；没人点、按超时拒绝时（`onTimeout`）记下来，回合末尾写「有 N 步在等你确认：XX，没做」。**只在超时时记**：第一版在弹出时就记，用户点了允许也被写成「没做」。

关于「主动能力」：模型本身永远是被动的，只在被调用时运行。所谓主动 agent = 外面三件套：① 触发器（定时 / 事件 / 报警）；② 持久目标与进度（醒来知道做到哪、哪些别重复）；③ 无人值守时的授权边界。FC 前两样早就有，卡在第三样——0.40.5 前为了安全把它砍成只读，等于闹钟响了把手绑上。

### 2.9 打包与更新

- `electron-builder --win nsis`，产物 `fc-${version}.exe`（0.35.4 起）。
- 打包前必须 `electron-vite build`；主进程 bundle、渲染层 bundle、手机网页 `out/mobile` 三份都要新。
- `gitbash-full` 是 gitignore 的大目录（数百 MB、近万文件），worktree 里打包只警告不报错，会产出 120MB 的残包。**体积是唯一可靠信号**：完整包约 224MB，残包约 121MB。
- 自动更新只认 GitHub Release 的 `latest.yml`；官网的 `latest.yml` 是 SPA 的 HTML，不能给 electron-updater 用。
- 发版前核对：`latest.yml` 里的文件名/大小/sha512 与磁盘一致；`ProductVersion` 正确；包内源码/符号存在。

**代价**：`extraResources` 只拷目录，不保证 `package.json` 跟着走。0.1.8 的干净安装必炸，就是因为引擎被当 CommonJS 加载；三层测试都在仓库里，所以全绿。

### 2.10 手机远控：反向 SSH + nginx，不装 Node

架构：桌面端 `ssh -R 127.0.0.1:7788` 到服务器；服务器 nginx 把 `https://<域名>:8443/fc-mobile/` 反代到 `127.0.0.1:7788`；手机只访问服务器。

为什么：

- 电脑不用开入站端口、不用公网 IP、不用内网穿透。
- 服务器不需要 Node/Docker，只要 SSH + nginx；一台 1C1G 足够。
- 隧道断了会自动重连；`ServerAliveInterval` + `ExitOnForwardFailure` 是必须的，否则 ssh 会「假装连着」。

**代价**：

- 手机地址/配对码依赖服务器和证书；换服务器要重新配对。
- 服务器在国内时，80/443 绑域名通常要备案；用 8443 这类非标端口可以绕开，但安全组要放行。
- 手机端要 deny 会操作电脑的 IPC（剪贴板图片、资源管理器、浏览器窗口）。

---

## 3. 踩坑档案

每条：现象 → 根因 → 修法 → 防回归。只写已经复现/修过的。

### 3.1 打包/运行时

| 现象 | 根因 | 修法 | 防回归 |
|---|---|---|---|
| 干净安装启动即崩（0.1.8） | `extraResources` 只拷 `desktop/src`，没拷 `package.json`；ESM 被当 CommonJS | 显式补 `package.json` | 「拷到仓库外启动」的安装形态冒烟 |
| 安装包 121MB，功能缺失（0.34.8） | worktree 里 `gitbash-full` 被 gitignore，electron-builder 只警告 | 从 `win-unpacked` 还原；打包前检查目录 | `[残包]` 硬校验 + 体积断言 |
| CU 金色遮罩从未显示（0.29.2–0.29.5） | 静态 import 被摇树 | 运行时 `engineUrl` 动态加载 | 打包产物 grep 关键函数 |
| 视频/PDF 截图永远「未初始化」（0.38.0） | bundled 与 src 两份 `capture.mjs`，状态各存各的；内联赋值还被摇空 | 状态挂 `globalThis[Symbol.for]`，并导出 getter 给测试 | 两份模块实例共享状态的单元测试 + 打包版探针 |
| 自动更新静默失效 | `latest.yml` 没传/文件名不匹配 | 发版清单硬核对 | 每次 Release 后 `gh release view` 核对 assets |

### 3.2 上下文/压缩

| 现象 | 根因 | 修法 | 防回归 |
|---|---|---|---|
| 聊天正常、`/compact` 报 402 | 压缩用全局默认供应商，聊天用会话供应商 | 压缩改为跟会话 `modelConfig.providerId` 走 | 真跑 IPC handler 的回归测试；直连压测 Key |
| 同一回合压缩两次 | 回合开始压缩后重估 token，仍超阈值 | `turnStartCompacted` 旗标，atTurnStart 早退 | 会话回放期望锁住压缩次数 |
| 压缩后模型编数字/凭记忆改代码 | 只留摘要，原文和现场都没了 | 一次性摘要 + 重读最近 5 个文件 | 压缩后重读快照的测试 |
| 超大会话压缩请求被网关拒绝 | 整段历史 + 输出超过窗口 | 有界转写，上限 10 万 token | 前缀尺寸闸 + 回归 |

### 3.3 工具/回合

| 现象 | 根因 | 修法 | 防回归 |
|---|---|---|---|
| 自动回合连发三次「未知工具」 | 自动回合只给 5 个纯读工具 | 白名单加只读命令/看图/登记产物；未知工具给可用清单 | 真机探针 8/8 |
| 自动回合「我做不到」 | 只读命令弹审批，120s 自动拒绝 | 只读命令自动允许 | 同上 |
| 只读白名单误拒真实命令 | 按命令前缀白名单 | 逐参数 `safeArgv` 校验 | 误拒 + P0 绕过两头的测试 |
| 改 5 个文件要 5 个往返 | `edit_file` 一次只能改一处 | `edits[]` 批量、`replace_all`、跨文件并行 | 多文件基准 12→3 |
| 脚本绕开编辑工具 | `node -e` 读→改→写回 | 检测并改道到 `edit_file` | 脚本改文件探针 |
| 视频任务「疯狂看图」 | 逐帧抽图 + 隐藏窗口 20s/帧 + 无去重 | ffmpeg 直出（0.5s/帧）+ 同像素去重 + 每回合上限 | 真网关 A/B 132s→92s；探针 9/9 |
| 定时唤醒醒来说「本回合没有浏览器工具」，周期任务第一轮就断（0.40.5） | 只要 `job` 存在就 `restricted`，唤醒回合只剩只读白名单，连 `schedule_wakeup` 都没有 | 按 `job.kind` 分权：wakeup / background = 正常回合（不给 `computer_*`），listener 仍只读；确认超时写明「没做」 | `wakeup-full-tools.test.mjs` 6 项（改前 4 条红）；旧测试 `agent-resume` 断言「唤醒不能写文件」随之更新 |
| 某个对话永远「网关连接失败：HTTP 400」，新开对话正常（0.40.5，别人电脑上） | 历史是整段重发的，里面只要有一条网关不收的内容，这个对话就永久坏掉；而 FC 非 2xx 只记 `HTTP 400 Bad Request`，**丢掉了网关正文**，还附「检查 Base URL / 网络 / 代理」——方向是错的（400 是内容被拒，不是连不上） | 读网关正文（≤2000 字）显示真实原因，400/422 不再附网络清单；每次发请求前 `repairToolHistory`（缺结果补占位、孤立结果删掉）+ `sanitizeConvo`（控制字符、落单代理）；原因命中「上下文超长」压缩一次重发；所有截断改 `safeSlice` 不切半个 emoji | `gateway-400-sanitize` 21 项 + `gateway-400-review`；真实原因要等用户装上新版看界面——**修的是「看得见」，根因还没确认** |
| `read_file` 读 UTF-16 文件变成「每字夹一个空字符」的乱码（0.40.5） | 一律按 UTF-8 解码 | BOM 优先；无 BOM 按 NUL 的奇偶分布判 LE/BE（不能按 NUL 占比：纯中文 UTF-16 的 NUL 很少）；edit/write 按原编码（含 BOM）写回 | 实测 FF FE 文件改完仍是 FF FE、中文正确 |
| 修 UTF-16 时顺手把 GBK 文件变成「读不了也覆盖不了」（0.40.5 评审拦下） | 第一版把「不是合法 UTF-8」一律当二进制抛错；`write_file` 覆盖前要先读旧内容，读失败就整个拒绝 | 非 UTF-8 照旧解码返回，标 `encoding:'unknown'` 并提示可能乱码；`edit_file` 对 unknown 拒绝，`write_file` 允许整体重写；只有真二进制才拒 | GBK 字节（C4 E3 BA C3…）读 / 覆盖 / 编辑拒绝三条测试 |
| 4xx 降级把真实原因吞掉，评审又差点改成「有的网关整个用不了」（0.40.5） | 旧：任何 4xx 都先去掉 `stream_options` / `tool_choice` 重发，报错用的是第二次响应；第一版修复改成「正文提到字段名才降级」——可很多网关拒绝时正文是空的或只有 Bad Request | 4xx 先读正文并缓存（`Response.text()` 只能读一次）；命中上下文超长直接压缩，不做字段降级；其余照旧去字段重发一次，**重发成功才**永久关掉字段；仍失败时报第一次响应的原因 | 假网关：空正文 400 → 去字段 200 成功；两次都 400 → 报错含第一次的原因 |
| 并行 tool_calls 粘成一条（`run_commandrun_command` + 两段 JSON 首尾相接） | 有网关把多个并行调用的 `index` 都写成 0，旧实现只按 index 累加 | `mergeStreamingToolCall`：id 为权威键；同 index 上出现新 id 或已有 name 又来 name 就拆成新调用 | 用户 12 个项目回放：只出现在修复前的 4 天（38 次），之后 0 次 |

### 3.4 UI/右栏

| 现象 | 根因 | 修法 | 防回归 |
|---|---|---|---|
| 大图与内嵌网页同时出现 | `WebContentsView` 永远在渲染层上面 | 遮罩期间通知宿主隐藏，关掉再恢复 | 桌面位图 + 前台校验探针 |
| 浏览器验收卡住 2h13m | 页面刷新销毁上下文，`executeJavaScript` 永不 settle | 30s 硬超时 | `browser-evaluate` 探针 |
| 点图片没反应 + 巨卡 | 回调进依赖数组 → 自转；闭包旧 activeKey 抢焦点 | latest-ref + 依赖修正 | 渲染↔IPC 死循环回归 |
| 切会话输入框高度回弹/草稿丢 | 输入框只有一份全局状态 | 按会话存草稿；只在 onChange 重算高度 | 草稿/高度探针 |
| 打字 19.7ms/键 | App 级 input state 全量重渲染 + O(N) 派生 | `React.memo` + `useMemo` + latest-ref | 性能断言（2.5ms 且与消息数无关） |
| 右栏不跟会话走 | 标签状态全局 | 按 sessionId 隔离宿主；切会话收起 | 真人链路 20/20 |

### 3.5 开发/Windows

| 现象 | 根因 | 修法 | 防回归 |
|---|---|---|---|
| 删 worktree 把本体一起删 | junction 被递归 | 先摘 reparse point 再删 | 操作前 `dir /AL` 检查 |
| 改前端后一半生效一半不生效 | 主进程读 src、渲染层读 out | 改 renderer 必须 `electron-vite build` | 自检脚本按内容特征取 DOM |
| Edit 工具在 CRLF 文件里拼行 | `old_string` 跨行 + CRLF | 不以前导换行开头；替换后看 `git diff` 与行数 | 代码审查纪律 |
| 只拷 `.db` 读到旧会话 | WAL | 同时拷 `-wal`/`-shm` | 取证配方 |
| `node -e` 里写的正则 `\b` 变成退格符 | bash 引号 + JS 字符串双重转义 | 改动脚本写成文件再运行，不在 `node -e` 里拼正则 / 反引号 | 改完 `git diff` 看实际字节 |
| 提交被密钥扫描拦 | 测试夹具是故意写坏的漏洞样本 | 用户终端提交 / 经 codex 通道；不绕过扫描 | 发布清单 |

### 3.6 Agent 行为（回合在哪停、往哪走）

这类问题单测很难发现：代码没「错」，是模型在某个分叉上走偏了。每条都用真实会话回放或真模型 A/B 证明过。

| 现象 | 根因 | 修法 | 证据 |
|---|---|---|---|
| 做到一半回一句「推送完成。现在去试装依赖：」就停了，要用户说「继续」 | ReAct 循环的唯一出口是「这次回复没有 tool_calls」；模型只是在播报下一步，循环却当它是最终答案 | `isExecutionProgressReply`：动手任务 + 回复只说下一步（冒号收尾 / 「现在…」/ 最后一句是计划句）且不含完成词、不是在问用户 → 注入一条系统提示继续，单回合最多 3 次 | 用户 12 个项目 464 个回合回放：用户手动说「继续」的 7 处，旧规则接住 2 → 5，0 误判（剩 2 处一处是真完成、一处是在问用户） |
| 「验收一下这个功能，有问题直接修」被路由去问 L1/L2/L3 档位、跑安全审计 | 意图判断把「验收」一律当安全审计 | 功能验收词命中且不含安全范围词 → 走开发轨（对照需求实测 + 补边界用例 + 修） | 真模型 10 次：绕去审计 5/10 → 0/10 |
| 改了网页交付前只截一张图，没点按钮，交互 bug 漏掉 | 提示词只要求「看一眼」；截图看不出点了没反应 | 开发轨规则：改了前端交互就用内置浏览器像用户一样点一遍、看控制台；自测本地页面直接 `mode:"oneshot"`，不先问用户 | 4 个埋 bug 页面 + 对照页，各 16 次：自己点过 9/16 → 16/16，对照页 4/4 未被改坏 |
| `browser_evaluate` 报「An object could not be cloned」，同一会话重试 20 多次 | 模型按 Playwright 习惯传 `() => {...}`，旧实现把函数本身当返回值；DOM 节点 / NodeList 也不可克隆 | 值是函数就调用；结果在页面里先序列化成 JSON 文本（DOM → 标签摘要、循环 → `[circular]`） | 真 Edge 0/6 → 6/6；Electron 里复现原报错 → 3/3 |
| 任务在跑时编辑一条旧消息（尤其带图），改后的内容被接到最后当新消息 | 「忙」分支直接排队，没走回退 | 编辑 + 回合在跑 → 先停、等回合真正落定，再按编辑走回退重发；没停下来就把内容留在输入框并提示 | 真 Electron 探针 0/3 → 5/5 |
| 长任务跑着跑着电脑睡眠，回合断在半路 | 没有阻止系统睡眠 | 有回合在跑时引用计数持有 `powerSaveBlocker('prevent-app-suspension')`（只防睡眠，不防关屏/锁屏） | 探针 0/3 → 5/5 |

**心得**：

- 「模型为什么停了」先分清是**机制**还是**模型**：机制上只有「没 tool_calls」这一个出口；模型只是恰好写了一句播报。所以修在机制侧（识别播报并续跑），而不是去「劝」模型别停。
- 这种启发式规则必须拿**用户真实会话**校准：先把用户项目的 `finalcheck.db` 只读拷出来（连同 `-wal`/`-shm`），回放每个回合的最终回复 + 下一条用户消息，统计「用户手动说继续」的命中和「本该停却续跑」的误判。只看自己编的样例，误判率是看不出来的。
- 同样的回放也能挖 bug：把所有工具调用的报错按「工具名 + 归一化后的错误」聚类，排在前面的往往是一个真实缺陷（`browser_evaluate` 那条就是这么找到的），也能顺手确认某个老问题已经不再出现。

### 3.7 内置浏览器 0.40 系列（用户真机 → 修复 → A/B）

全部来自用户真实会话（只读拷贝项目 `finalcheck.db` 连同 `-wal`/`-shm` 回放工具调用）。每条都有真模型 A/B 或真 Electron 探针。

| 版本 | 现象 | 根因 | 修法 | 证据 |
|---|---|---|---|---|
| 0.40.0 | 用户已在右栏登录、打开好学习通作业页，AI 还是自己拼网址 → 「无效的参数」→ 断定「没登录」让用户截图 | ① 快照里 href 一律截成 80 字且不标注，带 `enc` 校验的地址正好被截断；② AI 的工作标签和用户看的标签两本账；③ 只有快照，长题干看不全 | href 400 字内给全（更长的标「已截断，请点击打开」）；`syncWithUser` 对账；点开新标签自动跟过去；新增读全文 / 滚动 / 按键 / 后退 / 标签；提示词：用户说打开好了就读当前页、进下一页点入口不拼网址、报错页 ≠ 没登录 | 模拟学习通各 3 次：拼网址 9→0，「无效的参数」6→0，用时中位 109s→59s，工具 17→9 |
| 0.40.0 | 用户想看见 AI 在网页里点了哪 | 没有可视反馈 | 页面内 AI 鼠标（点击有波纹、带动作说明、截图前隐藏）；点开新标签后新页面上也出现「已打开「…」」 | 探针截图 + 单测（不挡点击、不进快照） |
| 0.40.1 | AI 写 `hid.py` / `humouse.py` 用 `SetCursorPos` / `mouse_event` 去点右栏里的闲鱼，抢走用户真实鼠标 | 注入闸只扫命令行和 `-File` 引用的脚本：`python humouse.py`（脚本直接跟在解释器后）和 `python -c "import hid"`（调用在 import 的本地模块里）都扫不到；授过桌面操作（为发微信）后脚本键鼠一律放行 | 扫描解释器直接跑的脚本和它 import 的同目录模块，按命令里的 `cd` 解析路径（git-bash 的 `/d/` 换成 `D:/`）；有授权但前台是 FinalCheck 自己时也拒绝，指路 `browser_*` | 单测：旧闸放行的两种写法都拒、普通脚本不误伤、发微信场景不受影响 |
| 0.40.1 | 闲鱼首页 `browser_type` 连续「引用已失效」，AI 退回 `browser_evaluate` 改 `input.value`（右栏看不到鼠标，网站也常不认） | 元素身份签名里含名字，搜索框的名字来自 placeholder，而 placeholder 每几秒轮播一次热搜词 | 名字只来自 placeholder 时不进身份 | 单测：placeholder 变了 ref 仍有效；按钮文字真变了仍判失效 |
| 0.40.1 | 排序「价格 ▾」点不了、悬停才出的菜单展不开，AI 用 evaluate 硬改 `display` | 挂了脚本的 `div`/`span` 不算可操作，快照里只是「- text」没有 ref；也没有悬停动作 | `cursor:pointer` 的最外层元素记为 `clickable` 给 ref；新增 `browser_hover`；ref 也接受 CSS 选择器；`browser_evaluate` 说明改成「只读和算，不点不填」 | 模拟闲鱼各 3 次：真实输入搜索 0/3→3/3，真实点排序 1/3→3/3，引用失效 6→0，evaluate 20→7，用时中位 69s→56s |
| 0.40.2 | 打开 x.com 卡在「Calling browser_navigate」19 分钟 | `loadURL` 要等页面所有资源加载完才返回，没有上限；直连连不上 / 某个资源永不返回就一直挂 | `raceLoad`：服务器回了页面（`did-navigate`）后最多再等 8 秒，然后 `stop()` 放弃挂住的资源；完全无响应 30 秒停止并告诉 AI「多半是网络连不上」 | 探针：旧版两种情况都卡死；新版 8.3s / 30s 返回 |
| 0.40.2 | 发出消息后会话还叫「New session」，点别的会话才刷新 | 第一条消息落盘时主进程已拿它当临时标题但没通知界面；AI 起名要等整轮回答（常十几分钟）跑完 | 落盘即推送临时标题，并行让 AI 起名，不等回答 | 探针（回答拖 15 秒）：旧版 15.7s 才有标题；新版 0.4s 临时名、0.6s AI 标题 |

| 0.40.3 | 打开 x.com 一直卡在 Cloudflare「正在进行安全验证」 | 两层叠加：① 用户当时的网络 + 德国机房节点极慢（每个请求首包 2.6–10 秒、带宽 100–340 KB/s），验证脚本十几个请求串起来超时；② 0.40.2 的「主体出来 8 秒后 `stop()`」可能把还没下完的验证脚本掐断 | 页面脚本还能跑就不 `stop()`，让验证 / 懒加载在后台继续；导航结果写明实际存储方式（AI 曾把长期保留说成无痕） | 对照：同网络下本机真 Edge 159 新配置也卡 50 秒 → 当时确实是网络；换网络后带宽 ×4 |
| 0.40.4 | 网络好了以后：真 Edge 能过，FC 内置浏览器点了勾选框仍「陷入循环」 | 验证框是跨站 iframe（`challenges.cloudflare.com`），站点隔离让它跑在独立进程，页面级 `Emulation.setUserAgentOverride` 管不到：主页面报 Edge 130，验证框里 `navigator.userAgent` 是「… Electron/33.4.11 …」、品牌只有 Chromium、`languages` 也不同 → 判成自动程序。另一个藏着的 bug：空白新标签上 Emulation 命令会挂住，旧代码先 await 它，2 秒超时抛错后后面的步骤全跳过（一直静默失败） | `Target.setAutoAttach({autoAttach, waitForDebuggerOnStart, flatten})`：每个子 frame 启动前停住 → 下 Emulation 覆盖 + 子会话再开自动附着；worker 下 `Network.setUserAgentOverride`；`finally` 里 `Runtime.runIfWaitingForDebugger` 放行。先开自动附着、再发页面覆盖（覆盖等不到不算失败）；`webContents.setUserAgent` 兜底 | `scripts/probe-cloudflare.mjs` 读验证框指纹：修前 Electron → 修后 Edge 且与主页面一致；单测 4 项（旧代码 4/4 失败）；**用户真机：点勾后「验证成功，正在等待 x.com 响应」** |

**这一轮的心得**：

- **「掌控力不强」往往是信息给少了，不是模型笨**。80 字截断的链接、看不见的用户标签、没有 ref 的 div——每一处都逼模型去「绕」（拼网址、evaluate、写脚本），绕的结果就是慢、错、抢鼠标。先查工具给了模型什么，再怀疑模型。
- **模型退回 `browser_evaluate` / 脚本，是工具失败的信号**。回放时按「同一回合里 `browser_type` 失败 → 紧接着 evaluate」这种模式找，能直接定位到是哪个工具在什么页面上失效。
- **判卷要看「是不是真实操作」，不只看答案对不对**。模拟站点记录事件的 `isTrusted`：用 evaluate 改 value / 派发 click 都是 false。0.40.0 在闲鱼场景 3/3 答对，但搜索 0/3 是真实输入——只看答案会以为没问题。
- **任何「等页面」都要有上限**：`loadURL`、`executeJavaScript` 在页面加载中都可能永不返回。外部网络（需要代理的站）是用户环境里的常态，不是边缘情况。
- **两个 FinalCheck 不能同时跑**（第二个起不来，CDP 报「没起来」）：基准和探针必须串行，后台跑着基准时别再起探针。
- **反爬 / 人机验证问题先做对照实验，再下结论**。同一网络下：① 本机真浏览器（新配置）能不能过；② 内置浏览器能不能过；③ 测代理的首包时间和带宽（`curl -w %{time_starttransfer} %{speed_download}`）。① 也过不了 → 网络；① 过、② 不过 → 内置浏览器的指纹。这次两个原因先后都出现过：网络差的时候指纹问题被盖住了，网络一好才暴露。
- **「伪装」要查到每一个执行环境**：主页面看着对，不代表 iframe / worker 也对。查法：远程调试端口的 `/json/list` 里找 `type: iframe` 的目标，分别连上去读 `navigator.userAgent / userAgentData / languages`，和主页面逐项比。
- **静默吞掉的超时会藏 bug**：`catch { return false }` 让「空白标签上 Emulation 挂住」藏了好几个版本——主页面的覆盖后来自己生效了，看起来一切正常。关键步骤失败至少要能在探针里看到。
- **人机验证的勾选框不由 AI 点**：测试只能做到「指纹一致、验证框出来」，最后一步必须用户自己点。所以这类修复要让用户装上安装包实测后再发布。
- **让 FC 修 FC，评审要看 diff，不能只看它的总结**（0.40.5）：FC 的报告写着「21 项测试、改前改后都实跑」，但它亲手造了一个 GBK 回归、一个「两头都拒」的 UTF-16 死路、一个会让部分网关整个不可用的降级条件，还把「半个字符」说成根因——那是它自己造数据测出来的。评审时要：① 拿真实编码的文件 / 空正文的网关去试边界；② 区分「修好了」和「能看见了」；③ 两个会话不要同时改同一个工作区的同一个文件。
- **改了既有行为，旧测试会如实变红，那是好事**：`agent-resume` 断言「唤醒回合不能写文件」，0.40.5 故意改了这条，就更新断言并写明版本，不要为了全绿去绕。另外 `npm test` 会把「整个测试文件崩了」也算一项，文档里的测试数要取全绿那次。
- **CI 还跑 lint**：0.40.5 推上去后 CI 红在 FC 写的测试里一个没用到的变量。发版前本地跑 `npm run lint`。用 sed 修这种东西时注意同一文件里可能有好几处相同写法，只改报错那一行。
- **发版命令别跨行串**：`fetch && commit` 失败后，下一行的 `push && tag` 照样执行，会把标签打在旧提交上。提交一次调用、核对 `git log -1`、再单独推送和打标签。

---

## 4. 怎么验证：测试全绿不等于真人能用

### 4.1 五层验证

1. **单元测试**（`node --test`）：纯函数、解析、策略、状态迁移。
2. **sim 测试台**（`scripts/sim/client.mjs`）：假 ipcMain + 假窗口，走真实 backend/IPC；可配假网关或真网关。
3. **真机探针**（`scripts/probe-*.mjs`）：真 Electron、真鼠标/键盘、真文件、真剪贴板、真 WebContentsView；用 CDP 驱动，必要时用桌面位图（原生层 CDP 拍不到）。
4. **真网关 A/B**：同一提示词、同一项目，改前/改后各跑，比往返/工具数/墙钟/通过率。没有对比数据就不算优化。
   - 判卷要和被测模型隔离：例如 `scripts/bench-verify.mjs --suite=frontend` 在页面里埋 bug，交付后用 Playwright 驱动真 Edge 点击做**隐藏验收**，模型看不到判卷脚本；同时放一个「对照页」确认新规则没把正常页面改坏。
   - 判断「回合结束」要连续多次空闲才算：渲染层的忙碌占位会闪一下，单次空闲就判结束会把一次正常任务记成漏检（实测踩过，改成连续 3 次空闲）。
   - 样本量：单轮每边 8 次太少，至少两轮；结论里如实写打平的指标，不要只挑赢的。
5. **安装形态冒烟**：打包后的 exe 在仓库外启动；探针传 `--exe` 再跑一遍。

### 4.2 「测试全绿但真人一用就崩」的六类成因

这是项目里被反复验证过的最重要的问题：

1. 造的数据：夹具太理想，真实文件有 CRLF、空格、编码、超大。
2. 单件对、组装错：每个模块单测过，串起来少一个接线。
3. 只在累积时出现：跑 3 轮没事，跑 30 轮才 OOM/超时/状态腐化。
4. 功能对、体验不对：能用，但慢、闪、抢焦点、看不出在干什么。
5. 交付链路：仓库里全绿，安装包里缺文件/被摇树/路径不对。
6. 模型掷骰子：同一提示词，模型这次选 A 下次选 B；单次通过不算稳。

对策：真实数据当样本；每个真人 bug 都变成回归测试；断言「多少/多大/多慢」而不只是「有没有」；装完再验；关键行为跑多次。

### 4.3 归因纪律

- 证据等级：代码行号 > 官方原文 > 本机实测 > 明说没有。不要用「感觉」补证据。
- 用户说「是不是你改坏的」时，先查历史（`git log -S`、旧 tag 的 diff），不要先辩解。
- 归因错了要当场撤回，并在文档/记忆里改正；不要留「曾经说过」的错误结论。
- 性能优化先做基线，再做改动，再跑同一基准；没有对比数据的「更快」不算数。

### 4.4 真机探针的坑（Electron/CDP）

- **ESM 主进程里 top-level `await app.whenReady()` 会死锁**（模块求值等 ready、ready 等模块求值）。用 `app.on('ready', ...)`。
- 探针没有常驻主窗口时，隐藏窗口销毁会触发 `window-all-closed` 直接退出，后续截图假失败 `ERR_FAILED(-2)`。加 `app.on('window-all-closed', () => {})`。
- `WebContentsView` 的画面不在主窗口的 CDP 里；要连它自己的 target（`/json/list` 按 URL 找），或者用桌面位图。
- `browserGoto(url, null, sid)` 走 openTab 分支，**不会**发 `browser-rail-open`；要传 `undefined` 才走 navigate 分支。
- 页面刷新后 `executeJavaScript` 可能永不返回；所有页面脚本都要有超时。
- **空白的 webContents 上 `Emulation.*` 命令会一直挂着**，直到渲染进程起来（加载了第一个页面）；`Target.*` 命令在浏览器进程处理，立即返回。新建标签时先发 `Target.*`，Emulation 不要阻塞后续步骤。
- **页面级 CDP 覆盖不管跨站 iframe**（站点隔离 → 独立进程 → 独立 CDP 目标）。要覆盖必须 `Target.setAutoAttach` + `flatten`，用 `sendCommand(method, params, sessionId)` 发给子会话。

---

### 4.5 给使用者：怎么让内置浏览器好用

这些是这一轮从用户真机里总结出来、用户自己需要知道的：

- **自己打开好页面再交给 AI**：在右栏登录、点到要看的页面，然后说「打开好了，你看」。AI 会直接接管你正看着的标签，不会重新开。中途你在右栏切了标签，它也会跟过去。
- **金色鼠标就是 AI 在操作**：右栏网页里那个金色箭头每一步都会移过去并写着在做什么。如果看到它长时间不动、AI 却在跑 `browser_evaluate`，说明它在直接改网页——这种情况可以提醒它「用点击 / 输入操作」。
- **不要为网页任务给桌面操作授权**：网页任务不需要动真实鼠标键盘。桌面授权（`computer_*`）只给微信这类原生应用。0.40.1 起 AI 即使有授权也不能用脚本去点 FinalCheck 自己。
- **想录演示视频**：让 AI 照常用浏览器工具操作，录屏右栏就能拍到金色鼠标；不需要、也不应该让它动真实鼠标。
- **需要代理才能打开的网站**（x.com、Google 等）：电脑上的代理要开着。打不开时 0.40.2 起 30 秒内会报「网络连不上这个站」，而不是一直卡住。
- **Cloudflare「正在进行安全验证」**：出现「请验证您是真人」勾选框就自己点一下（AI 不会替你点）。一直转圈不出勾选框，多半是代理太慢——每个请求首包要好几秒时验证会超时，换个延迟低的节点。点了勾还「陷入循环」，在 0.40.4 之前是内置浏览器的问题，更新即可。登录用「长期保留」标签，验证一次后就不用再过。
- **看自己装的是哪一版**：设置页或安装目录 `resources/app/package.json` 的 `version`。修复只有更新后才生效（例如 0.40.1 的修复，停在 0.40.0 就用不上）。
- **遇到怪事最有用的材料**：截图 + 会话名 + 大概时间。项目目录下 `.finalcheck/finalcheck.db` 里有完整的工具调用记录，能精确还原 AI 每一步做了什么、哪一步失败。

---

### 4.6 实时 CU 与 0.45.x 真机踩坑档案（Windows 桌面操控 + 巨石重构）

这一批全是 0.45.0–0.45.2 真机跑微信、计算器、画图以及全库拆巨石时实打实踩出来的坑，以后动 CU 或大重构前先对照：

1. **Electron `desktopCapturer.getSources()` 不能拿来当持续实时流源（单次冷耗时 ~1,013 ms）**
   - 现象：第一版实时帧环拿 `desktopCapturer.getSources()` 在后台循环抓屏，单次耗 968–1,013 ms，超过 450 ms 新鲜度阈值且和前台抢 WGC，导致缓存命中率 `0/10`、耗时反而从 1.07s 涨到 1.50s。
   - 根因：`getSources()` 在 Windows 上每次都会冷启并销毁 WGC 会话；此外缩略图若再对屏幕 DC 调一次 `StretchBlt`，会多吃一次 ~45 ms 显存回读。
   - 解法：独立常驻 Windows GDI `StretchBlt` 宿主（`win-fast-capture.mjs`，~45–60 ms/帧，与键鼠输入进程隔离）；缩略图直接从内存位图缩放；前台窗口截图也走 1:1 原生分辨率高速路径（~40 ms 替代 1.5–2s WGC）；并用 `grabQueue` 串行化后台流与前台单窗抓取，避免并发冲突回退慢路径。
2. **静态画面跳过入环时，忘了刷新「已核验时间戳」导致假过期 miss**
   - 现象：`ChangeGate` 发现画面没变、跳过 `ring.push` 后，`ring.newest().tMs` 仍停留在几百毫秒前，超过 `maxFrameAgeMs` 被误判过期而回退冷截图。
   - 解法：跳过入环时更新 `newest.verifiedAt = tMs`；新鲜度与动作后防旧帧闸门均以 `Math.max(entry.tMs, entry.verifiedAt)` 为准。
3. **只快了截图不算提速：「传呼机式循环」才是 E2E 真正的大头**
   - 现象：截图压到 70 ms 后，如果 `computer_action` 仍默认不附带操作后画面，模型每点一下还要再等一轮 ~10 秒 LLM 往返去补调 `computer_screenshot`；而且旧 `screenShots: 2` 配额还会把 `observe: true` 误杀。
   - 解法：实时帧流运行期间，动作后自动 `waitForSettled` 并把落定新帧 + 顶层 `screenshot_id` + 变化区域坐标直接带回，内部回传帧免计截屏配额。真机 E2E 从「90.7 秒卡死失败」提升到「28.9 秒一次通关」。
4. **E2E 测试盲区：目标窗已在前台 → 漏掉「从 FinalCheck 切后台微信」三连坑**
   - 教训：第一轮 E2E 脚本开跑前把目标窗先 `focus()` 到了前台，于是完全没测到用户真实起点（FinalCheck 占着前台，要去切后台微信）。后来补了跨进程真机 E2E（`scripts/e2e-cu-bg-handoff.mjs`）才锁死下面三个真坑：
     - **窗口截图丢了 `hwnd`**：`captureWindowFrame` 没把被拍窗口的 `targetHwnd` 透传到工具返回体，模型被迫跑 `powershell Get-Process` 查句柄。
     - **跨进程 Windows 前台锁**：`performFocus` 走的 `GuardedFocus` 只有裸 `SetForegroundWindow`，同进程测试窗能过、**真跨进程（`FinalCheck.exe` → `Weixin.exe`）必被 Windows 拒绝**。复检目标窗口身份一致后走 `ShowWindow(SW_RESTORE) + AttachThreadInput + SetForegroundWindow` 交接路径即解决。
     - **离开 FinalCheck 还要给 FinalCheck 授权 + 中文名不匹配**：前台是 FinalCheck 自身（`pid === process.pid`）时不该再索要 FinalCheck 授权；用户点同意中文「微信」时，新版微信进程名是 `Weixin`，`AccessLedger` 精确比对必失败，必须做中英文别名与 `.exe` 归一。
5. **AI 按 `Esc` 关弹窗，却把自己杀停了（全局 `Escape` 热键冲突）**
   - 现象：操作微信误点截图剪刀图标弹出截图浮层，AI 调 `computer_action key("Escape")` 想关掉浮层，结果被主进程 `globalShortcut.register('Escape')` 截胡并触发 `cuStop()`（`cu-stopped`），微信根本没收到 `Esc`。
   - 解法：AI 发送 `Escape` 前经 `onEscapeSuspend(true)` 短暂 `unregister('Escape')`，发送完成后在主进程 `index.mjs` 延时 80 ms 再重新注册（延时放在 `index.mjs` 而非 `dispatchAction`，保持动作派发函数无固定 sleep）。
6. **过度严格的 CU 门禁导致日常对话频频报错（0.45.2 用户拍板全部放开）**
   - 现象：用户说「再试一次」被 `cu-intent` 1 ms 拒掉；开计算器弹 `ApplicationFrameHost` 授权框；正常补截屏被 `screenShots: 2` / `regions: 2` 1 ms 拒掉。
   - 决策：桌面端（`process.versions.electron`）默认开启免授权模式（`unrestrictedMode`），关闭应用弹窗、层级限制、关键词意图拦截与截屏次数配额（仅保留后台/定时唤醒不抢键鼠、用户按 ESC 秒停）；纯 Node 单元策略测试仍走严格模式保留回归覆盖。
7. **全库巨石文件「保壳拆核」的静态契约陷阱**
   - 现象：全库 9 个 1,500+ 行文件拆到 1,500 行以下时，大量 `tests/*.test.mjs` 会用 `readFileSync` 对主壳源码做正则匹配（例如 `App.jsx` 的 `persistTheme` / `filter((it) => !it?.bgAuto)`、`ipc-agent.mjs` / `browser-use.mjs` 的契约锚点）。
   - 规则：拆子模块前先 `grep` 全库 `tests/` 对目标文件的静态断言；把真实活跃回调留在主壳、绝不改原有测试绕过；拆完用脚本校对主壳导出符号 100% 零增减（本次 9 文件 258/258 完全一致）。
8. **窗口坐标系跳变 + Python PIL 量坐标死循环 + 连招禁 drag（0.45.3 真机画图 19 分钟 → 85 秒）**
   - 现象：真机画图会话（`finalcheck.db`）耗时 1,155.7 s、调用 136 次工具，其中 47 次是模型拿到 `finalcheck-shots/desktop-*.jpg` 后写 Python PIL/numpy/scipy 裁图画网格量坐标、22 次 `view_image` 撞 24 张上限、23 次因动作后自动回传切回 `obs:screen (1560×878)` 破坏 `fast-window (1683×1032)` 坐标系而被迫重拍窗，加上 `computer_sequence` 禁 `drag` 导致画图必须逐笔往返。
   - 根治：① `cu-tools.mjs` 的 `buildObserveArgs` 记住最近截图的 `window + hwnd + grid` 上下文，动作后自动回传严格保持 `fast-window`（叠加 `frameBridge.waitForSettleOnly()` 落定等待）；② `win-fast-capture.mjs` 内置 C# GDI 原生 `DrawCoordGrid`（`<5ms` 叠加坐标标尺，且不污染 ChangeGate 干净缓冲）；③ `cu-sequence.mjs` 放开 `drag` 并提上限至 12 步；④ `desktop-bypass.mjs` 直接拦截对 `finalcheck-shots` 桌面截图的脚本分析，引导走 `computer_screenshot(grid:true)`。真机 MS Paint E2E 验证：136 次 → 3 次调用、0 次 Python 脚本、0 次坐标系跳变、19 分钟 → 84.7 秒（提速 13.6×）。
9. **多步工具调用速度飙升的核心：同回合 `reasoning_content` 回传 + 前缀缓存保活 + 思考强度全链路透传（0.45.5–0.45.10）**
   - 以前慢的根因：即使上下文编排与一次性压缩已经很干净，此前在**同一用户回合的多步工具调用循环**（思考 → 调工具 → 拿结果 → 继续思考）里，发下一轮请求前把上一步 `assistant` 的 `reasoning_content` 丢掉了。对 DeepSeek 等推理模型来说，丢掉同回合思考草稿会同时带来两个代价：① 模型拿到工具结果后「失忆重推」，每一步重新推导思路、拉长思考 token 并容易多调冗余工具；② 发往网关的 token 序列与模型刚生成的推理前缀断开，削弱 KV Cache 连续命中。
   - 关键改造（commit `1020bbb`、`f9859d4`、`aef6a09`、`0634ddf`）：
     - **同回合回传、跨回合剥离**：`agent-service.mjs` 在当前回合工具循环中把 `reasoning` 挂回 `assistantMsg.reasoning_content`；而跨用户回合时由 `withoutMessageSource()` 自动剥离旧回合的 `reasoning_content`（既保住当前回合连贯推理与 KV Cache，又不让历史思考草稿膨胀后续上下文）。
     - **严格第三方网关无感降级**：`agent-convo-safety.mjs` 新增 `hasReasoningContent` / `stripReasoningContent` / `isReasoningContentRejectReason`；若遇到不认该字段的网关返回 400/422，自动剥离并原地重试，且优先于关闭 `stream_options`，避免误伤用量与缓存统计。
     - **多协议缓存命中统一口径**：`agent/turn-helpers.mjs` 统一提取 DeepSeek `prompt_cache_hit_tokens`、OpenAI `prompt_tokens_details.cached_tokens` 与 Anthropic `cache_read_input_tokens`，并确保 `sanitizeConvo` 同步清洗 `reasoning_content` 非法字符。
     - **思考强度全链路透传**：`effortParam(liveConfig.reasoningEffort)` 在主循环、`finalize-turn.mjs` 与 `turn-compaction.mjs` 全部透传（如选 `Low` 档可立竿见影压缩每步思考长度）。
     - **真实整轮平均 `tok/s` 度量（0.45.10）**：`agent-service.mjs` 从每次 `fetch` 发起记录 `requestStartAt`，`agent-stream.mjs` + `token-speed.mjs` 按整回合累计 `总输出 tokens ÷ 总模型耗时`（不含工具执行时间），彻底消除中转网关攒包导致的瞬时虚高，同时 `token-speed` 事件旁路更新底栏不触发 `MessageList` 重渲染。
   - 铁律（防以后回退）：① 同回合工具循环内**绝不要**把 `assistantMsg.reasoning_content` 删掉；② 跨回合持久化/发送前**必须**剥离历史 `reasoning_content`；③ 内部自愈清洗（如 `sanitizeConvo`）只能走 `internal: true` 静默日志，保持前缀字节不变、不破坏缓存。

## 5. 设计取舍一览

| 问题 | 选择 | 没选 | 理由 |
|---|---|---|---|
| 引擎放哪 | 仓库根 `src/`，运行时加载 | 打进 Electron bundle | 四个宿主复用；避免摇树；开发快 |
| 桌面接线 | `createBackend` + 假 ipcMain | 只在 Electron 里测 | 测试台走用户同一条链 |
| 会话存储 | 每项目 SQLite/WAL | 全局一个大库 / JSON | 数据跟项目走；隔离；增量写 |
| 上下文 | 一次性压缩 + 重读现场 | 滚动摘要 | 前缀缓存；不丢原话 |
| 工具并行 | 只读并行、写文件跨文件并行 | 全并行 | 同文件有序；自动化有状态 |
| 权限 | ask/full + 持久规则 + 路径策略 | 六档细粒度 | 用户要「别烦我 + 别乱来」；边界在路径/命令语义 |
| 浏览器 | BU 为主，真 Edge/CU 兜底 | 只用 Playwright / 只用 CU | 可嵌入、可登录、可后台；不抢鼠标 |
| 手机远控 | 反向 SSH + nginx | 公网端口 / 内网穿透 | 不开入站；服务器不装 Node |
| 发版 | GitHub Release + latest.yml | 官网自建更新源 | electron-updater 只认 latest.yml |

---

## 6. 给后来者的十条规则

1. **先分清边界**：引擎 / 主进程 / 渲染层。越过边界的 import 和状态共享，迟早变成灵异 bug。
2. **需要跨实例共享的状态，挂 `globalThis[Symbol.for(...)]`**；模块级变量在打包版里可能有两份。
3. **打包后要验证**：关键函数体、关键资源、安装包体积、`ProductVersion`、`latest.yml`。
4. **上下文压缩是事件，不是常态**；压缩后必须重读现场。
5. **工具结果先想「多大」**：长结果分段/落盘，图片走多模态消息，避免一次把几十 MB 塞进请求。
6. **权限闸按语义，不按名字**：读不能顺带写；只读命令要逐参数校验。
7. **原生层永远在 DOM 上面**：任何全屏遮罩/框选，都要通知宿主隐藏原生视图。
8. **优化必须带对比数据**：同一任务、同一网关、改前/改后；没有数据就别说「更快」。
9. **测试全绿只是起点**：真实文件、真实安装包、真实网关、跑多次。
10. **归因错了就撤回**：文档和记忆都要改；错误结论比没有结论更贵。

---

## 附：关键文件地图

| 位置 | 职责 |
|---|---|
| `desktop/src/main/agent-service.mjs` | Agent 回合循环（ReAct）、流式解析、进度话兜底、提示词 |
| `desktop/src/main/agent-tools.mjs` | 工具实现、并行分组、审批 |
| `desktop/src/main/desktop-intent.mjs` | 回合意图判断（动手 / 验收 / 安全审计 / 只问）与「只报下一步」检测 |
| `desktop/src/main/compact.mjs` / `context.mjs` | 一次性压缩、重读现场、上下文视图 |
| `desktop/src/main/mobile/` | 手机远控：隧道、配对、精简会话 |
| `src/audit.mjs` / `src/checks/` | 验收引擎：静态检查、规则、报告 |
| `desktop/src/main/backend.mjs` | 不依赖 Electron 的 IPC 接线 |
| `desktop/src/main/index.mjs` | Electron 入口：窗口、托盘、协议、生命周期 |
| `desktop/src/main/ipc/` | 会话 / agent / 工作区 / 移动端 IPC |
| `desktop/src/main/browser-view-host.mjs` | `WebContentsView` 宿主：按会话隔离、bounds、可见性、遮罩 |
| `desktop/src/main/capture.mjs` | AI 的眼睛：截图、视频帧、共享状态 |
| `desktop/src/main/computer-use.mjs` / `win-fast-capture.mjs` / `cu-frame-ring.mjs` / `cu-frame-bridge.mjs` | 桌面操控：Windows 持久化 60ms 抓帧流、环形帧缓冲、变化门控、动作后自动落定回传与跨进程切窗 |
| `desktop/src/renderer/App.jsx` | 渲染层状态中心 |
| `desktop/src/renderer/chat/` | 消息流 / 右栏 / 产物 / 浏览器面板 / 点评 |
| `desktop/src/renderer/components/Composer.jsx` | 输入框、附件、排队、点评 chip |
| `scripts/sim/client.mjs` | 无头测试台（假 ipcMain/窗口） |
| `scripts/probe-*.mjs` | 真机探针 |
| `scripts/bench-*.mjs` | 真网关基准 |
