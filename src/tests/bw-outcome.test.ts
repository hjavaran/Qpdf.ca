import { describe, it, expect } from 'vitest';
import type { BwOutcome } from '@/types';
import { compressPresetOptions } from '../js/utils/compress';
import {
  addBwOutcome,
  bwEngineOptions,
  describeBwBatch,
  describeBwOutcome,
} from '../js/utils/bw-outcome';

const outcome = (o: Partial<BwOutcome>): BwOutcome => ({
  pages: 6,
  converted: 6,
  skipped: {},
  ...o,
});

describe('bwEngineOptions', () => {
  it('leaves the options alone when nothing was converted', () => {
    const extreme = compressPresetOptions('extreme');
    expect(bwEngineOptions(extreme, 0)).toBe(extreme);
  });

  it('keeps 1-bit images at full resolution and out of rasterizing', () => {
    const extreme = compressPresetOptions('extreme', { rasterizePages: true });
    expect(extreme.maxDpiMono).toBe(150);
    const next = bwEngineOptions(extreme, 3);
    expect(next).toMatchObject({
      maxDpiMono: 0,
      rasterizePages: false,
      jbig2Symbols: false,
      mrc: 'off',
      imageQuality: extreme.imageQuality,
      maxDpi: extreme.maxDpi,
    });
  });

  it('lets a Lossless run encode the 1-bit images without touching other pixels', () => {
    const next = bwEngineOptions(compressPresetOptions('lossless'), 1);
    expect(next).toMatchObject({
      lossless: false,
      reduceColor: false,
      imageQuality: 100,
      maxDpi: 0,
      maxDpiColor: 0,
      maxDpiGray: 0,
      preferJpx: false,
      clipImages: false,
    });
  });
});

describe('describeBwOutcome', () => {
  it('says how many pages were converted', () => {
    expect(describeBwOutcome(outcome({}))).toBe(
      'Converted 6 of 6 pages to black and white.'
    );
    expect(describeBwOutcome(outcome({ pages: 1, converted: 1 }))).toBe(
      'Converted its page to black and white.'
    );
  });

  it('lists the pages it left alone and why', () => {
    expect(
      describeBwOutcome(
        outcome({
          pages: 6,
          converted: 2,
          skipped: { 'not-scan': 2, photo: 1, 'low-res': 1 },
        })
      )
    ).toBe(
      'Converted 2 of 6 pages to black and white. Left as they were: 2 with text or drawings, 1 that looks like a photo, 1 scanned below 100 DPI.'
    );
  });

  it('says plainly when no page qualified', () => {
    expect(
      describeBwOutcome(
        outcome({ pages: 3, converted: 0, skipped: { 'not-scan': 3 } })
      )
    ).toBe(
      'Black and white was not applied: no page is a plain scan (one full-page image without visible text), so it was compressed normally. Pages left as they were: 3 with text or drawings.'
    );
    expect(
      describeBwOutcome(
        outcome({ pages: 2, converted: 0, skipped: { 'already-bw': 2 } })
      )
    ).toBe(
      'Black and white was not applied to any page, so it was compressed normally. Pages left as they were: 2 already in black and white.'
    );
  });

  it('explains files it did not examine', () => {
    expect(
      describeBwOutcome(outcome({ converted: 0, notApplied: 'pdfa1' }))
    ).toContain('to keep it PDF/A-1');
    expect(
      describeBwOutcome(outcome({ converted: 0, notApplied: 'unreadable' }))
    ).toContain('compressed normally');
    expect(
      describeBwOutcome(outcome({ converted: 0, notApplied: 'protected' }))
    ).toBe('');
    expect(describeBwOutcome(undefined)).toBe('');
  });
});

describe('describeBwBatch', () => {
  it('adds up the files', () => {
    const a = outcome({ pages: 2, converted: 2 });
    const b = outcome({ pages: 4, converted: 1, skipped: { 'not-scan': 3 } });
    expect(addBwOutcome(a, b)).toEqual({
      pages: 6,
      converted: 3,
      skipped: { 'not-scan': 3 },
    });
    expect(describeBwBatch([a, b])).toBe(
      'Converted 3 of 6 pages to black and white. Left as they were: 3 with text or drawings.'
    );
  });

  it('mentions PDF/A-1 files and files with no scans', () => {
    expect(
      describeBwBatch([
        outcome({ pages: 0, converted: 0, notApplied: 'pdfa1' }),
        outcome({ pages: 2, converted: 0, skipped: { 'not-scan': 2 } }),
      ])
    ).toBe(
      'Black and white was not applied to any page, so they were compressed normally. Pages left as they were: 2 with text or drawings. 1 PDF/A-1 file(s) were not converted to black and white, to keep them PDF/A-1. Turn off Preserve PDF/A to convert them.'
    );
    expect(describeBwBatch([])).toBe('');
  });
});
