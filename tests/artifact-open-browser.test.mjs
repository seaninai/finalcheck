import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { mkdtemp, mkdir, writeFile, rm, readFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createHtmlPreviewServer } from '../desktop/src/main/html-preview-server.mjs';
import {
  emptyState, openTab, switchTab, findTabByUrl, normalizeComparableUrl
} from '../desktop/src/main/browser-tabs.mjs';

function httpGet(url) {
  return new Promise((resolve, reject) => {
    const req = http.get(url, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => resolve({
        status: res.statusCode,
        headers: res.headers,
        body: Buffer.concat(chunks).toString('utf8')
      }));
    });
    req.on('error', reject);
  });
}

test('createHtmlPreviewServer serves HTML + sibling/subdirectory CSS, ES module, JSON, SVG, reuses URL, and blocks traversal', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'fc-html-preview-'));
  const sub = path.join(root, 'assets', 'js');
  const outsideFile = path.join(path.dirname(root), `fc-outside-${Date.now()}.txt`);
  await mkdir(sub, { recursive: true });
  await writeFile(path.join(root, 'index.html'), '<!doctype html><link rel="stylesheet" href="./style.css"><script type="module" src="./assets/js/app.mjs"></script>', 'utf8');
  await writeFile(path.join(root, 'style.css'), 'body{color:#222}', 'utf8');
  await writeFile(path.join(sub, 'app.mjs'), 'export const ok = true;', 'utf8');
  await writeFile(path.join(root, 'assets', 'data.json'), '{"ok":true}', 'utf8');
  await writeFile(path.join(root, 'assets', 'logo.svg'), '<svg></svg>', 'utf8');
  await writeFile(outsideFile, 'secret', 'utf8');

  const preview = createHtmlPreviewServer({
    checkPath: (p) => ({ ok: true, path: path.resolve(p) })
  });

  try {
    const entryUrl = await preview.urlFor(path.join(root, 'index.html'));
    assert.match(entryUrl, /^http:\/\/127\.0\.0\.1:\d+\/[0-9a-f]{32}\/index\.html$/);

    // 同一 HTML 文件重复获取预览 URL 时必须返回完全相同的地址，便于内置浏览器按 URL 复用标签页
    const sameUrl = await preview.urlFor(path.join(root, 'index.html'));
    assert.equal(sameUrl, entryUrl);

    const htmlRes = await httpGet(entryUrl);
    assert.equal(htmlRes.status, 200);
    assert.match(htmlRes.headers['content-type'], /^text\/html/);
    assert.match(htmlRes.body, /type="module"/);

    const cssRes = await httpGet(new URL('./style.css', entryUrl).href);
    assert.equal(cssRes.status, 200);
    assert.match(cssRes.headers['content-type'], /^text\/css/);
    assert.equal(cssRes.body, 'body{color:#222}');

    const mjsRes = await httpGet(new URL('./assets/js/app.mjs', entryUrl).href);
    assert.equal(mjsRes.status, 200);
    assert.match(mjsRes.headers['content-type'], /^text\/javascript/);
    assert.equal(mjsRes.body, 'export const ok = true;');

    const jsonRes = await httpGet(new URL('./assets/data.json', entryUrl).href);
    assert.equal(jsonRes.status, 200);
    assert.match(jsonRes.headers['content-type'], /^application\/json/);
    assert.equal(jsonRes.body, '{"ok":true}');

    const svgRes = await httpGet(new URL('./assets/logo.svg', entryUrl).href);
    assert.equal(svgRes.status, 200);
    assert.match(svgRes.headers['content-type'], /^image\/svg\+xml/);

    const traversal = await httpGet(`${entryUrl.slice(0, entryUrl.lastIndexOf('/'))}/..%2f${path.basename(outsideFile)}`);
    assert.equal(traversal.status, 403);
  } finally {
    await preview.close();
    await rm(root, { recursive: true, force: true });
    await rm(outsideFile, { force: true });
  }
});

test('createHtmlPreviewServer rejects disallowed paths via checkPath', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'fc-html-gate-'));
  await writeFile(path.join(root, 'a.html'), '<h1>blocked</h1>', 'utf8');
  const preview = createHtmlPreviewServer({
    checkPath: () => ({ ok: false, reason: 'denied' })
  });
  try {
    const url = await preview.urlFor(path.join(root, 'a.html'));
    const res = await httpGet(url);
    assert.equal(res.status, 403);
  } finally {
    await preview.close();
    await rm(root, { recursive: true, force: true });
  }
});

test('findTabByUrl reuses existing built-in browser tab on repeated HTML open without creating duplicates', () => {
  const urlA = 'http://127.0.0.1:45678/deadbeef/report.html';
  const urlB = 'http://127.0.0.1:45678/deadbeef/chart.html';
  let state = emptyState();
  state = openTab(state, { id: 'bt-1', url: `${urlA}#section-2` }).state;
  state = openTab(state, { id: 'bt-2', url: urlB }).state;
  assert.equal(state.activeId, 'bt-2');

  // 即使页面内部跳转了 #hash，重新打开同一 HTML 产物仍能匹配到 bt-1 并切回，不新建标签
  assert.equal(normalizeComparableUrl(`${urlA}#section-2`), urlA);
  const foundA = findTabByUrl(state, urlA);
  assert.equal(foundA?.id, 'bt-1');
  const switched = switchTab(state, foundA.id);
  assert.equal(switched.ok, true);
  assert.equal(switched.state.activeId, 'bt-1');
  assert.equal(switched.state.tabs.length, 2);

  // 同目录不同 HTML 文件或不同 query 不互相误匹配
  assert.equal(findTabByUrl(state, 'http://127.0.0.1:45678/deadbeef/other.html'), null);
  assert.equal(findTabByUrl(state, `${urlB}?v=2`), null);
});

