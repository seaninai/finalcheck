// Super-Agent（总控）主进程存储：<dataRoot>/orchestrator.json。
// 形状：{ version:1, enabled:false, name:'Super-Agent', avatarPath:'', sessionId:null,
//        plans:[], tasks:[], inbox:[], projects:{} }
// 写入沿用 durable-runs.mjs 的做法：tmp + rename 原子替换、串行队列（同一时刻只有一个写）。
// 这里不 import electron（可被 node:test 直测）。
import { randomUUID } from 'node:crypto';
import { mkdir, open, readFile, rename, unlink, writeFile } from 'node:fs/promises';
import path from 'node:path';

export const STORE_VERSION = 1;
export const MAX_TASKS_PER_PLAN = 20;
export const MAX_WAKES_PER_PLAN = 10;
export const MAX_INBOX_PER_PLAN = 500;
export const PROJECT_STATES = new Set(['idle', 'working', 'waiting', 'done', 'blocked']);
export const AVATAR_FILE = 'super-agent-avatar.png';
const AVATAR_MAX_BYTES = 4 * 1024 * 1024;
const TERMINAL_PLAN_STATUS = new Set(['done', 'cancelled']);

const defaultState = () => ({
  version: STORE_VERSION,
  enabled: false,
  name: 'Super-Agent',
  avatarPath: '',
  sessionId: null,
  plans: [],
  tasks: [],
  inbox: [],
  projects: {}
});

const str = (v, max = 4000) => (typeof v === 'string' ? v.slice(0, max) : '');

function normalizeState(raw) {
  const base = defaultState();
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return base;
  base.enabled = raw.enabled === true;
  base.name = str(raw.name, 80) || 'Super-Agent';
  base.avatarPath = typeof raw.avatarPath === 'string' ? raw.avatarPath : '';
  base.sessionId = typeof raw.sessionId === 'string' && raw.sessionId ? raw.sessionId : null;
  // 旧版本/被手改坏的文件：逐项过滤，不因一条脏记录丢掉整份状态
  base.plans = Array.isArray(raw.plans) ? raw.plans.filter((p) => p && typeof p.id === 'string').map((p) => ({
    id: p.id,
    title: str(p.title, 200),
    goal: str(p.goal, 4000),
    status: p.status === 'done' || p.status === 'cancelled' ? p.status : 'active',
    summary: str(p.summary, 4000),
    wakeCount: Number.isFinite(Number(p.wakeCount)) ? Math.max(0, Math.floor(Number(p.wakeCount))) : 0,
    createdAt: Number(p.createdAt) || 0,
    updatedAt: Number(p.updatedAt) || 0,
    ...(Number(p.finishedAt) ? { finishedAt: Number(p.finishedAt) } : {})
  })) : [];
  base.tasks = Array.isArray(raw.tasks) ? raw.tasks.filter((t) => t && typeof t.id === 'string').map((t) => ({
    id: t.id,
    planId: typeof t.planId === 'string' ? t.planId : null,
    sessionId: typeof t.sessionId === 'string' ? t.sessionId : null,
    projectId: typeof t.projectId === 'string' ? t.projectId : null,
    prompt: str(t.prompt, 8000),
    label: str(t.label, 200),
    status: str(t.status, 40) || 'dispatched',
    runId: typeof t.runId === 'string' ? t.runId : null,
    summary: str(t.summary, 4000),
    resultSummary: str(t.resultSummary, 4000),
    createdAt: Number(t.createdAt) || 0,
    updatedAt: Number(t.updatedAt) || 0
  })) : [];
  base.inbox = Array.isArray(raw.inbox) ? raw.inbox.filter((e) => e && typeof e === 'object').map((e) => ({
    id: typeof e.id === 'string' ? e.id : 'inbox-' + randomUUID(),
    planId: typeof e.planId === 'string' ? e.planId : null,
    taskId: typeof e.taskId === 'string' ? e.taskId : null,
    sessionId: typeof e.sessionId === 'string' ? e.sessionId : null,
    kind: str(e.kind, 40),
    text: str(e.text, 2000),
    at: Number(e.at) || 0,
    ...(e.capped ? { capped: true } : {})
  })) : [];
  if (raw.projects && typeof raw.projects === 'object' && !Array.isArray(raw.projects)) {
    for (const [id, v] of Object.entries(raw.projects)) {
      if (!v || typeof v !== 'object') continue;
      base.projects[id] = {
        state: PROJECT_STATES.has(v.state) ? v.state : 'idle',
        note: str(v.note, 400),
        at: Number(v.at) || 0
      };
    }
  }
  return base;
}

