// App 外壳的纯函数 / 常量（原先都内联在 App.jsx）：不依赖 React，不持有状态。
// 双语约定不变：这里只把 t() 放进函数体，调用时才读当前语言，绝不在模块级求值。
import { t } from '../i18n/core.mjs';

// 模型条目兼容 string 与 { id, contextWindow, maxOutputTokens, vision }：
// 模型设置保存的是对象，而会话配置/菜单只认 string 的 id（否则会把对象当 React child 渲染）
export const modelId = (m) => (typeof m === 'string' ? m.trim() : String(m?.id ?? '').trim());
export const modelIdsOf = (p) => (Array.isArray(p?.models) ? p.models : []).map(modelId).filter(Boolean);
export const modelEntriesOf = (p) => (Array.isArray(p?.models) ? p.models : [])
  .map((m) => (typeof m === 'string' ? { id: m.trim() } : (m && typeof m === 'object' ? { ...m, id: modelId(m) } : { id: '' })))
  .filter((m) => m.id);

/**
 * 把落库的模型标识（"providerId/model"，providerId 常是 p-mw7gt125-xtbip 这类内部 id）
 * 换成用户能看懂的名字，形如「openDesignM · deepseek-v4.1-flash-eco」。
 *
 * 为什么必须有这层：会话里存的是路由用的复合串，而界面上不该出现供应商内部 id
 * （2026-11-16 用户反馈「切换提示显示 p-mw7gt125-xtbip，不是名字」）。
 * 找不到供应商（配置被删/还没加载）时退回原始字符串，不做过度猜测。
 *
 * @param {string} raw  "providerId/model" 或裸 model
 * @param {Array<{id:string,name?:string}>} providers 配置里的供应商列表
 */
export function modelDisplayLabel(raw, providers = []) {
  const s = String(raw || '').trim();
  if (!s) return '';
  const slash = s.indexOf('/');
  if (slash < 0) return s; // 裸模型名：直接显示
  const providerId = s.slice(0, slash);
  const model = s.slice(slash + 1);
  const prov = (Array.isArray(providers) ? providers : []).find((p) => p && p.id === providerId);
  const name = (prov && String(prov.name || '').trim()) || providerId;
  return model ? `${name} · ${model}` : name;
}

// 队列 id / 粘贴块 id / 行数统计 / 长粘贴阈值（照 ZCode：≥8 行或 ≥1000 字符 → 收成「粘贴文本块」卡片）
export const nextQueueId = () => `q-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
export const nextPasteId = () => `p-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
export const countLines = (text) => String(text || '').replace(/\r\n?/g, '\n').replace(/\n$/, '').split('\n').length;
export const isLongPaste = (text) => {
  const str = String(text || '');
  if (!str.trim()) return false;
  return countLines(str) >= 8 || str.length >= 1000;
};

// 空态能力卡：直接对应我们自己的功能，不写死任何目录/端口
export const CAPABILITIES = [
  { id: 'audit', title: '代码体检', en: 'Audit', icon: 'shield', desc: '对当前项目跑 L1/L2/L3，结论带文件:行证据',
    prompt: '对当前项目做一次 L2 安全体检：先给目录概览，再按检查项跑，结论要带文件:行证据。' },
  { id: 'pentest', title: '渗透测试', en: 'Pentest', icon: 'radar', desc: '先侦察再按方法论跑最小验证集，不爆破',
    prompt: `我要做渗透测试，目标 URL 是：
（把目标地址补在这行后面）
先侦察端口/指纹，再按方法论跑最小验证集，不要爆破。` },
  { id: 'download', title: '下载闸安检', en: 'Download gate', icon: 'download', desc: '安装脚本、投毒、外呼、README 注入',
    prompt: '对当前项目做下载闸安检：安装脚本、投毒、外呼、README 注入。' },
  { id: 'workflow', title: '多 Agent 工作流', en: 'Workflow', icon: 'flow', desc: '分头查多个方向，最后汇总成一份结论',
    prompt: '用工作流分头查这个项目的三个方向：依赖与供应链、鉴权与越权、动态探测；最后汇总成一份结论。' },
  { id: 'report', title: '生成报告', en: 'Report', icon: 'report', desc: '跑体检并生成可预览的完整报告',
    prompt: '对当前项目跑一次体检，并生成可预览的完整报告。' },
  { id: 'explore', title: '自由执行', en: 'Free run', icon: 'terminal', desc: '看目录、读代码、跑命令，像 coding agent 一样',
    prompt: '先看一下当前项目的目录结构和 README，再用三句话告诉我这是个什么项目。' }
];

