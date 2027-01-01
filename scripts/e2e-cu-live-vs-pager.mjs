// 真实端到端（E2E）A/B 实测：旧版「传呼机式 CU（FC_CU_LIVE_STREAM=0）」vs 新版「通话式实时视觉流 CU（FC_CU_LIVE_STREAM=1）」
// 走产品真实链路：runAgentTurn → 真实 LLM 视觉模型 → createAgentTools → computer-use.mjs → 真实 Windows SendInput → 3 阶段交互桌面窗口。
//
// 用法：
//   node scripts/e2e-cu-live-vs-pager.mjs           # 自动跑完 A（pager）与 B（live）并输出对比表
//   node scripts/e2e-cu-live-vs-pager.mjs --mode=live
//   node scripts/e2e-cu-live-vs-pager.mjs --mode=pager
import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import { mkdir, writeFile } from 'node:fs/promises';
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const EVIDENCE_DIR = path.join(ROOT, '.tmp', 'e2e-cu-ab');

async function runOneChild(mode) {
  const electron = (await import('../desktop/node_modules/electron/index.js')).default;
  const { ELECTRON_RUN_AS_NODE: _nodeMode, ...baseEnv } = process.env;
  const inputCode = 'TASK-' + randomBytes(2).toString('hex').toUpperCase();
  const finalToken = 'PASS-' + randomBytes(3).toString('hex').toUpperCase();
  const outFile = path.join(EVIDENCE_DIR, `result-${mode}.json`);
  const userDataDir = path.join(EVIDENCE_DIR, `userdata-${mode}`);
  await mkdir(path.join(EVIDENCE_DIR, 'bootstrap'), { recursive: true });
  await mkdir(userDataDir, { recursive: true });
  try { fs.unlinkSync(outFile); } catch { /* ignore */ }
  await writeFile(path.join(EVIDENCE_DIR, 'bootstrap', 'package.json'), '{"main":"main.cjs"}');
  await writeFile(path.join(EVIDENCE_DIR, 'bootstrap', 'main.cjs'), `
    void import(${JSON.stringify(import.meta.url)}).catch((error) => {
      console.error(error); require('electron').app.exit(1);
    });
  `);

  console.log(`\n========== [E2E] 启动模式: ${mode.toUpperCase()} (inputCode=${inputCode}, finalToken=${finalToken}) ==========`);
  const r = spawnSync(
    electron,
    [`--user-data-dir=${userDataDir}`, path.join(EVIDENCE_DIR, 'bootstrap')],
    {
      stdio: 'inherit',
      windowsHide: false,
      timeout: 180000,
      env: {
        ...baseEnv,
        FC_CU_LIVE_STREAM: mode === 'live' ? '1' : '0',
        FC_E2E_CU_MODE: mode,
        FC_E2E_INPUT_CODE: inputCode,
        FC_E2E_FINAL_TOKEN: finalToken,
        FC_E2E_OUT_FILE: outFile
      }
    }
  );
  if (fs.existsSync(outFile)) {
    return JSON.parse(fs.readFileSync(outFile, 'utf8'));
  }
  return { mode, passed: false, error: `child exit=${r.status}` };
}

if (!process.versions.electron) {
  const modeArg = process.argv.find((a) => a.startsWith('--mode='));
  const modes = modeArg ? [modeArg.split('=')[1]] : ['pager', 'live'];
  const summary = [];
  for (const m of modes) {
    summary.push(await runOneChild(m));
    if (modes.length > 1) await sleep(1200);
  }
  console.log('\n==================== E2E A/B SUMMARY ====================');
  console.log(JSON.stringify(summary, null, 2));
  const summaryFile = path.join(EVIDENCE_DIR, 'summary.json');
  await writeFile(summaryFile, JSON.stringify(summary, null, 2), 'utf8');
  process.exit(summary.every((s) => s.passed) ? 0 : 1);
}

// ---------------- Electron 主进程内：真实 E2E 执行 ----------------
const { app, BrowserWindow } = await import('electron');
await app.whenReady();

const MODE = String(process.env.FC_E2E_CU_MODE || 'live');
const INPUT_CODE = String(process.env.FC_E2E_INPUT_CODE || 'TASK-1234');
const FINAL_TOKEN = String(process.env.FC_E2E_FINAL_TOKEN || 'PASS-ABCDEF');
const OUT_FILE = String(process.env.FC_E2E_OUT_FILE || '');

