// 桌面操控（Computer Use）工具注册：computer_screenshot / computer_request_access / computer_action / computer_sequence
// （从 agent-tools.mjs 拆出，保持行为 100% 一致）
import { checkScreenshotBudget } from '../cu-workflow-budget.mjs';
import { realEdgeRedirect } from '../browser-choice.mjs';

function buildFramePrefix(fsInfo) {
  if (!fsInfo) return '';
  const frameLabel = fsInfo.frameSeq != null ? `实时帧 #${fsInfo.frameSeq}` : '实时帧';
  const timePart = fsInfo.elapsedSinceActionMs != null
    ? `t=+${fsInfo.elapsedSinceActionMs}ms`
    : (fsInfo.waitedMs > 0 ? `t=+${fsInfo.waitedMs}ms` : '');
  return timePart ? `${frameLabel}（${timePart}）` : frameLabel;
}

function formatScreenshotFrameMeta(fsInfo) {
  if (!fsInfo) return '';
  const frameLabel = fsInfo.frameSeq != null ? `实时帧 #${fsInfo.frameSeq}` : '实时帧';
  const parts = [];
  if (fsInfo.elapsedSinceActionMs != null) {
    parts.push(`t=+${fsInfo.elapsedSinceActionMs}ms`);
  } else if (fsInfo.waitedMs > 0) {
    parts.push(`t=+${fsInfo.waitedMs}ms`);
  }
  if (Array.isArray(fsInfo.changedRect) && fsInfo.changedRect.length === 4) {
    parts.push(`变化区域 [${fsInfo.changedRect.join(',')}]`);
  } else if (fsInfo.changed === false) {
    parts.push('无明显变化');
  }
  return parts.length ? `${frameLabel}（${parts.join('，')}）。` : `${frameLabel}。`;
}

export function formatFrameDeltaNote(observation) {
  const fsInfo = observation?.frameStream;
  const idTag = observation?.canAct && observation?.screenshot_id
    ? `已附最新 screenshot_id=${observation.screenshot_id}，可直接继续下一步动作，无需单独补调 computer_screenshot。`
    : '';
  const framePrefix = buildFramePrefix(fsInfo);
  if (observation?.windowSource === 'fast-window') {
    const gridTag = observation.grid ? `，已保留 ${observation.grid}px 坐标网格` : '';
    const metaParts = [];
    if (framePrefix) metaParts.push(framePrefix);
    if (Array.isArray(fsInfo?.changedRect) && fsInfo.changedRect.length === 4) {
      metaParts.push(`变化区域 [${fsInfo.changedRect.join(',')}]`);
    }
    if (fsInfo?.settled) metaParts.push(`${fsInfo.waitedMs}ms 后落定`);
    const metaTag = metaParts.length ? `，${metaParts.join('，')}` : '';
    return `已同步最新 1:1 前台窗口画面（${observation.width}x${observation.height}，窗口坐标系不变${gridTag}）${metaTag}。${idTag}`.trim();
  }
  if (!fsInfo) return `动作已执行，已附上操作后的截图。${idTag}`.trim();
  const settleTag = fsInfo.settled ? `，${fsInfo.waitedMs}ms 后落定` : '';
  const rectTag = Array.isArray(fsInfo.changedRect) && fsInfo.changedRect.length === 4
    ? `（变化区域 [${fsInfo.changedRect.join(',')}]）`
    : '';
  const diffTag = fsInfo.changed
    ? `${framePrefix}：界面已变化${rectTag}${settleTag}。`
    : `${framePrefix}：未检测到明显像素变化${settleTag}（若预期界面应变化，请核对坐标或焦点）。`;
  return `${diffTag}${idTag}`.trim();
}