// 首次使用判定：没有供应商，或所有供应商都被禁用（enabled === false）
export const needsFirstRunSetup = (cfg) => !(Array.isArray(cfg?.providers) ? cfg.providers : []).some((p) => p?.enabled !== false);

// 示例体检结果 → 展示摘要（verdict + 发现数 + 前 3 条）
export function formatDemoAuditSummary(result, dir) {
  const verdict = result?.conclusion?.verdict || result?.verdict || t('未给出结论');
  const reason = result?.conclusion?.reason || result?.reason || '';
  const findings = Array.isArray(result?.findings) ? result.findings : [];
  const SEV_LABEL = { high: t('高危'), medium: t('中危'), low: t('低危') };
  const lines = findings.slice(0, 3).map((f) => {
    const sev = SEV_LABEL[f?.severity] || t('提示');
    const where = f?.file ? t('（{where}）', { where: `${baseName(f.file)}${f?.line ? `:${f.line}` : ''}` }) : '';
    return `- [${sev}] ${f?.checkId ? `${f.checkId} · ` : ''}${f?.message || f?.rule || t('未命名问题')}${where}`;
  });
  return [
    t('### 示例体检完成（L2）'),
    `${t('**结论：{verdict}**', { verdict })}${reason ? ` · ${reason}` : ''}`,
    t(findings.length > 3 ? '发现 **{n}** 条，先列前 3 条' : '发现 **{n}** 条', { n: findings.length }),
    lines.length ? lines.join('\n') : t('没有发现明显问题。'),
    t('> 示例目录：`{dir}`', { dir })
  ].join('\n\n');
}

// 用户消息里的附件块（发送时由 renderer 追加，模型可见；UI 显示成文件 chips）
export const splitAttachmentBlock = (content) => {
  const s = String(content || '');
  const m = s.match(/\n\n\[附件\]\n((?:- .+\n?)+)$/);
  if (!m) return { text: s, files: [] };
  return {
    text: s.slice(0, m.index),
    files: m[1].split('\n').filter((l) => l.startsWith('- ')).map((l) => l.slice(2).trim())
  };
};
export const baseName = (p) => String(p || '').split(/[\\/]/).pop();

// /workflow 会展开成一段工程指令发给模型；聊天里只显示「Workflow + 任务」，原始指令折叠可查
// 新文案先让模型判断任务形状；旧会话仍以老前缀开头，解析时两种都要认（否则历史消息标题/正文露指令原文）
// 0.26：统一成一张流程图（nodes），不再让模型在 steps / script 里二选一；0.25 及以前的两种前缀照样认
export const WF_PROMPT_PREFIX = '用 run_workflow 画一张流程图（nodes）来做';
export const WF_PROMPT_PREFIX_V025 = '先判断任务形状，再决定表示方式（二选一，互斥）';
export const WF_PROMPT_PREFIX_LEGACY = '请用 run_workflow 组织一次多 agent 工作流';
const isWorkflowPrompt = (s) => s.startsWith(WF_PROMPT_PREFIX) || s.startsWith(WF_PROMPT_PREFIX_V025) || s.startsWith(WF_PROMPT_PREFIX_LEGACY);
export const parseWorkflowPrompt = (content) => {
  const s = String(content || '');
  if (!isWorkflowPrompt(s)) return null;
  const m = s.match(/\n任务：([\s\S]*)$/);
  return { task: (m?.[1] || '').trim() };
};

