// Agent 工具 schema 与子代理工具白名单过滤（从 ../agent-service.mjs 拆出，纯数据与组装函数）
import { PATH_JSON_HINT } from '../agent-arg-json.mjs';
import { GREP_CODE_SCHEMA, TODO_CC_RULES_TEXT, GLOB_FILES_SCHEMA, LIST_DIR_SCHEMA, WEB_FETCH_SCHEMA, WEB_SEARCH_SCHEMA } from '../agent-tools.mjs';
import { SUBAGENT_TOOL_NAMES } from '../swarm.mjs';

export { SUBAGENT_TOOL_NAMES };

export const CORE_TOOLS_SCHEMA_HEAD = [
  { type: 'function', function: { name: 'audit_project', description: '【结构化 JSON 体检数据】按选定档位检查项目，返回发现和证据（需要人话全文报告时用 get_report）。先确认检查范围。', parameters: { type: 'object', properties: { dir: { type: 'string', description: '项目绝对路径。' + PATH_JSON_HINT }, tier: { type: 'string', enum: ['L1', 'L2', 'L3'] }, sources: { type: 'object', description: '可选：输入面。不给默认 {code:true}；给了 url 才会尝试动态维度；dynamicAuth 只是授权声明，实测记录由 probe_target/stress_target 产生', properties: { code: { type: 'boolean', description: '有源码可读（默认 true）' }, url: { type: 'string', description: '可访问的目标地址（http/https 或 localhost）' }, dynamicAuth: { type: 'boolean', description: '用户已授权对该 url 做动态探测/压测' }, loadLimit: { type: 'object', description: '可选：压测上限 {seconds, connections}，默认 10s/10', properties: { seconds: { type: 'number' }, connections: { type: 'number' } } } } } }, required: ['dir'] } } },
  { type: 'function', function: { name: 'quality_gate', description: '按项目根 finalcheck.quality.json 跑质量命令闸（lint / typecheck / test / bench 与阈值），返回每条命令的 exit/耗时/是否超阈值/覆盖率；repeat 可重复跑 1–5 次查抖动；执行前需用户授权', parameters: { type: 'object', properties: { dir: { type: 'string', description: '项目绝对路径。' + PATH_JSON_HINT }, tier: { type: 'string', enum: ['L2', 'L3'] }, repeat: { type: 'number', description: '可选：每条命令重复执行次数 1–5（默认 1；>1 时返回 flaky/attempts）', minimum: 1, maximum: 5 } }, required: ['dir'] } } },
  { type: 'function', function: { name: 'download_gate', description: '对项目目录跑下载闸体检（安装脚本/投毒/外呼/README 注入）', parameters: { type: 'object', properties: { dir: { type: 'string', description: '项目绝对路径。' + PATH_JSON_HINT } }, required: ['dir'] } } },
  { type: 'function', function: { name: 'probe_target', description: '对目标应用做渗透探测（无认证访问复现/CORS 反射/安全头），并采样返回延迟百分位 p50/p95/min/max/firstByteMs。仅限用户确认的本机应用', parameters: { type: 'object', properties: { url: { type: 'string' }, requests: { type: 'number', description: '可选：延迟采样次数 3–20，默认 10', minimum: 3, maximum: 20 } }, required: ['url'] } } },
  { type: 'function', function: { name: 'stress_target', description: '对目标应用做压力测试（温和上限 60s/50 连接）。仅限用户确认的本机应用', parameters: { type: 'object', properties: { url: { type: 'string' }, duration: { type: 'number', default: 10 }, connections: { type: 'number', default: 10 } }, required: ['url'] } } },
  { type: 'function', function: { name: 'get_report', description: '【人话完整报告】跑体检并返回人话报告全文（有 profile 或传 sources 时是 11 维表：结论/证据等级/覆盖检查项；需要程序化逐项处理发现时用 audit_project）', parameters: { type: 'object', properties: { dir: { type: 'string', description: '项目绝对路径。' + PATH_JSON_HINT }, tier: { type: 'string', enum: ['L1', 'L2', 'L3'] }, sources: { type: 'object', description: '可选：输入面 {code,url,dynamicAuth,loadLimit}，同 audit_project' } }, required: ['dir'] } } },
  { type: 'function', function: { name: 'list_playbooks', description: '按类目和编号列出方法论库，涵盖静态验收与修复。需要查具体方法时把编号传给 read_playbook，目录可用类目以返回结果为准。', parameters: { type: 'object', properties: {} } } },
  { type: 'function', function: { name: 'read_playbook', description: '按类目读取技能入口或指定附属文件，用 offset 和 limit 续读。桌面版的 41-50 是修复技能。', parameters: { type: 'object', properties: { topic: { type: 'string', description: '类目编号或英文名，如 11 / ssrf / idor / jwt / wafbypass / vuln-report-generate' }, file: { type: 'string', description: '可选：该类目目录下的具体文件名（可先用 topic 读入口看 files 列表）' }, offset: { type: 'number', description: '可选：从第几个字符开始读，默认 0' }, limit: { type: 'number', description: '可选：本次最多读多少字符，默认 14000，上限 30000' } }, required: ['topic'] } } },
  { type: 'function', function: { name: 'read_file', description: '读取一个 UTF-8 文本文件，返回带行号的内容和分页信息。继续读用 offset。找文本出现的位置用 grep_code。', parameters: { type: 'object', properties: { path: { type: 'string', description: '文件绝对路径。' + PATH_JSON_HINT }, offset: { type: 'number', description: '可选：从第几个字符开始，默认 0' }, limit: { type: 'number', description: '可选：本次最多读多少字符，默认 20000，上限 40000' } }, required: ['path'] } } },
  { type: 'function', function: { name: 'edit_file', description: '精确修改文件。两种用法：①单处：path + old_string + new_string（old_string 默认必须唯一，同文本要全改时传 replace_all:true）②**批量：edits:[{path,old_string,new_string,replace_all?}] 一次改多个文件/多处**（全部校验通过才写盘，每文件有 diff 与写前快照）——**改 2 处以上就用 edits 批量模式，不要用 node -e / sed 改文件**。仅编辑已有文件前需先 read_file 看清原文（新建文件用 write_file）；返回 +N/-M 与 diff。需要用户审批', parameters: { type: 'object', properties: { path: { type: 'string', description: '文件绝对路径（单处模式）。' + PATH_JSON_HINT }, old_string: { type: 'string', description: '单处模式：要替换的原文本（含缩进，默认必须唯一）' }, new_string: { type: 'string', description: '单处模式：替换后的文本（可为空=删除）' }, replace_all: { type: 'boolean', description: '可选：true 时把文件里所有 old_string 全部替换' }, edits: { type: 'array', description: '批量模式：一次改多处/多文件。每项 {path, old_string, new_string, replace_all?}。任一处失败则全部不写。', items: { type: 'object', properties: { path: { type: 'string', description: '文件绝对路径' }, old_string: { type: 'string', description: '要替换的原文本' }, new_string: { type: 'string', description: '替换后的文本' }, replace_all: { type: 'boolean', description: '可选：全部替换' } }, required: ['path', 'old_string', 'new_string'] } } }, required: [] } } },
  { type: 'function', function: { name: 'write_file', description: '新建或整体覆盖文本文件（≤2MB），返回 +N/-M 与 diff。父目录必须已存在；需要用户审批', parameters: { type: 'object', properties: { path: { type: 'string', description: '文件绝对路径。' + PATH_JSON_HINT }, content: { type: 'string', description: '完整文件内容' } }, required: ['path', 'content'] } } },
  { type: 'function', function: { name: 'present_artifact', description: '把生成/修改好的 png / html / pdf / 视频（mp4/webm/mov）/ PPT·Word（pptx/docx，右侧一页一页展示）/ 文本文件登记为右侧可预览产物（用户点一下就在右侧打开）。生成了网页/图片/视频/幻灯片后调用它', parameters: { type: 'object', properties: { path: { type: 'string', description: '文件绝对路径。' + PATH_JSON_HINT }, title: { type: 'string', description: '可选：展示标题' } }, required: ['path'] } } },
  {
    type: 'function',
    function: {
      name: 'run_workflow',
      description: '多 agent 工作流：画一张流程图（nodes），每个节点默认是一个独立上下文的子代理。只有一条规则：depends_on 决定谁等谁——互不依赖的节点写 depends_on: [] 会同时跑；写了依赖就等上游跑完，上游结果自动附进它的 prompt。不要为了「看起来有顺序」串成链，也不要自己串行假装并行。'
        + '特殊节点用 type：fanout 按清单分身（over 写字符串数组，或写上游节点 id = 用它输出的清单；每项一个子代理，step.prompt 里用 ${as 的变量名}）；gate 程序闸（tool: audit_project / quality_gate / review_diff，不调模型）；verify 盲验复核（from: 要复核的节点）；report 交付报告（from）；aggregate 纯计算汇总（from, by）；loop 循环（body 是节点数组，until 结束条件，maxRounds 必填）；if 条件分支（when: {ref, test}，then / else 是节点数组）。分支和循环体内部按顺序执行。'
        + '每个节点 name 写职位名（4-10 字，如「SQL 注入审查员」「交付报告主编」），不许写「步骤 1」「分析」这种序号名或泛词。'
        + '例 1（几路并行再汇总）：[{id:"sql",name:"SQL 注入审查员",prompt:"只看 includes/ 的 SQL 拼接…",depends_on:[]},{id:"auth",name:"鉴权审查员",prompt:"…",depends_on:[]},{id:"sum",name:"交付报告主编",prompt:"汇总两路发现",depends_on:["sql","auth"]}]。'
        + '例 2（先侦察出清单，再每项派一个）：[{id:"list",name:"接口侦察员",prompt:"列出所有 API 路由，只输出 JSON 字符串数组",depends_on:[]},{id:"each",type:"fanout",name:"接口审查员",over:"list",as:"route",step:{prompt:"审查 ${route} 的鉴权与越权"}},{id:"rep",type:"report",from:["each"]}]',
      parameters: {
        type: 'object',
        properties: {
          goal: { type: 'string', description: '整个工作流要达成的总目标（一句话）' },
          nodes: {
            type: 'array',
            description: '流程图的节点（1-14 个普通节点；含 fanout 时总数可更多）',
            items: {
              type: 'object',
              properties: {
                id: { type: 'string', description: '节点 id（字母数字-_，唯一）' },
                type: { type: 'string', enum: ['agent', 'fanout', 'gate', 'verify', 'report', 'aggregate', 'loop', 'if'], description: '默认 agent（一个子代理）；其余见工具说明' },
                name: { type: 'string', description: '职位名（展示用，必填）：4-10 字，如「SQL 注入审查员」' },
                role: { type: 'string', description: '子代理角色，如「SQL 注入专家」' },
                prompt: { type: 'string', description: '交给子代理的具体任务；要自包含（输入、要产出什么），上游结果会自动附上' },
                depends_on: { type: 'array', items: { type: 'string' }, description: '要等哪些节点跑完（并拿到它们的结果）；不需要就写 [] = 立刻并行' },
                kind: { type: 'string', enum: ['recon', 'find', 'verify', 'arbitrate', 'report'], description: '可选：对抗验证协议角色（find 取证、verify/arbitrate 复核）' },
                blind: { type: 'boolean', description: '可选：verify/arbitrate 默认盲验（只给 claim 与证据指针）' },
                model: { type: 'string', description: '可选：本节点用的模型（必须在该供应商的模型列表里）' },
                providerId: { type: 'string', description: '可选：本节点用的供应商 id；复核建议换不同家族' },
                over: { description: 'fanout：字符串数组，或上游节点 id（用它输出的 JSON 字符串数组）', anyOf: [{ type: 'array', items: { type: 'string' } }, { type: 'string' }] },
                as: { type: 'string', description: 'fanout：当前项的变量名，step.prompt 里用 ${名}' },
                limit: { type: 'number', description: 'fanout：最多跑前几项（默认 20，上限 50）' },
                step: { type: 'object', description: 'fanout 每一项的子代理 {name?, role?, prompt}', properties: { name: { type: 'string' }, role: { type: 'string' }, prompt: { type: 'string' } }, required: ['prompt'] },
                tool: { type: 'string', enum: ['audit_project', 'quality_gate', 'review_diff'], description: 'gate：直接执行的程序工具（不调模型）' },
                args: { type: 'object', description: 'gate：工具参数（如 {dir, tier, base}）' },
                from: { description: 'verify / report / aggregate：上游节点（字符串或数组）', anyOf: [{ type: 'string' }, { type: 'array', items: { type: 'string' } }] },
                ask: { type: 'string', description: 'report：汇总要求' },
                by: { type: 'string', enum: ['severity', 'rule', 'file', 'status'], description: 'aggregate：聚合键' },
                top: { type: 'number', description: 'aggregate：返回前 N 组（1-20）' },
                when: { type: 'object', description: 'if：条件 {ref: 节点 id, test: {contains? | equals? | notEmpty?}}' },
                then: { type: 'array', items: { type: 'object' }, description: 'if：命中时执行的节点数组' },
                else: { type: 'array', items: { type: 'object' }, description: 'if：不命中时执行的节点数组' },
                body: { type: 'array', items: { type: 'object' }, description: 'loop：每轮执行的节点数组' },
                until: { type: 'object', description: 'loop：结束条件 {ref, test}' },
                maxRounds: { type: 'number', description: 'loop：最多几轮（1-20，必填）' }
              },
              required: ['id']
            }
          }
        },
        required: ['goal', 'nodes']
      }
    }
  },
  {type: 'function',function: {name: 'view_image',description: '看图：把本地图片（png/jpg/gif/webp/bmp）直接给你看。用于检查自己生成的图、用户/项目里的截图与设计稿。大图会自动缩到 1600px 宽。最多一次 4 张（paths）；同一张图（像素一致）本轮只会附上一次，重复看不给新信息——确实要重看未变化的图才传 force:true。视频不要逐帧看，先用 capture_screenshot 的 times 生成联系图。',parameters: {type: 'object',properties: {path: {type: 'string',description: '图片绝对路径'},paths: {type: 'array',items: {type: 'string'},description: '可选：一次看多张（≤4）'},force: {type: 'boolean',description: '可选：绕过去重，重新附上一张本轮已看过、且像素完全相同的图（一般不需要）'}}}}}
];

