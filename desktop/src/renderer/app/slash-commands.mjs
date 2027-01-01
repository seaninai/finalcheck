import { unwrapIpc } from '../lib/app-runtime-helpers.mjs';
import { parseWakeCommand, formatEvery } from '../lib/app-helpers.mjs';
import {
  formatDurableRunList,
  formatWakeupNotice,
  formatWatchListNotice,
  formatWatchStopNotice
} from './app-helpers.mjs';

export async function runLongCommand({
  y,
  typedRaw,
  sendProjectId,
  sessCfg,
  activeIdRef,
  planModesRef,
  queued,
  input,
  setInput,
  setMessages,
  createSessionForSend,
  t
}) {
  let sid = activeIdRef.current;
  const report = (content) => {
    if (activeIdRef.current === sid) {
      setMessages((prev) => [...prev, { role: 'notice', content, local: true }]);
    }
  };
  if (!y.durableRuns) {
    report(t('请先打开桌面端会话'));
    return;
  }
  const goal = typedRaw.slice(5).trim();
  const control = /^(resume|cancel)\s+(\S+)$/i.exec(goal);
  const action = goal.toLowerCase() === 'list' ? 'list' : control?.[1].toLowerCase() || 'enqueue';
  if (!goal) {
    report(t('用法：/long 任务目标 · /long list · /long cancel 任务 ID · /long resume 任务 ID（先核对已执行步骤）'));
    return;
  }
  try {
    if (!sid && action !== 'enqueue') {
      report(t('请先打开一个会话'));
      return;
    }
    if (!sid) {
      sid = await createSessionForSend(sendProjectId, true);
      if (y.sessions?.setModel) await y.sessions.setModel(sid, sessCfg);
    }
    const response = unwrapIpc(await y.durableRuns(sid, action, control?.[2] || goal, !!planModesRef.current[sid]));
    if (response?.error) throw new Error(response.error);
    if (!queued && activeIdRef.current === sid) {
      setInput((current) => (current === input ? '' : current));
    }
    if (action === 'list') {
      report(formatDurableRunList(response?.items) || t('本会话没有持久任务'));
    } else {
      report(action === 'cancel'
        ? t('已取消持久任务：{id}', { id: response.item.id })
        : t('已加入持久任务：{id}', { id: response.item.id }));
    }
  } catch (error) {
    report(String(error?.message || error));
  }
}

export function runWakeCommand({ y, activeId, typedRaw, setMessages, t }) {
  if (!activeId) {
    setMessages((prev) => [...prev, { role: 'notice', content: t('请先打开一个会话，再设定时唤醒') }]);
    return;
  }
  const parsed = parseWakeCommand(typedRaw);
  if (!parsed.ok) {
    setMessages((prev) => [...prev, { role: 'notice', content: parsed.error }]);
    return;
  }
  void (async () => {
    try {
      const r = await y.wakeups?.add({
        sessionId: activeId,
        prompt: parsed.prompt,
        delay: parsed.delay,
        repeat: parsed.repeat
      });
      if (!r || r.ok === false) {
        setMessages((prev) => [...prev, { role: 'notice', content: t('定时唤醒没建成：{msg}', { msg: String(r?.error || t('未知错误')) }) }]);
        return;
      }
      setMessages((prev) => [...prev, { role: 'notice', content: formatWakeupNotice(r.item, parsed, t) }]);
    } catch (e) {
      setMessages((prev) => [...prev, { role: 'notice', content: t('定时唤醒没建成：{msg}', { msg: String(e?.message || e) }) }]);
    }
  })();
}

export async function runWatchList({ y, activeId, setMessages, t }) {
  const r = await y.listeners?.list(activeId);
  if (!r || r.ok === false) {
    setMessages((prev) => [...prev, { role: 'notice', content: t('拿不到监听器列表：{msg}', { msg: String(r?.error || t('未知错误')) }) }]);
    return;
  }
  setMessages((prev) => [...prev, { role: 'notice', content: formatWatchListNotice(r.items, t, formatEvery) }]);
}

export async function runWatchStop({ y, activeId, parsed, setMessages, t }) {
  let removed = 0;
  let error = '';
  if (parsed.id === 'all') {
    const listed = await y.listeners?.list(activeId);
    const ids = (Array.isArray(listed?.items) ? listed.items : [])
      .filter((it) => it.sessionId === activeId)
      .map((it) => it.id);
    for (const id of ids) {
      const one = await y.listeners?.remove(id);
      if (one?.ok === false) error = String(one.error || '');
      else removed += 1;
    }
  } else {
    const one = await y.listeners?.remove(parsed.id);
    if (one?.ok === false) error = String(one.error || '');
    else removed = 1;
  }
  setMessages((prev) => [...prev, { role: 'notice', content: formatWatchStopNotice(parsed, removed, error, t) }]);
}
