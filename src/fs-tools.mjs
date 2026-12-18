// 文件工具（对齐 dsh 的 read / edit / write）：给 Agent 修代码用。
// 安全边界：本模块本身不做目录白名单（桌面端由 permissions 审批；MCP 由 server.mjs 的 --root 路径监狱在调用前校验）。
// 护栏：只改文本、单文件 ≤2MB、edit 的 old_string 必须唯一、原子写、diff 只回传摘要。
import { readFile, rename, stat, unlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { snapshotBeforeWrite } from './repair-loop.mjs';
import { safeSlice, toWellFormed } from './text-safe.mjs';

const MAX_BYTES = 2 * 1024 * 1024;
const MAX_READ_LIMIT = 40000;
const DIFF_MAX_LINES = 200;

const toLines = (text) => (text === '' ? [] : text.replace(/\n$/, '').split('\n'));

const normLimit = (n, def) => {
  const v = Number(n);
  return Number.isFinite(v) ? Math.min(Math.max(Math.trunc(v), 1000), MAX_READ_LIMIT) : def;
};

// UTF-16 解码：BE 要先换字节序（swap16 会改原 buffer，必须复制）
function decodeUtf16(buf, endian) {
  const even = buf.length % 2 === 0 ? buf.length : buf.length - 1;
  const copy = Buffer.from(buf.subarray(0, even));
  if (endian === 'be') copy.swap16();
  // UTF-16 里也可能带落单代理（截断过的日志），统一修成 well-formed 再交给上层
  return toWellFormed(copy.toString('utf16le'));
}

/**
 * 识别编码并解码。旧实现一律按 UTF-8 读：UTF-16 文件读出来是「每字符夹一个 \0」的乱码，
 * read_file 再按字符截断（切在代理对中间时就产生落单的半个字符），这种内容一进对话历史，
 * 网关整条请求就 400，而且每次重发都带着它 → 这个对话永久坏掉。
 * 规则：BOM 优先 → 无 BOM 但 NUL 的奇偶分布对得上时判 UTF-16LE/BE → 其它含 NUL 的一律当二进制拒绝
 * → 不含 NUL 但不是合法 UTF-8（GBK / Shift-JIS 等）**不报错**，按 UTF-8 解码返回并标 encoding:'unknown'，
 *   让模型自己判断（旧行为就是直接返回乱码；直接报错反而把能读的文件挡在外面）。
 * @returns {{text:string, encoding:'utf8'|'utf-16le'|'utf-16be'|'unknown', bom:boolean}}
 */
function decodeText(buf) {
  const n = buf.length;
  if (n >= 2 && buf[0] === 0xfe && buf[1] === 0xff) return { text: decodeUtf16(buf.subarray(2), 'be'), encoding: 'utf-16be', bom: true };
  if (n >= 2 && buf[0] === 0xff && buf[1] === 0xfe) return { text: decodeUtf16(buf.subarray(2), 'le'), encoding: 'utf-16le', bom: true };
  const sampled = Math.min(n, 8192);
  let nul = 0;
  let oddNul = 0;
  let evenNul = 0;
  for (let i = 0; i < sampled; i += 1) {
    if (buf[i] !== 0) continue;
    nul += 1;
    if (i % 2) oddNul += 1; else evenNul += 1;
  }
  // 无 BOM 的 UTF-16：奇偶分布是最硬的信号——LE 的 0 必在奇数位（高字节），BE 的 0 必在偶数位。
  // 不能只看 NUL 占比：纯中文的 UTF-16 文件两个字节都非零，NUL 只来自空格/字母/换行，占比很低（实测 7/48），
  // 用占比当门槛会把它们误判成二进制。反过来，UTF-8 文本永远不会含 0x00，所以只要奇偶分布对上就可以解。
  const le = oddNul >= 3 && oddNul >= evenNul * 4;
  const be = evenNul >= 3 && evenNul >= oddNul * 4;
  if (le || be) return { text: decodeUtf16(buf, le ? 'le' : 'be'), encoding: le ? 'utf-16le' : 'utf-16be', bom: false };
  // 还有别的 NUL 但对不上奇偶（图片/压缩包/混合数据）→ 真正的二进制，不要把原始字节塞进上下文
  if (nul > 0) throw new Error('二进制文件不支持');
  const text = buf.toString('utf8');
  // 不是合法 UTF-8（含被替换掉的坏字节）：不报错——按 UTF-8 解码的结果原样返回，用 encoding:'unknown' 标记
  const bad = text.split('\uFFFD').length - 1;
  if (bad > 0) return { text, encoding: 'unknown', bom: false };
  return { text, encoding: 'utf8', bom: false };
}

async function readText(abs) {
  const st = await stat(abs);
  if (!st.isFile()) throw new Error('不是文件');
  if (st.size > MAX_BYTES) throw new Error(`文件过大（${st.size} 字节，上限 2MB）`);
  return decodeText(await readFile(abs));
}

/**
 * 按原编码把文本编回字节（UTF-16 原文件有 BOM 就带同样的 BOM，LE/BE 与原来一致）。
 * write_file / edit_file 靠它「读到什么编码就写回什么编码」，不把中文用户的文件毁成乱码。
 * @returns {Buffer}
 */
function encodeText(text, encoding, bom = false) {
  const body = toWellFormed(String(text ?? ''));
  if (encoding === 'utf-16le' || encoding === 'utf-16be') {
    const bytes = Buffer.from(body, 'utf16le');
    if (encoding === 'utf-16be') bytes.swap16();
    return bom
      ? Buffer.concat([Buffer.from(encoding === 'utf-16be' ? [0xfe, 0xff] : [0xff, 0xfe]), bytes])
      : bytes;
  }
  return Buffer.from(body, 'utf8');
}

async function atomicWrite(abs, data) {
  const dir = path.dirname(abs);
  const tmp = path.join(dir, `.${path.basename(abs)}.finalcheck-${randomUUID().slice(0, 8)}.tmp`);
  try {
    // data 可以是字符串（UTF-8）或 Buffer（按原编码编好的字节）
    await writeFile(tmp, data);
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
    const { text, encoding } = await readText(abs);
    const total = text.length;
    let off = Number.isFinite(Number(offset)) ? Math.max(0, Math.trunc(Number(offset))) : 0;
    if (off > total) off = total;
    const lim = normLimit(limit, 20000);
    // 分页也必须落在完整字符上：切在 emoji 中间会留下半个字符（网关 400 的根因之一）
    const content = safeSlice(text, off, off + lim);
    const end = off + lim >= total ? total : Math.max(off, off + content.length);
    const nextOffset = end < total ? end : null;
    return {
      file: path.basename(abs),
      path: abs,
      ...(encoding === 'utf8' ? {} : { encoding }),
      // 非 UTF-8 编码：给模型一句能照做的提示（不是错误，文件是能读的，只是可能乱码）
      ...(encoding === 'unknown' ? { hint: '文件可能是 GBK 等非 UTF-8 编码，内容可能乱码' } : {}),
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
  let encoding;
  let bom;
  try {
    ({ text: before, encoding, bom } = await readText(abs));
  } catch (e) {
    return { error: `读取失败：${e.message}`, path: abs };
  }
  // unknown（GBK 等非 UTF-8）拒绝改：改完写回去一定是错的编码，会把文件弄坏。让它改用 write_file 整体重写。
  // UTF-16 不拒：按原编码（含 BOM、LE/BE）读→改→写回，模型两头都不会被挡。
  if (encoding === 'unknown') {
    return { error: '该文件不是 UTF-8 / UTF-16 编码（可能是 GBK 等），edit_file 改完无法正确写回原编码；请用 write_file 整体重写，或先用工具转成 UTF-8', path: abs, encoding };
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
    await atomicWrite(abs, encoding === 'utf8' ? after : encodeText(after, encoding, bom));
  } catch (e) {
    return { error: `写入失败：${e.message}`, path: abs };
  }
  const d = computeDiff(before, after);
  // 改动起始行（1 起算，按改动前的文件计）：给程序账本记「真实行号」用，不靠模型估算
  const line = before.slice(0, idx).split('\n').length;
  return {
    file: path.basename(abs),
    path: abs,
    ...(encoding === 'utf8' ? {} : { encoding }),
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
    let encoding;
    let bom;
    try {
      ({ text: before, encoding, bom } = await readText(abs));
    } catch (err) {
      return { error: `读取失败（${path.basename(abs)}）：${err.message}`, path: abs, index: group[0].__i };
    }
    // 与单处编辑同一口径：unknown（GBK 等）拒改，UTF-16 按原编码写回
    if (encoding === 'unknown') {
      return { error: `${path.basename(abs)} 不是 UTF-8 / UTF-16 编码（可能是 GBK 等），edit_file 改完无法正确写回原编码；请用 write_file 整体重写`, path: abs, index: group[0].__i, encoding };
    }
    const r = applyEditsToText(before, group.map((g) => ({ old_string: g.old_string, new_string: g.new_string, replace_all: g.replace_all })));
    if (!r.ok) {
      const gi = typeof r.index === 'number' && r.index >= 0 ? group[r.index].__i : group[0].__i;
      return { error: `${path.basename(abs)} ${r.error}`, path: abs, index: gi };
    }
    planned.push({ abs, before, after: r.text, count: group.length, encoding, bom });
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
      await atomicWrite(item.abs, item.encoding === 'utf8' ? item.after : encodeText(item.after, item.encoding, item.bom));
    } catch (e) {
      return {
        error: `写入失败（${path.basename(item.abs)}）：${e.message}；已写入的文件：${files.map((f) => f.file).join('、') || '无'}`,
        path: item.abs, files
      };
    }
    const d = computeDiff(item.before, item.after);
    files.push({
      file: path.basename(item.abs), path: item.abs, edits: item.count,
      ...(item.encoding === 'utf8' ? {} : { encoding: item.encoding }),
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
  let oldEncoding = 'utf8';
  let oldBom = false;
  try {
    const st = await stat(abs);
    if (!st.isFile()) return { error: '目标存在但不是文件', path: abs };
    ({ text: before, encoding: oldEncoding, bom: oldBom } = await readText(abs));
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
  // 2026-12-18 评审修正：覆盖已存在的 UTF-16 文件时**按原编码写回**（原文件有 BOM 就带同样的 BOM，LE/BE 一致），
  // 不再拒绝——以前 read_file 认 UTF-16、edit_file 和 write_file 都拒，模型两头都被挡。
  // 'unknown'（GBK 等）：允许覆盖。整体重写是模型的明确意图（它自己知道要写什么码），不存在「按错的编码改一笔」的风险。
  // 修复回路（③）：覆盖已存在文件 → 写盘前快照旧内容（新建文件无旧内容不快照）
  let snapshotId = null;
  if (!created) {
    try {
      const snap = await snapshotBeforeWrite(abs);
      if (snap && snap.snapId) snapshotId = snap.snapId;
    } catch { /* 快照失败不阻断写入 */ }
  }
  // unknown 保持写 UTF-8（原来的字节已经不可信，重写就当新文件），只在返回里告知
  const keepEncoding = !created && (oldEncoding === 'utf-16le' || oldEncoding === 'utf-16be');
  try {
    await atomicWrite(abs, keepEncoding ? encodeText(content, oldEncoding, oldBom) : content);
  } catch (e) {
    return { error: `写入失败：${e.message}`, path: abs };
  }
  const d = computeDiff(before, content);
  return {
    file: path.basename(abs),
    path: abs,
    created,
    ...(created || oldEncoding === 'utf8' ? {} : { encoding: keepEncoding ? oldEncoding : 'utf8', previousEncoding: oldEncoding }),
    added: d.added,
    removed: d.removed,
    diff: d.lines,
    diffTruncated: d.truncated,
    totalLines: toLines(content).length,
    ...(snapshotId ? { snapshotId, rollbackHint: '改坏了可调 repair_rollback({ path, snapshotId }) 回滚到本次写入前' } : {}),
  };
}
