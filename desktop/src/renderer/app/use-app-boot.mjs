import { useEffect, useState } from 'react';
import { resolveLanguage, setLanguage } from '../i18n/core.mjs';
import { applyThemeToDocument, normalizeTheme, writeCachedTheme } from '../lib/theme.mjs';
import { modelIdsOf, needsFirstRunSetup } from '../lib/app-helpers.mjs';
import { CTX_REFRESH_MS } from './app-helpers.mjs';

export function useAppBoot({
  y,
  page,
  theme,
  cfg,
  cfgLoaded,
  activeId,
  activeIdRef,
  messagesRef,
  inputRef,
  setBooted,
  setCfg,
  setCfgLoaded,
  setPermMode,
  setThemeState,
  setSkills,
  setSessCfg,
  setPage,
  writeCtxStats,
  refreshProjects,
  activateProject,
  refreshSessions,
  firstOpenable,
  openSessionRef
}) {
  const [setupDismissed, setSetupDismissed] = useState(() => {
    try { return localStorage.getItem('fc.setupSkipped') === '1'; } catch { return false; }
  });

  useEffect(() => {
    if (!y) { setBooted(true); return; }
    (async () => {
      const plist = await refreshProjects();
      const curId = await y.projects?.current?.();
      const p = plist.find((x) => x.id === curId) || plist[0] || null;
      if (p) {
        try { await y.projects.select(p.id); activateProject(p.id); } catch { /* 忽略 */ }
        const list = await refreshSessions(p.id);
        const pick = firstOpenable(list);
        if (pick) await openSessionRef.current?.(pick.id, p.id);
      }
      setBooted(true);
    })();
    Promise.resolve(y.getConfig?.())
      .then((c) => {
        setCfg(c || null);
        setPermMode(c?.permissionMode === 'full' ? 'full' : 'ask');
        setLanguage(resolveLanguage(c?.language, navigator.language));
        setThemeState(normalizeTheme(c?.theme));
      })
      .catch(() => {})
      .finally(() => setCfgLoaded(true));
    y.skillsList?.().then((list) => setSkills(Array.isArray(list) ? list : [])).catch(() => {});
  }, []);

  useEffect(() => {
    if (page !== 'chat' || !y) return;
    y.getConfig?.().then((c) => {
      setCfg(c);
      setPermMode(c?.permissionMode === 'full' ? 'full' : 'ask');
      setLanguage(resolveLanguage(c?.language, navigator.language));
      setThemeState(normalizeTheme(c?.theme));
    }).catch(() => {});
  }, [page]);

  useEffect(() => {
    applyThemeToDocument(document, theme);
    writeCachedTheme(typeof localStorage !== 'undefined' ? localStorage : null, theme);
  }, [theme]);

  const needsSetup = needsFirstRunSetup(cfg);
  useEffect(() => {
    if (!cfgLoaded || needsSetup) return;
    setSetupDismissed(false);
    try { localStorage.removeItem('fc.setupSkipped'); } catch { /* 忽略 */ }
  }, [cfgLoaded, needsSetup]);
  const showSetup = !!y && cfgLoaded && !setupDismissed && needsSetup;

  const skipSetup = () => {
    setSetupDismissed(true);
    try { localStorage.setItem('fc.setupSkipped', '1'); } catch { /* 忽略 */ }
  };

  const finishSetup = (nextCfg, provider) => {
    setCfg(nextCfg || null);
    setSetupDismissed(true);
    try { localStorage.removeItem('fc.setupSkipped'); } catch { /* 忽略 */ }
    setSessCfg({
      providerId: provider?.id || '',
      model: modelIdsOf(provider)[0] || '',
      effort: nextCfg?.thinkingEffort || cfg?.thinkingEffort || 'max'
    });
    setPage('chat');
    requestAnimationFrame(() => inputRef.current?.focus());
  };

  useEffect(() => {
    if (!y?.contextStats) return undefined;
    const id = setInterval(() => {
      if (typeof document !== 'undefined' && document.hidden) return;
      const msgs = messagesRef.current;
      if (!Array.isArray(msgs) || !msgs.length) return;
      const sid = activeIdRef.current;
      y.contextStats({ messages: msgs.filter((m) => !m.steer), sessionId: sid })
        .then((s) => writeCtxStats(sid, s)).catch(() => {});
    }, CTX_REFRESH_MS);
    return () => clearInterval(id);
  }, [y, activeId, writeCtxStats]);

  return { showSetup, skipSetup, finishSetup };
}
