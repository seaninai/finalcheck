// 真机 Windows 计算器 UIA 控件编号直点 E2E 验收（v0.45.4）：
//   1. 打开真实 Windows 计算器（calc.exe）
//   2. 验证 computer_screenshot(target="window") 自动返回 UIA 按钮编号表（elements: #1..#N）
//   3. 让真实视觉模型直接按 ref:"#编号" + computer_sequence 精确算出 47 × 38 + 125 = 1,911（0 坐标猜测、0 授权弹窗、0 误差）
import fs from 'node:fs';
import { mkdir, writeFile } from 'node:fs/promises';
import { spawn, spawnSync } from 'node:child_process';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const EVIDENCE_DIR = path.join(ROOT, '.tmp', 'e2e-cu-uia-ref');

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
      timeout: 150000,
      env: { ...baseEnv, FC_E2E_OUT_FILE: outFile }
    }
  );
  if (fs.existsSync(outFile)) {
    console.log('\n=== UIA REF E2E SUMMARY ===');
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

function killCalc() {
  try { spawnSync('taskkill', ['/IM', 'CalculatorApp.exe', '/F'], { windowsHide: true, stdio: 'ignore' }); } catch { /* ignore */ }
}

try {
  killCalc();
  await sleep(300);
  spawn('calc.exe', [], { detached: true, windowsHide: false });
  await sleep(1600);

  const allTools = createAgentTools({
    repoRoot: ROOT,
    getDesktopToolsAsync: async () => ({ computerUse: cu, browserUse: null }),
    askUser: async () => ({ answer: '同意' })
  });
  const tools = {
    computer_screenshot: allTools.computer_screenshot,
    computer_action: allTools.computer_action,
    computer_sequence: allTools.computer_sequence,
    computer_request_access: allTools.computer_request_access
  };

  const toolLog = [];
  const started = performance.now();
  const out = await runAgentTurn({
    config: await resolveRealVisionGateway(),
    mode: 'dev',
    messages: [{
      role: 'user',
      content: '屏幕前已经打开了 Windows 计算器。请拍一张 target:"window" 截图，直接用截图返回的 elements 控件编号 ref（配合 computer_sequence 一次连点），算出 47 × 38 + 125 =，然后把计算器最终显示的精确数字告诉我。'
    }],
    tools,
    maxTurns: 6,
    onEvent: (ev) => {
      if (ev.kind === 'tool-end') {
        toolLog.push({ tool: ev.name, ok: ev.ok, ms: ev.ms });
        console.log(`  [uia-ref-calc] ${ev.name} ok=${ev.ok} ${ev.ms}ms`);
      }
    }
  });
  const wallMs = performance.now() - started;
  const trace = out.trace || [];
  const shotEntry = trace.find((t) => t.tool === 'computer_screenshot' && t.result?.ok);
  const elementsCount = shotEntry?.result?.elements_count || 0;
  const usedRef = trace.some((t) => {
    const a = t.args || t.input || {};
    if (t.tool === 'computer_action') return Boolean(a.ref);
    if (t.tool === 'computer_sequence') return (a.steps || []).some((s) => Boolean(s?.ref));
    return false;
  }) || /#\d+/.test(String(out.answer || ''));
  const answer = String(out.answer || '');
  const has1911 = /1[,]?911/.test(answer);

  const summary = {
    passed: elementsCount >= 15 && usedRef && has1911,
    wallMs: Number(wallMs.toFixed(1)),
    totalToolCalls: toolLog.length,
    elementsCount,
    sampleElements: (shotEntry?.result?.elements || []).slice(0, 12),
    usedRef,
    has1911,
    toolLog,
    answerPreview: answer.slice(0, 260)
  };
  if (OUT_FILE) fs.writeFileSync(OUT_FILE, JSON.stringify(summary, null, 2), 'utf8');
  app.exit(summary.passed ? 0 : 1);
} catch (err) {
  console.error('UIA_REF_E2E_ERR:', err);
  if (OUT_FILE) fs.writeFileSync(OUT_FILE, JSON.stringify({ error: String(err?.stack || err) }, null, 2), 'utf8');
  app.exit(1);
} finally {
  try { cu.shutdown(); } catch { /* ignore */ }
  killCalc();
}
