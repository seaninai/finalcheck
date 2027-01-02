// 过程时间线纯逻辑分组与摘要（无 React 依赖，便于单测直接调用）
// 所有面向用户的展示文案均经由 i18n core 的 t(...) 输出，保证纯单一语言、零中英混排。
import { t } from '../i18n/core.mjs';

const EXPLORE_TOOLS = new Set([
  'read_file',
  'grep_code',
  'glob_files',
  'list_dir',
  'view_image',
  'read_playbook',
  'list_playbooks',
  'session_overview',
  'session_detail',
  'plan_status',
]);

const EDIT_TOOLS = new Set([
  'edit_file',
  'write_file',
  'remember_project',
  'present_artifact',
  'todo_write',
  'plan_create',
  'finish_plan',
]);

const AGENT_TOOLS = new Set([
  'spawn_agent',
  'run_workflow',
  'dispatch_task',
  'cancel_task',
  'resolve_task',
  'answer_question',
  'decide_approval',
  'set_project_state',
  'steer_session',
  'stop_session',
  'create_session',
  'listener',
]);

const AUDIT_TOOLS = new Set([
  'audit_project',
  'get_report',
  'probe_target',
  'stress_target',
  'capture_screenshot',
  'download_gate',
]);

const HEAVY_CATEGORIES = new Set(['desktop', 'browser', 'agent', 'audit']);
const LIGHT_COMPOUND_MAX_TOOLS = 12;

const CATEGORY_LABEL_KEY = Object.freeze({
  desktop: '桌面操作',
  explore: '查看文件',
  edit: '编辑文件',
  command: '执行命令',
  browser: '浏览网页',
  agent: '协作任务',
  audit: '安全审计',
  other: '执行步骤',
});

export function classifyToolCategory(toolName) {
  const name = String(toolName || '').trim();
  if (!name) return 'other';
  if (name.startsWith('computer_')) return 'desktop';
  if (EXPLORE_TOOLS.has(name)) return 'explore';
  if (EDIT_TOOLS.has(name)) return 'edit';
  if (name === 'run_command') return 'command';
  if (name.startsWith('browser_') || name === 'web_search' || name === 'web_fetch') return 'browser';
  if (AGENT_TOOLS.has(name)) return 'agent';
  if (AUDIT_TOOLS.has(name)) return 'audit';
  return 'other';
}

function isRunningEntry(entry) {
  if (!entry) return false;
  if (entry.type === 'tool') return entry.status === 'running';
  if (entry.type === 'thought') return !!entry.live;
  return false;
}

function isFailedEntry(entry) {
  if (!entry || entry.type !== 'tool') return false;
  return entry.status === 'fail' || !!entry.result?.error;
}

function lowerFirstAscii(s) {
  return s && /^[A-Z]/.test(s) ? s[0].toLowerCase() + s.slice(1) : s;
}

export function formatStepCount(n) {
  const count = Math.max(0, Number(n) || 0);
  return count === 1 ? t('1 步') : t('{n} 步', { n: count });
}

export function formatThoughtCount(n) {
  const count = Math.max(0, Number(n) || 0);
  return count === 1 ? t('1 次思考') : t('{n} 次思考', { n: count });
}

function createBuffer() {
  return {
    items: [],
    categoryCounts: new Map(),
    toolCount: 0,
    thoughtCount: 0,
  };
}

function addItemToBuffer(buf, entry, index) {
  buf.items.push({ entry, index });
  if (entry?.type === 'tool') {
    const cat = classifyToolCategory(entry.name);
    buf.categoryCounts.set(cat, (buf.categoryCounts.get(cat) || 0) + 1);
    buf.toolCount += 1;
  } else if (entry?.type === 'thought') {
    buf.thoughtCount += 1;
  }
}

