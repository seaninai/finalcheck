// 0.43.0 Super-Agent 三处（用户逐条提的）：
//   ① 右栏做完的任务不再堆积：最近完成默认折叠，可逐条 × 隐藏、可一键清空（记本机）
//   ② 手机网页：对话全屏，右上按钮拉出任务看板（以前两栏并排把对话挤成一条）
//   ③ 对话里「收起步骤 / N 步」那颗按钮去掉方框，只留文字和符号
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { completedDismissKey, pruneDismissedKeys, SA_TEXT } from '../desktop/src/renderer/lib/orchestrator-view.mjs';
import { setLanguage, hasTranslation } from '../desktop/src/renderer/i18n/core.mjs';

const repoRoot = path.resolve(import.meta.dirname, '..');
const read = (p) => readFileSync(path.join(repoRoot, p), 'utf8');

test('board: 隐藏键以「卡上的步骤内容」为身份——计划被打补丁不会变，任务重跑才变', () => {
  const card = (steps, extra = {}) => ({ planId: 'p1', id: 'x', updatedAt: 1700, steps, ...extra });
  const s1 = [{ id: 't1', status: 'done', updatedAt: 5 }];
  assert.equal(completedDismissKey(card(s1)), 'p1@t1:done:5', 'planId 优先，键 = 步骤的 id:状态:更新时间');
  assert.equal(completedDismissKey(card([{ id: 't1', status: 'done', updatedAt: '5' }])), 'p1@t1:done:5', '时间是字符串也行');
  // reviewer 抓到的真问题：每批唤醒都会把 plan.updatedAt 刷新（wakeCount +1），用它会「隐藏了自己又冒回来」
  assert.equal(completedDismissKey(card(s1, { updatedAt: 9999 })), 'p1@t1:done:5', '计划的 updatedAt 变了，键不变');
  assert.notEqual(completedDismissKey(card([{ id: 't1', status: 'done', updatedAt: 6 }])), 'p1@t1:done:5', '步骤重跑过（时间变了）→ 再出现');
  assert.notEqual(completedDismissKey(card([...s1, { id: 't2', status: 'done', updatedAt: 7 }])), 'p1@t1:done:5', '多了新步骤 → 再出现');
  assert.equal(completedDismissKey(card([])), 'p1@f0', '没有步骤时退回完成时间');
  assert.equal(completedDismissKey({ id: 'c9', finishedAt: 88 }), 'c9@f88', '没有 planId 用 id');
  assert.equal(completedDismissKey({}), '', '没有身份就不当键用');
  assert.equal(completedDismissKey(null), '');
});

test('board: 隐藏键只留「还在最近完成里」的（不无限占 localStorage）', () => {
  const live = [{ planId: 'a', steps: [{ id: 't', status: 'done', updatedAt: 1 }] }, { planId: 'b', steps: [{ id: 'u', status: 'done', updatedAt: 2 }] }];
  const keyA = completedDismissKey(live[0]);
  const next = pruneDismissedKeys(new Set([keyA, 'zzz@9', 'b@stale']), live);
  assert.deepEqual([...next], [keyA], '别的 plan / 旧版本的键都清掉');
  assert.deepEqual([...pruneDismissedKeys(new Set(['a@1']), [])], ['a@1'], '当前列表为空（模型没加载）→ 原样保留，不误清');
  assert.deepEqual([...pruneDismissedKeys(new Set(['a@1']), null)], ['a@1'], '没给列表也原样保留');
  assert.deepEqual([...pruneDismissedKeys(new Set(), live)], [], '空集合不崩');
});

