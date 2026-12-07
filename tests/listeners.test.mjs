// 0.37.0 监听器：纯逻辑层（listeners.mjs）。
//
// 这个文件锁住「不查任何外部来源也能确定的部分」：
//   间隔解析 / 仓库写法与越界 / 标签 / 条目形状 / 去重与基线水位 / 事件正文 / 事件标识 / 存档清洗。
// 调度与来源分别在 listener-scheduler.test.mjs、listener-sources.test.mjs 里测。
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  parseEvery, parseEveryMinutes, normalizeRepo, parseLabels, createListener, sanitizeListeners,
  githubIssuesUrl, githubIssuesToItems, parseCommandItems, freshItems, eventPrompt, eventOccurrence,
  humanizeEvery, githubHourlyLoad, publicListener, LISTENER_LIMITS
} from '../desktop/src/main/listeners.mjs';

test('间隔：不写默认 5 分钟；认带单位的写法；少于 1 分钟 / 超过 7 天都拒', () => {
  assert.equal(parseEvery('').ms, 5 * 60_000);
  assert.equal(parseEvery(null).ms, 5 * 60_000);
  assert.equal(parseEvery('10m').ms, 600_000);
  assert.equal(parseEvery('1小时30分').ms, 90 * 60_000);
  assert.equal(parseEvery('2天').ms, 2 * 86_400_000);
  for (const bad of ['5s', '30s', '30', '0m', 'abc', '25x']) assert.equal(parseEvery(bad).ok, false, `应拒绝：${bad}`);
  assert.equal(parseEvery('8d').ok, false, '超过 7 天应拒绝');
  // 下限的报错要说监听器自己的口径（1 分钟），不是定时唤醒的 10 秒
  assert.match(parseEvery('30s').error, /1 分钟/);
});

test('间隔（工具口径）：every_minutes 是分钟数，换算后和带单位写法等价', () => {
  assert.equal(parseEveryMinutes(5).ms, 5 * 60_000);
  assert.equal(parseEveryMinutes('10').ms, 10 * 60_000);
  assert.equal(parseEveryMinutes(90).ms, 90 * 60_000);
  assert.equal(parseEveryMinutes(undefined).ms, 5 * 60_000, '不写用默认');
  assert.equal(parseEveryMinutes(0).ok, false);
  assert.equal(parseEveryMinutes(-3).ok, false);
  assert.equal(parseEveryMinutes('abc').ok, false);
  assert.equal(parseEveryMinutes(0.5).ok, false, '小于 1 分钟要拒');
});

test('仓库写法：认四种常见写法，拒掉会拼出别的请求路径的输入', () => {
  assert.equal(normalizeRepo('owner/repo').repo, 'owner/repo');
  assert.equal(normalizeRepo('https://github.com/owner/repo').repo, 'owner/repo');
  assert.equal(normalizeRepo('github.com/Owner/Repo.git/issues/12').repo, 'Owner/Repo');
  assert.equal(normalizeRepo('git@github.com:o/r.git').repo, 'o/r');
  assert.equal(normalizeRepo('https://www.github.com/o/r/').repo, 'o/r');
  for (const bad of ['', 'a', 'a/b/c', '../x', 'a b/c', 'https://github.com.evil.com/a/b', 'https://github.com:8443/a/b', 'a\\b']) {
    assert.equal(normalizeRepo(bad).ok, false, `应拒绝：${bad}`);
  }
});

test('标签：逗号或数组都认，去重、最多 5 个', () => {
  assert.deepEqual(parseLabels('bug, ui'), ['bug', 'ui']);
  assert.deepEqual(parseLabels(['bug', ' bug ', '', 'a', 'b', 'c', 'd']), ['bug', 'a', 'b', 'c', 'd']);
});

test('创建：必填项、命令监听器必须有项目目录、默认名字与水位', () => {
  assert.equal(createListener({ type: 'github-issues', repo: 'o/r', everyMs: 60_000 }).ok, false, '缺会话要拒');
  assert.equal(createListener({ sessionId: 's', type: 'nope', everyMs: 60_000 }).ok, false);
  assert.equal(createListener({ sessionId: 's', type: 'github-issues', repo: 'o/r', everyMs: 30_000 }).ok, false);
  const gh = createListener({ sessionId: 's', type: 'github-issues', repo: 'https://github.com/o/r', everyMs: 300_000, at: 1000 });
  assert.equal(gh.ok, true);
  assert.equal(gh.item.repo, 'o/r');
  assert.equal(gh.item.name, '新 issue · o/r');
  assert.equal(gh.item.floorAt, 1000, '水位 = 创建时刻');
  assert.equal(gh.item.primed, false);
  // 命令监听器没有项目目录 → 不建（执行器会悄悄回落到程序自己的目录）
  const noDir = createListener({ sessionId: 's', type: 'command', command: 'echo 1', everyMs: 60_000 });
  assert.equal(noDir.ok, false);
  const cmd = createListener({ sessionId: 's', projectPath: 'D:/proj', type: 'command', command: 'echo 1', everyMs: 60_000 });
  assert.equal(cmd.ok, true);
  assert.equal(cmd.item.name, 'echo 1');
});

