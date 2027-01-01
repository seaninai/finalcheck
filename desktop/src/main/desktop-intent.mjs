const textOf = (message) => {
  const content = message?.content;
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) return content.map((part) => typeof part === 'string' ? part : part?.text || '').join(' ');
  return '';
};

function userDirective(message) {
  return textOf(message)
    .split(/\n(?:\s*\[附件\]|\s*<system-reminder>)/i, 1)[0]
    .replace(/\x60{3}[\s\S]*?\x60{3}|~{3}[\s\S]*?~{3}|^\s*>.*$/gm, ' ')
    .replace(/[“「『"][^”」』"\n]*[”」』"]|‘[^’\n]*’|(?<!\p{L})'[^'\n]+'(?!\p{L})|\x60[^\x60\n]+\x60/gu, ' ')
    .trim();
}

function userMessages(messages) {
  return (Array.isArray(messages) ? messages : []).filter((message) => message?.role === 'user');
}

// ---- 只读判定拆成两类 ----
// 弱只读：用户只是让你「看 / 分析 / 检查」，没明确禁止动手。
//   「不只看 / 并不只看 / 而不只看 / 不仅看」都是「不仅看」，不是只读（所以负向后行排除紧邻的「不」）。
//   「只读权限 / 只读接口 / 只读模式 / 只读闸…」里「只读」是名词定语，不是要求本回合只读。
//   EXPLICIT_ACT（改成 / 补测试 / 实现 / 打靶 / 重打…）可以推翻这一类。
const WEAK_READ_ONLY = /(?<!不)(?:只读(?!权限|接口|模式|账号|用户|角色|属性|字段|状态|文件|视图|库|数据库|副本|节点|缓存|操作|检查|回合|闸|通道|工具|命令|白名单)|(?:只|仅)(?:需要|要)?(?:读取|看(?:一眼|一下)?|检查|解释|分析|回答|汇报|列出|对比)(?:看)?|仅(?:需要|要)?读)|\bread[- ]only\b|\b(?:just|only)\s+(?:explain|describe|review|inspect|read)\b/i;
// 强只读：只认「禁止修改本身」。判法：禁止词 + 改/动，后面只能是
//   · 什么都不跟（「不要改，…」「别改」），或
//   · 泛指对象（代码 / 东西 / 文件 / 项目 / 源码 / 配置 / 任何东西）。
// 后面跟具体对象（接口签名 / 公共 API / README / 测试）的是**附带限制**：用户在意的是范围，
// 不是禁止动手（真机：「修复这个 bug，不要改动接口签名」「不要改测试，修复实现让测试通过」）。
//  注意：这里不能带 g 标志——带 g 的正则 .exec() 会留下 lastIndex，
//  而 String.matchAll 会从它的 lastIndex 开始，同一进程连续判多句时就会漏判（实测第 2、3 句直接变 false）。
//  注意：动词后面禁跟「手」——「不要动手」里的「手」是动词的一部分，不是具体宾语。
const STRONG_VERB = /(?:别|不要|不许|无需|不需要|先别|请勿|勿)(?:实际|动手|再|去|乱|随便)?\s*(?:改变?|修改|改动|更改|动|碰)(?!手)(?:任何|什么)?\s*([^\s，。；,;!!?？:：、（）()\[\]]*)/i;
const GENERIC_OBJECT = /^(?:代码|东西|文件|项目|配置|源码|文件们|任何|什么)?$/;
/** 禁止词后跟泛指对象或什么都不跟 = 禁止修改本身（强只读）；跟具体对象 = 附带限制。 */
function hasStrongReadOnly(text) {
  const all = new RegExp(STRONG_VERB.source, 'gi');   // 局部副本带 g：不动共享正则的 lastIndex
  for (const m of String(text || '').matchAll(all)) {
    if (GENERIC_OBJECT.test(m[1] || '')) return true;
  }
  return false;
}
// 「动手 / 动手改」本身就是禁止动手，与宾语无关。
const STRONG_NO_ACTION = /(?:别|不要|不许|无需|不需要|先别|请勿|勿)(?:实际|再|去|乱|随便)?动手|\b(?:do not|don't|never)\s+(?:edit|modify|change|fix|implement)\b/i;
// 主谓倒置（「代码别动」「文件别改」）+ 英文，宾语已在句式里限定，直接算强只读。
const STRONG_READ_ONLY_INVERTED = /(?:代码|文件|项目|东西|源码|配置)\s*(?:别|不要|不许|先别)\s*(?:动|改变?|修改|碰)|\bread[- ]only\b/i;
// 附带限制：「不要提交 / 别发布 / 不要安装 / 不要运行 / 不要执行 / 不要写 X / 不要删 X」。
// 这不是禁止动手——用户是在给范围（改动做，但别提交）。只有整句没有任何动手词时才按只读处理（旧行为）。
// 真机：「修一下这个 bug，不要提交」「修复这个函数，不要写注释」以前都被这分支判成整轮只读。
const INCIDENTAL_RESTRICTION = /(?:别|不要|不许|无需|不需要|先别|请勿|勿)(?:再|去)?\s*(?:提交|发布|安装|执行|运行|写\S*|删\S*|删除\S*)|\b(?:do not|don't|never)\s+(?:commit|push|publish|install|run|execute|delete|write)\b/i;
const EXPLAIN_ONLY = /^(?:请|帮我|先)?\s*(?:只|仅)(?:解释|回答|分析)|\b(?:just|only)\s+(?:explain|describe)\b/i;
const THEN_ACT = /(?:然后|接着|之后|再|并且?)(?:帮我|给我|照着[^，。；,;\n]{0,16}|把.{1,24})?(?:修复|修改|改掉|改完|写入|落盘|执行|运行|安装|发布|打靶|打穿|重打|再打|开打|打一遍|渗透|挖洞|实测|测一下|测试|验证|探测|跑脚本|攻击)|\b(?:then|and then)\s+(?:fix|edit|write|run|install|deploy|test|pentest|exploit|attack)\b/i;
// 明确的「要你动手」信号：出现这些词就说明用户在提修改/实测/打靶需求，而不是让你只读。
// 真机：一份 4000 字的修改需求里有「改成：…」「补测试」「新增」「实现」，旧版一个都不认，
// 于是同一句「而不只看存活时长」把整轮判成只读，所有 run_command（连 git status）都被拒。
// 同样地，总控派给靶场会话的「只读 21/22/25/26 这几本手册再打一遍」也不应被「只读」误杀。
// 只在 userDirective() 清理过的正文上匹配——引号、代码块、反引号里的例子不算。
const EXPLICIT_ACT = /(?:改(?:成|为)|改成|改为|补(?:个|上)?测试|补齐测试|加测试|新增|加进|加到|加入|实现|修复|修一下|写(?:个)?测试|加上测试|跑(?:一下|完|一遍)?测试|跑单测|跑脚本|开改|改吧|动手改|打靶|打穿|重打|再打|开打|开始打|打一遍|渗透|挖洞|实测|测一下|测试一下|验证一下|探测|发请求|并发测试)|\b(?:change\s+(?:it|this|that|them)?\s*to|change\s+to|add|implement|fix|write\s+tests?|run\s+tests?|make\s+(?:it|this)\s+do|pentest|exploit)\b/i;
const AUDIT_REQUEST = /(?:^|[，。；,;\n])\s*(?:请|麻烦|现在|直接|帮我|给我|做一次|做一下|先|对|给|给这个|给当前|把|再|做|跑|来一次|\s)*(?:(?:当前|这个|整个|全仓|该)?(?:代码库|项目|仓库|程序|应用)(?:做一次|做一下|做个|做|跑|进行|的)?\s*)?(?:代码审计|源码审计|代码体检|项目体检|项目审计|审计|体检|验收|压测)(?!(?:报告|文档|文件|列表|工具|是什么|是什么意思))|\b(?:please\s+)?(?:audit|review|inspect)\s+(?:the|this|my)\s+(?:source|codebase|repository|repo|project)\b/i;

// 0.36.1：「帮我验收一下这个功能 / PR / 分支，有问题直接修」是功能验收（跑测试、找边界、修 bug），不是安全审计。
// 旧版一律进审计轨：先问 L1/L2/L3、跑 audit_project 出体检报告（依赖闸因没 lockfile「无法验收」），功能本身反而没人看。
// 只有「验收」这个词、且对象是功能/改动/PR/分支/接口/页面或问「能不能用 / 是不是做好」时才走开发轨；
// 说了审计 / 体检 / 压测 / 安全 / 漏洞 / 档位的仍是审计。
const FEATURE_ACCEPTANCE = /验收.{0,16}(?:功能|改动|修改|修复|PR|分支|提交|接口|页面|能不能|能否|是不是|是否|有没有问题|做好|做完|对不对)|(?:功能|改动|修复|PR|分支|提交|接口|页面|issue).{0,12}验收|(?:做完|做好|写完|改完|实现)(?:了)?.{0,30}验收|验收.{0,40}有问题(?:就|直接|请)?(?:修|改)/i;
const SECURITY_SCOPE = /审计|体检|压测|渗透|安全|漏洞|L[123]\b|档位|全维度|\b(?:audit|security|pentest)\b/i;
const SECURITY_PENTEST = /打靶|靶场|攻防|渗透(?:测试)?|挖洞|打穿|漏洞(?:测试|挖掘|利用|扫描)|安全测试|红队|越权|SQL\s*注入|命令注入|代码注入|注入(?:测试|攻击|漏洞)|(?:鉴权|认证|权限|WAF|登录|安全|401|403|验证码|校验)绕过|绕过(?:鉴权|认证|权限|WAF|登录|安全|401|403|验证码|校验|限制)|\b(?:pentest(?:ing)?|penetration\s+test(?:ing)?|ctf|red\s*team|exploit(?:ation)?|vulnerability\s+test(?:ing)?|bug\s+bounty|sqli|sql\s+injection|xss|ssrf|idor|csrf|rce|xxe|ssti|web-vuln)\b/i;
const PENTEST_DENIAL = /(?:不用|无需|不需要|别|不要|取消|停止|结束|退出|跳过|暂不).{0,6}(?:渗透|打靶|攻防|挖洞|安全测试|漏洞测试|红队|打穿|CTF)|\b(?:skip|stop|cancel|exit|don't|do not|no)\s+(?:the\s+)?(?:pentest|penetration\s+test|red\s*team|exploit|ctf|security\s+test|vulnerability\s+test)\b/i;
const PENTEST_CONCEPTUAL = /^(?:请|帮我|先)?\s*(?:解释|说明|什么是)|\b(?:what\s+(?:is|are|does)|explain|describe)\b/i;
const INFORMATIONAL = /^(?:(?:请|帮我|先)?\s*(?:解释|说明|告诉我(?:怎么|如何|怎样)|什么是|怎样|怎么|如何)|(?:how\s+(?:do|can|should|would)\s+i|how\s+to|what\s+(?:is|does|would)|explain|describe)\b)/i;

function hasSecurityPentest(messages) {
  const users = userMessages(messages).filter((message) => !message?.source);
  for (let i = users.length - 1; i >= 0; i -= 1) {
    const text = userDirective(users[i]);
    if (!text) continue;
    if (PENTEST_DENIAL.test(text)) return false;
    if (!PENTEST_CONCEPTUAL.test(text) && SECURITY_PENTEST.test(text)) return true;
  }
  return false;
}

/**
 * 取出被判为只读的那句原话（给拒绝文案用）。模型看不到依据时会以为是平台故障，
 * 只说「用户要求本回合只读」等于让它瞎猜——真机上它就是这么误判整轮只读的。
 * 只取命中点前后一小段，不把整篇需求回贴给模型。
 */
function readOnlyEvidenceOf(text) {
  const strong = STRONG_NO_ACTION.exec(text) || STRONG_VERB.exec(text) || STRONG_READ_ONLY_INVERTED.exec(text);
  const weak = WEAK_READ_ONLY.exec(text);
  // 强只读优先（判定也是它优先）：依据要指向真正让它成只读的那一段
  const m = strong || weak;
  if (!m) return '';
  const start = Math.max(0, (m.index || 0) - 24);
  const end = Math.min(text.length, (m.index || 0) + m[0].length + 24);
  return text.slice(start, end).replace(/\s+/g, ' ').trim().slice(0, 80);
}

export function analyzeTurnIntent(messages) {
  const latest = userMessages(messages).at(-1);
  if (!latest || latest.source) return { repositoryAudit: false, readOnly: false, writesFiles: false, readOnlyEvidence: '', securityPentest: false };
  const text = userDirective(latest);
  const explicitEdit = /(?:只|仅)(?:需要|要)?(?:改|修|写|更新)|\b(?:just|only)\s+(?:edit|fix|write|update)\b/i.test(text);
  // 明确的执行信号（改成 / 补测试 / 新增 / 加进 / 实现 / 修复 / 写测试 / 跑测试…）
  // 只能推翻弱只读（只看 / 只分析）；明确禁止动手（强只读）推不翻。
  const explicitAct = EXPLICIT_ACT.test(text);
  const excepted = (!explicitEdit && !THEN_ACT.test(text)) || EXPLAIN_ONLY.test(text);
  const strongReadOnly = (hasStrongReadOnly(text) || STRONG_NO_ACTION.test(text) || STRONG_READ_ONLY_INVERTED.test(text)) && excepted;
  const weakReadOnly = !explicitAct && WEAK_READ_ONLY.test(text) && excepted;
  // 附带限制（不要提交 / 别发布 / 不要跑 npm install…）：有动手词就不算只读，没动手词保持旧行为
  const incidentalReadOnly = !explicitAct && INCIDENTAL_RESTRICTION.test(text) && excepted;
  const readOnly = strongReadOnly || weakReadOnly || incidentalReadOnly;
  const readOnlyEvidence = readOnly ? readOnlyEvidenceOf(text) : '';
  const featureAcceptance = FEATURE_ACCEPTANCE.test(text) && !SECURITY_SCOPE.test(text);
  const repositoryAudit = !featureAcceptance && !INFORMATIONAL.test(text) && AUDIT_REQUEST.test(text) && !/(?:不用|无需|不需要|别|不要|取消|停止|跳过|暂不).{0,6}(?:审计|体检|验收|压测)|\b(?:skip|don't|do not|no)\s+(?:the\s+)?(?:audit|review)\b/i.test(text);
  const writesFiles = !readOnly && /(?:改掉|修改|改动|替换|更新|新建|创建|删除|保存|落盘|写入|写|生成|改)\s*[^，。；,;\n]{0,20}(?:文件|源码|代码|配置|AGENTS\.md|\.[a-z0-9]{1,6}\b)|\b(?:write|edit|create|update|delete|patch)\b[^,;\n]{0,40}\b(?:file|files|source|config)\b/i.test(text);
  const securityPentest = hasSecurityPentest(messages);
  return { repositoryAudit, readOnly, writesFiles, readOnlyEvidence, securityPentest };
}


const EXECUTION_REQUEST = /(?:^|[\s，。；：,;:\n])(?:(?:请|帮我|先|现在|直接|开始|继续|去|把|再)\s*)*(?:修(?:复|正)?|修改|改动|更改|改(?:这|那|完|好|掉|成|一下|\s*\d)|创建|新建|实现|生成|更新|执行|运行|推送|提交|跑(?:完|一下)?测试|跑[^，。；\n]{0,12}(?:单测|测试)|(?:做|处理)\s*(?:issue\b|#\d+))|(?:^|[\n,;:.])\s*(?:(?:please|first|then|now|can you|could you)\s+)?(?:fix|implement|edit|create|run|execute|update|patch)\b/i;
const EXECUTION_STATUS_QUESTION = /(?:修完|修好|改好|处理完|修复了|修改了|做完|完成了)(?:了吗|吗|没有|没|没了)|有没有(?:修好|修复|处理完|完成)|\b(?:did you|have you|is it fixed|is it done)\b/i;
const DEFER_EXECUTION = /(?:先|只|仅)(?:给(?:个|出)?|写(?:个|出)?|列(?:个|出)?|做(?:个)?)\s*(?:实施)?(?:计划|方案|设计)|(?:等|待)(?:到)?我|(?:批准|授权|确认|同意)(?:好)?(?:之前|以前|前)|(?:先|暂时)?不动手|(?:先别|先不要|暂停|停下|停止)(?:执行|修改|操作|工作)?|(?:计划|方案|授权|批准|审批)(?:确认|通过)?后再(?:做|开始|执行|动手)|\b(?:plan only|wait for (?:my|approval)|after i (?:approve|confirm)|don't start|stop executing)\b/i;
const PROGRESS_ONLY = /(?:^|[\n。；，.!;,])\s*(?:我(?:现在|接下来)?(?:先|(?:会|将|要|得)先?|接着)|(?:下一步|接下来)(?:[：:\s]*我)?(?:会|要|将|先)?|(?:还)?(?:要|得)(?=确认|核对|检查)|(?:i(?:'ll| will| am going to| need to)|next,?\s+i(?:'ll| will))|现在(?:我)?(?:就)?)\s*(?:继续|去|再|先|仔细|尝试|来)?\s*(?:确认|核对|查看|检查|读|看|查|定位|修改|修复|执行|运行|测试|验证|分析|整理|写|试|装|安装|跑|打开|用|启动|部署|check\b|read\b|inspect\b|verify\b|run\b|test\b|fix\b|edit\b|update\b|write\b)/i;
const COMPLETE_OR_WAITING = /[？?]|(?:请|需要|由)你(?:确认|选择|决定|回复|授权|提供|操作)|等(?:待)?(?:你|您|用户)|(?:你|您|用户)(?:先)?(?:点头|批准|确认|授权|同意|回复|决定)后|(?:你的|您的|用户的)(?:同意|确认|批准|回复|许可|授权)|(?:批准|授权|同意|确认)后再|(?:先|暂时)?停在这里|等(?:待)?(?:确认|审批|授权|回复)|(?:已|已经)(?:全部)?(?:完成|修复|修改|验证|通过|写入)|尚未完成的原因|无法(?:继续|执行|修改)|权限不足|缺少(?:授权|权限|凭据)|阻塞|\b(?:please confirm|waiting for|awaiting|pending (?:your|approval)|blocked|completed|verified|i can't|cannot continue)\b/i;

// 最后一句以「现在 / 接下来 / 下一步 / 然后 / （某某前）先」起头、后面跟动作，且不是「已…了」这类完成句
const LAST_PLAN_SENTENCE = /^(?:[^，,]{0,12}(?:前|后)[，,]?\s*)?(?:现在|接下来|下一步|然后|随后|紧接着|先)(?:我)?(?:就|来|去|再|先)?\s*\S{2,}/;
const DONE_WORDS = /已经|已(?:完成|修|改|跑|推|提交|通过|合并)|完成了|好了|都过了|全绿|没问题/;

/** A progress message emitted as the final SSE response of an explicit implementation task. */
export function isExecutionProgressReply(message, reply) {
  if (!message || message.source === 'background-task' || message.source === 'scheduled-wakeup' || message.source === 'listener-event' || message.source === 'super-agent-wake') return false;
  const text = userDirective(message).replace(/^【Steer】/, '').trim();
  const intent = analyzeTurnIntent([message]);
  if (intent.readOnly || INFORMATIONAL.test(text) || DEFER_EXECUTION.test(text) || EXECUTION_STATUS_QUESTION.test(text)) return false;
  if (!intent.writesFiles && !EXECUTION_REQUEST.test(text)) return false;
  const answer = String(reply || '').trim();
  // 0.36.3 用户实测：「推送完成。现在试装本地缺的 web 依赖，好用真浏览器看一眼「无痕」小标和设置页：」被当成最终回复，回合停了。
  // 冒号结尾说明后面本该跟着动作；旧规则只认「我先…」「接下来我会…」，也不认「改这 4 处」「改完跑单测」「推送后」是动手任务。
  const announcesNext = /[：:]\s*$/.test(answer);
  // 最后一句是计划句（「现在给 fake db 记录 attempt 参数。」「提交前先确认 three 缺失确实是既有的。」）：
  // 用户真实会话里这类结尾之后都要手动说「继续」（0.36.4 用 12 个项目 464 个回合回放校准，未出现误判）。
  const lastSentence = answer.split(/[。！!\n]+/).map((x) => x.trim()).filter(Boolean).at(-1) || '';
  const planTail = LAST_PLAN_SENTENCE.test(lastSentence) && !DONE_WORDS.test(answer) && !/可以|能够|可能|应该|需要你|由你/.test(lastSentence);
  return answer.length <= 420 && !COMPLETE_OR_WAITING.test(answer) && (PROGRESS_ONLY.test(answer) || announcesNext || planTail);
}

const DESKTOP_TARGET = /操控(?:电脑|桌面)|(?:电脑|桌面)(?:的)?(?:软件|应用|程序|客户端|窗口)|(?:桌面|电脑)(?:上|屏幕)|(?:桌面|电脑)本身|(?:电脑|桌面|整个)屏幕|(?:鼠标|键盘|任务栏|开始菜单)|(?:微信|企业微信|钉钉|飞书|记事本|计算器|画图|资源管理器|文件管理器|剪映|远程桌面)|\b(?:word|excel|wps|powerpoint|notepad|calculator|mspaint|paint|photoshop|outlook|wechat|qq|desktop|mouse|keyboard|taskbar)\b/i;
const DESKTOP_ACTION = /操控|操作|控制|打开|启动|切换|点击|点(?:一下|开|选)|拖动|画(?:个|一|图|画)?|输入|键入|截(?:个)?屏|(?:发送|发个?|回复)消息|加粗|关闭|最小化|\b(?:open|launch|click|type|press|control|use|draw|paint|screenshot|close|focus)\b/i;
const DESKTOP_DENIAL = /(?:别|不要|无需|不用|不需要|禁止|停止|取消)(?:实际|再|去|使用)?(?:操控|操作|控制|截屏|截图|点击|打开|启动|关闭|最小化|打字|输入|拖动|发消息)|\b(?:do not|don't|stop|no)\s+(?:using|use|control|operate|click|touch|open|launch|type|close|press|focus|screenshot)\b/i;
const DESKTOP_REFERENCE = /(?:浏览器|网页|网页版|文档|公式|语法|格式|示例|Markdown|代码|\b(?:browser|page|formula|syntax|example)\b)/i;
const CONTINUE_DESKTOP = /^(?:请|那就|好[,， ]*|你现在)?(?:继续(?:吧|操作|操控|上一步)?|接着(?:操作|做)|再试一次|重试(?:一下)?|再来一次|再点一次|continue|go ahead|try again|retry)/i;

function directlyRequestsDesktop(message) {
  if (!message || message.source) return '';
  const text = userDirective(message);
  if (!text || INFORMATIONAL.test(text) || DESKTOP_DENIAL.test(text) || analyzeTurnIntent([message]).readOnly) return '';
  if (/^\/computer[-_ ]?use(?:\s|$)/i.test(text)) return 'computer-use';
  if (/^(?:请|帮我|先|现在|给我|在.{1,10})*\s*(?:(?:直接)?(?:操控|操作|控制)(?:一下|我的|本机|这台)?\s*(?:电脑|桌面|桌面软件|窗口)|(?:截(?:个)?屏|截图看看)(?:.{0,6}(?:我|本机|桌面|电脑))?$)/i.test(text)
    || /(?:操控|操作|控制)(?:一下|我的|本机|这台)?\s*(?:电脑|桌面)|(?:截(?:个)?屏|截图).{0,8}(?:我(?:的)?桌面|整个屏幕)/i.test(text)) return 'desktop-request';
  if (DESKTOP_REFERENCE.test(text)) return '';
  const target = text.match(DESKTOP_TARGET);
  return target && DESKTOP_ACTION.test(text) ? target[0] : '';
}

export function desktopIntent(messages, { cuActive = false } = {}) {
  const users = userMessages(messages);
  const latest = users.at(-1);
  const previous = users.at(-2);
  const why = directlyRequestsDesktop(latest);
  if (why) return { allowed: true, why };
  if (cuActive && !latest?.source && CONTINUE_DESKTOP.test(userDirective(latest)) && directlyRequestsDesktop(previous)) {
    return { allowed: true, why: 'cu-session' };
  }
  return { allowed: false, why: '' };
}

export const isDesktopTool = (name) => /^computer_/.test(String(name || ''));

export const CU_NOT_REQUESTED = {
  error: '用户这次没有要求操控电脑，桌面操控（computer_*）不可用——它会抢前台、打断用户。'
    + '网页相关的事用 browser_*（browser_screenshot 截网页、browser_snapshot 看结构、browser_click / browser_type 操作页面）；'
    + '文件和命令用 read_file / run_command。确实只能在桌面软件里完成时，先用 ask_user 问用户是否允许操控电脑。',
  deniedBy: 'cu-intent'
};

export const CU_STOPPED_BY_USER = {
  error: '用户按了「停止操控」（ESC）：本回合桌面操控已被叫停，不要再调用 computer_*。'
    + '用不需要桌面操控的方式把任务做完（browser_* / 文件 / 命令），做不到就直接告诉用户还差哪一步需要他自己操作。',
  deniedBy: 'cu-stopped'
};

// 定时唤醒 / 后台任务事件回合：到点时用户可能正在用电脑、甚至正在打游戏，桌面操控会抢键鼠。
// 所以这两个来源的回合一律不给 computer_*；内置浏览器 browser_* 不动真实鼠标，照常可用。
export const WAKEUP_NO_DESKTOP = {
  error: '本回合是定时唤醒 / 后台任务事件，不给 computer_*（桌面操控会动用户的真实鼠标键盘，'
    + '这时用户可能正在用电脑或打游戏）。网页相关的事用 browser_*（内置浏览器，不动真实鼠标），'
    + '文件和命令用 read_file / run_command / edit_file；确实只能在桌面软件里完成的，把这一步写进回答，'
    + '等用户回来手动做或在正常对话里说一声。',
  deniedBy: 'wakeup-no-desktop'
};