test('App routes HTML artifacts to right-rail built-in browser tab and keeps non-HTML artifacts unchanged', async () => {
  const app = await readFile('desktop/src/renderer/App.jsx', 'utf8');
  const panel = await readFile('desktop/src/renderer/chat/ArtifactPanel.jsx', 'utf8');
  const browserPane = await readFile('desktop/src/renderer/chat/BrowserPane.jsx', 'utf8');

  // HTML 产物默认走内置右栏浏览器（生成本地 127.0.0.1 URL + 复用/切回同 URL 标签），不自动拉起系统浏览器
  assert.match(app, /const isHtmlArtifactPath = \(p\) => \/\\\.html\?\$\/i\.test/);
  assert.match(app, /artifactHtmlUrl\(path\)/);
  assert.match(app, /browserTabOpenOrFocus\(preview\.url,\s*sid\)/);
  assert.match(app, /openRailTab\(cur,\s*\{\s*kind:\s*'browser'/);
  // 非 HTML 产物继续走原有 kind: 'artifact' 预览路径
  assert.match(app, /openRailTab\(cur,\s*\{\s*kind:\s*'artifact',\s*artifactPath:\s*path/);

  // ArtifactPanel 不再自动 useEffect 调用 shell.openExternal，也没有 iframe srcDoc
  assert.doesNotMatch(panel, /<iframe\b[^>]*srcDoc=/);
  assert.doesNotMatch(panel, /useEffect\(\(\)\s*=>\s*\{[\s\S]{0,180}openHtmlInBrowser/);
  // 保留「在系统浏览器打开」次要入口，以及图片/视频/PDF/Markdown 非 HTML 预览
  assert.match(panel, /data-testid="artifact-open-browser"/);
  assert.match(panel, /在系统浏览器打开/);
  assert.match(panel, /a\.kind === 'image'/);
  assert.match(panel, /a\.kind === 'video'/);
  assert.match(panel, /a\.kind === 'pdf'/);
  assert.match(panel, /isMarkdownArtifact/);

  // BrowserPane 地址栏保留次要按钮「在系统浏览器打开」
  assert.match(browserPane, /data-browser-external/);
  assert.match(browserPane, /在系统浏览器打开/);
});

test('workspace/agent IPC, preload, and main lifecycle wire built-in HTML preview and clean shutdown', async () => {
  const workspaceIpc = await readFile('desktop/src/main/ipc/ipc-workspace.mjs', 'utf8');
  const agentIpc = await readFile('desktop/src/main/ipc/ipc-agent.mjs', 'utf8');
  const browserUse = await readFile('desktop/src/main/browser-use.mjs', 'utf8');
  const preload = await readFile('desktop/src/preload/index.mjs', 'utf8');
  const mainIndex = await readFile('desktop/src/main/index.mjs', 'utf8');

  // 默认内置预览只返回 127.0.0.1 URL，不调用 shell.openExternal
  assert.match(workspaceIpc, /ipcMain\.handle\('finalcheck:artifact:html-url',\s*async \(_e,\s*p\)\s*=>\s*resolveHtmlPreviewUrl\(p\)\)/);
  // 次要系统浏览器打开通道保留
  assert.match(workspaceIpc, /ipcMain\.handle\('finalcheck:artifact:open-browser'/);
  assert.match(workspaceIpc, /shell\.openExternal\(r\.url\)/);

  // 内置浏览器按 URL 复用/切换标签页
  assert.match(browserUse, /export async function openOrFocusTab\(/);
  assert.match(browserUse, /findTabByUrl\(host\.getState\?\.\(\),\s*target\)/);
  assert.match(agentIpc, /ipcMain\.handle\('finalcheck:browser-tab-open-or-focus'/);

  // preload 暴露内置预览与复用标签接口，同时保留系统浏览器备选接口
  assert.match(preload, /artifactHtmlUrl:\s*\(p\)\s*=>\s*ipcRenderer\.invoke\('finalcheck:artifact:html-url',\s*p\)/);
  assert.match(preload, /artifactOpenBrowser:\s*\(p\)\s*=>\s*ipcRenderer\.invoke\('finalcheck:artifact:open-browser',\s*p\)/);
  assert.match(preload, /browserTabOpenOrFocus:\s*\(url,\s*sessionId\)\s*=>\s*ipcRenderer\.invoke\('finalcheck:browser-tab-open-or-focus',\s*url,\s*sessionId\)/);

  // workspaceIpc 提升到外层作用域，退出时正常关闭本地预览服务
  assert.match(mainIndex, /let workspaceIpc = null;/);
  assert.match(mainIndex, /workspaceIpc = registerWorkspaceIpc\(/);
  assert.match(mainIndex, /workspaceIpc\?\.close\?\.\(\)/);
});
