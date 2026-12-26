// 0.43.0 分屏会话：把另一个会话拉到当前对话右侧（仿 ZCode 分栏）。
//
// 设计边界（刻意不碰主对话）：
//   · 主对话那一整套状态仍在 App.jsx，这里是一个**自包含**的第二栏：自己读历史、自己订阅
//     本会话的 token/事件、自己发送。这样不用把 App 的单会话状态改成多会话矩阵（那是重写）。
//   · App 用 key={会话 id} 挂载：换一条会话分屏 = 整个组件重建。上一条会话还没返回的异步结果
//     随旧实例一起作废（aliveRef 再也不会变回 true），不会写进新会话——这类「串台」靠结构杜绝，
//     不靠在每个 await 后面记得做判断。
//   · 支持文字 + 附件 + 回合中途的提问卡。不提供：「编辑并从这条重开」（没有回退语义）、
//     「/ 命令与技能」菜单（展开逻辑只在主对话里，这里选了也只是当普通文字发出去）、Steer。
//     命令审批条仍是全局的（主对话输入框上方那条，带「来自会话」），这里不重复画。
//   · 排队消息和主对话存同一份盘（sessions.queueSave / queueGet）：关掉分屏、换成别的会话都不丢；
//     重新打开时恢复成「待发送」，点「发送」才会发。停止 / 报错收尾后队列不再自动发（和主对话同规矩）。
//   · 窄窗口由 CSS 容器查询整体隐藏（见 styles.css 的 .fc-split-pane），组件不卸载，草稿和队列都还在。
import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { t } from '../i18n/core.mjs';
import { useLanguage } from '../i18n/index.jsx';
import { buildSendHistory } from '../lib/interrupted-digest.mjs';
import { hasSendableContent } from '../lib/send-gate.mjs';
import { applyAgentEvent, mergeTraceIntoEvents } from '../lib/process-events.mjs';
import { filterAskCardsByTrace, hideAskTracesForCards } from '../lib/ask-cards.mjs';
import { createFlag } from '../lib/flag-store.mjs';
import { mergeRunningRun } from '../lib/session-restore.mjs';
import { countLines, nextPasteId } from '../lib/app-helpers.mjs';
import { makeQueueItem, restoreQueueItems } from '../lib/split-view.mjs';
import MessageList from '../components/MessageList.jsx';
import Composer from '../components/Composer.jsx';

const EMPTY_MODEL = Object.freeze({ providerId: '', model: '', effort: '' });

/** 主进程 readAgentRunState 返回 { runId, seq, ... }（无 .running 字段），同时兼容 unwrapIpc / 测试假值 */
function readRunSnapshot(rs) {
  if (!rs || typeof rs !== 'object') return null;
  const inner = rs.data && typeof rs.data === 'object' ? rs.data : rs;
  return (inner.runId || inner.running === true) ? inner : null;
}

function isSessionRunningError(r) {
  if (!r || typeof r !== 'object') return false;
  if (r.code === 'SESSION_RUNNING') return true;
  return /还在运行|still running/i.test(String(r.error || ''));
}

function mapHistoryMessage(m) {
  return {
    role: m.role, id: m.id ?? null, content: m.content ?? '',
    error: m.error ?? null, interrupted: !!m.interrupted,
    trace: Array.isArray(m.trace) ? m.trace : [], workedMs: m.workedMs ?? null,
    reasoning: m.reasoning ?? '', source: m.source, model: m.model ?? null,
    ...(m.kind ? { kind: m.kind } : {})
  };
}

