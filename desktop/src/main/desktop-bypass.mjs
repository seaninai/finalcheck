// 桌面操作绕路检测 + 注入闸脚本文件扫描（从 agent-tools.mjs 原样搬出，0.37.0）。
//
// 为什么单独成模块：这段判定现在有两个调用方 —— run_command（每次执行前）和「命令监听器」
// （创建时 + 每次定时执行前）。监听器是以后每隔一阵自动重跑的命令：
//   · 只在创建时把一次关没有意义，之后引用的脚本可以被改写；
//   · 所以它每次执行前都要过同一道闸，而监听器的来源模块不该为此去依赖整个 agent-tools。
// 判定逻辑本身一字未改（regex、脚本扫描、拒绝文案都照旧）。
import path from 'node:path';
import { readFileSync, statSync } from 'node:fs';

// ---- 0.29.7 注入闸脚本文件扫描 ----
// 真机实证的缺口：模型写 final_send.ps1 后 `powershell -NoProfile -File D:/CUBUtesting/final_send.ps1`
// ——关键词全在脚本文件里、命令行只有 powershell，闸扫不到。修法：命令行命中编译/执行上下文时，
// 把 -File/-f 引用的本地脚本与内联 heredoc 正文一并纳入同一对 INJECTION_KEYWORDS×INJECTION_COMPILER
// 判定。文件不存在/读不到 → 放行（保持现状，不新增失败模式）。
const INJECTED_SCRIPT_MAX_BYTES = 512 * 1024; // 注入脚本不会更长；避免把大文件整个读进来
const INJECTION_COMPILER_TOKEN = /(?:^|[\s"'&(])(?:powershell|pwsh|python3?|cscript(?:\.exe)?)\b/i;

function readScriptBody(rawPath, cwd) {
  try {
    const p = String(rawPath || '').trim().replace(/^"+|"+$/g, '').replace(/^'+|'+$/g, '');
    if (!p || /^https?:/i.test(p) || p.includes('\u0000')) return null;
    const abs = path.isAbsolute(p) ? p : path.join(cwd || process.cwd(), p);
    const st = statSync(abs);
    if (!st.isFile() || st.size > INJECTED_SCRIPT_MAX_BYTES) return null;
    return { abs, body: readFileSync(abs, 'utf8') };
  } catch { return null; } // 文件不存在/读不到 → 放行
}

/**
 * 收集命令引用的脚本正文（-File/-f 指向的本地文件 + 内联 heredoc 代码块）。
 * -f 只认编译/执行器（powershell/pwsh/python/cscript）所在命令段内的出现，避免 `grep -f` 之类误伤。
 * @param {string} cmd 完整命令串
 * @param {string|null} [cwd] 相对路径的解析基准（run_command 的 cwd）
 * @returns {{files:string[], bodies:string[]}} files 仅为可读文件（body 非空才计入）
 */
export function collectInjectedScriptBodies(cmd, cwd = null) {
  const files = [];
  const bodies = [];
  const text = String(cmd || '');
  if (!text) return { files, bodies };
  // ① -File/-f 引用的本地脚本（按 && || ; | 换行切段，段内必须出现编译/执行器才抽 -f*）
  for (const seg of text.split(/&&|\|\||;|\||\r?\n/)) {
    const s = seg.trim();
    if (!s || !INJECTION_COMPILER_TOKEN.test(s)) continue;
    const flagRe = /(?:^|[\s"'&(])-f(?:ile)?\s+(?:"([^"]+)"|'([^']+)'|([^\s'"&|;<>]+))/gi;
    let m;
    while ((m = flagRe.exec(s))) {
      const found = readScriptBody(m[1] || m[2] || m[3], cwd);
      if (found?.body) { files.push(found.abs); bodies.push(found.body); }
    }
  }
  // ② 内联 heredoc 正文（<<[-]TAG … TAG）：python - <<'PY' 这类把脚本贴在命令里的写法
  const lines = text.split(/\r?\n/);
  for (let i = 0; i < lines.length; i += 1) {
    const h = /<<-?\s*['"]?([A-Za-z_][A-Za-z0-9_]*)['"]?\s*$/.exec(lines[i]);
    if (!h) continue;
    const body = [];
    let closed = false;
    for (let j = i + 1; j < lines.length; j += 1) {
      if (lines[j].trim() === h[1]) { closed = true; i = j; break; }
      body.push(lines[j]);
    }
    if (closed && body.length) bodies.push(body.join('\n'));
  }
  return { files, bodies };
}

const INJECTION_KEYWORDS = /keybd_event|SendInput|mouse_event|SetForegroundWindow|AttachThreadInput|SetWindowsHookEx|System\.Windows\.Forms\.SendKeys|SetCursorPos/i;
// 0.30.0（追加项 5，用户拍板）：窗口状态变更组 = **无条件拒绝**（不看 CU 授权）。
// 它要解决的是「模型反复写 .ps1 刷屏做窗口激活/置顶」的绕路（真实会话日志：write_file .tmp_*.ps1
// → powershell -File → taskkill 循环），授权放行等于给一条绕过口。只禁「改变窗口状态」的调用；
// 只读诊断（GetWindowText/EnumWindows/GetWindowRect/GetWindowLong/Get-Process/IsWindowVisible）
// 一律放行——排查窗口问题必须还能用 run_command。
const WINDOW_STATE_KEYWORDS = /SetWindowPos|ShowWindow|AppActivate|SwitchToThisWindow|SetWindowPlacement|MoveWindow|SetForegroundWindow/i;
const INJECTION_COMPILER = /Add-Type|csc(\.exe)?[\s"']|cscript(\.exe)?[\s"']|powershell|pwsh|python\s|ctypes|rundll32/i;

/**
 * 桌面操作绕路检测：这条命令是不是在借 run_command 模拟键鼠 / 改变窗口状态，从而绕过 computer_* 的防线。
 * 返回 null = 没问题；否则是要直接返回给模型的拒绝结果。
 *
 * 两处调用：run_command（每次执行前）与「命令监听器」（创建时 + 每次执行前）。
 *
 * strict（监听器用）：模拟键鼠一律拒绝，不看桌面操作授权。run_command 里「CU 会话内可放行」的依据是
 * 用户此刻授予的桌面操作权限，而授权会到期、会话会结束，监听器却一直定时重跑 ——
 * 没有一份长期有效的授权能支撑它，所以不给这个口。
 */
export async function desktopBypassVerdict(cmd, runCwd = null, getDesktopToolsAsync = null, { strict = false } = {}) {
  const injected = collectInjectedScriptBodies(cmd, runCwd);
  const injectionPayload = [cmd, ...injected.bodies].join('\n');
  const windowStateHit = INJECTION_COMPILER.test(cmd) && WINDOW_STATE_KEYWORDS.test(injectionPayload)
    ? (injectionPayload.match(WINDOW_STATE_KEYWORDS) || [])[0]
    : null;
  if (windowStateHit) {
    return {
      error: `命令在改变窗口状态（命中 ${windowStateHit}）。窗口激活/置顶/移动/查找必须用 computer_* 工具：computer_action focus（传 hwnd）激活窗口，computer_screenshot target:"window" 找窗口（可传 window_title/hwnd），点进窗口内部用 computer_action click。run_command + 脚本路不允许做窗口操作——真实会话里写 .ps1 反复刷新窗口把界面卡到一顿一顿、几十轮都没完成一次窗口切换；有 CU 授权也一样拒绝。只读诊断（GetWindowText/EnumWindows/GetWindowRect/Get-Process）不受此限。`,
      deniedBy: 'policy',
      redirect: 'computer_focus_or_window_screenshot'
    };
  }
  if (INJECTION_COMPILER.test(cmd) && INJECTION_KEYWORDS.test(injectionPayload)) {
    if (/AttachThreadInput|SetWindowsHookEx/i.test(injectionPayload)) {
      return { error: '命令包含 AttachThreadInput / SetWindowsHookEx——会把目标应用的输入队列与脚本线程纠缠（实测曾把微信锁死到无法点击），无条件拒绝。键鼠注入请走 computer_* 工具。', deniedBy: 'policy' };
    }
    let injectionGranted = [];
    if (!strict && typeof getDesktopToolsAsync === 'function') {
      try { injectionGranted = (await getDesktopToolsAsync())?.computerUse?.grantedApps?.() ?? []; } catch { /* ignore */ }
    }
    if (!injectionGranted.length) {
      return { error: '命令在模拟键鼠/前台操作（keybd_event/SendInput/SetForegroundWindow 等）。这会绕过桌面操作的三层安全防线——必须先 computer_request_access 获得桌面操作授权（CU 会话内放行），或改用 computer_* 工具。', deniedBy: 'policy' };
    }
  }
  return null;
}
