// 会话自动命名（0.43.0，仿 fcloud 2.8.0）：
// 首条消息发出后，主进程并行让模型读一遍这条消息，起一个 3~12 字的主题标题。
// 以前 max_tokens 只有 200：推理模型会先把预算烧在思考上，正文标题拿不到 → 标题永远停在
// 用户的第一句话上（用户报的「会话命名不是 AI 总结的名字」）。现在给足预算 + 60 秒上限，
// 并把清洗规则独立成纯函数，方便单测。

export const TITLE_SYSTEM_PROMPT = [
  '你是会话标题生成器。根据用户发给助手的第一条消息，起一个简短的会话标题，概括用户想做的事。',
  '规则：',
  '- 用用户消息的语言（中文消息用中文，英文消息用英文）。',
  '- 中文 4~12 个字；英文 2~6 个词，首字母大写（Title Case）。',
  '- 名词短语为主，例如「香水品牌官网」「季度复盘 PPT」「Python 爬虫调试」「Landing Page for Coffee Shop」。',
  '- 不要引号、书名号、句末标点、表情、前缀（如「标题：」），不要解释。',
  '- 消息只是打招呼或没有明确主题时，用「日常问候」/「Casual Greeting」这类概括。',
  '只输出标题本身。'
].join('\n');

/**
 * 清洗模型输出：只取第一行，去列表符号 / 包裹符 / 「标题：」前缀 / 句末标点，长度兜底。
 * 与 fcloud conversation-title.ts 的 cleanTitle 同规则。
 * 注意只剥**首尾**的标点：中间的点、冒号要留（「Node.js 入门」「Setup v1.2」是正常标题）。
 * 顺序：先剥外层包裹，再剥前缀，再剥一次里层包裹——模型爱写成「**标题：香水官网**」或
 * 「标题：“季度复盘”」，只剥一次的话会剩下「标题：香水官网」或带引号。
 * @param {string} raw
 * @returns {string}
 */
export function cleanSessionTitle(raw) {
  // 有的网关把推理过程内联在正文里（<think>…</think>）：先整块去掉，否则「第一行」取到的是思考内容
  let t = (String(raw ?? '').replace(/<think>[\s\S]*?<\/think>/gi, '').split(/\r?\n/).map((line) => line.trim()).find((line) => line !== '') ?? '');
  const WRAP = /^[\s"'“”‘’「」『』《》【】*#`]+|[\s"'“”‘’「」『』《》【】*#`。．.！!？?，,；;：:、~～…]+$/gu;
  t = t.replace(/^(?:[-•·]\s+|\d+[.、)]\s+)/, '').trim(); // 列表符号（「- 」「• 」「1. 」）
  t = t.replace(WRAP, '').trim();
  t = t.replace(/^(标题|会话标题|title)\s*[:：]\s*/i, '').trim();
  t = t.replace(WRAP, '').trim();
  const chars = [...t];
  if (chars.length > 40) t = chars.slice(0, 40).join('');
  return t;
}
