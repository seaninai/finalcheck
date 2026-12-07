// 0.37.0 监听器：来源层（listener-sources.mjs）。全部用假 fetch / 假执行器，不联网、不跑真命令。
//
// 锁住的是「失败要分对类」和「命令监听器的护栏与环境」：
//   永久失败（404/401/403）→ 调度器会停用；临时失败（网络、超时、5xx、退出码）→ 退避；
//   额度用完 → 等重置。分错类的后果是「电脑离线十几分钟，监听器全停了」或「点坏一次就永远不查」。
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

import {
  checkGithubIssues, checkCommand, checkListener, githubTokenFromEnv, __resetAnonWindowForTest
} from '../desktop/src/main/listener-sources.mjs';

const headers = (map = {}) => ({ get: (k) => (Object.prototype.hasOwnProperty.call(map, k) ? map[k] : null) });

test('GitHub 200：返回条目；PR 被滤掉、标签按任意一个匹配', async () => {
  const fetchImpl = async () => ({
    status: 200,
    headers: headers(),
    json: async () => [
      { number: 2, title: 'B', labels: [{ name: 'Bug' }] },
      { number: 1, title: 'PR', pull_request: {} }
    ]
  });
  const r = await checkGithubIssues({ repo: 'o/r', labels: ['bug'] }, { fetchImpl, token: 'tok' });
  assert.equal(r.ok, true);
  assert.deepEqual(r.items.map((x) => x.key), ['issue:2']);
});

test('GitHub 永久失败：404 / 401 / 403（非额度）都是 fatal，一次就该停用', async () => {
  const mk = (status) => async () => ({ status, headers: headers(), json: async () => ({}) });
  const notFound = await checkGithubIssues({ repo: 'o/r' }, { fetchImpl: mk(404), token: 't' });
  assert.equal(notFound.fatal, true);
  assert.match(notFound.error, /仓库不存在|没有权限/);
  const unauthorized = await checkGithubIssues({ repo: 'o/r' }, { fetchImpl: mk(401), token: 't' });
  assert.equal(unauthorized.fatal, true);
  assert.match(unauthorized.error, /GITHUB_TOKEN/);
  const forbidden = await checkGithubIssues({ repo: 'o/r' }, { fetchImpl: mk(403), token: 't' });
  assert.equal(forbidden.fatal, true);
  assert.equal(forbidden.rateLimited, undefined);
});

test('GitHub 额度：remaining=0 等到重置时刻；retry-after（二级限流）也按额度处理', async () => {
  const reset = Math.floor(Date.now() / 1000) + 120;
  const primary = await checkGithubIssues({ repo: 'o/r' }, {
    fetchImpl: async () => ({ status: 403, headers: headers({ 'x-ratelimit-remaining': '0', 'x-ratelimit-reset': String(reset) }), json: async () => ({}) }),
    token: 't'
  });
  assert.equal(primary.rateLimited, true);
  assert.ok(primary.retryAtMs >= reset * 1000, '等到额度重置（多留 5 秒余量）');
  const secondary = await checkGithubIssues({ repo: 'o/r' }, {
    fetchImpl: async () => ({ status: 429, headers: headers({ 'retry-after': '90' }), json: async () => ({}) }),
    token: 't'
  });
  assert.equal(secondary.rateLimited, true);
  assert.ok(secondary.retryAtMs >= Date.now() + 85_000);
  // 没见过头的 429 也不能当永久失败（一次限流就把监听器停掉太狠），按额度退避
  const bare429 = await checkGithubIssues({ repo: 'o/r' }, { fetchImpl: async () => ({ status: 429, headers: headers(), json: async () => ({}) }), token: 't' });
  assert.equal(bare429.rateLimited, true);
  assert.equal(bare429.fatal, undefined);
  assert.ok(bare429.retryAtMs >= Date.now() + 4 * 60_000);
});

