// 高难度真机 E2E 验收（免授权模式 + 实时帧流 + 真实 Windows 应用）：
//   Task 1: 真 Windows 计算器（calc.exe / ApplicationFrameHost）—— 零授权弹窗、鼠标真实点击计算 47 × 38 + 125 = 1,911
//   Task 2: 真 Windows 画图（mspaint.exe）—— 零授权弹窗、真实拖拽在画布上画图形 + 发送 Escape 不误触发全局停止
import fs from 'node:fs';
import { mkdir, writeFile } from 'node:fs/promises';
import { spawn, spawnSync } from 'node:child_process';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const EVIDENCE_DIR = path.join(ROOT, '.tmp', 'e2e-cu-hard');

if (!process.versions.electron) {
  const electron = (await import('../desktop/node_modules/electron/index.js')).default;
  const { ELECTRON_RUN_AS_NODE: _nodeMode, ...baseEnv } = process.env;
  const outFile = path.join(EVIDENCE_DIR, 'result.json');
  const userDataDir = path.join(EVIDENCE_DIR, 'userdata');
  await mkdir(path.join(EVIDENCE_DIR, 'bootstrap'), { recursive: true });
  await mkdir(userDataDir, { recursive: true });
  try { fs.unlinkSync(outFile); } catch { /* ignore */ }
  await writeFile(path.join(EVIDENCE_DIR, 'bootstrap', 'package.json'), '{"main":"main.cjs"}');
  await writeFile(path.join(EVIDENCE_DIR, 'bootstrap', 'main.cjs'), `
    void import(${JSON.stringify(import.meta.url)}).catch((error) => {
      console.error(error); require('electron').app.exit(1);
    });
  `);

  const r = spawnSync(
    electron,
    [`--user-data-dir=${userDataDir}`, path.join(EVIDENCE_DIR, 'bootstrap')],
    {
      stdio: 'inherit',
      windowsHide: false,
      timeout: 240000,
      env: { ...baseEnv, FC_E2E_OUT_FILE: outFile }
    }
  );
  if (fs.existsSync(outFile)) {
    console.log('\n=== HARD E2E SUMMARY ===');
    console.log(fs.readFileSync(outFile, 'utf8'));
  }
  process.exit(typeof r.status === 'number' ? r.status : 1);
}

const { app, globalShortcut } = await import('electron');
await app.whenReady();

const OUT_FILE = String(process.env.FC_E2E_OUT_FILE || '');
const cu = await import(pathToFileURL(path.join(ROOT, 'desktop/src/main/computer-use.mjs')).href);
const { runAgentTurn } = await import(pathToFileURL(path.join(ROOT, 'desktop/src/main/agent-service.mjs')).href);
const { createAgentTools } = await import(pathToFileURL(path.join(ROOT, 'desktop/src/main/agent-tools.mjs')).href);

// 模拟真实主进程注册全局 ESC 停止热键 + onEscapeSuspend 保护
let cuStoppedByEsc = false;
let cuModeOn = false;
const regEsc = () => {
  try { globalShortcut.register('Escape', () => { cuStoppedByEsc = true; }); } catch { /* ignore */ }
};
cu.onComputerUseModeChange((active) => {
  cuModeOn = active;
  if (active) regEsc();
  else try { globalShortcut.unregister('Escape'); } catch { /* ignore */ }
});
cu.onEscapeSuspend((suspended) => {
  try {
    if (suspended) globalShortcut.unregister('Escape');
    else if (cuModeOn) regEsc();
  } catch { /* ignore */ }
});

async function resolveRealVisionGateway() {
  const file = path.join(process.env.APPDATA || '', 'FinalCheck', 'config.json');
  const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
  const providers = (raw?.providers || []).filter((p) => p && p.enabled !== false && p.baseUrl && p.apiKey && (p.models || []).length);
  const pick = providers.find((p) => p.id === raw.activeProviderId) || providers[0];
  const visionModel = pick.models.find((m) => typeof m === 'object' && m?.vision) || pick.models[0];
  return {
    baseUrl: String(pick.baseUrl),
    apiKey: String(pick.apiKey),
    model: typeof visionModel === 'string' ? visionModel : (visionModel?.id || ''),
    vision: true
  };
}

function killApp(imageName) {
  try { spawnSync('taskkill', ['/IM', imageName, '/F'], { windowsHide: true, stdio: 'ignore' }); } catch { /* ignore */ }
}

