// 监听器的 IPC 接口（渲染层 <-> 调度器）。
//
// 和 ipc-wakeups.mjs 一样单独一个文件：监听器有自己的存档、调度器、生命周期，混进会话 IPC 会把两件事绑在一起。
//
// ⚠️ 0.32.7 踩过的坑（ipc-wakeups.mjs 顶部有完整记录）：调度器必须**用 engineUrl 动态加载**，
// 不能用静态 import —— 打包/运行时 index.mjs 用 engineUrl 指向 REPO_ROOT 下的文件，
// 而静态 import 走 bundle 内的副本，两个模块实例 → 「IPC 通了但 running 永远 false」。
import * as listenersCoreStatic from '../listeners.mjs';
import { checkCommand } from '../policy.mjs';
import { desktopBypassVerdict } from '../desktop-bypass.mjs';

let schedModule = null;
let coreModule = null;

async function mods(engineUrl) {
  if (!schedModule) {
    const load = typeof engineUrl === 'function' ? engineUrl : null;
    schedModule = load
      ? await import(load('desktop/src/main/listener-scheduler.mjs'))
      : await import('../listener-scheduler.mjs');
    coreModule = load
      ? await import(load('desktop/src/main/listeners.mjs'))
      : await import('../listeners.mjs');
  }
  return { scheduler: schedModule, core: coreModule || listenersCoreStatic };
}

export function registerListenerIpc({ ipcMain, engineUrl = null, sessionProjectPathOf = null, getPolicyMode = null }) {
  // 列表（UI 用）：一次给全量（上限 30 条），渲染层按会话过滤；不带 seen（最多 200 个 key，界面用不上）
  ipcMain.handle('finalcheck:listeners:list', async (_e, sessionId = null) => {
    try {
      const { scheduler } = await mods(engineUrl);
      return { ok: true, running: scheduler.isRunning(), items: scheduler.listListeners(sessionId == null ? null : String(sessionId)) };
    } catch (e) { return { ok: false, error: String(e?.message || e) }; }
  });

  // 新建：接受结构化字段（渲染层 /watch 与 AI 工具共用同一个校验入口）。
  // 命令监听器在这里过两道：只读模式（用户设的闸，不许它建）、策略黑名单 + 桌面绕路（strict）。
  // 之后每次执行前还会复查（见 listener-sources.mjs 的 guardCommand）。
  ipcMain.handle('finalcheck:listeners:add', async (_e, input = {}) => {
    try {
      const { scheduler, core } = await mods(engineUrl);
      if (!scheduler.isRunning()) return { ok: false, error: '监听器调度器没在运行' };
      const { sessionId, type, repo, command, every, everyMs, labels, name } = input || {};
      if (!String(sessionId || '').trim()) return { ok: false, error: '缺少会话 id' };
      let ms = Number(everyMs);
      if (!Number.isFinite(ms) || ms <= 0) {
        const parsed = core.parseEvery(every);
        if (!parsed.ok) return { ok: false, error: parsed.error };
        ms = parsed.ms;
      }
      const projectPath = typeof sessionProjectPathOf === 'function' ? sessionProjectPathOf(String(sessionId)) : null;
      if (String(type || '') === 'command') {
        if (typeof getPolicyMode === 'function') {
          const mode = await Promise.resolve().then(getPolicyMode).catch(() => null);
          if (mode === 'readonly') return { ok: false, error: '只读模式下不能创建会定时执行命令的监听器；可以建 issue 监听器，或先在设置里关掉只读模式' };
        }
        const cmd = String(command ?? '').trim();
        const policyVerdict = checkCommand({}, cmd);
        if (!policyVerdict.ok) return { ok: false, error: policyVerdict.reason };
        const bypass = await desktopBypassVerdict(cmd, projectPath, null, { strict: true });
        if (bypass) return { ok: false, error: String(bypass.error) };
      }
      const made = core.createListener({ sessionId, projectPath, type, repo, command, everyMs: ms, labels, name });
      if (!made.ok) return { ok: false, error: made.error };
      const r = await scheduler.addListener(made.item);
      return r.ok ? { ok: true, item: r.item, baseline: r.baseline ?? 0 } : r;
    } catch (e) { return { ok: false, error: String(e?.message || e) }; }
  });

  ipcMain.handle('finalcheck:listeners:remove', async (_e, id = '') => {
    try { const { scheduler } = await mods(engineUrl); return await scheduler.removeListener(String(id)); } catch (e) { return { ok: false, error: String(e?.message || e) }; }
  });

  ipcMain.handle('finalcheck:listeners:enable', async (_e, id = '', enabled = true) => {
    try { const { scheduler } = await mods(engineUrl); return await scheduler.setListenerEnabled(String(id), enabled === true); } catch (e) { return { ok: false, error: String(e?.message || e) }; }
  });

  // 一键全停（渲染层不会自动调，留给以后的面板按钮 / 手机端）
  ipcMain.handle('finalcheck:listeners:stop-all', async () => {
    try { const { scheduler } = await mods(engineUrl); return await scheduler.disableAllListeners(); } catch (e) { return { ok: false, error: String(e?.message || e) }; }
  });
}
