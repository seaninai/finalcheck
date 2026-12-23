// 模型面板的供应商列表 / 正在查看的供应商（用户 0.41 要求）：
// ① 鼠标移到供应商头就「全展示出供应商」——停用（enabled===false）的也要列出来，只是弱化 + 标已停用；
// ② 点供应商只是「查看它的模型」，不直接采用（不写会话配置）；点模型才真正切换；
// ③ 纯逻辑抽在 desktop/src/renderer/lib/provider-menu.mjs，这里单测行为 + 断言 Composer 的接线。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';

import {
  isProviderDisabled, pickActiveProvider, pickViewedProvider, providerMenuList, menuTree
} from '../desktop/src/renderer/lib/provider-menu.mjs';

const repoRoot = path.resolve(import.meta.dirname, '..');
const read = (p) => readFileSync(path.join(repoRoot, p), 'utf8');

const pA = { id: 'p-a', name: 'A 供应商', enabled: true, models: ['m-a1', 'm-a2'] };
const pB = { id: 'p-b', name: 'B 供应商', enabled: true, models: [{ id: 'm-b1', vision: true }] };
const pOff = { id: 'p-off', name: 'Off 供应商', enabled: false, models: ['m-o1'] };
const pEmpty = { id: 'p-empty', name: '空供应商', models: [] };

test('provider-menu: 生效供应商——会话指定的命中；没指定/命中不到回落第一家启用的；全停用/空配置回落 null', () => {
  const all = [pOff, pA, pB];
  assert.equal(pickActiveProvider(all, 'p-b').id, 'p-b', '会话指定的那家生效');
  assert.equal(pickActiveProvider(all, 'p-missing').id, 'p-a', '指定的找不到 → 第一家启用的');
  assert.equal(pickActiveProvider(all, null).id, 'p-a', '没指定 → 第一家启用的（跳过停用的）');
  assert.equal(pickActiveProvider([pOff], 'p-missing'), null, '全停用 → null，不崩');
  assert.equal(pickActiveProvider([], 'p-a'), null, '空配置 → null');
  assert.equal(pickActiveProvider(null, 'p-a'), null, '非数组也安全');
  assert.equal(isProviderDisabled(pOff), true);
  assert.equal(isProviderDisabled(pA), false);
  assert.equal(isProviderDisabled({ id: 'x' }), false, '缺省 enabled 视为启用');
});

test('provider-menu: 正在查看的供应商——点了就查看它（含停用项）；viewProvId 为 null/失效回落 activeProv，再没有就 null', () => {
  const all = [pA, pB, pOff];
  assert.equal(pickViewedProvider(all, 'p-b', pA).id, 'p-b', '查看看的是点中的那家，不是当前生效的');
  assert.equal(pickViewedProvider(all, 'p-off', pA).id, 'p-off', '停用的也能查看（否则点了没反应）');
  assert.equal(pickViewedProvider(all, null, pB).id, 'p-b', '没点过 → 回落到 activeProv');
  assert.equal(pickViewedProvider(all, 'p-gone', pB).id, 'p-b', '点的供应商不在了 → 回落 activeProv');
  assert.equal(pickViewedProvider([], null, null), null, '0 配置 → null（标题显示 未配置供应商）');
  assert.equal(pickViewedProvider([], null, null)?.name, undefined);
});

test('provider-menu: 列表列出全部供应商（含已停用/无模型），当前生效打勾、正在查看标记，停用与空模型有标记', () => {
  const all = [pA, pB, pOff, pEmpty];
  const list = providerMenuList(all, { activeId: 'p-a', viewedId: 'p-b' });
  assert.deepEqual(list.map((p) => p.id), ['p-a', 'p-b', 'p-off', 'p-empty'], '全部列出，含停用与无模型');
  assert.equal(list.length, 4, '停用的不能被过滤掉');
  assert.deepEqual(list.map((p) => p.disabled), [false, false, true, false]);
  assert.deepEqual(list.map((p) => p.isEmpty), [false, false, false, true]);
  assert.deepEqual(list.map((p) => p.isActive), [true, false, false, false], '只有生效的那家打勾');
  assert.deepEqual(list.map((p) => p.isViewed), [false, true, false, false], '高亮按正在查看的供应商判');
  assert.equal(list[0].name, 'A 供应商', '原字段（name/models）保留');
});

