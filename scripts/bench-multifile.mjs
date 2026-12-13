// 多文件改动专项基准：只测「改多个文件」这一类工作，量化往返数 / 工具数 / 耗时 / token。
//
// 为什么单开一个：现有 probe-real-tasks-0346 覆盖调研/规划/GPU，但多文件批量改动只有任务 4/5 沾边，
// 而真机会话（D:\fcloud-fc）里最大的效率损耗恰恰在这——171 次工具调用分布在 161 个模型往返里，
// 其中 22 次 edit_file 各占一个往返（edit_file 不在 PARALLEL_TOOLS，且一次只能改一处）。
//
// 指标（每个任务都记）：
//   requests   模型请求次数 = 真实往返数（最关键的效率指标）
//   tools      工具调用总数
//   （真实网关下拿不到 prompt token 统计——那是模拟网关的记账；用往返数代替“贵不贵”）
//   wallMs     墙钟
//   edited     实际改到的文件数 / 期望数
//   viaNodeE   有多少次改动是绕过 edit_file 用 node -e / 脚本改的（严谨性指标，越低越好）
//
// 用法：node scripts/bench-multifile.mjs [--tasks=1,2,3] [--label=baseline|after] [--model=xxx]
import { mkdirSync, writeFileSync, readFileSync, existsSync } from 'node:fs';
import { mkdir, rm, readFile } from 'node:fs/promises';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';

const arg = (n, d) => process.argv.find((a) => a.startsWith(`--${n}=`))?.slice(n.length + 3) ?? d;
const root = fileURLToPath(new URL('../', import.meta.url));
const LABEL = arg('label', 'run');
const OUT = `D:/rcw-geo/.tmp/bench-multifile/${LABEL}`;
mkdirSync(OUT, { recursive: true });

const userCfg = JSON.parse(readFileSync(path.join(process.env.APPDATA, 'FinalCheck', 'config.json'), 'utf8'));

// 真实网关：优先 activeProvider，但它可能额度已耗尽（真机踩过：active=opendesignS 已 402）。
// 所以允许 --provider=<id> 显式指定；并先用一句最小请求探活，选第一个能回 200 的。
const pickProv = async () => {
  const all = (userCfg.providers || []).filter((p) => p.enabled !== false && p.apiKey && p.baseUrl);
  const forced = arg('provider', '');
  const candidates = forced ? all.filter((p) => p.id === forced) : [
    ...all.filter((p) => p.id === userCfg.activeProviderId),
    ...all.filter((p) => p.id !== userCfg.activeProviderId)
  ];
  for (const p of candidates) {
    const m = p.models?.[0]?.id || p.models?.[0] || MODEL_FALLBACK;
    try {
      const res = await fetch(String(p.baseUrl).replace(/\/+$/, '') + '/chat/completions', {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: 'Bearer ' + p.apiKey },
        body: JSON.stringify({ model: m, messages: [{ role: 'user', content: 'hi' }], max_tokens: 8, stream: false }),
        signal: AbortSignal.timeout(30000)
      });
      if (res.ok) { console.log(`[gateway] 探活成功：${p.name} (${p.id}) model=${m}`); return { prov: p, model: m }; }
      console.log(`[gateway] ${p.name} 探活失败 HTTP ${res.status}，换下一个`);
    } catch (e) { console.log(`[gateway] ${p.name} 探活异常 ${String(e?.message || e).slice(0, 60)}，换下一个`); }
  }
  return null;
};
const MODEL_FALLBACK = 'deepseek-v4.1-flash-eco';
const picked = await pickProv();
if (!picked) { console.error('没有探活通过的真实网关'); process.exit(1); }
const realProv = picked.prov;
const MODEL = arg('model', picked.model);
console.log(`[gateway] 使用 ${realProv.baseUrl} model=${MODEL} key=<len ${String(realProv.apiKey).length}>`);

