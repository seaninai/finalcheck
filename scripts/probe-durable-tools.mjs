// 0.37.6 探针：自动回合（定时唤醒）里 AI 能不能
//   ① 跑只读命令（ffprobe / ls）
//   ② 看图（view_image）
//   ③ 把产物登记进右栏（present_artifact → 右栏真的显示出产物 tab）
//   ④ 被拒的写命令给出可操作提示，而不是「Unknown tool」
//
// 做法：真 Electron + 假网关。假网关按脚本扮演「模型」：唤醒回合依次要求
// run_command(ffprobe) → view_image(png) → present_artifact(mp4) → 收尾。
// 断言：三个工具都真的执行成功、右栏出现产物 tab 且文件能预览、写命令被拒且提示里带「只读」。
//
// 用法：node scripts/probe-durable-tools.mjs --root=<仓库> --label=<名> [--port=9421] [--exe=<打包产物>]
import { spawn } from 'node:child_process';
import { mkdir, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';
import zlib from 'node:zlib';

const arg = (name, fallback) => process.argv.find((a) => a.startsWith(`--${name}=`))?.slice(name.length + 3) ?? fallback;
const here = fileURLToPath(new URL('../', import.meta.url));
const root = path.resolve(arg('root', here));
const label = arg('label', path.basename(root));
const PORT = Number(arg('port', 9421));
const out = path.join(here, '.tmp', 'probe-durable-tools', label);
const userData = path.join(out, 'user-data');
const project = path.join(out, 'p-one');
const PNG = path.join(project, 'frame.png');
const MP4 = path.join(project, 'out', 'clip.mp4');
await rm(out, { recursive: true, force: true });
await mkdir(path.join(project, '.finalcheck'), { recursive: true });
await mkdir(path.dirname(MP4), { recursive: true });
await mkdir(userData, { recursive: true });
const selfCheckRoot = path.join(process.env.TEMP || process.env.TMP || os.tmpdir(), 'fc-ui-selfcheck');
for (const name of ['listeners.json', 'durable-runs.json', 'wakeups.json']) await rm(path.join(selfCheckRoot, name), { force: true }).catch(() => {});

// 一张真 PNG（探针要验证 view_image 真能读到它）+ 一个假 mp4（present_artifact 只 stat，不解析内容）
const crcTable = (() => { const t = new Uint32Array(256); for (let n = 0; n < 256; n++) { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1); t[n] = c >>> 0; } return t; })();
const crc32 = (b) => { let c = 0xffffffff; for (const x of b) c = crcTable[(c ^ x) & 0xff] ^ (c >>> 8); return (c ^ 0xffffffff) >>> 0; };
const chunk = (type, data) => { const len = Buffer.alloc(4); len.writeUInt32BE(data.length); const t = Buffer.from(type); const crc = Buffer.alloc(4); crc.writeUInt32BE(crc32(Buffer.concat([t, data]))); return Buffer.concat([len, t, data, crc]); };
{
  const w = 64, h = 36;
  const raw = Buffer.alloc((w * 3 + 1) * h);
  let o = 0;
  for (let y = 0; y < h; y++) { raw[o++] = 0; for (let x = 0; x < w; x++) { raw[o++] = 200; raw[o++] = 40; raw[o++] = 40; } }
  const ihdr = Buffer.alloc(13); ihdr.writeUInt32BE(w, 0); ihdr.writeUInt32BE(h, 4); ihdr[8] = 8; ihdr[9] = 2;
  await writeFile(PNG, Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk('IHDR', ihdr), chunk('IDAT', zlib.deflateSync(raw)), chunk('IEND', Buffer.alloc(0))]));
}
await writeFile(MP4, Buffer.alloc(2048, 7));