// 会话标题展示：把技能/工作流的内部指令原文折成可读形式（老会话也立即变干净）
export const prettyTitle = (text) => {
  const s = String(text || '').replace(/\n\n\[附件\][\s\S]*$/, '').trim();
  const skill = s.match(/^\[技能\]\s*([^（(]+)/);
  if (skill) return `✦ ${skill[1].trim().slice(0, 24)}`;
  if (s.startsWith(WF_PROMPT_PREFIX) || s.startsWith(WF_PROMPT_PREFIX_V025)) {
    const task = s.match(/\n任务：([^\n]+)/);
    return `Workflow · ${(task?.[1] || t('多 agent 工作流')).trim().slice(0, 24)}`;
  }
  return s;
};

// ---- 技能展开段（纯函数，便于单测） ----
// expandSkill() 会把用户输入的 /ssrf 展开成固定句式（发给模型）：
//   [技能] <中文名>（playbook <id>）—— 请先调用 read_playbook(topic="<id>") 加载方法论，再严格按手册执行。
// 聊天里不该露这段内部指令，所以在这里解析回「名称 + id」并把它从正文里摘掉。
// 正则说明：名称可含中文/空格/括号，故名称用惰性 [\s\S]*? 并锚定「（playbook 」；
// id 优先取 topic="..." 引号内的值（比括号里的 id 更可靠，名称里的括号不会污染它）；
// 段首空白一并吃掉，段后空白留给后续正文，最后再规整一次空白（不动普通消息）。
export const SKILL_SEGMENT_RE = /[ \t]*\[技能\]\s*([\s\S]*?)（playbook\s+([^）]*?)）——\s*请先调用\s*read_playbook\(topic="([^"]*)"\)\s*加载方法论，再严格按手册执行。/g;
export const buildSkillSegment = (s) => `[技能] ${s.cn}（playbook ${s.id}）—— 请先调用 read_playbook(topic="${s.id}") 加载方法论，再严格按手册执行。`;

// slash 菜单里的技能描述：英文界面优先用 SKILL.md frontmatter 的 descriptionEn，
// 缺英文（旧手册 / frontmatter 坏）时回退中文 description；zh 界面始终用中文。
// 外部技能（~/.agents/skills 里别人写的）没有中文版时，中文界面照样显示它的原文
// —— 我们没法替第三方技能造中文翻译，硬塞「触发描述当标签」只会更糊涂。
export const skillDescription = (skill, lang) => {
  const en = String(skill?.descriptionEn || '').trim();
  if (lang === 'en' && en) return en;
  return String(skill?.description || '');
};

// 技能条目的菜单分组标签（仿 Claude Code 的 Commands / Custom commands / Skills 分节）：
//   methodology → 内置方法论（web-vuln 01-40 / dev-fix 41-50）
//   own         → FC 自带技能（desktop/skills：browser-use / computer-use）
//   project     → 项目级技能（<项目>/.finalcheck/skills）
//   external    → ~/.agents/skills 等跨 agent 互通文件夹里的第三方技能
// 分组的实际意义：外部文件夹可能塞进几十套别人的技能，绝不能跟"本产品的命令"混在一屏；
// 而且 /browser-use（自带）与 /fc-browser-use（外部同名副本）必须一眼能分。
export const SKILL_GROUPS = Object.freeze([
  { id: 'methodology', label: '方法论' },
  { id: 'own', label: '自带技能' },
  { id: 'project', label: '项目技能' },
  { id: 'external', label: '外部技能' }
]);

export const skillGroupOf = (skill) => {
  const scope = String(skill?.scope || '');
  const origin = String(skill?.origin || '');
  if (scope === 'builtin') return 'methodology';
  if (scope === 'project') return 'project';
  if (origin === 'common') return 'external';
  if (origin === 'own' || scope === 'user') return 'own';
  return 'methodology';
};

