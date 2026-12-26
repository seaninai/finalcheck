import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';

test('styles.css defines unified radius/motion/elevation tokens in dark & light themes with reduced-motion guard', async () => {
  const css = await readFile('desktop/src/renderer/styles.css', 'utf8');
  for (const token of ['--fc-radius-sm:', '--fc-radius-md:', '--fc-radius-lg:', '--fc-radius-xl:', '--fc-dur-fast:', '--fc-dur-base:', '--fc-elev-1:', '--fc-elev-2:', '--fc-elev-3:']) {
    assert.ok(css.includes(token), `missing token ${token}`);
  }
  assert.match(css, /\[data-theme="light"\][\s\S]*--fc-elev-1:/);
  assert.match(css, /\.fc-rail-tab\[data-rail-active="1"\]::after/);
  assert.match(css, /\.fc-tab-scroll/);
  assert.match(css, /\.fc-scroll-pane\s*\{\s*overscroll-behavior:\s*contain;/);
  assert.match(css, /@media \(prefers-reduced-motion: reduce\)[\s\S]*\.fc-skeleton\s*\{\s*animation:\s*none;/);
});

test('RightRail uses unified easing, active tab indicator, thin tab scroll, and focus-accessible close button', async () => {
  const rail = await readFile('desktop/src/renderer/chat/RightRail.jsx', 'utf8');
  assert.match(rail, /transition:\s*'width 200ms var\(--fc-ease\)'/);
  assert.match(rail, /fc-tab-scroll/);
  assert.match(rail, /fc-rail-tab/);
  assert.match(rail, /data-rail-active=\{tab\.key === rail\.activeKey \? '1' : '0'\}/);
  assert.match(rail, /group-focus-within:opacity-100/);
  assert.match(rail, /fc-scroll-pane/);
});

test('EmptyState uses scroll containment and active loading indicator without altering capability actions', async () => {
  const empty = await readFile('desktop/src/renderer/components/EmptyState.jsx', 'utf8');
  assert.match(empty, /fc-scroll-pane/);
  assert.match(empty, /fc-compact-dot/);
  assert.match(empty, /runDemoAudit/);
  assert.match(empty, /pickSuggestion/);
});
