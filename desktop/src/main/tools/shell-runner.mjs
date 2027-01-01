// run_command 可中断执行、工具截图落盘、后台日志 tail 与 ACL 沙箱开关
// （从 agent-tools.mjs 拆出，由 agent-tools.mjs 原样 re-export，保持 100% 向后兼容）
import path from 'node:path';
import os from 'node:os';
import { mkdir, writeFile } from 'node:fs/promises';
import { closeSync, existsSync, fstatSync, mkdirSync, openSync, readSync, writeFileSync } from 'node:fs';
import { StringDecoder } from 'node:string_decoder';
import { setImmediate as nextTurn } from 'node:timers/promises';
import { spawn } from 'node:child_process';
import { isBlocked } from '../shell.mjs';
import { resolveShell } from '../shell-resolver.mjs';
import { t } from '../../renderer/i18n/core.mjs';
import {
  backgroundNote,
  idleNote,
  RUNNING_PING_START_MS,
  RUNNING_PING_EVERY_MS,
  planRunningPings,
  COMMAND_STDOUT_CAP,
  COMMAND_STDERR_CAP,
  appendKeepEnds,
  markOmitted
} from '../agent-tool-output.mjs';

// ---- run_command 可中断执行：signal 触发 → Windows 杀整棵进程树并立即 resolve cancelled ----
// 与 shell.mjs 的护栏保持一致（灾难命令 / 超时 clamp / 输出截断 / System32 PATH），
// 额外把 pid 留在手里，用于中断时 taskkill /PID <pid> /T /F。
export const CANCELLED_RESULT = () => ({ error: '已中断', cancelled: true, code: null, stdout: '', stderr: '' });

// STATUS_DLL_INIT_FAILED（0xC0000142）：进程在初始化阶段就死了，命令本身一行都没执行。
// Accept both signed and unsigned representations of the 32-bit exit code.
const DLL_INIT_FAILED_CODES = new Set([3221225794, -1073741502]);
export function isDllInitFailure(result) {
  if (!result || result.blocked || result.error) return false;
  return DLL_INIT_FAILED_CODES.has(Number(result.code));
}

/**
 * ACL 写保护开关（2026-11-17 用户决策：**默认关闭**，统一走宿主机 Git Bash）。
 *
 * ⚠️ 这是**独立开关**，不是 policy.mode（规格 §1.2 的教训）：
 *   把 policy.mode 改 'off' 会同时关掉【项目边界闸】和【删除目标检查】——
 *   因为 checkCommandPaths 里 `strictBoundary = mode !== 'off'`，
 *   而 checkDestructiveTargets 里有 `mode === 'off'` 短路。
 *   用户要关的只是「ACL 写保护」，不是「允许删项目外文件」。所以拆成两个维度。
 *
 * 决策依据（实测，不是推测）：
 *   · ACL 受限令牌沙箱只拦写、不拦读（沙箱包 README 原文 "Writes are restricted;
 *     reads, network, and process visibility are not"；实测 `type 项目外文件` 能读出内容）
 *   · 它只覆盖 cmd 那一半命令；真正能写盘的 ls/rm/node/npm 一直走宿主机
 *   · 受限令牌下 Git Bash 起不来（signal pipe / CreateFileMapping → Win32 error 5），
 *     加回用户 SID 能让 bash 跑但沙箱被击穿；AppContainer 同样不行（微软 mxc#1061 open）
 *   · Claude Code 原生 Windows 无沙箱；Codex 的选择是「保沙箱、砍 bash」（默认 PowerShell）
 *     —— 我们反过来：保 bash、关 ACL 写保护，靠应用层三道闸。
 *
 * 优先级：显式传入的 opts.aclSandbox > 环境变量 FINALCHECK_ACL_SANDBOX=on > 默认 false。
 * @param {{aclSandbox?: boolean}} [opts]
 */
export function sandboxEnabled(opts = {}) {
  if (typeof opts?.aclSandbox === 'boolean') return opts.aclSandbox;
  return String(process.env.FINALCHECK_ACL_SANDBOX || '').trim().toLowerCase() === 'on';
}

