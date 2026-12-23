// 脚本 DSL 的硬上限/默认值、基础正则与三个极小纯助手（isObj / text / abortScript）。
//
// 零依赖叶子模块：本文件不 import 任何模块，尤其是**不得** import './workflow.mjs'
// （workflow.mjs ↔ workflow-script.mjs 之间已有一个既有依赖环，新增模块不能再叠一层）。
//
// 内容整块由 workflow-script.mjs 前部搬出（原第 35–72 行的常量与正则 + 第 74–80 行的
// isObj / text + 第 1176–1180 行的 abortScript）：interp / over 两个叶子模块与解释器自身
// 都要用它们，集中在这里保证单一定义。workflow-script.mjs 对其中原本导出的 17 个常量
// 保留同名 re-export，对外导出名一个不变。

export const SCRIPT_MAX_NODES = 200;
// 硬上限：字面量 / 运行时解析出的扇出列表超过这个数直接报错（脚本写错了，不是规模问题）。
export const SCRIPT_MAX_FANOUT = 50;
// 默认软上限：没写 limit 时只跑前 20 项。实测事故里模型把侦察出的 32 个入口全量铺开，
// 并发 4 跑了 25 分钟、一个字报告都没有；默认截断 + 显式 limit 让「扇出规模」变成
// 可审查的脚本参数，而不是靠模型自觉。
export const SCRIPT_DEFAULT_FANOUT_LIMIT = 20;
// 截断文案里预览多少个未覆盖条目（总数始终写出来，避免文案被长列表撑爆）
export const SCRIPT_FANOUT_SKIP_PREVIEW = 8;
// 自动补的 report prompt 里最多列多少个未覆盖条目（超出写「等共 N 项」，报告仍可点名）
export const SCRIPT_FANOUT_PROMPT_PREVIEW = 40;
// 自动补的 report 节点 id（与 workflow.mjs 的 ADVERSARIAL_VERIFY_ID 同一命名约定）
export const SCRIPT_AUTO_REPORT_ID = '__report__';
// fanout 子节点之间的并发上限：一次 L3 验收会展开十几个独立审查，串行跑等于把每个
// 子代理的 2-6 分钟直接相加（实测 20 个节点要一个多小时）。默认 10（2026-12 从 4 上调：
// 本地实测 10 路 CPU/内存仍有余量，真正的瓶颈是网关限流）；运行中还能在卡片设置里 1..14 调整。
export const SCRIPT_DEFAULT_CONCURRENCY = 10;
export const SCRIPT_MAX_CONCURRENCY = 14;
export const SCRIPT_MAX_DEPTH = 8;
// if 分支里再套 fanout：最多 2 层 if（含最外层）
export const SCRIPT_MAX_IF_FANOUT_DEPTH = 2;
export const SCRIPT_LOOP_MAX_ROUNDS = 20;
export const SCRIPT_RECURSE_MAX_DEPTH = 4;
export const SCRIPT_AGGREGATE_TOP_MAX = 20;
export const SCRIPT_AGGREGATE_TOP_DEFAULT = 10;

export const SCRIPT_OPS = ['step', 'fanout', 'if', 'gate', 'verify', 'report', 'loop', 'recurse', 'aggregate'];
export const SCRIPT_GATE_TOOLS = ['audit_project', 'quality_gate', 'review_diff'];
export const SCRIPT_AGGREGATE_BY = ['severity', 'rule', 'file', 'status'];

export const OP_KINDS = new Set(SCRIPT_OPS);
export const GATE_TOOL_NAMES = new Set(SCRIPT_GATE_TOOLS);
export const AGGREGATE_KEYS = new Set(SCRIPT_AGGREGATE_BY);
export const ID_RE = /^[A-Za-z0-9_-]{1,32}$/;
export const NODE_ID_RE = /^[A-Za-z0-9_.#-]{1,96}$/;
export const VAR_RE = /^[A-Za-z_][A-Za-z0-9_]{0,31}$/;
export const MAX_PROMPT_CHARS = 6000;
export const EMPTY_STATE = { status: 'pending', reused: false, startedAt: null, ms: null, error: null, tools: 0 };

/** 纯对象判定（排除数组/null）——原 workflow-script.mjs 第 74 行 */
export function isObj(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/** trim 成字符串（null/undefined → 空串）——原 workflow-script.mjs 第 78 行 */
export function text(value) {
  return String(value ?? '').trim();
}

/** 脚本致命中止标记（runScriptWorkflow 靠 e.scriptAbort 识别）——原 workflow-script.mjs 第 1176 行 */
export function abortScript(message) {
  const e = new Error(message);
  e.scriptAbort = true;
  return e;
}