// 稳定排序键：命令用固定数组序（用户心智里 /compact 排第一），
// 方法论按编号数值（01→40），其余按 name 的 code-unit 序（不用 localeCompare，避免随系统语言变）。
//
// 注意：比较对象可能是「原始技能」也可能是「菜单条目」。
// 菜单条目只有 group 字段（没有 scope/origin），所以要优先吃 group——
// 0.32.9 第一版就是漏了这点：比较器对菜单条目调 skillGroupOf 全落回 methodology，
// 分组排序形同虚设（测试直接抓到）。
const groupKeyOf = (x) => {
  const explicit = String(x?.group || '');
  if (explicit && SKILL_GROUPS.some((g) => g.id === explicit)) return explicit;
  return skillGroupOf(x);
};
const nameKey = (s) => String(s || '').toLowerCase();
export const compareSkillsForMenu = (a, b) => {
  const ga = SKILL_GROUPS.findIndex((g) => g.id === groupKeyOf(a));
  const gb = SKILL_GROUPS.findIndex((g) => g.id === groupKeyOf(b));
  if (ga !== gb) return ga - gb;
  // 内置方法论：编号必须按数值排（01,02,…,10），字符串序会把 10 排到 02 前面
  const na = Number.parseInt(String(a?.id || ''), 10);
  const nb = Number.parseInt(String(b?.id || ''), 10);
  const aNum = Number.isFinite(na) && /^\d+$/.test(String(a?.id || '').trim());
  const bNum = Number.isFinite(nb) && /^\d+$/.test(String(b?.id || '').trim());
  if (aNum && bNum && na !== nb) return na - nb;
  if (aNum !== bNum) return aNum ? -1 : 1; // 编号技能排在无编号技能前面
  const byName = nameKey(a?.name) < nameKey(b?.name) ? -1 : nameKey(a?.name) > nameKey(b?.name) ? 1 : 0;
  return byName || (nameKey(a?.id) < nameKey(b?.id) ? -1 : nameKey(a?.id) > nameKey(b?.id) ? 1 : 0);
};

// 菜单条目构造（纯函数，便于单测）：
// 组顺序固定 = 命令 → 方法论 → 自动化技能 → 项目技能 → 自带技能 → 外部技能。
// 搜索时组内仍是稳定序，不因命中数量变化而乱跳。
export const buildSlashItems = ({ commands = [], skills = [], lang = 'zh', query = '' } = {}) => {
  const q = String(query || '').trim().toLowerCase();
  const cmdItems = commands.map((c, i) => ({
    type: 'command', id: c.id, name: c.name, cn: c.cn,
    // 命令文案是中文原文，渲染时走 t()；descriptionEn 只用于英文界面的搜索命中
    description: c.description || '', descriptionEn: c.descriptionEn || '',
    descriptionZh: c.cn || '', order: i, group: 'command'
  }));
  const skillItems = skills.map((s, i) => ({
    type: 'skill', id: s.id, name: s.name, cn: s.cn,
    description: skillDescription(s, lang),
    descriptionEn: s.descriptionEn || '',
    descriptionZh: s.description || '',
    order: i, group: skillGroupOf(s)
  }));
  const all = [...cmdItems, ...skillItems.slice().sort(compareSkillsForMenu)];
  const hit = all.filter((i) => !q
    || nameKey(i.name).includes(q)
    || nameKey(i.cn).includes(q)
    || nameKey(i.description).includes(q)
    || nameKey(i.descriptionEn).includes(q)
    || nameKey(i.descriptionZh).includes(q));
  // slice 必须发生在排序之后：以前先 slice(0,50) 再拼，85 条里第 51 位的 fc-browser-use 直接看不见
  return hit;
};

export const tidySkillRemoval = (s) => String(s || '')
  .replace(/[ \t]{2,}/g, ' ')
  .replace(/[ \t]+\n/g, '\n')
  .replace(/\n[ \t]+/g, '\n')
  .replace(/\n{3,}/g, '\n\n')
  .trim();

