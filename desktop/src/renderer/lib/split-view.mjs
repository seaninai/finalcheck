// 0.43.0 分屏（把另一条会话拉到当前对话右侧）的纯逻辑：不碰 React，方便单测。
// 拖拽用自定义 MIME 类型，只会接住「侧栏会话行」自己的拖动——
// 拖文件 / 图片进对话区照旧是加附件，走各输入框原有的 onDrop。
import { composeFinalText } from './send-gate.mjs';

export const SPLIT_MIME = 'application/x-fc-session';

/** 这条会话能不能分屏：手机网页 / 没有会话 / 就是当前会话 → 不能（调用方按普通打开处理） */
export function canSplitWith({ activeId = null, sessionId = '', mobile = false } = {}) {
  if (mobile) return false;
  const sid = String(sessionId || '');
  return !!sid && sid !== String(activeId || '');
}

/** 这次拖动是不是「拖会话行」：只认类型，不读数据（dragover 阶段数据读不到） */
export function isSplitDrag(dataTransfer) {
  try {
    return Array.from(dataTransfer?.types || []).includes(SPLIT_MIME);
  } catch {
    return false;
  }
}

/** 从拖放事件里取会话 id（drop 阶段才读得到）；不是分屏拖动返回 '' */
export function splitIdFromDrop(dataTransfer) {
  if (!isSplitDrag(dataTransfer)) return '';
  try {
    return String(dataTransfer.getData(SPLIT_MIME) || '').trim();
  } catch {
    return '';
  }
}

/** 按 id 在各项目的会话缓存里找会话（分屏标题用；没加载过的项目找不到 → null） */
export function findSessionRecord(lists, sessionId) {
  const sid = String(sessionId || '');
  if (!sid) return null;
  for (const list of Array.isArray(lists) ? lists : []) {
    const hit = Array.isArray(list) ? list.find((s) => s && String(s.id) === sid) : null;
    if (hit) return hit;
  }
  return null;
}

/**
 * 排队消息 → 分屏面板内部用的队列项。和主对话的队列项同一套字段（text / pasted / previews），
 * 这样两边存的是同一份盘（sessions.queueSave / queueGet），互相恢复出来都能发。
 * @param {{text?: string, pasted?: string[], previews?: object[]}} o
 */
export function makeQueueItem({ text = '', pasted = [], previews = [] } = {}) {
  const typed = String(text || '');
  const blocks = (Array.isArray(pasted) ? pasted : []).filter((x) => String(x || '').trim());
  const files = Array.isArray(previews) ? previews : [];
  return {
    id: `split-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`,
    text: typed,
    rawText: typed,
    pasted: blocks,
    previews: files,
    finalText: composeFinalText([typed, ...blocks].filter((x) => x.trim()).join('\n\n'), files)
  };
}

/**
 * 盘上存的排队消息 → 队列项。恢复出来的一律标成「待发送」（hold）：不自动发，等用户点「发送」
 * （和主对话「重启后恢复成待发送」同一规矩）。后台任务自动续跑那种（bgAuto）不恢复，
 * 发出去模型也看不到结果。
 * @param {unknown} stored
 * @returns {Array<object>}
 */
export function restoreQueueItems(stored) {
  return (Array.isArray(stored) ? stored : [])
    .filter((it) => it && typeof it === 'object' && !it.bgAuto)
    .map((it) => ({
      ...it,
      id: typeof it.id === 'string' && it.id ? it.id : `split-${Math.random().toString(36).slice(2, 10)}`,
      pasted: Array.isArray(it.pasted) ? it.pasted.filter((x) => typeof x === 'string') : [],
      previews: Array.isArray(it.previews) ? it.previews : [],
      finalText: typeof it.finalText === 'string' && it.finalText
        ? it.finalText
        : composeFinalText([it.text, ...(Array.isArray(it.pasted) ? it.pasted : [])].filter(Boolean).join('\n\n'), it.previews || []),
      hold: true
    }))
    .filter((it) => it.finalText);
}
