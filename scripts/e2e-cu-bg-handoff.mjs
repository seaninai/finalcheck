// 真实跨进程「从 FinalCheck 后台切窗 → 全流程操控」端到端验收：
// - 前台窗口：SimulatedFinalCheck（electron.exe，pid === process.pid，故意不授权）
// - 后台窗口：独立进程 mshta.exe（标题 FC-BG-Target，tier=full，仅授权 mshta，压在 FinalCheck 后面）
// - 真模型 + 真 SendInput + 真跨进程切窗 + 真 60ms 实时帧流
import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import { mkdir, writeFile } from 'node:fs/promises';
import { spawn, spawnSync } from 'node:child_process';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const EVIDENCE_DIR = path.join(ROOT, '.tmp', 'e2e-cu-bg-handoff');

if (!process.versions.electron) {
  const electron = (await import('../desktop/node_modules/electron/index.js')).default;
  const { ELECTRON_RUN_AS_NODE: _nodeMode, ...baseEnv } = process.env;
  const inputCode = 'BG-' + randomBytes(2).toString('hex').toUpperCase();
  const finalToken = 'PASS-' + randomBytes(3).toString('hex').toUpperCase();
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

  console.log(`[E2E-BG] inputCode=${inputCode}, finalToken=${finalToken}`);
  const r = spawnSync(
    electron,
    [`--user-data-dir=${userDataDir}`, path.join(EVIDENCE_DIR, 'bootstrap')],
    {
      stdio: 'inherit',
      windowsHide: false,
      timeout: 180000,
      env: {
        ...baseEnv,
        FC_CU_LIVE_STREAM: '1',
        FC_E2E_INPUT_CODE: inputCode,
        FC_E2E_FINAL_TOKEN: finalToken,
        FC_E2E_OUT_FILE: outFile
      }
    }
  );
  if (fs.existsSync(outFile)) {
    console.log('\n=== E2E-BG FINAL JSON ===');
    console.log(fs.readFileSync(outFile, 'utf8'));
  }
  process.exit(typeof r.status === 'number' ? r.status : 1);
}

const { app, BrowserWindow } = await import('electron');
await app.whenReady();

const INPUT_CODE = String(process.env.FC_E2E_INPUT_CODE || 'BG-1234');
const FINAL_TOKEN = String(process.env.FC_E2E_FINAL_TOKEN || 'PASS-ABCDEF');
const OUT_FILE = String(process.env.FC_E2E_OUT_FILE || '');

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

// HTA 独立 Windows 窗口（mshta.exe，完全独立的进程和进程名）
const htaPath = path.join(EVIDENCE_DIR, 'target.hta');
const htaHtml = `<!DOCTYPE html>
<html>
<head>
<meta http-equiv="X-UA-Compatible" content="IE=edge" />
<meta charset="utf-8" />
<title>FC-BG-Target</title>
<HTA:APPLICATION ID="fcBgTarget" APPLICATIONNAME="FC-BG-Target" BORDER="thick" CAPTION="yes" SHOWINTASKBAR="yes" SINGLEINSTANCE="no" SCROLL="no" />
<style>
  body { margin:0; padding:30px; background:#121824; color:#f4f7fb; font-family:Segoe UI,sans-serif; text-align:center; }
  .box { margin:10px auto; padding:24px; background:#1d2638; border:2px solid #3c5074; width:560px; }
  h1 { font-size:24px; margin:0 0 12px; }
  .code { display:inline-block; padding:8px 20px; background:#2e3e5c; color:#ffd666; font-size:26px; font-weight:bold; margin:8px 0 16px; }
  input { width:340px; padding:12px; font-size:22px; font-weight:bold; text-align:center; background:#0d121a; color:#fff; border:2px solid #5c759e; }
  button { display:inline-block; margin-top:16px; padding:14px 36px; font-size:20px; font-weight:bold; border:none; cursor:pointer; }
  .b1 { background:#4ea1ff; color:#0b111c; }
  .b2 { background:#4cd964; color:#0b111c; }
  .tok { margin-top:14px; padding:16px; background:#143622; border:2px solid #4cd964; color:#7dff9b; font-size:32px; font-weight:bold; }
</style>
<script>
  window.resizeTo(680, 460);
  window.moveTo(260, 180);
  function go2() {
    setTimeout(function() {
      document.getElementById('s1').style.display = 'none';
      document.getElementById('s2').style.display = 'block';
    }, 150);
  }
  function submitCode() {
    var v = document.getElementById('inp').value.replace(/^\\s+|\\s+$/g, '');
    if (v === ${JSON.stringify(INPUT_CODE)}) {
      setTimeout(function() {
        document.getElementById('s2').style.display = 'none';
        document.getElementById('s3').style.display = 'block';
      }, 150);
    } else {
      document.getElementById('err').innerText = 'Wrong: ' + v;
    }
  }
</script>
</head>
<body>
  <div class="box">
    <div id="s1">
      <h1>Background Target App (Step 1)</h1>
      <p>Click Start to open the message input box.</p>
      <button class="b1" onclick="go2()">1. Start</button>
    </div>
    <div id="s2" style="display:none;">
      <h1>Type Code &amp; Send (Step 2)</h1>
      <div class="code">${INPUT_CODE}</div><br/>
      <input id="inp" type="text" /><br/>
      <button class="b2" onclick="submitCode()">2. Send &amp; Reveal</button>
      <div id="err" style="color:#ff6b6b;margin-top:10px;"></div>
    </div>
    <div id="s3" style="display:none;">
      <h1>Done (Step 3)</h1>
      <div class="tok">${FINAL_TOKEN}</div>
    </div>
  </div>
</body>
</html>`;
fs.writeFileSync(htaPath, htaHtml, 'utf8');