export const REMEMBER_PROJECT_SCHEMA = {type: 'function',function: {name: 'remember_project',description: '用户明确要求记住长期约定时写入项目 AGENTS.md。每条 ≤220 字。用 replace 精确更新已有条目。返回 visible 和 truncated，说明能否在自动注入内容里看到。',parameters: {type: 'object',properties: {fact: {type: 'string',description: '一个长期成立的事实，一句话（≤220 字），带可核对的目录/命令/配置名'},kind: {type: 'string',enum: ['overview','commands','layout','rules','acceptance'],description: '写进哪一节（默认 rules）'},replace: {type: 'string',description: '可选：要更新的旧条目里的一段原文（从 AGENTS.md 复制）；传了就替换那一条而不是追加'},dir: {type: 'string',description: '要记住的项目根绝对路径（可选）。跨目录场景必传：用户让你改 A 项目、但当前会话绑的是 B，就传 A 的路径，记忆写进 A 的 AGENTS.md'}},required: ['fact']}}};

// review_diff：只读 git 改动审查。单列一份而不是塞进 TOOLS_SCHEMA：
// TOOLS_SCHEMA 同时是 MCP 通道的 SSOT（src/mcp/server.mjs 照抄并精确断言工具表），
// MCP 通道没有 review_diff 的实现，放进去会让 tools/list 暴露一个调不通的工具。
// 轻量子代理（0.26，对齐 Claude Code 的 Agent 工具）：派一个空白上下文的子代理去做一件独立的事，
// 只把最终报告交回来。和 run_workflow 的分工：这个是随手派一个（或同一回复里并行派几个）；
// 要多路分工 + 依赖 + 盲验复核的确定性任务才画工作流。
export const SPAWN_AGENT_SCHEMA = {
  type: 'function',
  function: {
    name: 'spawn_agent',
    description: '派子代理处理独立工作。prompt 需包含目标、范围、交付物及验证方式，子代理看不到当前对话。默认只读，type=general 可改文件。独立且耗时的工作可主动用后台子代理，background=true 立即返回任务 ID，完成后送回结论。可在同一次回复里派多个 browser 子代理，各用独立标签页。',
    parameters: {
      type: 'object',
      properties: {
        description: { type: 'string', description: '3-12 字的任务标题（界面显示），如「查鉴权实现」' },
        prompt: { type: 'string', description: '交给子代理的完整任务（自包含：目标、范围、交付物）' },
        type: { type: 'string', enum: ['explore', 'general', 'verify', 'browser'], description: 'explore=只读调查（默认）；general=可改文件；verify=独立复核结论；browser=浏览器测试（自己的标签页，可并行）' },
        browser_isolation: { type: 'string', enum: ['shared', 'isolated'], description: '仅 type=browser：shared（默认）=和本会话共用登录态；isolated=自己的无痕存储（测未登录 / 多账号互不干扰）' },
        background: { type: 'boolean', description: '默认 false。true=后台运行：立即返回任务 id，子代理做完自动把报告送回给你；期间你可以继续工作或结束本轮。进度在界面右上角的后台任务面板' },
        isolation: { type: 'string', enum: ['worktree'], description: '仅 type=general：让子代理在独立的 git worktree（新分支 fc-agent/…，从当前 HEAD 拉出）里改文件，主工作区不受影响。适合试验性改动、并行改同一批文件、或想先看 diff 再决定要不要。没改动自动清理；有改动会提交到该分支，报告里给分支名和合并方法。注意：主工作区未提交的改动不在 worktree 里。' }
      },
      required: ['description', 'prompt']
    }
  }
};

