import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');

test('ChatHeader: busy indicator uses subtle dot pulse and buttons have active + focus-visible states', () => {
  const src = read('desktop/src/renderer/components/ChatHeader.jsx');
  assert.match(src, /fc-compact-dot/);
  assert.match(src, /data-testid="rail-open"[\s\S]{0,360}active:scale-95/);
  assert.match(src, /focus-visible:ring-2 focus-visible:ring-gold\/50/);
});

test('Composer: popovers animate with pop-in, scroll lists enforce overscroll-contain, and send/stop avoid transition-all', () => {
  const src = read('desktop/src/renderer/components/Composer.jsx');
  assert.match(src, /glass-pop pop-in absolute bottom-full mb-1\.5 left-0/);
  assert.match(src, /glass-pop pop-in absolute bottom-full mb-2 right-0 w-\[352px\]/);
  assert.match(src, /max-h-28 overflow-y-auto overscroll-contain/);
  assert.match(src, /max-h-56 overflow-y-auto overscroll-contain/);
  assert.match(src, /max-h-72 overflow-y-auto overscroll-contain/);
  assert.match(src, /max-h-80 overflow-y-auto overscroll-contain/);
  assert.match(src, /data-testid="composer-send"[\s\S]{0,280}active:scale-95/);
  assert.match(src, /data-testid="approval-reject"[\s\S]{0,260}active:scale-\[0\.98\]/);
  assert.doesNotMatch(src, /data-testid="approval-reject"[\s\S]{0,260}transition-all/);
});

test('Dialogs, ConfirmDialog & RewindFilesDialog: modals use pop-in entry, overscroll-contain, and focus-visible rings', () => {
  const dialogs = read('desktop/src/renderer/components/Dialogs.jsx');
  const confirm = read('desktop/src/renderer/components/ConfirmDialog.jsx');
  const rewind = read('desktop/src/renderer/components/RewindFilesDialog.jsx');

  assert.equal((dialogs.match(/glass-pop pop-in/g) || []).length, 3, 'rowMenu, renameBox, confirmBox all use pop-in');
  assert.match(dialogs, /max-h-\[80vh\] overflow-y-auto overscroll-contain/);
  assert.match(confirm, /focus-visible:ring-2 focus-visible:ring-red-400\/60/);
  assert.match(rewind, /glass-pop pop-in w-\[520px\]/);
  assert.match(rewind, /max-h-72 overflow-y-auto overscroll-contain/);
});

test('SettingsPage: scrollable panes and modal enforce overscroll-contain and provider/model controls support focus-visible', () => {
  const src = read('desktop/src/renderer/pages/SettingsPage.jsx');
  assert.doesNotMatch(src, /overflow-y-auto(?! overscroll-contain)/, 'all SettingsPage overflow-y-auto panes include overscroll-contain');
  assert.match(src, /group-focus-within:opacity-100 hover:text-goldSoft/);
  assert.match(src, /group-focus-within:opacity-100 hover:text-red-400/);
});
