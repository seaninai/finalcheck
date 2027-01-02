import { useEffect } from 'react';
import { ZOOM_EVENT } from '../components/ZoomSettings.jsx';
import { zoomActionForKey } from '../lib/zoom-keys.mjs';
import { OPEN_STEP_EVENT } from '../lib/spawn-agent.mjs';
import { OPEN_ARTIFACT_EVENT } from '../lib/tool-images.mjs';

export function useAppShortcuts({
  y,
  menu,
  providerMenu,
  rowMenu,
  modelMenuRef,
  rowMenuRef,
  setMenu,
  setEffortPos,
  setProviderMenu,
  setRowMenu,
  setMoveOpen,
  activeIdRef,
  setRailCollapsedFor,
  openStepRef,
  openArtifactRef
}) {
  useEffect(() => {
    if (menu !== 'model') {
      setEffortPos(null);
      setProviderMenu(false);
    }
  }, [menu]);

  useEffect(() => {
    const onKey = (e) => {
      if ((e.ctrlKey || e.metaKey) && String(e.key).toLowerCase() === 't') {
        e.preventDefault();
        setMenu((m) => (m === 'model' ? null : 'model'));
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);

  useEffect(() => {
    if (window.__FC_MOBILE__ || !y?.windowCtl) return undefined;
    const isMac = /Mac/i.test(navigator.platform || '');
    const onKey = (e) => {
      const action = zoomActionForKey(e, isMac);
      if (!action) return;
      e.preventDefault();
      y.windowCtl(action).then(() => window.dispatchEvent(new Event(ZOOM_EVENT))).catch(() => {});
    };
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  }, [y]);

  useEffect(() => {
    if (!menu && !providerMenu && !rowMenu) return undefined;
    const onDown = (e) => {
      if (menu === 'model' && modelMenuRef.current && !modelMenuRef.current.contains(e.target)) {
        setMenu(null);
        setProviderMenu(false);
      } else if ((menu === 'perm' || menu === 'context') && !e.target?.closest?.('[data-composer-menu]')) {
        setMenu(null);
      }
      if (rowMenu && rowMenuRef.current && !rowMenuRef.current.contains(e.target)) {
        setRowMenu(null);
        setMoveOpen(false);
      }
    };
    const onKey = (e) => {
      if (e.key !== 'Escape') return;
      setMenu(null);
      setProviderMenu(false);
      setRowMenu(null);
      setMoveOpen(false);
    };
    document.addEventListener('mousedown', onDown, true);
    window.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('mousedown', onDown, true);
      window.removeEventListener('keydown', onKey);
    };
  }, [menu, providerMenu, rowMenu]);

  useEffect(() => {
    const onOpen = (ev) => {
      if (ev?.detail?.id) openStepRef.current(ev.detail);
    };
    window.addEventListener(OPEN_STEP_EVENT, onOpen);
    return () => window.removeEventListener(OPEN_STEP_EVENT, onOpen);
  }, []);

  useEffect(() => {
    const onOpen = (ev) => {
      const p = ev?.detail?.path;
      if (!p) return;
      const sid = activeIdRef.current;
      if (sid == null) return;
      setRailCollapsedFor(sid, false);
      openArtifactRef.current?.(p, sid);
    };
    window.addEventListener(OPEN_ARTIFACT_EVENT, onOpen);
    return () => window.removeEventListener(OPEN_ARTIFACT_EVENT, onOpen);
  }, []);
}