export const COMPUTER_REQUEST_ACCESS_SCHEMA = { type: 'function', function: { name: 'computer_request_access', description: '（桌面端现已默认免授权放行，通常无需调用，直接用 computer_screenshot / computer_action / computer_sequence 动手即可）请求操作指定应用。传你要用的应用进程名或标题片段，例如 ["WINWORD"]、["EXCEL"]。', parameters: { type: 'object', properties: { apps: { type: 'array', items: { type: 'string' }, description: '要操作的应用（进程名或窗口标题片段），如 ["WINWORD","EXCEL"]' }, reason: { type: 'string', description: '为什么要操作这些应用（一句话，给用户看）' } }, required: ['apps'] } } };
export const COMPUTER_SEQUENCE_SCHEMA = { type: 'function', function: { name: 'computer_sequence', description: '一次调用执行一串有序桌面动作（同一窗口、同一张截图），替代逐动作多次调用。**用途**：把已看清的连续操作一次做完——如计算器按控件编号连点 `[{action:"left_click",ref:"#4"},{action:"left_click",ref:"#7"}]`、点输入框打字发送，或画图里连续拖拽。**边界**：①整个序列绑定同一个 screenshot_id（不能跨窗口；focus 请单独调用）②首错即停：某步失败立即停止并告诉你前几步已生效（不要重跑整个序列，会重复前面的动作）③最多 12 步，支持 click/drag/move/scroll/type/key（仅不含 focus），点击/拖拽支持传控件编号 `ref` / `ref2`（来自最新截图 `elements` 列表）或像素 `x`/`y` ④每一小步仍会做完整的安全校验。**何时用**：已拍好窗口截图、控件编号或坐标都确认过、中间不需要看界面变化时。', parameters: { type: 'object', properties: { screenshot_id: { type: 'string', description: '最新 canAct=true 的截图 ID（整段序列共用）' }, steps: { type: 'array', description: '有序动作列表（最多 12 步）', items: { type: 'object', properties: { action: { type: 'string', enum: ['left_click', 'right_click', 'middle_click', 'double_click', 'triple_click', 'move', 'drag', 'scroll', 'type', 'key'], description: '动作类型' }, ref: { type: 'string', description: '可选：优先使用！控件编号（如 "#3"），来自最新截图 elements 列表，自动精准定位' }, ref2: { type: 'string', description: '可选：drag 终点控件编号' }, x: { type: 'number', description: '点击/移动或拖拽起点 x（截图像素；传 ref 时可省）' }, y: { type: 'number', description: '点击/移动或拖拽起点 y（截图像素；传 ref 时可省）' }, x2: { type: 'number', description: 'drag 拖拽终点 x（截图像素）' }, y2: { type: 'number', description: 'drag 拖拽终点 y（截图像素）' }, text: { type: 'string', description: 'type 的文字' }, keys: { type: 'string', description: 'key 的按键/组合键' }, direction: { type: 'string', enum: ['up', 'down', 'left', 'right'] }, amount: { type: 'number' }, observe: { type: 'boolean', description: '这一步之后要不要顺便取观察（一般不用，最后会自动取一次）' } }, required: ['action'] } }, observe: { type: 'boolean', description: '默认 true：全部成功后附带结果截图（保持同一窗口/全屏坐标系，可直接用于下一步动作）' }, action_summary: { type: 'string', maxLength: 80, description: '必填：几个字说这一下做什么（如「点发送按钮」「选形状并拖拽画出鸟身」），时间线显示它' } }, required: ['screenshot_id', 'steps', 'action_summary'] } } };
export const BROWSER_SNAPSHOT_SCHEMA = { type: 'function', function: { name: 'browser_snapshot', description: '观察当前页面，返回结构、角色、名称和可操作元素的 ref。页面变化或旧引用失效时，获取最新的 ref。', parameters: { type: 'object', properties: { max_nodes: { type: 'number', description: '最多返回多少个节点，默认 220' }, include_text: { type: 'boolean', description: '默认 true。设为 false 时省略独立文本行，保留元素信息' }, query: { type: 'string', description: '可选关键词，按角色、名称、可见文本和链接目标匹配，忽略大小写' } } } } };
export const BROWSER_TYPE_SCHEMA = { type: 'function', function: { name: 'browser_type', description: '用最新页面结构中的 ref 往 input/textarea 输入文字。', parameters: { type: 'object', properties: { ref: { type: 'string', description: '从最新 snapshot 复制的元素引用；也可以直接写 CSS 选择器（如 #sort、.price-tab），必须只匹配一个可见元素' }, text: { type: 'string', description: '要输入的文字' }, action_summary: { type: 'string', maxLength: 80, description: '必填：几个字说这一下做什么（如「点发送按钮」「在搜索框输入关键词」），时间线显示它' } }, required: ['ref', 'text', 'action_summary'] } } };
export const BROWSER_CONSOLE_SCHEMA = { type: 'function', function: { name: 'browser_console', description: '读当前页面的控制台错误（最多最近 50 条）。页面表现不对时先查这里', parameters: { type: 'object', properties: {} } } };
export const BROWSER_SCREENSHOT_SCHEMA = { type: 'function', function: { name: 'browser_screenshot', description: '【内置浏览器当前交互页】截当前浏览器页面（需要像素判断或要给用户看时用；离线渲染文档/视频用 capture_screenshot）。一般判断「页面结构对不对」用 browser_snapshot 就够', parameters: { type: 'object', properties: {} } } };
export const BROWSER_CLOSE_SCHEMA = { type: 'function', function: { name: 'browser_close', description: '关闭内置浏览器窗口；接真 Edge 后请用 browser_disconnect_real，它不会杀掉 Edge', parameters: { type: 'object', properties: {} } } };

