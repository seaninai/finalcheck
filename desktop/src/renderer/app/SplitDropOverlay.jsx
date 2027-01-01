import React from 'react';
import { t } from '../i18n/core.mjs';

export default function SplitDropOverlay({ visible }) {
  if (!visible) return null;
  return (
    <div
      data-testid="split-dropzone"
      aria-hidden="true"
      className="pointer-events-none absolute inset-0 z-40 flex items-center justify-center border-2 border-dashed border-gold/55 bg-base/55"
    >
      <span className="rounded-full bg-gold/[0.16] px-4 py-1.5 text-[12.5px] text-goldSoft">
        {t('松开，在右侧分屏打开')}
      </span>
    </div>
  );
}