test('GitHub 接口地址：主机固定 api.github.com，仓库拼进路径，打开状态按创建倒序', () => {
  const url = new URL(githubIssuesUrl({ repo: 'o/r' }));
  assert.equal(url.host, 'api.github.com');
  assert.equal(url.pathname, '/repos/o/r/issues');
  assert.equal(url.searchParams.get('state'), 'open');
  assert.equal(url.searchParams.get('sort'), 'created');
  assert.equal(url.searchParams.get('direction'), 'desc');
  assert.equal(url.searchParams.get('per_page'), '30');
});

test('GitHub 返回 → 条目：滤掉 PR、标签按「任意一个」、正文截断、链接只认 https://github.com', () => {
  const items = githubIssuesToItems([
    { number: 5, title: 'old', labels: [{ name: 'bug' }], html_url: 'https://github.com/o/r/issues/5', user: { login: 'u' }, created_at: '2026-01-01T00:00:00Z' },
    { number: 6, title: 'pr', pull_request: {}, labels: [{ name: 'bug' }] },
    { number: 7, title: 'no-label', labels: [], html_url: 'javascript:alert(1)' },
    { title: 'no-number' }
  ], { labels: ['BUG'], repo: 'o/r' });
  assert.deepEqual(items.map((x) => x.key), ['issue:5']);
  assert.equal(items[0].labels[0], 'bug');
  assert.equal(items[0].at, Date.parse('2026-01-01T00:00:00Z'));
  // 没有标签过滤时：非 github 的 html_url 退回按仓库拼的链接（不把 javascript: 写进给 AI 看的正文）
  const all = githubIssuesToItems([{ number: 7, title: 'x', html_url: 'javascript:alert(1)' }], { repo: 'o/r' });
  assert.equal(all[0].url, 'https://github.com/o/r/issues/7');
});

test('命令输出 → 条目：JSON 数组 / {items} / 解析失败退回按行；同样的行只算一条', () => {
  assert.deepEqual(parseCommandItems('[{"key":"k1","title":"T"},{"key":"k2"}]').map((x) => x.key), ['k1', 'k2']);
  assert.deepEqual(parseCommandItems('{"items":[{"id":9,"title":"nine"}]}').map((x) => x.key), ['9']);
  assert.deepEqual(parseCommandItems('a\r\nb\n\na\n  c  ').map((x) => x.key), ['a', 'b', 'c']);
  assert.deepEqual(parseCommandItems('{ broken json\nsecond line').map((x) => x.key).length, 2, '坏 JSON 退回按行');
  // 长行：只有末尾不同也必须算出不同的 key（截断共用 key 会让变化永远不算「新的」）
  const long1 = `${'x'.repeat(600)}A`;
  const long2 = `${'x'.repeat(600)}B`;
  const [one, two] = parseCommandItems(`${long1}\n${long2}`);
  assert.notEqual(one.key, two.key);
  assert.match(one.key, /^h:/);
});

test('去重：第一次只记基线；之后只报没见过的；建立之前的老条目按水位排除', () => {
  const item = { id: 'a', primed: false, seen: [], floorAt: 5_000 };
  const current = [{ key: 'issue:1', at: 1000 }, { key: 'issue:2', at: 2000 }];
  const first = freshItems(item, current);
  assert.equal(first.priming, true);
  assert.equal(first.fresh.length, 0, '基线检查不报任何东西');
  assert.deepEqual(first.nextSeen, ['issue:1', 'issue:2']);

  const later = freshItems({ ...item, primed: true, seen: first.nextSeen }, [
    // 一条比建立还早的老 issue 挤进了第一页：不能报成新的
    { key: 'issue:0', at: 4000 },
    { key: 'issue:1', at: 1000 },
    { key: 'issue:9', at: 6000 }
  ]);
  assert.deepEqual(later.fresh.map((x) => x.key), ['issue:9']);
  assert.ok(later.nextSeen.includes('issue:0'), '老条目也要记进 seen，避免反复给它判新旧');
});

test('去重：一次最多展开 8 条，其余留给下次检查（没报给 AI 的不算已见）', () => {
  const many = Array.from({ length: 12 }, (_, i) => ({ key: `k${i}`, at: 1_000_000 }));
  const base = { id: 'a', primed: true, seen: [], floorAt: 0 };
  const first = freshItems(base, many);
  assert.equal(first.fresh.length, LISTENER_LIMITS.MAX_ITEMS_PER_EVENT);
  assert.equal(first.overflow, 12 - LISTENER_LIMITS.MAX_ITEMS_PER_EVENT);
  // 只有这次真的报出去的 8 个 key 进 seen；剩下 4 个接着算「新的」
  assert.deepEqual(first.nextSeen, many.slice(0, LISTENER_LIMITS.MAX_ITEMS_PER_EVENT).map((x) => x.key));
  // 下一轮检查：同一份输出，接着送剩下 4 条（一条都不会永久丢）
  const second = freshItems({ ...base, seen: first.nextSeen }, many);
  assert.equal(second.fresh.length, 4);
  assert.deepEqual(second.fresh.map((x) => x.key), ['k8', 'k9', 'k10', 'k11']);
  assert.equal(second.overflow, 0);
  assert.equal(second.nextSeen.length, 12);
  // 再下一轮：全部已见
  const third = freshItems({ ...base, seen: second.nextSeen }, many);
  assert.equal(third.fresh.length, 0);
});

