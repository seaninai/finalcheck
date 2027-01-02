import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  classifyToolCategory,
  groupTimelineEntries,
  summarizeGroupHeader,
  summarizeTimelineBanner,
  formatStepCount,
} from '../desktop/src/renderer/lib/timeline-groups.mjs';
import { setLanguage, hasTranslation } from '../desktop/src/renderer/i18n/core.mjs';
import { EN_CHAT } from '../desktop/src/renderer/i18n/en/chat.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, '..');
const CJK = /[\u3400-\u9fff]/;
const ASCII_WORD = /[A-Za-z]/;

after(() => {
  setLanguage('zh');
});

test('classifyToolCategory 覆盖全部 8 类工具与兜底分类', () => {
  assert.equal(classifyToolCategory('computer_screenshot'), 'desktop');
  assert.equal(classifyToolCategory('computer_action'), 'desktop');
  assert.equal(classifyToolCategory('computer_sequence'), 'desktop');
  assert.equal(classifyToolCategory('computer_list_windows'), 'desktop');
  for (const name of [
    'read_file', 'grep_code', 'glob_files', 'list_dir', 'view_image',
    'read_playbook', 'list_playbooks', 'session_overview', 'session_detail', 'plan_status',
  ]) {
    assert.equal(classifyToolCategory(name), 'explore', name);
  }
  for (const name of [
    'edit_file', 'write_file', 'remember_project', 'present_artifact',
    'todo_write', 'plan_create', 'finish_plan',
  ]) {
    assert.equal(classifyToolCategory(name), 'edit', name);
  }
  assert.equal(classifyToolCategory('run_command'), 'command');
  for (const name of ['browser_navigate', 'browser_click', 'browser_screenshot', 'web_search', 'web_fetch']) {
    assert.equal(classifyToolCategory(name), 'browser', name);
  }
  for (const name of [
    'spawn_agent', 'run_workflow', 'dispatch_task', 'cancel_task', 'resolve_task',
    'answer_question', 'decide_approval', 'set_project_state', 'steer_session',
    'stop_session', 'create_session', 'listener',
  ]) {
    assert.equal(classifyToolCategory(name), 'agent', name);
  }
  for (const name of [
    'audit_project', 'get_report', 'probe_target', 'stress_target',
    'capture_screenshot', 'download_gate',
  ]) {
    assert.equal(classifyToolCategory(name), 'audit', name);
  }
  assert.equal(classifyToolCategory('mcp_linear_create_issue'), 'other');
  assert.equal(classifyToolCategory('custom_unknown_tool'), 'other');
  assert.equal(classifyToolCategory(''), 'other');
});

test('groupTimelineEntries：连续 16 步桌面操作 + 穿插思考聚合成单个阶段组', () => {
  const entries = [];
  for (let i = 0; i < 16; i += 1) {
    entries.push({ type: 'thought', text: `step ${i} reasoning`, ms: 800 });
    entries.push({ type: 'tool', id: `c${i}`, name: i % 2 === 0 ? 'computer_screenshot' : 'computer_action', status: 'done' });
  }
  const grouped = groupTimelineEntries(entries);
  assert.equal(grouped.length, 1);
  assert.equal(grouped[0].kind, 'group');
  assert.deepEqual(grouped[0].categories, ['desktop']);
  assert.equal(grouped[0].toolCount, 16);
  assert.equal(grouped[0].thoughtCount, 16);
  assert.equal(grouped[0].entries.length, 32);
  assert.equal(grouped[0].running, false);
  assert.equal(grouped[0].failed, false);
});