export const parseSkillSegments = (content) => {
  const source = String(content || '');
  const skills = [];
  // String.replace 每次从 lastIndex 0 开始，这里显式归零，避免全局正则被外部复用时串状态
  SKILL_SEGMENT_RE.lastIndex = 0;
  const stripped = source.replace(SKILL_SEGMENT_RE, (full, name, idInParen, topic) => {
    const id = String(topic || idInParen || '').trim();
    skills.push({ name: String(name || '').trim() || id, id });
    return ' ';
  });
  if (!skills.length) return { skills, text: source, tokenText: source };
  SKILL_SEGMENT_RE.lastIndex = 0;
  // tokenText：把展开段还原成 /id，供复制/编辑用；重发时再由 expandSkill 展开
  const tokenText = tidySkillRemoval(source.replace(SKILL_SEGMENT_RE, (full, name, idInParen, topic) => ` /${String(topic || idInParen || '').trim()} `));
  return { skills, text: tidySkillRemoval(stripped), tokenText };
};

export const IMG_EXT_RE = /\.(png|jpe?g|gif|webp|svg|bmp)$/i;

// 图片预览统一入口：磁盘路径 → artifactRead 拿 dataURL（不依赖内存 File/blob 生命周期），
// 展示前用 canvas 把最长边压到 ≤480px，避免把 20MB 原图 base64 塞进 React state。
export const MAX_PREVIEW_DIM = 480;
export function shrinkImageDataUrl(dataUrl, maxDim = MAX_PREVIEW_DIM) {
  return new Promise((resolve) => {
    try {
      const img = new Image();
      img.onload = () => {
        try {
          const w = img.naturalWidth || img.width || 0;
          const h = img.naturalHeight || img.height || 0;
          if (!w || !h || Math.max(w, h) <= maxDim) return resolve(dataUrl);
          const scale = maxDim / Math.max(w, h);
          const cw = Math.max(1, Math.round(w * scale));
          const ch = Math.max(1, Math.round(h * scale));
          const canvas = document.createElement('canvas');
          canvas.width = cw;
          canvas.height = ch;
          const ctx = canvas.getContext('2d');
          if (!ctx) return resolve(dataUrl);
          ctx.drawImage(img, 0, 0, cw, ch);
          resolve(canvas.toDataURL('image/jpeg', 0.85));
        } catch { resolve(dataUrl); }
      };
      img.onerror = () => resolve(dataUrl); // 解码失败交给调用方决定占位/重试
      img.src = dataUrl;
    } catch { resolve(dataUrl); }
  });
}

export async function previewFromPath(y, p) {
  if (!p || !IMG_EXT_RE.test(String(p))) return null;
  try {
    const r = await y?.artifactRead?.(p);
    if (!r?.dataUrl) return null;
    return await shrinkImageDataUrl(r.dataUrl);
  } catch { return null; }
}

