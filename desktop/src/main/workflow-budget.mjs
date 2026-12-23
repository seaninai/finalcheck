// @ts-check
// 工作流引擎的预算 / 墙钟（从 workflow.mjs 拆出的叶子模块，0.41.0 重构试验）：
// - 只含无状态纯函数与常量，不 import workflow.mjs（避免与 workflow-script.mjs 形成依赖环）。
// - workflow.mjs 会原样 re-export 这里的全部导出，调用方路径不用改。
import { t } from '../renderer/i18n/core.mjs';

/** 步骤预算（normalizeSteps 校验/clamp 后原样透传给 callStep）。 */
/**
 * @typedef {object} StepBudget
 * @property {number} [maxTurns] 模型轮次上限
 * @property {number} [maxTools] 工具调用上限
 * @property {number} [maxMs] 单步软预算（毫秒）
 * @property {number} [maxStepMs] 单步墙钟（0 = 不限制）
 */

export const DEFAULT_MAX_STEPS = 14;
export const MAX_STEPS_CAP = 64;
export const DEFAULT_CONCURRENCY = 14;
export const MAX_CONCURRENCY = 32; // 引擎侧硬上限（旧版 14；index 仍按自己的 UI 上限 clamp）

// 每步预算（引擎只校验/clamp，原样交给 callStep，由上层执行）
// maxStepMs = 可选的单步墙钟上限；默认 0 = 不限制（不搞墙钟超时），只有显式传正数才生效（留给以后需要的人）
const BUDGET_LIMITS = {
  maxTurns: [1, 50],
  maxTools: [1, 50],
  maxMs: [3000, 600000],
  maxStepMs: [0, 600000],
};

export function clampInt(value, min, max, fallback) {
  if (value === undefined || value === null || value === '') return fallback;
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(min, Math.min(max, Math.trunc(n)));
}

export function normalizeBudget(raw, id) {
  if (typeof raw !== 'object' || Array.isArray(raw)) return { error: t('步骤 {id} 的 budget 必须是对象', { id }) };
  const out = {};
  for (const [key, [min, max]] of Object.entries(BUDGET_LIMITS)) {
    const value = raw[key];
    if (value === undefined || value === null) continue;
    const n = Number(value);
    if (!Number.isFinite(n)) return { error: t('步骤 {id} 的 budget.{key} 必须是数字', { id, key }) };
    out[key] = clampInt(n, min, max, min);
  }
  return { budget: Object.keys(out).length ? out : null };
}

// ---- 单步墙钟（默认关闭）与失败文案（steps / script 共用；上层 callStep 通过 ctx.signal 拿中断信号） ----
// 预算语义（用户明确要求：子代理/工作流不设墙钟超时）：
//   maxStepMs  默认 0 = 不限制；显式正数才会在到点 abort（上限 600000，留给以后需要的人）
//   软工具预算已取消：不再按 300s 自动中止；「模型轮次」默认不设上限（长时间自主工作），显式 budget.maxTurns 才生效
//   用户停止 / 父级 abort 仍然立即生效（control.aborted + chatAbort 都走 ctx.signal）
export function durationText(ms) {
  const n = Math.max(0, Number(ms) || 0);
  return n >= 1000 ? `${Math.round(n / 1000)}s` : `${Math.round(n)}ms`;
}

/** 显式墙钟到点时的文案（失败步骤必须有可读原因，不能是空字符串）
 * @param {number} [ms]
 * @returns {string}
 */
export function stepTimeoutText(ms) {
  return t('单步超时（{duration}）：已中断，产出可能不完整', { duration: durationText(ms) });
}

/** 历史软预算文案（仅保留给旧调用/测试引用；流式子代理已不再按时间强制收尾）
 * @param {number} [ms]
 * @returns {string}
 */
export function softBudgetText(ms) {
  return t('工具预算用尽（{duration}），已强制收尾', { duration: durationText(ms) });
}

export const SUBAGENT_STEP_TIMEOUT_MS = 0; // 单步墙钟默认值：0 = 不限制（不搞墙钟超时；显式 budget.maxStepMs 才生效）
export const STEP_ABORT_GRACE_MS = 1500; // 显式墙钟到点后等 callStep 自己清理的宽限（保留它已产出的部分）
// 盲验（对抗复核）专属上限：其他步骤默认不限时，但复核节点必须能结束。
// 2026-11-11 实测：DAG 的 __verify__ 跑了 62.8 分钟、225 次工具仍未出结论，
// 把并行取证省下来的时间全部吃掉，报告一直拿不到复核结果。默认 60 分钟，0 = 显式关闭。
export const VERIFY_TIMEOUT_MS = 60 * 60 * 1000;
export const VERIFY_TIMEOUT_MAX_MS = 4 * 60 * 60 * 1000;
export const VERIFY_TIMEOUT_CODE = 'VERIFY_TIMEOUT';

/** 解析单步墙钟上限：budget.maxStepMs 显式正数才生效；缺省/非法/0 = 不限制（返回 0）
 * @param {StepBudget|null} [budget]
 * @returns {number}
 */
export function resolveMaxStepMs(budget) {
  return clampInt(budget?.maxStepMs, 0, 600000, 0);
}

/** 盲验节点的专属墙钟上限：verifyTimeoutMs 显式传才覆盖，缺省/非法 = 60 分钟；显式 0 = 关闭上限。
 * @param {number|string|null|undefined} [value]
 * @returns {number}
 */
