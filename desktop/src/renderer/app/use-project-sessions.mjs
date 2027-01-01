import { useEffect } from 'react';
import { SA_TEXT } from '../lib/orchestrator-view.mjs';
import { unwrapIpc } from '../lib/app-runtime-helpers.mjs';
import { t } from '../i18n/core.mjs';
import { resolveTargetProject } from './app-helpers.mjs';

export function useProjectSessions({
  y,
  projects,
  setProjects,
  activeProjectId,
  setActiveProjectId,
  activeProjectIdRef,
  activeSessionProjectIdRef,
  setActiveSessionProjectId,
  setSessions,
  setProjectSessions,
  projectSessionsRef,
  loadingProjectsRef,
  expandedProjects,
  setExpandedProjects,
  activeIdRef,
  setActiveId,
  setMessages,
  setPage,
  setConfirmBox,
  setRowMenu,
  setMoveOpen,
  renameBox,
  setRenameBox,
  setSuperAgent,
  superAgent,
  refreshSessionsRef,
  refreshProjectSessionsRef,
  openSessionRef,
  switchProjectRef,
  resetDraftStateRef,
  pushNotice
}) {
  const cacheProjectSessions = (projectId, list) => {
    if (!projectId) return;
    projectSessionsRef.current = { ...projectSessionsRef.current, [projectId]: Array.isArray(list) ? list : [] };
    setProjectSessions(projectSessionsRef.current);
  };

  const loadProjectSessions = async (projectId, { force = false } = {}) => {
    if (!projectId) return [];
    if (!y?.projects?.sessions) { cacheProjectSessions(projectId, []); return []; }
    if (!force && projectSessionsRef.current[projectId] !== undefined) return projectSessionsRef.current[projectId];
    if (loadingProjectsRef.current.has(projectId)) return projectSessionsRef.current[projectId] || [];
    loadingProjectsRef.current.add(projectId);
    try {
      const list = unwrapIpc(await y.projects.sessions(projectId));
      cacheProjectSessions(projectId, list);
      return projectSessionsRef.current[projectId];
    } catch {
      cacheProjectSessions(projectId, []);
      return [];
    } finally {
      loadingProjectsRef.current.delete(projectId);
    }
  };

  const refreshSessions = async (projectId = activeProjectIdRef.current) => {
    if (!y) return [];
    try {
      const list = projectId && y.projects?.sessions
        ? unwrapIpc(await y.projects.sessions(projectId))
        : unwrapIpc(await y.sessions.list());
      if (projectId && projectId !== activeProjectIdRef.current) {
        return loadProjectSessions(projectId, { force: true });
      }
      setSessions(list);
      cacheProjectSessions(projectId, list);
      return list;
    } catch {
      return [];
    }
  };
  refreshSessionsRef.current = refreshSessions;

  const refreshProjectSessions = async (projectId) => {
    if (!y || !projectId) return [];
    if (projectId === activeProjectIdRef.current) return refreshSessions(projectId);
    try {
      const list = y.projects?.sessions ? unwrapIpc(await y.projects.sessions(projectId)) : [];
      cacheProjectSessions(projectId, list);
      return list;
    } catch {
      return [];
    }
  };
  refreshProjectSessionsRef.current = refreshProjectSessions;

  const projectIdOfSession = (sessionId) => {
    if (!sessionId) return null;
    for (const [pid, list] of Object.entries(projectSessionsRef.current)) {
      if (Array.isArray(list) && list.some((s) => s.id === sessionId)) return pid;
    }
    return null;
  };

  const patchSessionsOf = (projectId, fn) => {
    if (!projectId) return;
    const prev = projectSessionsRef.current[projectId] || [];
    const next = fn(prev);
    cacheProjectSessions(projectId, next);
    if (projectId === activeProjectIdRef.current) setSessions(next);
  };

  const refreshProjects = async () => {
    if (!y?.projects) return [];
    try {
      const list = unwrapIpc(await y.projects.list());
      setProjects(list);
      return list;
    } catch {
      return [];
    }
  };

  const superAgentSessionId = String(superAgent?.sessionId || '');
  const firstOpenable = (list) => (
    Array.isArray(list)
      ? list.find((x) => !x.archived && String(x.id) !== superAgentSessionId)
      : null
  ) || null;

  const isProjectExpanded = (p) => {
    const v = expandedProjects[p.id];
    if (typeof v === 'boolean') return v;
    return p.id === activeProjectId;
  };

  const activateProject = (id) => {
    const prev = activeProjectIdRef.current;
    setExpandedProjects((s) => {
      const next = { ...s };
      if (prev && isProjectExpanded({ id: prev })) next[prev] = true;
      if (id) next[id] = true;
      return next;
    });
    activeProjectIdRef.current = id || null;
    setActiveProjectId(id || null);
  };

  const rememberSessionProject = (projectId) => {
    const id = projectId || null;
    activeSessionProjectIdRef.current = id;
    setActiveSessionProjectId(id);
  };

  const toggleProject = (p) => {
    const expanded = isProjectExpanded(p);
    setExpandedProjects((s) => ({ ...s, [p.id]: !expanded }));
    if (!expanded) loadProjectSessions(p.id);
  };

  useEffect(() => {
    if (!y?.projects?.sessions) return;
    for (const p of projects) {
      if (p.id === activeProjectIdRef.current) continue;
      if (!isProjectExpanded(p)) continue;
      loadProjectSessions(p.id);
    }
  }, [projects, expandedProjects, activeProjectId]);

  const addProject = async () => {
    if (!y?.pickDirectory || !y?.projects) return;
    const dir = await y.pickDirectory();
    if (!dir) return;
    try {
      const p = unwrapIpc(await y.projects.add(dir));
      await refreshProjects();
      await switchProjectRef.current?.(p);
    } catch (e) {
      setMessages((prev) => [...prev, { role: 'notice', content: t('添加项目失败：{msg}', { msg: e?.message || e }) }]);
    }
  };

  const removeProject = async (p) => {
    if (!y?.projects) return;
    const ok = await new Promise((resolve) => setConfirmBox({
      text: t('从项目列表移除「{name}」？不会删除磁盘文件夹，只移除这里的入口。', { name: p.name }),
      resolve
    }));
    setConfirmBox(null);
    if (!ok) return;
    try {
      const r = await y.projects.remove(p.id);
      const restCache = { ...projectSessionsRef.current };
      delete restCache[p.id];
      projectSessionsRef.current = restCache;
      setProjectSessions(restCache);
      setExpandedProjects((s) => { if (!(p.id in s)) return s; const n = { ...s }; delete n[p.id]; return n; });
      const list = await refreshProjects();
      if (activeSessionProjectIdRef.current === p.id) rememberSessionProject(null);
      if (activeProjectId === p.id) {
        const next = list[0] || r.projects?.[0];
        if (next) await switchProjectRef.current?.(next);
        else { activateProject(null); setSessions([]); setMessages([]); setActiveId(null); }
      }
    } catch { /* 忽略 */ }
  };

  const copyText = (text) => {
    const p = y?.copyText?.(text);
    if (p?.catch) p.catch(() => {});
  };

  const patchFlags = async (s, flags, projectId = null) => {
    setRowMenu(null);
    try {
      await y.sessions.flags(s.id, flags);
      await refreshProjectSessions(projectId || projectIdOfSession(s.id) || activeProjectIdRef.current);
    } catch { /* 忽略 */ }
  };

  const moveSession = async (s, targetProjectId, sourceProjectId = null) => {
    setRowMenu(null);
    setMoveOpen(false);
    try {
      unwrapIpc(await y.sessions.move(s.id, targetProjectId));
      await refreshProjectSessions(sourceProjectId || projectIdOfSession(s.id) || activeProjectIdRef.current);
      await refreshProjectSessions(targetProjectId);
      await refreshProjects();
      if (activeIdRef.current === s.id) rememberSessionProject(targetProjectId);
    } catch (e) {
      setMessages((prev) => [...prev, { role: 'notice', content: t('移动失败：{msg}', { msg: e?.message || e }) }]);
    }
  };

  const saveRename = async () => {
    if (!renameBox) return;
    const { session, value } = renameBox;
    setRenameBox(null);
    if (!String(value || '').trim()) return;
    try {
      await y.sessions.rename(session.id, value);
      await refreshProjectSessions(renameBox.projectId || projectIdOfSession(session.id) || activeProjectIdRef.current);
    } catch { /* 忽略 */ }
  };

  const openSuperAgent = async () => {
    setPage('superagent');
    try {
      let cur = await y?.superAgent?.get?.();
      if (!cur?.sessionId) {
        await y?.superAgent?.open?.();
        cur = await y?.superAgent?.get?.();
      }
      if (cur && typeof cur === 'object') setSuperAgent(cur);
    } catch (e) {
      pushNotice?.(t('打开会话失败：{msg}', { msg: e?.message || e }));
    }
  };

  const toggleSuperAgentListen = async (next) => {
    try {
      const r = await y?.superAgent?.set?.({ enabled: !!next });
      if (r && typeof r === 'object') setSuperAgent(r);
    } catch (e) {
      pushNotice?.(t(SA_TEXT.saveFailed, { msg: e?.message || e }));
    }
  };

  const openTaskSession = async (sessionId, projectId = null) => {
    if (!sessionId) return;
    const pid = projectId || projectIdOfSession(sessionId) || activeProjectIdRef.current;
    if (pid && pid !== activeProjectIdRef.current) {
      try {
        await y?.projects?.select?.(pid);
        activateProject(pid);
        await refreshSessions(pid);
      } catch { /* 回退直接打开会话 */ }
    }
    await openSessionRef.current?.(sessionId, pid);
  };

  const newSession = async () => {
    if (!y) { resetDraftStateRef.current?.(); return; }
    const target = resolveTargetProject(activeSessionProjectIdRef.current, activeProjectIdRef.current, projects);
    if (target) {
      if (target.id !== activeProjectIdRef.current) {
        try { await y.projects.select(target.id); } catch { /* 项目已失效：仍按 UI 归属开草稿 */ }
        activateProject(target.id);
        await refreshProjectSessions(target.id);
      }
      rememberSessionProject(target.id);
    } else {
      rememberSessionProject(null);
    }
    resetDraftStateRef.current?.();
  };

  const newSessionInProject = async (p) => {
    if (!p) return;
    if (y?.projects?.select) {
      try { await y.projects.select(p.id); } catch { /* 项目已失效：仍按 UI 归属开草稿 */ }
    }
    activateProject(p.id);
    rememberSessionProject(p.id);
    setExpandedProjects((s) => ({ ...s, [p.id]: true }));
    resetDraftStateRef.current?.();
    await refreshProjectSessions(p.id);
  };

  return {
    cacheProjectSessions,
    refreshSessions,
    refreshProjectSessions,
    loadProjectSessions,
    projectIdOfSession,
    patchSessionsOf,
    refreshProjects,
    firstOpenable,
    isProjectExpanded,
    activateProject,
    rememberSessionProject,
    toggleProject,
    addProject,
    removeProject,
    copyText,
    patchFlags,
    moveSession,
    saveRename,
    openSuperAgent,
    toggleSuperAgentListen,
    openTaskSession,
    newSession,
    newSessionInProject
  };
}
