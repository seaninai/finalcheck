// AI 的「眼睛」（2026-11-18）：把网页 / HTML / SVG / PDF·PPT·Word 的某一页 / 视频的某一帧渲染成图片。
// 只在桌面端（Electron 主进程）可用：用隐藏窗口渲染再 capturePage；
// PDF 页与视频帧复用渲染层自己的 pdf.js 与 fc-media 协议（#fc-snapshot 路由），不引入额外依赖。
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { spawn } from 'node:child_process';
import path from 'node:path';
import os from 'node:os';
import { pathToFileURL } from 'node:url';

let electronMod;
async function electron() {
  if (electronMod !== undefined) return electronMod;
  try {
    const m = await import('electron');
    const api = m.BrowserWindow ? m : (m.default && m.default.BrowserWindow ? m.default : null);
    electronMod = api && api.app?.isReady?.() ? api : null; // 纯 Node（无头测试）里 import('electron') 只是可执行文件路径
  } catch { electronMod = null; }
  return electronMod;
}

// 打包版会同时存在两个 capture.mjs 模块实例：out/main 里内联的那份（index.mjs 调 setSnapshotRenderer），
// 和 resources/desktop/src 里被 agent-tools 动态加载的那份。状态必须挂在 globalThis 上共享，
// 否则安装包里截图通道永远「未初始化」——0.38.0 真机实测：capture_screenshot 对视频/PDF 全失败，
// 模型只能退回 ffmpeg 抽帧 + view_image（这正是「疯狂看图」的一部分）。
const STATE_KEY = Symbol.for('finalcheck.capture.state');
const STATE = globalThis[STATE_KEY] || (globalThis[STATE_KEY] = { rendererTarget: null, preloadPath: null });

export function setSnapshotRenderer({ url = null, file = null, preload = null } = {}) {
  STATE.rendererTarget = url ? { url } : file ? { file } : null;
  STATE.preloadPath = preload;
}

/** 供测试确认两个模块实例看到的是同一份状态 */
export function getSnapshotRenderer() {
  return { ...(STATE.rendererTarget || {}), preload: STATE.preloadPath };
}

export async function captureAvailable() {
  return !!(await electron());
}

const MAX_W = 1600;
/** nativeImage → 适合发给模型的图：最宽 1600px；PNG 超过 3MB 改用 JPEG。
 *  preferJpeg：视频帧/联系图用 JPEG——视频帧是照片不是文字界面，同一张 1600px 图
 *  PNG 常有几百 KB~1MB，JPEG 只要它的 1/4；多帧联系图尤其明显。 */
async function toModelImage(img, { preferJpeg = false } = {}) {
  let im = img;
  const { width } = im.getSize();
  if (width > MAX_W) im = im.resize({ width: MAX_W, quality: 'best' });
  let buf;
  let mime;
  if (preferJpeg) {
    buf = im.toJPEG(85);
    mime = 'image/jpeg';
  } else {
    buf = im.toPNG();
    mime = 'image/png';
    if (buf.length > 3 * 1024 * 1024) { buf = im.toJPEG(82); mime = 'image/jpeg'; }
  }
  const size = im.getSize();
  return { buf, mime, width: size.width, height: size.height };
}

async function saveCapture(buf, mime, outDir) {
  const dir = outDir || path.join(process.env.FINALCHECK_SPILL_DIR || os.tmpdir(), 'captures');
  await mkdir(dir, { recursive: true });
  const file = path.join(dir, `capture-${Date.now()}.${mime === 'image/png' ? 'png' : 'jpg'}`);
  await writeFile(file, buf);
  return file;
}

function waitTitle(win, timeoutMs) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => { cleanup(); reject(new Error('渲染超时')); }, timeoutMs);
    const check = () => {
      const tt = win.webContents.getTitle();
      if (tt.startsWith('fc-snapshot-ready:')) { cleanup(); resolve(tt.slice('fc-snapshot-ready:'.length)); }
      else if (tt.startsWith('fc-snapshot-error:')) { cleanup(); reject(new Error(tt.slice('fc-snapshot-error:'.length))); }
    };
    const iv = setInterval(check, 150);
    const cleanup = () => { clearTimeout(timer); clearInterval(iv); };
  });
}

