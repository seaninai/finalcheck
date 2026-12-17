// 0.36.4：改了网页 / 前端交互，交付前用内置浏览器像用户一样点一遍。
// 端到端：scripts/bench-verify.mjs --suite=frontend（4 个埋了交互 bug 的页面 + 1 个对照页，真模型，
// 隐藏验收用真 Edge 点击）。旧版有几次只截图不点、漏掉「购物车计数不变」；新版每次都点到。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';

const src = readFileSync(path.resolve(import.meta.dirname, '../desktop/src/main/agent-service.mjs'), 'utf8');

test('开发轨提示词：改了前端交互要用内置浏览器点一遍，只截图不算', () => {
  const i = src.indexOf('改了网页 / 前端');
  assert.ok(i > 0, '规则在');
  const rule = src.slice(i, i + 400);
  for (const w of ['browser_navigate', 'mode:"oneshot"', 'browser_click', 'browser_console', '只截图或只读代码不算验证过交互']) {
    assert.ok(rule.includes(w), `规则里有 ${w}`);
  }
});

test('browser_navigate 说明：默认内置浏览器不问模式，自测本地页面直接 oneshot', () => {
  assert.match(src, /默认用内置浏览器（长期保留登录）/);
  assert.match(src, /不要问用户「用哪个浏览器」/);
  assert.match(src, /自测自己刚做的本地页面 \/ dev server 时传 mode:"oneshot"/);
});
