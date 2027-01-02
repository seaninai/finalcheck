// 工具调用过程人话化总结（纯函数，无 DOM / React 依赖）
// 为 ProcessTimeline 的每一条工具调用产出清爽、自然、双语的人话动作与精炼对象，
// 绝不在摘要行暴露裸 UUID、长绝对路径、大段命令代码或敏感输入明文。
// 原始工具名、完整参数与返回结果仍原样落库并在展开面板中完整保留。
import { t, getLanguage } from '../i18n/core.mjs';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const CONTAINS_UUID_RE = /\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/i;
const HEX_ID_RE = /^[0-9a-f]{24,}$/i;

const listSep = () => (getLanguage() === 'en' ? ', ' : '、');

function parseArgs(v) {
  if (v == null) return {};
  if (typeof v === 'object' && !Array.isArray(v)) return v;
  if (typeof v !== 'string') return {};
  const raw = v.trim();
  if (!raw) return {};
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

function oneLine(s, max = 64) {
  const str = String(s ?? '').replace(/\s+/g, ' ').trim();
  if (!str) return '';
  return str.length > max ? `${str.slice(0, max - 1)}…` : str;
}

function isUuidLike(s) {
  const str = String(s ?? '').trim();
  if (!str) return false;
  return UUID_RE.test(str) || HEX_ID_RE.test(str) || CONTAINS_UUID_RE.test(str);
}

function isCleanSummary(s) {
  const str = String(s ?? '').trim();
  if (!str) return false;
  if (/^[\[{]/.test(str) || /\{\s*"|"\s*:/.test(str)) return false;
  if (isUuidLike(str)) return false;
  // 拒绝把原始命令/绝对路径当摘要传进来；保留 AI 自己写的自然语言总结（无论中英文）
  if (/^(?:python3?|node|bash|sh|pwsh|powershell|cmd)\s+-[ce]\s/i.test(str)) return false;
  if (/^[A-Za-z]:\\[^\s]{24,}$/.test(str) || /^\/[^\s]{32,}$/.test(str)) return false;
  return true;
}

function baseName(p) {
  const norm = String(p ?? '').trim().replace(/\\/g, '/').replace(/\/+$/, '');
  if (!norm) return '';
  const idx = norm.lastIndexOf('/');
  return idx >= 0 ? norm.slice(idx + 1) : norm;
}

function formatLineRange(a) {
  const start = Number(a.start_line ?? a.startLine ?? a.offset);
  const end = Number(a.end_line ?? a.endLine);
  const limit = Number(a.limit);
  if (Number.isInteger(start) && start > 0) {
    if (Number.isInteger(end) && end >= start) return `#L${start}-${end}`;
    if (Number.isInteger(limit) && limit > 0) return `#L${start}-${start + limit - 1}`;
    return `#L${start}`;
  }
  return '';
}

function domainOf(raw) {
  const s = String(raw ?? '').trim();
  if (!s) return '';
  try {
    const withProto = /^[a-zA-Z][a-zA-Z\d+\-.]*:\/\//.test(s) ? s : `https://${s}`;
    const u = new URL(withProto);
    if (u.hostname) return u.hostname.replace(/^www\./i, '');
  } catch { /* 回退正则 */ }
  const m = s.match(/^(?:https?:\/\/)?(?:www\.)?([^/\s:?#]+)/i);
  return m ? m[1] : '';
}

function formatCoord(x, y) {
  if (typeof x === 'number' && Number.isFinite(x) && typeof y === 'number' && Number.isFinite(y)) {
    return `(${Math.round(x)}, ${Math.round(y)})`;
  }
  return '';
}

function make(icon, action, target = '', opts = {}) {
  return {
    icon,
    action,
    target: target || '',
    extra: opts.extra || '',
    added: opts.added,
    removed: opts.removed,
    monoTarget: Boolean(opts.monoTarget && target)
  };
}

/* ---------- 桌面操控（computer_*） ---------- */

function summarizeComputerSequenceSteps(steps) {
  if (!Array.isArray(steps) || !steps.length) return '';
  const counts = new Map();
  const order = [];
  const bump = (kind) => {
    if (!counts.has(kind)) order.push(kind);
    counts.set(kind, (counts.get(kind) || 0) + 1);
  };
  for (const step of steps) {
    const act = String(step?.action || '').toLowerCase();
    if (act === 'left_click' || act === 'click' || act === 'middle_click' || act === 'triple_click') bump('click');
    else if (act === 'double_click') bump('double_click');
    else if (act === 'right_click') bump('right_click');
    else if (act === 'drag' || act === 'left_click_drag') bump('drag');
    else if (act === 'move') bump('move');
    else if (act === 'scroll') bump('scroll');
    else if (act === 'type') bump('type');
    else if (act === 'key') bump('key');
    else if (act === 'wait') bump('wait');
    else bump('other');
  }
  const labelFor = (kind, n) => {
    switch (kind) {
      case 'click': return t('点击×{n}', { n });
      case 'double_click': return t('双击×{n}', { n });
      case 'right_click': return t('右键×{n}', { n });
      case 'drag': return t('拖拽×{n}', { n });
      case 'move': return t('移动×{n}', { n });
      case 'scroll': return t('滚动×{n}', { n });
      case 'type': return t('输入×{n}', { n });
      case 'key': return t('按键×{n}', { n });
      case 'wait': return t('等待×{n}', { n });
      default: return t('操作×{n}', { n });
    }
  };
  return order.slice(0, 4).map((k) => labelFor(k, counts.get(k))).join(listSep());
}

function describeComputerAction(a, r) {
  if (isCleanSummary(a.action_summary)) {
    return make('tool', oneLine(a.action_summary, 70));
  }
  const act = String(a.action || '').toLowerCase();
  const ref = typeof a.ref === 'string' && a.ref.trim() ? a.ref.trim() : '';
  const coord = formatCoord(a.x, a.y);

  switch (act) {
    case 'left_click':
    case 'click':
    case 'middle_click':
    case 'triple_click':
      return ref
        ? make('tool', t('点击控件 {ref}', { ref }))
        : make('tool', t('点击画面'), coord, { monoTarget: true });
    case 'double_click':
      return ref
        ? make('tool', t('双击控件 {ref}', { ref }))
        : make('tool', t('双击画面'), coord, { monoTarget: true });
    case 'right_click':
      return make('tool', t('右键点击'), ref || coord, { monoTarget: true });
    case 'drag':
    case 'left_click_drag': {
      const ref2 = typeof a.ref2 === 'string' && a.ref2.trim() ? a.ref2.trim() : '';
      if (ref && ref2) return make('tool', t('拖拽操作'), `${ref} → ${ref2}`, { monoTarget: true });
      if (a.x != null && a.x2 != null) return make('tool', t('拖拽画布'));
      return make('tool', t('拖拽操作'));
    }
    case 'move':
      return make('tool', t('移动鼠标'), ref || coord, { monoTarget: true });
    case 'scroll': {
      const dir = String(a.direction || '').toLowerCase();
      if (dir === 'up') return make('tool', t('向上滚动'));
      if (dir === 'down') return make('tool', t('向下滚动'));
      return make('tool', t('滚动画面'));
    }
    case 'type': {
      const len = typeof a.text === 'string' ? [...a.text].length : 0;
      return make('edit', t('输入文字'), len > 0 ? t('{n} 字', { n: len }) : '');
    }
    case 'key': {
      const keys = oneLine(a.keys || a.key || '', 28);
      return make('tool', keys ? t('按下按键 {keys}', { keys }) : t('按下按键'));
    }
    case 'focus': {
      const title = oneLine(a.window_title || a.windowTitle || a.title || r.title || r.foreground?.title || '', 36);
      return make('tool', title ? t('切换到「{title}」窗口', { title }) : t('切换前台窗口'));
    }
    default:
      return make('tool', t('操作桌面'));
  }
}

/* ---------- 终端命令（run_command）意图分类 ---------- */

function stripCommandPrefix(cmd) {
  let s = String(cmd || '').trim();
  for (let i = 0; i < 3; i += 1) {
    const next = s
      .replace(/^(?:cd|chdir|pushd|Set-Location)\s+(?:"[^"]*"|'[^']*'|[^\s;&|]+)\s*(?:&&|;)\s*/i, '')
      .replace(/^(?:[A-Z_][A-Z0-9_]*=(?:"[^"]*"|'[^']*'|[^\s]+)\s+)+/, '')
      .trim();
    if (next === s) break;
    s = next;
  }
  return s;
}

function extractScriptName(cmd) {
  if (/\s-(?:c|e|Command|EncodedCommand)\s/i.test(cmd)) return '';
  const m = cmd.match(/(?:^|\s)["']?([^\s"']+\.(?:mjs|cjs|js|ts|jsx|py|ps1|sh|bat|cmd))["']?(?:\s|$)/i);
  return m ? baseName(m[1]) : '';
}

function cleanFallbackCommand(cmd) {
  const firstLine = String(cmd || '').split(/\r?\n/)[0].trim();
  if (!firstLine) return '';
  const firstSeg = firstLine.split(/\s*(?:&&|\|\||;|\|)\s*/)[0].trim();
  const cleaned = firstSeg
    .replace(/["'][A-Za-z]:[\\/][^"']{16,}["']/g, '')
    .replace(/["']\/[^"']{20,}["']/g, '')
    .replace(CONTAINS_UUID_RE, '')
    .replace(/\s+/g, ' ')
    .trim();
  return oneLine(cleaned, 40);
}

function describeRunCommand(a) {
  const purpose = String(a.label || a.description || '').trim();
  if (isCleanSummary(purpose)) {
    return make('terminal', oneLine(purpose, 72));
  }

  const rawCmd = String(a.command || '').trim();
  if (!rawCmd) return make('terminal', t('执行终端命令'));
  const cmd = stripCommandPrefix(rawCmd);

  if (/\b(?:npm\s+(?:run\s+)?test|pnpm\s+(?:run\s+)?test|yarn\s+test|node\s+--test|pytest|vitest|jest|mocha|go\s+test|cargo\s+test|playwright\s+test|unittest)\b/i.test(cmd)) {
    return make('terminal', t('运行测试'));
  }
  if (/\b(?:npm\s+run\s+(?:lint|typecheck|check)|pnpm\s+(?:run\s+)?lint|yarn\s+lint|eslint|tsc\b|ruff|flake8|mypy|biome\s+check|cargo\s+(?:clippy|check))\b/i.test(cmd)) {
    return make('terminal', t('检查代码规范'));
  }
  if (/\b(?:npm\s+run\s+(?:build|dist|pack|package)|pnpm\s+(?:run\s+)?build|yarn\s+build|vite\s+build|webpack|electron-builder|cargo\s+build|go\s+build|mvn\s+package|gradle\s+build)\b/i.test(cmd)) {
    return make('terminal', t('构建打包项目'));
  }
  if (/\b(?:npm\s+(?:install|i|ci)|pnpm\s+(?:install|add|i)|yarn\s+(?:install|add)|pip3?\s+install|uv\s+(?:pip\s+install|sync|add)|poetry\s+install|cargo\s+add)\b/i.test(cmd)) {
    return make('terminal', t('安装项目依赖'));
  }
  if (/\bgit\s+(?:status|diff|log|branch|show|rev-parse|describe|remote\s+-v)\b/i.test(cmd)) {
    return make('terminal', t('查看代码改动'));
  }
  if (/\bgit\s+(?:commit|push|pull|add|merge|rebase|checkout|switch|fetch|clone|stash|cherry-pick|tag)\b/i.test(cmd)) {
    return make('terminal', t('提交或同步代码'));
  }
  if (/\b(?:curl|wget|Invoke-WebRequest|Invoke-RestMethod|iwr|irm)\b/i.test(cmd)) {
    return make('terminal', t('请求网络接口'));
  }
  if (/(?:^|[;&|]\s*)(?:start\s+|Start-Process\b|open\s+-a\b)|(?:\b(?:mspaint|calc|notepad|explorer|winword|excel|powerpnt)(?:\.exe)?\b)/i.test(cmd)) {
    return make('terminal', t('启动桌面应用'));
  }
  if (/(?:^|[;&|]\s*)(?:python3?|py|node|tsx|ts-node|pwsh|powershell|bash|sh)\b/i.test(cmd)) {
    const script = extractScriptName(cmd);
    return make('terminal', t('运行脚本'), script, { monoTarget: true });
  }
  if (/(?:^|[;&|]\s*)(?:cp|mv|rm|mkdir|rmdir|ls|dir|touch|find|tree|Copy-Item|Move-Item|Remove-Item|New-Item|Get-ChildItem|Rename-Item)\b/i.test(cmd)) {
    return make('terminal', t('整理文件'));
  }

  return make('terminal', t('执行终端命令'), cleanFallbackCommand(cmd), { monoTarget: true });
}

/* ---------- 未知 / MCP 工具兜底 ---------- */

function describeUnknownTool(name, a) {
  if (isCleanSummary(a.action_summary)) {
    return make('tool', oneLine(a.action_summary, 70));
  }
  const cleanedName = String(name || '')
    .replace(/^mcp_+/i, '')
    .replace(/_+/g, ' ')
    .trim();
  const action = cleanedName || t('执行操作');

  const preferred = ['title', 'name', 'query', 'url', 'path', 'file', 'goal', 'description', 'topic', 'prompt'];
  let target = '';
  let monoTarget = false;
  for (const key of preferred) {
    const v = a[key];
    if (typeof v !== 'string' || !v.trim()) continue;
    if (isUuidLike(v) || !isCleanSummary(v)) continue;
    if (key === 'path' || key === 'file') {
      target = baseName(v);
      monoTarget = true;
    } else if (key === 'url') {
      target = domainOf(v) || oneLine(v, 48);
      monoTarget = true;
    } else {
      target = oneLine(v, 48);
    }
    if (target) break;
  }
  return make('tool', action, target, { monoTarget });
}

/* ---------- 主入口 ---------- */

/**
 * 将工具调用条目转化为清爽的人话动作总结。
 * @param {object} entry 工具条目（含 name / args / result）
 * @param {{ running?: boolean }} [options]
 * @returns {{ icon: string, action: string, target: string, extra: string, added?: number, removed?: number, monoTarget: boolean }}
 */
export function describeToolActivity(entry, { running = false } = {}) {
  const e = entry && typeof entry === 'object' ? entry : {};
  const name = String(e.name || '').trim();
  const a = parseArgs(e.args);
  const r = e.result && typeof e.result === 'object' ? e.result : {};

  switch (name) {
    /* ---- 1. 桌面操控（computer_*） ---- */
    case 'computer_screenshot': {
      const title = oneLine(
        a.window_title || a.windowTitle || a.title
          || (a.target === 'window' ? (r.windowTitle || r.foreground?.title || '') : ''),
        36
      );
      if (title) return make('search', t('查看「{title}」窗口', { title }));
      if (a.region || a.target === 'region' || a.target === 'crop') return make('search', t('放大查看局部画面'));
      if (a.grid) return make('search', t('查看画面（坐标网格）'));
      return make('search', t('查看桌面画面'));
    }
    case 'computer_action':
      return describeComputerAction(a, r);
    case 'computer_sequence': {
      const steps = Array.isArray(a.steps) ? a.steps : [];
      if (isCleanSummary(a.action_summary)) {
        // AI 自己写了清晰人话（如「选油漆桶，点叶子内部填绿色」），直接纯净展示，不额外拼 click ×2 破坏语感
        return make('tool', oneLine(a.action_summary, 70));
      }
      const summary = summarizeComputerSequenceSteps(steps);
      const action = steps.length
        ? t('连续执行 {n} 步桌面操作', { n: steps.length })
        : t('执行连续桌面操作');
      return make('tool', action, summary);
    }
    case 'computer_list_windows':
      return make('list', t('查看已打开的窗口'));
    case 'computer_request_access': {
      const apps = Array.isArray(a.apps)
        ? oneLine(a.apps.filter(Boolean).map(String).join(listSep()), 48)
        : '';
      return make('shield', t('申请操作桌面应用'), apps);
    }
    case 'computer_wait':
      return make('tool', t('等待画面变化'));

    /* ---- 2. 终端命令 ---- */
    case 'run_command':
      return describeRunCommand(a);

    /* ---- 3. 文件与代码 ---- */
    case 'read_file': {
      const fname = baseName(a.path || a.file || r.path);
      const range = formatLineRange(a);
      const target = fname && range ? `${fname} ${range}` : fname;
      return make('file', running ? t('正在阅读文件') : t('阅读文件'), target, {
        extra: !range && r.totalLines != null ? t('{n} 行', { n: r.totalLines }) : '',
        monoTarget: true
      });
    }
    case 'edit_file':
      return make('edit', t('修改文件'), baseName(a.path || a.file || r.path), {
        added: r.added,
        removed: r.removed,
        monoTarget: true
      });
    case 'write_file':
      return make('file', t('写入文件'), baseName(a.path || a.file || r.path), {
        added: r.added,
        removed: r.removed,
        monoTarget: true
      });
    case 'grep_code':
    case 'search_files':
      return make('search', t('搜索代码'), oneLine(a.pattern || a.query || a.regex || a.text || '', 48), {
        monoTarget: true
      });
    case 'glob_files':
    case 'list_dir': {
      const raw = String(a.path || a.dir || a.pattern || '').trim();
      const target = raw.includes('*') ? oneLine(raw, 48) : baseName(raw);
      return make('list', t('浏览目录'), target, { monoTarget: true });
    }
    case 'view_image': {
      let target = '';
      if (typeof a.path === 'string' && a.path.trim()) {
        target = baseName(a.path);
      } else if (Array.isArray(a.paths) && a.paths.length) {
        const names = a.paths.map(baseName).filter(Boolean);
        target = names.length > 2
          ? `${names.slice(0, 2).join(listSep())} +${names.length - 2}`
          : names.join(listSep());
      }
      return make('file', t('查看图片'), target, { monoTarget: true });
    }
    case 'present_artifact':
      return make('file', t('展示成果'), baseName(a.path || a.file || r.path), { monoTarget: true });
    case 'capture_screenshot': {
      const raw = String(a.target || '').trim();
      const main = /^https?:\/\//i.test(raw) ? domainOf(raw) : baseName(raw);
      const suffix = `${a.page ? ` · p${a.page}` : ''}${a.time != null ? ` · ${a.time}s` : ''}`;
      return make('search', t('截取画面'), `${main}${suffix}`.replace(/^ · /, ''), { monoTarget: true });
    }

    /* ---- 4. 内置浏览器（browser_*） ---- */
    case 'browser_navigate':
    case 'browser_open':
      return make('search', t('打开网页'), domainOf(a.url || a.href || r.url), { monoTarget: true });
    case 'browser_click':
      return make('tool', isCleanSummary(a.action_summary) ? oneLine(a.action_summary, 70) : t('点击网页元素'));
    case 'browser_type':
    case 'browser_fill':
      return make('edit', isCleanSummary(a.action_summary) ? oneLine(a.action_summary, 70) : t('填写网页内容'));
    case 'browser_screenshot':
      return make('search', t('查看网页画面'));
    case 'browser_read':
    case 'browser_extract':
    case 'browser_get_text':
    case 'browser_snapshot':
      return make('book', t('读取网页内容'), domainOf(a.url || r.url), { monoTarget: true });
    case 'browser_scroll':
      return make('tool', t('滚动网页'));
    case 'browser_eval':
      return make('terminal', t('检查网页状态'));
    case 'browser_close':
      return make('tool', t('关闭网页标签'));

    /* ---- 5. 搜索、规划、子代理、体检与其它 ---- */
    case 'web_search':
      return make('search', t('联网搜索'), oneLine(a.query || a.q || a.keywords || '', 56));
    case 'web_fetch':
      return make('download', t('抓取网页'), domainOf(a.url || r.url), { monoTarget: true });
    case 'read_playbook': {
      const topic = oneLine(r.dir || a.topic || a.dir || a.name || '', 48);
      const file = String(a.file || r.file || '').trim();
      const target = file && file.toLowerCase() !== 'skill.md'
        ? (topic ? `${topic} · ${oneLine(file, 36)}` : oneLine(file, 48))
        : topic;
      return make('skill', t('查阅操作指南'), target, {
        extra: r.totalChars != null ? t('{n} 字符', { n: r.totalChars }) : ''
      });
    }
    case 'list_playbooks':
      return make('skill', t('查看可用技能'), r.total ? t('{n} 类', { n: r.total }) : '');
    case 'remember_project':
      return make('edit', t('记下项目约定'), oneLine(a.fact || a.text || a.note || '', 56));
    case 'todo_write':
      return make('list', t('更新任务清单'), Array.isArray(a.todos) ? t('{n} 项', { n: a.todos.length }) : '');
    case 'ask_user':
      return make('edit', t('向你确认信息'), oneLine(a.question || a.title || '', 56));
    case 'spawn_agent':
      return make('tool', t('派发子助手'), oneLine(a.description || a.prompt || '', 56), {
        extra: r.toolCount ? t('{n} 次工具', { n: r.toolCount }) : ''
      });
    case 'run_workflow':
      return make('tool', t('执行多步工作流'), oneLine(a.goal || a.name || '', 56));
    case 'audit_project':
    case 'get_report':
      return make('shield', t('体检扫描项目'), baseName(a.dir || a.path || ''), { monoTarget: true });
    case 'probe_target':
      return make('search', t('探测目标服务'), domainOf(a.url || a.target || '') || oneLine(a.url || a.target || '', 48), { monoTarget: true });
    case 'stress_target': {
      const host = domainOf(a.url || a.target || '') || oneLine(a.url || a.target || '', 40);
      const dur = a.duration ? ` · ${a.duration}s` : '';
      return make('stress', t('执行压力测试'), `${host}${dur}`.replace(/^ · /, ''), { monoTarget: true });
    }
    case 'download_gate':
      return make('download', t('检查依赖下载安全'), baseName(a.dir || a.path || ''), { monoTarget: true });
    case 'listener':
      return make('list', t('配置事件监听'), oneLine(a.name || a.repo || '', 48));

    /* ---- Super-Agent 调度工具（沿用既有中文标签） ---- */
    case 'session_overview':
      return make('list', t('总览会话'), a.projectId ? oneLine(a.projectId, 48) : t('全部工作区'));
    case 'session_detail':
      return make('file', t('查看会话'), isUuidLike(a.sessionId) ? '' : oneLine(a.sessionId || '', 48));
    case 'plan_create':
      return make('edit', t('新建计划'), oneLine(a.title || a.goal || '', 56));
    case 'plan_status':
      return make('list', t('查看计划'), isUuidLike(a.planId) ? '' : oneLine(a.planId || '', 48));
    case 'finish_plan':
      return make('edit', t('完成计划'), oneLine(a.summary || '', 56));
    case 'dispatch_task':
      return make('tool', t('派发任务'), oneLine(a.label || a.prompt || '', 56));
    case 'cancel_task':
      return make('tool', t('取消任务'), isUuidLike(a.taskId) ? '' : oneLine(a.taskId || '', 48));
    case 'resolve_task':
      return make('edit', t('结案任务'), oneLine(a.summary || a.status || '', 56));
    case 'answer_question':
      return make('edit', t('转达回答'), oneLine(a.answer || '', 56));
    case 'decide_approval':
      return make('shield', t('转达审批'), oneLine(a.decision || '', 48));
    case 'set_project_state':
      return make('edit', t('更新项目状态'), oneLine(a.note || a.state || '', 56));
    case 'steer_session':
      return make('edit', t('中途纠偏'), oneLine(a.message || '', 56));
    case 'stop_session':
      return make('shield', t('中止会话'), oneLine(a.reason || '', 56));
    case 'create_session':
      return make('edit', t('新建会话'), oneLine(a.title || '', 56));

    /* ---- 未知 / MCP 工具兜底 ---- */
    default:
      return describeUnknownTool(name, a);
  }
}
