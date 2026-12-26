// 0.43.0 会话命名（对齐 fcloud 2.8.0）：AI 起的标题要真的出现，侧栏逐字打出。
//
// 用户报的 bug：「会话命名不是第一句我的问题，而是直接就是 AI 总结的名字」——以前标题一直停在
// 用户的第一句话上。两个成因（这里各有一组用例钉住）：
//   · 起名请求 max_tokens 只有 200：推理模型先把预算烧在思考上，正文拿不到；
//   · 起名请求是非流式的：思考型模型在部分网关上非流式只回推理、正文为空。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { TITLE_SYSTEM_PROMPT, cleanSessionTitle } from '../desktop/src/main/session-title.mjs';
import { createConfigStore } from '../desktop/src/main/ipc/config-store.mjs';

const repoRoot = path.resolve(import.meta.dirname, '..');
const read = (p) => readFileSync(path.join(repoRoot, p), 'utf8');

/** 起一个只应答 /chat/completions 的本地网关，并把收到的请求体记下来 */
async function startGateway(respond) {
  const seen = [];
  const server = createServer((req, res) => {
    let body = '';
    req.on('data', (c) => { body += c; });
    req.on('end', () => {
      let parsed = null;
      try { parsed = JSON.parse(body); } catch { parsed = null; }
      seen.push(parsed);
      respond(res, parsed);
    });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  return {
    seen,
    baseUrl: `http://127.0.0.1:${server.address().port}/v1`,
    close: () => new Promise((r) => server.close(r))
  };
}

const sse = (res, texts) => {
  res.writeHead(200, { 'content-type': 'text/event-stream' });
  res.write(`data: ${JSON.stringify({ id: 'c1', object: 'chat.completion.chunk', choices: [{ index: 0, delta: { role: 'assistant', reasoning_content: '先想想该叫什么…' } }] })}\n\n`);
  for (const text of texts) {
    res.write(`data: ${JSON.stringify({ id: 'c1', object: 'chat.completion.chunk', choices: [{ index: 0, delta: { content: text } }] })}\n\n`);
  }
  res.write(`data: ${JSON.stringify({ id: 'c1', object: 'chat.completion.chunk', choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] })}\n\n`);
  res.write('data: [DONE]\n\n');
  res.end();
};

function store() {
  return createConfigStore({
    app: { getLocale: () => 'zh_CN' },
    getDataRoot: () => os.tmpdir(),
    engineUrl: (p) => new URL('../' + p, import.meta.url).href
  });
}

test('session-title: 清洗——只取第一行，去前缀 / 引号 / 句末标点', () => {
  assert.equal(cleanSessionTitle('标题：季度复盘 PPT'), '季度复盘 PPT');
  assert.equal(cleanSessionTitle('Title: Fix login bug'), 'Fix login bug', '英文前缀也去');
  assert.equal(cleanSessionTitle('「Python 爬虫调试」。'), 'Python 爬虫调试');
  assert.equal(cleanSessionTitle('# 香水品牌官网\n\n这是一些解释，不该出现在标题里。'), '香水品牌官网', '只取第一行');
  assert.equal(cleanSessionTitle('  \n  Landing Page for Coffee Shop.\n  extra line  '), 'Landing Page for Coffee Shop');
  assert.equal(cleanSessionTitle('做完了…'), '做完了', '省略号也剥');
  assert.equal(cleanSessionTitle('"""'), '', '只有标点 → 空');
  // 模型爱把前缀也包起来：顺序反了会剩下「标题：香水官网」
  assert.equal(cleanSessionTitle('**标题：香水官网**'), '香水官网');
  assert.equal(cleanSessionTitle('标题：“季度复盘”'), '季度复盘');
  assert.equal(cleanSessionTitle('- 香水官网'), '香水官网', '列表符号也去');
  assert.equal(cleanSessionTitle('1. 香水官网'), '香水官网');
  assert.equal(cleanSessionTitle('2024 年度总结'), '2024 年度总结', '开头的年份数字不是列表符号');
  // 网关把推理内联在正文里：思考块不算标题
  assert.equal(cleanSessionTitle('<think>用户想要一个复盘报告\n再想想措辞</think>\n季度复盘报告'), '季度复盘报告');
  assert.equal(cleanSessionTitle('<think>只有思考没有正文</think>'), '');
});

test('session-title: 清洗——中间的标点要留（正常标题不被啃）', () => {
  assert.equal(cleanSessionTitle('Node.js 入门'), 'Node.js 入门', '中间的点不剥');
  assert.equal(cleanSessionTitle('Setup v1.2'), 'Setup v1.2');
  assert.equal(cleanSessionTitle('修复 login：401 报错'), '修复 login：401 报错', '中间的冒号不剥');
  assert.equal(cleanSessionTitle('v1.2.'), 'v1.2', '只剥句末那一个');
});

test('session-title: 清洗——空值 / 超长', () => {
  assert.equal(cleanSessionTitle(''), '');
  assert.equal(cleanSessionTitle(null), '');
  assert.equal(cleanSessionTitle(undefined), '');
  assert.equal(cleanSessionTitle('   \r\n  '), '');
  assert.equal([...cleanSessionTitle('长'.repeat(60))].length, 40, '最多 40 字');
  assert.equal(cleanSessionTitle('  季度复盘  '), '季度复盘');
});

test('session-title: 起名走流式读取（推理型网关非流式正文为空），预算给足，用统一提示词', async () => {
  const gw = await startGateway((res) => sse(res, ['“', '香水品牌', '官网', '”\n\n解释：这是一个关于……']));
  try {
    const title = await store().generateSessionTitle(
      { baseUrl: gw.baseUrl, apiKey: process.env.FC_TEST_GATEWAY_KEY || '', models: ['m1'] },
      { user: '帮我做一个香水品牌的官网', assistant: '' }
    );
    assert.equal(title, '香水品牌官网', '推理内容不算标题，引号和后面的解释都去掉');
    assert.equal(gw.seen.length, 1);
    const body = gw.seen[0];
    assert.equal(body.stream, true, '必须流式：思考型模型非流式常拿不到正文');
    assert.ok(body.max_tokens >= 4096, `max_tokens 给足（实际 ${body.max_tokens}）`);
    assert.equal(body.temperature, undefined, '不带 temperature：主对话也不带，OpenAI 推理模型会拒绝非默认值');
    assert.equal(body.messages[0].content, TITLE_SYSTEM_PROMPT);
    assert.match(body.messages[1].content, /^用户：帮我做一个香水品牌的官网/);
  } finally {
    await gw.close();
  }
});

test('session-title: 网关回普通 JSON 也读得到', async () => {
  const gw = await startGateway((res) => {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ choices: [{ message: { role: 'assistant', content: '季度复盘 PPT。' } }] }));
  });
  try {
    const title = await store().generateSessionTitle({ baseUrl: gw.baseUrl, apiKey: '', models: ['m1'] }, { user: 'x' });
    assert.equal(title, '季度复盘 PPT');
  } finally {
    await gw.close();
  }
});

