// 队列卡片操作（Steer / 取回编辑 / 立即发送 / 移除）与消息编辑/文件回退 Hook（从 App.jsx 抽离）
import { t } from '../i18n/core.mjs';
import { removeById, moveToInput, planSteer, insertUserBubble } from './queue-steer.mjs';
import { baseName, countLines, nextPasteId } from './app-helpers.mjs';

/** 合并新附件预览列表（按 path 去重，保留原有顺序）。 */
export function mergeAttachmentPreviews(existing = [], incoming = []) {
  const prev = Array.isArray(existing) ? existing : [];
  const next = Array.isArray(incoming) ? incoming : [];
  if (!next.length) return prev;
  const have = new Set(prev.map((a) => a?.path));
  return [...prev, ...next.filter((a) => a && !have.has(a.path))];
}

/** 统计回退计划里实际可恢复或删除的文件数。 */
export function countRestorableFiles(plan) {
  return (plan?.files || []).filter((f) => f && (f.action === 'restore' || f.action === 'delete')).length;
}

export function useQueueAndRewind({
  y,
  activeId,
  activeIdRef,
  queueBySession,
  setQueueBySession,
  messages,
  setMessages,
  runningIds,
  stoppingIds,
  setSteeringIds,
  inflightRef,
  stoppingRef,
  runsRef,
  pumpingRef,
  steerRef,
  sendRef,
  inputRef,
  input = '',
  setInput,
  attachments,
  setAttachments,
  pastedBlocks,
  setPastedBlocks,
  editing,
  setEditing,
  rewindBox,
  setRewindBox,
  setMenu,
  scrollDown,
  pushNotice,
  stop
}) {
  // ---- 队列卡片操作：Steer（中断当前回合并用这条消息重开）/ 取回编辑 / 移除 ----
  const removeQueueItem = (id) => {
    if (!activeId) return;
    setQueueBySession((prev) => ({ ...prev, [activeId]: removeById(prev[activeId], id) }));
  };

  const moveQueueItemToInput = (id) => {
    const sid = activeId;
    if (!sid) return;
    const { item } = moveToInput(queueBySession[sid] || [], id);
    if (!item) return;
    setQueueBySession((prev) => ({ ...prev, [sid]: removeById(prev[sid], id) }));
    if (item.text) setInput((prev) => (prev.trim() ? prev.replace(/\s+$/, '') + '\n' + item.text : item.text));
    if (item.pasted?.length) {
      setPastedBlocks((prev) => [...prev, ...item.pasted.map((text) => ({ id: nextPasteId(), text, lines: countLines(text), expanded: false }))]);
    }
    if (item.previews?.length) {
      setAttachments((prev) => mergeAttachmentPreviews(prev, item.previews));
    }
    requestAnimationFrame(() => inputRef.current?.focus());
  };

  // 手动发送某条排队消息：停止/报错收尾后队列不再自动发，这条路径就是「点发送」。
  // 只发这一条，不打断任何回合；与自动泵共用 pumpingRef，避免同一拍抢队首。
  const sendQueueItemNow = (id) => {
    const sid = activeIdRef.current ?? activeId;
    if (!sid) return;
    const item = (queueBySession[sid] || []).find((x) => x && x.id === id);
    if (!item) return;
    if (runningIds[sid] || stoppingIds[sid] || inflightRef.current.has(sid)) {
      pushNotice(t('当前回合仍在运行，无法立即发送排队消息（可等它结束或点停止）'));
      return;
    }
    pumpingRef.current = true;
    setQueueBySession((prev) => ({ ...prev, [sid]: removeById(prev[sid], id) }));
    Promise.resolve().then(() => sendRef.current?.(item)); // send 的 finally 会释放 pumpingRef
  };

  // 等旧回合真正收尾：sendOnce 的 finally 会清 inflightRef/stoppingRef/runsRef。
  const waitTurnSettled = async (sid, timeoutMs = 8000) => {
    const t0 = Date.now();
    while (inflightRef.current.has(sid) || stoppingRef.current.has(sid) || runsRef.current.has(sid)) {
      if (Date.now() - t0 >= timeoutMs) return false;
      await new Promise((r) => setTimeout(r, 40));
    }
    return true;
  };

  // Steer：排队项立刻作为「用户消息」上屏 → 中断当前回合 → 用同一条消息重开一个回合。
  const steerQueueItem = async (item) => {
    const sid = activeIdRef.current ?? activeId;
    const note = (content) => {
      if (activeIdRef.current !== sid) return;
      setMessages((prev) => [...prev, { role: 'notice', content }]);
    };
    if (!sid || !item) return;
    if (steerRef.current.has(sid)) return;
    if (stoppingRef.current.has(sid)) return;
    const plan = planSteer(queueBySession[sid] || [], messages, item.id);
    if (!plan.item) return;
    if (!plan.text) { note(t('这条排队消息是空的，无法 Steer')); return; }
    steerRef.current.add(sid);
    setSteeringIds((prev) => ({ ...prev, [sid]: true }));
    setMessages((prev) => insertUserBubble(prev, plan.text));
    scrollDown();
    setQueueBySession((prev) => ({ ...prev, [sid]: removeById(prev[sid], item.id) }));
    try {
      if (runningIds[sid] || stoppingIds[sid] || inflightRef.current.has(sid)) await stop();
      if (!(await waitTurnSettled(sid))) {
        note(t('旧回合没有及时停止，这条消息已保留在对话里；等它停下来后请手动重发'));
        return;
      }
      if (activeIdRef.current !== sid) return;
      const p = sendRef.current?.({ text: item.text || '', pasted: item.pasted || [], previews: item.previews || [] });
      if (p?.catch) p.catch(() => {});
    } catch (e) {
      note(t('Steer 失败：{msg}（这条消息已保留在对话里）', { msg: e?.message || e }));
    } finally {
      steerRef.current.delete(sid);
      setSteeringIds((prev) => { if (!prev[sid]) return prev; const n = { ...prev }; delete n[sid]; return n; });
    }
  };

  // 编辑历史用户消息：回填输入框；发送时先把会话回退到该条之前
  const startEdit = (index, text, keepTurns, files = []) => {
    setEditing({ index, keepTurns, prevInput: input, prevAttachments: attachments, prevPasted: pastedBlocks });
    if (activeId && y?.checkpointPlan) {
      const sid = activeId;
      y.checkpointPlan(sid, keepTurns).then((plan) => {
        const n = countRestorableFiles(plan);
        setEditing((e) => (e && e.index === index && activeIdRef.current === sid ? { ...e, restorable: n } : e));
      }).catch(() => {});
    }
    setInput(text);
    setAttachments((files || []).map((p) => ({ path: p, name: baseName(p), preview: null })));
    setMenu(null);
    requestAnimationFrame(() => inputRef.current?.focus());
  };

  // 用户消息上的「恢复文件到这条消息之前」：先出计划给用户看，确认后执行（对话不动）
  const openRewindFiles = async (keepTurns) => {
    if (!activeId || !y?.checkpointPlan) return;
    const sid = activeId;
    setRewindBox({ sid, keepTurns, loading: true });
    try {
      const plan = await y.checkpointPlan(sid, keepTurns);
      setRewindBox((b) => (b && b.sid === sid ? { ...b, loading: false, plan } : b));
    } catch (e) {
      setRewindBox((b) => (b && b.sid === sid ? { ...b, loading: false, error: String(e?.message || e) } : b));
    }
  };

  const confirmRewindFiles = async () => {
    const box = rewindBox;
    if (!box) return;
    if (runningIds[box.sid]) { setRewindBox({ ...box, error: t('这个会话还在运行，先停止再恢复文件') }); return; }
    setRewindBox({ ...box, applying: true, error: '' });
    try {
      const r = await y.checkpointRestore(box.sid, box.keepTurns);
      if (r?.error) setRewindBox({ ...box, applying: false, error: String(r.error) });
      else {
        setRewindBox({ ...box, applying: false, result: r });
        pushNotice(t('已恢复 {r} 个、删除 {d} 个文件', { r: r.restored || 0, d: r.deleted || 0 }) + (r.failed ? t('，{n} 个失败', { n: r.failed }) : ''));
      }
    } catch (e) {
      setRewindBox({ ...box, applying: false, error: String(e?.message || e) });
    }
  };

  const cancelEdit = () => {
    setAttachments(editing?.prevAttachments || []);
    setPastedBlocks(editing?.prevPasted || []);
    setInput(editing?.prevInput || '');
    setEditing(null);
  };

  // 消息区的「编辑并从这条重开」：粘贴块也要一起回填（先回填正文与附件，再放粘贴块）
  const editMessage = (index, text, keepTurns, files, pasted) => {
    startEdit(index, text, keepTurns, files);
    if (pasted?.length) {
      setPastedBlocks(pasted.map((x) => ({ id: nextPasteId(), text: x, lines: countLines(x), expanded: false })));
    } else {
      setPastedBlocks([]);
    }
  };

  return {
    removeQueueItem,
    moveQueueItemToInput,
    sendQueueItemNow,
    waitTurnSettled,
    steerQueueItem,
    startEdit,
    openRewindFiles,
    confirmRewindFiles,
    cancelEdit,
    editMessage
  };
}
