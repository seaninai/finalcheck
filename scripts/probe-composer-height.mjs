// 0.36.4 用户实测：会话 A 的输入框打了几行没发（框变高），切到同目录的会话 B 发一条消息，再切回 A——
// 草稿文字回来了，输入框却被压回一行高，多行字挤在框里滚动（截图里框右侧有滚动条）。
// 根因：高度只在 onChange（敲键盘）时重算；恢复草稿是程序改值，没有人重算高度。
// 连带查出的第二个问题：跨项目点会话时，离开的那个会话草稿文字直接丢（切项目先清空输入框，之后才切会话）。
//
// 真 Electron + 本地假网关，量输入框的真实高度。同一份脚本在 0.36.4（修复前）上是 5/15，修复后 15/15。
// 没标「不过」的场景修复前就过，留着做回归守护。各场景在 0.36.4 上的表现：
//   sameProject    同目录 A 打草稿 → 切到 B 打字发送 → 切回 A（用户原话的复现步骤）       不过：72 → 24
//   crossProject   另一个项目目录的会话 C 打草稿并粘一个附件 → 切到 P1 的 B 发消息 → 切回 C    不过：草稿文字和附件都丢了
//   editMessage    点「编辑并从这条重开」，一条多行旧消息回填进输入框                      不过：三行挤在 24 高的框里
//   cancelEdit     取消编辑，框缩回一行
//   clearShrinks   清空输入框，框缩回一行
//   widthChange    多行草稿在，窗口变窄 / 变宽（折行数变）                                 不过：48 → 48，文字被挡
//   railOpen       多行草稿在，打开右侧面板（输入框变窄）再关掉                            不过：48 → 48，文字被挡
//   railKeepsEnd   超过上限的长草稿，打开右侧面板折出更多行：停在末尾的仍在末尾、停在末尾前一点的不被拽走、
//                  翻到顶上的仍在顶上                                                 不过：漂离末尾
//   remount        草稿在，进设置页再回来（输入框重新挂载）                                 不过：三行挤在 24 高的框里
//   ime            输入法合成中框跟着长；合成中按回车不会发送（对照：合成结束后回车会发送）
//   queueTakeBack  回合在跑时入队的消息点「取回编辑」放回输入框                             不过：三行挤在 24 高的框里
//   capAndScroll   草稿超过高度上限（160），切走再切回仍在上限、并停在末尾                  不过：不在末尾
//   capRemount     超过上限的草稿在，进设置页再回来                                        不过：24
//   noPageErrors   整个过程中页面没有报错（含 ResizeObserver loop）
//   typingCost     每次按键触发的布局次数没有变多（上限 4；实测 3.0 → 3.07）
// 另外记录消息列表离底部多远（只记录不判定）：切回会话后 606、打字多撑三行后 72，修复前后一样，
// 不是输入框的问题，这次没有查原因（推测和消息行的 content-visibility 估高、贴底只贴三帧有关，未验证）。
// 用法：node scripts/probe-composer-height.mjs --root=<仓库> --label=<名> [--port=9376] [--exe=<打包产物 FinalCheck.exe>]
// 不传 --exe 用源码 + electron；传了就直接测安装包解出来的程序（发版前过一遍）。
import { spawn, execFileSync } from 'node:child_process';
import { mkdir, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';

const arg = (name, fallback) => process.argv.find((a) => a.startsWith(`--${name}=`))?.slice(name.length + 3) ?? fallback;
const here = fileURLToPath(new URL('../', import.meta.url));
const root = path.resolve(arg('root', here));
const label = arg('label', path.basename(root));
const PORT = Number(arg('port', 9376));
const out = path.join(here, '.tmp', 'probe-composer-height', label);
const userData = path.join(out, 'user-data');
// 两个项目目录：会话 A、B 在 P1，会话 C 在 P2
const projects = [{ id: 'p-one', name: 'one' }, { id: 'p-two', name: 'two' }].map((p) => ({ ...p, dir: path.join(out, p.id) }));
const [P1, P2] = projects;
await rm(out, { recursive: true, force: true });
for (const p of projects) await mkdir(path.join(p.dir, '.finalcheck', 'sessions'), { recursive: true });
await mkdir(userData, { recursive: true });

// 消息里带 SLOW-TURN 的回合要等 5 秒才回：给「回合在跑时入队」留出时间窗
const gateway = createServer((req, res) => {
  let body = '';
  req.on('data', (c) => { body += c; });
  req.on('end', () => {
    if (!req.url.includes('/chat/completions')) { res.writeHead(404).end(); return; }
    let j = {};
    try { j = JSON.parse(body); } catch { /* 非 JSON */ }
    if (!j.stream) {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ id: 'x', object: 'chat.completion', model: 'probe', choices: [{ index: 0, message: { role: 'assistant', content: '标题' }, finish_reason: 'stop' }], usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } }));
      return;
    }
    const reply = () => {
      const chunk = (content, finish = null) => ({ id: 'x', object: 'chat.completion.chunk', created: 0, model: 'probe', choices: [{ index: 0, delta: content ? { role: 'assistant', content } : {}, finish_reason: finish }] });
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      // 带 LONG-REPLY 的消息回 40 行：让消息列表出滚动条，才量得出「输入框变高后最后一条还在不在底边」
      const text = body.includes('LONG-REPLY')
        ? Array.from({ length: 40 }, (_, i) => `第 ${i + 1} 行：这是一段用来把消息列表撑出滚动条的占位文字。`).join('\n')
        : '好的。';
      res.write(`data: ${JSON.stringify(chunk(text))}\n\n`);
      res.write(`data: ${JSON.stringify(chunk('', 'stop'))}\n\n`);
      res.end('data: [DONE]\n\n');
    };
    if (body.includes('SLOW-TURN')) setTimeout(reply, 5000); else reply();
  });
});
await new Promise((r) => gateway.listen(0, '127.0.0.1', r));
await writeFile(path.join(userData, 'config.json'), JSON.stringify({
  providers: [{ id: 'p-probe', name: 'Probe', baseUrl: `http://127.0.0.1:${gateway.address().port}/v1`, apiFormat: 'chat-completions', apiKey: 'test-key', models: [{ id: 'probe-model', contextWindow: 200000 }], enabled: true }],
  activeProviderId: 'p-probe', activeModel: 'probe-model', language: 'zh', theme: 'dark', permissionMode: 'full'
}, null, 2));
await writeFile(path.join(userData, 'projects.json'), JSON.stringify({
  projects: projects.map((p, i) => ({ id: p.id, name: p.name, path: p.dir, createdAt: i })), activeProjectId: P1.id
}));