test('groupTimelineEntries：轻量混合阶段合并、重量级切换自然分组、单条不包装、retry 独立保留', () => {
  const singleTool = groupTimelineEntries([{ type: 'tool', name: 'read_file', status: 'done' }]);
  assert.equal(singleTool.length, 1);
  assert.equal(singleTool[0].kind, 'entry');
  assert.equal(singleTool[0].index, 0);

  const singleThought = groupTimelineEntries([{ type: 'thought', text: 'checking', ms: 1200 }]);
  assert.equal(singleThought.length, 1);
  assert.equal(singleThought[0].kind, 'entry');

  const pureThoughts = groupTimelineEntries([
    { type: 'thought', text: 'first', ms: 500 },
    { type: 'thought', text: 'second', ms: 700 },
  ]);
  assert.equal(pureThoughts.length, 1);
  assert.equal(pureThoughts[0].kind, 'group');
  assert.deepEqual(pureThoughts[0].categories, []);
  assert.equal(pureThoughts[0].toolCount, 0);
  assert.equal(pureThoughts[0].thoughtCount, 2);

  const mixed = groupTimelineEntries([
    { type: 'thought', text: 'inspect files', ms: 300 },
    { type: 'tool', name: 'read_file', status: 'done' },
    { type: 'tool', name: 'grep_code', status: 'done' },
    { type: 'tool', name: 'run_command', status: 'done' },
    { type: 'retry', attempt: 1, max: 3, reason: 'timeout' },
    { type: 'tool', name: 'computer_screenshot', status: 'done' },
    { type: 'tool', name: 'computer_action', status: 'running' },
    { type: 'thought', text: 'next edit', ms: 200 },
    { type: 'tool', name: 'edit_file', status: 'fail', result: { error: 'ENOENT' } },
  ]);
  assert.equal(mixed.length, 4);
  assert.equal(mixed[0].kind, 'group');
  assert.deepEqual(mixed[0].categories, ['explore', 'command']);
  assert.equal(mixed[0].toolCount, 3);
  assert.equal(mixed[0].thoughtCount, 1);
  assert.equal(mixed[1].kind, 'entry');
  assert.equal(mixed[1].entry.type, 'retry');
  assert.equal(mixed[2].kind, 'group');
  assert.deepEqual(mixed[2].categories, ['desktop']);
  assert.equal(mixed[2].running, true);
  assert.equal(mixed[2].failed, false);
  assert.equal(mixed[3].kind, 'group');
  assert.deepEqual(mixed[3].categories, ['edit']);
  assert.equal(mixed[3].failed, true);
  assert.equal(mixed[3].thoughtCount, 1);
});

test('summarizeGroupHeader 与 summarizeTimelineBanner 在中英文下均为纯单一语言', () => {
  const desktopGroup = { kind: 'group', categories: ['desktop'], toolCount: 14, thoughtCount: 4, running: false, failed: false };
  const compoundGroup = { kind: 'group', categories: ['explore', 'command'], toolCount: 5, thoughtCount: 2, running: false, failed: false };
  const thoughtGroup = { kind: 'group', categories: [], toolCount: 0, thoughtCount: 3, running: false, failed: false };
  const liveDesktopEntries = Array.from({ length: 12 }, (_, i) => ({
    type: 'tool',
    name: 'computer_action',
    status: i === 11 ? 'running' : 'done',
  }));
  const thoughtOnlyEntries = [{ type: 'thought', text: 'planning...', live: true }];

  setLanguage('zh');
  const zhDesktop = summarizeGroupHeader(desktopGroup);
  const zhCompound = summarizeGroupHeader(compoundGroup);
  const zhThought = summarizeGroupHeader(thoughtGroup);
  const zhBanner = summarizeTimelineBanner(liveDesktopEntries);
  const zhThinkingBanner = summarizeTimelineBanner(thoughtOnlyEntries);

  assert.equal(zhDesktop, '桌面操作');
  assert.equal(zhCompound, '查看文件、执行命令');
  assert.equal(zhThought, '思考过程');
  assert.equal(zhBanner, '桌面操作 · 12 步');
  assert.equal(zhThinkingBanner, '思考中');
  assert.equal(formatStepCount(14), '14 步');
  for (const s of [zhDesktop, zhCompound, zhThought, zhBanner, zhThinkingBanner]) {
    assert.ok(!ASCII_WORD.test(s), `中文文案不应混入英文：${s}`);
  }

  setLanguage('en');
  const enDesktop = summarizeGroupHeader(desktopGroup);
  const enCompound = summarizeGroupHeader(compoundGroup);
  const enThought = summarizeGroupHeader(thoughtGroup);
  const enBanner = summarizeTimelineBanner(liveDesktopEntries);
  const enThinkingBanner = summarizeTimelineBanner(thoughtOnlyEntries);

  assert.equal(enDesktop, 'Operated desktop');
  assert.equal(enCompound, 'Explored files, ran command');
  assert.equal(enThought, 'Thought');
  assert.equal(enBanner, 'Operated desktop · 12 steps');
  assert.equal(enThinkingBanner, 'Thinking');
  assert.equal(formatStepCount(1), '1 step');
  assert.equal(formatStepCount(14), '14 steps');
  for (const s of [enDesktop, enCompound, enThought, enBanner, enThinkingBanner]) {
    assert.ok(!CJK.test(s), `英文文案不应混入中文：${s}`);
  }
  setLanguage('zh');
});

