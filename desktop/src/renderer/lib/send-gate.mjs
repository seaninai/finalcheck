// 0.41.3：发送闸门的纯逻辑（无 React / 无 DOM，可单测）。
// 用户反馈：「输入框我只有图片也能发过去」——以前 sendOnce 只看正文/粘贴/点评是否为空，
// 只挂了图片附件（没打字）会被当成空消息直接 return，点发送没反应。
// 现在：只要有可发送的文字 **或者** 有附件（含点评截图）就算有内容。
// formatAttachmentBlock / composeFinalText 把「附件清单怎么拼」也收进纯函数，
// 与 splitAttachmentBlock（app-helpers.mjs）的 `\n\n[附件]\n- path` 约定保持一致。

/**
 * @param {{ text?: unknown, files?: Array<{path?: string}|string> }} p
 * @returns {boolean}
 */
export function hasSendableContent({ text = '', files = [] } = {}) {
  if (String(text ?? '').trim()) return true;
  const list = Array.isArray(files) ? files : [];
  return list.some((f) => (typeof f === 'string' ? f.trim() : String(f?.path || '').trim()));
}

/** 附件清单块（空数组返回 ''）：`\n\n[附件]\n- <path>\n- <path>` */
export function formatAttachmentBlock(files = []) {
  const paths = (Array.isArray(files) ? files : [])
    .map((f) => (typeof f === 'string' ? f : f?.path))
    .map((p) => String(p || '').trim())
    .filter(Boolean);
  if (!paths.length) return '';
  return '\n\n[附件]\n' + paths.map((p) => `- ${p}`).join('\n');
}

/** 最终发给模型/落库的正文 = 文字 + 附件块；只有附件时文字为空也成立。 */
export function composeFinalText(text, files = []) {
  return String(text ?? '') + formatAttachmentBlock(files);
}

/** 输入框的发送键（含排队键）是否可用：文字 / 粘贴块 / 点评 / 附件 任一有内容即可。 */
export function canSend({ input = '', pastedBlocks = [], comments = [], attachments = [] } = {}) {
  return Boolean(String(input ?? '').trim())
    || (Array.isArray(comments) && comments.length > 0)
    || canSendFilesOnly({ pastedBlocks, attachments });
}

/** 去掉正文后是否还有别的东西（粘贴块 / 附件）。 */
export function canSendFilesOnly({ pastedBlocks = [], attachments = [] } = {}) {
  return (Array.isArray(pastedBlocks) && pastedBlocks.length > 0)
    || (Array.isArray(attachments) && attachments.length > 0);
}
