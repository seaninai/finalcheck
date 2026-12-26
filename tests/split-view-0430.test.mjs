// 0.43.0 分屏（把另一条会话拉到当前对话右侧）
//
// 这里测两层：
//   · lib/split-view.mjs 的纯逻辑（能不能分屏 / 识别拖的是不是会话行 / 取会话 id / 找会话标题）
//   · 接线的源码钉：真行为由 scripts/ui-selfcheck-split-view.mjs 在真 Electron 里验（40 项，
//     含流式只进自己那栏、拖放、窄窗口隐藏、⇄ 对调）。这里只钉「容易被改坏又不报错」的几处接线。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import {
  SPLIT_MIME, canSplitWith, isSplitDrag, splitIdFromDrop, findSessionRecord, makeQueueItem, restoreQueueItems
} from '../desktop/src/renderer/lib/split-view.mjs';
import { setLanguage, hasTranslation } from '../desktop/src/renderer/i18n/core.mjs';

const repoRoot = path.resolve(import.meta.dirname, '..');
const read = (p) => readFileSync(path.join(repoRoot, p), 'utf8');

/** 模拟 DataTransfer：types 像 DOMStringList（有 length / 下标，不是数组），getData 按 MIME 取 */
function fakeTransfer(items, { throwOnGet = false } = {}) {
  const entries = Object.entries(items);
  const types = { length: entries.length, item: (i) => entries[i]?.[0] ?? null, contains: (k) => entries.some(([t]) => t === k) };
  entries.forEach(([type], i) => { types[i] = type; });
  return {
    types,
    getData: (k) => { if (throwOnGet) throw new Error('protected'); return items[k] ?? ''; }
  };
}

test('split-view: 能不能分屏——手机 / 没会话 / 就是当前会话 都不能', () => {
  assert.equal(canSplitWith({ activeId: 'a', sessionId: 'b' }), true, '当前 a，把 b 拉过来');
  assert.equal(canSplitWith({ activeId: 'a', sessionId: 'a' }), false, '不能和自己分屏');
  assert.equal(canSplitWith({ activeId: 'a', sessionId: '' }), false, '没有会话');
  assert.equal(canSplitWith({ activeId: null, sessionId: 'b' }), true, '主对话是草稿也可以分屏');
  assert.equal(canSplitWith({ activeId: 'a', sessionId: 'b', mobile: true }), false, '手机网页不分屏');
  assert.equal(canSplitWith({}), false, '什么都没给');
  assert.equal(canSplitWith({ activeId: 7, sessionId: 7 }), false, '数字 id 也按字符串比');
});

test('split-view: 只认「拖会话行」，拖文件 / 拖图片不算', () => {
  assert.equal(isSplitDrag(fakeTransfer({ [SPLIT_MIME]: 'x' })), true);
  assert.equal(isSplitDrag(fakeTransfer({ 'text/uri-list': 'file:///D:/a.png' })), false, '拖文件不算');
  assert.equal(isSplitDrag(fakeTransfer({ 'text/plain': 'hello' })), false, '拖文字不算');
  assert.equal(isSplitDrag(undefined), false, '没有 dataTransfer 不崩');
  assert.equal(isSplitDrag({ get types() { throw new Error('boom'); } }), false, '读 types 抛错按「不是」处理');
});

test('split-view: 取会话 id——不是分屏拖动 / 读不到数据 都返回空串', () => {
  assert.equal(splitIdFromDrop(fakeTransfer({ [SPLIT_MIME]: 'sess-42' })), 'sess-42');
  assert.equal(splitIdFromDrop(fakeTransfer({ [SPLIT_MIME]: '  sess-42  ' })), 'sess-42', '去首尾空白');
  assert.equal(splitIdFromDrop(fakeTransfer({ 'text/plain': 'sess-42' })), '', '类型不对就不读数据');
  assert.equal(splitIdFromDrop(fakeTransfer({ [SPLIT_MIME]: 'x' }, { throwOnGet: true })), '', 'getData 抛错返回空串');
  assert.equal(splitIdFromDrop(null), '');
});

test('split-view: 按会话 id 在各项目缓存里找会话', () => {
  const current = [{ id: 'a', title: '甲' }];
  const other = [{ id: 'b', title: '乙' }, { id: 'c', title: '丙' }];
  assert.equal(findSessionRecord([current, other], 'c')?.title, '丙');
  assert.equal(findSessionRecord([current, other], 'a')?.title, '甲', '当前项目排第一也不影响');
  assert.equal(findSessionRecord([current, other], 'zzz'), null, '没加载过的项目找不到');
  assert.equal(findSessionRecord([undefined, null, 'x'], 'a'), null, '脏缓存桶跳过');
  assert.equal(findSessionRecord([], ''), null, '空 id 直接 null');
});

