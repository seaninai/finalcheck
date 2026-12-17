// 子代理并发负载基准：同一份工作，分别用 0 / 4 / 10 个子代理并行跑，
// 量墙钟、进程 CPU（user+system）和峰值 RSS。假网关，毫秒级、不产生模型费用。
//
// 用法：
//   node scripts/bench-subagent-concurrency.mjs                 # 跑 0/4/10 三档
//   node scripts/bench-subagent-concurrency.mjs --one=10        # 只跑一档（内部用）
//
// 注意：sim 客户端与假网关在同一个 Node 进程里，CPU/RSS 含网关本身；对比的是相对值，
// 不是「Electron 应用的绝对内存」。真实应用里子代理也在主进程内，趋势一致。
import { execFileSync } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { mkdir, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const root = path.resolve(fileURLToPath(new URL('../', import.meta.url)));
const OUT = path.join(root, '.tmp', 'bench-subagent-concurrency');
const one = process.argv.find((a) => a.startsWith('--one='))?.slice(6);

async function runOne(n) {
  const { startGateway } = await import(pathToFileURL(path.join(root, 'scripts/sim/gateway.mjs')).href);
  const { createSimClient } = await import(pathToFileURL(path.join(root, 'scripts/sim/client.mjs')).href);
  const dir = path.join(OUT, `n${n}`);
  await rm(dir, { recursive: true, force: true });
  await mkdir(dir, { recursive: true });

  let projectDir = '';
  const pad = '// 这是模块里的一段说明，用来制造真实的文件读取与上下文体积。\n'.repeat(1600);
  const respond = (body, { kind } = {}) => {
    const msgs = Array.isArray(body?.messages) ? body.messages : [];
    const hasTool = msgs.some((m) => m?.role === 'tool');
    if (kind === 'subagent') {
      const user = String(msgs.find((m) => m?.role === 'user')?.content || '');
      const idx = (/mod(\d+)/.exec(user) || [, '0'])[1];
      const reads = msgs.filter((m) => m?.role === 'tool').length;
      if (reads < 3) {
        return {
          delayMs: 80,
          content: '',
          toolCalls: [{ name: 'read_file', args: { path: `${projectDir}/src/mod${idx}.js`, offset: reads * 20000, limit: 20000 } }]
        };
      }
      return { delayMs: 60, content: `模块 ${idx} 读完了，导出 run${idx}。证据 src/mod${idx}.js:1` };
    }
    if (kind === 'main') {
      if (n === 0) return { content: '这次不分子代理。' };
      if (!hasTool) {
        return {
          delayMs: 50,
          content: `我分给 ${n} 个子代理并行查。`,
          toolCalls: Array.from({ length: n }, (_, i) => ({
            name: 'spawn_agent',
            args: { description: `查模块 ${i}`, prompt: `读 ${projectDir}/src/mod${i}.js 并报告导出`, type: 'explore' }
          }))
        };
      }
      return { content: '都查完了。' };
    }
    return { content: 'ok' };
  };

  const gateway = await startGateway({ respond });
  const files = Object.fromEntries(Array.from({ length: Math.max(n, 1) }, (_, i) => [
    `src/mod${i}.js`,
    `import { x } from './x.js';\nexport const run${i} = (v) => v + ${i};\n\n${pad}`
  ]));
  const client = await createSimClient({
    label: `sub-${n}`,
    root: dir,
    project: { name: 'sub', files },
    gateway,
    model: 'sim-model',
    apiKey: 'sim-key',
    config: { permissionMode: 'full', toolConcurrency: 10 }
  });
  projectDir = client.projectDir;
  const sid = await client.newSession(`sub-${n}`);

  let peak = process.memoryUsage().rss;
  const timer = setInterval(() => { peak = Math.max(peak, process.memoryUsage().rss); }, 30);
  const cpu0 = process.cpuUsage();
  const t0 = Date.now();
  let turn = null;
  let error = null;
  try {
    turn = await client.send(sid, `把 src/ 下 ${Math.max(n, 1)} 个模块分别查清楚，最后汇总。`);
  } catch (e) {
    error = String(e?.message || e);
  }
  const wallMs = Date.now() - t0;
  const cpu = process.cpuUsage(cpu0);
  clearInterval(timer);
  const peakRss = Math.max(peak, process.memoryUsage().rss);

  const subagentCalls = (turn?.trace || []).filter((x) => (x.tool || x.name) === 'spawn_agent').length;
  const subagentRequests = gateway.requests.filter((r) => r.kind === 'subagent').length;
  const out = {
    n,
    wallMs,
    cpuMs: Math.round((cpu.user + cpu.system) / 1000),
    cpuUserMs: Math.round(cpu.user / 1000),
    cpuSystemMs: Math.round(cpu.system / 1000),
    peakRssMB: Math.round(peakRss / 1024 / 1024),
    rssAfterMB: Math.round(process.memoryUsage().rss / 1024 / 1024),
    subagentCalls,
    subagentRequests,
    error: error || turn?.error || null,
    answerHead: String(turn?.answer || '').slice(0, 80)
  };
  try { await client.close(); } catch { /* */ }
  try { await gateway.close(); } catch { /* */ }
  return out;
}

if (one != null) {
  const r = await runOne(Number(one));
  writeFileSync(path.join(OUT, `result-${one}.json`), JSON.stringify(r, null, 2));
  console.log(JSON.stringify(r));
  process.exit(r.error ? 1 : 0);
}

const results = [];
for (const n of [0, 4, 10]) {
  const r = execFileSync(process.execPath, [fileURLToPath(import.meta.url), `--one=${n}`], { encoding: 'utf8', timeout: 300000 });
  const line = r.trim().split('\n').filter(Boolean).pop();
  results.push(JSON.parse(line));
}
writeFileSync(path.join(OUT, 'summary.json'), JSON.stringify({
  at: new Date().toISOString(),
  cpuCores: os.cpus().length,
  totalMemGB: Math.round(os.totalmem() / 1024 / 1024 / 1024),
  freeMemGB: Math.round(os.freemem() / 1024 / 1024 / 1024),
  results
}, null, 2));
console.log('\n| 子代理 | 墙钟 | CPU(user+sys) | 峰值 RSS | spawn_agent | 子代理请求 |');
console.log('|---|---|---|---|---|---|');
for (const r of results) {
  console.log(`| ${r.n} | ${(r.wallMs / 1000).toFixed(1)}s | ${r.cpuMs}ms | ${r.peakRssMB}MB | ${r.subagentCalls} | ${r.subagentRequests} |`);
}
console.log(`\n机器：${os.cpus().length} 核 / ${Math.round(os.totalmem() / 1024 / 1024 / 1024)}GB 内存`);
