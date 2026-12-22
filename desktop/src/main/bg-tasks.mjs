// 0.33.5 后台任务（对齐 Claude Code 的 run_in_background / 后台子代理）。
//
// 用户原话：「派出一个子 agent，然后主 agent 自己干自己的活，甚至干完了纯等子 agent 回复或者用户的消息」
//           「主 agent 跑了一个脚本……可以把进程挂后台，直接停下来，再接收用户信息做其他事情；
//            但如果这个脚本几秒钟跑完了，那就没必要停」。
//
// 这里只管「账本」：登记、输出尾巴、完成/失败/停止、等待、以及「还没告诉模型的完成通知」。
// 不 import electron、不碰模型，可直接单测。真正的进程 / 子代理由调用方（agent-tools / ipc-agent）跑，
// 把 stop 函数和输出交进来。
//
// 通知怎么送到模型（ipc-agent 接线）：
//   · 会话正在跑回合 → 下一次模型请求前随 Steer 一起注入（takeUndelivered）
//   · 会话空闲       → 发 finalcheck:bg-task-done 给界面，界面在该会话空闲时自动起一轮（不抢用户当前视图）
//   · 用户自己先发了消息 → 回合开头同样会把未送达的通知注入

// 头尾保留拼接（与 agent-tools.mjs 同语义；这里内联，免得反向依赖那个大模块）
function appendKeepEnds(cur, chunk, cap, dropped = 0) {
  const next = cur + chunk;
  if (next.length <= cap) return { text: next, dropped };
  const half = Math.floor(cap / 2);
  return { text: next.slice(0, half) + next.slice(next.length - (cap - half)), dropped: dropped + (next.length - cap) };
}
function markOmitted(text, dropped, cap) {
  if (!dropped) return text;
  const half = Math.floor(cap / 2);
  return `${text.slice(0, half)}\n…[输出过长，中间省略 ${dropped} 字符]…\n${text.slice(half)}`;
}

export const BG_OUTPUT_CAP = 200000;          // 后台命令输出收集上限（头尾保留）
export const BG_NOTICE_TAIL = 4000;           // 通知里带的输出尾巴
export const BG_REPORT_MAX = 12000;           // 子代理报告进上下文的上限（和前台 spawn_agent 一致）
export const BG_WAIT_MAX_MS = 10 * 60 * 1000; // background_task wait 最长等 10 分钟
export const BG_MAX_RUNNING = 10;             // 每个会话同时在跑的后台任务上限（0.34.6：6→10，多子代理并发；网关限流由供应商配置兜底）
export const BG_KEEP_FINISHED = 30;           // 每个会话保留的已结束任务条数（面板 / 查询用）
// 0.35.1 中途告警：后台命令输出里以 [ALERT] 开头的行立刻叫醒模型（任务继续跑）。
// 一阵连发的告警合成一条通知（送达前只触发一次 onAlert）；每个任务最多送 BG_ALERT_MAX 行，防刷屏烧额度。
export const BG_ALERT_PREFIX = '[ALERT]';
export const BG_ALERT_MAX = 30;

const TERMINAL = new Set(['done', 'failed', 'stopped']);

