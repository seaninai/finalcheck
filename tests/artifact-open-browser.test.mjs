import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import os from 'node:os';
import { mkdtemp, mkdir, writeFile, rm, readFile } from 'node:fs/promises';
import { createHtmlPreviewServer } from '../desktop/src/main/html-preview-server.mjs';

test('html-preview-server serves HTML + sibling & subdirectory CSS/ESM/JSON/SVG over 127.0.0.1 and blocks traversal', async (t) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'fc-html-preview-'));
  await mkdir(path.join(dir, 'assets', 'js'), { recursive: true });
  await mkdir(path.join(dir, 'assets', 'data'), { recursive: true });
  await mkdir(path.join(dir, 'assets', 'img'), { recursive: true });

  const htmlPath = path.join(dir, 'demo.html');
  await writeFile(htmlPath, '<!doctype html><link rel="stylesheet" href="./style.css"><script type="module" src="./assets/js/app.mjs"></script><h1>Hi</h1>', 'utf8');
  await writeFile(path.join(dir, 'style.css'), 'h1 { color: gold; }', 'utf8');
  await writeFile(path.join(dir, 'assets', 'js', 'app.mjs'), 'export const ok = true;\n', 'utf8');
  await writeFile(path.join(dir, 'assets', 'data', 'info.json'), '{"ok":true}', 'utf8');
  await writeFile(path.join(dir, 'assets', 'img', 'logo.svg'), '<svg xmlns="http://www.w3.org/2000/svg"></svg>', 'utf8');

  const srv = createHtmlPreviewServer({
    checkPath: (p) => {
      const resolved = path.resolve(p);
      if (resolved.endsWith('secret.key')) return { ok: false, path: resolved, reason: 'sensitive' };
      return { ok: true, path: resolved };
    }
  });
  t.after(async () => {
    await srv.close();
    await rm(dir, { recursive: true, force: true });
  });

  const url = await srv.urlFor(htmlPath);
  assert.match(url, /^http:\/\/127\.0\.0\.1:\d+\/[0-9a-f]{32}\/demo\.html$/);

  // HTML itself
  const resHtml = await fetch(url);
  assert.equal(resHtml.status, 200);
  assert.match(resHtml.headers.get('content-type') || '', /text\/html/);
  assert.equal(resHtml.headers.get('cache-control'), 'no-store');
  assert.match(await resHtml.text(), /<h1>Hi<\/h1>/);

  // Sibling CSS
  const resCss = await fetch(new URL('./style.css', url).href);
  assert.equal(resCss.status, 200);
  assert.match(resCss.headers.get('content-type') || '', /text\/css/);
  assert.match(await resCss.text(), /color: gold/);

  // Subdirectory ES Module
  const resJs = await fetch(new URL('./assets/js/app.mjs', url).href);
  assert.equal(resJs.status, 200);
  assert.match(resJs.headers.get('content-type') || '', /text\/javascript/);
  assert.match(await resJs.text(), /export const ok = true/);

  // Subdirectory JSON (fetch())
  const resJson = await fetch(new URL('./assets/data/info.json', url).href);
  assert.equal(resJson.status, 200);
  assert.match(resJson.headers.get('content-type') || '', /application\/json/);
  assert.deepEqual(await resJson.json(), { ok: true });

  // Subdirectory SVG image
  const resSvg = await fetch(new URL('./assets/img/logo.svg', url).href);
  assert.equal(resSvg.status, 200);
  assert.match(resSvg.headers.get('content-type') || '', /image\/svg\+xml/);

  // Security: unknown token, path traversal, and gate-denied path
  const base = new URL(url);
  const badToken = await fetch(`${base.origin}/00000000000000000000000000000000/demo.html`);
  assert.equal(badToken.status, 404);

  const traversal = await fetch(`${base.origin}${path.posix.dirname(base.pathname)}/..%2F..%2Fetc%2Fpasswd`);
  assert.equal(traversal.status, 403);

  await writeFile(path.join(dir, 'secret.key'), 'private', 'utf8');
  const blocked = await fetch(new URL('./secret.key', url).href);
  assert.equal(blocked.status, 403);
});

test('desktop/src/main/index.mjs hoists workspaceIpc to top-level scope and closes it on before-quit', async () => {
  const mainSrc = await readFile('desktop/src/main/index.mjs', 'utf8');
  const declIdx = mainSrc.indexOf('let workspaceIpc = null;');
  const whenReadyIdx = mainSrc.indexOf('app.whenReady()');
  const assignIdx = mainSrc.indexOf('workspaceIpc = registerWorkspaceIpc(');
  const quitIdx = mainSrc.indexOf('workspaceIpc?.close?.()');

  assert.ok(declIdx > 0, 'let workspaceIpc = null; must be declared at module top level');
  assert.ok(whenReadyIdx > declIdx, 'workspaceIpc declaration must precede app.whenReady()');
  assert.ok(assignIdx > whenReadyIdx, 'workspaceIpc must be assigned inside app.whenReady()');
  assert.doesNotMatch(mainSrc, /\bconst\s+workspaceIpc\s*=/, 'workspaceIpc must not be block-scoped with const');
  assert.ok(quitIdx > assignIdx, 'workspaceIpc?.close?.() must be called on before-quit');
});

test('ArtifactPanel defaults HTML artifacts to system browser without iframe srcDoc and preserves non-HTML + secondary open', async () => {
  const panel = await readFile('desktop/src/renderer/chat/ArtifactPanel.jsx', 'utf8');
  const preload = await readFile('desktop/src/preload/index.mjs', 'utf8');
  const ipc = await readFile('desktop/src/main/ipc/ipc-workspace.mjs', 'utf8');

  // Auto-open in default browser & no iframe srcDoc rendering for HTML
  assert.match(panel, /useEffect\(\(\) => \{\s*if \(loading \|\| error \|\| a\?\.kind !== 'html' \|\| !a\?\.path\) return;\s*void openHtmlInBrowser\(a\.path, \{ auto: true \}\);/s);
  assert.doesNotMatch(panel, /<iframe[^>]*srcDoc=\{a\.content\}/);
  assert.match(panel, /data-testid="artifact-html-browser-card"/);
  assert.match(panel, /data-testid="artifact-open-browser"/);
  assert.match(panel, /t\('外部打开'\)/);

  // Non-HTML branches remain intact
  assert.match(panel, /a\.kind === 'image'/);
  assert.match(panel, /a\.kind === 'video'/);
  assert.match(panel, /a\.kind === 'pdf' && a\.pdfPath/);
  assert.match(panel, /isMarkdownArtifact\(a\.path \|\| a\.name\)/);

  // Preload & main IPC wiring
  assert.match(preload, /artifactOpenBrowser:\s*\(p\)\s*=>\s*ipcRenderer\.invoke\('finalcheck:artifact:open-browser',\s*p\)/);
  assert.match(ipc, /ipcMain\.handle\('finalcheck:artifact:open-browser'/);
  assert.match(ipc, /shell\.openExternal\(url\)/);
});
