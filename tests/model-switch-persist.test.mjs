// 0.41 两项界面回归（用户反馈）：
// ① 对话中切换模型后，切换提示只显示一次，一发消息就消失 → 要一直留在消息流里（且不发给模型）。
// ② 鼠标移到「供应商头」要直接弹出供应商列表；点某个供应商只是查看它的模型列表，不直接采用它。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';

import { buildSendHistory } from '../desktop/src/renderer/lib/interrupted-digest.mjs';
import { withModelDividers } from '../desktop/src/renderer/lib/model-switch.mjs';

const repoRoot = path.resolve(import.meta.dirname, '..');
const read = (p) => readFileSync(path.join(repoRoot, p), 'utf8');

test('切换提示（kind=model-switch）：发送消息重建历史时保留在界面里，普通 notice 照旧不进历史', () => {
  const msgs = [
    { role: 'user', content: 'hi' },
    { role: 'assistant', content: 'a1', model: 'A/m1' },
    { role: 'notice', content: '提示：普通提示', local: true },
    { role: 'notice', kind: 'model-switch', content: '已切换：后续消息与步骤使用 B · m2', local: true }
  ];
  const { display, wire } = buildSendHistory(msgs);
  const kept = display.filter((m) => m.kind === 'model-switch');
  assert.equal(kept.length, 1, 'model-switch 提示必须留在 display 里');
  assert.match(kept[0].content, /已切换/);
  assert.equal(display.some((m) => m.role === 'notice' && m.kind !== 'model-switch'), false, '普通 notice 不进历史');
  assert.equal(wire.some((m) => m.role === 'notice' || m.kind === 'model-switch'), false, '切换提示绝不发给模型');
  assert.ok(wire.some((m) => m.content === 'hi'));
});

test('切换提示留在 display 后：下一轮新模型回答进来，分隔线不重复、提示不消失', () => {
  const afterSend = [
    { role: 'user', content: 'hi' },
    { role: 'assistant', content: 'a1', model: 'A/m1' },
    { role: 'notice', kind: 'model-switch', content: '已切换：后续消息与步骤使用 B · m2' },
    { role: 'user', content: '下一个问题' },
    { role: 'assistant', content: 'a2', model: 'B/m2' }
  ];
  const out = withModelDividers(afterSend);
  assert.equal(out.filter((m) => m.kind === 'model-switch').length, 1, '已有切换提示时不再插第二条');
  assert.ok(out.some((m) => m.content === '已切换：后续消息与步骤使用 B · m2'), '提示仍在');
});

test('接线：Composer 切换模型提示带 kind=model-switch；App 的 pushNotice 支持 kind 且运行中切换也带 kind', () => {
  const composer = read('desktop/src/renderer/components/Composer.jsx');
  const app = read('desktop/src/renderer/App.jsx');
  assert.match(composer, /onNotice\(busy[\s\S]{0,260}'model-switch'\);/);
  assert.match(app, /const pushNotice = \(content, kind = null\) =>/);
  assert.match(app, /pushNotice\(t\('已从这一步起切换为 \{model\}', \{ model: label \}\), 'model-switch'\)/);
  const msgList = read('desktop/src/renderer/components/MessageList.jsx');
  assert.match(msgList, /data-testid=\{m\.kind === 'model-switch' \? 'model-switch-notice' : undefined\}/);
});

test('供应商菜单：鼠标移到供应商头就弹出列表（hover 打开 + 延时关闭），点供应商只切模型列表不直接采用', () => {
  const composer = read('desktop/src/renderer/components/Composer.jsx');
  assert.match(composer, /onMouseEnter=\{openProviderMenu\} onMouseLeave=\{scheduleProviderClose\}/, '供应商头 hover 打开');
  assert.match(composer, /const openProviderMenu = \(\) => \{ clearTimeout\(providerCloseTimer\.current\); setProviderMenu\(true\); \}/);
  assert.match(composer, /setTimeout\(\(\) => setProviderMenu\(false\), 180\)/);
  assert.match(composer, /onClick=\{\(\) => \{ setViewProvId\(p\.id\); setProviderMenu\(false\); \}\}/, '点供应商只查看它的模型');
  assert.equal(/pickProvider/.test(composer), false, '不再有「点供应商直接采用」的路径');
  assert.match(composer, /const viewProv = providers\.find\(\(p\) => p\.id === viewProvId\) \|\| activeProv;/);
  assert.match(composer, /onClick=\{\(\) => chooseModel\(viewProv\.id, m\.id\)\}/, '点模型才真正切换');
  assert.match(composer, /\{viewProv\?\.name \|\| t\('未配置供应商'\)\}/, '面板标题显示正在查看的供应商');
});