// 空闲输出看门狗：不设「工作时长上限」（长任务可以跑 1 小时），只在「连续 N 毫秒没有任何输出
// 且进程还活着」时认为命令卡住（常驻服务 / 静默网络请求），结束本轮等待、转入后台，但绝不杀进程。
export const DEFAULT_COMMAND_IDLE_MS = 120000;
// 0.33.5：主 agent 的命令跑过这么久还没结束，就转成后台任务（几秒内跑完的照常等结果）
export const DEFAULT_COMMAND_YIELD_MS = 30000;

/**
 * 0.33.9 浏览器 / 桌面截图落一份文件（系统临时目录，不进项目）：工具记录那一行的文件名就能点开在右栏看——
 * 用户：「调用工具时候他看图片，我可以点开看，这样我就知道他在哪一步做到什么情况」。
 * 以前这些截图只在内存里给模型看，用户看不到 AI 当时看到了什么。写失败不影响截图本身。
 */
function buildToolShotTarget(mime = 'image/png', prefix = 'shot') {
  const dir = path.join(os.tmpdir(), 'finalcheck-shots');
  const ext = /jpe?g/i.test(String(mime)) ? '.jpg' : /webp/i.test(String(mime)) ? '.webp' : '.png';
  const stamp = new Date().toISOString().replace(/[-:T]/g, '').slice(0, 14);
  const file = path.join(dir, `${prefix}-${stamp}-${Math.random().toString(36).slice(2, 6)}${ext}`);
  return { dir, file };
}

export function saveToolShot(buf, mime = 'image/png', prefix = 'shot') {
  try {
    if (!buf || !buf.length) return '';
    const { dir, file } = buildToolShotTarget(mime, prefix);
    mkdirSync(dir, { recursive: true });
    writeFileSync(file, buf);
    return file;
  } catch { return ''; }
}

/** 异步落盘工具截图，避免桌面/浏览器高频截图在主进程热路径上阻塞事件循环 */
export async function saveToolShotAsync(buf, mime = 'image/png', prefix = 'shot') {
  try {
    if (!buf || !buf.length) return '';
    const { dir, file } = buildToolShotTarget(mime, prefix);
    await mkdir(dir, { recursive: true });
    await writeFile(file, buf);
    return file;
  } catch { return ''; }
}

/** 0.33.7 常驻服务的日志文件（系统临时目录下；子进程直接写，FC 只读） */
function openBackgroundLog() {
  try {
    const dir = path.join(os.tmpdir(), 'finalcheck-bg-logs');
    mkdirSync(dir, { recursive: true });
    const file = path.join(dir, `${Date.now()}-${Math.random().toString(36).slice(2, 8)}.log`);
    // 必须用 'w' 不能用 'a'（0.34.5 修）：Windows 上 'a' 打开的是「只能追加」的句柄，
    // Git Bash（msys）往这种句柄写一律失败——echo 退出码 1、ls 退出码 2、一个字都写不进去。
    // 用户实测：后台下载其实成功了，面板却显示「失败 · 退出码 2 · 没有输出」。文件名本来就唯一，'w' 不会覆盖别人的。
    const fd = openSync(file, 'w');
    let closed = false;
    return { path: file, fd, close: () => { if (closed) return; closed = true; try { closeSync(fd); } catch { /* 已关 */ } } };
  } catch {
    return null; // 临时目录不可写：退回旧行为（ignore）
  }
}

/** 每次轮询读一块。stop() 返回的 Promise 在退出时的日志末尾送达后完成。 */
export function tailLogFile(file, onChunk, { intervalMs = 1000, maxChunk = 256 * 1024 } = {}) {
  let offset = 0;
  let decoder = new StringDecoder('utf8');
  let stopping;

  function readChunk(fd, end) {
    const length = Math.min(end - offset, maxChunk);
    if (length <= 0) return 0;
    const buf = Buffer.allocUnsafe(length);
    const n = readSync(fd, buf, 0, length, offset);
    offset += n;
    const text = decoder.write(buf.subarray(0, n));
    if (text) onChunk(text);
    return n;
  }

  function readNow() {
    if (stopping) return;
    let fd = null;
    try {
      fd = openSync(file, 'r');
      readChunk(fd, fstatSync(fd).size);
    } catch { /* 文件还没建 / 被删：下次再试 */ } finally {
      if (fd !== null) closeSync(fd);
    }
  }

  async function drain() {
    let fd = null;
    try {
      fd = openSync(file, 'r');
      const end = fstatSync(fd).size;
      if (end - offset > 8 * maxChunk) {
        // 巨量积压只取头尾，避免任务结束要等整份日志重放。
        readChunk(fd, end);
        offset = end - maxChunk;
        const prefix = Buffer.alloc(3);
        const n = readSync(fd, prefix, 0, Math.min(3, maxChunk), offset);
        for (let i = 0; i < n && (prefix[i] & 0xc0) === 0x80; i++) offset++;
        decoder = new StringDecoder('utf8');
        onChunk('\n…[输出过长，中间部分已省略]…\n');
        await nextTurn();
      }
      while (offset < end) {
        if (!readChunk(fd, end) || offset >= end) break;
        await nextTurn();
      }
      const final = decoder.end();
      if (final) onChunk(final);
    } catch { /* 日志已不可读，仍然让后台任务完成 */ } finally {
      if (fd !== null) closeSync(fd);
    }
  }

  const timer = setInterval(readNow, intervalMs);
  timer.unref?.();
  function stop() {
    clearInterval(timer);
    stopping ??= drain();
    return stopping;
  }
  return { stop, readNow };
}