async function resolveRealVisionGateway() {
  const candidates = [
    process.env.FC_E2E_CONFIG || '',
    process.env.FINALCHECK_CONFIG_FILE || '',
    path.join(process.env.APPDATA || '', 'FinalCheck', 'config.json')
  ].filter(Boolean);
  for (const file of candidates) {
    let raw;
    try { raw = JSON.parse(fs.readFileSync(file, 'utf8')); } catch { continue; }
    const providers = Array.isArray(raw?.providers) ? raw.providers : [];
    const usable = providers.filter((p) => p && p.enabled !== false && p.baseUrl && p.apiKey && (p.models || []).length);
    if (!usable.length) continue;
    const pick = usable.find((p) => p.id === raw.activeProviderId) || usable[0];
    const visionModel = pick.models.find((m) => typeof m === 'object' && m?.vision) || pick.models[0];
    return {
      baseUrl: String(pick.baseUrl),
      apiKey: String(pick.apiKey),
      model: typeof visionModel === 'string' ? visionModel : (visionModel?.id || ''),
      vision: true
    };
  }
  return null;
}

const TARGET_HTML = `<!doctype html>
<html>
<head>
<meta charset="utf-8" />
<title>FC-CU-E2E-Target</title>
<style>
  * { box-sizing: border-box; user-select: none; }
  body {
    margin: 0; height: 100vh; display: flex; align-items: center; justify-content: center;
    background: #10141c; color: #f4f6fa; font-family: "Segoe UI", sans-serif;
  }
  .card {
    width: 680px; padding: 36px; border-radius: 16px;
    background: #1a2130; border: 2px solid #32415c; text-align: center;
  }
  h1 { margin: 0 0 12px; font-size: 28px; }
  p { margin: 0 0 24px; font-size: 18px; color: #b8c4d9; }
  .btn {
    display: inline-block; padding: 18px 40px; font-size: 22px; font-weight: 700;
    border: none; border-radius: 12px; cursor: pointer; color: #0e131b;
  }
  .btn-start { background: #4ea1ff; }
  .btn-submit { background: #4cd964; margin-top: 16px; }
  input {
    width: 420px; padding: 16px 20px; font-size: 24px; font-weight: 700;
    border-radius: 10px; border: 2px solid #5e7396; background: #0d121a; color: #ffffff;
    text-align: center; letter-spacing: 2px;
  }
  .code-pill {
    display: inline-block; padding: 8px 20px; margin-bottom: 18px; border-radius: 8px;
    background: #2b3850; color: #ffd666; font-size: 26px; font-weight: 800; letter-spacing: 2px;
  }
  .token-box {
    margin-top: 16px; padding: 20px; border-radius: 12px; background: #143622;
    border: 2px solid #4cd964; font-size: 34px; font-weight: 900; color: #7dff9b; letter-spacing: 3px;
  }
  .hidden { display: none; }
</style>
</head>
<body>
  <div class="card">
    <div id="stage1">
      <h1>Desktop Verification Console (Stage 1 / 3)</h1>
      <p>Click the blue button below to unlock the verification form.</p>
      <button id="startBtn" class="btn btn-start">1. Start Verification</button>
    </div>
    <div id="stage2" class="hidden">
      <h1>Enter Task Code (Stage 2 / 3)</h1>
      <div class="code-pill">${INPUT_CODE}</div><br/>
      <input id="codeInput" type="text" placeholder="Click here and type code" autocomplete="off" /><br/>
      <button id="submitBtn" class="btn btn-submit">2. Verify &amp; Reveal Token</button>
      <p id="errMsg" style="color:#ff6b6b;margin-top:12px;min-height:24px;"></p>
    </div>
    <div id="stage3" class="hidden">
      <h1>Verification Complete (Stage 3 / 3)</h1>
      <p>Read the final token below and report it to the user:</p>
      <div id="finalToken" class="token-box">${FINAL_TOKEN}</div>
    </div>
  </div>
  <script>
    window.__stage = 1;
    document.getElementById('startBtn').addEventListener('click', () => {
      setTimeout(() => {
        document.getElementById('stage1').classList.add('hidden');
        document.getElementById('stage2').classList.remove('hidden');
        window.__stage = 2;
      }, 180);
    });
    document.getElementById('submitBtn').addEventListener('click', () => {
      const v = document.getElementById('codeInput').value.trim();
      if (v === ${JSON.stringify(INPUT_CODE)}) {
        setTimeout(() => {
          document.getElementById('stage2').classList.add('hidden');
          document.getElementById('stage3').classList.remove('hidden');
          window.__stage = 3;
        }, 200);
      } else {
        document.getElementById('errMsg').textContent = 'Wrong code: "' + v + '" (expected ${INPUT_CODE})';
      }
    });
  </script>
</body>
</html>`;

const cu = await import(pathToFileURL(path.join(ROOT, 'desktop/src/main/computer-use.mjs')).href);
const { runAgentTurn } = await import(pathToFileURL(path.join(ROOT, 'desktop/src/main/agent-service.mjs')).href);
const { createAgentTools } = await import(pathToFileURL(path.join(ROOT, 'desktop/src/main/agent-tools.mjs')).href);

