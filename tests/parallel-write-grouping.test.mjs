// 0.38.0：写文件工具的并行分组——「跨文件并行、同文件串行」。
//
// 为什么需要这条测试：把 edit_file 放进并行集合是效率收益最大的一步（真机 22 次 edit_file 各占一个往返），
// 但两个并行 edit_file 改同一文件会互相覆盖（各自 read→改→write）。所以分组必须：
//   · 不同 target → 同一批并发跑
//   · 同 target（含 edits 里覆盖同一文件）→ 后来的等前面完成
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const src = readFileSync(new URL('../desktop/src/main/agent-service.mjs', import.meta.url), 'utf8');

test('edit_file / write_file 走 parallel-write，而不是全并行也不是全串行', () => {
  assert.match(src, /if \(name === 'edit_file' \|\| name === 'write_file'\) return callTarget\(tc\) \? 'parallel-write' : 'serial'/,
    '写文件类要单独归到 parallel-write');
});

test('callTarget：单文件取 path，批量取所有 edits 的 path（排序后拼）', () => {
  // 用真实的 callTarget 行为：这里只看源码结构，避免为了测它而 import 整个 agent-service
  assert.match(src, /export function callTarget/);
  assert.match(src, /if \(Array\.isArray\(a\?\.edits\) && a\.edits\.length\) return a\.edits\.map\(\(e\) => path\.resolve\(String\(e\?\.path \|\| ''\)\)\)\.sort\(\)\.join\('\|'\)/,
    '批量模式要把所有目标文件纳入 target（否则并行改同一文件会互覆盖）');
  assert.match(src, /return a\?\.path \? path\.resolve\(String\(a\.path\)\) : null/);
});

test('分组：同 target 的后续调用必须等前一个跑完（不被 mapLimited 并发）', () => {
  assert.match(src, /const firstByTarget = new Map\(\)/);
  assert.match(src, /const later = \[\]/);
  assert.match(src, /firsts\.forEach\(\(item, k\) => \{ results\[item\.idx\] = firstResults\[k\]; \}\)/);
  assert.match(src, /for \(const item of later\) results\[item\.idx\] = await run\(item\.tc, item\.idx\)/,
    'later 必须串行 await，不能并进 mapLimited');
});

test('回归：原有的 parallel（只读工具）分组逻辑没被改坏', () => {
  assert.match(src, /if \(mode === 'parallel'\) \{/, '原 parallel 分支还在');
  assert.match(src, /const batch = await mapLimited\(toolCalls\.slice\(start, j\), limit/);
});
