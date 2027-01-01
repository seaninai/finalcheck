// 分屏辅助（标题、提问卡、拖放目标、分屏入口与右栏触发器，从 ../App.jsx 拆出）
import { useMemo } from 'react';
import { canSplitWith, findSessionRecord, isSplitDrag, splitIdFromDrop } from '../lib/split-view.mjs';
import { openLauncherTab } from '../lib/rail-tabs.mjs';
import { prettyTitle } from '../lib/app-helpers.mjs';

export function useSplitView({
  activeId,
  activeIdRef,
  pageRef,
  splitId,
  setSplitId,
  splitIdRef,
  setSplitDrag,
  splitDragDepth,
  sessions,
  projectSessions,
  askCards,
  setPage,
  setFocusedPane,
  setRailCollapsedFor,
  railUpdate,
  openProjectSession,
  openSessionRef
}) {
  const splitTitle = useMemo(() => {
    const hit = splitId ? findSessionRecord([sessions, ...Object.values(projectSessions)], splitId) : null;
    return hit ? prettyTitle(hit.title) : '';
  }, [splitId, sessions, projectSessions]);

  const splitAskCards = useMemo(
    () => (splitId ? askCards.filter((c) => c?.sessionId === splitId) : []),
    [askCards, splitId]
  );

  const openRailLauncherFor = (sid) => {
    if (sid == null) return;
    setRailCollapsedFor(sid, false);
    railUpdate(sid, (cur) => openLauncherTab(cur));
    setFocusedPane(String(sid) === String(splitIdRef.current) ? 'split' : 'main');
  };
  const openRailLauncher = () => openRailLauncherFor(activeId);

  const splitSession = async (s, p = null) => {
    const sid = String(s?.id || '');
    if (!sid || sid === splitIdRef.current) return;
    const mobile = typeof window !== 'undefined' && !!window.__FC_MOBILE__;
    if (!canSplitWith({ activeId: activeIdRef.current, sessionId: sid, mobile })) {
      if (mobile && sid !== String(activeIdRef.current || '')) {
        if (p) await openProjectSession(p, s);
        else await openSessionRef.current?.(sid);
      }
      return;
    }
    if (pageRef.current !== 'chat') setPage('chat');
    setSplitId(sid);
    setFocusedPane('split');
  };

  const splitDrop = {
    onDragEnter: (e) => {
      if (!isSplitDrag(e.dataTransfer)) return;
      e.preventDefault();
      splitDragDepth.current += 1;
      setSplitDrag(true);
    },
    onDragOver: (e) => {
      if (!isSplitDrag(e.dataTransfer)) return;
      e.preventDefault();
      if (e.dataTransfer) e.dataTransfer.dropEffect = 'copy';
    },
    onDragLeave: (e) => {
      if (!isSplitDrag(e.dataTransfer)) return;
      splitDragDepth.current = Math.max(0, splitDragDepth.current - 1);
      if (splitDragDepth.current === 0) setSplitDrag(false);
    },
    onDrop: (e) => {
      if (!isSplitDrag(e.dataTransfer)) return;
      e.preventDefault();
      splitDragDepth.current = 0;
      setSplitDrag(false);
      const sid = splitIdFromDrop(e.dataTransfer);
      if (sid) void splitSession({ id: sid });
    }
  };

  return { splitTitle, splitAskCards, splitSession, splitDrop, openRailLauncherFor, openRailLauncher };
}
