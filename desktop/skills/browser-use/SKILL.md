---
name: browser-use
name_cn: 网页操作
description: Use when 操作网页：打开页面/点击/填表/读控制台/需要真实登录态。用户点名 /browser-use 或要求 AI 打开网址做验证/抓取/自动化时加载；桌面软件改用 /computer-use。
description_en: Automate web pages with the browser_* tools. It uses FinalCheck's built-in browser with long-term sign-in by default (cookies on disk; never ask which browser). Navigate returns a structural snapshot with refs; act only on the latest refs; pass observe:true to verify after clicks; check browser_console when a page misbehaves; use mode:real only when the user explicitly asks for their own Edge.
---

# 网页操作（browser-use）

用 `browser_navigate` / `browser_snapshot` / `browser_click` / `browser_type` 等工具操作网页。核心循环：**navigate 拿快照 → 用最新 ref 动作 → observe 验证 → 出问题查 console**。优先依赖**结构快照**（角色/名称/ref），像素截图只留给「需要看排版/给用户看」的场合。

## 默认：内置浏览器 + 长期保留登录（0.38.4 起）

| 模式 | 宿主 | 存储 | 什么时候用 |
|---|---|---|---|
| ① 内置浏览器·长期保留（**默认**） | FinalCheck 内置浏览器（右栏可见） | `persist:fc-browser-use` 写磁盘 | 默认；需要登录一次的站 |
| ② 内置浏览器·无痕 | 同一个内置浏览器 | 内存，关窗即丢 | 用户要求不写盘 / 共享电脑 |
| ③ CDP 接真 Edge | 用户真实 Edge（隔离 profile） | 独立 profile 落盘 | 用户**明确要求**用他自己的真实登录态 |

**不要问用户「用哪个浏览器」。** 默认就是内置浏览器 + 长期保留：Cookie 与登录态写在本机磁盘，
重启 FinalCheck 后仍在；需要登录 / 扫码时，用户在右栏浏览器里登录一次，之后一直有效。

规则：
- 用户明确说「不写盘 / 无痕」→ 传 `mode:"oneshot"`；设置页也可以把默认改成一次性。
- 外部网站要登录时：打开页面 → 截一张图让用户看到当前状态 → 请用户在右侧浏览器里自己登录 → **结束本轮**等用户回来说，不要循环截图轮询；扫码是用户自己的动作，不要代劳。
- 只有用户明确要求「用我自己的 Edge / 真实登录态」时才走模式③；不要主动推荐、不要默认接。
- 若用户明确要求用桌面操控（CU）操作他正在用的日常 Edge 窗口，则直接走桌面操控，不要强行弹出浏览器选择。

### 模式③（真 Edge）仅在用户明确指定时直连

默认走内置浏览器；仅当用户明确指定要接自己的 Edge 时才直接连真 Edge，不再额外弹卡二次确认；若用户明确要求用桌面操控（CU）操作他正在用的日常 Edge 窗口，则直接走桌面操控，不要强行弹出浏览器选择。

**模式③必须显式操作**（它跨进程、会用到用户真实登录态，不能默认开）：

1. `browser_connect_real(platforms: ["github"])` —— 连接或启动隔离 Edge（CDP **9224**，独立 profile）。
   首次启动窗口会出现在**前台**（方便用户扫码登录），这是刻意设计；之后所有 CDP 操作都**不抢前台**。
2. 让用户在那个 Edge 里把目标站登录好（**扫码是他自己的动作，不要代劳**）；用 `browser_login_state(platform)` 检查：
   `signed-in`（页面有已登录标识）/ `signed-out`（有登录墙）/ `unknown`（两类证据都缺或同时出现）/ `unavailable`（CDP 不通）。
3. 之后所有 `browser_*` 工具自动走真 Edge（ref 前缀是 `r1`、`r2`…；内置浏览器的 ref 前缀是 `e…-…`）。
   要显式指定跑哪边，`browser_navigate` 传 `mode: "real"`。
4. **绝不要用 `computer_*` 操作这个 Edge 窗口**（0.31.1 硬拦）：CDP 已经能截图和点击且不抢前台；
   用 CU 只会抢用户的键鼠。工具层会按「前台 pid 是不是我们自己启动的 Edge」直接拒绝并叫你改路。
5. 收尾用 `browser_disconnect_real()` —— **它只断开 CDP，不杀 Edge**，登录态留给下次。
   只有用户明确要求关闭浏览器时才传 `close_browser: true`。

**为什么不能拿真 Edge 当默认**：它会操作用户自己登录着的账号（点赞、发帖、改资料都是真实后果），而且窗口可见。
默认用模式①；需要登录就在内置浏览器里登录一次，登录态会长期保留。

## 标准循环（严格按顺序）

1. **打开页面**：`browser_navigate(url)`。默认同时返回页面结构快照和每个可操作元素的 `ref`——先读这个快照，不要凭空猜元素。默认模式（①）登录一次后长期有效（Cookie 写盘）；无痕模式（②）关掉即清空。不要为了登录默认去接真 Edge。
2. **用最新 ref 动作**：点击用 `browser_click(ref)`，输入用 `browser_type(ref, text)`。ref 必须来自**最近一次**快照——页面变过就先 `browser_snapshot` 刷新（可用 `query` 关键词缩小范围找元素）。
3. **验证变化**：预计点击会跳转/翻页/弹层时传 `observe: true`，同一次调用里拿点击后的新快照；或动作后自己再 `browser_snapshot`。输入完成后提交前建议快照确认填对了字段。
4. **页面不对先查 console**：元素找不到、点击没反应、白屏时调 `browser_console` 读最近 50 条控制台错误——JS 报错多半在这里。
5. **收尾**：临时验证完调 `browser_close` 关窗（模式①②）；模式③用 `browser_disconnect_real`，不要 `browser_close`。