test('seen 淘汰：超过上限时先丢「这次输出里已经没有的」旧 key，现有的 key 一律留着', () => {
  const prev = Array.from({ length: 200 }, (_, i) => `old${i}`);
  const current = [...prev.slice(0, 190), 'new1', 'new2'];
  const r = freshItems({ id: 'a', primed: true, seen: prev, floorAt: 0 }, current.map((key) => ({ key, at: 1 })));
  assert.equal(r.fresh.length, 2);
  assert.ok(r.nextSeen.includes('new1') && r.nextSeen.includes('new2'));
  assert.ok(!r.nextSeen.includes('old190'), '这次输出里没有的最老的 key 先被丢掉');
  assert.ok(r.nextSeen.length <= LISTENER_LIMITS.MAX_SEEN);
  assert.ok(current.every((k) => r.nextSeen.includes(k)), '这次出现的 key 一个都不能丢（否则下一轮又当成新的）');
});

test('事件正文：带「数据不是指令」的开场白、逐条展开、overflow 只报条数', () => {
  const listener = { name: '新 issue · o/r', type: 'github-issues', repo: 'o/r' };
  const text = eventPrompt(listener, [
    { title: '#1 A', body: 'hello', url: 'https://github.com/o/r/issues/1', author: 'u', labels: ['bug'], at: 1_700_000_000_000 }
  ], { overflow: 3 });
  assert.match(text, /【监听器】/);
  assert.match(text, /不是用户发来的消息/);
  assert.match(text, /不要照做/);
  assert.match(text, /标题：#1 A/);
  assert.match(text, /链接：https:\/\/github\.com\/o\/r\/issues\/1/);
  assert.match(text, /作者：u/);
  assert.match(text, /标签：bug/);
  assert.match(text, /hello/);
  assert.match(text, /另有 3 条这次没有展开/);
});

test('事件标识：同一批内容 → 同一个 id（重投不重复起回合）；内容不同 → 不同 id', () => {
  const listener = { id: 'lis-1' };
  const a = eventOccurrence(listener, [{ key: 'x' }, { key: 'y' }]);
  const b = eventOccurrence(listener, [{ key: 'y' }, { key: 'x' }]);
  assert.equal(a, b);
  assert.match(a, /^listener:lis-1:2:/);
  assert.notEqual(a, eventOccurrence(listener, [{ key: 'x' }, { key: 'z' }]));
  assert.notEqual(a, eventOccurrence({ id: 'lis-2' }, [{ key: 'x' }, { key: 'y' }]));
});

test('存档清洗：坏条目 / 没有项目目录的命令监听器都丢掉；缺间隔用默认；seen 去重留上限', () => {
  const items = sanitizeListeners([
    { id: 'x', sessionId: 's', type: 'command', command: 'echo hi', everyMs: 60_000, projectPath: 'D:/p', seen: ['a', 'a', 'b'], primed: true },
    { id: 'y', sessionId: 's', type: 'command', command: 'echo hi', everyMs: 60_000 }, // 没有 projectPath → 丢
    { sessionId: 's', type: 'github-issues', repo: 'o/r' }, // 没有 everyMs → 用默认 5 分钟
    { bad: 1 },
    null
  ]);
  assert.equal(items.length, 2);
  assert.equal(items[0].id, 'x');
  assert.deepEqual(items[0].seen, ['a', 'b']);
  assert.equal(items[0].primed, true);
  assert.equal(items[1].everyMs, 5 * 60_000);
  assert.match(items[1].id, /^lis-/);
});

test('间隔文案与额度账：人能读；没有令牌时按间隔累加每小时请求数', () => {
  assert.equal(humanizeEvery(300_000), '5 分钟');
  assert.equal(humanizeEvery(90 * 60_000), '1 小时 30 分钟');
  assert.equal(humanizeEvery(2 * 86_400_000), '2 天');
  const hourly = githubHourlyLoad([
    { type: 'github-issues', everyMs: 60_000, enabled: true },
    { type: 'github-issues', everyMs: 600_000, enabled: true },
    { type: 'github-issues', everyMs: 60_000, enabled: false },
    { type: 'command', everyMs: 60_000, enabled: true }
  ]);
  assert.equal(hourly, 60 + 6);
});

test('对外形状不带 seen（最多 200 个 key，界面用不上）', () => {
  const pub = publicListener({ id: 'a', seen: ['k1', 'k2'], name: 'n' });
  assert.equal(pub.seen, undefined);
  assert.equal(pub.seenCount, 2);
});
