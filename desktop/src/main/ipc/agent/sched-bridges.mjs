// 定时唤醒（wakeup）与监听器（listener）工具桥接（从 ../ipc-agent.mjs 拆出）

export function createScheduleBridges({
  engineUrl,
  registeredSessionProjectPathOf,
  loadWakeMods: loadWakeModsOverride,
  loadListenerMods: loadListenerModsOverride,
  denyPhoneListener
}) {
  let wakeMods = null;
  const loadWakeMods = async () => wakeMods ??= (loadWakeModsOverride
    ? loadWakeModsOverride()
    : Promise.all(typeof engineUrl === 'function'
      ? [import(engineUrl('desktop/src/main/wakeup-scheduler.mjs')), import(engineUrl('desktop/src/main/wakeups.mjs'))]
      : [import('../../wakeup-scheduler.mjs'), import('../../wakeups.mjs')]));

  const modelWakeups = (sessionId) => ({
    async add({ prompt, delayMs, repeat, label }) {
      const [sched, core] = await loadWakeMods();
      if (!sched.isRunning()) return { ok: false, error: '定时唤醒调度器没在运行（无界面的环境里用不了）' };
      const made = core.createWakeup({ sessionId, prompt, delayMs, repeat, label });
      if (!made.ok) return made;
      const r = await sched.addWakeup({ ...made.item });
      return r;
    },
    async list() {
      const [sched, core] = await loadWakeMods();
      const now = Date.now();
      return sched.listWakeups().filter((it) => it.sessionId === String(sessionId))
        .map((it) => ({ id: it.id, label: it.label, in: core.humanizeIn(Number(it.nextAt) - now), repeat: it.repeat, enabled: it.enabled !== false, runCount: it.runCount || 0 }));
    },
    async remove(id) {
      const [sched] = await loadWakeMods();
      const mine = sched.listWakeups().some((it) => it.id === String(id) && it.sessionId === String(sessionId));
      if (!mine) return { ok: false, error: `本会话没有这个定时唤醒：${id}` };
      const r = await sched.removeWakeup(String(id));
      return r;
    }
  });

  let listenerMods = null;
  const loadListenerMods = async () => listenerMods ??= (loadListenerModsOverride
    ? loadListenerModsOverride()
    : Promise.all(typeof engineUrl === 'function'
      ? [import(engineUrl('desktop/src/main/listener-scheduler.mjs')), import(engineUrl('desktop/src/main/listeners.mjs'))]
      : [import('../../listener-scheduler.mjs'), import('../../listeners.mjs')]));

  const modelListeners = (sessionId, { fromPhone = false } = {}) => ({
    async add(input) {
      const [sched, core] = await loadListenerMods();
      if (!sched.isRunning()) return { ok: false, error: '监听器调度器没在运行（无界面的环境里用不了）' };
      const phoneErr = denyPhoneListener
        ? denyPhoneListener(fromPhone, input)
        : (fromPhone && String(input?.type || '') === 'command'
          ? '命令监听器会定时在这台电脑上执行命令，不能从手机创建。请在电脑的输入框里用 /watch run 设置'
          : null);
      if (phoneErr) return { ok: false, error: phoneErr };
      const projectPath = await Promise.resolve().then(() => registeredSessionProjectPathOf(sessionId)).catch(() => null);
      const made = core.createListener({ ...(input || {}), sessionId, projectPath });
      if (!made.ok) return made;
      return await sched.addListener(made.item);
    },
    async list() {
      const [sched] = await loadListenerMods();
      return sched.listListeners(sessionId);
    },
    async remove(id) {
      const [sched] = await loadListenerMods();
      const mine = sched.listListeners(sessionId).some((it) => it.id === String(id));
      if (!mine) return { ok: false, error: `本会话没有这个监听器：${id}` };
      return sched.removeListener(String(id));
    }
  });

  return { modelWakeups, modelListeners };
}