test('session-title: 失败一律返回 null（保留临时标题，不挡对话）', async () => {
  const failing = await startGateway((res) => { res.writeHead(500); res.end('boom'); });
  try {
    assert.equal(await store().generateSessionTitle({ baseUrl: failing.baseUrl, apiKey: '', models: ['m1'] }, { user: 'x' }), null, 'HTTP 500');
  } finally {
    await failing.close();
  }
  // 只回推理、正文为空（思考型模型在非流式网关上的典型表现）
  const empty = await startGateway((res) => {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ choices: [{ message: { role: 'assistant', content: '', reasoning_content: '想了很久' } }] }));
  });
  try {
    assert.equal(await store().generateSessionTitle({ baseUrl: empty.baseUrl, apiKey: '', models: ['m1'] }, { user: 'x' }), null, '空正文');
  } finally {
    await empty.close();
  }
  // 端口不通（连接被拒）
  assert.equal(await store().generateSessionTitle({ baseUrl: 'http://127.0.0.1:1/v1', apiKey: '', models: ['m1'] }, { user: 'x' }), null, '连不上');
});

test('session-title: 最终标题最多 24 字', async () => {
  const long = '很'.repeat(30);
  const gw = await startGateway((res) => sse(res, [long]));
  try {
    const title = await store().generateSessionTitle({ baseUrl: gw.baseUrl, apiKey: '', models: ['m1'] }, { user: 'x' });
    assert.equal([...title].length, 24);
  } finally {
    await gw.close();
  }
});

test('session-title: 侧栏标题逐字打出（仿 fcloud TypedTitle），减少动效时直接显示', () => {
  const sidebar = read('desktop/src/renderer/components/Sidebar.jsx');
  assert.match(sidebar, /function TypedTitle\(\{ text, className = '' \}\)/);
  assert.match(sidebar, /<TypedTitle text=\{prettyTitle\(s\.title\)\}/, '会话行用的是 TypedTitle');
  assert.match(sidebar, /prefers-reduced-motion: reduce/, '系统减少动效时不播');
  assert.match(sidebar, /if \(first\.current\) \{ first\.current = false; return; \}/, '首次挂载不播（列表加载不闪）');
  assert.match(sidebar, /return \(\) => clearInterval\(timer\);/, '切换时清掉上一轮定时器');
  const css = read('desktop/src/renderer/styles.css');
  assert.match(css, /\.fc-title-typing::after \{/, '打字时带光标');
});
