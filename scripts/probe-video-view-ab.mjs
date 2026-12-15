// 0.38.1 视频看图效率 A/B：用同一个真网关、同一段 6 秒视频、同一句提示词，
// 分别跑「旧版应用」和「新版应用」，数它实际看了几帧、调了几次 view_image / capture_screenshot。
//
// 为什么必须用桌面应用：`capture_screenshot` 的视频联系图依赖 Electron 隐藏窗口，
// 纯 Node 的 sim 测试台走不到这条路径（会报「需要 Electron 主进程」）。
//
// 用法：
//   node scripts/probe-video-view-ab.mjs --exe=D:/path/FinalCheck.exe --label=before
//   node scripts/probe-video-view-ab.mjs --exe=desktop/release/win-unpacked/FinalCheck.exe --label=after
// 结果：D:/rcw-geo/.tmp/video-view-ab/<label>/result.json（含工具统计、耗时、回答）
import { spawn, execFileSync } from 'node:child_process';
import { copyFileSync, mkdirSync, writeFileSync, readFileSync, existsSync } from 'node:fs';
import { mkdir, rm } from 'node:fs/promises';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';

const arg = (n, d) => process.argv.find((a) => a.startsWith(`--${n}=`))?.slice(n.length + 3) ?? d;
const root = path.resolve(fileURLToPath(new URL('../', import.meta.url)));
const label = arg('label', 'run');
const exe = path.resolve(arg('exe', path.join(root, 'desktop/release/win-unpacked/FinalCheck.exe')));
const PORT = Number(arg('port', String(9600 + Math.floor(Math.random() * 200))));
const TIMEOUT_MIN = Number(arg('timeout-min', '12'));
const OUT = path.join('D:/rcw-geo/.tmp/video-view-ab', label);
const video = 'D:/rcw-geo/.tmp/video-grid-fixture/grid.mp4';
if (!existsSync(exe)) { console.error(`找不到应用：${exe}`); process.exit(1); }
if (!existsSync(video)) { console.error(`找不到测试视频：${video}`); process.exit(1); }

mkdirSync(OUT, { recursive: true });
const project = path.join(OUT, 'project');
const userData = path.join(OUT, 'user-data');
await rm(project, { recursive: true, force: true });
await rm(userData, { recursive: true, force: true });
await mkdir(path.join(project, '.finalcheck'), { recursive: true });
await mkdir(userData, { recursive: true });
copyFileSync(video, path.join(project, 'promo.mp4'));
writeFileSync(path.join(project, 'README.md'), 'promo.mp4 是一段 6 秒的宣传片样片（640x360）。画面里有计时器。\n');

// ---- 真网关：从用户 FC 配置里挑第一个探活能回 200 的 ----
const userCfg = JSON.parse(readFileSync(path.join(process.env.APPDATA, 'FinalCheck', 'config.json'), 'utf8'));
const all = (userCfg.providers || []).filter((p) => p.enabled !== false && p.apiKey && p.baseUrl);
const candidates = [
  ...all.filter((p) => p.id === userCfg.activeProviderId),
  ...all.filter((p) => p.id !== userCfg.activeProviderId)
];
let picked = null;
for (const p of candidates) {
  const m = p.models?.[0]?.id || p.models?.[0] || 'deepseek-v4.1-flash-eco';
  try {
    const res = await fetch(String(p.baseUrl).replace(/\/+$/, '') + '/chat/completions', {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: 'Bearer ' + p.apiKey },
      body: JSON.stringify({ model: m, messages: [{ role: 'user', content: 'hi' }], max_tokens: 8, stream: false }),
      signal: AbortSignal.timeout(30000)
    });
    if (res.ok) { picked = { p, model: m }; break; }
    console.log(`[gateway] ${p.name} 探活 HTTP ${res.status}，换下一个`);
  } catch (e) { console.log(`[gateway] ${p.name} 探活异常 ${String(e?.message || e).slice(0, 60)}`); }
}
if (!picked) { console.error('没有探活通过的真实网关'); process.exit(1); }
const provider = picked.p;
const model = picked.model;
console.log(`[gateway] ${provider.baseUrl} model=${model} key=<len ${String(provider.apiKey).length}>`);
console.log(`[app] ${exe}`);

