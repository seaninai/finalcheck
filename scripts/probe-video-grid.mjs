// 0.38.1：视频「联系图」探针（真 Electron + 真视频解码，不是模拟）。
//
// 为什么需要：`capture_screenshot` 现在可以传 times 一次把多帧拼成一张带时间标签的图，
// 用来替代「逐帧抽图 + 31 次 view_image」。这条探针直接调用主进程的 captureSnapshot，
// 断言：① 4 帧真的拼成 2×2、尺寸对；② 输出是 JPEG（视频帧走 JPEG，体积小）；③ 画面不是空白
// （像素有差异）；④ 单帧 time 的旧路径没被改坏。
//
// 用法（必须用 Electron 跑，不是 node）：
//   desktop/node_modules/electron/dist/electron.exe scripts/probe-video-grid.mjs <video.mp4>
//
// 注意：不能用 top-level await app.whenReady() —— 本机 Electron 33 的 ESM 主进程里那样会死锁
// （模块求值等 ready、ready 等模块求值结束）。必须用 app.on('ready') 回调。
import { app, protocol, nativeImage } from 'electron';
import { appendFileSync, mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { registerMediaScheme, installMediaProtocol } from '../desktop/src/main/media-protocol.mjs';
import { setSnapshotRenderer, captureSnapshot } from '../desktop/src/main/capture.mjs';

const root = path.resolve(fileURLToPath(new URL('../', import.meta.url)));
const video = process.argv.slice(2).find((a) => /\.(mp4|webm|mov)$/i.test(a));
const out = path.join(root, '.tmp', 'probe-video-grid', 'out');
mkdirSync(out, { recursive: true });
const logFile = path.join(out, 'result.log');
try { writeFileSync(logFile, ''); } catch { /* */ }
const log = [];
const say = (line) => { log.push(String(line)); console.log(line); try { appendFileSync(logFile, `${line}\n`); } catch { /* */ } };
const finish = (code) => { try { writeFileSync(logFile, log.join('\n')); } catch { /* */ } app.exit(code); };
const fail = (msg) => { say(`✗ ${msg}`); finish(1); };

registerMediaScheme(protocol);
// 探针没有常驻主窗口：不拦的话第一张截图的隐藏窗口销毁后 app 会直接退出，
// 后面的截图会以 ERR_FAILED(-2) 或「进程已退出」的形式假失败。
app.on('window-all-closed', () => { /* keep alive */ });

app.on('ready', async () => {
  // Electron 在 Windows 是 GUI 子系统，终端有时收不到 console；再挂一个硬看门狗，绝不静默挂住。
  setTimeout(() => { say('✗ 超时 90s'); finish(2); }, 90000);
  say(`[boot] electron=${process.versions.electron} video=${video}`);
  if (!video) return fail('缺少视频参数');
  installMediaProtocol(protocol);
  setSnapshotRenderer({
    file: path.join(root, 'desktop', 'out', 'renderer', 'index.html'),
    preload: path.join(root, 'desktop', 'out', 'preload', 'index.mjs')
  });
  say('[step] ready, snapshot renderer set');

  const url = `fc-media://local/${encodeURIComponent(path.resolve(video))}`;
  const singleOnly = process.argv.includes('--single-only');
  let passed = 0;
  try {
    if (!singleOnly) {
      say('[step] capture grid');
      const grid = await captureSnapshot({ kind: 'video', url, times: '0.5,1.5,2.5,3.5', cols: '2', width: '1280' }, { outDir: out });
      say(`[grid] info=${grid.info} mime=${grid.mime} size=${grid.width}x${grid.height} bytes=${grid.buf.length} file=${grid.file}`);
      if (!/^4frames\/[0-9.]+\/1280x720$/.test(String(grid.info))) fail(`联系图尺寸/信息不对：${grid.info}（期望 4frames/时长/1280x720）`);
      else passed++;
      if (grid.mime !== 'image/jpeg') fail(`视频帧应走 JPEG，实际 ${grid.mime}`);
      else passed++;
      if (grid.buf.length > 900 * 1024) fail(`联系图太大：${grid.buf.length} 字节（应 < 900KB）`);
      else passed++;

      // 不是空白/纯色：任意取两处像素，至少要有明显差异（testsrc 画面在动）
      const img = nativeImage.createFromBuffer(grid.buf);
      const bmp = img.toBitmap();
      let diff = 0;
      const row = Math.floor(img.getSize().height / 2) * img.getSize().width * 4;
      for (let x = 8; x < img.getSize().width - 8; x += 7) {
        diff = Math.max(diff, Math.abs(bmp[row + x * 4] - bmp[row + (x + 160) * 4]));
      }
      if (diff < 12) fail(`联系图像素几乎无差异（diff=${diff}），可能是空白帧`);
      else passed++;
    }

    const one = await captureSnapshot({ kind: 'video', url, time: '2.5', width: '960' }, { outDir: out });
    say(`[single] info=${one.info} mime=${one.mime} size=${one.width}x${one.height} bytes=${one.buf.length}`);
    if (!/^2\.50\//.test(String(one.info))) fail(`单帧 info 不对：${one.info}`);
    else passed++;
    if (one.width !== 640) fail(`单帧宽度不对：${one.width}（源视频 640，不放大）`);
    else passed++;

    say(`\nPASS ${passed}/6`);
    finish(0);
  } catch (e) {
    fail(String(e?.stack || e));
  }
});