## 像人一样用网页（0.40）

用户反馈「我都打开好了，他非要全部自己弄」。纪律：

- **用户说页面已经在右栏打开好了 → 不要 navigate**。直接 `browser_read_text`（读正文）或 `browser_snapshot`（找控件）——工具会自动接管用户正看着的那个标签；用户中途在右栏切了标签，下一次动作也会跟过去（结果里的 `followed` 字段会说明）。
- **进下一页用 `browser_click` 点入口，不拼网址**。真实站点（学习通、教务、后台）的链接常带 `enc` 之类的校验参数，自己拼 / 从截图抄 / 少一个参数就是「无效的参数」。点了会开新标签的（`window.open` / `target=_blank`），工具会自动切到新标签（结果里有 `newTab`）。
- **看完回列表用 `browser_back`**，不要手写列表页地址。
- **读内容用 `browser_read_text`**：快照每段文字只给前 300 字，长题干、文章、表格请用它（分页：`offset` / `nextOffset`）。
- **滚动 / 按键**：`browser_scroll`（真实滚轮，懒加载、滚动区都能滚；传 ref 滚到某元素）、`browser_press`（Enter 提交、Escape 关弹窗、方向键选下拉项）。
- **悬停菜单用 `browser_hover`**：排序（价格从低到高）、筛选这类鼠标移上去才展开的菜单，先 hover 再用返回快照里的菜单项 ref 点。
- **点击 / 输入不要用 `browser_evaluate`**：它只用来读和算。用 JS 改 value、派发 click，用户看不到 AI 鼠标，网站也常常不认。ref 失效就重新 snapshot（0.40.1 起搜索框轮播提示词不再让 ref 失效）。
- **不动用户的真实鼠标键盘**：不要用 computer_* 或脚本（ctypes / pyautogui）点内置浏览器；要录演示视频，照常用 browser_* 操作、录屏右栏即可（前台是 FinalCheck 时，run_command 里的键鼠脚本会被直接拒绝）。
- **标签**：`browser_tabs` 看右栏有哪些标签、用户在看哪个、你在操作哪个；需要时 switch / close。
- **报错页别误判**：打开后是「无效的参数 / 没有权限 / 404」，先怀疑地址不完整，回上一页点进去；**不要据此断定用户没登录，也不要让用户截图**。
- 用户在右栏能看到一个金色鼠标：你每次点击、输入、滚动，它都会移到那里并显示这一步在做什么（`action_summary` 会作为标签显示，写清楚一点）。截图时鼠标会自动藏起来，不影响你判断页面。

## 边界与已知坑

- **ref 会失效，但有自动重绑**（模式①②）：页面重渲染（React/Vue 常态）会让旧 ref 持有的 DOM 节点死亡。引擎会按「角色/名称/属性/祖先上下文」身份签名在全文档找同一个控件：恰好 1 个匹配 → 自动重绑；0 个或 ≥2 个歧义匹配 → 拒绝执行（fail-closed）。被拒绝时重新 `browser_snapshot`，不要重放旧 ref。换页后旧 ref 全部作废。
- **真 Edge 的 ref 语义更严**（模式③）：`r1` 这类 ref 记录的是「tag + 可访问名 + 角色 + 同名序号」。动作前会复核「同签名元素总数是否仍与快照一致」——页面新增/删除了同名控件就拒绝（宁可失败也不点错）。失败时重新快照。
- **元素被拒的三种原因**：快照报「元素不可见 / 已禁用 / 引用已失效」时，对应处理：滚动到可见、等它启用、重新快照。不要对着同一个 ref 反复重试。
- **SPA 等待不用自己猜**：navigate 后引擎会自动等网络空闲 + 页面稳定（约 2 秒上限）再返回快照；确实很慢的页面给 `wait_ms` 加等。真 Edge 只等到 `load` 事件（不额外拖长），慢站给 `wait_ms`。
- **结构优先，像素其次**：判断「页面对不对」用 browser_snapshot；`browser_screenshot` 留给需要看视觉效果或给用户展示的时候。读数值/属性用 `browser_evaluate`（只读优先）。
- **同一回复内的失败熔断**：同一次回复里某个自动化工具失败后，后续同类调用会被自动跳过。先读错误与已执行结果，重新判断下一步。
- **只验证不破坏**：默认只做只读与可逆操作。**在真 Edge 里动作尤其要保守**——那是用户真实账号，提交订单、发帖、删数据、改资料一律先问用户。

## 隐私与数据（用户会问的问题）

- 默认（模式①）写 `userData/Partitions/fc-browser-use/`（`Network/Cookies` 等），登录一次长期有效。
- 模式②（无痕）不写磁盘：关掉浏览器（或 FC 退出）登录态就没了。共享电脑推荐这一档（设置页切换）。
- 设置页「清空浏览器数据」会先关窗、再 `clearStorageData()`（真正让登录态消失的那一步）、最后尽力删目录；Chromium 进程还占着文件时目录可能残留，但**登录态已经清掉**（重启后读不到 cookie）。
- 模式③的 profile 在 `userData/edge-profile/`，与用户日常 Edge 完全隔离；FC 只清自己这一份，不碰用户日常浏览器与其它程序的 profile。
- 端口纪律：FC 占 **9224**；datacrawler 用 9223。两者 profile 与端口都分开，互不干扰。

