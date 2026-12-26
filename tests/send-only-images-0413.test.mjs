// 0.41.3：三项用户要求的回归（纯函数 + 接线源码守卫）
// ① 输入框只有图片（没打字）也能发出去（以前 sendOnce 只看正文/粘贴/点评，只有附件时直接 return；
//    Composer 的发送键也只数文字/粘贴/点评，只挂图时是灰的）。
// ② PDF 页码跟着右栏 tab 的 payload.pdfPage 走：切会话 / 切标签再回来，从原来的页继续。
// ③ 上下文用量按会话缓存：切会话立刻出值；切会话时不等 500ms 防抖就重拉；响应只写回请求时的那个会话。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';

import { hasSendableContent, formatAttachmentBlock, composeFinalText, canSend } from '../desktop/src/renderer/lib/send-gate.mjs';
import { ctxStatsKey, getCtxStats, putCtxStats, ctxRefreshDelay, dropCtxStats } from '../desktop/src/renderer/lib/ctx-stats-cache.mjs';
import { normalizePdfPage, pdfPageOfPayload } from '../desktop/src/renderer/lib/pdf-page.mjs';

const repoRoot = path.resolve(import.meta.dirname, '..');
const read = (p) => readFileSync(path.join(repoRoot, p), 'utf8');

/* ---------- ① 只有图片也能发 ---------- */

test('send-gate: 只有附件（没文字）算可发送；既没文字也没附件才算空', () => {
  assert.equal(hasSendableContent({ text: '', files: [{ path: 'D:/x/a.png' }] }), true, '只有图片必须能发');
  assert.equal(hasSendableContent({ text: '   ', files: ['D:/x/a.png'] }), true);
  assert.equal(hasSendableContent({ text: '你好', files: [] }), true);
  assert.equal(hasSendableContent({ text: '', files: [] }), false);
  assert.equal(hasSendableContent({ text: ' ', files: [{ path: '' }, null, {}] }), false);
  assert.equal(hasSendableContent(), false);
});

test('send-gate: 附件块与 splitAttachmentBlock 同一约定；只有图时正文就是附件块', () => {
  const block = formatAttachmentBlock([{ path: 'D:/x/a.png' }, { path: 'D:/x/b.png' }]);
  assert.equal(block, '\n\n[附件]\n- D:/x/a.png\n- D:/x/b.png');
  assert.equal(formatAttachmentBlock([]), '');
  assert.equal(composeFinalText('', [{ path: 'D:/x/a.png' }]), '\n\n[附件]\n- D:/x/a.png');
  assert.equal(composeFinalText('看这个', ['D:/x/a.png']), '看这个\n\n[附件]\n- D:/x/a.png');
  assert.equal(composeFinalText('', []), '');
  // 与 app-helpers.splitAttachmentBlock 的解析必须对得上
});

test('send-gate.canSend: 发送键可用性 —— 只有附件 / 只有点评 / 只有粘贴块都行，全空才不行', () => {
  assert.equal(canSend({ input: '', pastedBlocks: [], comments: [], attachments: [{ path: 'a.png' }] }), true);
  assert.equal(canSend({ input: '', pastedBlocks: [], comments: [{ id: 'c1' }], attachments: [] }), true);
  assert.equal(canSend({ input: '', pastedBlocks: [{ id: 'p1' }], comments: [], attachments: [] }), true);
  assert.equal(canSend({ input: 'hi', pastedBlocks: [], comments: [], attachments: [] }), true);
  assert.equal(canSend({ input: '  ', pastedBlocks: [], comments: [], attachments: [] }), false);
  assert.equal(canSend({}), false);
});

test('接线：sendOnce 用 hasSendableContent / composeFinalText；Composer 发送键用 canSend（含 attachments）', () => {
  const app = read('desktop/src/renderer/App.jsx');
  assert.match(app, /hasSendableContent\(\{ text: raw, files: rawFiles \}\)/);
  assert.match(app, /const finalText = composeFinalText\(text, files\);/);
  // 点评附件读的是 c.previews（数组）而不是不存在的 c.preview —— 这是截图没进 [附件] 清单的根因
  assert.match(app, /comments\.flatMap\(\(c\) => \(Array\.isArray\(c\.previews\) \? c\.previews : \(c\.preview \? \[c\.preview\] : \[\]\)\)\)/);
  const composer = read('desktop/src/renderer/components/Composer.jsx');
  assert.match(composer, /const ready = canSend\(\{ input, pastedBlocks, comments, attachments \}\);/);
  assert.match(composer, /data-testid="composer-send" disabled=\{!y \|\| !ready\}/);
  assert.match(composer, /input\.trim\(\) \|\| pastedBlocks\.length \|\| attachments\.length/, '排队键也要认附件');
});

/* ---------- ② PDF 页码记忆 ---------- */

test('pdf-page: normalizePdfPage 归一（非法→1；有总页数则夹住）；pdfPageOfPayload 取记住的页', () => {
  assert.equal(normalizePdfPage(0, 0), 1);
  assert.equal(normalizePdfPage(-3, 85), 1);
  assert.equal(normalizePdfPage(NaN, 85), 1);
  assert.equal(normalizePdfPage(8, 85), 8);
  assert.equal(normalizePdfPage(999, 85), 85, '超过总页数夹到最后一页');
  assert.equal(normalizePdfPage('8', 0), 8);
  assert.equal(pdfPageOfPayload({ pdfPage: 8 }), 8);
  assert.equal(pdfPageOfPayload({}), 0);
  assert.equal(pdfPageOfPayload({ pdfPage: 0 }), 0);
  assert.equal(pdfPageOfPayload(null), 0);
});