test('只读模式：命令监听器在分派层就跳过（不跑命令、不算失败）', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'fc-lis-ro-'));
  try {
    let ran = 0;
    const r = await checkListener(
      { type: 'command', projectPath: dir, command: 'echo hi' },
      { policyMode: async () => 'readonly', run: async () => { ran += 1; return { code: 0, stdout: '' }; } }
    );
    assert.equal(r.ok, true);
    assert.equal(r.skipped, true);
    assert.match(r.reason, /只读模式/);
    assert.equal(ran, 0, '只读模式下不能真的执行命令');
    // 切回可写模式：照常执行
    const back = await checkListener(
      { type: 'command', projectPath: dir, command: 'echo hi' },
      { policyMode: async () => 'workspace', run: async () => { ran += 1; return { code: 0, stdout: 'x' }; } }
    );
    assert.equal(back.ok, true);
    assert.equal(ran, 1);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('GitHub 临时失败：5xx / 网络错误 / 超时都是 transient（退避，不停用）', async () => {
  const server = await checkGithubIssues({ repo: 'o/r' }, { fetchImpl: async () => ({ status: 502, headers: headers(), json: async () => ({}) }), token: 't' });
  assert.equal(server.transient, true);
  const offline = await checkGithubIssues({ repo: 'o/r' }, { fetchImpl: async () => { throw new Error('getaddrinfo ENOTFOUND api.github.com'); }, token: 't' });
  assert.equal(offline.transient, true);
  assert.match(offline.error, /连不上 GitHub/);
  const timeout = await checkGithubIssues({ repo: 'o/r' }, { fetchImpl: async () => { const e = new Error('aborted'); e.name = 'AbortError'; throw e; }, token: 't' });
  assert.equal(timeout.transient, true);
  assert.match(timeout.error, /没有响应/);
});

test('GitHub 令牌：只放在请求头里，不出现在任何错误文本里；没有令牌时不发 Authorization', async () => {
  const seen = [];
  const fetchImpl = async (_url, init) => { seen.push(init?.headers?.Authorization ?? null); return { status: 200, headers: headers(), json: async () => [] }; };
  await checkGithubIssues({ repo: 'o/r' }, { fetchImpl, token: 'ghp_secret' });
  assert.equal(seen[0], 'Bearer ghp_secret');
  const bad = await checkGithubIssues({ repo: 'o/r' }, { fetchImpl: async () => ({ status: 401, headers: headers(), json: async () => ({}) }), token: 'ghp_secret' });
  assert.equal(String(bad.error).includes('ghp_secret'), false, '错误里不能带令牌');
  __resetAnonWindowForTest();
  const anon = await checkGithubIssues({ repo: 'o/r' }, { fetchImpl });
  assert.equal(anon.ok, true);
  assert.equal(seen.at(-1), null, '没有令牌就不发 Authorization');
});

test('没有令牌时的滑动窗口：每小时最多 50 次，第 51 次直接等重置不再发请求', async () => {
  __resetAnonWindowForTest();
  let requests = 0;
  const fetchImpl = async () => { requests += 1; return { status: 200, headers: headers(), json: async () => [] }; };
  for (let i = 0; i < 50; i += 1) await checkGithubIssues({ repo: 'o/r' }, { fetchImpl });
  assert.equal(requests, 50);
  const blocked = await checkGithubIssues({ repo: 'o/r' }, { fetchImpl });
  assert.equal(blocked.rateLimited, true);
  assert.equal(requests, 50, '第 51 次不真的发请求');
  assert.match(blocked.error, /每小时最多查 50 次/);
  __resetAnonWindowForTest();
});

test('令牌来自环境变量：GITHUB_TOKEN 优先，其次 GH_TOKEN，都去空白', () => {
  assert.equal(githubTokenFromEnv({ GITHUB_TOKEN: ' a ', GH_TOKEN: 'b' }), 'a');
  assert.equal(githubTokenFromEnv({ GH_TOKEN: 'b' }), 'b');
  assert.equal(githubTokenFromEnv({}), '');
});

test('命令：没有项目目录 / 目录不存在 → 不执行', async () => {
  const noDir = await checkCommand({ projectPath: null, command: 'echo 1' }, { run: async () => { throw new Error('不该执行'); } });
  assert.equal(noDir.fatal, true);
  assert.match(noDir.error, /项目目录/);
  const gone = await checkCommand({ projectPath: path.join(tmpdir(), 'definitely-not-a-fc-dir'), command: 'echo 1' }, { run: async () => { throw new Error('不该执行'); } });
  assert.equal(gone.transient, true);
  assert.match(gone.error, /不存在/);
});

test('命令：每次执行前过护栏；被拦下是 fatal（引用的脚本在创建后被改写也算）', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'fc-lis-src-'));
  try {
    let guardCalls = 0;
    let ran = 0;
    const blocked = await checkCommand(
      { projectPath: dir, command: 'powershell -File x.ps1' },
      { guard: async () => { guardCalls += 1; return '命令不再允许执行：模拟键鼠'; }, run: async () => { ran += 1; return { code: 0, stdout: 'x' }; } }
    );
    assert.equal(blocked.fatal, true);
    assert.match(blocked.error, /不再允许执行/);
    assert.equal(ran, 0, '被护栏拦下就不执行');
    assert.equal(guardCalls, 1);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('命令：退出码 / 超时 / blocked 的分类与正常输出', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'fc-lis-src-'));
  try {
    const clean = async (r) => ({ code: 0, stdout: r, stderr: '' });
    const ok = await checkCommand({ projectPath: dir, command: 'echo a' }, { guard: async () => '', run: async () => clean('a\nb\n') });
    assert.equal(ok.ok, true);
    assert.deepEqual(ok.items.map((x) => x.key), ['a', 'b']);
    const failed = await checkCommand({ projectPath: dir, command: 'false' }, { guard: async () => '', run: async () => ({ code: 3, stdout: '', stderr: 'boom' }) });
    assert.equal(failed.transient, true);
    assert.match(failed.error, /退出码 3/);
    const timedOut = await checkCommand({ projectPath: dir, command: 'sleep 99' }, { guard: async () => '', run: async () => ({ code: 124, stdout: '', stderr: '' }) });
    assert.equal(timedOut.transient, true);
    const blockedRun = await checkCommand({ projectPath: dir, command: 'rm -rf /' }, { guard: async () => '', run: async () => ({ blocked: true }) });
    assert.equal(blockedRun.fatal, true);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('命令：子进程默认只拿脱敏后的环境变量（不像 run_command 那样继承完整环境）', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'fc-lis-env-'));
  const saved = { ...process.env };
  process.env.GITHUB_TOKEN = 'ghp_in_env';
  process.env.MY_SECRET_KEY = 'sk_live_xxx';
  process.env.FC_PLAIN_VALUE = 'ok';
  try {
    let received = null;
    await checkCommand({ projectPath: dir, command: 'echo' }, {
      guard: async () => '',
      run: async (_cmd, opts) => { received = opts.env; return { code: 0, stdout: '' }; }
    });
    assert.equal(received.GITHUB_TOKEN, undefined);
    assert.equal(received.MY_SECRET_KEY, undefined);
    assert.equal(received.FC_PLAIN_VALUE, 'ok', '普通变量要保留（脚本可能要用）');
  } finally {
    process.env.GITHUB_TOKEN = saved.GITHUB_TOKEN;
    process.env.MY_SECRET_KEY = saved.MY_SECRET_KEY;
    process.env.FC_PLAIN_VALUE = saved.FC_PLAIN_VALUE;
    for (const k of ['GITHUB_TOKEN', 'MY_SECRET_KEY', 'FC_PLAIN_VALUE']) if (saved[k] === undefined) delete process.env[k];
    rmSync(dir, { recursive: true, force: true });
  }
});

test('分派：不认识的类型 → fatal；github / command 走对应实现', async () => {
  const weird = await checkListener({ type: 'nope' });
  assert.equal(weird.fatal, true);
  const gh = await checkListener({ type: 'github-issues', repo: 'o/r' }, { token: 't', fetchImpl: async () => ({ status: 200, headers: headers(), json: async () => [] }) });
  assert.equal(gh.ok, true);
});