export function resolveVerifyTimeoutMs(value) {
  // 非法/负数一律回落默认（fail-closed：复核上限不能被坏输入悄悄关掉）；只有显式 0 才关闭。
  if (value === null || value === undefined || value === '') return VERIFY_TIMEOUT_MS;
  const n = Number(value);
  if (!Number.isFinite(n) || n < 0) return VERIFY_TIMEOUT_MS;
  if (n === 0) return 0;
  return Math.min(Math.trunc(n), VERIFY_TIMEOUT_MAX_MS);
}

export function isVerifyStep(step) {
  return String(step?.kind || '').toLowerCase() === 'verify' || !!step?.autoInserted;
}

/**
 * 解析一次 step 调用的实际墙钟上限（纯函数，供 withStepDeadline 与测试共用）。
 * 这里必须区分「普通步骤」与「盲验节点」：
 *   普通步骤沿用 resolveMaxStepMs（显式 maxStepMs，clamp 上限 10 分钟）；
 *   盲验节点用 resolveVerifyTimeoutMs（默认 60 分钟，上限 4 小时）。
 * 曾经的 bug：盲验把 60 分钟写进 budget.maxStepMs，随后被 resolveMaxStepMs 的
 * 10 分钟 clamp 截成 600s，所有盲验实际 10 分钟就被杀（2026-11-11 实测日志里的
 * 「盲验超过 600s 被强制截止」）。
 * @param {{kind?:string|null, autoInserted?:boolean, budget?:StepBudget|null}} [ctx]
 * @returns {number} 毫秒；0 = 不限制
 */
export function resolveStepDeadlineMs(ctx = {}) {
  const raw = ctx?.budget && typeof ctx.budget === 'object' ? ctx.budget.maxStepMs : undefined;
  if (isVerifyStep(ctx)) return resolveVerifyTimeoutMs(raw);
  return resolveMaxStepMs(ctx?.budget);
}

/**
 * 给 callStep 套一层可选中止：
 * - 默认 maxStepMs=0：不设任何墙钟超时，长任务不会被自动 abort；
 * - 显式 budget.maxStepMs>0：到点 abort（ctx.signal），失败原因写成「单步超时」并保留 partial content；
 * - 父级/用户停止（options.signal）永远立即 abort，不等待任何计时器。
 * 正常完成时行为完全不变（timer 清理，结果原样透传）。
 * steps 模式与 script 模式走同一个包装，保证两条链路语义一致。
 * @param {Function} callStep
 * @param {{abortGraceMs?:number, signal?:AbortSignal|null}} [opts]
 * @returns {Function}
 */
export function withStepDeadline(callStep, { abortGraceMs = STEP_ABORT_GRACE_MS, signal: outerSignal = null } = {}) {
  if (typeof callStep !== 'function') return callStep;
  return async (ctx = {}) => {
    const maxMs = resolveStepDeadlineMs(ctx); // 0 = 不限制；盲验走专属上限，不被普通 clamp 截断
    const budget = ctx?.budget && typeof ctx.budget === 'object' && !Array.isArray(ctx.budget)
      ? ctx.budget
      : { maxStepMs: maxMs };
    const ctl = new AbortController();
    let timedOut = false;
    let stopped = false;
    const onOuterAbort = () => {
      stopped = true;
      try { ctl.abort(); } catch { /* 已中断 */ }
    };
    if (outerSignal) {
      if (outerSignal.aborted) onOuterAbort();
      else outerSignal.addEventListener('abort', onOuterAbort, { once: true });
    }
    let timer = null;
    let graceTimer = null;
    let finishRace = null;
    const abortedRace = maxMs > 0 ? new Promise((resolve) => { finishRace = resolve; }) : null;
    if (maxMs > 0) {
      timer = setTimeout(() => {
        timedOut = true;
        try { ctl.abort(); } catch { /* 已中断 */ }
        graceTimer = setTimeout(() => finishRace(null), Math.max(0, Number(abortGraceMs) || 0));
      }, maxMs);
    }
    let out;
    try {
      out = await Promise.race([
        Promise.resolve()
          .then(() => callStep({ ...ctx, budget, signal: ctl.signal }))
          .catch((e) => ({ error: e?.message || t('子代理调用失败') })),
        abortedRace || new Promise(() => { /* 不限制时永不抢跑 */ }),
      ]);
    } finally {
      if (timer) clearTimeout(timer);
      if (graceTimer) clearTimeout(graceTimer);
      outerSignal?.removeEventListener?.('abort', onOuterAbort);
    }
    const base = out && typeof out === 'object' ? out : {};
    const content = String(base.content || base.partialContent || '').trim();
    if (timedOut) {
      // 复核节点的超时必须是「明确状态」，不能只留一句错误：带 VERIFY_TIMEOUT 错误码 →
      // 卡片 chip、结果行、报告 Not covered 都能点名「复核未完成」。
      const verifyTimedOut = isVerifyStep(ctx);
      return {
        ...base,
        ...(content ? { content } : {}),
        timedOut: true,
        ...(verifyTimedOut ? { errorCode: VERIFY_TIMEOUT_CODE } : {}),
        error: verifyTimedOut
          ? t('复核未完成：盲验超过 {duration} 被强制截止（结论按未复核处理）', { duration: durationText(maxMs) })
          : stepTimeoutText(maxMs),
        warnings: [...(Array.isArray(base.warnings) ? base.warnings : []), t('单步超时（{duration}）：已中断', { duration: durationText(maxMs) })],
      };
    }
    if (stopped) {
      // 用户/父级停止：中断即返回，已产出的正文照样保留
      return {
        ...base,
        ...(content ? { content } : {}),
        error: base.error || t('已中断（用户停止）'),
        warnings: [...(Array.isArray(base.warnings) ? base.warnings : []), t('已中断（用户停止）')],
      };
    }
    return out;
  };
}
