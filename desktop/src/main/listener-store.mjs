// 监听器的持久化（单文件 JSON，放全局数据根，跟会话 / 定时唤醒同一个地方）。
//
// 结构和理由与 wakeup-store.mjs 完全一致（数量小、写入频率低 → JSON 比 SQLite 划算，且纯 Node 直接测）：
//   · 原子写（tmp + rename）：直接覆写遇到断电会留下半截 JSON，下次启动读档失败 → 监听器静默消失
//   · 坏档：备份成 .bad 留证，然后按空列表继续（不让调度器崩在启动时）
//   · 存档里没有令牌：GitHub 令牌每次从环境变量现取，见 listener-sources.mjs
import { readFile, writeFile, rename, mkdir, unlink } from 'node:fs/promises';
import path from 'node:path';
import { sanitizeListeners } from './listeners.mjs';

const FILE_NAME = 'listeners.json';

/** 数据根：优先用主进程注入的解析器，其次环境变量，最后 cwd（纯 Node 测试兜底）。 */
function resolveDir(getDataRoot) {
  try {
    const r = typeof getDataRoot === 'function' ? getDataRoot() : null;
    if (typeof r === 'string' && r.trim()) return path.resolve(r.trim());
  } catch { /* 解析器异常按环境变量 */ }
  const env = String(process.env.FINALCHECK_DATA_ROOT || process.env.FINALCHECK_LISTENERS_DIR || '').trim();
  if (env) return path.resolve(env);
  return process.cwd();
}

export function listenerFile(getDataRoot) {
  return path.join(resolveDir(getDataRoot), FILE_NAME);
}

/** 读全部监听器。文件不存在 = 空列表（不是错误）。坏档 = 空列表 + 备份留证。 */
export async function loadListeners(getDataRoot) {
  const file = listenerFile(getDataRoot);
  let raw = '';
  try {
    raw = await readFile(file, 'utf8');
  } catch (e) {
    if (e?.code === 'ENOENT') return { ok: true, items: [], file };
    return { ok: false, items: [], file, error: String(e?.message || e) };
  }
  let parsed = null;
  try { parsed = JSON.parse(raw); } catch (e) {
    try { await rename(file, `${file}.bad-${Date.now()}`); } catch { /* 备份失败也不阻塞 */ }
    return { ok: false, items: [], file, error: `存档损坏：${String(e?.message || e)}` };
  }
  return { ok: true, items: sanitizeListeners(parsed?.items), file };
}

/** 原子写全部监听器。 */
export async function saveListeners(items, getDataRoot) {
  const file = listenerFile(getDataRoot);
  const dir = path.dirname(file);
  try { await mkdir(dir, { recursive: true }); } catch { /* 已存在 */ }
  const body = JSON.stringify({ version: 1, savedAt: Date.now(), items: sanitizeListeners(items) }, null, 2);
  const tmp = `${file}.tmp-${Math.random().toString(36).slice(2, 8)}`;
  try {
    await writeFile(tmp, body, 'utf8');
    await rename(tmp, file);          // 原子替换
    return { ok: true, file, count: (Array.isArray(items) ? items : []).length };
  } catch (e) {
    try { await unlink(tmp); } catch { /* 清不掉就算了 */ }
    return { ok: false, file, error: String(e?.message || e) };
  }
}
