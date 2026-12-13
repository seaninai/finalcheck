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

/**
 * 0.38.0：把一组 {old_string,new_string,replace_all} 应用到一段文本上（纯函数，可单测）。
 * 语义：按顺序依次应用；每处仍要求「唯一」除非 replace_all；任一处失败 → 整体失败、不改任何东西。
 * @returns {{ok:true, text:string, applied:number} | {ok:false, error:string, index:number, count?:number}}
 */
export function applyEditsToText(source, edits = []) {
  let text = String(source ?? '');
  if (!Array.isArray(edits) || !edits.length) return { ok: false, error: 'edits 不能为空', index: -1 };
  for (let i = 0; i < edits.length; i++) {
    let { old_string: oldS, new_string: newS, replace_all: all } = edits[i] || {};
    if (typeof oldS !== 'string' || oldS === '') return { ok: false, error: `第 ${i + 1} 处：old_string 必填且不能为空`, index: i };
    if (typeof newS !== 'string') return { ok: false, error: `第 ${i + 1} 处：new_string 必填（可以是空字符串）`, index: i };
    if (oldS === newS) return { ok: false, error: `第 ${i + 1} 处：old_string 与 new_string 相同，没有改动`, index: i };
    // CRLF：与单处编辑同一套兼容（文件是 CRLF 且原样匹配不到时，把两边换行都换成 CRLF 再试）
    if (text.includes('\r\n') && !oldS.includes('\r') && countOccurrences(text, oldS) === 0) {
      oldS = oldS.replace(/\n/g, '\r\n');
      newS = newS.replace(/\r?\n/g, '\r\n');
    }
    const count = countOccurrences(text, oldS);
    if (count === 0) return { ok: false, error: `第 ${i + 1} 处：未找到 old_string（必须与文件内容完全一致，含缩进/换行）`, index: i };
    if (count > 1 && all !== true) {
      return { ok: false, error: `第 ${i + 1} 处：old_string 出现 ${count} 次，必须唯一；确认全替换时这一处加 replace_all:true`, index: i, count };
    }
    const idx = text.indexOf(oldS);
    text = all === true ? text.split(oldS).join(newS) : text.slice(0, idx) + newS + text.slice(idx + oldS.length);
  }
  return { ok: true, text, applied: edits.length };
}

export async function editFileTool({ path: p, old_string, new_string, replace_all = false, edits = null, paths = null } = {}) {
  // 0.38.0 批量模式：edits:[{path, old_string, new_string, replace_all}] —— 一次调用改多个文件。
  // 动因（真机数据）：D:\fcloud-fc 会话里 161 个模型往返 / 171 次工具，22 次 edit_file 各占一个往返；
  // 模型为了少跑往返，改用 `node -e` + readFileSync/writeFileSync 一次改多处，绕过了快照/diff/证据账本。
  // 批量模式让「一次改多处」留在工具链里：全部校验通过才写盘，每文件一次快照 + 一次 diff。
  if (Array.isArray(edits) && edits.length) return editFilesBatch(edits);
  if (Array.isArray(paths) && paths.length) return editFilesBatch(paths);
  if (!p || typeof p !== 'string') return { error: 'path 必填（或用 edits:[{path,old_string,new_string}] 一次改多个文件）' };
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

/**
 * 0.38.0：批量编辑多个文件（一次工具调用）。
 * 语义：**全部校验通过才写盘**——先把每个文件读到内存、算出 after 文本，任一失败则整体放弃
 * （返回 error + 失败位置），不留半成品。写入阶段按文件分组（同一文件的多个 edits 合并成一次写）。
 * @param {Array<{path:string, old_string:string, new_string:string, replace_all?:boolean}>} edits
 */
async function editFilesBatch(edits) {
  const list = (Array.isArray(edits) ? edits : []).filter((e) => e && typeof e === 'object');
  if (!list.length) return { error: 'edits 不能为空' };
  if (list.length > 200) return { error: `一次最多改 200 处（收到 ${list.length}）` };
  // 按文件分组，保持首次出现顺序
  const byFile = new Map();
  for (let i = 0; i < list.length; i++) {
    const e = list[i];
    if (typeof e.path !== 'string' || !e.path.trim()) return { error: `第 ${i + 1} 处缺少 path`, index: i };
    const abs = path.resolve(e.path);
    if (!byFile.has(abs)) byFile.set(abs, []);
    byFile.get(abs).push({ ...e, __i: i });
  }
  const planned = [];
  // ① 全部先算出来，任一失败即整体放弃（不留半成品）
  for (const [abs, group] of byFile) {
    let before;
    try {
      before = await readText(abs);
    } catch (err) {
      return { error: `读取失败（${path.basename(abs)}）：${err.message}`, path: abs, index: group[0].__i };
    }
    const r = applyEditsToText(before, group.map((g) => ({ old_string: g.old_string, new_string: g.new_string, replace_all: g.replace_all })));
    if (!r.ok) {
      const gi = typeof r.index === 'number' && r.index >= 0 ? group[r.index].__i : group[0].__i;
      return { error: `${path.basename(abs)} ${r.error}`, path: abs, index: gi };
    }
    planned.push({ abs, before, after: r.text, count: group.length });
  }
  // ② 写入（每文件一次快照 + 一次 diff）
  const files = [];
  for (const item of planned) {
    let snapshotId = null;
    try {
      const snap = await snapshotBeforeWrite(item.abs);
      if (snap && snap.snapId) snapshotId = snap.snapId;
    } catch { /* 快照失败不阻断（回滚尽力而为） */ }
    try {
      await atomicWrite(item.abs, item.after);
    } catch (e) {
      return {
        error: `写入失败（${path.basename(item.abs)}）：${e.message}；已写入的文件：${files.map((f) => f.file).join('、') || '无'}`,
        path: item.abs, files
      };
    }
    const d = computeDiff(item.before, item.after);
    files.push({
      file: path.basename(item.abs), path: item.abs, edits: item.count,
      added: d.added, removed: d.removed, diff: d.lines, diffTruncated: d.truncated,
      totalLines: toLines(item.after).length,
      ...(snapshotId ? { snapshotId } : {})
    });
  }
  const added = files.reduce((a, f) => a + f.added, 0);
  const removed = files.reduce((a, f) => a + f.removed, 0);
  return {
    ok: true, mode: 'batch',
    filesChanged: files.length, editsApplied: list.length,
    added, removed,
    files,
    note: `一次改了 ${files.length} 个文件 / ${list.length} 处；每个文件都有 diff 与写前快照`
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