async function readSnapshot(file) {
  let raw;
  try {
    raw = await readFile(file, 'utf8');
  } catch (error) {
    if (error.code === 'ENOENT') return defaultState();
    throw error;
  }
  try {
    return normalizeState(JSON.parse(raw));
  } catch {
    // 坏了就按默认起步（不抛：总控存储坏了不该拦住应用启动）；原文件留在原地供人工排查
    return defaultState();
  }
}

async function writeSnapshot(file, encoded, onReplace) {
  const directory = path.dirname(file);
  const temp = `${file}.${randomUUID()}.tmp`;
  await mkdir(directory, { recursive: true });
  const handle = await open(temp, 'wx', 0o600);
  let replaced = false;
  try {
    try {
      await handle.writeFile(encoded, 'utf8');
      await handle.sync();
    } finally {
      await handle.close();
    }
    await rename(temp, file);
    replaced = true;
    onReplace();
    if (process.platform !== 'win32') {
      const parent = await open(directory, 'r');
      try { await parent.sync(); } finally { await parent.close(); }
    }
  } finally {
    if (!replaced) await unlink(temp).catch(() => {});
  }
}

/**
 * @param {{ getDataRoot: () => (string|Promise<string>), now?: () => number }} opts
 */
export async function createOrchestratorStore({ getDataRoot, now = Date.now } = {}) {
  if (typeof getDataRoot !== 'function') throw new TypeError('createOrchestratorStore 需要 getDataRoot');
  const dataRoot = await Promise.resolve(getDataRoot());
  const file = path.join(dataRoot, 'orchestrator.json');
  const avatarFile = path.join(dataRoot, AVATAR_FILE);
  let state = await readSnapshot(file);
  let queue = Promise.resolve();
  // 内存缓存头像 data URL（dashboard 每 5s 轮询，绝不反复读盘 + base64 编码）
  let avatarCache = { loaded: false, path: '', value: '' };
  const invalidateAvatarCache = () => { avatarCache = { loaded: false, path: '', value: '' }; };

  function serialize(operation) {
    const next = queue.then(operation);
    queue = next.catch(() => {});
    return next;
  }

  async function save(next) {
    const encoded = JSON.stringify(next);
    const persisted = JSON.parse(encoded);
    await writeSnapshot(file, encoded, () => { state = persisted; });
    return structuredClone(state);
  }

  function mutate(fn) {
    return serialize(async () => {
      const draft = structuredClone(state);
      fn(draft);
      return save(draft);
    });
  }

  function pruneInboxInPlace(draft, planId) {
    if (!planId) return;
    const mine = draft.inbox.filter((e) => e.planId === planId);
    if (mine.length <= MAX_INBOX_PER_PLAN) return;
    const drop = new Set(mine.slice(0, mine.length - MAX_INBOX_PER_PLAN).map((e) => e.id));
    draft.inbox = draft.inbox.filter((e) => !drop.has(e.id));
  }

  const store = {
    file,
    avatarFile,
    load: async () => {
      await serialize(async () => { state = await readSnapshot(file); });
      invalidateAvatarCache();
      return structuredClone(state);
    },
    getDataRoot: () => dataRoot,
    getState: () => structuredClone(state),

    patchSettings(patch = {}) {
      return mutate((draft) => {
        if (typeof patch.enabled === 'boolean') draft.enabled = patch.enabled;
        if (typeof patch.name === 'string' && patch.name.trim()) draft.name = patch.name.trim().slice(0, 80);
        if ('sessionId' in patch) draft.sessionId = typeof patch.sessionId === 'string' && patch.sessionId ? patch.sessionId : null;
        if (typeof patch.avatarPath === 'string') {
          draft.avatarPath = patch.avatarPath;
          invalidateAvatarCache();
        }
      });
    },

    /** 写头像 png 到 <dataRoot>/super-agent-avatar.png 并记 avatarPath */
    async saveAvatar(dataUrl) {
      const m = /^data:image\/[a-z0-9.+-]+;base64,([\s\S]+)$/i.exec(String(dataUrl || '').trim());
      if (!m) throw new Error('头像必须是 data:image/...;base64 的图片');
      const buf = Buffer.from(m[1], 'base64');
      if (!buf.length) throw new Error('头像内容为空');
      if (buf.length > AVATAR_MAX_BYTES) throw new Error('头像图片过大（上限 4MB）');
      await mkdir(dataRoot, { recursive: true });
      const temp = `${avatarFile}.${randomUUID()}.tmp`;
      await writeFile(temp, buf);
      await rename(temp, avatarFile);
      invalidateAvatarCache();
      await store.patchSettings({ avatarPath: avatarFile });
      return avatarFile;
    },

    /** dashboard/get 用：把头像文件读成 data URL（读不到给空串，不报错；命中内存缓存免读盘）。
     *  0.42.3：按魔数给真实 MIME，避免 JPEG/WebP 拼成 png 导致不显示。 */
    async getAvatarDataUrl() {
      const p = state.avatarPath || avatarFile;
      if (avatarCache.loaded && avatarCache.path === p) return avatarCache.value;
      try {
        const buf = await readFile(p);
        if (!buf.length) {
          avatarCache = { loaded: true, path: p, value: '' };
          return '';
        }
        let mime = 'image/png';
        if (buf[0] === 0xff && buf[1] === 0xd8) mime = 'image/jpeg';
        else if (buf.length >= 12 && buf.toString('ascii', 0, 4) === 'RIFF' && buf.toString('ascii', 8, 12) === 'WEBP') mime = 'image/webp';
        else if (buf.toString('ascii', 0, 4) === 'GIF8') mime = 'image/gif';
        const val = `data:${mime};base64,` + buf.toString('base64');
        avatarCache = { loaded: true, path: p, value: val };
        return val;
      } catch {
        avatarCache = { loaded: true, path: p, value: '' };
        return '';
      }
    },

    async createPlan({ title, goal } = {}) {
      const at = now();
      const plan = {
        id: 'plan-' + randomUUID(),
        title: str(title, 200) || '未命名计划',
        goal: str(goal, 4000),
        status: 'active',
        summary: '',
        wakeCount: 0,
        createdAt: at,
        updatedAt: at
      };
      await mutate((draft) => { draft.plans.push(plan); });
      return structuredClone(plan);
    },

    updatePlan(planId, patch = {}) {
      return mutate((draft) => {
        const plan = draft.plans.find((p) => p.id === planId);
        if (!plan) throw new Error('没有这个计划：' + planId);
        if (typeof patch.title === 'string') plan.title = str(patch.title, 200) || plan.title;
        if (typeof patch.goal === 'string') plan.goal = str(patch.goal, 4000);
        if (patch.status === 'active' || patch.status === 'done' || patch.status === 'cancelled') plan.status = patch.status;
        if (typeof patch.summary === 'string') plan.summary = str(patch.summary, 4000);
        if (Number.isFinite(Number(patch.wakeCount))) plan.wakeCount = Math.max(0, Math.floor(Number(patch.wakeCount)));
        plan.updatedAt = now();
        if (TERMINAL_PLAN_STATUS.has(plan.status)) plan.finishedAt = plan.finishedAt || plan.updatedAt;
      }).then(() => structuredClone(state.plans.find((p) => p.id === planId)));
    },

    async addTask(planId, task = {}) {
      const at = now();
      const id = 'task-' + randomUUID();
      let result = null;
      await mutate((draft) => {
        const plan = draft.plans.find((p) => p.id === planId);
        if (!plan) throw new Error('没有这个计划：' + planId);
        const count = draft.tasks.filter((t) => t.planId === planId).length;
        if (count >= MAX_TASKS_PER_PLAN) throw new RangeError(`一个计划最多 ${MAX_TASKS_PER_PLAN} 个任务`);
        result = {
          id,
          planId,
          sessionId: typeof task.sessionId === 'string' ? task.sessionId : null,
          projectId: typeof task.projectId === 'string' ? task.projectId : null,
          prompt: str(task.prompt, 8000),
          label: str(task.label, 200) || str(task.prompt, 60),
          status: str(task.status, 40) || 'dispatched',
          runId: typeof task.runId === 'string' ? task.runId : null,
          summary: str(task.summary, 4000),
          resultSummary: str(task.resultSummary, 4000),
          createdAt: at,
          updatedAt: at
        };
        draft.tasks.push(result);
      });
      return structuredClone(result);
    },

    updateTask(taskId, patch = {}) {
      return mutate((draft) => {
        const task = draft.tasks.find((t) => t.id === taskId);
        if (!task) throw new Error('没有这个任务：' + taskId);
        for (const k of ['sessionId', 'projectId', 'runId']) {
          if (typeof patch[k] === 'string') task[k] = patch[k];
          else if (patch[k] === null) task[k] = null;
        }
        for (const k of ['prompt', 'label', 'status', 'summary', 'resultSummary']) {
          if (typeof patch[k] === 'string') task[k] = str(patch[k], k === 'prompt' ? 8000 : 4000);
        }
        task.updatedAt = now();
      }).then(() => structuredClone(state.tasks.find((t) => t.id === taskId)));
    },

    addInbox(planId, entry = {}) {
      return mutate((draft) => {
        const at = Number(entry.at) || now();
        draft.inbox.push({
          id: 'inbox-' + randomUUID(),
          planId: typeof planId === 'string' ? planId : null,
          taskId: typeof entry.taskId === 'string' ? entry.taskId : null,
          sessionId: typeof entry.sessionId === 'string' ? entry.sessionId : null,
          kind: str(entry.kind, 40) || 'note',
          text: str(entry.text, 2000),
          at,
          ...(entry.capped ? { capped: true } : {})
        });
        pruneInboxInPlace(draft, planId);
      }).then(() => structuredClone(state.inbox.at(-1)));
    },

    pruneInbox: (planId) => mutate((draft) => { pruneInboxInPlace(draft, planId); }),

    /** 旧 plan 完成后可剪：保留所有 active + 最近 keep 个终态 plan，连带剪掉它们的 tasks / inbox */
    prunePlans(keep = 20) {
      return mutate((draft) => {
        const finished = draft.plans.filter((p) => TERMINAL_PLAN_STATUS.has(p.status))
          .sort((a, b) => (b.finishedAt || b.updatedAt || 0) - (a.finishedAt || a.updatedAt || 0));
        const drop = new Set(finished.slice(Math.max(0, keep)).map((p) => p.id));
        if (!drop.size) return;
        draft.plans = draft.plans.filter((p) => !drop.has(p.id));
        draft.tasks = draft.tasks.filter((t) => !drop.has(t.planId));
        draft.inbox = draft.inbox.filter((e) => !drop.has(e.planId));
      });
    },

    setProjectState(projectId, stateName, note = '') {
      const id = str(projectId, 200);
      if (!id) throw new Error('缺少 projectId');
      const st = PROJECT_STATES.has(stateName) ? stateName : 'idle';
      return mutate((draft) => {
        draft.projects[id] = { state: st, note: str(note, 400), at: now() };
      }).then(() => structuredClone(state.projects[id]));
    }
  };

  return store;
}
