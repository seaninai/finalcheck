import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');

test('styles.css defines UI Batch 4 smoothness utilities and reduced-motion guards', () => {
  const css = read('desktop/src/renderer/styles.css');
  assert.match(css, /\.fc-timeline-list\s*\{[^}]*contain:\s*layout style;/s);
  assert.match(css, /\.fc-btn-press\s*\{[^}]*transition:/s);
  assert.match(css, /\.fc-btn-press:active:not\(:disabled\)\s*\{[^}]*transform:\s*scale\(0\.97\);/s);
  assert.match(css, /\.fc-btn-press:focus-visible\s*\{[^}]*box-shadow:/s);
  assert.match(css, /\.fc-pop-enter\s*\{[^}]*animation:\s*popIn/s);
  assert.match(css, /@keyframes\s+fc-toast-in\s*\{[\s\S]*?translate\(-50%,\s*6px\)[\s\S]*?translate\(-50%,\s*0\)/);
  assert.match(css, /\.fc-toast-enter\s*\{[^}]*animation:\s*fc-toast-in/s);
  assert.match(css, /\.fc-browser-tab\s*\{[^}]*transition:/s);
  assert.match(css, /@media\s*\(prefers-reduced-motion:\s*reduce\)\s*\{[\s\S]*\.fc-btn-press[\s\S]*\.fc-pop-enter[\s\S]*\.fc-toast-enter/);
});

test('ProcessTimeline isolates streaming layout recalculation and adds press feedback', () => {
  const src = read('desktop/src/renderer/chat/ProcessTimeline.jsx');
  assert.match(src, /data-testid="timeline-segment"\s+className="fc-timeline-list"/);
  assert.match(src, /fc-btn-press[^`"]*text-xs text-mute\/85/);
});

test('ArtifactPanel wires scroll containment, press feedback, popover and toast transitions', () => {
  const src = read('desktop/src/renderer/chat/ArtifactPanel.jsx');
  assert.match(src, /fc-btn-press inline-flex items-center gap-1\.5/);
  assert.match(src, /fc-scroll-pane w-full h-full flex items-center justify-center p-4 overflow-auto/);
  assert.match(src, /fc-scroll-pane md text-\[13px\]/);
  assert.match(src, /className="glass-pop fc-pop-enter absolute w-44/);
  assert.match(src, /fc-toast-enter fixed left-1\/2 -translate-x-1\/2 bottom-6/);
});

test('BrowserPane wires tab scroll, smooth tab hover/close, press feedback, and pick popover', () => {
  const src = read('desktop/src/renderer/chat/BrowserPane.jsx');
  assert.match(src, /className="fc-tab-scroll shrink-0 flex items-center/);
  assert.match(src, /className=\{`fc-browser-tab group inline-flex/);
  assert.match(src, /opacity-0 group-hover:opacity-100 transition-opacity duration-150/);
  assert.match(src, /data-browser-new-tab[\s\S]*?fc-btn-press/);
  assert.match(src, /data-browser-external[\s\S]*?fc-btn-press/);
  assert.match(src, /className="glass-pop fc-pop-enter absolute left-3 right-3 bottom-3/);
});

test('SubagentPanel wires scroll containment and close button press feedback', () => {
  const src = read('desktop/src/renderer/chat/SubagentPanel.jsx');
  assert.match(src, /className="fc-btn-press h-7 w-7 rounded-md/);
  assert.match(src, /className="fc-scroll-pane flex-1 min-h-0 overflow-y-auto/);
});