function canMergeToolCategory(buf, nextCat) {
  if (buf.toolCount === 0) return true;
  const existing = [...buf.categoryCounts.keys()];
  // 同类连续工具（例如连续 16 次 desktop）始终归入同一组
  if (existing.length === 1 && existing[0] === nextCat) return true;
  // 重量级类别切到其他类别时自然分新组
  if (HEAVY_CATEGORIES.has(nextCat) || existing.some((c) => HEAVY_CATEGORIES.has(c))) {
    return false;
  }
  // 轻量交替组合（explore / edit / command / other）且当前组工具数 < 12 时合并为复合阶段组
  return buf.toolCount < LIGHT_COMPOUND_MAX_TOOLS;
}

function takeTrailingThoughts(buf) {
  const trailing = [];
  while (buf.items.length > 0 && buf.items[buf.items.length - 1].entry?.type === 'thought') {
    trailing.unshift(buf.items.pop());
    buf.thoughtCount -= 1;
  }
  return trailing;
}

function finalizeBuffer(buf) {
  if (!buf || !buf.items.length) return null;
  if (buf.items.length === 1) {
    const only = buf.items[0];
    return { kind: 'entry', entry: only.entry, index: only.index };
  }
  // 按出现频次降序排列主要类别（同频按首次出现顺序）
  const categories = [...buf.categoryCounts.entries()]
    .sort((a, b) => b[1] - a[1])
    .map(([cat]) => cat);
  const firstIndex = buf.items[0].index;
  const running = buf.items.some(({ entry }) => isRunningEntry(entry));
  const failed = buf.items.some(({ entry }) => isFailedEntry(entry));
  return {
    kind: 'group',
    id: `group-${firstIndex}-${categories.join('-') || 'thought'}`,
    categories,
    toolCount: buf.toolCount,
    thoughtCount: buf.thoughtCount,
    running,
    failed,
    entries: buf.items,
  };
}

export function groupTimelineEntries(entries) {
  if (!Array.isArray(entries) || !entries.length) return [];
  const result = [];
  let buf = createBuffer();

  const flush = () => {
    const built = finalizeBuffer(buf);
    if (built) result.push(built);
    buf = createBuffer();
  };

  for (let i = 0; i < entries.length; i += 1) {
    const entry = entries[i];
    if (!entry) continue;

    // retry 保持独立，不藏进折叠组，确保异常透明
    if (entry.type === 'retry') {
      flush();
      result.push({ kind: 'entry', entry, index: i });
      continue;
    }

    if (entry.type === 'thought') {
      addItemToBuffer(buf, entry, i);
      continue;
    }

    if (entry.type === 'tool') {
      const cat = classifyToolCategory(entry.name);
      if (canMergeToolCategory(buf, cat)) {
        addItemToBuffer(buf, entry, i);
      } else {
        // 切新组时，将紧邻新工具前的思考段归入新组（该思考正是新阶段的决策）
        const trailingThoughts = takeTrailingThoughts(buf);
        flush();
        for (const item of trailingThoughts) {
          addItemToBuffer(buf, item.entry, item.index);
        }
        addItemToBuffer(buf, entry, i);
      }
      continue;
    }

    // 未知条目类型保守作为独立条目展示
    flush();
    result.push({ kind: 'entry', entry, index: i });
  }

  flush();
  return result;
}

export function summarizeGroupHeader(group) {
  const cats = Array.isArray(group?.categories) ? group.categories : [];
  if (!cats.length) {
    return group?.running ? t('思考中') : t('思考过程');
  }
  const labels = cats.slice(0, 2).map((cat) => t(CATEGORY_LABEL_KEY[cat] || CATEGORY_LABEL_KEY.other));
  if (labels.length === 1) return labels[0];
  return t('{a}、{b}', { a: labels[0], b: lowerFirstAscii(labels[1]) });
}

export function summarizeTimelineBanner(entries) {
  if (!Array.isArray(entries) || !entries.length) return t('思考中');
  const tools = entries.filter((e) => e?.type === 'tool');
  if (!tools.length) return t('思考中');
  const activeTool = [...tools].reverse().find((e) => e.status === 'running') || tools[tools.length - 1];
  const cat = classifyToolCategory(activeTool?.name);
  const action = t(CATEGORY_LABEL_KEY[cat] || CATEGORY_LABEL_KEY.other);
  return t('{action} · {steps}', { action, steps: formatStepCount(tools.length) });
}
