// run_command 的纯输出辅助（从 agent-tools.mjs 原样搬出，纯搬迁 + re-export）。
// 只放自包含的纯函数 / 常量：本模块不 import 任何东西，也**不得** import './agent-tools.mjs'（会成环）。
// agent-tools.mjs 仍按老路径导出同名符号。

export const RUN_COMMAND_BACKGROUND_HINT = '启动常驻服务请直接用 background:true，不要在命令里用 Start-Process / start /b 然后等它返回。';

export function idleLabel(ms) {
  if (ms < 1000) return `${ms} 毫秒`;
  const sec = ms / 1000;
  return `${Number.isInteger(sec) ? sec : sec.toFixed(1)} 秒`;
}

export function backgroundNote(pid) {
  return `已在后台启动（PID=${pid}）。不会等待输出；需要停止时用 taskkill /PID ${pid} /T /F。${RUN_COMMAND_BACKGROUND_HINT}`;
}

export function idleNote(pid, idleMs) {
  return `命令仍在运行，但已 ${idleLabel(idleMs)}无输出，已转入后台（PID=${pid}）。进程没有被终止；需要停止时用 taskkill /PID ${pid} /T /F。${RUN_COMMAND_BACKGROUND_HINT}`;
}

// 长命令可见性（F7）：不设默认硬超时（用户明确要求），但「还在跑」必须看得见。
// idle_ms:0 = 关掉空闲转后台兜底 → 命令可能长时间无输出；从 60s 起每 30s 推一条活动提示，
// 只带「仍在运行 Ns」，不带任何输出内容（不把大对象塞进 IPC）。
export const RUNNING_PING_START_MS = 60000;
export const RUNNING_PING_EVERY_MS = 30000;

/** 第 n 次活动提示应该在什么时刻（相对命令开始，毫秒）；不在提示点上时返回下一个提示点 */
export function planRunningPings(elapsedMs, startMs = RUNNING_PING_START_MS, everyMs = RUNNING_PING_EVERY_MS) {
  const el = Math.max(0, Number(elapsedMs) || 0);
  const start = Math.max(0, Number(startMs) || 0);
  const every = Math.max(1, Number(everyMs) || 1);
  if (el < start) return { due: null, nextAt: start };
  const due = start + Math.floor((el - start) / every) * every;
  return { due, nextAt: due + every };
}

// 命令输出的收集上限：超过就保留头尾、省略中间（报错/测试汇总往往在末尾，不能只留开头）。
// 给模型时由 agent-service 统一处理：≤2 万字符原样给；更长的全文落盘、上下文里放头 + 尾 + 落盘路径。
// 0.26 以前这里是 slice(0, 8000)：只留前 8000 字符、末尾整段丢掉、也不提示被截（模拟客户端工具层测试抓到的）。
export const COMMAND_STDOUT_CAP = 400000;
export const COMMAND_STDERR_CAP = 100000;

/** 头尾保留的增量拼接：返回新串与累计省略字符数 */
export function appendKeepEnds(cur, chunk, cap, dropped = 0) {
  const next = cur + chunk;
  if (next.length <= cap) return { text: next, dropped };
  const half = Math.floor(cap / 2);
  return { text: next.slice(0, half) + next.slice(next.length - (cap - half)), dropped: dropped + (next.length - cap) };
}

/** 有省略时在头尾交界处标注省略了多少 */
export function markOmitted(text, dropped, cap) {
  if (!dropped) return text;
  const half = Math.floor(cap / 2);
  return text.slice(0, half) + `\n…[输出过长，中间省略 ${dropped} 字符]…\n` + text.slice(half);
}