// ---- 三个多文件任务：都要求「同一个改动套用到多个文件」，正是 edit_file 一次只能改一处的痛点 ----
const pad = (n) => `// 说明 ${n}：这个模块被多处引用，改动时必须全仓库一致。\n`.repeat(6);
const TASKS = [
  {
    id: 1, name: '批量改名（5 文件同一符号）',
    files: Object.fromEntries([1, 2, 3, 4, 5].map((i) => [
      `src/mod${i}.js`,
      `import { Logger as Log } from './log.js';\n\nexport function run${i}(x) {\n  Log.info('mod${i} start');\n  const v = x * ${i};\n  Log.debug('value', v);\n  return v;\n}\n\n` + pad(i)
    ])),
    prompt: '把 src/ 下 5 个模块里的 `Log.info(` 统一改成 `Log.notice(`（5 个文件都要改，别漏），改完列出每个文件改了几处。',
    // 验收：5 个文件都不再有 Log.info(，且都有 Log.notice(
    check: async (dir) => {
      let okFiles = 0, leftover = 0, changed = 0;
      for (let i = 1; i <= 5; i++) {
        const f = path.join(dir, `src/mod${i}.js`);
        if (!existsSync(f)) continue;
        const s = await readFile(f, 'utf8');
        if (!s.includes('Log.info(') && s.includes('Log.notice(')) okFiles++;
        if (s.includes('Log.info(')) leftover++;
        if (s.includes('Log.notice(')) changed++;
      }
      return { ok: okFiles === 5, files: 5, edited: changed, note: `改到=${changed}/5 残留Log.info=${leftover}` };
    }
  },
  {
    id: 2, name: '跨文件改 import 路径（6 文件）',
    files: Object.fromEntries([1, 2, 3, 4, 5, 6].map((i) => [
      `app/feature${i}.js`,
      `import { helper } from './utils/helpers.js';\nimport { cfg } from './config';\n\nexport const feature${i} = () => helper(cfg.mode${i});\n\n` + pad(i)
    ])),
    prompt: 'app/ 下 6 个文件都从 `./utils/helpers.js` 导入 helper，现在这个文件挪到了 `../shared/helpers.js`。把 6 个文件的 import 路径都改过来（只改这一处 import），改完逐个确认。',
    check: async (dir) => {
      let fixed = 0, old = 0;
      for (let i = 1; i <= 6; i++) {
        const f = path.join(dir, `app/feature${i}.js`);
        if (!existsSync(f)) continue;
        const s = await readFile(f, 'utf8');
        if (s.includes('../shared/helpers.js')) fixed++;
        if (s.includes('./utils/helpers.js')) old++;
      }
      return { ok: fixed === 6, files: 6, edited: fixed, note: `改到=${fixed}/6 残留旧路径=${old}` };
    }
  },
  {
    id: 3, name: '同一文件多处改（8 处）',
    files: {
      'src/theme.js': [
        "export const theme = {",
        "  primary: '#111',",
        "  secondary: '#222',",
        "  accent: '#333',",
        "  danger: '#444',",
        "  warning: '#555',",
        "  success: '#666',",
        "  info: '#777',",
        "  muted: '#888',",
        "};",
        "",
        "export const sizes = {",
        "  sm: 4,",
        "  md: 8,",
        "  lg: 12,",
        "};",
        ""
      ].join('\n')
    },
    prompt: 'src/theme.js 里 8 个颜色值都是占位的灰阶。把 primary/secondary/accent/danger/warning/success/info/muted 全部改成品牌色（#0a2540 为主色，其余你按同一色系给合理值），一个都不许漏，改完列出 8 个改前改后的值。',
    check: async (dir) => {
      const f = path.join(dir, 'src/theme.js');
      if (!existsSync(f)) return { ok: false, files: 1, edited: 0, note: '文件丢失' };
      const s = await readFile(f, 'utf8');
      const keys = ['primary', 'secondary', 'accent', 'danger', 'warning', 'success', 'info', 'muted'];
      const placeholders = new Set(['#111', '#222', '#333', '#444', '#555', '#666', '#777', '#888']);
      let changed = 0;
      for (const k of keys) {
        const m = s.match(new RegExp(`${k}:\\s*'(#[0-9a-fA-F]{3,8})'`));
        if (m && !placeholders.has(m[1].toLowerCase())) changed++;
      }
      return { ok: changed === 8, files: 1, edited: changed > 0 ? 1 : 0, note: `8 个颜色里改了 ${changed}` };
    }
  },
  {
    id: 4, name: '大规模重构（8 文件 × 2 处）',
    files: Object.fromEntries([1, 2, 3, 4, 5, 6, 7, 8].map((i) => [
      `svc/order${i}.js`,
      [
        "import { http } from './http.js';",
        "import { log } from './log.js';",
        '',
        `export async function load${i}(id) {`,
        `  log('fetch ${i}');`,
        "  const r = await http.get('/api/v1/item/' + id);",
        '  return r.data;',
        '}',
        '',
        '# pad\n'.repeat(8)
      ].join('\n')
    ])),
    prompt: 'svc/ 下 8 个文件的 API 路径都要从 /api/v1/ 升级到 /api/v2/，同时 http.get 改成 http.fetch（8 个文件都要改，共 16 处），改完报告每个文件的情况。',
    check: async (dir) => {
      let ok = 0, old = 0;
      for (let i = 1; i <= 8; i++) {
        const f = path.join(dir, `svc/order${i}.js`);
        if (!existsSync(f)) continue;
        const t = await readFile(f, 'utf8');
        if (t.includes('/api/v2/') && t.includes('http.fetch')) ok++;
        if (t.includes('/api/v1/') || t.includes('http.get')) old++;
      }
      return { ok: ok === 8, files: 8, edited: ok, note: `改到=${ok}/8 残留=${old}` };
    }
  }
];

