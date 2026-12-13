// 0.38.0：多文件批量编辑（edits[]）与 applyEditsToText 纯函数。
//
// 动因（真机数据，D:\fcloud-fc 会话）：
//   161 个模型往返 / 171 次工具调用 —— 几乎每个工具占一个往返。
//   其中 22 次 edit_file 各占一个往返（edit_file 不在并行集合，且一次只能改一处），
//   模型为了少跑往返，改用 `node -e` + readFileSync/writeFileSync 一次改多处（66 次），
//   绕过了写前快照 / diff / 证据账本。
// 修法：让「一次改多处」回到工具链里，且比 node -e 更安全（全量校验 + 每文件快照 + diff）。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import os from 'node:os';
import { mkdtemp, rm, writeFile, readFile, mkdir } from 'node:fs/promises';
import { applyEditsToText, editFileTool } from '../src/fs-tools.mjs';

async function tmp(t) {
  const d = await mkdtemp(path.join(os.tmpdir(), 'fc-batch-'));
  t.after(() => rm(d, { recursive: true, force: true }));
  return d;
}

/* ---------- applyEditsToText：纯函数语义 ---------- */

test('applyEditsToText：顺序应用多处，全部成功', () => {
  const src = 'a = 1;\nb = 2;\nc = 3;\n';
  const r = applyEditsToText(src, [
    { old_string: 'a = 1;', new_string: 'a = 10;' },
    { old_string: 'c = 3;', new_string: 'c = 30;' }
  ]);
  assert.equal(r.ok, true);
  assert.equal(r.applied, 2);
  assert.equal(r.text, 'a = 10;\nb = 2;\nc = 30;\n');
});

test('applyEditsToText：任一处失败则整体不改（不留半成品）', () => {
  const src = 'a = 1;\nb = 2;\n';
  const r = applyEditsToText(src, [
    { old_string: 'a = 1;', new_string: 'a = 10;' },
    { old_string: '不存在这行;', new_string: 'x' }
  ]);
  assert.equal(r.ok, false);
  assert.match(r.error, /第 2 处/);
  assert.equal(r.index, 1, '要告诉调用方是第几处失败');
});

test('applyEditsToText：默认要求唯一，replace_all 才全替换', () => {
  const src = 'x\nx\nx\n';
  const bad = applyEditsToText(src, [{ old_string: 'x', new_string: 'y' }]);
  assert.equal(bad.ok, false);
  assert.equal(bad.count, 3);
  const ok = applyEditsToText(src, [{ old_string: 'x', new_string: 'y', replace_all: true }]);
  assert.equal(ok.ok, true);
  assert.equal(ok.text, 'y\ny\ny\n');
});

test('applyEditsToText：CRLF 文件在模型给 \\n 时自动适配', () => {
  const src = 'line1\r\nline2\r\n';
  const r = applyEditsToText(src, [{ old_string: 'line1\nline2', new_string: 'A\nB' }]);
  assert.equal(r.ok, true);
  assert.equal(r.text, 'A\r\nB\r\n', '写回要保持 CRLF');
});

/* ---------- editFileTool 批量模式：真文件 ---------- */

test('editFileTool(edits[])：一次改 5 个文件，每文件都有 diff 与 added/removed', async (t) => {
  const dir = await tmp(t);
  await mkdir(path.join(dir, 'src'), { recursive: true });
  const files = [];
  for (let i = 1; i <= 5; i++) {
    const p = path.join(dir, 'src', `mod${i}.js`);
    await writeFile(p, `import { Logger as Log } from './log.js';\nLog.info('mod${i}');\n`);
    files.push(p);
  }
  const r = await editFileTool({
    edits: files.map((p) => ({ path: p, old_string: 'Log.info(', new_string: 'Log.notice(' }))
  });
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.equal(r.mode, 'batch');
  assert.equal(r.filesChanged, 5, '5 个文件都要改到');
  assert.equal(r.editsApplied, 5);
  assert.equal(r.added, 5);
  assert.equal(r.removed, 5);
  for (const p of files) {
    const s = await readFile(p, 'utf8');
    assert.ok(s.includes('Log.notice('), `${path.basename(p)} 应改成 notice`);
    assert.ok(!s.includes('Log.info('), `${path.basename(p)} 不该残留 info`);
  }
  // 每个文件都该有快照 id，可回滚
  assert.ok(r.files.every((f) => f.snapshotId), '每个文件都要有写前快照');
});

test('editFileTool(edits[])：同一文件多处，合并成一次写', async (t) => {
  const dir = await tmp(t);
  const p = path.join(dir, 'theme.js');
  await writeFile(p, "primary: '#111',\nsecondary: '#222',\naccent: '#333',\n");
  const r = await editFileTool({
    edits: [
      { path: p, old_string: "'#111'", new_string: "'#0a2540'" },
      { path: p, old_string: "'#222'", new_string: "'#1e3a5f'" },
      { path: p, old_string: "'#333'", new_string: "'#2d5a8a'" }
    ]
  });
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.equal(r.filesChanged, 1, '同一文件只算一次写');
  assert.equal(r.editsApplied, 3);
  const s = await readFile(p, 'utf8');
  assert.ok(s.includes('#0a2540') && s.includes('#1e3a5f') && s.includes('#2d5a8a'));
});

test('editFileTool(edits[])：有一处失败则一个文件都不改（原子性）', async (t) => {
  const dir = await tmp(t);
  const a = path.join(dir, 'a.js');
  const b = path.join(dir, 'b.js');
  await writeFile(a, 'AAA\n');
  await writeFile(b, 'BBB\n');
  const r = await editFileTool({
    edits: [
      { path: a, old_string: 'AAA', new_string: 'ZZZ' },
      { path: b, old_string: '找不到', new_string: 'ZZZ' }
    ]
  });
  assert.equal(r.ok, undefined);
  assert.match(r.error, /找不到|未找到/);
  assert.equal(r.index, 1, '要指出第 2 处失败');
  assert.equal(await readFile(a, 'utf8'), 'AAA\n', '校验失败时前面的文件也不能被改');
  assert.equal(await readFile(b, 'utf8'), 'BBB\n');
});

test('editFileTool(edits[])：文件不存在时整体失败，不自动新建', async (t) => {
  const dir = await tmp(t);
  const okFile = path.join(dir, 'ok.js');
  await writeFile(okFile, 'X\n');
  const r = await editFileTool({
    edits: [
      { path: okFile, old_string: 'X', new_string: 'Y' },
      { path: path.join(dir, 'missing.js'), old_string: 'A', new_string: 'B' }
    ]
  });
  assert.match(r.error, /读取失败/);
  assert.equal(await readFile(okFile, 'utf8'), 'X\n', '前面的文件不能被改');
});

/* ---------- 向后兼容：单处编辑照旧 ---------- */

test('editFileTool 单处模式不受影响（path + old_string + new_string）', async (t) => {
  const dir = await tmp(t);
  const p = path.join(dir, 'one.js');
  await writeFile(p, 'const a = 1;\n');
  const r = await editFileTool({ path: p, old_string: 'a = 1', new_string: 'a = 2' });
  assert.equal(r.error, undefined, r.error);
  assert.equal(r.added, 1);
  assert.equal(await readFile(p, 'utf8'), 'const a = 2;\n');
});

test('editFileTool 既不传 path 也不传 edits 时给出可操作错误', async () => {
  const r = await editFileTool({});
  assert.match(r.error, /path 必填.*edits/);
});