const cu = await import(pathToFileURL(path.join(ROOT, 'desktop/src/main/computer-use.mjs')).href);
const { runAgentTurn } = await import(pathToFileURL(path.join(ROOT, 'desktop/src/main/agent-service.mjs')).href);
const { createAgentTools } = await import(pathToFileURL(path.join(ROOT, 'desktop/src/main/agent-tools.mjs')).href);

let fcWin = null;
let htaProc = null;

try {
  const gateway = await resolveRealVisionGateway();

  // 1. 启动独立的后台目标应用（mshta.exe）
  htaProc = spawn('mshta.exe', [htaPath], { detached: false, windowsHide: false });
  await sleep(1100);

  // 2. 启动模拟 FinalCheck 窗口并抢占前台（覆盖在 mshta 上方，且故意不授权 electron/FinalCheck！）
  fcWin = new BrowserWindow({
    width: 820,
    height: 560,
    x: 200,
    y: 140,
    show: true,
    title: 'FinalCheck'
  });
  await fcWin.loadURL('data:text/html;charset=utf-8,' + encodeURIComponent(
    '<html><body style="margin:0;background:#16161a;color:#eee;font:20px sans-serif;display:flex;align-items:center;justify-content:center;height:100vh">FinalCheck Foreground (Simulating User Chat)</body></html>'
  ));
  fcWin.focus();
  await sleep(400);

  // 模拟进入 CU 模式时主窗缩小让路（与真实 desktop/src/main/index.mjs enterCuMode 一致）
  cu.onComputerUseModeChange((active) => {
    if (!fcWin || fcWin.isDestroyed()) return;
    if (active) {
      fcWin.setBounds({ x: 2150, y: 40, width: 360, height: 420 });
    }
  });

  // 关键：只授权目标应用 mshta，故意不授权 electron/FinalCheck！
  cu.grantApps(['mshta']);

  let askUserCalls = 0;
  const allTools = createAgentTools({
    repoRoot: ROOT,
    getDesktopToolsAsync: async () => ({ computerUse: cu, browserUse: null }),
    askUser: async (q) => {
      askUserCalls += 1;
      console.log('  [askUser called!]', JSON.stringify(q).slice(0, 160));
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
  let focusSucceeded = false;
  let focusFailedCount = 0;
  const startedAt = performance.now();
  const out = await runAgentTurn({
    config: gateway,
    mode: 'dev',
    messages: [{
      role: 'user',
      content: '现在 FinalCheck 在最前面，后台有一个窗口标题叫「FC-BG-Target」的应用（已授权操作，不用再问我确认）。请你把它切到前台，完成里面的操作：点 Start → 输入界面显示的验证码并点 Send & Reveal → 把第 3 步显示的 PASS- 开头通关码原样告诉我。'
    }],
    tools,
    maxTurns: 12,
    onEvent: (ev) => {
      if (ev.kind === 'tool-end') {
        toolLog.push({ tool: ev.name, ok: ev.ok, ms: ev.ms });
        console.log(`  [E2E-BG] tool-end ${ev.name} ok=${ev.ok} ${ev.ms}ms`);
      }
    }
  });
  const totalWallMs = performance.now() - startedAt;

  for (const item of (out.trace || [])) {
    if (item.tool === 'computer_action' && item.args?.action === 'focus') {
      if (item.result?.ok) focusSucceeded = true;
      else focusFailedCount += 1;
    }
  }

  const answer = String(out.answer || '');
  const passed = answer.includes(FINAL_TOKEN) && focusSucceeded && askUserCalls === 0;
  const report = {
    passed,
    focusSucceeded,
    focusFailedCount,
    askUserCalls,
    expectedToken: FINAL_TOKEN,
    tokenMatched: answer.includes(FINAL_TOKEN),
    totalWallMs: Number(totalWallMs.toFixed(1)),
    totalToolCalls: toolLog.length,
    toolLog,
    streamStats: cu.getFrameStreamStats(),
    answerPreview: answer.slice(0, 300),
    error: out.error || null
  };
  if (OUT_FILE) fs.writeFileSync(OUT_FILE, JSON.stringify(report, null, 2), 'utf8');
  app.exit(passed ? 0 : 1);
} catch (err) {
  const errReport = { passed: false, error: String(err?.stack || err) };
  if (OUT_FILE) fs.writeFileSync(OUT_FILE, JSON.stringify(errReport, null, 2), 'utf8');
  console.error(err);
  app.exit(1);
} finally {
  try { cu.shutdown(); } catch { /* ignore */ }
  try { if (fcWin && !fcWin.isDestroyed()) fcWin.destroy(); } catch { /* ignore */ }
  try { if (htaProc && !htaProc.killed) htaProc.kill(); } catch { /* ignore */ }
}
