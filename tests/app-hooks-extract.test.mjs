import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';

test('use-approval-queue helper and App.jsx wiring preserve approval behavior', async () => {
  const hookSrc = await readFile('desktop/src/renderer/lib/use-approval-queue.mjs', 'utf8');
  const appSrc = await readFile('desktop/src/renderer/App.jsx', 'utf8');

  assert.match(hookSrc, /export function findSessionTitleInProjects\(/);
  assert.match(hookSrc, /export function useApprovalQueue\(/);
  assert.match(hookSrc, /y\.onApprovalRequest/);
  assert.match(hookSrc, /y\.onApprovalResolved/);
  assert.match(hookSrc, /y\.approvalDecide/);

  assert.match(appSrc, /import \{ useApprovalQueue \} from '\.\/lib\/use-approval-queue\.mjs';/);
  assert.match(appSrc, /const \{ approval, approvalSessionTitle, decideApproval, clearApprovals \} = useApprovalQueue\(/);
  assert.match(appSrc, /clearApprovals\(\)/);
});

test('use-queue-and-rewind helpers and App.jsx wiring preserve queue/steer/edit/rewind behavior', async () => {
  const hookSrc = await readFile('desktop/src/renderer/lib/use-queue-and-rewind.mjs', 'utf8');
  const appSrc = await readFile('desktop/src/renderer/App.jsx', 'utf8');

  assert.match(hookSrc, /export function mergeAttachmentPreviews\(/);
  assert.match(hookSrc, /export function countRestorableFiles\(/);
  assert.match(hookSrc, /export function useQueueAndRewind\(/);
  assert.match(hookSrc, /checkpointPlan/);
  assert.match(hookSrc, /checkpointRestore/);

  assert.match(appSrc, /import \{ useQueueAndRewind \} from '\.\/lib\/use-queue-and-rewind\.mjs';/);
  assert.match(appSrc, /steerQueueItem,\s*startEdit,\s*openRewindFiles,\s*confirmRewindFiles,\s*cancelEdit,\s*editMessage/);
});

test('mergeAttachmentPreviews and countRestorableFiles handle dedupe and plan counting', async () => {
  const { mergeAttachmentPreviews, countRestorableFiles } = await import('../desktop/src/renderer/lib/use-queue-and-rewind.mjs');
  const merged = mergeAttachmentPreviews(
    [{ path: '/a.png', name: 'a.png' }],
    [{ path: '/a.png', name: 'a-dup.png' }, { path: '/b.png', name: 'b.png' }]
  );
  assert.deepEqual(merged.map((x) => x.path), ['/a.png', '/b.png']);
  assert.equal(countRestorableFiles({
    files: [{ action: 'restore' }, { action: 'delete' }, { action: 'skip' }, null]
  }), 2);
  assert.equal(countRestorableFiles(null), 0);
});
