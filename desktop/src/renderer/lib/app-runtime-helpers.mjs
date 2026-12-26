// App.jsx 运行时状态派生、右栏键与 IPC 解包纯函数

// 右栏存储的键：草稿（activeId 为 null）用 ''
export const railKeyOf = (sid) => String(sid ?? '');

// 某个会话的右栏折叠状态；没有单独记录的会话沿用它（__default 是旧版全局开关的迁移值）
export const collapsedInMap = (map, sid) => {
  const key = railKeyOf(sid);
  const m = map && typeof map === 'object' ? map : {};
  return Object.prototype.hasOwnProperty.call(m, key) ? m[key] === true : m.__default === true;
};

// 主进程 error-guard 的失败返回体（{ error, code:'IPC_FAILED' }）→ 抛成异常：
// 调用点已有的 catch 就能给出可见提示，而不是把错误对象当数据继续渲染（= 界面空白/卡住）。
// 其他业务对象里的 .error（如 /compact 的 { error }）保持原样，由各调用点自己判断。
export const unwrapIpc = (r) => {
  if (r && typeof r === 'object' && !Array.isArray(r) && r.code === 'IPC_FAILED' && typeof r.error === 'string') {
    throw new Error(r.error);
  }
  return r;
};

// 草稿页横幅派生：New Session 清屏后，把仍在后台运行的会话映射为可点回的条目标签
export function deriveDraftRunners({
  activeId,
  page,
  runningIds,
  projects,
  projectSessionsMap,
  activeProjectId,
  sessions,
  formatTitle = (title) => String(title || '').trim(),
  untitledLabel = '未命名',
  untitledSessionLabel = '未命名会话',
} = {}) {
  if (activeId || page !== 'chat') return [];
  const running = runningIds && typeof runningIds === 'object' ? runningIds : {};
  const projectList = Array.isArray(projects) ? projects : [];
  const psMap = projectSessionsMap && typeof projectSessionsMap === 'object' ? projectSessionsMap : {};
  const activeSessions = Array.isArray(sessions) ? sessions : [];

  return Object.keys(running).map((sid) => {
    let hit = null;
    let host = null;
    for (const p of projectList) {
      const list = psMap[p.id] || (p.id === activeProjectId ? activeSessions : []);
      const found = Array.isArray(list) ? list.find((s) => s && s.id === sid) : null;
      if (found) { hit = found; host = p; break; }
    }
    if (hit) return { id: sid, label: formatTitle(hit.title) || untitledLabel, session: hit, project: host };
    return { id: sid, label: untitledSessionLabel, session: null, project: null };
  });
}