test('split-view: 排队消息和主对话同一套字段；恢复出来的一律是「待发送」', () => {
  const item = makeQueueItem({ text: '继续', pasted: ['很长的\n粘贴内容'], previews: [{ name: 'a.png' }] });
  assert.match(item.id, /^split-/);
  assert.equal(item.text, '继续');
  assert.deepEqual(item.pasted, ['很长的\n粘贴内容'], '粘贴块原样留着（取回编辑要放回去）');
  assert.equal(item.previews.length, 1);
  assert.match(item.finalText, /继续[\s\S]*很长的/, '发送用的完整文本');
  assert.equal(makeQueueItem({ text: '', pasted: ['只有粘贴'] }).finalText, '只有粘贴', '纯粘贴也能发');
  assert.deepEqual(makeQueueItem().pasted, [], '什么都没给也不崩');

  const restored = restoreQueueItems([
    { id: 'q-1', text: '主对话存的', pasted: ['块'], previews: [] }, // 主对话存的（没有 finalText）
    { finalText: '分屏存的' },
    { bgAuto: true, text: '后台任务自动续跑' }, // 不恢复：发出去模型也看不到结果
    null, '脏数据'
  ]);
  assert.equal(restored.length, 2);
  assert.ok(restored.every((it) => it.hold === true), '恢复出来不自动发，等用户点发送');
  assert.equal(restored[0].finalText, '主对话存的\n\n块', '主对话的队列项在这里也能拼出发送文本');
  assert.match(restored[1].id, /^split-/, '没有 id 的补一个');
  assert.deepEqual(restoreQueueItems(null), []);
  assert.deepEqual(restoreQueueItems([{ text: '' }]), [], '拼不出内容的丢弃');
});

test('split-view: 侧栏 ⫴ 是可拖的按钮，拖动时带上会话 id；手机 / 已归档 / 当前会话不出 ⫴', () => {
  const sidebar = read('desktop/src/renderer/components/Sidebar.jsx');
  assert.match(sidebar, /draggable data-testid="sidebar-split" data-session-id=\{s\.id\}/);
  assert.match(sidebar, /e\.dataTransfer\.setData\(SPLIT_MIME, s\.id\)/);
  assert.match(sidebar, /onSplitSession && !phone && !s\.archived && !sActive \?/, '⫴ 的出现条件');
  assert.match(sidebar, /!!window\.__FC_MOBILE__/, '手机网页标记在渲染时读');
});

