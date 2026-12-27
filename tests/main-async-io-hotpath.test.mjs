import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { saveToolShot, saveToolShotAsync } from '../desktop/src/main/agent-tools.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');

test('saveToolShotAsync writes screenshot asynchronously, picks extension by mime, and preserves sync saveToolShot', async () => {
  assert.equal(await saveToolShotAsync(Buffer.alloc(0), 'image/png', 'test'), '');
  assert.equal(await saveToolShotAsync(null, 'image/png', 'test'), '');
  assert.equal(saveToolShot(Buffer.alloc(0), 'image/png', 'test'), '');

  const payload = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const pngPath = await saveToolShotAsync(payload, 'image/png', 'async-shot');
  const jpgPath = await saveToolShotAsync(payload, 'image/jpeg', 'async-shot');
  const webpPath = await saveToolShotAsync(payload, 'image/webp', 'async-shot');
  const syncPath = saveToolShot(payload, 'image/png', 'sync-shot');
  try {
    assert.ok(pngPath.endsWith('.png'));
    assert.ok(jpgPath.endsWith('.jpg'));
    assert.ok(webpPath.endsWith('.webp'));
    assert.ok(syncPath.endsWith('.png'));
    const written = await fsp.readFile(pngPath);
    assert.deepEqual(written, payload);
  } finally {
    await Promise.all([pngPath, jpgPath, webpPath, syncPath].filter(Boolean).map((p) => fsp.unlink(p).catch(() => {})));
  }
});

test('browser-real discoverOwned & verifyOwnership read DevToolsActivePort asynchronously with preserved error reasons', async (t) => {
  let mod;
  try {
    mod = await import('../desktop/src/main/browser-real.mjs');
  } catch (e) {
    if (e?.code === 'ERR_MODULE_NOT_FOUND') {
      t.skip('playwright-core not installed in bare Node environment');
      return;
    }
    throw e;
  }
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'fc-br-async-'));
  try {
    assert.deepEqual(await mod.discoverOwned(dir), { ok: false, reason: 'no-active-port-file' });
    assert.deepEqual(await mod.verifyOwnership(9224, dir), { ok: false, reason: 'no-active-port-file' });

    await fsp.writeFile(path.join(dir, 'DevToolsActivePort'), '9225\n/devtools/browser/abc-123\n', 'utf8');
    assert.deepEqual(await mod.verifyOwnership(9224, dir), { ok: false, reason: 'port-mismatch' });
  } finally {
    await fsp.rm(dir, { recursive: true, force: true });
  }
});

test('main-process async hot paths avoid blocking sync FS calls', () => {
  const cu = read('desktop/src/main/computer-use.mjs');
  const winappFn = cu.slice(cu.indexOf('async function winappScreenshotViaCli'), cu.indexOf('const captureWindowImage'));
  assert.match(winappFn, /await fs\.promises\.readFile\(out\)/);
  assert.match(winappFn, /await fs\.promises\.unlink\(out\)/);
  assert.doesNotMatch(winappFn, /readFileSync|unlinkSync/);

  const tools = read('desktop/src/main/agent-tools.mjs');
  assert.match(tools, /await saveToolShotAsync\(r\.buf, r\.mime, 'desktop'\)/);
  assert.match(tools, /await saveToolShotAsync\(r\.buf, r\.mime, 'edge'\)/);
  assert.match(tools, /await saveToolShotAsync\(r\.buf, r\.mime, 'browser'\)/);
  const findstrFn = tools.slice(tools.indexOf('async function grepCodeFindstr'), tools.indexOf('async function grepCodeFindstr') + 400);
  assert.match(findstrFn, /await stat\(target\)/);
  assert.doesNotMatch(findstrFn, /statSync/);

  const br = read('desktop/src/main/browser-real.mjs');
  const verifyFn = br.slice(br.indexOf('export async function verifyOwnership'), br.indexOf('export async function connect'));
  assert.match(verifyFn, /await readFileAsync\(/);
  assert.doesNotMatch(verifyFn, /readFileSync/);
  const startFn = br.slice(br.indexOf('export async function startIsolatedEdge'), br.indexOf('export async function startIsolatedEdge') + 900);
  assert.match(startFn, /await mkdirAsync\(/);
  assert.match(startFn, /await unlinkAsync\(/);
  assert.doesNotMatch(startFn, /mkdirSync|unlinkSync/);
});