// ---- 应用配置（真网关 + 完全权限，任务只读图片）----
writeFileSync(path.join(userData, 'config.json'), JSON.stringify({
  providers: [{
    id: 'real', name: 'Real', baseUrl: provider.baseUrl, apiFormat: 'chat-completions',
    apiKey: provider.apiKey, enabled: true,
    models: [{ id: model, contextWindow: 128000, maxOutputTokens: 8192, vision: true }]
  }],
  activeProviderId: 'real', activeModel: model,
  permissionMode: 'full', language: 'zh', theme: 'dark'
}, null, 2));
writeFileSync(path.join(userData, 'projects.json'), JSON.stringify({
  projects: [{ id: 'p-ab', name: 'p-ab', path: project, createdAt: 0 }], activeProjectId: 'p-ab'
}, null, 2));
writeFileSync(path.join(userData, 'hooks.json'), '{}');

const { ELECTRON_RUN_AS_NODE: _n, ...env0 } = process.env;
const { FINALCHECK_SESSIONS_DIR: _d, FINALCHECK_SESSION_STORE: _s, ...cleanEnv } = env0;
const child = spawn(exe, [`--remote-debugging-port=${PORT}`, `--user-data-dir=${userData}`, '--no-first-run'], {
  env: {
    ...cleanEnv,
    FINALCHECK_UI_SELFCHECK: '1',
    FINALCHECK_CONFIG_FILE: path.join(userData, 'config.json'),
    FINALCHECK_PROJECTS_FILE: path.join(userData, 'projects.json'),
    FINALCHECK_HOOKS_FILE: path.join(userData, 'hooks.json'),
    FINALCHECK_DEFAULT_PROJECT: project
  },
  stdio: 'ignore'
});
const killApp = () => { try { execFileSync('taskkill', ['/PID', String(child.pid), '/T', '/F'], { stdio: 'ignore' }); } catch { /* */ } };