// / 技能展开：/workflow 展开成工程指令，其它 /token 逐个展开成 read_playbook 指令（纯文本变换）。
export const expandSkill = (text, skills) => {
  const raw = String(text || '');
  // /workflow 出现在任意位置都生效：把命令本身拿掉，剩下的全文当任务
  if (/(^|\s)\/workflow(?=\s|$)/i.test(raw)) {
    const task = raw.replace(/(^|\s)\/workflow(?=\s|$)/gi, ' ').replace(/\s+/g, ' ').trim();
    return `${WF_PROMPT_PREFIX}，不要问用户怎么拆，你自己判断：
- 每个节点默认是一个独立上下文的子代理：id / name / role / prompt / depends_on。只有一条规则：depends_on 决定谁等谁——互不依赖的写 depends_on: [] 会同时跑，上游结果引擎会自动附进下游的 prompt。每个 prompt 必须自包含（要做什么、输入是什么、交付什么）。
- 数量要等上游结果才知道时（按清单逐个处理、循环到满足条件、条件分支、纯计算汇总），在同一张图里用特殊节点：type=fanout（over 写上游节点 id）/ loop / if / aggregate / gate / verify / report。
- 每个节点都要给 name，且必须是职位名（4-10 字，如「SQL 注入审查员」「依赖供应链专员」「交付报告主编」）；不许写「步骤 1」「分析」「检查」这种序号名或泛词。
拿到各节点结果后再汇总成一份结论——不要只列计划，也不要用文字模拟并行。${task ? `\n任务：${task}` : ''}`;
  }
  // 技能 token 可以嵌在正文里：逐个展开成 read_playbook 指令，保留其它文字
  return raw.replace(/(^|\s)\/([a-z0-9][a-z0-9-]*)(?=\s|$)/gi, (full, space, name) => {
    const s = (Array.isArray(skills) ? skills : []).find((x) => String(x.name).toLowerCase() === String(name).toLowerCase());
    if (!s) return full;
    return `${space}${buildSkillSegment(s)}`;
  });
};

// ---- 附件读取（浏览器 FileReader；纯工具函数） ----
export const readBase64 = (file) => new Promise((resolve, reject) => {
  const r = new FileReader();
  r.onload = () => resolve(String(r.result || '').split(',')[1] || '');
  r.onerror = () => reject(r.error);
  r.readAsDataURL(file);
});
// 粘贴/拖入的图片直接转 data URL（blob: URL 会随源 File 生命周期失效，导致 chip 显示破图）
export const fileToDataUrl = (file) => new Promise((resolve, reject) => {
  const r = new FileReader();
  r.onload = () => resolve(String(r.result || ''));
  r.onerror = () => reject(r.error || new Error('读取图片失败'));
  r.readAsDataURL(file);
});

export const fmtTokens = (n) => {
  const v = Number(n) || 0;
  if (v >= 1e6) return `${(v / 1e6).toFixed(v >= 1e7 ? 0 : 1)}M`;
  if (v >= 1000) return `${(v / 1000).toFixed(v >= 1e5 ? 0 : 1)}K`;
  return String(Math.round(v));
};

export const relTime = (ts) => {
  if (!ts) return '';
  const d = Date.now() - ts;
  if (d < 60e3) return t('刚刚');
  if (d < 3600e3) return `${Math.floor(d / 60e3)}m`;
  if (d < 86400e3) return `${Math.floor(d / 3600e3)}h`;
  if (d < 7 * 86400e3) return `${Math.floor(d / 86400e3)}d`;
  return new Date(ts).toLocaleDateString('zh-CN', { month: 'numeric', day: 'numeric' });
};

