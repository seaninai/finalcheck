import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  railKeyOf,
  collapsedInMap,
  unwrapIpc,
  deriveDraftRunners,
} from '../desktop/src/renderer/lib/app-runtime-helpers.mjs';

import * as queueSteer from '../desktop/src/renderer/lib/queue-steer.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

test('railKeyOf & collapsedInMap: handles draft key, explicit override, and __default fallback', () => {
  assert.equal(railKeyOf(null), '');
  assert.equal(railKeyOf(undefined), '');
  assert.equal(railKeyOf('s-1'), 's-1');

  assert.equal(collapsedInMap({ __default: true }, 's-1'), true);
  assert.equal(collapsedInMap({ __default: true, 's-1': false }, 's-1'), false);
  assert.equal(collapsedInMap({ __default: false, '': true }, null), true);
  assert.equal(collapsedInMap(null, 's-1'), false);
});

test('unwrapIpc: throws only on IPC_FAILED envelope and passes business objects through', () => {
  assert.throws(() => unwrapIpc({ code: 'IPC_FAILED', error: 'disk full' }), /disk full/);
  const bizErr = { error: 'compact skipped' };
  assert.equal(unwrapIpc(bizErr), bizErr);
  const arr = [1, 2];
  assert.equal(unwrapIpc(arr), arr);
  assert.equal(unwrapIpc(null), null);
});

test('deriveDraftRunners: returns empty outside draft chat and resolves running sessions across projects', () => {
  const projects = [{ id: 'p1', name: 'A' }, { id: 'p2', name: 'B' }];
  const projectSessionsMap = {
    p1: [{ id: 's1', title: 'Audit API' }],
  };
  const sessions = [{ id: 's2', title: '' }];

  assert.deepEqual(deriveDraftRunners({ activeId: 's1', page: 'chat', runningIds: { s1: true } }), []);
  assert.deepEqual(deriveDraftRunners({ activeId: null, page: 'settings', runningIds: { s1: true } }), []);

  const runners = deriveDraftRunners({
    activeId: null,
    page: 'chat',
    runningIds: { s1: true, s2: true, s3: true },
    projects,
    projectSessionsMap,
    activeProjectId: 'p2',
    sessions,
    formatTitle: (v) => String(v || '').trim(),
    untitledLabel: '未命名',
    untitledSessionLabel: '未命名会话',
  });

  assert.equal(runners.length, 3);
  assert.equal(runners[0].label, 'Audit API');
  assert.equal(runners[0].project.id, 'p1');
  assert.equal(runners[1].label, '未命名');
  assert.equal(runners[1].project.id, 'p2');
  assert.equal(runners[2].label, '未命名会话');
  assert.equal(runners[2].session, null);
});

test('queue-steer module exports full pure helper API and App.jsx wires ChatStatusBanners', () => {
  for (const name of [
    'enqueue', 'takeNext', 'removeById', 'moveToInput',
    'steerMessageText', 'insertUserBubble', 'planSteer',
    'turnOutcomeOf', 'holdsQueue', 'canAutoPump', 'STOPPING_WATCHDOG_MS', 'expiredStopping',
  ]) {
    assert.ok(name in queueSteer, `missing export ${name}`);
  }
  const appSrc = fs.readFileSync(path.join(ROOT, 'desktop/src/renderer/App.jsx'), 'utf8');
  assert.match(appSrc, /import ChatStatusBanners from '\.\/components\/ChatStatusBanners\.jsx'/);
  assert.match(appSrc, /<ChatStatusBanners\b/);
  assert.match(appSrc, /from '\.\/lib\/app-runtime-helpers\.mjs'/);
  assert.match(appSrc, /from '\.\/lib\/queue-steer\.mjs'/);
});