test('源码契约校验：v3 默认折叠、实时限高视口、思考自动折叠、EN_CHAT 词条齐全', () => {
  const tl = readFileSync(path.join(repoRoot, 'desktop/src/renderer/chat/ProcessTimeline.jsx'), 'utf8');
  const groupsSrc = readFileSync(path.join(repoRoot, 'desktop/src/renderer/lib/timeline-groups.mjs'), 'utf8');
  const css = readFileSync(path.join(repoRoot, 'desktop/src/renderer/styles.css'), 'utf8');

  // 1. 完成态默认折叠（v3 key 且默认返回 false）
  assert.match(tl, /const TL_OPEN_PREFIX = 'fc\.timeline\.open:v3:';/);
  assert.match(tl, /function readTimelineOpen\(msg\)\s*\{[\s\S]*?return false;/);

  // 2. 运行中走顶栏一键折叠 + 限高自适应滚动视口（不无限拉长整页）
  const liveSection = tl.slice(tl.indexOf('if (live) {'), tl.indexOf('const entries = liveEntries;'));
  assert.match(liveSection, /summarizeTimelineBanner\(liveEntries\)/);
  assert.match(liveSection, /data-testid="timeline-live-toggle"/);
  assert.match(liveSection, /data-testid="timeline-live-viewport"/);
  assert.match(liveSection, /fc-timeline-live-viewport/);
  assert.match(css, /\.fc-timeline-live-viewport\s*\{[^}]*max-height:\s*210px/s);
  assert.match(css, /body\.fc-cu-mini\s+\.fc-timeline-live-viewport\s*\{[^}]*max-height:\s*136px/s);

  // 3. ThoughtEntry：思考结束自动收起，且折叠行不再预览 90 字原始思考正文
  const thoughtSection = tl.slice(tl.indexOf('function ThoughtEntry'), tl.indexOf('export function toolMeta'));
  assert.doesNotMatch(thoughtSection, /oneLine\(text,\s*90\)/);
  assert.match(thoughtSection, /wasLive && !isLive/);
  assert.match(thoughtSection, /setOpen\(false\)/);
  assert.match(thoughtSection, /t\('思考了 \{dur\}'/);
  assert.match(thoughtSection, /t\('思考过程'\)/);
  assert.match(thoughtSection, /t\('思考中'\)/);

  // 4. ActivityGroup 默认折叠且接入 groupTimelineEntries
  assert.match(tl, /function ActivityGroup\(/);
  assert.match(tl, /groupTimelineEntries\(entries\)/);

  // 5. 保留关键既有契约
  assert.match(tl, /case 'capture_screenshot':/);
  assert.match(tl, /data-testid="timeline-segment"\s+className="fc-timeline-list"/);
  assert.match(tl, /fc-btn-press[^`"]*text-xs text-mute\/85/);
  assert.match(tl, /data-testid="tool-image-link"/);
  assert.match(tl, /data-testid="playbook-chars"/);
  assert.match(tl, /const purpose = String\(a\.label \|\| a\.description \|\| ''\)\.trim\(\);/);
  assert.match(tl, /a\.action_summary/);
  assert.match(tl, /describeToolActivity/);

  // 5b. 不再渲染多余的分页导航条（全量交给阶段分组与实时限高视口）
  assert.doesNotMatch(tl, /过程记录分页/);
  assert.doesNotMatch(tl, /最早记录/);
  assert.doesNotMatch(tl, /更早记录/);
  assert.doesNotMatch(tl, /planTimelineWindow/);

  // 6. 单工具既有译文不被覆盖，且新增译文齐全
  assert.equal(EN_CHAT['操作桌面'], 'Desktop action');
  assert.equal(EN_CHAT['修改文件'], 'Edit file');
  assert.equal(EN_CHAT['执行操作'], 'Run action');

  const re = /(?:^|[^\w$.])t\(\s*(['"])((?:\\.|(?!\1)[^\\])*)\1/g;
  const requiredKeys = new Set([
    '桌面操作', '查看文件', '编辑文件', '执行命令', '浏览网页', '协作任务', '安全审计', '执行步骤',
    '{a}、{b}', '1 步', '{n} 步', '1 次思考', '{n} 次思考', '思考中', '思考过程', '思考了 {dur}', '{action} · {steps}',
  ]);
  for (const src of [groupsSrc]) {
    let m;
    while ((m = re.exec(src))) {
      if (CJK.test(m[2])) requiredKeys.add(m[2]);
    }
  }
  const missingInChat = [];
  const missingInCore = [];
  for (const key of requiredKeys) {
    if (!Object.prototype.hasOwnProperty.call(EN_CHAT, key)) missingInChat.push(key);
    if (!hasTranslation(key)) missingInCore.push(key);
  }
  assert.deepEqual(missingInChat, [], `EN_CHAT 缺少翻译：${missingInChat.join(' / ')}`);
  assert.deepEqual(missingInCore, [], `i18n core 缺少翻译：${missingInCore.join(' / ')}`);
});