// 输入框下方的思考强度档位 / slash 命令（文案是中文原文，渲染时经 t() 查词典）
export const EFFORTS = [
  { v: 'default', label: 'Default', desc: '跟随模型默认' },
  { v: 'low', label: 'Low', desc: '更快，思考更少' },
  { v: 'medium', label: 'Medium', desc: '平衡' },
  { v: 'high', label: 'High', desc: '更深入' },
  { v: 'max', label: 'Max', desc: '最大思考强度（默认）' }
];
export const COMMANDS = [
  {
    type: 'command', id: 'compact', name: 'compact', cn: '压缩上下文',
    description: '把当前对话压成摘要，后续只带摘要 + 最近 6 条',
    descriptionEn: 'Compress the conversation into a summary; later turns carry the summary plus the last 6 messages'
  },
  {
    type: 'command', id: 'wake', name: 'wake', cn: '定时唤醒',
    description: '例如 /wake 25m 看一下网课进度 —— 到点自动起一个只读回合',
    descriptionEn: 'e.g. /wake 25m check the course progress — fires a read-only turn when the timer hits'
  },
  {
    // 0.37.0：监听器 —— 有新内容才叫 AI（定时唤醒是到点就叫）。
    type: 'command', id: 'watch', name: 'watch', cn: '监听器',
    description: '盯一个来源，有新内容就在这个会话里叫 AI 看：/watch issues owner/repo 盯新 issue；/watch run 10m -- 命令',
    descriptionEn: 'Watch a source and wake the AI here when something new appears: /watch issues owner/repo (new issues), /watch run 10m -- command'
  },
  {
    type: 'command', id: 'workflow', name: 'workflow', cn: '多 agent 工作流',
    description: '你自己写步骤，引擎按依赖并行调度多个子代理',
    descriptionEn: 'You write the steps; the engine schedules sub-agents in parallel by dependency'
  },
  {
    // 0.35.2：/long 之前只能靠 App.jsx 里的行内正则识别，斜杠菜单看不到它，
    // 等于「功能存在但用户不知道能用」。加进 COMMANDS 才有发现性。
    // 注意：说明里不要写出「取消、/long resume」这种紧跟在 …t( 之后的形状 ——
    // i18n 闸门用 /t\(\s*(['"])…/ 扫源码，跨行会把后面的中文串误当成 t() 的 key。
    type: 'command', id: 'long', name: 'long', cn: '长任务后台跑',
    description: '把长任务交给后台跑；输入 list 看进度、cancel 按编号取消、resume 核对后继续',
    descriptionEn: 'Run a long task in the background; list to inspect, cancel by id, resume after reviewing'
  }
];

/**
 * 解析 `/wake <延时> <要做的事>`。
 * 纯函数（无 React / 无 IO），便于单测。
 *
 * 为什么要命令形式而先不做设置页列表：
 *   用户的真实用法是「一句话就定」——「25 分钟后叫我再看一眼」。
 *   让他去设置页填表单反而多几步。命令形式还能直接复用会话上下文。
 *
 * @returns {{ok:true, delay:string, prompt:string, repeat:number} | {ok:false, error:string}}
 */
export function parseWakeCommand(text) {
  const raw = String(text ?? '').trim();
  // 允许 `/wake` 与「wake」两种写法；命令本身的识别由调用方做，这里只解参数
  const body = raw.replace(/^\/?wake\s*/i, '').trim();
  if (!body) return { ok: false, error: '用法：/wake 25m 看一下网课进度（延时必须带单位）' };
  const parts = body.split(/\s+/);
  const delay = parts[0] || '';
  const prompt = parts.slice(1).join(' ').trim();
  if (!prompt) return { ok: false, error: '请说明到点要做什么：/wake 25m 看一下网课进度' };
  // repeat 语法：末尾写 `repeat=N`（N 为次数，-1 为无限），例如 /wake 25m 看进度 repeat=3
  const repeatMatch = prompt.match(/\s+repeat=(-?\d+)\s*$/i);
  let repeat = 0;
  let cleanPrompt = prompt;
  if (repeatMatch) {
    repeat = Number(repeatMatch[1]);
    cleanPrompt = prompt.slice(0, repeatMatch.index).trim();
  }
  if (!cleanPrompt) return { ok: false, error: '去掉 repeat 参数后没有任务描述了' };
  return { ok: true, delay, prompt: cleanPrompt, repeat };
}

// 「间隔」的样子（判断 /watch 里哪个 token 是间隔用）：必须带单位，和主进程的解析口径一致
const WATCH_EVERY_TOKEN = /^\d+(?:\.\d+)?(?:d|h|m|s|分钟|小时|天|秒)+$/i;