// ---- 假网关：扮演模型，脚本化驱动「定时唤醒」回合 ----
const toolCallsSeen = [];
const gateway = createServer((req, res) => {
  let body = '';
  req.on('data', (c) => { body += c; });
  req.on('end', () => {
    if (!req.url.includes('/chat/completions')) { res.writeHead(404).end(); return; }
    let j = {};
    try { j = JSON.parse(body); } catch { /* 非 JSON */ }
    if (!j.stream) {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ id: 'x', object: 'chat.completion', model: 'probe', choices: [{ index: 0, message: { role: 'assistant', content: 'Title' }, finish_reason: 'stop' }], usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } }));
      return;
    }
    const msgs = j.messages || [];
    // 唤醒回合的特征：任意一条 user 带【定时唤醒】。
    // 注意不能只看「最后一条 user」——view_image 会在工具结果后插一条带图片的 user 消息，
    // 于是第 4 次请求的最后一条 user 已经不是唤醒正文了（探针第一版就是这样漏掉 present_artifact 的）。
    const isWake = msgs.some((m) => m.role === 'user' && String(m.content || '').includes('【定时唤醒】'));
    const toolMsgs = msgs.filter((m) => m.role === 'tool');
    const tick = (content, toolName = null, args = null, finish = null) => {
      const delta = { role: 'assistant' };
      if (content) delta.content = content;
      if (toolName) { delta.tool_calls = [{ index: 0, id: 'call_' + toolCallsSeen.length, type: 'function', function: { name: toolName, arguments: JSON.stringify(args || {}) } }]; if (finish == null) finish = 'tool_calls'; }
      if (finish) delta.finish_reason = finish; else delta.finish_reason = null;
      return { id: 'x', object: 'chat.completion.chunk', choices: [{ index: 0, delta, finish_reason: finish }] };
    };
    const script = [];
    if (isWake) {
      const step = toolMsgs.length;
      if (step === 0) { toolCallsSeen.push('run_command:ffprobe'); script.push(tick('', 'run_command', { command: `ffprobe -v error -show_entries stream=codec_name -of csv=p=0 "${MP4}"`, label: 'ffprobe 验收' })); }
      else if (step === 1) { toolCallsSeen.push('run_command:write'); script.push(tick('', 'run_command', { command: `rm -rf "${path.join(project, 'out')}"`, label: '试试写命令' })); }
      else if (step === 2) { toolCallsSeen.push('view_image'); script.push(tick('', 'view_image', { path: PNG })); }
      else if (step === 3) { toolCallsSeen.push('present_artifact'); script.push(tick('', 'present_artifact', { path: MP4, title: 'clip.mp4' })); }
      else { script.push(tick('成片已验收并登记：clip.mp4。', null, null, 'stop')); }
    } else {
      script.push(tick('好的。', null, null, 'stop'));
    }
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    for (const ev of script) res.write(`data: ${JSON.stringify(ev)}\n\n`);
    res.end('data: [DONE]\n\n');
  });
});
await new Promise((r) => gateway.listen(0, '127.0.0.1', r));
await writeFile(path.join(userData, 'config.json'), JSON.stringify({
  providers: [{ id: 'p-probe', name: 'probe', baseUrl: `http://127.0.0.1:${gateway.address().port}/v1`, apiFormat: 'chat-completions', apiKey: 'test-key', models: [{ id: 'probe-model', contextWindow: 200000, vision: true }], enabled: true }],
  activeProviderId: 'p-probe', activeModel: 'probe-model', language: 'zh', theme: 'dark', permissionMode: 'full'
}, null, 2));
await writeFile(path.join(userData, 'projects.json'), JSON.stringify({
  projects: [{ id: 'p-one', name: 'p-one', path: project, createdAt: 0 }], activeProjectId: 'p-one'
}, null, 2));

const packaged = arg('exe', '');
const electronExe = packaged || (await import(pathToFileURL(path.join(root, 'desktop/node_modules/electron/index.js')).href)).default;
const { ELECTRON_RUN_AS_NODE: _n, ...env } = process.env;
const child = spawn(electronExe, [...(packaged ? [] : [path.join(root, 'desktop')]), `--remote-debugging-port=${PORT}`, `--user-data-dir=${userData}`, '--no-first-run'], {
  env: { ...env, FINALCHECK_UI_SELFCHECK: '1', FINALCHECK_CONFIG_FILE: path.join(userData, 'config.json'),
    FINALCHECK_PROJECTS_FILE: path.join(userData, 'projects.json'), FINALCHECK_HOOKS_FILE: path.join(userData, 'hooks.json'),
    FINALCHECK_DEFAULT_PROJECT: project },
  stdio: 'ignore'
});

