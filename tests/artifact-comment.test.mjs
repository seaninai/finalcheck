// 0.38.2：产物/网页「点评」+ 在资源管理器中显示。
//
// 这些是 UI/IPC 接线，纯 DOM 行为由两条真机探针覆盖：
//   scripts/probe-artifact-comment.mjs（docx→PDF 预览、框选、发送、附件落盘）
//   scripts/probe-browser-comment.mjs（内嵌网页点选元素、冻结截图、发送）
// 这里锁住「接线不会被后续重构拆掉」：按钮、testid、IPC 名、消息格式里的关键字段。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const read = (rel) => readFileSync(new URL(`../${rel}`, import.meta.url), 'utf8');

test('资源管理器：preload + IPC + 产物面板按钮都接好', () => {
  assert.match(read('desktop/src/preload/index.mjs'), /artifactReveal: \(p\) => ipcRenderer\.invoke\('finalcheck:artifact:reveal'/);
  const ipc = read('desktop/src/main/ipc/ipc-workspace.mjs');
  assert.match(ipc, /finalcheck:artifact:reveal/);
  assert.match(ipc, /shell\.showItemInFolder\(gate\.path\)/, '必须是 showItemInFolder（定位文件），不是 openPath');
  const panel = read('desktop/src/renderer/chat/ArtifactPanel.jsx');
  assert.match(panel, /data-testid="artifact-reveal"/);
  assert.match(panel, /artifactReveal/);
  assert.match(panel, /data-testid="artifact-reveal-image"/, '图片右键菜单也要有');
});

test('文档点评：预览里有「点评」按钮、框选层和输入框', () => {
  const panel = read('desktop/src/renderer/chat/ArtifactPanel.jsx');
  assert.match(panel, /data-testid="artifact-comment-toggle"/);
  assert.match(panel, /RegionComment/, '图片/PDF 都要挂框选层');
  assert.match(panel, /sendRegionComment/);
  const pager = read('desktop/src/renderer/chat/PdfPager.jsx');
  assert.match(pager, /RegionComment/);
  assert.match(pager, /canvasRef=\{pageCanvasRef\}/, '框选层必须对准真实 canvas');
  const region = read('desktop/src/renderer/chat/RegionComment.jsx');
  assert.match(region, /data-testid="region-comment-box"/);
  assert.match(region, /data-testid="region-comment-input"/);
  assert.match(region, /data-testid="region-comment-send"/);
  assert.match(region, /canvas\.toDataURL\('image\/png'\)/, '发送的是框选区域截图');
});

test('文档点评消息格式：文件 + 页码/区域 + 位置截图 + 只改这一处', () => {
  const panel = read('desktop/src/renderer/chat/ArtifactPanel.jsx');
  assert.match(panel, /\[点评\] 文件：/);
  assert.match(panel, /第 \$\{page\} 页；区域 x=/);
  assert.match(panel, /位置截图：/);
  assert.match(panel, /只改这一处/);
  assert.match(panel, /saveAttachment/, '截图要存成附件（agent 可读）');
});

test('网页点评：工具条按钮 + 点选 IPC + 冻结截图 + 输入/发送', () => {
  assert.match(read('desktop/src/preload/index.mjs'), /browserPick: \(sessionId\) => ipcRenderer\.invoke\('finalcheck:browser-pick'/);
  const ipc = read('desktop/src/main/ipc/ipc-agent.mjs');
  assert.match(ipc, /finalcheck:browser-pick/);
  assert.match(ipc, /executeJavaScript/);
  assert.match(ipc, /__fc_pick_hover/, '页面上要有悬停高亮');
  assert.match(ipc, /capturePage\(\{ x, y, width, height \}\)/, '元素区域截图');
  const pane = read('desktop/src/renderer/chat/BrowserPane.jsx');
  assert.match(pane, /data-browser-comment/);
  assert.match(pane, /data-testid="browser-pick-frozen"/);
  assert.match(pane, /data-testid="browser-pick-box"/);
  assert.match(pane, /data-testid="browser-pick-input"/);
  assert.match(pane, /data-testid="browser-pick-send"/);
  assert.match(pane, /railVisible\?\.\(false, sessionId\)[\s\S]{0,120}pick/, '冻结时原生视图要藏起来');
});

test('网页点评消息格式：页面 + 选择器 + 元素文字 + 截图 + 只改这个元素', () => {
  const pane = read('desktop/src/renderer/chat/BrowserPane.jsx');
  assert.match(pane, /\[点评\] 页面：/);
  assert.match(pane, /元素：\$\{pick\.selector\}/);
  assert.match(pane, /元素文字：/);
  assert.match(pane, /位置截图：/);
  assert.match(pane, /只改这个元素对应的代码/);
});

test('点评入口只在可点评的产物上出现（pdf/image），不会出现在文本/视频上', () => {
  const panel = read('desktop/src/renderer/chat/ArtifactPanel.jsx');
  assert.match(panel, /\(a\?\.kind === 'pdf' \|\| a\?\.kind === 'image'\)/);
});

test('点评可以累计：chip 在主输入框上方、可删、和正文一起从主输入框发', () => {
  const composer = read('desktop/src/renderer/components/Composer.jsx');
  assert.match(composer, /data-testid="composer-comments"/);
  assert.match(composer, /data-testid="composer-comment-chip"/);
  assert.match(composer, /data-testid="composer-comment-remove"/);
  assert.match(composer, /comments = \[\]/, 'Composer 要接收待发送点评');
  assert.match(composer, /canSend\(\{ input, pastedBlocks, comments, attachments \}\)/, '只有点评/附件没有正文时也要能点发送');
  const app = read('desktop/src/renderer/App.jsx');
  assert.match(app, /const \[commentsBySession, setCommentsBySession\] = useState/);
  assert.match(app, /const addComment = \(payload\)/);
  assert.match(app, /const removeComment = \(id\)/);
  assert.match(app, /\.\.\.comments\.map\(\(c\) => c\.text\)/, '点评正文并入最终消息');
  assert.match(app, /comments\.flatMap\(\(c\) => \(Array\.isArray\(c\.previews\) \? c\.previews : \(c\.preview \? \[c\.preview\] : \[\]\)\)\)/, '点评截图（previews 数组）并入附件——以前读 c.preview 是 undefined，截图根本没进 [附件] 清单');
  assert.match(app, /if \(comments\.length\) setCommentsBySession/, '发送后清空待发送点评');
  assert.match(app, /onComment=\{slot\.key === 'main' \? addComment : null\}/, '点评接在主对话那一栏（分屏栏不接）');
});

test('点评按钮是「加入对话」，不是立即发送', () => {
  assert.match(read('desktop/src/renderer/chat/RegionComment.jsx'), /t\('加入对话'\)/);
  assert.match(read('desktop/src/renderer/chat/BrowserPane.jsx'), /t\('加入对话'\)/);
  assert.match(read('desktop/src/renderer/chat/ArtifactPanel.jsx'), /已加入对话/);
});