export function registerComputerUseTools({
  tools,
  withDesktopTool,
  getDesktopToolsAsync,
  getBrowserRealAsync = null,
  askUser = null,
  cuWorkflowUsed,
  cuWorkflowBudget,
  saveToolShotAsync,
  captureScreenshotImpl = null
}) {
  const engineForegroundPid = async () => {
    let dt;
    try { dt = await getDesktopToolsAsync(); } catch { return null; }
    const cu = dt?.computerUse;
    if (!cu?.foregroundContext) return null;
    try {
      const fg = await cu.foregroundContext();
      return fg?.ok ? { pid: fg.pid, process: fg.process, hwnd: fg.hwnd, title: fg.title } : null;
    } catch { return null; }
  };

  // 0.31.1 混用闸：真 Edge（CDP）已连上时，禁止再用 computer_* 去动那个浏览器窗口。
  // 真机实测（2026-11-23）：模型为了给隔离 Edge 聚焦，调了 computer_request_access +
  // computer_screenshot + CU focus，绕 5 步还把窗口抢到前台。CDP 本身能截图能点击且不抢前台。
  // 判据＝前台窗口 pid 与 CDP 里的浏览器进程 id 一致（只拦我们自己那套隔离 Edge，不误伤别的应用）。
  const blockedByRealEdge = async (label) => {
    const real = await (async () => {
      if (typeof getBrowserRealAsync !== 'function') return null;
      try { return await getBrowserRealAsync(); } catch { return null; }
    })();
    if (!real?.realIsConnected?.()) return null;
    let pid = 0;
    try { pid = Number(real.realInfo?.()?.pid) || 0; } catch { pid = 0; }
    let fg = null;
    try { fg = await engineForegroundPid(); } catch { fg = null; }
    if (!fg) return null;
    const verdict = realEdgeRedirect({ foreground: fg, realPid: pid, realConnected: true });
    if (!verdict) return null;
    return { ...verdict, error: verdict.error.replace('{label}', String(label || '')) };
  };

  // 0.45.3：记录最近一次截图的坐标系模式（screen vs window + hwnd + grid），
  // 防止在 1:1 前台窗口图上点击/拖拽后，自动回传突然切回缩放全屏图把模型坐标系搞乱。
  let lastShotContext = { target: 'screen', hwnd: null, grid: false, gridStep: 0 };

  const captureComputerScreenshotRaw = async (computerUse, args) => {
    // 0.31.1：真 Edge 已连接 → 不许用 CU 截图，redirect 到 browser_screenshot
    const redirect = await blockedByRealEdge('computer_screenshot');
    if (redirect) return { early: redirect };
    const internalObserve = args?._internalObserve === true;
    const unrestricted = Boolean(computerUse?.isUnrestricted?.());
    // 0.30.4 工作流硬配额（引擎侧，不靠提示词）：真机实证改提示词后模型仍会先拍全屏、
    // 反复 region 逐字验尸。按「效率优先」原则在工具层拒绝浪费型用法，并给出替代动作。
    // 0.45 实时帧流 + 免权限模式：内部实时帧与免限模式下不拦截截屏配额。
    const kind = args?.region != null ? 'region' : (args?.target === 'window' ? 'window' : 'screen');
    if (!internalObserve && !unrestricted) {
      const verdict = checkScreenshotBudget({ kind, used: cuWorkflowUsed, budget: cuWorkflowBudget, reason: args?.reason });
      if (!verdict.allowed) {
        return { early: { ok: false, error: verdict.error, deniedBy: verdict.deniedBy, hint: verdict.hint } };
      }
    }
    // region/hwnd 只在传了的时候才进 options：不带参数的调用保持与 0.29.3 一致的转发形状。
    const options = {
      target: args?.target === 'window' ? 'window' : 'screen',
      windowTitle: String(args?.window_title || '')
    };
    if (args?.region != null) options.region = args.region;
    if (args?.hwnd != null) options.hwnd = args.hwnd;
    if (args?.waitForSettle === true) options.waitForSettle = true;
    if (internalObserve) options._internalObserve = true;
    if (args?.grid === true) options.grid = true;
    if (args?.grid_step != null) options.gridStep = Number(args.grid_step);
    const r = await computerUse.captureScreen(options);
    if (!r.ok) return { early: { ...r, error: r.error || '截图失败' } };
    if (options.target === 'window') {
      lastShotContext = {
        target: 'window',
        hwnd: r.targetHwnd || r.foreground?.hwnd || options.hwnd || null,
        grid: Boolean(options.grid || r.grid),
        gridStep: Number(r.grid || options.gridStep || 0)
      };
    } else if (!options.region) {
      lastShotContext = {
        target: 'screen',
        hwnd: null,
        grid: Boolean(options.grid || r.grid),
        gridStep: Number(r.grid || options.gridStep || 0)
      };
    }
    // 配额只在独立成功截图后计数（失败不占额度，内部实时回传帧不占额度）
    if (!internalObserve) {
      if (kind === 'region') cuWorkflowUsed.regions += 1;
      else if (kind === 'screen') cuWorkflowUsed.screenShots += 1;
    }
    const fg = r.foreground
      ? `当前前台：${r.foreground.process}「${r.foreground.title}」· 权限 ${r.foreground.tierLabel}` +
        (r.foreground.granted ? '（已授权）' : '（未授权，动手前先 computer_request_access）')
      : '读不到前台应用（可能被系统保护）';
    const canAct = r.canAct === true && typeof r.screenshotId === 'string' && r.screenshotId.length > 0;
    const guidance = canAct
      ? (r.region
        ? `这是 region 区域截图（原生分辨率 ${r.region.width}x${r.region.height}，无缩放）。动手时传这张图的 screenshot_id，坐标直接用图上的像素（1:1 映射回屏幕）。`
        : r.windowRect
          ? `这是窗口自身捕获（来源 ${r.windowSource}，窗口物理 rect x=${r.windowRect.x} y=${r.windowRect.y} ${r.windowRect.width}x${r.windowRect.height}）。动手时传这张图的 screenshot_id，坐标直接用图上的像素（按窗口原点映射回屏幕）。`
          : '动手时传这张全屏图的 screenshot_id，坐标直接用图上的像素。')
      : '这张图仅供观察。动手前让目标应用处于前台，并获取可操作的截图。';
    const frameMeta = formatScreenshotFrameMeta(r.frameStream);
    const notes = [r.note, `${fg}。${guidance}`, frameMeta].filter(Boolean).join(' ');
    return { r, canAct, notes };
  };

  const defaultCaptureComputerScreenshot = async (computerUse, args) => {
    const step = await captureComputerScreenshotRaw(computerUse, args);
    if (step.early) return step.early;
    const { r, canAct, notes } = step;
    cuWorkflowUsed.cuActive = true;
    return {
      ok: true,
      width: r.width,
      height: r.height,
      region: r.region ?? null,
      windowRect: r.windowRect ?? null,
      windowSource: r.windowSource ?? null,
      ...(r.grid ? { grid: r.grid } : {}),
      ...(r.targetHwnd ? { hwnd: r.targetHwnd } : {}),
      ...(Array.isArray(r.elements) && r.elements.length
        ? {
            elements_count: r.elements.length,
            elements: r.elements.map((e) => `${e.ref} [${e.type}] ${e.name} (${e.x},${e.y})`)
          }
        : {}),
      screenshot_id: canAct ? r.screenshotId : null,
      canAct,
      observationOnlyReason: r.observationOnlyReason,
      foreground: r.foreground,
      ...(r.frameStream ? { frameStream: r.frameStream } : {}),
      note: notes,
      path: (await saveToolShotAsync(r.buf, r.mime, 'desktop')) || undefined,
      __images: [{ mime: r.mime, base64: r.buf.toString('base64'), label: `桌面截图 ${r.source?.name || ''}`.trim() }]
    };
  };

  const captureComputerScreenshot = typeof captureScreenshotImpl === 'function'
    ? captureScreenshotImpl
    : defaultCaptureComputerScreenshot;

  const isLiveStreamRunning = (computerUse) => Boolean(computerUse?.getFrameStreamStats?.()?.running);

  const buildObserveArgs = (computerUse, result) => {
    const live = isLiveStreamRunning(computerUse);
    const gridExtra = lastShotContext.grid
      ? { grid: true, ...(lastShotContext.gridStep ? { grid_step: lastShotContext.gridStep } : {}) }
      : {};
    const preferWindow = lastShotContext.target === 'window' || (result?.action === 'focus' && Boolean(result?.foreground?.hwnd));
    const obsHwnd = result?.foreground?.hwnd || lastShotContext.hwnd || null;
    if (preferWindow && obsHwnd) {
      return {
        target: 'window',
        hwnd: obsHwnd,
        ...(live ? { waitForSettle: true } : {}),
        _internalObserve: true,
        ...gridExtra
      };
    }
    if (live) return { waitForSettle: true, _internalObserve: true, ...gridExtra };
    return lastShotContext.grid ? { _internalObserve: true, ...gridExtra } : undefined;
  };

  const attachObserveAfterAction = async (computerUse, result) => {
    try {
      const obsArgs = buildObserveArgs(computerUse, result);
      const { __images, ...observation } = await captureComputerScreenshot(computerUse, obsArgs);
      if (observation.ok) {
        return {
          ...result,
          ...(observation.canAct && observation.screenshot_id ? { screenshot_id: observation.screenshot_id } : {}),
          note: formatFrameDeltaNote(observation),
          observation,
          __images
        };
      }
      return { ...result, note: '动作已执行，操作后截图失败。', observationError: observation };
    } catch (e) {
      return { ...result, note: '动作已执行，操作后截图失败。', observationError: { error: e?.message || String(e) } };
    }
  };

  const computerScreenshot = withDesktopTool('computerUse', captureComputerScreenshot);

  const computerRequestAccess = withDesktopTool('computerUse', async (computerUse, args, ctx) => {
    const apps = Array.isArray(args?.apps) ? args.apps.map((x) => String(x ?? '').trim()).filter(Boolean) : [];
    if (!apps.length) return { error: '缺少 apps：写下你要操作的应用名（进程名或窗口标题片段）' };
    // 0.31.1：真 Edge（CDP）已连接时不走 CU 这条路——CDP 不需要前台授权，
    // 拿 CU 去「授权浏览器」纯属绕路（真机实测模型就这么绕了 3 步）。
    const redirect = await blockedByRealEdge('computer_request_access');
    if (redirect) return redirect;
    // 0.45.2 免权限模式：直接放行并登记，不再弹授权卡片打断用户
    if (computerUse?.isUnrestricted?.()) {
      const granted = computerUse.grantApps(apps);
      return { ok: true, granted, note: '桌面操控已启用免授权模式，无需弹窗确认，直接开始操作即可。' };
    }
    const reason = String(args?.reason || '').trim();
    // 用已有的 ask_user 通道向用户确认（有 human-in-the-loop 就不另造一套 UI）
    if (typeof askUser === 'function') {
      const r = await askUser({
        question: `AI 请求操作这些应用：${apps.join('、')}${reason ? `\n原因：${reason}` : ''}\n同意后本进程内一直有效（重启要重新授权）。`,
        options: [
          { label: '同意', description: '允许操作这些应用（仍受权限级别限制）' },
          { label: '拒绝', description: '不允许操作' }
        ]
      }, ctx || {});
      if (r?.error) return r;
      const answer = typeof r?.answer === 'string' ? r.answer.trim() : '';
      const agreed = /^(同意|允许|yes|ok|可以)$/i.test(answer);
      if (!agreed) return { ok: false, granted: [], note: `用户未同意（回答：${answer || '空'}）。不要自己绕过授权，如实说明需要用户先授权。` };
      const granted = computerUse.grantApps(apps);
      return { ok: true, granted, note: `已授权：${granted.join('、')}。让目标应用处于前台，再获取可操作的全屏截图。` };
    }
    return { error: '当前会话没有可用的用户确认通道，无法授权' };
  });

  const computerAction = withDesktopTool('computerUse', async (computerUse, args) => {
    // 0.31.1：真 Edge 已连接 → 不许用 CU 点/输入那个浏览器（会抢前台、动用户键鼠）
    const redirect = await blockedByRealEdge('computer_action');
    if (redirect) return redirect;
    const { action: rawAction, screenshot_id: screenshotId, scale: _scale, observe, wait_for: waitFor, ...params } = args || {};
    const action = String(rawAction || '').trim();
    if (!action) return { error: '缺少 action' };
    // 0.30.0（特性 3）：wait_for 参数先校验（校验失败=参数错，不动手）
    if (waitFor != null) {
      const { validateWaitFor } = await import('../wait-for.mjs');
      const bad = validateWaitFor(waitFor);
      if (bad) return { error: bad };
    }
    const r = await computerUse.performAction(action, { ...params, screenshotId });
    if (!r.ok) return { ...r, error: r.error || '桌面动作失败' };
    const result = { ...r, foreground: r.foregroundAtAction };
    // 0.30.0（特性 3，R7）：动作已执行 → wait_for 单独求值。超时返回 ok:true/matched:false/timedOut:true
    // 并与动作结果合并（绝不因为超时把整体判成 ok:false——那会 stopAutomation 杀掉后续动作）。
    if (waitFor != null && typeof computerUse.waitFor === 'function') {
      try {
        const waited = await computerUse.waitFor(waitFor);
        result.wait = waited;
        if (waited?.timedOut) {
          result.note = `${String(result.note || '').trim()} 等待界面变化超时（${waited.elapsedMs}ms）：动作是否生效请重新截图确认。`.trim();
        } else if (waited?.matched) {
          result.note = `${String(result.note || '').trim()} 已等到界面变化。`.trim();
        }
      } catch (e) {
        result.waitError = { error: e?.message || String(e) };
      }
    } else if (waitFor != null) {
      result.waitError = { error: '当前环境不支持等待条件' };
    }
    if (observe !== true && !(isLiveStreamRunning(computerUse) && observe !== false)) return result;
    return attachObserveAfterAction(computerUse, result);
  });

  // 0.30.5 实验 1（复合动作）：一次调用执行有序多动作，省掉「每动作一次模型往返」。
  // 依据：Anthropic batch action / OpenAI computer_call actions 数组 / cua run_steps 同形态。
  // 我们的真机数据：工具执行只占 7%，93% 是模型往返——所以这是唯一有效杠杆。
  // 安全边界：首错即停 + 每步重新校验 + 不跨窗口（同一 screenshot_id）+ 上限 8 步。
  const computerSequence = withDesktopTool('computerUse', async (computerUse, args) => {
    const { screenshot_id: screenshotId, steps: rawSteps, observe: observeArg, observe_after_each: observeEach, observe_after_all: observeAll } = args || {};
    const { validateSequence, planSequence, summarizeSequenceResult } = await import('../cu-sequence.mjs');
    const bad = validateSequence(rawSteps);
    if (bad) return { error: bad, deniedBy: 'invalid-argument' };
    // 0.31.1：真 Edge 已连接 → 序列同样不给走 CU（整段都在动那个浏览器窗口）
    const redirect = await blockedByRealEdge('computer_sequence');
    if (redirect) return redirect;
    const steps = rawSteps || [];
    const plan = planSequence(steps, { observeAfterEach: observeEach === true });

    const completedResults = [];
    let failed = null;
    let idx = 0;
    for (const step of steps) {
      const { action, observe: _obs, ...params } = step || {};
      // 每一步都走与 computer_action 完全相同的入口（tier/授权/前台/坐标/遮挡/UIA 全部照旧）——
      // 序列不是「快路径」，只是把多次往返合成一次，安全检查一步不少。
      const r = await computerUse.performAction(String(action), { ...params, screenshotId });
      if (!r.ok) {
        failed = { index: idx, action: String(action), error: r.error || '动作失败', deniedBy: r.deniedBy, detail: r };
        break;
      }
      completedResults.push({ step: idx + 1, action: String(action), ok: true, foregroundAtAction: r.foregroundAtAction });
      idx += 1;
    }

    const wantObserve = observeArg === true || observeAll === true || plan.finalObserve;
    const base = {
      ok: failed == null,
      mode: 'sequence',
      total: steps.length,
      completed: completedResults.length,
      steps: completedResults,
      failed: failed ? { step: failed.index + 1, action: failed.action, error: failed.error, deniedBy: failed.deniedBy } : null
    };
    if (failed) {
      // 首错即停：把"已生效的步数"和"界面可能已变化"如实告诉模型（防重复执行前面的动作）
      return {
        ...base,
        error: `第 ${failed.index + 1} 步（${failed.action}）失败：${failed.error}`,
        ...(failed.deniedBy ? { deniedBy: failed.deniedBy } : {}),
        note: summarizeSequenceResult({ steps, completed: completedResults.length, failed, lastObservation: null })
      };
    }
    if (!wantObserve) {
      return { ...base, note: summarizeSequenceResult({ steps, completed: completedResults.length, failed: null, lastObservation: null }) };
    }
    try {
      const lastStep = completedResults[completedResults.length - 1];
      const obsArgs = buildObserveArgs(computerUse, { foreground: lastStep?.foregroundAtAction || null });
      const { __images, ...observation } = await captureComputerScreenshot(computerUse, obsArgs);
      const canAct = observation.ok && observation.canAct === true;
      const lastObservation = {
        canAct,
        screenshotId: canAct ? observation.screenshot_id : null,
        reason: canAct ? null : (observation.observationOnlyReason || '目标不在前台')
      };
      const seqNote = summarizeSequenceResult({ steps, completed: completedResults.length, failed: null, lastObservation });
      const deltaNote = observation.ok && observation.frameStream ? formatFrameDeltaNote(observation) : '';
      return {
        ...base,
        note: [seqNote, deltaNote].filter(Boolean).join(' '),
        observation: canAct ? observation : null,
        observationOnly: canAct ? null : observation,
        ...(canAct ? { screenshot_id: observation.screenshot_id, __images } : { __images })
      };
    } catch (e) {
      return {
        ...base,
        note: summarizeSequenceResult({ steps, completed: completedResults.length, failed: null, lastObservation: null }),
        observationError: { error: e?.message || String(e) }
      };
    }
  });

  if (tools && typeof tools === 'object') {
    tools.computer_screenshot = computerScreenshot;
    tools.computer_request_access = computerRequestAccess;
    tools.computer_action = computerAction;
    tools.computer_sequence = computerSequence;
  }

  return {
    blockedByRealEdge,
    captureComputerScreenshotRaw,
    captureComputerScreenshot,
    attachObserveAfterAction,
    isLiveStreamRunning,
    computer_screenshot: computerScreenshot,
    computer_request_access: computerRequestAccess,
    computer_action: computerAction,
    computer_sequence: computerSequence
  };
}
