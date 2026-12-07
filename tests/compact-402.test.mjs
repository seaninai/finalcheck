// 0.37.3：压缩报 402 的三处修——①错误说人话（原来是裸的 HTTP 402）②超窗的整段前缀不要再发
// ③转写预算封顶（1M 窗口的公式会算出 ~67 万 token 的一次请求，计费网关直接 402）。
//
// 真机案例：ai-accounting 会话（117 条、DB 30MB）手动压缩时界面显示 "Compaction failed: HTTP 402"，
// 用户完全不知道是余额问题；同一份配置的普通小请求却正常——大请求被网关按额度拒绝。
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { summarizeHttpError } from '../desktop/src/main/summarize-core.mjs';
import { transcriptTokensFor } from '../desktop/src/main/ipc/ipc-compact.mjs';
import { COMPACT_TRANSCRIPT_CAP_TOKENS } from '../desktop/src/main/compact.mjs';
import { t, setLanguage } from '../desktop/src/renderer/i18n/core.mjs';

const ROOT = path.resolve(import.meta.dirname, '..');
const read = (rel) => readFileSync(path.join(ROOT, rel), 'utf8').replace(/\r/g, '');

test('摘要请求的 HTTP 错误说人话：402 讲余额、401 讲 Key、429 讲限流、5xx 讲稍后重试，并带供应商/模型', () => {
  const who = { provider: 'opendesignM', model: 'deepseek-v4.1-flash-eco' };
  const e402 = summarizeHttpError(402, who);
  assert.match(e402, /opendesignM \/ deepseek-v4\.1-flash-eco/);
  assert.match(e402, /余额或套餐不足（HTTP 402）/, '要说明是余额/套餐问题（以前只有裸的 HTTP 402）');
  assert.match(e402, /充值|换一个可用模型/, '要给出下一步动作');
  assert.match(summarizeHttpError(401, who), /API Key 无效或已过期/);
  assert.match(summarizeHttpError(429, who), /限流/);
  // 5xx / 其它状态用带占位符的文案，真实调用由 t() 替换 {status}
  assert.match(summarizeHttpError(503, { ...who, t }), /暂时不可用（HTTP 503）/);
  assert.match(summarizeHttpError(418, { ...who, t }), /HTTP 418/);
  // 没有供应商名时不硬拼分隔符
  assert.equal(summarizeHttpError(402).startsWith('余额'), true);
});

test('摘要错误有英文（界面是英文时不出现中文）', () => {
  setLanguage('en');
  try {
    const msg = summarizeHttpError(402, { provider: 'opendesignM', model: 'eco', t });
    assert.match(msg, /Balance or plan quota insufficient \(HTTP 402\)/);
  } finally { setLanguage('zh'); }
});

test('转写预算封顶：超大窗口不再算出 67 万 token 的一次请求，小窗口仍有下限', () => {
  assert.equal(COMPACT_TRANSCRIPT_CAP_TOKENS, 100000);
  assert.equal(transcriptTokensFor(1_000_000), COMPACT_TRANSCRIPT_CAP_TOKENS, '1M 窗口按公式是 ~67 万 → 必须封顶');
  assert.equal(transcriptTokensFor(200_000), COMPACT_TRANSCRIPT_CAP_TOKENS, '20 万窗口的公式值 11.2 万也超过封顶');
  assert.equal(transcriptTokensFor(60_000), 20_000, '小窗口有 2 万下限');
  assert.equal(transcriptTokensFor(0), 100_000, '非法窗口按 20 万处理（(200000-40000)*0.7=11.2 万 → 封顶 10 万）');
});

test('接线：摘要失败走人话函数；两条压缩路径都先判断前缀是否装得下；两处转写预算都封顶', () => {
  const store = read('desktop/src/main/ipc/config-store.mjs');
  assert.match(store, /summarizeHttpError\(res\.status, \{ provider: prov\?\.name/, '不能再抛裸的 HTTP status');
  assert.ok(!/throw new Error\('HTTP ' \+ res\.status\)/.test(store));
  const agent = read('desktop/src/main/agent-service.mjs');
  assert.match(agent, /const prefixRoom = windowTokens - estimateMessagesTokens\(prefix\) - PREFIX_RESERVE_TOKENS/);
  assert.match(agent, /const prefixCombo = Math\.min\(compactMaxTokens, prefixRoom\)/);
  assert.match(agent, /const convoFits = prefixCombo >= 2000/);
  assert.match(agent, /summarizeConvo: convoFits \? convoSummarizer\(prefix, prefixCombo\) : null/, '装不下就不发整段前缀（改用有界转写）；装得下就收窄输出上限照发');
  assert.match(agent, /const prefixRoom = windowTokens - estimateMessagesTokens\(convo\) - PREFIX_RESERVE_TOKENS/);
  assert.match(agent, /summarizeConvo: convoFits \? convoSummarizer\(convo\.slice\(\), prefixCombo\) : null/);
  assert.match(agent, /Math\.min\(COMPACT_TRANSCRIPT_CAP_TOKENS, Math\.max\(20000/, '自动压缩的转写预算要封顶');
  const ipc = read('desktop/src/main/ipc/ipc-compact.mjs');
  assert.match(ipc, /Math\.min\(COMPACT_TRANSCRIPT_CAP_TOKENS, Math\.max\(20000/, '手动压缩的转写预算也要封顶');
});