export function createBgTaskManager({ now = () => Date.now(), onChange = () => {}, onFinish = () => {}, onAlert = () => {}, maxRunning = BG_MAX_RUNNING } = {}) {
  const tasks = new Map(); // id → task（内部对象，含 stop 函数 / waiters）
  let seq = 0;

  const emit = (task) => { try { onChange(task.sessionId, list(task.sessionId)); } catch { /* 界面已关 */ } };

  function summary(task) {
    return {
      id: task.id,
      sessionId: task.sessionId,
      kind: task.kind,
      title: task.title,
      detail: task.detail,
      status: task.status,
      startedAt: task.startedAt,
      endedAt: task.endedAt || null,
      ms: (task.endedAt || now()) - task.startedAt,
      ...(task.pid ? { pid: task.pid } : {}),
      ...(task.exitCode !== undefined && task.exitCode !== null ? { exitCode: task.exitCode } : {}),
      ...(task.error ? { error: task.error } : {}),
      ...(task.agentId ? { agentId: task.agentId } : {}),
      ...(task.command ? { command: task.command } : {}),
      ...(task.stoppedBy ? { stoppedBy: task.stoppedBy } : {}),
      delivered: !!task.delivered,
      ...(task.alerts.length ? { pendingAlerts: task.alerts.length } : {}),
      outputChars: task.out.length
    };
  }

  function list(sessionId) {
    const sid = String(sessionId ?? '');
    return [...tasks.values()].filter((x) => x.sessionId === sid).map(summary)
      .sort((a, b) => (a.status === 'running') === (b.status === 'running') ? b.startedAt - a.startedAt : a.status === 'running' ? -1 : 1);
  }

  function running(sessionId) {
    const sid = String(sessionId ?? '');
    return [...tasks.values()].filter((x) => x.sessionId === sid && x.status === 'running').length;
  }

  function prune(sessionId) {
    const done = [...tasks.values()].filter((x) => x.sessionId === sessionId && TERMINAL.has(x.status) && x.delivered)
      .sort((a, b) => a.endedAt - b.endedAt);
    while (done.length > BG_KEEP_FINISHED) tasks.delete(done.shift().id);
  }

  /** 登记一个后台任务。超过并发上限返回 { error }（调用方据此退回前台执行或告诉模型）。 */
  function start({ sessionId, kind = 'command', title = '', detail = '', command = '', pid = null, stop: stopFn = null, steer: steerFn = null, agentId = null } = {}) {
    const sid = String(sessionId ?? '');
    if (running(sid) >= maxRunning) {
      return { error: `后台任务已达上限（同时最多 ${maxRunning} 个）。先用 background_task 等其中一个结束，或 stop 掉不需要的。` };
    }
    seq += 1;
    const task = {
      id: `bg-${seq}`,
      sessionId: sid,
      kind: kind === 'agent' ? 'agent' : 'command',
      title: String(title || '').slice(0, 200),
      detail: String(detail || '').slice(0, 2000),
      command: String(command || '').slice(0, 4000), // 0.33.7 终端小窗口第一行显示完整命令
      stoppedBy: '',
      status: 'running',
      startedAt: now(),
      endedAt: 0,
      pid: pid || null,
      agentId: agentId || null,
      stopFn: typeof stopFn === 'function' ? stopFn : null,
      steerFn: typeof steerFn === 'function' ? steerFn : null,
      out: '',
      dropped: 0,
      result: '',
      exitCode: null,
      error: '',
      delivered: false,
      waiters: [],
      lineBuf: '',      // 还没凑成整行的输出尾巴（找 [ALERT] 用）
      alerts: [],       // 还没送给模型的告警行
      alertCount: 0     // 累计告警行数（上限 BG_ALERT_MAX）
    };
    tasks.set(task.id, task);
    emit(task);
    return { task: summary(task), id: task.id };
  }

  function append(id, chunk) {
    const task = tasks.get(String(id));
    if (!task || !chunk) return;
    ({ text: task.out, dropped: task.dropped } = appendKeepEnds(task.out, String(chunk), BG_OUTPUT_CAP, task.dropped));
    if (task.kind === 'command' && task.status === 'running') scanAlerts(task, String(chunk));
  }

  function scanAlerts(task, chunk) {
    const lines = (task.lineBuf + chunk).split(/\r?\n/);
    task.lineBuf = lines.pop().slice(-2000);
    const hits = [];
    for (const raw of lines) {
      const line = raw.trim();
      if (!line.startsWith(BG_ALERT_PREFIX) || task.alertCount >= BG_ALERT_MAX) continue;
      task.alertCount += 1;
      hits.push(line.slice(0, 500));
    }
    if (!hits.length) return;
    const wasEmpty = task.alerts.length === 0;
    task.alerts.push(...hits);
    emit(task);
    if (wasEmpty) { try { onAlert(summary(task)); } catch { /* 通知失败不影响账本 */ } }
  }

  function setOutput(id, text) {
    const task = tasks.get(String(id));
    if (!task) return;
    task.out = '';
    task.dropped = 0;
    append(id, text);
  }

  function patch(id, fields = {}) {
    const task = tasks.get(String(id));
    if (!task) return;
    if (fields.pid) task.pid = fields.pid;
    if (fields.agentId) task.agentId = fields.agentId;
    if (typeof fields.stop === 'function') task.stopFn = fields.stop;
    if (typeof fields.steer === 'function') task.steerFn = fields.steer;
    emit(task);
  }

  /** 结束：status = done | failed | stopped。重复结束无效（先到先得）。 */
  function finish(id, { status = 'done', exitCode = null, result = '', error = '' } = {}) {
    const task = tasks.get(String(id));
    if (!task || TERMINAL.has(task.status)) return false;
    // 最后一行没换行也要看一眼是不是告警（结束通知里会带上，不再单独叫醒）
    if (task.lineBuf && task.kind === 'command') {
      const line = task.lineBuf.trim();
      task.lineBuf = '';
      if (line.startsWith(BG_ALERT_PREFIX) && task.alertCount < BG_ALERT_MAX) { task.alertCount += 1; task.alerts.push(line.slice(0, 500)); }
    }
    task.status = TERMINAL.has(status) ? status : 'done';
    task.endedAt = now();
    task.exitCode = exitCode;
    task.result = String(result || '');
    task.error = String(error || '');
    task.stopFn = null;
    const waiters = task.waiters.splice(0);
    for (const w of waiters) { try { w(); } catch { /* 忽略 */ } }
    emit(task);
    try { onFinish(summary(task)); } catch { /* 通知失败不影响账本 */ }
    prune(task.sessionId);
    return true;
  }

  /** 用户 / 模型叫停：调 stop 函数（杀进程树 / abort 子代理），账本记 stopped。 */
  function stop(id, { by = 'user' } = {}) {
    const task = tasks.get(String(id));
    if (!task) return { ok: false, error: `没有这个后台任务：${id}` };
    if (TERMINAL.has(task.status)) return { ok: true, already: true, status: task.status };
    try { task.stopFn?.(); } catch { /* 进程可能已退出 */ }
    // 模型自己停的不用再通知它（它知道）；用户在面板上停的要告诉模型
    if (by === 'model') task.delivered = true;
    task.stoppedBy = by === 'model' ? 'model' : 'user'; // 0.33.7：面板写清是谁中断的
    finish(id, { status: 'stopped', error: by === 'model' ? '已按你的要求停止' : '用户在任务面板里停止了它' });
    return { ok: true, status: 'stopped' };
  }

  /**
   * 主 agent 中途改方向：直接中断后台子代理当前这一轮，用新指示开一个新回合。
   * （以前是软注入、等下一次模型请求；用户定案改成和界面 Steer 按钮一样：中断 + 重开。）
   * 真正的「abort → 重跑」由调用方注入的 steerFn 做（它手里有 AbortController）。
   * 返回 { ok, steering }；任务已结束 / 不是子代理任务 / 没注入 steerFn → { ok:false, error }。
   */
  function steer(id, text) {
    const task = tasks.get(String(id));
    if (!task) return { ok: false, error: `没有这个后台任务：${id}` };
    if (task.kind !== 'agent') return { ok: false, error: '只有后台子代理能中途改方向；后台命令请用 output / stop' };
    if (TERMINAL.has(task.status)) return { ok: false, error: '这个子代理已经结束了，不能再改方向' };
    const msg = String(text ?? '').trim().slice(0, 4000);
    if (!msg) return { ok: false, error: '改方向的指示不能为空' };
    if (typeof task.steerFn !== 'function') return { ok: false, error: '这个子代理不支持中途改方向' };
    try { task.steerFn(msg); } catch (e) { return { ok: false, error: String(e?.message || e) }; }
    return { ok: true, steering: true };
  }

  function stopSession(sessionId) {
    let n = 0;
    for (const task of tasks.values()) {
      if (task.sessionId === String(sessionId ?? '') && task.status === 'running') { stop(task.id); n++; }
    }
    return n;
  }

  /** 等一个任务结束，最多 ms 毫秒；signal 中断时提前返回。返回 { done, task } */
  function wait(id, ms = 60000, signal = null) {
    const task = tasks.get(String(id));
    if (!task) return Promise.resolve({ done: false, error: `没有这个后台任务：${id}` });
    if (TERMINAL.has(task.status)) return Promise.resolve({ done: true, task: summary(task) });
    const limit = Math.max(0, Math.min(BG_WAIT_MAX_MS, Number(ms) || 0));
    return new Promise((resolve) => {
      let timer = null;
      const settle = () => {
        if (timer) clearTimeout(timer);
        signal?.removeEventListener?.('abort', settle);
        const idx = task.waiters.indexOf(settle);
        if (idx >= 0) task.waiters.splice(idx, 1);
        resolve({ done: TERMINAL.has(task.status), task: summary(task) });
      };
      task.waiters.push(settle);
      timer = setTimeout(settle, limit);
      // 不能 unref：Node 22 的 node:test 把「事件循环空了但 promise 还 pending」判成
      // cancelledByParent（'Promise resolution is still pending but the event loop has already resolved'），
      // Node 24 放宽了这个检查 —— 于是本地（node 24）全绿、CI（node 22）这 5 条全红。
      // 生产上同理：unref 过的定时器留不住进程，但 wait() 的 promise 还在等；
      // 调用方如果恰好也没别的事做，就永远拿不到「已超时」这个结果。
      // 上限是 BG_WAIT_MAX_MS，留着不会把进程拖太久。
      if (signal) {
        if (signal.aborted) settle();
        else signal.addEventListener('abort', settle, { once: true });
      }
    });
  }

  function output(id, { tail = BG_NOTICE_TAIL } = {}) {
    const task = tasks.get(String(id));
    if (!task) return null;
    const text = markOmitted(task.out, task.dropped, BG_OUTPUT_CAP);
    const n = Math.max(200, Number(tail) || BG_NOTICE_TAIL);
    return text.length > n ? `…[前面省略 ${text.length - n} 字符]\n${text.slice(-n)}` : text;
  }

  function get(id) {
    const task = tasks.get(String(id));
    return task ? { ...summary(task), result: task.result } : null;
  }

  /** 结束了但还没告诉模型的任务（取走即标记送达）。 */
  // only：只取这几个 id（background_task wait 等到的那几个）；不传 = 本会话全部。
  // 0.34.7 以前 wait 一个任务会把同会话别的已结束任务也标成已送达 → 它们的完成通知丢了。
  function takeUndelivered(sessionId, only = null) {
    const sid = String(sessionId ?? '');
    const pick = Array.isArray(only) ? new Set(only.map(String)) : null;
    const out = [];
    for (const task of tasks.values()) {
      if (task.sessionId !== sid) continue;
      if (pick && !pick.has(task.id)) continue;
      // 还在跑但有告警：送一条告警通知，任务继续跑、结束时照常再送完成通知
      if (task.status === 'running' && task.alerts.length && !pick) {
        const lines = task.alerts.splice(0);
        out.push({ ...summary(task), alert: true, endedAt: now(), notice: alertText(task, lines) });
        continue;
      }
      if (!TERMINAL.has(task.status) || task.delivered) continue;
      task.delivered = true;
      out.push({ ...summary(task), notice: noticeText(task) });
      task.alerts = [];
    }
    if (out.length) emit({ sessionId: sid });
    return out.sort((a, b) => a.endedAt - b.endedAt);
  }

  function hasUndelivered(sessionId) {
    const sid = String(sessionId ?? '');
    for (const task of tasks.values()) {
      if (task.sessionId !== sid) continue;
      if (TERMINAL.has(task.status) ? !task.delivered : task.alerts.length > 0) return true;
    }
    return false;
  }

  /** 告警通知：任务还在跑，输出里出现了 [ALERT] 行。 */
  function alertText(task, lines) {
    const secs = Math.max(1, Math.round((now() - task.startedAt) / 1000));
    const parts = [`【后台任务告警】${task.id} 仍在运行（已 ${secs}s）：${task.title}`, '告警行：', ...lines];
    if (task.alertCount >= BG_ALERT_MAX) parts.push(`（这个任务的告警已达 ${BG_ALERT_MAX} 行上限，之后的 [ALERT] 不再叫醒你）`);
    const tail = output(task.id, { tail: 1500 });
    if (tail) parts.push(`输出（末尾）：\n${tail}`);
    parts.push('这是后台命令自己打出的告警，不是用户的新消息：先查清楚原因，需要时停掉任务（background_task stop）或修好再重跑，并向用户说明。');
    return parts.join('\n');
  }

  /** 给模型看的完成通知（注入为一条 user 消息）。 */
  function noticeText(task) {
    const secs = Math.max(1, Math.round(((task.endedAt || now()) - task.startedAt) / 1000));
    const head = task.kind === 'agent'
      ? `【后台任务完成】${task.id} 子代理「${task.title}」${statusZh(task.status)}（用时 ${secs}s）。`
      : `【后台任务完成】${task.id} 命令${statusZh(task.status)}（用时 ${secs}s${task.exitCode !== null && task.exitCode !== undefined ? `，退出码 ${task.exitCode}` : ''}）：${task.title}`;
    const parts = [head];
    if (task.error) parts.push(`原因：${task.error}`);
    if (task.kind === 'agent') {
      const r = task.result.length > BG_REPORT_MAX ? `${task.result.slice(0, BG_REPORT_MAX)}\n…[报告过长，已截到前 ${BG_REPORT_MAX} 字符]` : task.result;
      parts.push(r ? `子代理报告：\n${r}` : '子代理没有交回报告。');
    } else {
      if (task.alerts.length) parts.push(`还没送达的告警行：\n${task.alerts.join('\n')}`);
      const tail = output(task.id);
      parts.push(tail ? `输出（末尾）：\n${tail}` : '（没有输出）');
    }
    parts.push('这是系统自动送达的后台任务结果，不是用户的新消息：结合它继续手头的工作；如果用户在等这个结果，就向用户汇报结论。');
    return parts.join('\n');
  }

  return { start, append, setOutput, patch, finish, stop, stopSession, wait, output, get, list, running, takeUndelivered, hasUndelivered, steer, noticeText: (id) => { const tk = tasks.get(String(id)); return tk ? noticeText(tk) : ''; } };
}

function statusZh(status) {
  return status === 'done' ? '已完成' : status === 'failed' ? '失败' : status === 'stopped' ? '已中断' : '运行中';
}