async function runCuTask({ name, prompt, maxTurns = 12, check }) {
  let askUserCalls = 0;
  const allTools = createAgentTools({
    repoRoot: ROOT,
    getDesktopToolsAsync: async () => ({ computerUse: cu, browserUse: null }),
    askUser: async (q) => {
      askUserCalls += 1;
      console.log(`  [${name}] UNEXPECTED askUser:`, JSON.stringify(q).slice(0, 140));
      return { answer: '同意' };
    }
  });
  const tools = {
    computer_screenshot: allTools.computer_screenshot,
    computer_action: allTools.computer_action,
    computer_sequence: allTools.computer_sequence,
    computer_request_access: allTools.computer_request_access
  };

  const toolLog = [];
  let deniedCount = 0;
  const started = performance.now();
  const out = await runAgentTurn({
    config: await resolveRealVisionGateway(),
    mode: 'dev',
    messages: [{ role: 'user', content: prompt }],
    tools,
    maxTurns,
    onEvent: (ev) => {
      if (ev.kind === 'tool-end') {
        toolLog.push({ tool: ev.name, ok: ev.ok, ms: ev.ms });
        if (!ev.ok) deniedCount += 1;
        console.log(`  [${name}] ${ev.name} ok=${ev.ok} ${ev.ms}ms`);
      }
    }
  });
  const wallMs = performance.now() - started;
  const answer = String(out.answer || '');
  const verdict = check({ answer, trace: out.trace || [], askUserCalls, cuStoppedByEsc });
  return {
    name,
    passed: verdict.passed,
    detail: verdict.detail,
    askUserCalls,
    deniedCount,
    cuStoppedByEsc,
    wallMs: Number(wallMs.toFixed(1)),
    totalToolCalls: toolLog.length,
    toolLog,
    streamStats: cu.getFrameStreamStats(),
    answerPreview: answer.slice(0, 260)
  };
}

const results = [];
try {
  // 确认默认即为免授权模式（完全不调 grantApps）
  if (!cu.isUnrestricted()) throw new Error('Expected unrestrictedMode=true in Electron');

  // ========== TASK 1: 真 Windows 计算器 ==========
  console.log('\n========== [HARD E2E 1/2] Windows Calculator: 47 × 38 + 125 ==========');
  killApp('CalculatorApp.exe');
  await sleep(300);
  spawn('calc.exe', [], { detached: true, windowsHide: false });
  await sleep(1400);

  const calcRes = await runCuTask({
    name: 'calculator',
    prompt: '屏幕前已经打开了 Windows 计算器（免授权模式，不要调 computer_request_access）。请用鼠标真实点击计算器按键（先清空再点 47 × 38 + 125 =），并把计算器屏幕上最终显示的数字原样告诉我。',
    maxTurns: 10,
    check: ({ answer, trace, askUserCalls }) => {
      const hasResult = /1[,]?911/.test(answer);
      const clicked = trace.some((t) => (t.tool === 'computer_action' || t.tool === 'computer_sequence') && t.result?.ok);
      return {
        passed: hasResult && clicked && askUserCalls === 0,
        detail: { hasResult, clicked, askUserCalls }
      };
    }
  });
  results.push(calcRes);
  cu.endComputerUseSession();
  killApp('CalculatorApp.exe');
  await sleep(600);

  // ========== TASK 2: 真 Windows 画图（MS Paint）==========
  console.log('\n========== [HARD E2E 2/2] Windows MS Paint: Draw + Escape Safety ==========');
  cuStoppedByEsc = false;
  killApp('mspaint.exe');
  await sleep(300);
  spawn('mspaint.exe', [], { detached: true, windowsHide: false });
  await sleep(1800);

  // 拍画图前的参考帧（用于确认画布真的被画上了内容）
  const beforeShot = await cu.captureScreen({ target: 'screen' });
  const beforeLen = beforeShot?.buf?.length || 0;

  const paintRes = await runCuTask({
    name: 'mspaint',
    prompt: '屏幕前已经打开了 Windows 画图（Paint，免授权模式，不要调 computer_request_access）。请你直接在白色画布中央用鼠标 drag 拖拽画出至少 2 条交叉的大线条（画一个明显的 X 或方框），然后顺手发一次 Escape 键（测试按 Esc 不会误停操控），最后告诉我你画完了。',
    maxTurns: 10,
    check: ({ trace, askUserCalls, cuStoppedByEsc: escKilled }) => {
      const dragged = trace.some((t) => t.tool === 'computer_action' && t.result?.ok && (t.result?.action === 'drag' || t.result?.action === 'left_click_drag'));
      const sentEsc = trace.some((t) => t.tool === 'computer_action' && t.result?.ok && t.result?.action === 'key');
      return {
        passed: dragged && !escKilled && askUserCalls === 0,
        detail: { dragged, sentEsc, escKilled, askUserCalls }
      };
    }
  });

  const afterShot = await cu.captureScreen({ target: 'screen' });
  paintRes.canvasChanged = Boolean(beforeShot?.buf && afterShot?.buf && !beforeShot.buf.equals(afterShot.buf));
  paintRes.beforeJpgBytes = beforeLen;
  paintRes.afterJpgBytes = afterShot?.buf?.length || 0;
  results.push(paintRes);

  if (OUT_FILE) fs.writeFileSync(OUT_FILE, JSON.stringify(results, null, 2), 'utf8');
  app.exit(results.every((r) => r.passed) ? 0 : 1);
} catch (err) {
  console.error('HARD_E2E_ERR:', err);
  if (OUT_FILE) fs.writeFileSync(OUT_FILE, JSON.stringify({ error: String(err?.stack || err), results }, null, 2), 'utf8');
  app.exit(1);
} finally {
  try { globalShortcut.unregisterAll(); } catch { /* ignore */ }
  try { cu.shutdown(); } catch { /* ignore */ }
  killApp('CalculatorApp.exe');
  killApp('mspaint.exe');
}
