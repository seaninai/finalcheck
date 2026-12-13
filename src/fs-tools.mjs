// 文件工具（对齐 dsh 的 read / edit / write）：给 Agent 修代码用。
// 安全边界：本模块本身不做目录白名单（桌面端由 permissions 审批；MCP 由 server.mjs 的 --root 路径监狱在调用前校验）。
// 护栏：只改文本、单文件 ≤2MB、edit 的 old_string 必须唯一、原子写、diff 只回传摘要。
import { readFile, rename, stat, unlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { snapshotBeforeWrite } from './repair-loop.mjs';

const MAX_BYTES = 2 * 1024 * 1024;
const MAX_READ_LIMIT = 40000;
const DIFF_MAX_LINES = 200;

const toLines = (text) => (text === '' ? [] : text.replace(/\n$/, '').split('\n'));

const normLimit = (n, def) => {
  const v = Number(n);
  return Number.isFinite(v) ? Math.min(Math.max(Math.trunc(v), 1000), MAX_READ_LIMIT) : def;
};

async function readText(abs) {
  const st = await stat(abs);
  if (!st.isFile()) throw new Error('不是文件');
  if (st.size > MAX_BYTES) throw new Error(`文件过大（${st.size} 字节，上限 2MB）`);
  const text = await readFile(abs, 'utf8');
  if (text.includes('\0')) throw new Error('二进制文件不支持');
  return text;
}

async function atomicWrite(abs, text) {
  const dir = path.dirname(abs);
  const tmp = path.join(dir, `.${path.basename(abs)}.finalcheck-${randomUUID().slice(0, 8)}.tmp`);
  try {
    await writeFile(tmp, text, 'utf8');
    await rename(tmp, abs);
  } catch (e) {
    await unlink(tmp).catch(() => {});
    throw e;
  }
}

// 行级 diff：公共前后缀 + 中间替换；只回传改动附近 2 行上下文，最多 200 行
export function computeDiff(before, after) {
  const a = toLines(before);
  const b = toLines(after);
  let start = 0;
  while (start < a.length && start < b.length && a[start] === b[start]) start++;
  let endA = a.length - 1;
  let endB = b.length - 1;
  while (endA >= start && endB >= start && a[endA] === b[endB]) { endA--; endB--; }
  const removed = a.slice(start, endA + 1);
  const added = b.slice(start, endB + 1);
  if (!removed.length && !added.length) return { added: 0, removed: 0, lines: [], truncated: false };
  const lines = [
    ...a.slice(Math.max(0, start - 2), start).map((text) => ({ type: 'ctx', text })),
    ...removed.map((text) => ({ type: 'del', text })),
    ...added.map((text) => ({ type: 'add', text })),
    ...a.slice(endA + 1, Math.min(a.length, endA + 3)).map((text) => ({ type: 'ctx', text }))
  ];
  const truncated = lines.length > DIFF_MAX_LINES;
  return {
    added: added.length,
    removed: removed.length,
    lines: truncated ? lines.slice(0, DIFF_MAX_LINES) : lines,
    truncated
  };
}

const countOccurrences = (text, needle) => {
  let count = 0;
  let i = 0;
  for (;;) {
    i = text.indexOf(needle, i);
    if (i === -1) return count;
    count++;
    i += Math.max(1, needle.length);
  }
};

export async function readFileTool({ path: p, offset = 0, limit = 20000 } = {}) {
  if (!p || typeof p !== 'string') return { error: 'path 必填' };
  const abs = path.resolve(p);
  try {
    const text = await readText(abs);
    const total = text.length;
    let off = Number.isFinite(Number(offset)) ? Math.max(0, Math.trunc(Number(offset))) : 0;
    if (off > total) off = total;
    const lim = normLimit(limit, 20000);
    const content = text.slice(off, off + lim);
    const nextOffset = off + content.length < total ? off + content.length : null;
    return {
      file: path.basename(abs),
      path: abs,
      totalChars: total,
      totalLines: toLines(text).length,
      offset: off,
      content,
      nextOffset,
      truncated: nextOffset != null
    };
  } catch (e) {
    return { error: `读取失败：${e.message}`, path: abs };
  }
}

export async function editFileTool({ path: p, old_string, new_string, replace_all = false } = {}) {
  if (!p || typeof p !== 'string') return { error: 'path 必填' };
  if (typeof old_string !== 'string' || old_string === '') return { error: 'old_string 必填且不能为空' };
  if (typeof new_string !== 'string') return { error: 'new_string 必填（可以是空字符串）' };
  if (old_string === new_string) return { error: 'old_string 与 new_string 相同，没有改动' };
  const abs = path.resolve(p);
  let before;
  try {
    before = await readText(abs);
  } catch (e) {
    return { error: `读取失败：${e.message}`, path: abs };
  }
  // CRLF 文件：模型给的 old_string/new_string 几乎总是 \n 换行，原样匹配必然「未找到」
  // （2026-11-17 桌面端实测：Windows 检出的 Python 项目连续两次 edit_file 失败）。
  // 文件是 CRLF 且原样匹配不到时，把两边都换成 CRLF 再匹配，写回也保持 CRLF。
  if (before.includes('\r\n') && !old_string.includes('\r') && countOccurrences(before, old_string) === 0) {
    old_string = old_string.replace(/\n/g, '\r\n');
    new_string = new_string.replace(/\r?\n/g, '\r\n');
  }
  const count = countOccurrences(before, old_string);
  if (count === 0) return { error: '未找到 old_string：必须与文件内容完全一致（含缩进/换行）', path: abs };
  // 0.37.7：replace_all=true 时允许一次改多处（真实需求：AI 要把 window.__MOCKS. 全部改成 MOCKS.，
  // 以前 edit_file 只认唯一匹配、又没有别的批量工具，它只能去跑 `sed -i`，结果被 shell 改道拦死）。
  // 默认仍是「必须唯一」——误改多处的风险比省一次调用更重要。
  if (count > 1 && replace_all !== true) {
    return { error: `old_string 在文件中出现 ${count} 次，必须唯一；确认要全部替换时传 replace_all:true`, path: abs, count };
  }
  const idx = before.indexOf(old_string);
  const after = replace_all === true
    ? before.split(old_string).join(new_string)
    : before.slice(0, idx) + new_string + before.slice(idx + old_string.length);
  // 修复回路（③）：写盘前自动快照——失败可用 repair_rollback 回滚到本次改动前
  let snapshotId = null;
  try {
    const snap = await snapshotBeforeWrite(abs);
    if (snap && snap.snapId) snapshotId = snap.snapId;
  } catch { /* 快照失败不阻断编辑（回滚能力尽力而为） */ }
  try {
    await atomicWrite(abs, after);
  } catch (e) {
    return { error: `写入失败：${e.message}`, path: abs };
  }
  const d = computeDiff(before, after);
  // 改动起始行（1 起算，按改动前的文件计）：给程序账本记「真实行号」用，不靠模型估算
  const line = before.slice(0, idx).split('\n').length;
  return {
    file: path.basename(abs),
    path: abs,
    line,
    added: d.added,
    removed: d.removed,
    diff: d.lines,
    diffTruncated: d.truncated,
    totalLines: toLines(after).length,
    ...(snapshotId ? { snapshotId, rollbackHint: '改坏了可调 repair_rollback({ path, snapshotId }) 回滚到本次改动前' } : {})
  };
}

export async function writeFileTool({ path: p, content } = {}) {
  if (!p || typeof p !== 'string') return { error: 'path 必填' };
  if (typeof content !== 'string') return { error: 'content 必填（字符串）' };
  const abs = path.resolve(p);
  let before = '';
  let created = true;
  try {
    const st = await stat(abs);
    if (!st.isFile()) return { error: '目标存在但不是文件', path: abs };
    before = await readText(abs);
    created = false;
  } catch (e) {
    if (e.code !== 'ENOENT') return { error: `读取目标失败：${e.message}`, path: abs };
    const parent = path.dirname(abs);
    try {
      const st = await stat(parent);
      if (!st.isDirectory()) return { error: '父目录不是目录', path: abs };
    } catch {
      return { error: `父目录不存在：${parent}（先创建目录再写文件）`, path: abs };
    }
  }
  // 修复回路（③）：覆盖已存在文件 → 写盘前快照旧内容（新建文件无旧内容不快照）
  let snapshotId = null;
  if (!created) {
    try {
      const snap = await snapshotBeforeWrite(abs);
      if (snap && snap.snapId) snapshotId = snap.snapId;
    } catch { /* 快照失败不阻断写入 */ }
  }
  try {
    await atomicWrite(abs, content);
  } catch (e) {
    return { error: `写入失败：${e.message}`, path: abs };
  }
  const d = computeDiff(before, content);
  return {
    file: path.basename(abs),
    path: abs,
    created,
    added: d.added,
    removed: d.removed,
    diff: d.lines,
    diffTruncated: d.truncated,
    totalLines: toLines(content).length,
    ...(snapshotId ? { snapshotId, rollbackHint: '改坏了可调 repair_rollback({ path, snapshotId }) 回滚到本次写入前' } : {}),
  };
}