// --exe=<打包产物 FinalCheck.exe>：直接测安装包里的程序（不传则用源码 + electron）
const packaged = arg('exe', '');
const electronExe = packaged || (await import(pathToFileURL(path.join(root, 'desktop/node_modules/electron/index.js')).href)).default;
const { ELECTRON_RUN_AS_NODE: _n, ...env } = process.env;
const child = spawn(electronExe, [...(packaged ? [] : [path.join(root, 'desktop')]), `--remote-debugging-port=${PORT}`, `--user-data-dir=${userData}`, '--no-first-run'], {
  env: { ...env, FINALCHECK_UI_SELFCHECK: '1', FINALCHECK_CONFIG_FILE: path.join(userData, 'config.json'),
    FINALCHECK_PROJECTS_FILE: path.join(userData, 'projects.json'), FINALCHECK_HOOKS_FILE: path.join(userData, 'hooks.json'),
    FINALCHECK_DEFAULT_PROJECT: P1.dir },
  stdio: 'ignore'
});

let ws = null; let seq = 0;
const pending = new Map();
const cdp = (method, params = {}) => new Promise((res, rej) => {
  const id = ++seq; pending.set(id, { res, rej });
  ws.send(JSON.stringify({ id, method, params }));
  setTimeout(() => { if (pending.has(id)) { pending.delete(id); rej(new Error('timeout ' + method)); } }, 30000);
});
const ev = async (expression) => (await cdp('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true }))?.result?.value;
const busy = () => ev(`(document.querySelector('textarea')?.placeholder || '').includes('排队')`);
const setText = (text) => ev(`(() => { const ta = document.querySelector('textarea'); ta.focus();
  const set = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set;
  set.call(ta, ${JSON.stringify(text)}); ta.dispatchEvent(new Event('input', { bubbles: true })); })()`);
const enter = () => ev(`document.querySelector('textarea').dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }))`);
// 给输入框粘贴一个文件（走真实的保存附件 IPC，出附件 chip）；列出当前输入框里的附件 chip
const pasteFile = (name, text) => ev(`(() => { const ta = document.querySelector('textarea'); ta.focus();
  const dt = new DataTransfer(); dt.items.add(new File([${JSON.stringify(text)}], ${JSON.stringify(name)}, { type: 'text/plain' }));
  ta.dispatchEvent(new ClipboardEvent('paste', { clipboardData: dt, bubbles: true, cancelable: true })); return 1; })()`);
const attachments = () => ev(`[...document.querySelectorAll('button[title="移除附件"]')].map((b) => (b.parentElement.textContent || '').trim())`);
const waitIdle = async () => { let idle = 0; for (let i = 0; i < 80; i++) { await sleep(300); idle = (await busy()) ? 0 : idle + 1; if (idle >= 5) return; } };

const LINE = 24; // leading-6：一行文字的高度
const CAP = 160;  // 输入框高度上限
// 输入框的真实几何：value / 高度 / 内容需要的高度 / 滚动位置
const box = () => ev(`(() => { const ta = document.querySelector('textarea'); if (!ta) return null; const r = ta.getBoundingClientRect();
  return { value: ta.value, h: +r.height.toFixed(1), w: +r.width.toFixed(1), clientH: ta.clientHeight, scrollH: ta.scrollHeight, scrollTop: ta.scrollTop }; })()`);
// 「装得下」= 内容不产生内部滚动，或者已经顶到高度上限
const fits = (b) => !!b && (b.scrollH <= b.clientH + 1 || b.h >= CAP - 0.5);
const atEnd = (b) => !!b && b.scrollTop + b.clientH >= b.scrollH - 1;
// 消息列表离底部多远（0 = 最后一条完整露在底边）
const listGap = () => ev(`(() => { const el = document.querySelector('[data-testid="message-scroll"]'); return el ? +(el.scrollHeight - el.clientHeight - el.scrollTop).toFixed(1) : null; })()`);
const shot = async (name) => {
  const r = await cdp('Page.captureScreenshot', { format: 'png' });
  await writeFile(path.join(out, name), Buffer.from(r.data, 'base64'));
};

const realClick = async (r) => {
  for (const type of ['mouseMoved', 'mousePressed', 'mouseReleased']) {
    await cdp('Input.dispatchMouseEvent', { type, x: r.x, y: r.y, button: 'left', clickCount: type === 'mouseMoved' ? 0 : 1, pointerType: 'mouse' });
  }
};
const center = (selector, offsetX = 0) => ev(`(() => { const el = document.querySelector(${JSON.stringify(selector)}); if (!el) return null;
  el.scrollIntoView({ block: 'center' }); const b = el.getBoundingClientRect(); return { x: b.left + ${offsetX} || b.left + b.width / 2, y: b.top + b.height / 2 }; })()`);
const clickText = async (text) => {
  const r = await ev(`(() => { const el = [...document.querySelectorAll('button')].find((b) => (b.textContent || '').trim() === ${JSON.stringify(text)}); if (!el) return null;
    const b = el.getBoundingClientRect(); return { x: b.left + b.width / 2, y: b.top + b.height / 2 }; })()`);
  if (!r) throw new Error(`没找到文字是「${text}」的按钮`);
  await realClick(r);
};
// 真实鼠标点侧栏的会话行（和用户一样）。会话行是异步加载出来的：轮询等它出现；
// 一直不出现且会话所在的项目是收起的，就点一下项目标题展开再等。
const clickSession = async (project, id) => {
  let r = null;
  for (let i = 0; i < 25 && !r; i++) {
    r = await center(`[data-sidebar-sort-id="${id}"]`, 40);
    if (r) break;
    const closed = await ev(`!!document.querySelector('[data-sidebar-sort-id="${project.id}"] svg.-rotate-90')`);
    if (closed && i % 5 === 0) await realClick(await center(`[data-sidebar-sort-id="${project.id}"]`, 60));
    await sleep(400);
  }
  if (!r) {
    await shot('error-sidebar.png').catch(() => {});
    throw new Error(`侧栏里找不到会话 ${id}（项目 ${project.id}）`);
  }
  await realClick(r);
  await sleep(1200);
};
const setWindowWidth = async (width) => {
  if (width) await cdp('Emulation.setDeviceMetricsOverride', { width, height: 860, deviceScaleFactor: 1, mobile: false });
  else await cdp('Emulation.clearDeviceMetricsOverride');
  await sleep(900);
};

const steps = {};
const metrics = {};
const record = (name, pass, detail) => { steps[name] = { pass: !!pass, ...detail }; };
const LONG = '带宽是公开规格不是实测，双卡三十系的显存加起来才够，但两块卡之间不通，拆开分配给两个小任务反而各留了余量，排队的时候三份都被预留，小请求只能填剩下的缝。这段文字够长，窗口变窄以后会多折一行。';
// 五段长段落：宽的时候每段两行、总量超过高度上限；输入框变窄后每段折成五六行
const LONG_CAP = Array.from({ length: 5 }, () => LONG).join('\n');
const A_FIRST = 'A 的第一条\n第二行\n第三行';
const TWELVE = Array.from({ length: 12 }, (_, i) => `B-${i + 1}`).join('\n');
// 输入法场景：第二行合成一长串拼音（会折成好几行），提交成一段同样会折行的中文
const PINYIN = 'zhe shi yi duan yong pin yin he cheng de chang wen zi '.repeat(6).trim();
const ZH_LONG = '这是一段用输入法合成出来的比较长的文字，用来确认合成期间输入框会跟着一起变高，正在打的字不会被挡在输入框外面，提交之后这些字也仍然完整地留在输入框里，可以接着往下编辑，不需要再手动调整输入框的高度。';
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
  // 页面上的报错都记下来（重点看有没有 ResizeObserver loop）
  await ev(`(() => { window.__errs = []; window.addEventListener('error', (e) => window.__errs.push(String(e.message || e.type))); return 1; })()`);
  await cdp('Performance.enable');

  // 建会话（和用户一样走界面）：P1 里「New Session」+ 首条消息建 A、B；项目行上的「＋」到 P2 建一条消息 = C。
  // A 的第一条是三行，留给「编辑旧消息」用。
  const idsOf = (project) => ev(`[...document.querySelectorAll('[data-sidebar-sort-group="live"][data-sidebar-project-id="${project.id}"] [data-sidebar-sort-id]')].map((x) => x.getAttribute('data-sidebar-sort-id'))`);
  const sendFirst = async (text) => { await setText(text); await sleep(200); await enter(); await sleep(1000); await waitIdle(); await sleep(600); };
  await sendFirst(A_FIRST);
  await sendFirst('LONG-REPLY'); // A 的消息列表要能滚动（量贴底用）
  await ev(`[...document.querySelectorAll('button')].find((b) => /New Session|新会话/.test(b.textContent || ''))?.click()`);
  await sleep(800);
  await sendFirst('B 的第一条');
  const inOne = await idsOf(P1);
  if (inOne.length !== 2) throw new Error('P1 里没建出两个会话：' + JSON.stringify(inOne));
  const a = inOne[1]; const b = inOne[0]; // 新的在上
  await ev(`document.querySelector('[data-sidebar-sort-id="${P2.id}"] button[title="在这个项目里新建对话"]')?.click()`);
  await sleep(1000);
  await sendFirst('C 的第一条');
  const inTwo = await idsOf(P2);
  if (inTwo.length !== 1) throw new Error('P2 里没建出会话：' + JSON.stringify(inTwo));
  const c = inTwo[0];
  steps.windowWidth = await ev('window.innerWidth');

  // ① sameProject：A 打三行 → 切 B（空草稿）→ 打字发送 → 切回 A
  await clickSession(P1, a);
  await setText('A-1\nA-2\nA-3'); await sleep(300);
  const s1a = await box();
  await clickSession(P1, b);
  const s1empty = await box();
  await setText('B 发一条'); await sleep(200); await enter(); await sleep(1000); await waitIdle();
  const s1sent = await box();
  await clickSession(P1, a);
  const s1back = await box();
  await sleep(500);
  metrics.listGapAfterRestore = await listGap();
  await shot('1-same-project-A-restored.png');
  record('sameProject', s1a.h === 72 && s1empty.value === '' && s1empty.h === LINE && s1sent.value === '' && s1sent.h === LINE
    && s1back.value === 'A-1\nA-2\nA-3' && fits(s1back) && s1back.h === 72,
  { typedH: s1a.h, bEmptyH: s1empty.h, afterSendH: s1sent.h, restoredH: s1back.h, restoredFits: fits(s1back), restoredValue: s1back.value });

  // ② crossProject：C（P2）打四行并粘一个附件 → 切到 P1 的 B 发消息 → 切回 C：文字、附件都要回来
  await clickSession(P2, c);
  await setText('C-1\nC-2\nC-3\nC-4'); await sleep(300);
  await pasteFile('c-note.txt', 'C 的附件'); await sleep(900);
  const s2a = await box();
  const s2att = await attachments();
  await clickSession(P1, b);
  const s2attInB = await attachments();
  await setText('B 再发一条'); await sleep(200); await enter(); await sleep(1000); await waitIdle();
  await clickSession(P2, c);
  const s2back = await box();
  const s2attBack = await attachments();
  await sleep(400); await shot('2-cross-project-C-restored.png');
  record('crossProject', s2a.h === 96 && s2att.length === 1 && s2attInB.length === 0
    && s2back.value === 'C-1\nC-2\nC-3\nC-4' && fits(s2back) && s2back.h === 96 && s2attBack.length === 1,
  { typedH: s2a.h, typedAttachments: s2att, attachmentsSeenInB: s2attInB.length, restoredH: s2back.h, restoredFits: fits(s2back),
    restoredValue: s2back.value, restoredAttachments: s2attBack });

  // ③ editMessage + clearShrinks + cancelEdit：回到 A，清空，点三行旧消息的「编辑并从这条重开」，再点「取消」
  await clickSession(P1, a);
  await setText(''); await sleep(300);
  const s3clear = await box();
  record('clearShrinks', s3clear.value === '' && s3clear.h === LINE, { clearedH: s3clear.h });
  const editBtn = await center('button[title="编辑并从这条重开"]');
  if (!editBtn) throw new Error('没找到「编辑并从这条重开」按钮');
  await realClick(editBtn); await sleep(900);
  const s3edit = await box();
  await sleep(300); await shot('3-edit-message.png');
  await clickText('取消'); await sleep(400);
  const s3cancel = await box();
  record('editMessage', s3edit.value === A_FIRST && fits(s3edit) && s3edit.h === 72, { editH: s3edit.h, editFits: fits(s3edit), editValue: s3edit.value });
  record('cancelEdit', s3cancel.value === '' && s3cancel.h === LINE, { cancelH: s3cancel.h });

  // ④ widthChange：长段落草稿在，窗口变窄 → 变宽 → 更窄 → 变宽，每一步都装得下
  await setText(LONG); await sleep(300);
  const s4wide = await box();
  await setWindowWidth(Math.round(steps.windowWidth * 0.6));
  const s4narrow = await box();
  await shot('4-width-narrow.png');
  await setWindowWidth(null);
  const s4wideAgain = await box();
  await setWindowWidth(Math.round(steps.windowWidth * 0.45));
  const s4narrower = await box();
  await setWindowWidth(null);
  const s4back = await box();
  record('widthChange', fits(s4wide) && fits(s4narrow) && s4narrow.h > s4wide.h && fits(s4wideAgain) && s4wideAgain.h === s4wide.h
    && fits(s4narrower) && s4narrower.h > s4narrow.h && fits(s4back) && s4back.h === s4wide.h,
  { wideH: s4wide.h, narrowH: s4narrow.h, wideAgainH: s4wideAgain.h, narrowerH: s4narrower.h, backH: s4back.h,
    narrowFits: fits(s4narrow), narrowerFits: fits(s4narrower) });

  // ④b railOpen：长段落草稿在，真实鼠标点开右侧面板（输入框变窄）→ 关掉
  const openRail = async () => { await realClick(await center('[data-testid="rail-open"]')); await sleep(1300); };
  const closeRail = async () => { await realClick(await center('button[aria-label="关闭右栏"]')); await sleep(1300); };
  const r0 = await box();
  await openRail();
  const r1 = await box();
  await shot('6-rail-open.png');
  await closeRail();
  const r2 = await box();
  record('railOpen', r1.w < r0.w - 100 && fits(r1) && r1.h > r0.h && fits(r2) && r2.h === r0.h,
  { closedW: r0.w, closedH: r0.h, openW: r1.w, openH: r1.h, openFits: fits(r1), reopenedH: r2.h });

  // ④c railKeepsEnd：超过上限的长草稿，打开右侧面板折出更多行之后——
  //     停在末尾的仍停在末尾；停在末尾前 20px 的不该被拽到末尾；翻到顶上的仍在顶上。
  //     草稿必须是长段落：短行（B-1…）在窄输入框里不会重新折行，测不出「内容变长后视图有没有漂走」。
  await setText(LONG_CAP); await sleep(300);
  const scrollTo = (expr) => ev(`(() => { const ta = document.querySelector('textarea'); ta.scrollTop = ${expr}; return ta.scrollTop; })()`);
  await scrollTo('ta.scrollHeight'); await sleep(200);
  const c0 = await box();
  await openRail();
  const c1 = await box();
  await shot('7-rail-capped-at-end.png');
  await scrollTo('ta.scrollHeight'); await sleep(200);
  await closeRail();
  const c2 = await box(); // 变宽后内容折回更少行：原来在末尾，仍在末尾
  await scrollTo('ta.scrollHeight - ta.clientHeight - 20'); await sleep(200);
  const c3a = await box(); // 停在末尾前 20px
  await openRail();
  const c3 = await box(); // 内容变多：不该被拽到末尾
  await scrollTo('0'); await sleep(200);
  await closeRail();
  await openRail();
  const c4 = await box(); // 翻到顶上：仍在顶上
  await closeRail();
  await setText(''); await sleep(300);
  record('railKeepsEnd', c0.h === CAP && atEnd(c0) && c1.scrollH > c0.scrollH + 100 && c1.h === CAP && atEnd(c1)
    && c2.h === CAP && atEnd(c2) && !atEnd(c3a) && c3.scrollH > c3a.scrollH + 100 && !atEnd(c3) && c4.scrollTop <= 2,
  { beforeH: c0.h, beforeScrollH: c0.scrollH, openH: c1.h, openScrollH: c1.scrollH, openAtEnd: atEnd(c1), afterCloseAtEnd: atEnd(c2),
    midScrollTopBefore: c3a.scrollTop, midScrollTopAfter: c3.scrollTop, midAtEndAfter: atEnd(c3), topScrollTop: c4.scrollTop });

  // ⑤ remount：三行草稿在，进设置页（输入框卸载）再回工作区（重新挂载）
  await setText('A-1\nA-2\nA-3'); await sleep(300);
  await realClick(await center('[data-testid="sidebar-footer"] button[title="Settings"]')); await sleep(1200);
  const gone = await ev(`!document.querySelector('textarea')`);
  await clickText('返回工作区'); await sleep(600);
  const s5back = await box();
  record('remount', gone && s5back.value === 'A-1\nA-2\nA-3' && fits(s5back) && s5back.h === 72, { unmountedWhileInSettings: gone, remountH: s5back.h, remountFits: fits(s5back) });

  // ⑥ ime：输入法合成中框跟着长；合成中按回车不会发送（对照：合成结束后同样的回车会发送）
  const rows = () => ev(`document.querySelectorAll('[data-midx]').length`);
  const pressEnter = async () => {
    for (const type of ['keyDown', 'keyUp']) await cdp('Input.dispatchKeyEvent', { type, key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13, nativeVirtualKeyCode: 13 });
  };
  await setText(''); await sleep(200);
  await ev(`document.querySelector('textarea').setSelectionRange(0, 0)`);
  const rowsBefore = await rows();
  // 合成中的文字带 SLOW-TURN：万一被发出去，回合要跑 5 秒，busy 一定抓得到
  await cdp('Input.imeSetComposition', { text: 'SLOW-TURN', selectionStart: 9, selectionEnd: 9 });
  const s6a = await box();
  await pressEnter();
  await sleep(700);
  const s6sentDuring = await busy();
  const s6rowsDuring = await rows();
  await cdp('Input.imeSetComposition', { text: 'ni', selectionStart: 2, selectionEnd: 2 });
  await cdp('Input.imeSetComposition', { text: 'nihao', selectionStart: 5, selectionEnd: 5 });
  await cdp('Input.insertText', { text: '你好' });
  await cdp('Input.insertText', { text: '\n' });
  // 第二行合成一长串拼音，会折成好几行：合成期间框就要跟着长
  await cdp('Input.imeSetComposition', { text: PINYIN, selectionStart: PINYIN.length, selectionEnd: PINYIN.length });
  const s6composing = await box();
  await cdp('Input.insertText', { text: ZH_LONG });
  await sleep(300);
  const s6done = await box();
  const s6rowsCommitted = await rows();
  // 对照：合成已经结束，同样的回车会发送。假网关回得很快，busy 抓不住，按「消息行数多了一行」判断。
  await pressEnter();
  await waitIdle(); await sleep(600);
  const s6rowsAfter = await rows();
  record('ime', s6a.value === 'SLOW-TURN' && !s6sentDuring && s6rowsDuring === rowsBefore
    && s6composing.value === '你好\n' + PINYIN && s6composing.h > 2 * LINE && fits(s6composing)
    && s6done.value === '你好\n' + ZH_LONG && fits(s6done) && s6rowsCommitted === rowsBefore
    && s6rowsAfter === s6rowsCommitted + 1,
  { composingValue: s6a.value, sentDuringComposition: s6sentDuring, longComposingH: s6composing.h, longComposingFits: fits(s6composing),
    finalValue: s6done.value.slice(0, 24) + '…', finalH: s6done.h, rowsBefore, rowsDuringEnter: s6rowsDuring, rowsAfterEnter: s6rowsAfter });

  // ⑦ queueTakeBack：B 里起一个慢回合，回合在跑时入队三行，再点「取回编辑」放回输入框
  await clickSession(P1, b);
  await setText('SLOW-TURN'); await sleep(200); await enter(); await sleep(700);
  const s7busy = await busy();
  await setText('Q-1\nQ-2\nQ-3'); await sleep(200); await enter(); await sleep(600);
  const s7queued = await box();
  const takeBack = await center('[data-testid="queue-edit"]');
  if (takeBack) await realClick(takeBack); await sleep(500);
  const s7back = await box();
  await waitIdle(); await sleep(400);
  record('queueTakeBack', s7busy && s7queued.value === '' && !!takeBack && s7back.value === 'Q-1\nQ-2\nQ-3' && fits(s7back) && s7back.h === 72,
  { busyWhenEnqueued: s7busy, afterEnqueueH: s7queued.h, takeBackH: s7back.h, takeBackFits: fits(s7back), takeBackValue: s7back.value });

  // ⑧ capAndScroll：B 打十二行（超过上限）→ 切 A → 切回 B
  await clickSession(P1, b);
  await setText(TWELVE); await sleep(300);
  const s8typed = await box();
  await clickSession(P1, a);
  await clickSession(P1, b);
  const s8back = await box();
  await sleep(400); await shot('5-cap-restored.png');
  record('capAndScroll', s8typed.h === CAP && s8back.value === TWELVE && s8back.h === CAP && atEnd(s8back),
  { typedH: s8typed.h, restoredH: s8back.h, restoredAtEnd: atEnd(s8back) });

  // ⑧b capRemount：十二行草稿在，进设置页再回来：仍是上限高度、仍停在末尾
  await realClick(await center('[data-testid="sidebar-footer"] button[title="Settings"]')); await sleep(1200);
  await clickText('返回工作区'); await sleep(600);
  const s8remount = await box();
  // 顺带记下重挂载后输入框有没有被聚焦、光标在哪（判断「没停在末尾」的原因用）
  const s8state = await ev(`(() => { const ta = document.querySelector('textarea'); return { focused: document.activeElement === ta, caret: [ta.selectionStart, ta.selectionEnd, ta.value.length] }; })()`);
  record('capRemount', s8remount.value === TWELVE && s8remount.h === CAP && atEnd(s8remount),
  { remountH: s8remount.h, remountAtEnd: atEnd(s8remount), ...s8state });

  // 只记录：每次按键触发的布局次数（30 次真实输入，单行文字）
  await clickSession(P1, a);
  await setText(''); await sleep(300);
  await ev(`document.querySelector('textarea').setSelectionRange(0, 0)`);
  const layoutCount = async () => (await cdp('Performance.getMetrics')).metrics.find((m) => m.name === 'LayoutCount')?.value;
  const l0 = await layoutCount();
  for (let i = 0; i < 30; i++) await cdp('Input.insertText', { text: '字' });
  await sleep(300);
  const l1 = await layoutCount();
  metrics.layoutsPerKey = +((l1 - l0) / 30).toFixed(2);
  metrics.typingH = (await box()).h;
  // 只记录：打字把框撑高时，消息列表离底部多远
  await setText(''); await sleep(200);
  await ev(`(() => { const el = document.querySelector('[data-testid="message-scroll"]'); if (el) el.scrollTop = el.scrollHeight; })()`);
  await sleep(200);
  const gapBeforeTyping = await listGap();
  await setText('打字撑高\n第二行\n第三行\n第四行'); await sleep(600);
  metrics.listGapBeforeTyping = gapBeforeTyping;
  metrics.listGapAfterTyping = await listGap();
  metrics.pageErrors = await ev(`window.__errs || []`);
  // 两条「过程指标」也计入判定：布局次数明显变多、页面报错（含 ResizeObserver loop）都算不过
  record('typingCost', metrics.layoutsPerKey <= 4, { layoutsPerKey: metrics.layoutsPerKey });
  record('noPageErrors', metrics.pageErrors.length === 0, { pageErrors: metrics.pageErrors });
} catch (e) {
  error = String(e?.message || e);
  try { await shot('error.png'); } catch { /* 截不到就算了 */ }
} finally {
  try { execFileSync('taskkill', ['/PID', String(child.pid), '/T', '/F'], { stdio: 'ignore' }); } catch { child.kill(); }
  gateway.close();
}
const names = ['sameProject', 'crossProject', 'editMessage', 'cancelEdit', 'clearShrinks', 'widthChange', 'railOpen', 'railKeepsEnd',
  'remount', 'ime', 'queueTakeBack', 'capAndScroll', 'capRemount', 'noPageErrors', 'typingCost'];
const passed = names.filter((n) => steps[n]?.pass).length;
const roLoop = (metrics.pageErrors || []).filter((m) => /ResizeObserver/i.test(m)).length;
console.log(`RESULT ${JSON.stringify({ label, windowWidth: steps.windowWidth, ...Object.fromEntries(names.map((n) => [n, steps[n] || null])), roLoopErrors: roLoop, metrics, passed, total: names.length, error })}`);
process.exitCode = error || passed < names.length ? 1 : 0;