function SplitChatPane({
  y, sessionId, title = '', providers = [], cfg = null, setCfg = null,
  permMode = 'ask', setPermMode = null,
  askCards = [], onAskUserAnswer = null,
  onSwitch = null, onClose = null, onGoSettings = null, onOpenArtifact = null, onSettled = null,
  onOpenRail = null, onFocus = null, artifactPath = null, widthPx = null,
  hidden = false
}) {
  useLanguage();
  const [messages, setMessages] = useState([]);
  const [loadedTitle, setLoadedTitle] = useState('');
  const [input, setInput] = useState('');
  const [attachments, setAttachments] = useState([]);
  const [pastedBlocks, setPastedBlocks] = useState([]);
  // 模型配置跟会话走：每条会话从盘上读自己的，发送时才落盘
  const [sessCfg, setSessCfg] = useState(EMPTY_MODEL);
  const [planMode, setPlanMode] = useState(false);
  const [menu, setMenu] = useState(null);
  const [providerMenu, setProviderMenu] = useState(false);
  const [effortPos, setEffortPos] = useState(null);
  const [slashIndex, setSlashIndex] = useState(0);
  const [dragging, setDragging] = useState(false);
  const [queueItems, setQueueItems] = useState([]);
  // 停止 / 报错收尾后把队列扣住：不再自动发下一条，等用户点「发送」
  const [held, setHeld] = useState(false);
  const [pending, setPending] = useState(false);
  const [externalRun, setExternalRun] = useState(false);
  const [note, setNote] = useState('');
  const [openWorkflowRaw, setOpenWorkflowRaw] = useState(null);

  const inputRef = useRef(null);
  const modelMenuRef = useRef(null);
  const aliveRef = useRef(true);
  const pendingRef = useRef(false);
  const extRunRef = useRef(false);
  const heldRef = useRef(false);
  const messagesRef = useRef([]);
  const queueRef = useRef([]);
  const queueDirtyRef = useRef(false); // 队列被这边改过 → 下一次提交落盘（没改过不写，免得把盘上的清掉）
  const sendNowRef = useRef(null);
  const scrollRef = useRef(null);
  const stickRef = useRef(true);
  const jumpingRef = useRef(false);
  const jumpFlagRef = useRef(null);
  if (!jumpFlagRef.current) jumpFlagRef.current = createFlag(false);

  useEffect(() => { messagesRef.current = messages; }, [messages]);
  useEffect(() => { queueRef.current = queueItems; }, [queueItems]);
  useEffect(() => { heldRef.current = held; }, [held]);

  // 读档。注意主进程每次 open 都会跑一遍 SessionStart 钩子，所以这里**不做定时轮询**：
  // 只在打开、自己发完、别的入口把这条会话的回合跑完时各读一次。
  const load = useCallback(async () => {
    if (!y?.sessions?.open || !sessionId || pendingRef.current) return null;
    try {
      const s = await y.sessions.open(sessionId);
      if (!aliveRef.current || pendingRef.current) return null;
      setLoadedTitle(typeof s?.title === 'string' ? s.title : '');
      const mc = s?.modelConfig || {};
      setSessCfg((prev) => (prev.providerId || prev.model
        ? prev
        : { providerId: mc.providerId || '', model: mc.model || '', effort: mc.effort || '' }));
      const next = (Array.isArray(s?.messages) ? s.messages : []).map(mapHistoryMessage);
      // 引用在这里同步刷新：紧跟其后的排队发送要拿这份新历史拼上下文，等不到 React 提交 effect
      // （上一版只 setMessages，外部回合一结束就用「落盘前的旧历史」把队首发出去了）
      messagesRef.current = next;
      setMessages(next);
      return next;
    } catch { return null; /* 读档失败：保留现有内容 */ }
  }, [y, sessionId]);

  /** 队列有改动：改状态并标记落盘 */
  const updateQueue = useCallback((fn) => {
    queueDirtyRef.current = true;
    setQueueItems(fn);
  }, []);
  // 队列落盘：只在被这边改过时写（没改过不写，否则挂载那一下会用空队列把盘上存的清掉）
  useEffect(() => {
    if (!queueDirtyRef.current) return;
    queueDirtyRef.current = false;
    const save = y?.sessions?.queueSave;
    if (!save || !sessionId) return;
    try { Promise.resolve(save(sessionId, queueRef.current)).catch(() => { /* 存不了也不挡对话 */ }); } catch { /* 同上 */ }
  }, [queueItems, y, sessionId]);

  const pumpQueue = useCallback(() => {
    if (!aliveRef.current || pendingRef.current || extRunRef.current || heldRef.current) return;
    const list = queueRef.current;
    // 恢复出来的「待发送」不自动发，等用户点发送
    if (!list.length || list[0]?.hold) return;
    const [head, ...rest] = list;
    queueRef.current = rest;
    updateQueue(() => rest);
    if (head && typeof sendNowRef.current === 'function') void sendNowRef.current(head);
  }, [updateQueue]);

  // 别处起的回合（Super-Agent 派的活、手机上发的）结束了：重读历史，再放行排队消息
  const settleExternal = useCallback(async () => {
    extRunRef.current = false;
    setExternalRun(false);
    await load();
    if (!aliveRef.current) return;
    onSettled?.();
    pumpQueue();
  }, [load, onSettled, pumpQueue]);

  // 打开分屏会话：读历史 → 恢复排队消息 → 看主进程里是否已有进行中的回合
  useEffect(() => {
    aliveRef.current = true;
    void (async () => {
      if (y?.sessions?.queueGet) {
        try {
          const restored = restoreQueueItems(await y.sessions.queueGet(sessionId));
          if (!aliveRef.current) return;
          if (restored.length) {
            queueRef.current = restored;
            setQueueItems(restored);
          }
        } catch { /* 读不到就当没有 */ }
      }
      await load();
      if (!aliveRef.current || !y?.agentRunState) return;
      try {
        const rs = await y.agentRunState(sessionId);
        if (!aliveRef.current || pendingRef.current) return;
        const snap = readRunSnapshot(rs);
        if (!snap) return;
        extRunRef.current = true;
        setExternalRun(true);
        // 实时流叠回历史：磁盘末尾那条 pending 回复原位替换，不再多画一条（也不误标「已停止」）
        setMessages((prev) => mergeRunningRun(prev, snap, { stopped: !!snap.stopping }).messages);
      } catch { /* 忽略 */ }
    })();
    return () => { aliveRef.current = false; };
  }, [load, y, sessionId]);

  // 流式 token：只认本会话
  useEffect(() => {
    if (!y?.onAgentToken || !sessionId) return undefined;
    return y.onAgentToken((p) => {
      const sid = p && typeof p === 'object' ? p.sessionId : null;
      if (!sid || sid !== sessionId) return;
      const txt = typeof p.text === 'string' ? p.text : '';
      if (!txt) return;
      setMessages((prev) => {
        const next = [...prev];
        const last = next[next.length - 1];
        if (!last || last.role !== 'assistant' || !last.streaming) return prev;
        next[next.length - 1] = { ...last, content: (last.content || '') + txt };
        return next;
      });
    });
  }, [y, sessionId]);

  // 实时事件：run-started / run-settled / plan-mode / 工具与思考
  useEffect(() => {
    if (!y?.onAgentEvent || !sessionId) return undefined;
    return y.onAgentEvent((p) => {
      const sid = p && typeof p === 'object' ? p.sessionId : null;
      const ev = p && typeof p === 'object' ? p.ev : p;
      if (!sid || sid !== sessionId || !ev?.kind) return;
      if (ev.kind === 'run-started') {
        if (!pendingRef.current) {
          extRunRef.current = true;
          setExternalRun(true);
          setMessages((prev) => {
            const last = prev[prev.length - 1];
            if (last?.role === 'assistant' && last.streaming) return prev;
            return [...prev, { role: 'assistant', content: '', streaming: true, events: [], startedAt: Date.now() }];
          });
        }
        return;
      }
      if (ev.kind === 'run-settled') {
        // 自己发的回合：等 agentChat 回包再收尾（那时才有取消 / 报错结果）
        if (!pendingRef.current) void settleExternal();
        return;
      }
      if (ev.kind === 'plan-mode') {
        if (ev.active === false) setPlanMode(false); // 计划批准后主进程通知：开关跟着关掉
        return;
      }
      setMessages((prev) => {
        const next = [...prev];
        const last = next[next.length - 1];
        if (!last || last.role !== 'assistant' || !last.streaming) return prev;
        next[next.length - 1] = applyAgentEvent(last, ev);
        return next;
      });
    });
  }, [y, sessionId, settleExternal]);

  // 兜底：别处的回合漏收一次 run-settled（比如「撞上运行中」的回包到来之前它就结束了），
  // 面板不能永远「忙」。和 Super-Agent 页同一做法：外部回合期间 1.5 秒查一次运行状态。
  useEffect(() => {
    if (!externalRun || !y?.agentRunState) return undefined;
    const timer = setInterval(() => {
      void (async () => {
        try {
          const rs = await y.agentRunState(sessionId);
          if (!aliveRef.current || pendingRef.current || !extRunRef.current) return;
          if (!readRunSnapshot(rs)) await settleExternal();
        } catch { /* 忽略 */ }
      })();
    }, 1500);
    return () => clearInterval(timer);
  }, [externalRun, y, sessionId, settleExternal]);

  const sendNow = useCallback(async (payload) => {
    if (!payload?.finalText || !y?.agentChat || !sessionId) return;
    if (pendingRef.current || extRunRef.current) {
      updateQueue((prev) => [...prev, payload]);
      return;
    }
    setNote('');
    pendingRef.current = true;
    setPending(true);
    const outcome = { held: false };
    try {
      if (y.sessions?.setModel && (sessCfg.providerId || sessCfg.model || sessCfg.effort)) {
        await y.sessions.setModel(sessionId, sessCfg).catch(() => {});
        if (!aliveRef.current) return;
      }
      const history = buildSendHistory(messagesRef.current);
      const wire = [...history.wire, { role: 'user', content: payload.finalText }];
      const startedAt = Date.now();
      setMessages((prev) => [
        ...prev,
        { role: 'user', content: payload.finalText },
        { role: 'assistant', content: '', streaming: true, events: [], startedAt }
      ]);
      const r = await y.agentChat(wire, [], sessionId, { planMode });
      if (!aliveRef.current) return;
      if (isSessionRunningError(r)) {
        // 别处刚好起了一个回合：撤回刚画的两条，消息排到队首，等那个回合结束再发
        setMessages((prev) => prev.slice(0, -2));
        extRunRef.current = true;
        setExternalRun(true);
        updateQueue((prev) => [payload, ...prev]);
        return;
      }
      if (r?.error && !r.cancelled) setNote(String(r.error));
      setMessages((prev) => {
        const next = [...prev];
        const last = next[next.length - 1];
        if (!last || last.role !== 'assistant' || !last.streaming) return prev;
        const events = mergeTraceIntoEvents(last.events || [], r?.trace || [], r?.workedMs, { interrupted: !!(r?.cancelled || r?.error) });
        next[next.length - 1] = {
          ...last,
          streaming: false,
          content: r?.cancelled ? (r.partialContent || last.content || '') : (r?.answer || last.content || ''),
          error: r?.error && !r?.cancelled ? String(r.error) : null,
          interrupted: !!r?.cancelled,
          trace: r?.trace || [],
          events,
          workedMs: r?.workedMs ?? (Date.now() - startedAt),
          reasoning: r?.reasoning || ''
        };
        return next;
      });
      // 停止 / 报错收尾：排队里的消息不再自动发（和主对话同一规矩）
      outcome.held = !!(r?.cancelled || r?.error);
      // 先放开「正在发送」再读档：否则 load 会被挡回，回合中主进程落的 notice 要到重开才出现
      pendingRef.current = false;
      setPending(false);
      await load();
      if (aliveRef.current) onSettled?.();
    } catch (e) {
      if (!aliveRef.current) return;
      outcome.held = true;
      setMessages((prev) => {
        const next = [...prev];
        const last = next[next.length - 1];
        if (last?.role === 'assistant' && last.streaming) {
          next[next.length - 1] = {
            ...last, streaming: false,
            error: t('发送失败：{msg}（消息未发出，可直接重试）', { msg: String(e?.message || e) })
          };
        }
        return next;
      });
    } finally {
      pendingRef.current = false;
      if (aliveRef.current) {
        setPending(false);
        setHeld(outcome.held);
        if (!outcome.held) setTimeout(() => pumpQueue(), 20);
      }
    }
  }, [y, sessionId, sessCfg, planMode, load, pumpQueue, updateQueue, onSettled]);

  useEffect(() => { sendNowRef.current = sendNow; }, [sendNow]);

  // 贴底跟随（用户往上翻时不抢滚动条）
  useEffect(() => {
    const el = scrollRef.current;
    if (!el || hidden || !stickRef.current) return;
    const id = requestAnimationFrame(() => { if (stickRef.current) el.scrollTop = el.scrollHeight; });
    return () => cancelAnimationFrame(id);
  }, [messages.length, pending, hidden]);

  const send = async () => {
    const typed = String(input || '').trim();
    const pasted = pastedBlocks.map((b) => String(b?.text || '')).filter((x) => x.trim());
    const text = [typed, ...pasted].filter((x) => String(x || '').trim()).join('\n\n');
    if (!hasSendableContent({ text, files: attachments }) || !y?.agentChat || !sessionId) return;
    const payload = makeQueueItem({ text: typed, pasted, previews: attachments });
    setInput('');
    setAttachments([]);
    setPastedBlocks([]);
    if (pendingRef.current || extRunRef.current) {
      updateQueue((prev) => [...prev, payload]);
      return;
    }
    await sendNow(payload);
  };

  const stop = async () => { try { await y?.cancelChat?.(sessionId); } catch { /* 忽略 */ } };

  const chooseSlash = (item) => {
    if (!item) { setMenu(null); return; }
    if (item.cmd) setInput(`${item.cmd} `);
    else if (item.name) setInput(`/${item.name} `);
    setMenu(null);
    inputRef.current?.focus?.();
  };
  const removeQueueItem = (id) => updateQueue((prev) => prev.filter((it) => it.id !== id));
  const moveQueueItemToInput = (id) => {
    const hit = queueRef.current.find((it) => it.id === id);
    if (!hit) return;
    updateQueue((prev) => prev.filter((it) => it.id !== id));
    // 打的字 + 粘贴块 + 附件都要回去（只还原 text 的话，纯粘贴的排队消息取回来只剩标题那几十个字）
    const back = String(hit.text || hit.rawText || '');
    setInput((cur) => (cur ? `${cur}\n${back}` : back));
    if (hit.pasted?.length) {
      setPastedBlocks((prev) => [...prev, ...hit.pasted.map((text) => ({ id: nextPasteId(), text, lines: countLines(text), expanded: false }))]);
    }
    if (hit.previews?.length) setAttachments((prev) => [...prev, ...hit.previews]);
  };
  const sendQueueItemNow = (id) => {
    if (pendingRef.current || extRunRef.current) return;
    const hit = queueRef.current.find((it) => it.id === id);
    if (!hit) return;
    updateQueue((prev) => prev.filter((it) => it.id !== id));
    void sendNow({ ...hit, hold: false });
  };

  // 实时提问卡与历史 trace 互斥（与主对话同一套规则）；只认这条会话自己的卡
  const ownAskCards = useMemo(() => askCards.filter((c) => c?.sessionId === sessionId), [askCards, sessionId]);
  const visibleAskCards = useMemo(() => filterAskCardsByTrace(ownAskCards, messages), [ownAskCards, messages]);
  const shownMessages = useMemo(() => hideAskTracesForCards(messages, visibleAskCards), [messages, visibleAskCards]);
  // 传给 MessageList 的回调保持引用稳定：这边打字（改 input）不该让消息树跟着重渲染
  const noop = useCallback(() => {}, []);
  const recoverToInput = useCallback((text) => setInput(String(text || '')), []);

  const busy = pending || externalRun;
  const heading = title || loadedTitle || '';

  return (
    <div data-testid="split-pane" onPointerDownCapture={() => onFocus?.()}
      style={widthPx ? { width: `${widthPx}px` } : undefined}
      className={`fc-split-pane w-[42%] min-w-[340px] max-w-[620px] shrink-0 flex-col border-l border-edge/60 bg-base/40 ${hidden ? 'hidden' : ''}`}>
      <div className="shrink-0 flex items-center gap-2 px-3 h-10 border-b border-edge/60">
        <span className="shrink-0 text-[10px] text-mute/40">{t('分屏')}</span>
        <span className="min-w-0 flex-1 truncate text-[12px] text-ink/85" title={heading}>{heading}</span>
        {onOpenRail ? (
          <button type="button" data-testid="split-rail-open" onClick={() => onOpenRail()}
            title={t('打开这条会话自己的右侧栏')} aria-label={t('打开这条会话自己的右侧栏')}
            className="shrink-0 p-1 rounded-md text-mute/55 hover:text-goldSoft hover:bg-lift/[0.06] transition-colors">▤</button>
        ) : null}
        <button type="button" data-testid="split-switch" onClick={() => onSwitch?.()}
          title={t('切换为主会话')} aria-label={t('切换为主会话')}
          className="shrink-0 p-1 rounded-md text-mute/55 hover:text-goldSoft hover:bg-lift/[0.06] transition-colors">⇄</button>
        <button type="button" data-testid="split-close" onClick={() => onClose?.()}
          title={t('关闭分屏')} aria-label={t('关闭分屏')}
          className="shrink-0 p-1 rounded-md text-mute/55 hover:text-ink hover:bg-lift/[0.06] transition-colors">×</button>
      </div>

      <MessageList
        messages={shownMessages} activeId={sessionId} providers={providers} artifactPath={artifactPath}
        openWorkflowRaw={openWorkflowRaw} setOpenWorkflowRaw={setOpenWorkflowRaw}
        scrollRef={scrollRef} stickRef={stickRef} jumpingRef={jumpingRef} jumpFlag={jumpFlagRef.current}
        y={y} onSendRecover={recoverToInput}
        onOpenArtifact={onOpenArtifact || noop} onEditMessage={noop}
        onOpenStep={noop} onRewindFiles={null}
        askCards={visibleAskCards} onAskUserAnswer={onAskUserAnswer}
        compaction={null} allowEdit={false}
      />

      {note ? <div role="status" className="shrink-0 px-3 pb-1 text-[11px] text-goldSoft">{note}</div> : null}

      <Composer
        y={y} input={input} setInput={setInput} attachments={attachments} setAttachments={setAttachments}
        comments={[]} onRemoveComment={null}
        pastedBlocks={pastedBlocks} setPastedBlocks={setPastedBlocks}
        editing={null} dragging={dragging} busy={busy} stopping={false} steering={false} compacting={false}
        onToggleEditRestore={() => {}}
        planMode={planMode} onTogglePlan={() => setPlanMode((v) => !v)}
        approval={null} approvalSessionTitle="" queueItems={queueItems} menu={menu} providerMenu={providerMenu}
        permMode={permMode} ctxStats={null} skills={[]} cfg={cfg} sessCfg={sessCfg}
        effortPos={effortPos} activeId={sessionId} slashIndex={slashIndex} setSlashIndex={setSlashIndex}
        onNotice={(msg) => setNote(String(msg || ''))}
        inputRef={inputRef} modelMenuRef={modelMenuRef}
        setDragging={setDragging} setMenu={setMenu} setProviderMenu={setProviderMenu} setEffortPos={setEffortPos}
        setSessCfg={setSessCfg} setCfg={setCfg || noop} setPermMode={setPermMode || noop}
        cancelEdit={noop} chooseSlash={chooseSlash} decideApproval={noop}
        moveQueueItemToInput={moveQueueItemToInput}
        removeQueueItem={removeQueueItem} sendQueueItemNow={sendQueueItemNow}
        queueHeld={queueItems.length > 0 && (held || queueItems[0]?.hold === true)}
        send={() => void send()} stop={stop}
        onGoSettings={onGoSettings || noop}
        allowSlash={false}
      />
    </div>
  );
}

// App 每次重渲染（主对话打一个字就会）不该连带动这边的 Composer：props 都保持引用稳定，靠 memo 挡住
export default React.memo(SplitChatPane);