function terminateTree(proc) {
  if (!proc) return;
  try {
    if (process.platform === 'win32' && proc.pid) {
      spawn('taskkill', ['/PID', String(proc.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' });
    } else {
      proc.kill('SIGKILL');
    }
  } catch { /* 已退出 */ }
  try { proc.unref?.(); } catch { /* 忽略 */ }
}

export function runCommandWithSignal(command, {
  cwd, timeoutMs, idleMs = DEFAULT_COMMAND_IDLE_MS, background = false, env: envInput, signal = null,
  sandbox = null, shellAppRoot = null,
  onActivity = null, pingStartMs = RUNNING_PING_START_MS, pingEveryMs = RUNNING_PING_EVERY_MS,
  // 0.33.5 后台任务：detachMs 到点命令还没结束 → 交给 onDetach 登记成后台任务（继续收输出、退出时回调），
  // 本次工具调用立刻返回，模型可以去干别的。几秒内跑完的命令照常等结果，不受影响。
  // onDetach({ pid, reason, stdout, stderr, kill }) → { note, taskId, onData(chunk, stream), onExit(code) } | null
  detachMs = 0, onDetach = null
} = {}) {
  return new Promise((resolve) => {
    const cmd = String(command || '').trim();
    if (!cmd) return resolve({ blocked: false, code: 1, stdout: '', stderr: '命令为空' });
    if (isBlocked(cmd)) return resolve({ blocked: true, code: null, stdout: '', stderr: '命令被安全策略拦截（灾难性操作）' });
    if (signal?.aborted) return resolve(CANCELLED_RESULT());
    // 长命令（npm test / 构建）不被掐死：默认不设超时，跑到结束；显式 timeoutMs 才生效。
    // 显式 timeoutMs 是硬上限：此时关闭空闲看门狗，保持「到点终止」的旧语义。
    const timeout = Number(timeoutMs) > 0 ? Number(timeoutMs) : 0;
    const idleMsNum = Number(idleMs);
    const idle = timeout > 0 ? 0 : (Number.isFinite(idleMsNum) && idleMsNum > 0 ? idleMsNum : 0);
    const wantsBackground = background === true;
    const isWin = process.platform === 'win32';
    const env = envInput && typeof envInput === 'object' ? { ...envInput } : { ...process.env };
    if (isWin) {
      // 2026-11-17（规格 §1.3 点名的「最容易漏、后果最坏」一条）：
      // 这段前置原本是为了让**沙箱里的 cmd.exe** 拿到 cmd 自带的 find/sort/more。
      // 只在开 ACL 沙箱时（sandbox != null，此时 shell 必定是 cmd）才需要。
      // 关沙箱后命令走 Git Bash，这个前置会把 Git Bash 的 find/sort 换成
      // C:\Windows\System32\find.exe（Windows 的文本查找，语义完全不同）。
      // 所以：沙箱在场才前置；走 Git Bash 时保留用户原 PATH（bash 自己排在最前）。
      const sys = 'C:\\Windows\\System32;C:\\Windows;';
      const old = env.PATH || env.Path || '';
      if (sandbox) {
        env.PATH = sys + old;
        env.Path = env.PATH;
      } else {
        env.PATH = old;
        env.Path = old;
      }
    }
    if (sandbox?.env && typeof sandbox.env === 'object') Object.assign(env, sandbox.env);
    let out = '', err = '', settled = false, proc = null, timer = null, idleTimer = null, pingTimer = null, yieldTimer = null;
    let outDropped = 0, errDropped = 0;
    let detached = null; // 转成后台任务后的回调（onData / onExit）
    const t0 = Date.now();
    let nextPingAt = Math.max(0, Number(pingStartMs) || 0); // 下一次活动提示的「已运行毫秒」
    const cleanup = () => {
      if (timer) clearTimeout(timer);
      if (idleTimer) clearTimeout(idleTimer);
      if (pingTimer) clearTimeout(pingTimer);
      if (yieldTimer) clearTimeout(yieldTimer);
      if (signal && onAbort) signal.removeEventListener('abort', onAbort);
    };
    const finish = (value) => {
      if (settled) return;
      settled = true;
      cleanup();
      // 前台命令结束时释放沙箱私有 temp；后台进程仍在跑，留给后续手动清理
      if (sandbox && !value?.background) {
        try { setTimeout(() => sandbox.cleanup?.(), 300).unref?.(); } catch { /* ignore */ }
      }
      const so = value.stdout ?? out;
      const se = value.stderr ?? err;
      resolve({
        ...value,
        sandbox: sandbox ? sandbox.mode : 'none',
        stdout: so === out ? markOmitted(out, outDropped, COMMAND_STDOUT_CAP) : String(so),
        stderr: se === err ? markOmitted(err, errDropped, COMMAND_STDERR_CAP) : String(se)
      });
    };
    // 「仍在运行 Ns」活动提示：只报耗时，不带 stdout/stderr。
    // 目的：idle_ms:0 或超长命令时，UI 上看得见它在动，而不是像卡死。
    const armPing = () => {
      if (settled || wantsBackground || typeof onActivity !== 'function') return;
      if (pingTimer) clearTimeout(pingTimer);
      const elapsed = Date.now() - t0;
      const delay = Math.max(20, nextPingAt - elapsed);
      pingTimer = setTimeout(() => {
        if (settled) return;
        const now = Date.now() - t0;
        if (now < nextPingAt) { armPing(); return; } // 定时器早醒：等真正的提示点
        const plan = planRunningPings(now, pingStartMs, pingEveryMs);
        const at = plan.due == null ? now : plan.due;
        nextPingAt = at + Math.max(1, Number(pingEveryMs) || RUNNING_PING_EVERY_MS);
        try {
          onActivity({ kind: 'activity', tool: 'run_command', tone: 'activity', label: t('仍在运行 {n}s', { n: Math.max(1, Math.round(at / 1000)) }) });
        } catch { /* 提示失败不影响命令 */ }
        armPing();
      }, delay);
      pingTimer.unref?.(); // 提示计时器不自己撑住事件循环
    };
    const onAbort = () => {
      if (settled) return;
      err += '\n[已中断]';
      terminateTree(proc);
      finish({ error: '已中断', cancelled: true, code: null, stdout: out, stderr: err });
    };
    // 转入后台：解绑本轮监听器、继续排空管道（否则子进程写满缓冲区会卡住）、不杀进程。
    //
    // 关于 unref（0.33.7 修）：这里**不能无条件 unref**。
    //   · 老路径「放开手不管」：确实要 unref——进程自己跑，FC 退出也不等它。
    //   · 新路径 background / detachTo：调用方紧接着挂了 proc.once('exit', ...) 等退出回调，
    //     unref 之后事件循环一旦空掉，'exit' 就永远不派发、那个 promise 永久悬空。
    //     实测（node 22）：node:test 把「循环空了但 promise 还 pending」判成
    //     cancelledByParent，于是 CI 红而本地（node 24 放宽了该检查）全绿。
    // 所以 unref 交给调用方按语义决定：真正放手的才调。
    const releaseProcess = ({ unref = true } = {}) => {
      if (!proc) return;
      try {
        proc.stdout?.removeAllListeners('data');
        proc.stderr?.removeAllListeners('data');
        if (proc.stdout && !proc.stdout.destroyed) proc.stdout.on('data', () => {});
        if (proc.stderr && !proc.stderr.destroyed) proc.stderr.on('data', () => {});
        proc.removeAllListeners('close');
        proc.removeAllListeners('exit');
        proc.removeAllListeners('error');
        proc.on('error', () => {}); // 保留吞错监听，避免后台进程的迟到 error 冒成未捕获事件
        if (sandbox) proc.once('close', () => sandbox.cleanup?.());
        if (unref) proc.unref?.();
      } catch { /* 忽略 */ }
    };
    // 0.33.5：交给后台任务账本（不解绑输出监听：继续收输出，退出时 onExit 回调）
    const detachTo = (reason) => {
      if (typeof onDetach !== 'function' || !proc) return null;
      let hooks = null;
      try {
        hooks = onDetach({ pid: proc.pid, reason, stdout: out, stderr: err, kill: () => terminateTree(proc) });
      } catch { hooks = null; }
      if (!hooks) return null;
      detached = hooks;
      // 这里**故意不 unref 子进程**：onDetach 承诺「退出时回调 onExit」，
      // 而 onExit 挂在 proc 的 'close' 事件上。proc.unref() 会让子进程不撑事件循环——
      // 调用方此时若恰好也没别的事做（CLI 跑完一轮等结果、测试里 await exited），
      // 事件循环空掉 → 'close' 永不派发 → promise 永久悬空。
      // Node 22 的 node:test 把这判成 cancelledByParent（node 24 放宽了检查，
      // 于是表现为「本地全绿、CI 后台任务那 4 条全红」）。
      // 后台任务的语义本来就是「进程还在跑、账本负责收尾」，让它撑着循环才是对的。
      return hooks;
    };
    const onIdle = () => {
      if (settled) return;
      // 已退出（close 事件尚未派发）就不算「活着」：交给 close 正常收尾
      if (!proc || proc.exitCode !== null || proc.killed) return;
      const pid = proc.pid;
      const hooks = detachTo('idle');
      if (hooks) return finish({ blocked: false, background: true, detached: true, taskId: hooks.taskId, code: null, pid, note: hooks.note, stdout: out, stderr: err });
      releaseProcess();
      finish({ blocked: false, background: true, code: null, pid, note: idleNote(pid, idle), stdout: out, stderr: err });
    };
    const onYield = () => {
      if (settled) return;
      if (!proc || proc.exitCode !== null || proc.killed) return;
      const hooks = detachTo('yield');
      if (!hooks) return; // 账本满了等情况：照常前台等
      finish({ blocked: false, background: true, detached: true, taskId: hooks.taskId, code: null, pid: proc.pid, note: hooks.note, stdout: out, stderr: err });
    };
    const armIdle = () => {
      if (!idle || settled) return;
      if (idleTimer) clearTimeout(idleTimer);
      idleTimer = setTimeout(onIdle, idle);
      idleTimer.unref?.(); // 看门狗不自己撑住事件循环
    };
    if (signal) signal.addEventListener('abort', onAbort, { once: true });
    // 0.33.7：常驻服务（background:true）交给后台任务账本时，输出写进一个日志文件——
    // 以前 stdio 是 ignore，面板里永远「(没有输出)」，服务起不来（退出码 1）也看不到报错。
    // 用文件而不是管道：FC 退出后服务照样活着（管道断了子进程会 EPIPE 退出）。
    let bgLog = null;
    if (wantsBackground && typeof onDetach === 'function') bgLog = openBackgroundLog();
    try {
      const spawnOptions = {
        cwd: (sandbox ? sandbox.cwd : cwd) && existsSync(String(sandbox ? sandbox.cwd : cwd)) ? String(sandbox ? sandbox.cwd : cwd) : undefined,
        // Every launcher stays hidden. The sandbox wrapper creates its console
        // with SW_HIDE before the restricted child starts; never use detached or
        // visible-window fallbacks, including after DLL initialization failures.
        windowsHide: isWin,
        env,
        // Background commands inherit the same hidden-console setup. Ignore
        // stdio and unref the child instead of changing process creation modes.
        ...(wantsBackground ? { stdio: bgLog ? ['ignore', bgLog.fd, bgLog.fd] : 'ignore' } : {})
      };
      // 决策 1（2026-11-16）：非沙箱路径统一走 Git Bash（用户已装 → 内置 → cmd 回落）。
      // shell:true 会让 Node 用 cmd.exe 套壳，模型写 bash 语法（cat/2>/dev/null/&& $?）就全错。
      const shellSpec = sandbox ? null : resolveShell({ appRoot: shellAppRoot });
      proc = sandbox
        ? spawn(sandbox.file, sandbox.args, { ...spawnOptions, shell: false })
        : spawn(shellSpec.file, shellSpec.args(cmd), {
            ...spawnOptions,
            env: { ...spawnOptions.env, ...(shellSpec.env || {}) },
            shell: false
          });
    } catch (e) {
      bgLog?.close();
      return finish({ blocked: false, code: 1, stdout: '', stderr: e?.message || String(e) });
    }
    bgLog?.close(); // 子进程已经拿到自己的句柄；父进程这份关掉，只按路径读
    if (signal?.aborted) return onAbort(); // spawn 与监听之间被中断
    if (timeout > 0) {
      timer = setTimeout(() => {
        err += '\n[超时已终止]';
        terminateTree(proc);
        finish({ blocked: false, code: 124, stdout: out, stderr: err }); // 不等子树 close，避免孙进程占管道悬挂
      }, timeout);
    }
    proc.stdout?.on('data', (d) => {
      const s = d.toString();
      if (detached) { try { detached.onData?.(s, 'stdout'); } catch { /* 忽略 */ } return; }
      ({ text: out, dropped: outDropped } = appendKeepEnds(out, s, COMMAND_STDOUT_CAP, outDropped));
      armIdle(); // 有输出就重新计时：只要 stdout/stderr 还在滚，就永远不因空闲转后台
    });
    proc.stderr?.on('data', (d) => {
      const s = d.toString();
      if (detached) { try { detached.onData?.(s, 'stderr'); } catch { /* 忽略 */ } return; }
      ({ text: err, dropped: errDropped } = appendKeepEnds(err, s, COMMAND_STDERR_CAP, errDropped));
      armIdle();
    });
    proc.on('close', (c) => {
      if (detached) {
        if (sandbox) { try { sandbox.cleanup?.(); } catch { /* 忽略 */ } }
        try { detached.onExit?.(c ?? 0); } catch { /* 忽略 */ }
        return;
      }
      finish({ blocked: false, code: c ?? 0, stdout: out, stderr: err });
    });
    proc.on('error', (e) => {
      if (detached) { try { detached.onData?.(String(e?.message || e), 'stderr'); detached.onExit?.(1); } catch { /* 忽略 */ } return; }
      finish({ blocked: false, code: 1, stdout: out, stderr: err + e.message });
    });
    if (wantsBackground) {
      const pid = proc.pid;
      // 常驻服务：输出进日志文件（FC 退出后服务照样活着），每秒把新内容交给后台任务账本
      let hooks = null;
      if (typeof onDetach === 'function') {
        try { hooks = onDetach({ pid, reason: 'background', stdout: '', stderr: '', kill: () => terminateTree(proc), logFile: bgLog?.path || '' }); } catch { hooks = null; }
      }
      // 不 unref：下面挂了 proc.once('exit', ...) 等退出回调；
      // unref 会让事件循环空掉、'exit' 不派发（见 releaseProcess 上方那段注释）。
      releaseProcess({ unref: false });
      if (hooks) {
        const tail = bgLog ? tailLogFile(bgLog.path, (s) => { try { hooks.onData?.(s, 'stdout'); } catch { /* 忽略 */ } }) : null;
        proc.once('exit', async (c) => {
          // 完成通知会读取账本，此前要把日志末尾送达。
          try { await tail?.stop(); } catch { /* 忽略 */ }
          try { hooks.onExit?.(c ?? 0); } catch { /* 忽略 */ }
        });
        return finish({ blocked: false, background: true, detached: true, taskId: hooks.taskId, code: null, pid, note: hooks.note, stdout: out, stderr: err });
      }
      return finish({ blocked: false, background: true, code: null, pid, note: backgroundNote(pid), stdout: out, stderr: err });
    }
    const yieldAfter = Number(detachMs) || 0;
    if (yieldAfter > 0 && typeof onDetach === 'function' && !timeout) {
      yieldTimer = setTimeout(onYield, yieldAfter);
      yieldTimer.unref?.();
    }
    armIdle();
    armPing(); // 前 60s 静默；之后每 30s 一条「仍在运行 Ns」（不含输出内容）
  });
}