/**
 * 解析 `/watch` 的四种用法（纯函数，便于单测）：
 *   /watch issues <owner/repo 或链接> [间隔] [标签…]   盯仓库的新 issue
 *   /watch run <间隔> [--] <命令>                       定时跑一条命令（间隔可省，默认 5 分钟）
 *   /watch list                                        列本会话的监听器
 *   /watch stop <id|all>                               删掉一个 / 全部
 *
 * 第二个 token 是间隔还是标签，按「是不是带单位的时长」判断——用户不会把标签写成 10m，
 * 而且写错了主进程会明确报错（间隔太短 / 看不懂的延时），不用在这里猜。
 * @returns {{ok:true, action:'list'} | {ok:true, action:'stop', id:string} |
 *   {ok:true, action:'add', type:'github-issues', repo:string, every:string, labels:string} |
 *   {ok:true, action:'add', type:'command', command:string, every:string} | {ok:false, error:string}}
 */
export function parseWatchCommand(text) {
  const body = String(text ?? '').trim().replace(/^\/?watch\s*/i, '').trim();
  if (!body) return { ok: false, error: '用法：/watch issues owner/repo（盯新 issue）｜/watch run 10m -- 命令｜/watch list｜/watch stop <id|all>' };
  const tokens = body.split(/\s+/);
  const action = (tokens[0] || '').toLowerCase();
  const rest = tokens.slice(1);
  if (action === 'list') return { ok: true, action: 'list' };
  if (action === 'stop' || action === 'cancel' || action === 'remove') {
    if (!rest[0]) return { ok: false, error: '要停哪个？先 /watch list 看 id，或 /watch stop all' };
    return { ok: true, action: 'stop', id: rest[0].toLowerCase() === 'all' ? 'all' : rest[0] };
  }
  if (action === 'issues' || action === 'issue') {
    if (!rest[0]) return { ok: false, error: '要盯哪个仓库？/watch issues owner/repo，也可以直接贴 GitHub 链接' };
    const every = rest[1] && WATCH_EVERY_TOKEN.test(rest[1]) ? rest[1] : '';
    const labels = rest.slice(every ? 2 : 1).join(' ');
    return { ok: true, action: 'add', type: 'github-issues', repo: rest[0], every, labels };
  }
  if (action === 'run' || action === 'command' || action === 'cmd') {
    // 间隔可以省（默认 5 分钟）：省了就整个当成命令。/watch run 只支持单行命令。
    const hasEvery = rest[0] && WATCH_EVERY_TOKEN.test(rest[0]);
    const every = hasEvery ? rest[0] : '';
    const command = rest.slice(hasEvery ? 1 : 0).join(' ').replace(/^\s*--\s*/, '').trim();
    if (!command) return { ok: false, error: '要定时跑什么命令？/watch run 10m -- git fetch --dry-run' };
    return { ok: true, action: 'add', type: 'command', command, every };
  }
  return { ok: false, error: `不认识的 /watch 用法：${action}（可用 issues / run / list / stop）` };
}

/** 「每 N 分钟」的界面文案（中英共用；纯函数便于测） */
export function formatEvery(ms, translate) {
  const tr = typeof translate === 'function' ? translate : (s) => s;
  const minutes = Math.round(Number(ms) / 60_000);
  if (!Number.isFinite(minutes) || minutes < 1) return tr('每 1 分钟');
  if (minutes < 60) return tr('每 {n} 分钟', { n: minutes });
  const hours = Math.floor(minutes / 60);
  const rem = minutes % 60;
  if (hours < 24) return rem ? tr('每 {n} 小时 {m} 分钟', { n: hours, m: rem }) : tr('每 {n} 小时', { n: hours });
  return tr('每 {n} 天', { n: Math.floor(hours / 24) });
}

/** 「多久以前」的界面文案 */
export function formatAgo(ms, translate) {
  const tr = typeof translate === 'function' ? translate : (s) => s;
  const n = Number(ms);
  if (!Number.isFinite(n) || n <= 0) return '';
  const sec = Math.round(n / 1000);
  if (sec < 60) return tr('刚刚');
  const min = Math.floor(sec / 60);
  if (min < 60) return tr('{n} 分钟前', { n: min });
  const hours = Math.floor(min / 60);
  if (hours < 24) return tr('{n} 小时前', { n: hours });
  return tr('{n} 天前', { n: Math.floor(hours / 24) });
}