/**
 * 网页 / 本地 HTML / SVG 截图。
 * @returns {Promise<{buf:Buffer, mime:string, width:number, height:number, file:string}>}
 */
export async function captureUrl(target, { width = 1280, height = 800, waitMs = 800, fullPage = false, outDir = null } = {}) {
  const E = await electron();
  if (!E) throw new Error('这个渲染通道需要 Electron 主进程；无界面环境下请走 capture-headless 的子进程渲染');
  const win = new E.BrowserWindow({
    show: false, width, height, useContentSize: true, paintWhenInitiallyHidden: true,
    webPreferences: { sandbox: true, contextIsolation: true, nodeIntegration: false, partition: 'fc-capture', backgroundThrottling: false },
  });
  // 0.32.7：截图窗口同样会加载任意网页，权限也要默认拒绝
  (await import('./browser-hardening.mjs')).hardenSession(win.webContents.session);
  try {
    const isUrl = /^https?:\/\//i.test(target);
    await (isUrl ? win.loadURL(target) : win.loadURL(pathToFileURL(target).href));
    await new Promise((r) => setTimeout(r, waitMs)); // 等字体 / 动画 / 异步渲染落定
    if (fullPage) {
      const h = await win.webContents.executeJavaScript('Math.min(12000, Math.max(document.documentElement.scrollHeight, document.body ? document.body.scrollHeight : 0))').catch(() => height);
      if (h > height) { win.setContentSize(width, h); await new Promise((r) => setTimeout(r, 300)); }
    }
    const img = await win.webContents.capturePage();
    if (img.isEmpty()) throw new Error('截图为空（页面没有渲染出内容）');
    const out = await toModelImage(img);
    return { ...out, file: await saveCapture(out.buf, out.mime, outDir) };
  } finally {
    win.destroy();
  }
}

/** PDF 某一页 / 视频某一帧：在隐藏窗口里打开渲染层的 #fc-snapshot 路由 */
export async function captureSnapshot(params, { outDir = null, timeoutMs = 60000 } = {}) {
  const E = await electron();
  if (!E) throw new Error('这个渲染通道需要 Electron 主进程；无界面环境下请走 capture-headless 的子进程渲染');
  if (!STATE.rendererTarget) throw new Error('截图通道未初始化');
  const width = Math.max(200, Math.min(2400, Number(params.width) || 1280));
  const win = new E.BrowserWindow({
    show: false, width: width + 40, height: 1200, paintWhenInitiallyHidden: true,
    webPreferences: { preload: STATE.preloadPath || undefined, contextIsolation: true, nodeIntegration: false, sandbox: false, backgroundThrottling: false },
  });
  try {
    const hash = 'fc-snapshot?' + new URLSearchParams({ ...params, width: String(width) }).toString();
    // 页面加载本身也要有上限：waitTitle 的 60s 只在 load 完成之后才开始计时，
    // 一旦某个子资源一直不结束，整个截图会无限挂住（探针实测过 90s 不返回）。
    // 本地页面统一走 pathToFileURL 的规范 file:///D:/… 形式，避免 Windows 下 loadFile 拼出的反斜杠 URL。
    const pageUrl = STATE.rendererTarget.url
      ? `${STATE.rendererTarget.url}#${hash}`
      : `${pathToFileURL(STATE.rendererTarget.file).href}#${hash}`;
    const load = win.loadURL(pageUrl);
    let loadTimer;
    await Promise.race([
      load,
      new Promise((_, rej) => { loadTimer = setTimeout(() => rej(new Error(`截图页加载超时（30s）：${pageUrl}`)), 30000); })
    ]).finally(() => clearTimeout(loadTimer));
    const info = await waitTitle(win, timeoutMs);
    const m = /(\d+)x(\d+)$/.exec(info);
    const w = m ? Number(m[1]) : width;
    const h = m ? Number(m[2]) : 800;
    // 画布可能比窗口高（竖版页）：把窗口撑到画布大小再截，否则下半截是空的
    win.setContentSize(Math.max(w, 200), Math.max(h, 100));
    await new Promise((r) => setTimeout(r, 250));
    const img = await win.webContents.capturePage({ x: 0, y: 0, width: w, height: h });
    if (img.isEmpty()) throw new Error('截图为空');
    const out = await toModelImage(img, { preferJpeg: params.kind === 'video' });
    return { ...out, info, file: await saveCapture(out.buf, out.mime, outDir) };
  } finally {
    win.destroy();
  }
}

