// 监听器的「来源」：真正去外面查一次，把结果变成统一的条目。
//
// 两个来源：
//   · github-issues —— 查 GitHub 的「列出 issue」接口。这是用户点名的场景（「有新的 issue 就收到消息」）。
//   · command       —— 定时跑一条命令，把输出当条目。这是通用口子：想盯任何东西，
//                      自己写个脚本打印出来就行（对应用户说的「类似于自己写监听 issue 的脚本」）。
//
// 失败分三类，调度器对它们的处理完全不同（见 listener-scheduler.mjs）：
//   fatal       永久失败：仓库不存在、令牌失效、会话没了、命令被安全策略拦下 → 立刻停用并说明原因
//   rateLimited 额度用完 → 等到额度重置再查，不算失败次数
//   transient   临时失败：断网、超时、接口 5xx、命令退出码非 0 → 指数退避，连续很多次才停用
//   （不分的话，电脑离线十几分钟所有监听器就全停了。）
//
// 三条纪律：
//   ① 这个模块不自己读环境变量。令牌和环境变量快照都由调用方注入 —— 一是为了纯 Node 可测，
//      二是为了让「令牌从哪来」只有一处答案（每次检查时现取，存档里永远没有）。
//   ② 错误信息里不带令牌、不带响应头。错误会进面板、进日志。
//   ③ 命令每次执行前都过一遍护栏：建的时候查过一次不算数，它引用的脚本之后可以被改写。
import { existsSync } from 'node:fs';
import { githubIssuesUrl, githubIssuesToItems, parseCommandItems, LISTENER_LIMITS } from './listeners.mjs';
import { runCommand } from './shell.mjs';
import { scrubEnv, checkCommand as policyCommandCheck } from './policy.mjs';
import { desktopBypassVerdict } from './desktop-bypass.mjs';

const GITHUB_TIMEOUT_MS = 20_000;    // 查 GitHub 的超时（再长就会把一次 tick 拖很久）
const COMMAND_TIMEOUT_MS = 30_000;   // 监听命令的超时：比 run_command 的 60s 短，它是后台定时跑的
const HOUR_MS = 3600_000;

/** 令牌只从环境变量来（GITHUB_TOKEN 或 gh 自己用的 GH_TOKEN）。返回去空白后的值；没设就是空串。 */
export function githubTokenFromEnv(env = process.env) {
  return String(env?.GITHUB_TOKEN || env?.GH_TOKEN || '').trim();
}

// 没有令牌时 GitHub 每个 IP 每小时只给 60 次。建监听器时算过一笔静态账，但那管不住两种情况：
// 「有令牌时建的、后来令牌没了」和基线探测用掉的那几次。所以运行期再记一个滑动窗口。
const anonWindow = [];
function anonBudgetExhausted(now) {
  while (anonWindow.length && anonWindow[0] <= now - HOUR_MS) anonWindow.shift();
  if (anonWindow.length >= LISTENER_LIMITS.MAX_ANON_REQ_PER_HOUR) return anonWindow[0] + HOUR_MS;
  anonWindow.push(now);
  return 0;
}
export function __resetAnonWindowForTest() { anonWindow.length = 0; }

const clock = (ms) => new Date(ms).toLocaleTimeString();

/**
 * 查一次 GitHub issue。
 * @returns {Promise<{ok:true, items:object[]} | {ok:false, error:string, fatal?:boolean, rateLimited?:boolean, retryAtMs?:number, transient?:boolean}>}
 */
export async function checkGithubIssues(listener, { fetchImpl = globalThis.fetch, token = '' } = {}) {
  if (!token) {
    const waitUntil = anonBudgetExhausted(Date.now());
    if (waitUntil) {
      return { ok: false, rateLimited: true, retryAtMs: waitUntil + 5000, error: `没有令牌时每小时最多查 ${LISTENER_LIMITS.MAX_ANON_REQ_PER_HOUR} 次，${clock(waitUntil + 5000)} 之后恢复` };
    }
  }
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), GITHUB_TIMEOUT_MS);
  try {
    const res = await fetchImpl(githubIssuesUrl(listener), {
      headers: {
        Accept: 'application/vnd.github+json',
        'X-GitHub-Api-Version': '2022-11-28',
        'User-Agent': 'FinalCheck',
        ...(token ? { Authorization: `Bearer ${token}` } : {})
      },
      signal: controller.signal
    });
    if (res.status === 200) {
      return { ok: true, items: githubIssuesToItems(await res.json(), { labels: listener.labels, repo: listener.repo }) };
    }
    const remaining = res.headers?.get?.('x-ratelimit-remaining');
    const resetSec = Number(res.headers?.get?.('x-ratelimit-reset'));
    const retryAfterSec = Number(res.headers?.get?.('retry-after'));
    if (res.status === 429) {
      // 429 一律按额度处理：可能是主限额，也可能是二级限额（并发太猛）。没见过头的 429
      // 归成 fatal 会让一次限流永久停掉监听器——宁可退避。
      const retryAtMs = resetSec > 0 ? resetSec * 1000 + 5000 : Date.now() + Math.max(retryAfterSec, 300) * 1000 + 5000;
      return {
        ok: false, rateLimited: true, retryAtMs,
        error: `GitHub 在限流（没令牌时每小时只有 60 次），${clock(retryAtMs)} 之后自动恢复`
      };
    }
    if (res.status === 403) {
      // 主限额：remaining 归零；二级限额（请求太猛）：看 retry-after
      if (remaining === '0' || retryAfterSec > 0) {
        const primary = remaining === '0' && resetSec > 0;
        // 多留 5 秒，别踩着整点再撞一次
        const retryAtMs = primary ? resetSec * 1000 + 5000 : Date.now() + Math.max(retryAfterSec, 60) * 1000 + 5000;
        return {
          ok: false, rateLimited: true, retryAtMs,
          error: `GitHub 接口的额度用完了（没有令牌时每小时只有 60 次），${clock(retryAtMs)} 之后自动恢复`
        };
      }
      return { ok: false, fatal: true, error: 'GitHub 拒绝访问这个仓库（多半是私有仓库而没有权限）' };
    }
    if (res.status === 404) return { ok: false, fatal: true, error: '仓库不存在或没有权限（私有仓库需要设置 GITHUB_TOKEN 环境变量）' };
    if (res.status === 401) return { ok: false, fatal: true, error: 'GITHUB_TOKEN 无效或已过期，请到 github.com/tokens 重新生成' };
    return { ok: false, transient: true, error: `GitHub 接口返回 ${res.status}` };
  } catch (error) {
    const reason = error?.name === 'AbortError' ? `${GITHUB_TIMEOUT_MS / 1000} 秒内没有响应` : String(error?.message || error);
    return { ok: false, transient: true, error: `连不上 GitHub：${reason.slice(0, 200)}` };
  } finally {
    clearTimeout(timer);
  }
}