test('provider-menu: menuTree 返回 {list, active, viewed, models}；切到别的供应商后 models 取的是那家的', () => {
  const all = [pA, pB, pOff];
  // 停用项也有模型条目，只用于展示
  const base = menuTree({ providers: all, activeProviderId: 'p-a', viewProvId: null });
  assert.equal(base.active.id, 'p-a');
  assert.equal(base.viewed.id, 'p-a', '没点过供应商 → 看的是生效那家');
  assert.deepEqual(base.models.map((m) => m.id), ['m-a1', 'm-a2']);
  assert.equal(base.list.length, 3, '列表全部（含停用）');

  const switched = menuTree({ providers: all, activeProviderId: 'p-a', viewProvId: 'p-b' });
  assert.equal(switched.active.id, 'p-a', '只是查看，生效供应商不变');
  assert.equal(switched.viewed.id, 'p-b');
  assert.deepEqual(switched.models.map((m) => m.id), ['m-b1'], '模型列表切到 B 家的');
  assert.equal(switched.models[0].vision, true, '模型条目对象字段保留');
  assert.deepEqual(switched.list.map((p) => p.isViewed), [false, true, false]);

  const viewed = menuTree({ providers: all, activeProviderId: 'p-a', viewProvId: 'p-off' });
  assert.equal(viewed.viewed.id, 'p-off', '停用的也能看模型');
  assert.deepEqual(viewed.models.map((m) => m.id), ['m-o1']);

  const none = menuTree({ providers: [], activeProviderId: null, viewProvId: null });
  assert.equal(none.active, null);
  assert.equal(none.viewed, null);
  assert.deepEqual(none.models, [], '0 供应商时模型列表是空数组，不炸');
  assert.deepEqual(none.list, []);
});

test('接线：Composer 的供应商列表遍历全部供应商（经 lib 的 list），且渲染「已停用」弱化样式', () => {
  const composer = read('desktop/src/renderer/components/Composer.jsx');
  assert.match(composer, /import \{[^}]*providerMenuList[^}]*\} from '\.\.\/lib\/provider-menu\.mjs'/, '列表逻辑从 lib 引入');
  assert.match(composer, /const providers = allProviders;/, '列表数据源是全部供应商（不再 filter enabled）');
  assert.equal(/allProviders\.filter\(\(p\) => p\.enabled !== false\)/.test(composer), false, '不再把停用的过滤掉');
  assert.match(composer, /const providerMenuEntries = providerMenuList\(allProviders, \{ activeId: activeProv\?\.id \?\? null, viewedId: viewProv\?\.id \?\? null \}\)/);
  assert.match(composer, /\{providerMenuEntries\.map\(\(p\) => \(/, '列表 map 遍历全部供应商条目');
  assert.match(composer, /\{t\('已停用'\)\}/, '停用项标「已停用」');
  assert.match(composer, /p\.disabled \? 'text-mute\/45 hover:bg-lift\/5'/, '停用项弱化样式');
  assert.match(composer, /\{p\.isViewed \? 'bg-lift\/\[0\.06\] text-ink'/, '高亮按正在查看的供应商判');
  assert.match(composer, /\{p\.isActive \? <span className="ml-auto text-jade">✓<\/span> : null\}/, '当前生效的仍有勾');
});

test('接线：点供应商只切 viewProvId + 关闭列表，不写会话配置、不 chooseModel', () => {
  const composer = read('desktop/src/renderer/components/Composer.jsx');
  const listStart = composer.indexOf('providerMenuEntries.map((p) => (');
  assert.ok(listStart > 0, '找不到供应商列表块');
  const block = composer.slice(listStart, composer.indexOf('Manage models', listStart));
  assert.match(block, /onClick=\{\(\) => \{ setViewProvId\(p\.id\); setProviderMenu\(false\); \}\}/, '点供应商只查看');
  assert.equal(/persistSessionCfg/.test(block), false, '供应商列表里不得持久化会话配置');
  assert.equal(/chooseModel/.test(block), false, '供应商列表里不得直接选模型');
  assert.equal(/pickProvider/.test(composer), false, '没有「点供应商直接采用」的路径');
  // 只有模型项才真正切换，而且用的是「正在查看的供应商」id
  assert.match(composer, /onClick=\{\(\) => chooseModel\(viewProv\.id, m\.id\)\}/);
});