/** 读一张已有图片给模型看（png/jpg/gif/webp/bmp；svg 走 captureUrl 栅格化） */
export async function loadImageForModel(abs) {
  const E = await electron();
  const ext = path.extname(abs).toLowerCase();
  const MIME = { '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif', '.webp': 'image/webp', '.bmp': 'image/bmp' };
  if (E) {
    const img = E.nativeImage.createFromPath(abs);
    if (!img.isEmpty()) {
      const out = await toModelImage(img);
      return { ...out, original: img.getSize() };
    }
  }
  // 无 Electron（无头测试）或 nativeImage 解不开（gif/webp 动图）：原样发，限 4MB
  const buf = await readFile(abs);
  if (!MIME[ext]) throw new Error(`不支持的图片格式：${ext}`);
  if (buf.length > 4 * 1024 * 1024) throw new Error(`图片过大（${Math.round(buf.length / 1024)}KB）且无法缩放：请先缩小再看`);
  return { buf, mime: MIME[ext], width: null, height: null };
}

// ---- 视频帧快速通道（ffmpeg）----
// 0.38.1 真机 A/B：隐藏窗口截一帧约 20s（起窗口 + 解码 + seek + capturePage），
// ffmpeg 抽 6 帧再拼 3×2 联系图约 1.6s。有 ffmpeg 就优先走这条；没有或失败回退到渲染层。
let ffmpegCache; // undefined=未探测，null=没有，字符串=可执行路径
let ffprobeCache;

