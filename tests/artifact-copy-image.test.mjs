// 0.37.5：右栏图片预览支持右键「复制图片」。
//
// 真机需求：右栏产物预览打开一张 PNG，右键应该像浏览器一样能把图片复制到系统剪贴板，
// 粘贴到微信/Word 得到位图。实现链路：
//   ArtifactPanel(img) --右键--> 自绘菜单 --复制图片--> canvas 转 PNG data URL
//   --> preload.copyImage --> finalcheck:clipboard:write-image --> nativeImage + clipboard.writeImage
//
// 这里锁住接线与关键实现细节；真正的“点了之后剪贴板里有没有图”由 scripts/probe-artifact-copy-image.mjs
// 在真 Electron + 真剪贴板上验证（Node 里没有 clipboard/nativeImage）。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const read = (rel) => readFileSync(new URL('../' + rel, import.meta.url), 'utf8');
const panel = read('desktop/src/renderer/chat/ArtifactPanel.jsx');
const preload = read('desktop/src/preload/index.mjs');
const main = read('desktop/src/main/ipc/ipc-workspace.mjs');
const enChat = read('desktop/src/renderer/i18n/en/chat.js');
const enMain = read('desktop/src/renderer/i18n/en/main.js');

test('图片分支：右键弹菜单，菜单项齐全，复制走 canvas → PNG', () => {
  const imageBranch = panel.slice(panel.indexOf("a.kind === 'image'"), panel.indexOf("a.kind === 'html'"));
  assert.match(imageBranch, /<img ref=\{imgRef\}[\s\S]*onContextMenu=\{\(e\) => \{ e\.preventDefault\(\); setImgMenu\(\{ x: e\.clientX, y: e\.clientY \}\); \}\}/,
    '右键只挂在 <img> 上（图片两侧留白不弹菜单；其他预览类型也没有）');
  assert.match(panel, /data-testid="artifact-image-menu"/);
  assert.match(panel, /data-testid="artifact-copy-image"/);
  assert.match(panel, /data-testid="artifact-copy-image-path"/);
  assert.match(panel, /canvas\.toDataURL\('image\/png'\)/, '统一转 PNG：gif/webp/bmp/svg 主进程不一定认');
  assert.match(panel, /y\?\.copyImage\?\.\(dataUrl\)/);
  assert.match(panel, /MAX_PIXELS/, 'canvas 必须先按像素上限缩放，15MB 压缩图能解出几百 MB RGBA');
  assert.match(panel, /await el\.decode\?\.\(\)/, '解码完成前 drawImage 可能画出全透明图');
  assert.match(panel, /naturalWidth \|\| Math\.round\(rect\.width\)/, '无固有尺寸的 SVG 要退回渲染尺寸');
  assert.match(panel, /window\.addEventListener\('keydown', onKey\)/, 'ESC 必须能关菜单');
  assert.match(panel, /window\.addEventListener\('wheel', close, \{ passive: true \}\)/, '滚动也要收菜单');
  assert.match(panel, /if \(tipTimer\.current\) clearTimeout\(tipTimer\.current\)/, '连续复制时旧定时器不能清掉新提示');
  // 复制路径只能走 copyText，不能走图片通道
  const pathBtn = panel.slice(panel.indexOf('data-testid="artifact-copy-image-path"'), panel.indexOf('</button>', panel.indexOf('data-testid="artifact-copy-image-path"')));
  assert.match(pathBtn, /y\?\.copyText\?\.\(a\?\.path \|\| ''\)/);
  assert.ok(!/copyImage/.test(pathBtn), '复制路径不能触发图片 IPC');
  assert.match(panel, /className="fixed inset-0 z-\[60\]"[\s\S]*onClick=\{\(\) => setImgMenu\(null\)\}/,
    '点菜单外任意位置关闭');
});

test('主进程：只收图片 data URL，解码成功才写剪贴板', () => {
  assert.match(main, /import \{ dialog, shell, clipboard, nativeImage \} from 'electron';/);
  assert.match(main, /'finalcheck:clipboard:write-image'/);
  assert.match(main, /startsWith\('data:image\/'\)/, '非图片 data URL 直接拒绝');
  assert.match(main, /s\.length > 50 \* 1024 \* 1024/, '超大图不许塞 IPC');
  assert.match(main, /try \{ img = nativeImage\.createFromDataURL\(s\); \} catch/, '坏 data URL 不能把原始异常抛给渲染层');
  assert.match(main, /if \(!img \|\| img\.isEmpty\(\)\)/, '解码失败要报错，不能悄悄写空图');
  assert.match(main, /if \(!size\.width \|\| !size\.height\)/, '空尺寸也算解码失败');
  assert.match(main, /try \{ clipboard\.writeImage\(img\); \} catch/, '剪贴板被占用也要返回 {ok:false}，不能变成 IPC reject');
});

test('手机端不能调用图片剪贴板通道', async () => {
  const { phoneDenyReason } = await import('../desktop/src/main/mobile/mobile-access.mjs');
  const deny = phoneDenyReason('finalcheck:clipboard:write-image');
  assert.ok(deny, '手机可写的只有文本剪贴板；图片通道必须拒绝');
});

test('预加载暴露 copyImage；中英词条齐全', () => {
  assert.match(preload, /copyImage: \(dataUrl\) => ipcRenderer\.invoke\('finalcheck:clipboard:write-image', dataUrl\)/);
  for (const key of ['复制图片', '复制图片路径', '已复制图片', '已复制图片路径', '复制失败', '复制失败：{error}', '图片还没有加载完']) {
    assert.match(enChat, new RegExp(`'${key.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}':`), `en/chat.js 缺词条：${key}`);
  }
  for (const key of ['不支持的图片数据', '图片过大，无法复制（上限 50MB）', '图片解码失败']) {
    assert.match(enMain, new RegExp(`'${key}':`), `en/main.js 缺词条：${key}`);
  }
});
