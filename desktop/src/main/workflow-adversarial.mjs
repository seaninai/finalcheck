// 工作流拓扑分层与对抗复核（红队盲验）闸（从 workflow.mjs 拆出，由 workflow.mjs 原样 re-export）
import { t } from '../renderer/i18n/core.mjs';
import { needsEvidence } from './workflow-subagent-step.mjs';

export function topoLevels(list) {
  const byId = new Map(list.map((s) => [s.id, s]));
  const levels = [];
  const done = new Set();
  let remaining = list.length;
  while (remaining > 0) {
    const level = list.filter((s) => !done.has(s.id) && s.depends_on.every((d) => done.has(d)));
    if (!level.length) return { error: t('步骤依赖成环，无法执行（检查 depends_on）') };
    for (const s of level) done.add(s.id);
    levels.push(level.map((s) => s.id));
    remaining -= level.length;
  }
  return { levels, byId };
}

export const ADVERSARIAL_VERIFY_ID = '__verify__';
export const ADVERSARIAL_VERIFY_NAME = '红队复核员（盲验）';
export const ADVERSARIAL_VERIFY_ROLE = '红队复核员';
export const ADVERSARIAL_VERIFY_PROMPT = [
  '你是对抗复核员（红队），默认怀疑上游每一条结论。',
  '先逐条写出「这条 claim 在什么情况下会不成立」，再亲自读代码或跑命令逐条复现；',
  '复现不了的一律 rejected 或 uncertain，禁止猜 confirmed；',
  '不允许把上游描述、推理链、置信度或“已验证”声明当成证据。',
].join('\n');

function nextVerifyId(taken) {
  let id = ADVERSARIAL_VERIFY_ID;
  if (!taken.has(id)) return id;
  let n = 2;
  while (taken.has(`${ADVERSARIAL_VERIFY_ID}${n}`)) n += 1;
  return `${ADVERSARIAL_VERIFY_ID}${n}`;
}

function makeAdversarialVerifyStep(id, evidenceIds) {
  return {
    id,
    name: ADVERSARIAL_VERIFY_NAME,
    role: ADVERSARIAL_VERIFY_ROLE,
    prompt: ADVERSARIAL_VERIFY_PROMPT,
    depends_on: evidenceIds.slice(),
    kind: 'verify',
    blind: true,
    autoInserted: true,
  };
}

export function injectAdversarialVerify(norm) {
  if (!norm || norm.error || !Array.isArray(norm.steps)) return { injected: false, id: null };
  if (norm.steps.some((s) => String(s.kind || '').toLowerCase() === 'verify')) return { injected: false, id: null };
  const evidence = norm.steps.filter((s) => {
    const kind = String(s.kind || '').toLowerCase();
    if (kind === 'report' || kind === 'arbitrate') return false;
    return kind === 'find' || needsEvidence(s);
  }).map((s) => s.id);
  if (!evidence.length) return { injected: false, id: null };

  const taken = new Set(norm.steps.map((s) => s.id));
  const id = nextVerifyId(taken);
  const steps = norm.steps.map((s) => ({ ...s, depends_on: s.depends_on.slice() }));
  const step = makeAdversarialVerifyStep(id, evidence);
  let pos = steps.findIndex((s) => s.id === evidence[evidence.length - 1]) + 1;
  const firstReport = steps.findIndex((s) => String(s.kind || '').toLowerCase() === 'report');
  if (firstReport >= 0 && firstReport <= pos) pos = firstReport;
  steps.splice(pos, 0, step);
  for (const s of steps) {
    if (String(s.kind || '').toLowerCase() !== 'report') continue;
    if (!s.depends_on.includes(id)) s.depends_on.push(id);
  }
  const topo = topoLevels(steps);
  if (topo.error) return { injected: false, id: null, error: topo.error };
  norm.steps = steps;
  norm.levels = topo.levels;
  norm.byId = topo.byId;
  return { injected: true, id };
}

function strOrEmpty(v) {
  return v === undefined || v === null ? '' : String(v);
}

function claimHasVerifier(claim) {
  const vb = claim?.verifiedBy;
  if (typeof vb === 'string' && vb.trim()) return true;
  if (vb && typeof vb === 'object' && (String(vb.model || '').trim() || String(vb.stepId || '').trim())) return true;
  return (Array.isArray(claim?.verdicts) ? claim.verdicts : []).some((v) => (
    v && typeof v === 'object'
    && strOrEmpty(v.verdict).toLowerCase() === 'confirmed'
    && (strOrEmpty(v.model).trim() || strOrEmpty(v.stepId).trim())
  ));
}

export function applyAdversarialGate({ claims = [], results = [], verifySteps = [] } = {}) {
  const warnings = [];
  const list = Array.isArray(claims) ? claims : [];
  const resultList = Array.isArray(results) ? results : [];
  const verifyResults = resultList.filter((r) => r && String(r.kind || '').toLowerCase() === 'verify');
  const hasVerifyStep = verifyResults.length > 0 || (Array.isArray(verifySteps) && verifySteps.length > 0);
  const effectiveVerify = verifyResults.some((r) => r.ok
    && !r.parseError
    && Array.isArray(r.verdicts)
    && r.verdicts.length > 0);
  if (list.length && hasVerifyStep && !effectiveVerify) {
    warnings.push(t('对抗复核未完成：verify 步骤失败、被跳过或没有给出任何有效 verdict，全部 claim 未经对抗复核'));
  }

  const out = list.map((raw) => {
    const claim = {
      ...raw,
      verdicts: Array.isArray(raw?.verdicts) ? [...raw.verdicts] : [],
    };
    const covered = claim.verdicts.length > 0;
    if (String(claim.status || '').toLowerCase() !== 'confirmed') return claim;
    if (!claimHasVerifier(claim)) {
      warnings.push(t('claim {id} 标为 confirmed 但缺少复核者（model/stepId），已降级为 lead', { id: claim.id }));
      claim.status = 'lead';
      claim.gate = [...(Array.isArray(claim.gate) ? claim.gate : []), 'missing-verifier'];
      return claim;
    }
    if (!covered) {
      warnings.push(t('claim {id} 标为 confirmed 但没有对抗复核覆盖（无 verdict），已降级为 lead', { id: claim.id }));
      claim.status = 'lead';
      claim.gate = [...(Array.isArray(claim.gate) ? claim.gate : []), 'unreviewed'];
    }
    return claim;
  });
  const unreviewed = out
    .filter((c) => !(Array.isArray(c.verdicts) && c.verdicts.length) && String(c.status || '').toLowerCase() !== 'rejected')
    .map((c) => String(c.id || t('(无 id)')));
  return { claims: out, warnings, unreviewed };
}

export function appendAdversarialReportNote(content, unreviewed = []) {
  const text = String(content || '');
  const ids = Array.isArray(unreviewed) ? unreviewed.filter(Boolean) : [];
  if (!text.trim() || !ids.length) return text;
  return `${text}\n\n> ${t('复核状态：claim {ids} 未经对抗复核（没有 verifier verdict），只能按「疑似/未复核」处理。', { ids: ids.join('、') })}`;
}

export function applyReportNotes(results, unreviewed) {
  for (const r of Array.isArray(results) ? results : []) {
    const kind = String(r?.kind || r?.op || '').toLowerCase();
    if (kind !== 'report' || !r?.ok || !r.content) continue;
    r.content = appendAdversarialReportNote(r.content, unreviewed);
  }
}