const only = arg('tasks', '') ? arg('tasks').split(',').map(Number) : null;
const list = TASKS.filter((t) => !only || only.includes(t.id));
console.log(`[plan] ${list.length} 个多文件任务（真网关，串行）\n`);

const results = [];
for (const task of list) {
  const dir = path.join(OUT, `task-${task.id}`);
  await rm(dir, { recursive: true, force: true }).catch(() => {});
  const userData = path.join(dir, 'user-data');
  const sessionsDir = path.join(dir, 'sessions');
  await mkdir(userData, { recursive: true });
  await mkdir(sessionsDir, { recursive: true });

  process.env.FINALCHECK_SESSIONS_DIR = sessionsDir;
  const { createSimClient } = await import(pathToFileURL(path.join(root, 'scripts/sim/client.mjs')).href);
  const client = await createSimClient({
    label: `mf-${task.id}`, root, project: { name: `mf-${task.id}`, files: task.files },
    gateway: { url: 'http://127.0.0.1:9', requests: [] },
    model: MODEL, apiKey: realProv.apiKey,
    config: {
      providers: [{ id: 'real', name: 'Real', baseUrl: realProv.baseUrl, apiFormat: 'chat-completions', apiKey: realProv.apiKey, models: [{ id: MODEL, contextWindow: 128000 }], enabled: true }],
      activeProviderId: 'real'
    },
    approvals: 'approve', logDir: path.join(OUT, `task-${task.id}-log`)
  });
  const projectDir = client.projectDir;

  console.log(`\n===== 任务 ${task.id}：${task.name} =====`);
  const t0 = Date.now();
  let turn = null;
  try {
    const sid = await client.newSession(`mf-${task.id}`);
    turn = await Promise.race([
      client.send(sid, task.prompt),
      (async () => { await sleep(12 * 60 * 1000); return { answer: '', trace: [], timeout: true }; })()
    ]);
  } catch (e) {
    console.log(`  [error] ${String(e?.message || e).slice(0, 200)}`);
    results.push({ id: task.id, name: task.name, pass: false, note: '异常 ' + String(e?.message || e).slice(0, 100) });
    try { await client.close(); } catch { /* */ }
    continue;
  }
  const wallMs = Date.now() - t0;
  const trace = Array.isArray(turn?.trace) ? turn.trace : [];
  const events = Array.isArray(turn?.events) ? turn.events : [];
  // 真实网关下 gateway.requests 是空的（那是模拟网关的记账），改从事件流取往返数：
  // agent-service 每次模型请求都会发 activity（带 request: turn+1），取最大值 = 真实请求次数。
  const maxRequest = events.reduce((m, e) => Math.max(m, Number(e?.request) || 0), 0);
  const toolEnds = events.filter((e) => e.kind === 'tool-end').length;
  const requests = maxRequest || (toolEnds ? toolEnds + 1 : 0);
  const toolCounts = {};
  for (const x of trace) { const n = x?.tool || x?.name || '?'; toolCounts[n] = (toolCounts[n] || 0) + 1; }
  // 严谨性：有多少次改动绕过了 edit_file（node -e / fs.write 之类）
  const nodePatch = trace.filter((x) => (x.tool || x.name) === 'run_command'
    && /writeFileSync|writeFile\(|appendFileSync|fs\.promises\.write/.test(String(x.args || ''))).length;
  const editCalls = trace.filter((x) => (x.tool || x.name) === 'edit_file').length;
  const r = await task.check(projectDir);
  const rec = {
    id: task.id, name: task.name, pass: !!r.ok,
    wallMs, requests, tools: trace.length, toolCounts,
    editCalls, nodePatch, note: r.note, timeout: !!turn?.timeout,
    answerHead: String(turn?.answer || '').slice(0, 160).replace(/\n/g, ' ')
  };
  results.push(rec);
  console.log(`  ${rec.pass ? '✓ PASS' : '✗ FAIL'} | ${(wallMs / 1000) | 0}s | 往返=${rec.requests} 工具=${rec.tools} edit_file=${editCalls} node改文件=${nodePatch}`);
  console.log(`  ${r.note}`);
  try { await client.close(); } catch { /* */ }
}

console.log('\n========== 汇总 ==========');
console.log('任务 | 结果 | 墙钟 | 往返 | 工具 | edit_file | node改文件');
for (const r of results) {
  console.log(`[${r.id}] ${r.name} | ${r.pass ? "PASS" : "FAIL"} | ${((r.wallMs||0)/1000)|0}s | ${r.requests ?? "-"} | ${r.tools ?? "-"} | ${r.editCalls ?? "-"} | ${r.nodePatch ?? "-"}`);
}
const agg = {
  label: LABEL, model: MODEL, at: new Date().toISOString(),
  tasks: results.length,
  pass: results.filter((r) => r.pass).length,
  totalRequests: results.reduce((a, r) => a + (r.requests || 0), 0),
  totalTools: results.reduce((a, r) => a + (r.tools || 0), 0),
  totalEditCalls: results.reduce((a, r) => a + (r.editCalls || 0), 0),
  totalNodePatch: results.reduce((a, r) => a + (r.nodePatch || 0), 0),
  totalWallMs: results.reduce((a, r) => a + (r.wallMs || 0), 0),
};
console.log(`\n合计：${agg.pass}/${agg.tasks} 通过 | 往返 ${agg.totalRequests} | 工具 ${agg.totalTools} | edit_file ${agg.totalEditCalls} | node改文件 ${agg.totalNodePatch} | ${(agg.totalWallMs / 1000) | 0}s`);
writeFileSync(path.join(OUT, 'result.json'), JSON.stringify({ agg, results }, null, 2));
console.log('[saved]', path.join(OUT, 'result.json'));
process.exit(0);
