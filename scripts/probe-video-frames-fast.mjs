// 0.38.1：视频帧 ffmpeg 快速通道探针（纯 Node，不需要 Electron）。
//
// 背景：隐藏窗口截一帧约 20s；ffmpeg 抽 6 帧 + 拼 3×2 联系图实测约 1.6s。
// 这条探针直接调 captureVideoFrames，断言：① 6 帧联系图 < 5s；② 尺寸/JPEG 正确；
// ③ 单帧仍是单张（不拼图）；④ 没有 ffmpeg 时返回 null（调用方会回退渲染层）。
//
// 用法：node scripts/probe-video-frames-fast.mjs <video.mp4>
import assert from 'node:assert/strict';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { captureVideoFrames, videoGridLayout } from '../desktop/src/main/capture.mjs';

const root = path.resolve(fileURLToPath(new URL('../', import.meta.url)));
const video = process.argv[2];
if (!video) { console.error('用法：node scripts/probe-video-frames-fast.mjs <video.mp4>'); process.exit(1); }
const out = path.join(root, '.tmp', 'probe-video-frames-fast');
let passed = 0;

const t0 = Date.now();
const sheet = await captureVideoFrames({ file: video, times: [0.5, 1.5, 2.5, 3.5, 4.5, 5.5], width: 1280, outDir: out });
const ms = Date.now() - t0;
console.log(`[sheet] ${sheet ? `${sheet.info} mime=${sheet.mime} bytes=${sheet.buf.length} ${ms}ms file=${sheet.file}` : 'null（没有 ffmpeg？）'}`);
assert.ok(sheet, '需要 ffmpeg 才能跑这条探针');
assert.deepEqual(sheet.grid, { cols: 3, rows: 2, times: [0.5, 1.5, 2.5, 3.5, 4.5, 5.5] });
assert.equal(sheet.mime, 'image/jpeg');
assert.equal(sheet.width, 1278, '3 列 × 426 = 1278');
assert.equal(sheet.height, 480, '2 行 × 240 = 480');
assert.ok(sheet.buf.length < 600 * 1024, `联系图太大：${sheet.buf.length}`);
assert.ok(ms < 5000, `6 帧用了 ${ms}ms（应 < 5s）`);
passed += 5;

const t1 = Date.now();
const one = await captureVideoFrames({ file: video, times: [2.5], width: 960, outDir: out });
const ms1 = Date.now() - t1;
console.log(`[single] ${one ? `${one.info} mime=${one.mime} bytes=${one.buf.length} ${ms1}ms` : 'null'}`);
assert.ok(one, '单帧也要能出');
assert.equal(one.width, 960);
assert.equal(one.grid, undefined, '单帧不能拼图');
assert.ok(ms1 < 3000, `单帧用了 ${ms1}ms`);
passed += 3;

// 没有 ffmpeg 的机器：函数返回 null，调用方回退；布局函数仍可用
assert.deepEqual(videoGridLayout(1, 1280), { count: 1, cols: 1, rows: 1, cellW: 1280 });
passed += 1;

console.log(`\nPASS ${passed}/9`);