/**
 * 命令每次执行前的护栏：策略黑名单 + 桌面操作绕路检测（strict：不看桌面操作授权——授权会过期，监听器不会）。
 * 返回空串 = 可以执行；否则是给用户看的原因。
 */
async function guardCommand(command, cwd) {
  const policyVerdict = policyCommandCheck({}, command);
  if (!policyVerdict.ok) return `命令不再允许执行：${policyVerdict.reason}`;
  const bypass = await desktopBypassVerdict(command, cwd, null, { strict: true });
  return bypass ? `命令不再允许执行：${String(bypass.error).slice(0, 200)}` : '';
}

/**
 * 跑一次监听命令。
 * `run` 默认就是 run_command 用的那个执行器（Git Bash、灾难命令拦截、输出截断都沿用），只是超时更短。
 * @returns {Promise<{ok:true, items:object[]} | {ok:false, error:string, fatal?:boolean, transient?:boolean}>}
 */
export async function checkCommand(listener, { run = runCommand, env, guard = guardCommand } = {}) {
  const cwd = listener?.projectPath || null;
  // 目录不存在就失败，不往下跑：执行器在 cwd 无效时会悄悄回落到程序自己的目录
  if (!cwd) return { ok: false, fatal: true, error: '这个会话没有项目目录，命令监听器不知道在哪里执行' };
  if (!existsSync(cwd)) return { ok: false, transient: true, error: `项目目录不存在：${cwd}` };
  const command = String(listener?.command ?? '');
  try {
    const blocked = await guard(command, cwd);
    if (blocked) return { ok: false, fatal: true, error: blocked };
    // 不传 env 时也不能让子进程继承完整的环境变量：默认就是脱敏后的快照（和 run_command 同一口径）
    const r = await run(command, { cwd, timeoutMs: COMMAND_TIMEOUT_MS, env: env || scrubEnv(process.env).env });
    if (r?.blocked) return { ok: false, fatal: true, error: '命令被安全策略拦截（灾难性操作）' };
    if (r?.code === 124) return { ok: false, transient: true, error: `命令超过 ${COMMAND_TIMEOUT_MS / 1000} 秒没有结束，已终止` };
    if (r?.code !== 0) {
      const detail = String(r?.stderr || r?.stdout || '').trim().slice(0, 300);
      return { ok: false, transient: true, error: `命令退出码 ${r?.code ?? '?'}${detail ? `：${detail}` : ''}` };
    }
    return { ok: true, items: parseCommandItems(r?.stdout) };
  } catch (error) {
    return { ok: false, transient: true, error: `命令没能执行：${String(error?.message || error).slice(0, 300)}` };
  }
}

/** 按类型分派。env / token / fetchImpl / policyMode 都由调用方注入。 */
export async function checkListener(listener, { fetchImpl, token = '', env, run, guard, policyMode = null } = {}) {
  if (listener?.type === 'command') {
    // 只读模式是用户设的闸：定时跑命令的监听器在这个模式下不执行。
    // 跳过而不是失败——用户把模式切回来，监听器应该自己恢复，不该因为「当时是只读」被停用。
    const mode = typeof policyMode === 'function' ? await Promise.resolve().then(policyMode).catch(() => null) : policyMode;
    if (mode === 'readonly') return { ok: true, skipped: true, reason: '当前是只读模式，命令监听器这次没有执行' };
    return checkCommand(listener, { env, run, guard });
  }
  if (listener?.type === 'github-issues') return checkGithubIssues(listener, { fetchImpl, token });
  return { ok: false, fatal: true, error: `不认识的监听类型：${String(listener?.type).slice(0, 30)}` };
}

/**
 * 主进程实际接给调度器的那一条：令牌和环境变量快照**每次检查时现取**（用户改了环境变量、
 * 重启后生效的逻辑都在这一处）。policyMode 也每次现读（设置里切只读后立刻生效）。
 */
export function defaultCheck(listener, { policyMode = null } = {}) {
  return checkListener(listener, { token: githubTokenFromEnv(), policyMode });
}