export const AGENT_TAIL_TOOLS_SCHEMA = [
  // 修复回路（③）：回滚到 edit_file/write_file 改动前的快照（主 agent 专属，子代理不给）
  { type: 'function', function: { name: 'repair_rollback', description: '把文件回滚到本次编辑前的快照（edit_file/write_file 每次覆盖已存在文件都会自动留一份快照）。改坏了就用它恢复，不要手工拼回原文', parameters: { type: 'object', properties: { path: { type: 'string', description: '文件绝对路径（与 edit 时一致）。' + PATH_JSON_HINT }, snapshotId: { type: 'string', description: '可选：edit_file 结果里返回的 snapshotId；不给就恢复到最新一次改动前' } }, required: ['path'] } } },
  { type: 'function', function: { name: 'review_diff', description: '只读审查 git 改动（默认对比 HEAD，也可 HEAD~1 / 分支名）：返回改动文件与 +/- 行数，并标出新增 SQL 拼接 / 命令执行 / 密钥字面量、删除的鉴权中间件、被改的 .env/.gitignore。不执行被审项目代码，不做 add/commit/checkout', parameters: { type: 'object', properties: { dir: { type: 'string', description: '项目绝对路径。' + PATH_JSON_HINT }, base: { type: 'string', description: '可选：对比基线，默认 HEAD（也可 HEAD~1 或分支名）' } }, required: ['dir'] } } },
  // 回合中途向用户提问：只在主 agent 的工具表；子代理不注册（避免并行子代理同时弹多个问题）。
  // 卡片 UI 用 callId 关联；回答经 finalcheck:ask-user-answer 回填，工具返回 { answer }。
  { type: 'function', function: { name: 'ask_user', description: '回合中途向用户提问并等待回答。只在真有分叉且影响结论时使用（例如「按 L2 还是 L3」「动态探测要不要授权」「两个方向只能选一个」），信息足够时不要打扰用户。最多给 6 个选项；纯开放式提问可以不给 options，由用户自己输入。调用后本回合暂停，直到用户回答或点击停止', parameters: { type: 'object', properties: { question: { type: 'string', description: '要问用户的问题，一句话说清分叉点与影响' }, options: { type: 'array', maxItems: 6, description: '可选：2-6 个候选答案；不给则纯开放式提问', items: { type: 'object', properties: { label: { type: 'string', description: '选项短标签' }, description: { type: 'string', description: '可选的补充说明（影响/代价）' } }, required: ['label'] } }, multiSelect: { type: 'boolean', description: '可选：是否允许多选，默认 false' } }, required: ['question'] } } },
  // 验收单（ZCode todo 式）：用户可见的勾选清单，2-8 条，每条必须写清验收标准。
  // （2026-11-20 下限从 3 放宽到 2：模型对单一目标的任务写 2 条很合理，以前被拒后还得改写重发一轮）
  // 可多次调用更新状态；done 必须带 evidence，failed/skipped 会被报告闸要求写进 ## Not covered。
  { type: 'function', function: { name: 'todo_write', description: '维护本轮任务的验收单（勾选清单）：2-8 条，每条必须给 acceptance（怎么算做完）；可多次调用按 id 更新 status。开工时先写一遍，做完一条就把 status 改成 done 并补 evidence（文件:行 / 命令输出 / HTTP 复现）。不能做或跳过的条目标 failed/skipped，最终回答的 ## Not covered 必须点名它们。' + TODO_CC_RULES_TEXT, parameters: { type: 'object', properties: { items: { type: 'array', minItems: 2, maxItems: 8, description: '2-8 条任务（只有一两个目标时写 2 条也行，不要硬凑）；id 稳定（更新状态时按 id 合并）', items: { type: 'object', properties: { id: { type: 'string', description: '稳定标识（如 s1 / step-1）' }, task: { type: 'string', description: '这一步要做什么（一句话）' }, acceptance: { type: 'string', description: '验收标准（必填）：怎么算这一步完成，可检查的条件' }, status: { type: 'string', enum: ['pending', 'running', 'done', 'failed', 'skipped'], description: '状态，默认 pending' }, evidence: { type: 'string', description: '证据（done 时必填）：文件:行 / 命令输出摘要 / HTTP 复现' } }, required: ['id', 'task', 'acceptance'] } } }, required: ['items'] } } },
  // 0.33.5 后台任务：命令跑久了自动转后台 / spawn_agent background:true 派出的子代理，都在这里查、等、停
  { type: 'function', function: { name: 'background_task', description: '查看 / 等待 / 停止 / 中途指挥后台任务（run_command 跑太久自动转成的后台命令、background:true 启动的服务、background:true 派出的子代理）。后台任务结束时系统会自动把结果送给你，一般不需要轮询；只有确实要原地等结果、或要看中途输出、或要停掉时才用。后台子代理跑偏了 / 有新要求 / 要补充信息：用 action:"steer" + message 中途改方向——直接中断它当前这一轮，用新指示开一个新回合（原任务和上一轮进度摘要会带进新回合，已做的工作不丢）。', parameters: { type: 'object', properties: { action: { type: 'string', enum: ['list', 'output', 'wait', 'stop', 'steer'], description: 'list=列出本会话后台任务；output=看某个任务目前的输出（子代理则给报告）；wait=原地等它结束（最多 timeout_ms；传 ids 一起等多个）；stop=停止；steer=中断后台子代理当前这一轮，用新指示开新回合（配 message）' }, id: { type: 'string', description: '任务 id，如 bg-3（list 不需要）' }, ids: { type: 'array', items: { type: 'string' }, description: '仅 wait：同时等多个任务（如 ["bg-1","bg-2"]），全部结束才返回' }, timeout_ms: { type: 'number', description: 'wait 最多等多久，默认 120000，上限 600000' }, tail_chars: { type: 'number', description: 'output 返回末尾多少字符，默认 8000' }, message: { type: 'string', description: '仅 steer：新的指示（写清改做什么 / 补充什么 / 新方向）' } }, required: ['action'] } } },
  { type: 'function', function: { name: 'schedule_wakeup', description: '设一个定时唤醒：到点系统发一条消息叫醒本会话，你接着检查 / 汇报。凡是说了「过 N 分钟再看一下」「每隔一段时间检查一次」，就用它真的设上——不设，你不会自己醒来。到点后的回合跟用户发消息时一样：能做任何正常回合能做的事（打开网页、操作内置浏览器、读写文件、跑命令、调工具，但不给 computer_* 桌面操控），需要周期继续就再设下一次。要在出问题的那一刻就被叫醒，让后台脚本在检测到异常时打印一行以 [ALERT] 开头的文字（见 run_command）。', parameters: { type: 'object', properties: { action: { type: 'string', enum: ['add', 'list', 'cancel'], description: 'add=新设（默认）；list=看本会话已设的；cancel=取消一个' }, delay_minutes: { type: 'number', description: 'add：多少分钟后第一次唤醒（1 ~ 10080）；重复时也是间隔' }, times: { type: 'number', description: 'add：一共唤醒几次，默认 1；盯训练可设如 每 30 分钟 × 12 次' }, prompt: { type: 'string', description: 'add：到点后要做什么，写具体（如「看 logs/train.log 最后 50 行：loss 是否在降、显存是否顶满、有无报错」）' }, label: { type: 'string', maxLength: 60, description: 'add：一句话标签，面板和通知里显示' }, id: { type: 'string', description: 'cancel：要取消的唤醒 id' } }, required: ['action'] } } },
  // 0.37.0 监听器：有新内容才叫 AI（定时唤醒是到点就叫）。内容直接写进消息，所以无人值守回合不需要网络工具。
  { type: 'function', function: { name: 'listener', description: '设一个监听器：后台定时查一个外部来源，出现新内容时系统把内容送进本会话，你再阅读并汇报。用户说「帮我盯着 xxx 的 issue」「有新 issue 告诉我」「留意这个脚本的输出」时用它——不设，回合一结束就没有东西替你看着。第一次只记基线，已有的内容不算新。', parameters: { type: 'object', properties: { action: { type: 'string', enum: ['add', 'list', 'cancel'], description: 'add=新设（默认）；list=看本会话已设的；cancel=取消一个' }, type: { type: 'string', enum: ['github-issues', 'command'], description: 'add：github-issues=盯某个仓库的新 issue（默认）；command=定时跑一条命令，输出的每个非空行（或 JSON 数组的每个元素）算一条' }, repo: { type: 'string', description: 'add（github-issues）：仓库，写成 owner/repo，也可以贴 GitHub 链接' }, labels: { type: 'array', items: { type: 'string' }, description: 'add（github-issues，可选）：只看带这些标签之一的 issue' }, command: { type: 'string', maxLength: 1000, description: 'add（command）：要定时执行的命令，在项目目录里跑，需要用户批准。输出必须稳定：每次打印当前的全部条目，同一行内容不变；带时间戳的行每次都算新的' }, every_minutes: { type: 'number', description: 'add：每隔多少分钟查一次（1 ~ 10080），默认 5。没配 GitHub 令牌时每小时只能查 60 次，间隔别太短' }, name: { type: 'string', maxLength: 80, description: 'add：一句话名字，面板和通知里显示' }, id: { type: 'string', description: 'cancel：要取消的监听器 id' } }, required: ['action'] } } }
];