test('board: 最近完成默认折叠 + 可逐条隐藏 + 可清空，记在本机', () => {
  const board = read('desktop/src/renderer/components/SuperAgentBoard.jsx');
  assert.match(board, /const \[completedOpen, setCompletedOpen\] = useState\(false\)/, '默认折叠');
  assert.match(board, /const DISMISS_KEY = 'fc\.superAgent\.dismissedPlans';/);
  assert.match(board, /const \[dismissed, setDismissed\] = useState\(readDismissed\)/, '重启后仍记得隐藏过哪些');
  assert.match(board, /const completed = allCompleted\.filter\(\(c\) => !dismissed\.has\(completedDismissKey\(c\)\)\)/);
  assert.match(board, /completed\.length === 0 && model\.archived\.length === 0/, '空态按过滤后的完成数算（全隐藏了就是空）');
  assert.match(board, /data-testid="sa-dismiss"[\s\S]{0,200}onDismiss\(card\)/, '卡片右上角的 ×');
  assert.match(board, /data-testid="sa-clear-completed" onClick=\{dismissAll\}/, '清空已完成');
  assert.match(board, /\{completedOpen \? \(\s*<div className="space-y-2" data-testid="sa-completed-list">/, '展开才画列表');
  assert.match(board, /data-testid="sa-group-toggle"/, '分组标题可点开合');
  assert.match(board, /pruneDismissedKeys\(new Set\(\[\.\.\.dismissed, key\]\), allCompleted\)/, '写入前收窄');
});

test('super-agent 页：停止 / 报错后队列不再自动发；不留点了没反应的 Steer 按钮', () => {
  const page = read('desktop/src/renderer/pages/SuperAgentPage.jsx');
  assert.match(page, /if \(!aliveRef\.current \|\| pendingRef\.current \|\| wakeBusyRef\.current \|\| heldRef\.current\) return;/, '扣住时不泵队列');
  assert.match(page, /outcome\.held = !!\(r\?\.cancelled \|\| r\?\.error\)/, '停止 / 报错 = 扣住');
  assert.match(page, /if \(!outcome\.held\) setTimeout\(\(\) => pumpQueue\(\), 20\);/, '只有正常收尾才自动发下一条');
  assert.match(page, /queueHeld=\{queueItems\.length > 0 && held\}/);
  assert.doesNotMatch(page, /steerQueueItem=\{\(\) => \{\}\}/, '不再传空函数（空函数 = 点了没反应的 Steer 按钮）');
  const composer = read('desktop/src/renderer/components/Composer.jsx');
  assert.match(composer, /\{steerQueueItem \? \(\s*<button type="button" data-testid="queue-steer"/, 'Composer：没接回调就不画 Steer');
  assert.match(composer, /const slashMatch = allowSlash \? input\.match/, 'Composer：allowSlash=false 关掉「/ 命令 + 技能」菜单');
});

test('board: 手机端用整宽、不重复画标题', () => {
  const board = read('desktop/src/renderer/components/SuperAgentBoard.jsx');
  assert.match(board, /fullWidth = false, hideTitle = false/);
  assert.match(board, /fullWidth \? 'w-full' : 'w-\[340px\] shrink-0'\} flex flex-col min-h-0/, '手机整宽，电脑固定 340');
  assert.match(board, /\{hideTitle \? null : \(/);
});

test('mobile: Super-Agent 页在手机网页上对话全屏，按钮拉出看板', () => {
  const page = read('desktop/src/renderer/pages/SuperAgentPage.jsx');
  assert.match(page, /const phone = typeof window !== 'undefined' && !!window\.__FC_MOBILE__;/);
  assert.match(page, /\{phone \? \(\s*<button type="button" data-testid="sa-mobile-board-open"/, '手机上顶栏有看板按钮');
  assert.match(page, /\{!phone \? \(\s*<RightRail\b[\s\S]*?pinnedTab=\{pinnedProgressTab\}/, '电脑上走原生右栏（任务进度为固定首 Tab）');
  assert.match(page, /phone && boardOpen \? \(\s*<div data-testid="sa-mobile-board" className="absolute inset-0 z-30/, '手机上按需全屏覆盖');
  assert.match(page, /data-testid="sa-mobile-board-close"/);
  assert.match(page, /<SuperAgentBoard\s+fullWidth hideTitle/, '覆盖层里的看板占满');
  assert.match(page, /onOpenTaskSession=\{\(sid, pid\) => \{ setBoardOpen\(false\); onOpenTaskSession\?\.\(sid, pid\); \}\}/, '点进任务先收起覆盖层');
});

test('bubble: 「收起步骤 / N 步」只留文字和符号，没有方框', () => {
  const bubble = read('desktop/src/renderer/components/SuperAgentBubble.jsx');
  const at = bubble.indexOf('stepsOpen ? t(SA_TEXT.hideSteps)');
  assert.ok(at > 0, '找到那颗按钮');
  const tag = bubble.slice(bubble.lastIndexOf('<button', at), at);
  assert.doesNotMatch(tag, /border|rounded|bg-lift|px-2|py-0\.5/, `按钮上不该有边框/底色/内边距：${tag}`);
  assert.match(tag, /text-\[11px\] text-mute\/70 hover:text-ink\/90/, '保留文字样式');
  assert.match(bubble, /stepsOpen \? 'rotate-180' : ''/, '符号仍在，展开时翻转');
});

test('i18n: 看板新增文案都有英文', () => {
  setLanguage('en');
  for (const key of [SA_TEXT.clearCompleted, SA_TEXT.hideCard]) {
    assert.equal(hasTranslation(key), true, `缺英文：${key}`);
  }
});