test('接线：PdfPager 接 initialPage/onPageChange；ArtifactPanel/RightRail/App 三级都把 payload.pdfPage 传下去并写回', () => {
  const pager = read('desktop/src/renderer/chat/PdfPager.jsx');
  assert.match(pager, /initialPage = 0, onPageChange = null/);
  assert.match(pager, /useState\(\(\) => normalizePdfPage\(initialPage, 0\)\)/, '初值从记住的页码来');
  assert.match(pager, /setPage\(normalizePdfPage\(initialPage, 0\)\)/, '重新载入文档也从记住的页码来');
  assert.match(pager, /if \(doc\) onPageChange\?\.\(page\)/, '翻页后要把当前页回调出去');
  const panel = read('desktop/src/renderer/chat/ArtifactPanel.jsx');
  assert.match(panel, /pdfPage = 0, onPdfPage = null/);
  assert.match(panel, /initialPage=\{pdfPage\}/);
  assert.match(panel, /onPageChange=\{onPdfPage\}/);
  const rail = read('desktop/src/renderer/chat/RightRail.jsx');
  assert.match(rail, /pdfPage=\{active\.payload\.pdfPage \|\| 0\}/);
  assert.match(rail, /onArtifactPage\?\.\(activeKey, n\)/);
  const app = read('desktop/src/renderer/App.jsx');
  assert.match(app, /const handleArtifactPage = useCallback/, '写回必须是稳定回调，避免 PdfPager 的 effect 每渲染重跑');
  assert.match(app, /patchRailTab\(cur, key, \{ payload: \{ pdfPage: n \} \}\)/);
  assert.match(app, /onArtifactPage=\{\(key, n\) => handleArtifactPage\(slot\.sessionId, key, n\)\}/,
    '每列右栏的 PDF 页码写回只动这条会话自己的 tab');
});

/* ---------- ③ 上下文用量按会话缓存 ---------- */

test('ctx-stats-cache: 按会话存/取/删；同引用返回同一 map；切会话防抖为 0', () => {
  let m = {};
  m = putCtxStats(m, 's1', { used: 10 });
  m = putCtxStats(m, 's2', { used: 20 });
  assert.deepEqual(getCtxStats(m, 's1'), { used: 10 });
  assert.deepEqual(getCtxStats(m, 's2'), { used: 20 });
  assert.equal(getCtxStats(m, 's3'), null);
  assert.equal(getCtxStats(null, 's1'), null);
  const same = putCtxStats(m, 's1', m.s1);
  assert.equal(same, m, '同引用零重渲染');
  assert.equal(putCtxStats(m, 's1', { used: 11 }).s1.used, 11);
  const dropped = dropCtxStats(m, 's1');
  assert.equal(getCtxStats(dropped, 's1'), null);
  assert.deepEqual(getCtxStats(dropped, 's2'), { used: 20 });
  assert.equal(dropCtxStats(m, 'nope'), m);
  assert.equal(ctxStatsKey(null), 'draft');
  assert.equal(ctxStatsKey(''), 'draft');
  assert.equal(ctxRefreshDelay('s1', 's2'), 0, '切会话立刻拉，不等 500ms');
  assert.equal(ctxRefreshDelay('s1', 's1'), 500, '同会话内消息变化仍 500ms 防抖');
  assert.equal(ctxRefreshDelay(null, 's1'), 0);
});

test('接线：App 用 ctxStatsBySession 按会话取 + writeCtxStats 写回请求时的会话 + 删除会话清缓存', () => {
  const app = read('desktop/src/renderer/App.jsx');
  assert.match(app, /const \[ctxStatsBySession, setCtxStatsBySession\] = useState\(\{\}\);/);
  assert.match(app, /const ctxStats = useMemo\(\(\) => getCtxStats\(ctxStatsBySession, activeId\), \[ctxStatsBySession, activeId\]\);/);
  assert.match(app, /const writeCtxStats = useCallback\(\(sessionId, stats\) => \{/);
  assert.match(app, /\.then\(\(s\) => writeCtxStats\(sid, s\)\)/, '响应写回请求时那个会话的格子');
  assert.match(app, /const delay = ctxRefreshDelay\(ctxPrevSidRef\.current, sid\);/);
  assert.match(app, /dropCtxStats\(map, s\.id\)/, '删会话清它缓存的用量');
  // 不再有单值 ctxStats state（只有按会话的 map）；压缩结束块里的局部别名 setCtxStats 是写回指定 sid 的（仍要保留 .then(setCtxStats)）
  assert.equal(/const \[ctxStats, setCtxStats\]/.test(app), false, '不能再有全局单值 ctxStats state');
  assert.match(app, /const setCtxStats = \(stats\) => writeCtxStats\(sid, stats\);/, '压缩结束的局部别名写到 sid 自己的格子');
  assert.match(app, /\.then\(setCtxStats\)/);
});