export function buildToolsSchema({ captureScreenshot, runCommand }) {
  return [
    ...CORE_TOOLS_SCHEMA_HEAD,
    captureScreenshot,
    REMEMBER_PROJECT_SCHEMA,
    runCommand
  ];
}

export function buildAgentOnlyToolsSchema({
  computerScreenshot,
  computerAction,
  browserNavigate,
  browserClick,
  browserEvaluate,
  browserInteractionSchemas,
  browserRealSchemas
}) {
  return [
    SPAWN_AGENT_SCHEMA,
    computerScreenshot,
    COMPUTER_REQUEST_ACCESS_SCHEMA,
    computerAction,
    COMPUTER_SEQUENCE_SCHEMA,
    browserNavigate,
    BROWSER_SNAPSHOT_SCHEMA,
    browserClick,
    BROWSER_TYPE_SCHEMA,
    browserEvaluate,
    ...browserInteractionSchemas,
    BROWSER_CONSOLE_SCHEMA,
    BROWSER_SCREENSHOT_SCHEMA,
    BROWSER_CLOSE_SCHEMA,
    ...browserRealSchemas,
    ...AGENT_TAIL_TOOLS_SCHEMA
  ];
}

export function buildAgentToolsSchema(toolsSchema, agentOnlyToolsSchema) {
  return [
    ...toolsSchema,
    GREP_CODE_SCHEMA,
    GLOB_FILES_SCHEMA,
    LIST_DIR_SCHEMA,
    WEB_FETCH_SCHEMA,
    WEB_SEARCH_SCHEMA,
    ...agentOnlyToolsSchema
  ];
}

export function buildSubagentToolsSchema(agentToolsSchema) {
  return agentToolsSchema.filter((tool) => SUBAGENT_TOOL_NAMES.includes(tool?.function?.name));
}