test('split-view: ⫴ 不会和侧栏的拖动排序打架（排序手势不接管控件）', () => {
  // useSidebarSort 的 sortTarget：按下点落在 button 等控件里就不起排序手势。
  // 这条是 ⫴ 能用原生拖拽的前提——哪天 CONTROL 里去掉 button，⫴ 一按就会变成排序拖动。
  const sort = read('desktop/src/renderer/components/useSidebarSort.js');
  assert.match(sort, /const CONTROL = 'button, \[role="button"\]/);
  assert.match(sort, /if \(!handle \|\| \(control && handle\.contains\(control\)\)\) return null;/);
  // ⫴ 的 dragstart 不能 stopPropagation：window 上的 dragend 兜底要靠它冒泡上来
  assert.doesNotMatch(read('desktop/src/renderer/components/Sidebar.jsx'), /onDragStart=\{\(e\) => \{\s*e\.stopPropagation\(\)/);
});

test('split-view: App 接线——面板 / 拖放 / 同会话收起 / 删会话收起 / 右键菜单', () => {
  const app = read('desktop/src/renderer/App.jsx');
  assert.match(app, /<SplitChatPane[\s\S]*?hidden=\{page !== 'chat'\}/, '离开对话页只隐藏不卸载');
  assert.match(app, /className="fc-chat-row flex-1 min-w-0 flex min-h-0" \{\.\.\.splitDrop\}/, '放置目标是「主对话 + 分屏」这一行');
  assert.match(app, /if \(splitId && splitId === activeId\) setSplitId\(null\);/, '分屏里那条成了当前会话 → 收起');
  assert.match(app, /if \(splitIdRef\.current === s\.id\) setSplitId\(null\);/, '删掉的正是分屏那条 → 收起');
  assert.match(app, /window\.addEventListener\('dragend', reset\)/, '拖动结束的兜底（提示层不会卡住）');
  // 只在对话页给入口：Super-Agent / 设置页上点 ⫴ 什么都不该发生，干脆不画
  assert.equal((app.match(/onSplitSession=\{page === 'chat' \? splitSession : null\}/g) || []).length, 2, '侧栏和右键菜单都接了入口，且都只在对话页');
  assert.match(app, /askCards=\{splitAskCards\} onAskUserAnswer=\{msgApi\.onAskUserAnswer\}/, '分屏会话的提问卡能答');
  assert.match(app, /if \(next && splitIdRef\.current === s\.id\) setSplitId\(null\);/, '归档的正是分屏那条 → 收起');
});

test('split-view: 换一条会话分屏 = 组件整个重建（旧会话没返回的结果不会串进新会话）', () => {
  // reviewer 抓到的真问题：同一个实例被复用时，上一条会话读档 / 发送的异步续体在换会话之后才返回，
  // 把旧历史写进新面板、旧回合的流式气泡让新面板永远「忙」。靠 key 从结构上杜绝。
  const app = read('desktop/src/renderer/App.jsx');
  assert.match(app, /<SplitChatPane\s+key=\{splitId\}/, '按会话 id 重建');
  assert.match(app, /onSettled=\{splitApi\.onSettled\}/, '跑完一轮通知 App 刷新侧栏那一行');
  const pane = read('desktop/src/renderer/components/SplitChatPane.jsx');
  assert.match(pane, /return \(\) => \{ aliveRef\.current = false; \};/, '卸载后 aliveRef 再也不变回 true');
  assert.match(pane, /setMessages\(\(prev\) => mergeRunningRun\(prev, snap, \{ stopped: !!snap\.stopping \}\)\.messages\)/, '运行中的会话：实时流原位替换磁盘上的 pending 回复，不多画一条');
  assert.match(pane, /messagesRef\.current = next;\s*setMessages\(next\);/, '读档同步刷新引用：外部回合一结束，队首要用新历史发');
});

test('split-view: ⇄ 对调的顺序——先收分屏、再切主会话、最后把原主会话放右边', () => {
  // 反过来写会被「分屏 = 当前会话就收起」当场关掉（真机自检抓到过：点 ⇄ 分屏直接消失）
  const app = read('desktop/src/renderer/App.jsx');
  const body = app.slice(app.indexOf('switchPane: async () => {'), app.indexOf('switchPane: async () => {') + 900);
  const closeAt = body.indexOf('setSplitId(null)');
  const openAt = body.search(/await (openProjectSession|openSessionRef\.current)/);
  const reSplitAt = body.indexOf('setSplitId(prevMain)');
  assert.ok(closeAt > -1 && openAt > closeAt && reSplitAt > openAt,
    `顺序应为 收起(${closeAt}) → 切主会话(${openAt}) → 放回右边(${reSplitAt})`);
  assert.match(body, /activeIdRef\.current === sid\) setSplitId\(prevMain\)/, '只有真的切过去了才把原主会话放到右边');
});

test('split-view: 面板是自包含的——只认自己会话的流、不轮询、不给「编辑重开」', () => {
  const pane = read('desktop/src/renderer/components/SplitChatPane.jsx');
  assert.match(pane, /export default React\.memo\(SplitChatPane\)/, 'memo：主对话打字不连带动这边');
  assert.ok((pane.match(/sid !== sessionId/g) || []).length >= 2, 'token 和事件都按会话过滤');
  assert.match(pane, /const sid = p && typeof p === 'object' \? p\.sessionId : null;/, '会话 id 取自主进程推包');
  assert.match(pane, /allowEdit=\{false\}/, '分屏里没有回退语义，不给编辑重开');
  // 只有一个定时器：外部回合的兜底轮询（防漏收 run-settled 永远「忙」）。不做定时读档——
  // 主进程每读一次档都会跑一遍 SessionStart 钩子
  assert.equal((pane.match(/setInterval\(/g) || []).length, 1, '只有一个定时器');
  assert.doesNotMatch(pane, /setInterval\([\s\S]{0,120}[^a-zA-Z]load\(/, '定时器里不读档');
  assert.match(pane, /if \(!readRunSnapshot\(rs\)\) await settleExternal\(\);/, '兜底轮询：回合已结束就收尾');
  assert.match(pane, /if \(ev\.kind === 'plan-mode'\) \{\s*if \(ev\.active === false\) setPlanMode\(false\);/, '计划批准后开关跟着关');
  assert.match(pane, /allowSlash=\{false\}/, '「/ 命令 + 技能」菜单只在主对话里有展开逻辑，分屏里关掉');
  assert.match(pane, /skills=\{\[\]\}/);
  assert.doesNotMatch(pane, /steerQueueItem/, '不传 Steer（传空函数 = 点了没反应的按钮）');
  // 停止 / 报错后不自动发下一条；排队消息落盘
  assert.match(pane, /outcome\.held = !!\(r\?\.cancelled \|\| r\?\.error\);/);
  assert.match(pane, /if \(!outcome\.held\) setTimeout\(\(\) => pumpQueue\(\), 20\);/);
  assert.match(pane, /if \(!list\.length \|\| list\[0\]\?\.hold\) return;/, '恢复出来的「待发送」不自动发');
  assert.match(pane, /Promise\.resolve\(save\(sessionId, queueRef\.current\)\)/, '排队消息落盘');
  assert.match(pane, /if \(!queueDirtyRef\.current\) return;/, '没改过不写盘（否则挂载那一下会用空队列清掉盘上的）');
  assert.match(pane, /restoreQueueItems\(await y\.sessions\.queueGet\(sessionId\)\)/, '打开时恢复排队消息');
  assert.match(pane, /\.\.\.hit\.pasted\.map\(\(text\) => \(\{ id: nextPasteId\(\), text/, '取回编辑：粘贴块也放回去');
  const list = read('desktop/src/renderer/components/MessageList.jsx');
  assert.match(list, /allowEdit = true/);
  assert.match(list, /\{allowEdit \? \(\s*<button title=\{t\('编辑并从这条重开'\)\}/, '默认仍显示，分屏传 false 才隐藏');
});

test('split-view: 每个会话自己的右栏 —— 主对话一列 + 分屏一列，接线各归各的会话', () => {
  const app = read('desktop/src/renderer/App.jsx');
  // 两列：主对话那份紧跟主对话、分屏那份紧跟分屏
  assert.match(app, /\{mainRailSlot && !mainRailSlot\.hidden \? railView\(mainRailSlot\) : null\}/);
  assert.match(app, /\{splitRailSlot && !splitRailSlot\.hidden \? railView\(splitRailSlot\) : null\}/);
  // 宽度一起分（两条右栏 + 两块对话），不是各自按窗口算
  assert.match(app, /planTwoRailLayout\(\{[\s\S]{0,160}?splitWidth: splitId \? splitPaneW : 0/);
  // 每列的 tab / 折叠 / 标题 / 归属都按 slot.sessionId 走
  assert.match(app, /railUpdate\(slot\.sessionId, \(cur\) => activateRailTab\(cur, key\)\.rail\);/);
  assert.match(app, /onCloseTab=\{\(key\) => closeRailPanel\(slot\.sessionId, key\)\}/);
  assert.match(app, /setRailCollapsedFor\(slot\.sessionId, v\)/);
  assert.match(app, /isPanelOwner=\{String\(panelOwner\) === String\(slot\.sessionId\)\}/);
  // 分屏里的产物 chips 落进分屏自己那栏
  assert.match(app, /const splitOpenArtifact = useMemo\(\(\) => \(\(path\) => \{\s*const sid = splitIdRef\.current;\s*if \(sid != null\) openArtifactRef\.current\?\.\(path, sid\);/);
  const pane = read('desktop/src/renderer/components/SplitChatPane.jsx');
  assert.match(pane, /data-testid="split-rail-open"/, '分屏头部有「打开这条会话自己的右侧栏」');
  assert.match(pane, /onPointerDownCapture=\{\(\) => onFocus\?\.\(\)\}/, '点分屏 → 右栏空间优先给它');
  assert.match(pane, /artifactPath=\{artifactPath\}/, '分屏的产物 chip 高亮到自己那栏的 tab');
  const rail = read('desktop/src/renderer/chat/RightRail.jsx');
  assert.match(rail, /data-testid="rail-pane"[\s\S]{0,80}?data-rail-session=\{String\(sessionId \?\? ''\)\}/);
  assert.match(rail, /isPanelOwner=\{isPanelOwner\} onClaimPanel=\{onClaimPanel\}/, '网页画面归属传到浏览器面板');
  const browser = read('desktop/src/renderer/chat/BrowserPane.jsx');
  assert.match(browser, /data-testid="browser-panel-not-owner"/, '不是当前画面所属栏 → 显示占位');
  assert.match(browser, /data-testid="browser-panel-claim"/, '占位上有一键「切到这一栏」');
});

test('split-view: 右栏重构的三个 P1（死函数 / 画面归属自愈 / 时间线事件路由）', () => {
  const app = read('desktop/src/renderer/App.jsx');
  const timeline = read('desktop/src/renderer/chat/ProcessTimeline.jsx');
  const list = read('desktop/src/renderer/components/MessageList.jsx');
  // P1-1：旧的全局 setRailCollapsed 已删；大图「在右栏打开」必须走按会话的 setter（否则点了 ReferenceError）
  assert.doesNotMatch(app, /setRailCollapsed\(/, '不得残留旧的 setRailCollapsed（裸标识符 = 点了必崩）');
  assert.match(app, /onOpenInRail=\{\(p\) => \{ const sid = activeIdRef\.current; if \(sid == null\) return; setRailCollapsedFor\(sid, false\); openArtifact\(p, sid\); \}\}/);
  // P1-2：原生画面归属从「实际在显示浏览器 tab 的槽位」推导；关分屏 / 收窄 / 再展开都能自愈
  assert.match(app, /const owner = showing\.find\(\(s\) => String\(s\.sid\) === String\(panelOwner\)\)/, '现有归属有效就保持');
  assert.match(app, /if \(!showing\.length\) \{\s*if \(panelOwner != null\) setPanelOwner\(null\);/, '一栏都不显示浏览器 → 释放');
  assert.match(app, /setPanelOwner\(\(cur\) => \(String\(cur\) === String\(s\.id\) \? null : cur\)\)/, '删会话释放归属用函数式更新（await 之后闭包可能过期）');
  // P1-3：时间线里的「在右栏打开 / 打开子代理过程」带会话 id → 分屏里的消息开进分屏自己的右栏
  assert.match(read('desktop/src/renderer/lib/tool-images.mjs'), /export function requestOpenArtifact\(path, sessionId = null\)/);
  assert.match(timeline, /const TimelineSession = React\.createContext\(null\)/, '会话 id 用 context 一次传下去');
  assert.match(timeline, /requestOpenArtifact\(p, sessionId\)/);
  assert.match(timeline, /requestOpenStep\(\{ id: stepId, name: a\.description \|\| 'Agent', role: typeLabel, sessionId \}\)/);
  assert.match(list, /<ProcessTimeline msg=\{m\} sessionId=\{activeId\} \/>/, 'MessageList 把所属会话传给时间线');
});

test('split-view: 右栏 P2（草稿死按钮 / 分屏静默入口 / memo / 宽度漂移 / 同会话一帧）', () => {
  const app = read('desktop/src/renderer/App.jsx');
  const rail = read('desktop/src/renderer/chat/RightRail.jsx');
  const browser = read('desktop/src/renderer/chat/BrowserPane.jsx');
  assert.match(app, /onOpenRail=\{mainRailShown \|\| activeId == null \? null : openRailLauncher\}/, '草稿页不画「打开右栏」死按钮');
  assert.match(app, /onOpenStep=\{slot\.key === 'main' \? openStep : \(s\) => openStep\(\{ \.\.\.s, sessionId: slot\.sessionId \}\)\}/, '分屏栏的「后台任务」点任务要真的开');
  assert.match(browser, /\{onComment \? \(\s*<button onClick=\{\(\) => \{ void startPick\(\); \}\} disabled=/, '没接点评回调就不画点评按钮（点了静默无效）');
  assert.match(app, /onOpenRail: \(\) => splitApiRef\.current\.openRail\(\)/, '分屏头部的回调保持引用稳定（memo 不被击穿）');
  assert.match(app, /onFocus: \(\) => splitApiRef\.current\.focus\(\)/);
  assert.match(rail, /if \(capped && next > panelW\) return;/, '宽度已封顶时继续右拖不再偷偷攒期望值');
  assert.match(app, /if \(id != null && String\(splitIdRef\.current\) === String\(id\)\) setSplitId\(null\);/, '把分屏会话点成主对话时同步收起分屏（不留同一会话两列的一帧）');
});

test('split-view: 窄窗口靠容器查询隐藏面板（不看窗口宽度）', () => {
  const css = read('desktop/src/renderer/styles.css');
  assert.match(css, /\.fc-chat-row \{ container-type: inline-size; \}/);
  assert.match(css, /@container \(min-width: 760px\) \{\s*\.fc-split-pane:not\(\.hidden\) \{ display: flex; \}/, '行宽 ≥ 760 才显示；.hidden 优先');
  const pane = read('desktop/src/renderer/components/SplitChatPane.jsx');
  assert.match(pane, /className=\{`fc-split-pane w-\[42%\] min-w-\[340px\]/);
});

test('split-view: 分屏相关文案都有英文（缺译会静默显示中文）', () => {
  setLanguage('en');
  for (const key of [
    '分屏', '切换为主会话', '关闭分屏', '在右侧分屏打开', '并排打开（分屏）', '松开，在右侧分屏打开',
    '打开这条会话自己的右侧栏', '把网页画面切到这一栏'
  ]) {
    assert.equal(hasTranslation(key), true, `缺英文：${key}`);
  }
});