let ws = null; let seq = 0;
const pending = new Map();
const cdp = (method, params = {}) => new Promise((res, rej) => {
  const id = ++seq; pending.set(id, { res, rej });
  ws.send(JSON.stringify({ id, method, params }));
  setTimeout(() => { if (pending.has(id)) { pending.delete(id); rej(new Error('timeout ' + method)); } }, 60000);
});
const ev = async (expression) => (await cdp('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true }))?.result?.value;
const busy = () => ev(`(document.querySelector('textarea')?.placeholder || '').includes('排队')`);
const shot = async (name) => {
  try {
    const r = await cdp('Page.captureScreenshot', { format: 'png' });
    writeFileSync(path.join(OUT, name), Buffer.from(r.data, 'base64'));
  } catch { /* */ }
};

const prompt = arg('prompt', '实际检查项目里的 promo.mp4（约 6 秒）。请用你的截图/看图工具，分别看 0.5、1.5、2.5、3.5、4.5、5.5 秒这 6 个时间点的画面，然后逐个列出那个时间点画面里的主要内容和计时器读数。必须实际看图，不要凭文件名或代码猜。');

const result = { label, exe, model, provider: provider.id, at: new Date().toISOString() };
let error = null;
try {
  let page = null;
  for (let i = 0; i < 80 && !page; i++) {
    await sleep(500);
    try { page = (await (await fetch(`http://127.0.0.1:${PORT}/json/list`)).json()).find((t) => t.type === 'page' && !String(t.url).startsWith('devtools')); } catch { /* wait */ }
  }
  if (!page) throw new Error('CDP 没起来');
  ws = new WebSocket(page.webSocketDebuggerUrl);
  await new Promise((res, rej) => { ws.onopen = res; ws.onerror = () => rej(new Error('ws 连接失败')); });
  ws.onmessage = (m) => {
    const msg = JSON.parse(m.data); const p = pending.get(msg.id); if (!p) return;
    pending.delete(msg.id); msg.error ? p.rej(new Error(JSON.stringify(msg.error))) : p.res(msg.result);
  };
  for (let i = 0; i < 120; i++) { if (await ev("!!document.querySelector('textarea')").catch(() => false)) break; await sleep(500); }
  await sleep(1200);

  // 关闭可能挡住输入的弹层（欢迎/更新提示），失败不影响
  await ev(`(() => { for (const b of document.querySelectorAll('button')) if (/知道了|关闭|稍后|跳过/.test(b.textContent || '')) b.click(); return 1; })()`).catch(() => {});
  const setText = (text) => ev(`(() => { const ta = document.querySelector('textarea'); ta.focus();
    const set = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set;
    set.call(ta, ${JSON.stringify(text)}); ta.dispatchEvent(new Event('input', { bubbles: true })); return ta.value.length; })()`);
  const enter = () => ev(`document.querySelector('textarea').dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }))`);
  result.typed = await setText(prompt);
  await sleep(300);
  await enter();
  const t0 = Date.now();
  let started = false; let idle = 0;
  while (Date.now() - t0 < TIMEOUT_MIN * 60 * 1000) {
    await sleep(1000);
    const b = await busy().catch(() => false);
    if (b) { started = true; idle = 0; } else if (started) { idle += 1; if (idle >= 6) break; }
    else if (Date.now() - t0 > 20000) throw new Error('回合没开始（消息没发出去）');
  }
  result.started = started;
  result.wallMs = Date.now() - t0;
  result.timedOut = !started || Date.now() - t0 >= TIMEOUT_MIN * 60 * 1000;
  await shot('final.png');
} catch (e) {
  error = String(e?.stack || e);
  result.error = error;
  try { await shot('error.png'); } catch { /* */ }
} finally {
  killApp();
  await sleep(1500);
}

// ---- 从项目会话库取指标 ----
try {
  const dbPath = path.join(project, '.finalcheck', 'finalcheck.db');
  if (existsSync(dbPath)) {
    for (const ext of ['', '-wal', '-shm']) {
      const src = dbPath + ext;
      if (existsSync(src)) copyFileSync(src, path.join(OUT, 'db' + ext));
    }
    const { DatabaseSync } = await import('node:sqlite');
    const db = new DatabaseSync(path.join(OUT, 'db'));
    const sid = db.prepare("select id, title from session order by updated_at desc limit 1").get();
    result.session = sid || null;
    if (sid) {
      const tools = db.prepare(`select json_extract(p.data_json,'$.name') n, count(*) c
        from part p join message m on p.message_id=m.id
        where m.session_id=? and p.type='tool' group by n order by c desc`).all(sid.id);
      result.tools = Object.fromEntries(tools.map((x) => [x.n, x.c]));
      result.totalTools = tools.reduce((a, x) => a + x.c, 0);
      const vi = db.prepare(`select count(*) calls,
        sum(coalesce(json_array_length(json_extract(p.data_json,'$.args'),'$.paths'),
            case when json_extract(p.data_json,'$.args.path') is not null then 1 else 0 end)) imgs
        from part p join message m on p.message_id=m.id
        where m.session_id=? and p.type='tool' and json_extract(p.data_json,'$.name')='view_image'`).get(sid.id);
      result.viewImage = { calls: vi.calls || 0, images: vi.imgs || 0 };
      const cs = db.prepare(`select count(*) calls,
        sum(coalesce(json_extract(p.data_json,'$.result.imagesAttached'),0)) imgs,
        sum(case when json_extract(p.data_json,'$.args','$.times') is not null then 1 else 0 end) withTimes
        from part p join message m on p.message_id=m.id
        where m.session_id=? and p.type='tool' and json_extract(p.data_json,'$.name')='capture_screenshot'`).get(sid.id);
      result.capture = { calls: cs.calls || 0, images: cs.imgs || 0, withTimes: cs.withTimes || 0 };
      const attached = db.prepare(`select sum(coalesce(json_extract(p.data_json,'$.result.imagesAttached'),0)) n
        from part p join message m on p.message_id=m.id
        where m.session_id=? and p.type='tool'`).get(sid.id);
      result.imagesAttached = attached.n || 0;
      const ff = db.prepare(`select count(*) c from part p join message m on p.message_id=m.id
        where m.session_id=? and p.type='tool' and json_extract(p.data_json,'$.name')='run_command'
        and json_extract(p.data_json,'$.args') like '%ffmpeg%'`).get(sid.id);
      result.ffmpeg = ff.c || 0;
      const rt = db.prepare(`select max(cast(json_extract(p.data_json,'$.round') as int)) r
        from part p join message m on p.message_id=m.id
        where m.session_id=? and p.type='tool'`).get(sid.id);
      result.requests = (rt.r ?? -1) + 1;
      const msg = db.prepare(`select content, worked_ms, interrupted, error from message
        where session_id=? and role='assistant' order by created_at desc limit 1`).get(sid.id);
      result.workedMs = msg?.worked_ms ?? null;
      result.interrupted = msg?.interrupted ?? null;
      result.messageError = msg?.error ?? null;
      result.answer = String(msg?.content || '').slice(0, 2000);
      const timers = ['0.500', '1.500', '2.500', '3.500', '4.500', '5.500'];
      result.timersSeen = timers.filter((t) => String(msg?.content || '').includes(t)).length;
    }
    db.close();
  }
} catch (e) {
  result.metricsError = String(e?.message || e);
}

writeFileSync(path.join(OUT, 'result.json'), JSON.stringify(result, null, 2));
console.log(JSON.stringify(result, null, 2));
process.exit(0);