function runBin(bin, args, timeoutMs = 30000) {
  return new Promise((resolve) => {
    let done = false;
    let out = '';
    let err = '';
    let p;
    try {
      p = spawn(bin, args, { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    } catch (e) {
      resolve({ code: -1, out: '', err: String(e?.message || e) });
      return;
    }
    const finish = (code, extra = '') => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      resolve({ code, out, err: extra || err });
    };
    const timer = setTimeout(() => {
      try { p.kill('SIGKILL'); } catch { /* */ }
      finish(-1, 'timeout');
    }, timeoutMs);
    p.stdout?.on('data', (d) => { out += String(d); if (out.length > 65536) out = out.slice(-65536); });
    p.stderr?.on('data', (d) => { err += String(d); if (err.length > 4000) err = err.slice(-4000); });
    p.on('error', (e) => finish(-1, String(e?.message || e)));
    p.on('exit', (code) => finish(code ?? -1));
  });
}

function siblingFfprobe(ffmpeg) {
  const name = process.platform === 'win32' ? 'ffprobe.exe' : 'ffprobe';
  if (ffmpeg === 'ffmpeg') return 'ffprobe';
  const p = path.join(path.dirname(ffmpeg), name);
  return existsSync(p) ? p : 'ffprobe';
}

async function findFfmpeg() {
  if (ffmpegCache !== undefined) return ffmpegCache;
  const cands = ['ffmpeg'];
  if (process.platform === 'win32') {
    cands.push(
      path.join(process.env.LOCALAPPDATA || '', 'Microsoft', 'WinGet', 'Links', 'ffmpeg.exe'),
      'C:\\ffmpeg\\bin\\ffmpeg.exe',
      'C:\\Program Files\\ffmpeg\\bin\\ffmpeg.exe',
      path.join(process.env.USERPROFILE || '', 'scoop', 'shims', 'ffmpeg.exe'),
      'C:\\ProgramData\\chocolatey\\bin\\ffmpeg.exe'
    );
  } else {
    cands.push('/usr/bin/ffmpeg', '/usr/local/bin/ffmpeg', '/opt/homebrew/bin/ffmpeg');
  }
  for (const c of cands) {
    if (!c) continue;
    if (c !== 'ffmpeg' && !existsSync(c)) continue;
    const r = await runBin(c, ['-version'], 8000);
    if (r.code === 0) {
      ffmpegCache = c;
      ffprobeCache = siblingFfprobe(c);
      return c;
    }
  }
  ffmpegCache = null;
  ffprobeCache = null;
  return null;
}

async function probeVideo(file) {
  if (!ffprobeCache) return null;
  const r = await runBin(ffprobeCache, ['-v', 'error', '-select_streams', 'v:0', '-show_entries', 'stream=width,height', '-show_entries', 'format=duration', '-of', 'json', file], 15000);
  if (r.code !== 0) return null;
  try {
    const j = JSON.parse(r.out || '{}');
    const s = j.streams?.[0] || {};
    return { width: Number(s.width) || 0, height: Number(s.height) || 0, duration: Number(j.format?.duration) || 0 };
  } catch {
    return null;
  }
}

/** 联系图布局：1–2 帧两列、3–4 帧两列、5–9 帧三列；导出给测试钉住 */
export function videoGridLayout(n, width = 1280) {
  const count = Math.max(1, Math.min(9, Number(n) || 1));
  const cols = count <= 4 ? Math.min(2, count) : 3;
  const rows = Math.ceil(count / cols);
  const cellW = Math.max(160, Math.floor(width / cols));
  return { count, cols, rows, cellW };
}

/**
 * 用 ffmpeg 抽视频帧：1 帧=单张；2–9 帧=拼一张联系图（顺序由调用方在文字里说明）。
 * @returns {Promise<{buf:Buffer,mime:string,width:number,height:number,file:string,info:string,grid?:object}|null>}
 *   返回 null 表示没有 ffmpeg 或抽取失败，调用方应回退到隐藏窗口渲染。
 */
export async function captureVideoFrames({ file, times, width = 1280, outDir = null } = {}) {
  let tmp = null;
  try {
    const ff = await findFfmpeg();
    if (!ff) return null;
    const meta = await probeVideo(file);
    if (!meta?.width) return null;
    const raw = (Array.isArray(times) ? times : [times]).map(Number).filter((n) => Number.isFinite(n) && n >= 0).slice(0, 9);
    if (!raw.length) return null;
    const dur = meta.duration;
    const list = raw.map((t) => (dur > 0 ? Math.min(t, Math.max(0, dur - 0.05)) : t));
    const { count, cols, rows, cellW } = videoGridLayout(list.length, width);
    tmp = await mkdtemp(path.join(os.tmpdir(), 'fc-vframes-'));
    if (count === 1) {
      const only = path.join(tmp, 'single.jpg');
      const r = await runBin(ff, ['-y', '-v', 'error', '-ss', String(list[0]), '-i', file, '-frames:v', '1', '-vf', `scale=${Math.max(200, Math.min(2400, width))}:-2`, '-q:v', '3', only], 20000);
      if (r.code !== 0 || !existsSync(only)) return null;
      const buf = await readFile(only);
      const size = await probeVideo(only);
      return {
        buf, mime: 'image/jpeg', width: size?.width || 0, height: size?.height || 0,
        file: outDir ? await saveCapture(buf, 'image/jpeg', outDir) : only,
        info: `1frames/${dur.toFixed(2)}/${size?.width || 0}x${size?.height || 0}`
      };
    }
    for (let i = 0; i < count; i++) {
      const out = path.join(tmp, `f${i}.jpg`);
      const r = await runBin(ff, ['-y', '-v', 'error', '-ss', String(list[i]), '-i', file, '-frames:v', '1', '-vf', `scale=${cellW}:-2`, '-q:v', '3', out], 20000);
      if (r.code !== 0 || !existsSync(out)) return null;
    }
    const sheet = path.join(tmp, 'sheet.jpg');
    const t = await runBin(ff, ['-y', '-v', 'error', '-start_number', '0', '-framerate', '1', '-i', path.join(tmp, 'f%d.jpg'), '-vf', `tile=${cols}x${rows}`, '-frames:v', '1', '-q:v', '3', sheet], 20000);
    if (t.code !== 0 || !existsSync(sheet)) return null;
    const buf = await readFile(sheet);
    const size = await probeVideo(sheet);
    return {
      buf, mime: 'image/jpeg', width: size?.width || 0, height: size?.height || 0,
      file: outDir ? await saveCapture(buf, 'image/jpeg', outDir) : sheet,
      info: `${count}frames/${dur.toFixed(2)}/${size?.width || 0}x${size?.height || 0}`,
      grid: { cols, rows, times: list }
    };
  } catch {
    return null;
  } finally {
    if (tmp) await rm(tmp, { recursive: true, force: true }).catch(() => {});
  }
}