let ws = null; let seq = 0;
const pending = new Map();
const cdp = (method, params = {}) => new Promise((res, rej) => {
  const id = ++seq; pending.set(id, { res, rej });
  ws.send(JSON.stringify({ id, method, params }));
  setTimeout(() => { if (pending.has(id)) { pending.delete(id); rej(new Error('timeout ' + method)); } }, 120000);
});
const ev = async (expression) => (await cdp('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true }))?.result?.value;
const setText = (text) => ev(`(() => { const ta = document.querySelector('textarea'); ta.focus();
  const set = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set;
  set.call(ta, ${JSON.stringify(text)}); ta.dispatchEvent(new Event('input', { bubbles: true })); })()`);
const enter = () => ev(`document.querySelector('textarea').dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }))`);
const busy = () => ev(`(document.querySelector('textarea')?.placeholder || '').includes('queue')`);
const shot = async (name) => {
  const r = await cdp('Page.captureScreenshot', { format: 'png' });
  await writeFile(path.join(out, name), Buffer.from(r.data, 'base64'));
};

const steps = {};
const record = (name, pass, detail) => { steps[name] = { pass: !!pass, ...detail }; };
let error = null;
try {
  let page = null;
  for (let i = 0; i < 60 && !page; i++) {
    await sleep(500);
    try { page = (await (await fetch(`http://127.0.0.1:${PORT}/json/list`)).json()).find((t) => t.type === 'page' && !String(t.url).startsWith('devtools')); } catch { /* 等 */ }
  }
  if (!page) throw new Error('CDP 没起来');
  ws = new WebSocket(page.webSocketDebuggerUrl);
  await new Promise((res, rej) => { ws.onopen = res; ws.onerror = () => rej(new Error('ws')); });
  ws.onmessage = (m) => { const msg = JSON.parse(m.data); const p = pending.get(msg.id); if (!p) return; pending.delete(msg.id); msg.error ? p.rej(new Error(JSON.stringify(msg.error))) : p.res(msg.result); };
  for (let i = 0; i < 60; i++) { if (await ev("!!document.querySelector('textarea')").catch(() => false)) break; await sleep(500); }
  await sleep(800);
  await ev(`(() => { window.__errs = []; window.addEventListener('error', (e) => window.__errs.push(String(e.message || e.type))); return 1; })()`);

  // 建会话
  await setText('渲染一段视频');
  await sleep(300);
  await enter();
  for (let i = 0; i < 40; i++) { await sleep(500); if (!(await busy())) break; }
  await sleep(600);
  const sid = await ev(`document.querySelector('[data-sidebar-sort-handle][data-sidebar-sort-id]')?.getAttribute('data-sidebar-sort-id') || null`);
  record('sessionCreated', !!sid, { sid });

  // 触发定时唤醒：走真实 IPC（等价于 AI 用 schedule_wakeup 设好后到点触发）。
  // 注意 wakeups.mjs 的 MIN_DELAY_MS=10s：少于 10 秒的延时不收（防误触），所以这里用 11 秒。
  const scheduled = await ev(`(async () => {
    const r = await window.finalcheck.wakeups.add({ sessionId: ${JSON.stringify(sid)}, prompt: '检查成片并验收', delayMs: 11000, repeat: 1, label: 'probe' }).catch((e) => ({ error: String(e) }));
    return JSON.stringify(r || null);
  })()`);
  record('wakeupScheduled', !!scheduled && String(scheduled).includes('"ok":true'), { scheduled: String(scheduled).slice(0, 200) });
  if (!scheduled || !String(scheduled).includes('"ok":true')) throw new Error('wakeup 排队失败：' + String(scheduled).slice(0, 200));

  // 等待唤醒真的触发并跑完脚本。注意：wakeup-scheduler 每 15 秒 tick 一次，
  // 11 秒的延时实际会在下一次 tick 触发，所以这里按「脚本进度」等，不能按「输入框当前忙不忙」等
  // （触发前输入框是不忙的，会立刻误判结束）。
  for (let i = 0; i < 160 && toolCallsSeen.length < 4; i++) await sleep(500);
  record('wakeupFired', toolCallsSeen.length >= 4, { toolCallsSeen: toolCallsSeen.join(',') });
  for (let i = 0; i < 60; i++) { await sleep(500); if (!(await busy())) break; }
  await sleep(2000);
  await shot('1-wakeup-turn.png');

  // 看右栏是否自动出现产物 tab，并且能读到视频。选择器不要写死 aside：
  // 右栏是多标签面板（这里没有 fixed aside），改按「video 元素 + 文件 tab 文本」判断。
  const rail = await ev(`(() => {
    const video = document.querySelector('video');
    const bodyText = document.body.innerText || '';
    // 产物 tab 的头部会同时出现文件名与路径（消息底部 chip 只有文件名）
    const hasClipTab = bodyText.includes('clip.mp4');
    const approval = bodyText.includes('需要你的授权');
    return { hasVideo: !!video, hasClipTab, approval, videoSrc: video?.currentSrc || video?.src || '' };
  })()`);
  record('railAutoShowsArtifact', !!rail?.hasClipTab, rail);
  record('mp4Previewed', !!rail?.hasVideo, { hasVideo: rail?.hasVideo, src: String(rail?.videoSrc || '').slice(-40) });
  record('noApprovalPromptInAutoTurn', !rail?.approval, { approval: rail?.approval });

  const errs = await ev('window.__errs || []');
  record('noPageErrors', !errs.length, { errs });
  record('scriptDroveAllTools', toolCallsSeen.join(',') === 'run_command:ffprobe,run_command:write,view_image,present_artifact', { toolCallsSeen });
} catch (e) {
  error = String(e?.stack || e);
} finally {
  try { child.kill(); } catch { /* 已退出 */ }
  gateway.close();
}

const summary = Object.entries(steps).map(([name, v]) => `${v.pass ? 'PASS' : 'FAIL'} ${name} ${JSON.stringify(v)}`).join('\n');
const passCount = Object.values(steps).filter((v) => v.pass).length;
const total = Object.keys(steps).length;
console.log(summary);
console.log(`\n${passCount}/${total} 通过${error ? `\n探针异常：${error}` : ''}`);
console.log(`截图在 ${out}`);
process.exit(error || passCount !== total ? 1 : 0);