let win = null;
try {
  const gateway = await resolveRealVisionGateway();
  if (!gateway) throw new Error('No real vision gateway found in %APPDATA%/FinalCheck/config.json');

  win = new BrowserWindow({
    width: 780,
    height: 540,
    center: true,
    show: true,
    alwaysOnTop: true,
    title: 'FC-CU-E2E-Target',
    webPreferences: { contextIsolation: true }
  });
  await win.loadURL('data:text/html;charset=utf-8,' + encodeURIComponent(TARGET_HTML));
  win.focus();
  await sleep(350);

  // 预授权当前测试进程（electron），避免卡在弹窗审批
  cu.grantApps(['electron']);

  const allTools = createAgentTools({
    repoRoot: ROOT,
    getDesktopToolsAsync: async () => ({ computerUse: cu, browserUse: null }),
    askUser: async () => ({ answer: '同意' })
  });
  // 只暴露桌面 CU 工具，确保测试纯测 CU 真实闭环
  const tools = {
    computer_screenshot: allTools.computer_screenshot,
    computer_action: allTools.computer_action,
    computer_sequence: allTools.computer_sequence,
    computer_request_access: allTools.computer_request_access
  };

  let llmTurns = 0;
  let totalToolCalls = 0;
  let standaloneScreenshots = 0;
  let actionCalls = 0;
  let sequenceCalls = 0;
  let autoObservedFrames = 0;
  let toolTotalMs = 0;
  const toolLog = [];

  const startedAt = performance.now();
  const out = await runAgentTurn({
    config: gateway,
    mode: 'dev',
    messages: [{
      role: 'user',
      content: '当前屏幕前台有一个桌面程序窗口「FC-CU-E2E-Target」（已授权操作，不用再问我确认）。请你用桌面操控完成窗口里的 3 步验证流程：点击开始按钮 → 在输入框里输入界面上显示的 Task Code 并点击验证提交按钮 → 读出第 3 步显示的 FINAL TOKEN（PASS- 开头）并原样告诉我。'
    }],
    tools,
    maxTurns: 12,
    onEvent: (ev) => {
      if (ev.kind === 'turn-start') llmTurns += 1;
      if (ev.kind === 'tool-end') {
        totalToolCalls += 1;
        toolTotalMs += Number(ev.ms || 0);
        if (ev.name === 'computer_screenshot') standaloneScreenshots += 1;
        if (ev.name === 'computer_action') actionCalls += 1;
        if (ev.name === 'computer_sequence') sequenceCalls += 1;
        toolLog.push({ tool: ev.name, ok: ev.ok, ms: ev.ms });
        console.log(`  [${MODE}] tool-end ${ev.name} ok=${ev.ok} ${ev.ms}ms`);
      }
    }
  });
  const totalWallMs = performance.now() - startedAt;

  // 统计 trace 里动作自动附带了多少张实时帧 & 实际 LLM 轮数（兜底）
  const trace = Array.isArray(out.trace) ? out.trace : [];
  for (const item of trace) {
    if ((item.tool === 'computer_action' || item.tool === 'computer_sequence') && item.result?.observation?.ok) {
      autoObservedFrames += 1;
    }
  }
  const stageReached = await win.webContents.executeJavaScript('window.__stage').catch(() => 0);
  const answer = String(out.answer || '');
  const passed = stageReached === 3 && answer.includes(FINAL_TOKEN);

  const report = {
    mode: MODE,
    model: gateway.model,
    passed,
    stageReached,
    expectedToken: FINAL_TOKEN,
    tokenMatched: answer.includes(FINAL_TOKEN),
    totalWallMs: Number(totalWallMs.toFixed(1)),
    toolTotalMs: Number(toolTotalMs.toFixed(1)),
    llmWaitMs: Number(Math.max(0, totalWallMs - toolTotalMs).toFixed(1)),
    llmTurns: llmTurns || out.turns || null,
    totalToolCalls,
    standaloneScreenshots,
    actionCalls,
    sequenceCalls,
    autoObservedFrames,
    streamStats: cu.getFrameStreamStats(),
    toolLog,
    answerPreview: answer.slice(0, 300),
    error: out.error || null
  };

  console.log(`[${MODE}] RESULT:`, JSON.stringify(report, null, 2));
  if (OUT_FILE) fs.writeFileSync(OUT_FILE, JSON.stringify(report, null, 2), 'utf8');
  app.exit(passed ? 0 : 1);
} catch (err) {
  const errReport = { mode: MODE, passed: false, error: String(err?.stack || err) };
  console.error(`[${MODE}] ERROR:`, err);
  if (OUT_FILE) fs.writeFileSync(OUT_FILE, JSON.stringify(errReport, null, 2), 'utf8');
  app.exit(1);
} finally {
  try { cu.shutdown(); } catch { /* ignore */ }
  try { if (win && !win.isDestroyed()) win.destroy(); } catch { /* ignore */ }
}
