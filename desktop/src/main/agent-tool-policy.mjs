// 越界「问用户」与会话级授权的记账逻辑（从 agent-tools.mjs 原样搬出，纯搬迁 + re-export）。
// 只放不依赖闭包的纯逻辑 / 常量；本模块**不得** import './agent-tools.mjs'（会成环）。
// agent-tools.mjs 仍按老路径导出同名符号，POLICY_SESSION_GRANTS 单例只此一份。

// ---- 0.33.9 越界改成「问用户」而不是直接拒绝 ----
// 用户：「不要直接拒绝 llm，比如他要读你的私钥，这个时候应该经过用户同意就行；我想让他直接部署到服务器，这也限制就会很麻烦」。
// 能问的：敏感路径（私钥、.ssh、凭据）、项目外路径、删除/改名项目外或敏感文件。
// 不能问、照旧拒绝的：只读模式、路径无效、文件名非法、灾难命令黑名单（格式化磁盘 / 关机 / 改防火墙这类）。
// 没有提问通道（子代理、工作流 gate）时照旧拒绝，但告诉模型要回到主对话请用户同意。
export const ESCALATABLE_RULES = new Set(['sensitive', 'outside', 'sensitive-path', 'path-outside', 'destructive-outside', 'destructive-sensitive']);
export function isEscalatable(check) {
  return !!check && check.ok === false && ESCALATABLE_RULES.has(check.matchedRule);
}
// 「这个会话都允许」的记忆：createAgentTools 每回合重建，所以放在模块级，按会话分
export const POLICY_SESSION_GRANTS = new Map(); // sessionId -> Set<key>
/**
 * 会话级授权的记账键。
 *
 * 0.34.0 修两个真缺陷（都有实测复现）：
 *  ① **读权限会顺带放开写**：旧实现把 rule 归成 sensitive / destructive / outside 三类，
 *     整个 `sensitive` 桶共用一个键 → 「允许读这把私钥」之后 `write_file` 覆盖它
 *     **不再问、直接写进去**（实测：文件被改成模型内容）。
 *     现在按动作分成 read / write / exec 三个互不相通的桶。
 *  ② **命令类授权按整条命令原文记账**：部署时十条 ssh/scp 写法各异，等于每条都要问一次。
 *     现在命令类只按「程序名 + 命中的那个路径」记账。
 *
 * 0.34.1 修第三个真缺陷（用户截图实证）：
 *  ③ **按完整文件路径记账 → 同目录兄弟文件各问一遍**。
 *     用户点了 12 次「这个会话都允许」之后，AI 读同一目录下的 validate.mjs / draft.mjs / review.mjs
 *     还是弹三张卡（截图里那三条 Your input is needed）。这属于「完全不痛不痒的」询问，纯噪音。
 *     现在：对**项目外**（outside / path-outside）按**目录**记账，授权一个目录就覆盖它下面所有文件；
 *     敏感路径仍按具体文件记账（私钥目录里允许一把不该顺带放开另一把）。
 *
 * 键的形态：`<kind>|<mode>|<路径或目录>`，命令类再加程序名：`<kind>|exec|<程序名>|<路径>`。
 * 路径统一小写、反斜杠归一成正斜杠（Windows 大小写不敏感）。
 */
export function policyGrantKey(rule, target, { mode = null, program = '', root = '' } = {}) {
  const ruleText = String(rule || '');
  const kind = /sensitive/.test(ruleText) ? 'sensitive' : /destructive/.test(ruleText) ? 'destructive' : 'outside';
  const act = mode || (/destructive/.test(ruleText) ? 'write' : 'read');
  const prog = String(program || '').replace(/\\/g, '/').toLowerCase();
  const norm = String(target || '').replace(/\\/g, '/').toLowerCase();

  // 项目外（且非命令类、非删除）：**退到目标所在的父目录**记账。
  // 为什么不是"项目根下的第一层"：项目外文件根本不在项目根之下，那个判断永远不成立
  // （第一版就是这么写的，测试立刻抓到：同目录兄弟文件仍然各问一遍）。
  // 改成"父目录"后：D:/other/lib/validate.mjs 与 .../draft.mjs 共用一个键 D:/other/lib。
  // 敏感路径不退 —— 那是凭据，逐把钥匙授权才安全。
  // 删除类（destructive）不退 —— 删整个目录比读整个目录危险得多，必须逐个确认。
  if (kind === 'outside' && !prog) {
    const i = norm.lastIndexOf('/');
    const dir = i > 0 ? norm.slice(0, i) : norm;
    return `${kind}|${act}|${dir}`;
  }
  void root;
  return prog ? `${kind}|${act}|${prog}|${norm}` : `${kind}|${act}|${norm}`;
}
/**
 * 命令类授权用的「程序名」：命令段里的第一个词（去掉引号、转成小写、剥掉 .exe）。
 * 复合命令（`a && b`）取第一段的程序名——语义上「我允许你用 ssh 拿这把 key」就够了，
 * 具体对哪台机器做什么由用户自己在对话里把关。
 *
 * 0.34.0：ssh 家族归成一个桶。部署一次要交替用 ssh / scp / rsync / sftp，
 * 逐个程序记账等于每次部署都多问三遍——而用户的授权意图本来就是「这个会话可以用这把钥匙连服务器」。
 */
const REMOTE_PROGRAMS = new Set(['ssh', 'scp', 'sftp', 'rsync', 'ssh-add', 'ssh-keygen', 'ssh-copy-id', 'plink', 'pscp']);
export function commandProgramKey(command) {
  const first = String(command || '').split(/&&|\|\||[;|&\n]/)[0].trim();
  const quoted = /^"([^"]+)"/.exec(first) || /^'([^']+)'/.exec(first);
  const head = quoted ? quoted[1] : (first.split(/\s+/)[0] || '');
  const prog = head.replace(/^.*[\\/]/, '').replace(/\.exe$/i, '').toLowerCase();
  return REMOTE_PROGRAMS.has(prog) ? 'remote-shell' : prog;
}
export function resetPolicyGrants(sessionId = null) {
  if (sessionId == null) POLICY_SESSION_GRANTS.clear(); else POLICY_SESSION_GRANTS.delete(String(sessionId));
}
/** 给用户看的问题：说清楚 AI 要碰什么、为什么危险，让用户能判断 */
export function policyAskQuestion({ rule, target, reason, tool, command = '' }) {
  const what = command ? `运行命令：\n${String(command).slice(0, 400)}` : `${tool === 'read_file' || tool === 'list_dir' || tool === 'grep_code' || tool === 'glob_files' ? '读取' : '写入'}：${String(target || '').slice(0, 200)}`;
  const why = /sensitive/.test(rule)
    ? '这是敏感文件（私钥 / 凭据 / 登录信息之类）。只在你清楚 AI 要拿它做什么时才允许，比如用你的密钥部署到你自己的服务器。'
    : /destructive/.test(rule)
      ? '这会删除或改名项目外面的文件，删了可能找不回来。'
      : '这在当前项目外面。';
  // 原拦截理由里的「禁止访问」在问卡里自相矛盾，只留命中的规则名
  const hit = String(reason || '').replace(/禁止访问|已拒绝/g, '').trim().slice(0, 200);
  return `AI 想${what}\n\n${why}${hit ? `\n（触发规则：${hit}）` : ''}`;
}
export const POLICY_ASK_OPTIONS = [{ label: '允许这一次' }, { label: '这个会话都允许' }, { label: '不允许' }];
