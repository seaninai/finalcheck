// 真机 MS Paint 画鸟极速 E2E 验收（验证 v0.45.3 四大修复）：
//   1. 启用与真客户端一致的工具集（含 run_command + view_image + computer_*），验证 0 次 Python PIL 读图量坐标
//   2. 验证 computer_screenshot(target="window", grid=true) 原生网格正常返回（~40ms）
//   3. 验证 computer_sequence 支持 drag 连招，几轮内画完几何小鸟（对比修复前 19 分钟 / 136 次调用）
//   4. 验证动作后自动回传始终保持 fast-window 窗口坐标系（0 次跳回缩放全屏）
import fs from 'node:fs';
import { mkdir, writeFile } from 'node:fs/promises';
import { spawn, spawnSync } from 'node:child_process';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const EVIDENCE_DIR = path.join(ROOT, '.tmp', 'e2e-cu-paint-fast');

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
      timeout: 180000,
      env: { ...baseEnv, FC_E2E_OUT_FILE: outFile }
    }
  );
  if (fs.existsSync(outFile)) {
    console.log('\n=== PAINT FAST E2E SUMMARY ===');
    console.log(fs.readFileSync(outFile, 'utf8'));
  }
  process.exit(typeof r.status === 'number' ? r.status : 1);
}

const { app } = await import('electron');
await app.whenReady();

const OUT_FILE = String(process.env.FC_E2E_OUT_FILE || '');
const cu = await import(pathToFileURL(path.join(ROOT, 'desktop/src/main/computer-use.mjs')).href);
const { runAgentTurn } = await import(pathToFileURL(path.join(ROOT, 'desktop/src/main/agent-service.mjs')).href);
const { createAgentTools } = await import(pathToFileURL(path.join(ROOT, 'desktop/src/main/agent-tools.mjs')).href);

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

function killPaint() {
  try { spawnSync('taskkill', ['/IM', 'mspaint.exe', '/F'], { windowsHide: true, stdio: 'ignore' }); } catch { /* ignore */ }
}

try {
  killPaint();
  await sleep(300);
  spawn('mspaint.exe', [], { detached: true, windowsHide: false });
  await sleep(1800);

  const beforeShot = await cu.captureScreen({ target: 'window' });
  const beforeBuf = beforeShot?.buf || Buffer.alloc(0);

  const allTools = createAgentTools({
    repoRoot: ROOT,
    getDesktopToolsAsync: async () => ({ computerUse: cu, browserUse: null }),
    askUser: async () => ({ answer: '同意' })
  });
  // 与真客户端一致：同时暴露 run_command + view_image + computer_*，检验模型不再走 Python PIL 量坐标弯路
  const tools = {
    computer_screenshot: allTools.computer_screenshot,
    computer_action: allTools.computer_action,
    computer_sequence: allTools.computer_sequence,
    computer_request_access: allTools.computer_request_access,
    run_command: allTools.run_command,
    view_image: allTools.view_image
  };

  const toolLog = [];
  const started = performance.now();
  const out = await runAgentTurn({
    config: await resolveRealVisionGateway(),
    mode: 'dev',
    messages: [{
      role: 'user',
      content: '屏幕前已经打开了 Windows 画图（Paint）。请直接用 Paint 画一只简笔小鸟（身体 + 头 + 嘴巴 + 两条腿，至少 4 笔）。提示：直接用 computer_screenshot(target:"window", grid:true) 看坐标，再用 computer_sequence 批量 drag 拖拽一次画完，不要用命令行写脚本，也不要保存文件，画完告诉我即可。'
    }],
    tools,
    maxTurns: 8,
    onEvent: (ev) => {
      if (ev.kind === 'tool-end') {
        toolLog.push({ tool: ev.name, ok: ev.ok, ms: ev.ms });
        console.log(`  [paint-fast] ${ev.name} ok=${ev.ok} ${ev.ms}ms`);
      }
    }
  });
  const wallMs = performance.now() - started;
  const trace = out.trace || [];
  const afterShot = await cu.captureScreen({ target: 'window' });
  const afterBuf = afterShot?.buf || Buffer.alloc(0);

  const runCmdCalls = trace.filter((t) => t.tool === 'run_command').length;
  const viewImgCalls = trace.filter((t) => t.tool === 'view_image').length;
  const seqWithDrag = trace.filter((t) => t.tool === 'computer_sequence' && t.result?.ok &&
    (t.result?.steps || []).some((s) => s.action === 'drag' || s.action === 'left_click_drag')).length;
  const gridUsed = trace.some((t) => t.tool === 'computer_screenshot' && t.result?.grid > 0);
  const obsSources = trace
    .filter((t) => (t.tool === 'computer_action' || t.tool === 'computer_sequence') && t.result?.observation)
    .map((t) => t.result.observation.windowSource);
  const jumpedToScreen = obsSources.some((s) => s === 'screen');
  const canvasChanged = Boolean(beforeBuf.length && afterBuf.length && !beforeBuf.equals(afterBuf));

  const summary = {
    passed: runCmdCalls === 0 && viewImgCalls === 0 && !jumpedToScreen && canvasChanged && seqWithDrag >= 1,
    wallMs: Number(wallMs.toFixed(1)),
    totalToolCalls: toolLog.length,
    runCmdCalls,
    viewImgCalls,
    seqWithDrag,
    gridUsed,
    obsSources,
    jumpedToScreen,
    canvasChanged,
    toolLog,
    answerPreview: String(out.answer || '').slice(0, 260)
  };
  if (OUT_FILE) fs.writeFileSync(OUT_FILE, JSON.stringify(summary, null, 2), 'utf8');
  app.exit(summary.passed ? 0 : 1);
} catch (err) {
  console.error('PAINT_FAST_E2E_ERR:', err);
  if (OUT_FILE) fs.writeFileSync(OUT_FILE, JSON.stringify({ error: String(err?.stack || err) }, null, 2), 'utf8');
  app.exit(1);
} finally {
  try { cu.shutdown(); } catch { /* ignore */ }
  killPaint();
}
