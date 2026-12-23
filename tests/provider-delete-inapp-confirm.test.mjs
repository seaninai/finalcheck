// 供应商删除体验回归（用户实测点名）：
// ① 删除按钮过去是 hover 才现身的小图标，用户找不到 → 必须行内常显；
// ② 过去点删除弹的是系统原生 window.confirm（Windows 皮肤，和软件黑金风格不搭）→ 改用自带 ConfirmDialog。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, existsSync } from 'node:fs';
import path from 'node:path';

import { hasTranslation, setLanguage, t } from '../desktop/src/renderer/i18n/core.mjs';

const root = path.resolve(import.meta.dirname, '..');
// 统一去 CR：Windows 检出是 CRLF，源码钉正则不该因此失败
const read = (rel) => readFileSync(path.join(root, ...rel.split('/')), 'utf8').replace(/\r\n/g, '\n');

const settingsPath = 'desktop/src/renderer/pages/SettingsPage.jsx';
const confirmPath = 'desktop/src/renderer/components/ConfirmDialog.jsx';
const settingsSrc = read(settingsPath);

process.on('exit', () => setLanguage('zh'));

test('供应商删除不再调用系统原生 window.confirm', () => {
  assert.ok(!/window\.confirm\s*\(/.test(settingsSrc), 'SettingsPage 里仍有 window.confirm（应该走 ConfirmDialog）');
  // 只钉供应商删除这条：其它地方若将来用到原生确认不在本次范围，但供应商删除必须先弹自己的框
  const body = settingsSrc.slice(settingsSrc.indexOf('const removeProvider'), settingsSrc.indexOf('const openAddModel'));
  assert.ok(body.length > 0, '找不到 removeProvider 函数体');
  assert.ok(!/confirm\s*\(/.test(body), 'removeProvider 里不应再有原生 confirm 调用');
  assert.match(body, /setPendingDelete\(/, '点删除应先把待删项写进 state，等用户确认');
});

test('ConfirmDialog 组件存在，且被 SettingsPage 真正使用', () => {
  assert.ok(existsSync(path.join(root, ...confirmPath.split('/'))), '缺少 components/ConfirmDialog.jsx');
  assert.match(settingsSrc, /import ConfirmDialog from '\.\.\/components\/ConfirmDialog\.jsx'/, 'SettingsPage 没 import ConfirmDialog');
  assert.match(settingsSrc, /<ConfirmDialog\b/, 'SettingsPage 没有渲染 ConfirmDialog');
  assert.match(settingsSrc, /open=\{\s*!!pendingDelete\s*\}/, '确认框可见性应绑定 pendingDelete');
  // 确认才删：onConfirm 必须指向真删函数，onCancel 只清 state
  assert.match(settingsSrc, /onConfirm=\{\s*confirmRemoveProvider\s*\}/, '确认回调没接真删');
  assert.match(settingsSrc, /onCancel=\{\(\) => setPendingDelete\(null\)\}/, '取消应只关弹窗、什么都不做');
});

test('ConfirmDialog 自带黑金样式：确认/取消按钮有 testid，Esc 与遮罩都能取消', () => {
  const src = read(confirmPath);
  assert.match(src, /glass-pop/, '弹窗卡面应复用 .glass-pop（软件自带风格）');
  assert.match(src, /role="dialog"/);
  assert.match(src, /aria-modal="true"/);
  // 卡片内点击不关：遮罩点击取消要走 stopPropagation
  assert.match(src, /onClick=\{\(e\) => e\.stopPropagation\(\)\}/, '卡片需阻止冒泡，避免点内容就关掉');
  assert.match(src, /onClick=\{\(\) => cancelRef\.current\?\.\(\)\}/, '点遮罩应取消');
  // 确认/取消按钮的 testid（模板串：`${testId}-ok` / `-cancel`）
  assert.match(src, /data-testid=\{`\$\{testId\}-ok`\}/, '确认按钮缺 data-testid');
  assert.match(src, /data-testid=\{`\$\{testId\}-cancel`\}/, '取消按钮缺 data-testid');
  assert.match(src, /data-testid=\{testId\}/, '卡片本体缺 data-testid');
  // Esc 取消：keydown 监听需存在且处理 Escape
  assert.match(src, /addEventListener\('keydown'/, '缺键盘监听（Esc 取消）');
  assert.match(src, /e\.key === 'Escape'/, 'Esc 没有绑定取消');
  assert.match(src, /removeEventListener\('keydown'/, 'keydown 监听没卸载（会在每次开关后泄漏）');
});

test('供应商行的删除按钮常显：不再依赖 group-hover 才出现', () => {
  // 取供应商列表里整个 map 块，避免误伤模型列表里其它 group-hover（那不属于本次范围）
  const start = settingsSrc.indexOf('{providers.map((p) => {');
  const end = settingsSrc.indexOf('添加供应商', start);
  assert.ok(start > 0 && end > start, '找不到供应商列表渲染块');
  const block = settingsSrc.slice(start, end);
  assert.ok(!/opacity-0/.test(block), '供应商行里还有 opacity-0（hover 才显示）');
  assert.ok(!/group-hover:opacity-100/.test(block), '供应商删除按钮还依赖 group-hover:opacity-100');
  assert.match(block, /data-testid="provider-delete"/, '删除按钮缺可测试标记');
  // 点击必须 stopPropagation（否则点删除会顺带选中该供应商）
  assert.match(block, /onClick=\{\(e\) => \{ e\.stopPropagation\(\); removeProvider\(p\.id\); \}\}/, '点删除没有阻止冒泡');
  // 名称 / 徽章 / 删除都在同一行流内（不再 absolute 定位相互压字）
  assert.ok(!/absolute\s+right-1\.5\s+top-1\.5/.test(block), '「当前」徽章不应再 absolute（会和行内按钮重叠）');
  assert.ok(!/absolute\s+right-1\.5\s+bottom-1/.test(block), '删除按钮不应再 absolute bottom-1');
  assert.match(block, /className="badge [^"]*shrink-0"/, '徽章需 shrink-0，避免被长名字挤扁');
});

test('删除确认框的中文文案都有英文翻译', () => {
  const zh = [
    '删除供应商',
    '删除供应商「{name}」？',
    '确认删除后，点「保存」才会写入配置。',
    '确定删除',
    '取消'
  ];
  const missing = zh.filter((k) => !hasTranslation(k));
  assert.deepEqual(missing, [], `缺英文翻译：${missing.join(' / ')}`);

  // 英文态下真的能渲染出英文（不是只有 key 在词典里但拼错占位符）
  setLanguage('en');
  assert.equal(t('删除供应商「{name}」？', { name: 'opendesignS' }), 'Delete provider "opendesignS"?');
  assert.equal(t('确定删除'), 'Delete');
  assert.equal(t('取消'), 'Cancel');
  assert.equal(t('确认删除后，点「保存」才会写入配置。'),
    'Confirming removes it here; click "Save" to write the change to the config.');
  setLanguage('zh');
});
