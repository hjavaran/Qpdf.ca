// Black-and-white conversion: engine options for the final pass and the
// result-screen wording. Pure, so it is unit-tested without pdf.js.
import type { HyperCompressOptions } from 'hyper-compress-wasm';
import type { BwOutcome, BwSkipReason } from '@/types';

import { trText } from '../i18n/i18n.js';

/**
 * Engine options for the pass after conversion. With converted pages:
 * keep 1-bit images at full resolution (the engine's strongest preset would
 * halve them), never rasterize them back to JPEG, and never use JBIG2 symbol
 * matching (it can swap look-alike digits). A Lossless run still needs image
 * re-encoding switched on so the 1-bit images become JBIG2; with quality 100,
 * no resampling and no colour reduction every other image keeps its pixels
 * (the engine only keeps a re-encoding when it is smaller, and JPEGs at 100
 * never are). Without converted pages the options are left exactly as asked.
 */
export function bwEngineOptions(
  options: Partial<HyperCompressOptions> | undefined,
  converted: number
): Partial<HyperCompressOptions> | undefined {
  if (converted <= 0) return options;
  const next: Partial<HyperCompressOptions> = {
    ...options,
    maxDpiMono: 0,
    rasterizePages: false,
    mrc: 'off',
    jbig2Symbols: false,
  };
  if (next.lossless) {
    Object.assign(next, {
      lossless: false,
      reduceColor: false,
      imageQuality: 100,
      maxDpi: 0,
      maxDpiColor: 0,
      maxDpiGray: 0,
      preferJpx: false,
    } satisfies Partial<HyperCompressOptions>);
  }
  return next;
}

export function emptyBwOutcome(pages = 0): BwOutcome {
  return { pages, converted: 0, skipped: {} };
}

/** Adds one file's outcome to a running total (for batches). */
export function addBwOutcome(total: BwOutcome, one: BwOutcome): BwOutcome {
  const skipped = { ...total.skipped };
  for (const [reason, count] of Object.entries(one.skipped) as [
    BwSkipReason,
    number,
  ][]) {
    skipped[reason] = (skipped[reason] ?? 0) + count;
  }
  return {
    pages: total.pages + one.pages,
    converted: total.converted + one.converted,
    skipped,
  };
}

const SKIP_ORDER: BwSkipReason[] = [
  'not-scan',
  'photo',
  'low-res',
  'already-bw',
  'unreadable',
];

function skipPhrase(reason: BwSkipReason, count: number): string {
  switch (reason) {
    case 'not-scan':
      return trText('{{count}} with text or drawings', { count });
    case 'photo':
      return count === 1
        ? trText('1 that looks like a photo')
        : trText('{{count}} that look like photos', { count });
    case 'low-res':
      return trText('{{count}} scanned below 100 DPI', { count });
    case 'already-bw':
      return trText('{{count}} already in black and white', { count });
    case 'unreadable':
      return trText('{{count}} that could not be read', { count });
  }
}

function skippedList(outcome: BwOutcome): string {
  return SKIP_ORDER.filter((reason) => (outcome.skipped[reason] ?? 0) > 0)
    .map((reason) => skipPhrase(reason, outcome.skipped[reason] ?? 0))
    .join(', ');
}

/** Result-screen note for one file. Empty when there is nothing to say. */
export function describeBwOutcome(outcome: BwOutcome | undefined): string {
  if (!outcome) return '';
  if (outcome.notApplied === 'protected') return '';
  if (outcome.notApplied === 'pdfa1') {
    return trText(
      'Black and white was not applied, to keep it PDF/A-1: that standard does not allow the compression black-and-white pages need. Turn off Preserve PDF/A under Custom Settings to convert it.'
    );
  }
  if (outcome.notApplied === 'unreadable') {
    return trText(
      'Black and white was not applied: its pages could not be read for conversion, so it was compressed normally.'
    );
  }
  const list = skippedList(outcome);
  if (outcome.converted === 0) {
    const onlyNotScans = Object.keys(outcome.skipped).every(
      (reason) => reason === 'not-scan'
    );
    const lead = onlyNotScans
      ? trText(
          'Black and white was not applied: no page is a plain scan (one full-page image without visible text), so it was compressed normally.'
        )
      : trText(
          'Black and white was not applied to any page, so it was compressed normally.'
        );
    return list
      ? `${lead} ${trText('Pages left as they were: {{list}}.', { list })}`
      : lead;
  }
  const done =
    outcome.pages === 1
      ? trText('Converted its page to black and white.')
      : trText(
          'Converted {{converted}} of {{pages}} pages to black and white.',
          { converted: outcome.converted, pages: outcome.pages }
        );
  return list
    ? `${done} ${trText('Left as they were: {{list}}.', { list })}`
    : done;
}

/** Result-screen note for a batch (ZIP). */
export function describeBwBatch(outcomes: BwOutcome[]): string {
  if (outcomes.length === 0) return '';
  const total = outcomes.reduce(addBwOutcome, emptyBwOutcome());
  const parts: string[] = [];
  const pdfa1 = outcomes.filter((o) => o.notApplied === 'pdfa1').length;
  const unreadable = outcomes.filter(
    (o) => o.notApplied === 'unreadable'
  ).length;
  const list = skippedList(total);
  if (total.converted > 0) {
    parts.push(
      trText('Converted {{converted}} of {{pages}} pages to black and white.', {
        converted: total.converted,
        pages: total.pages,
      })
    );
    if (list) parts.push(trText('Left as they were: {{list}}.', { list }));
  } else if (pdfa1 + unreadable < outcomes.length) {
    parts.push(
      trText(
        'Black and white was not applied to any page, so they were compressed normally.'
      )
    );
    if (list)
      parts.push(trText('Pages left as they were: {{list}}.', { list }));
  }
  if (pdfa1 > 0) {
    parts.push(
      trText(
        '{{pdfa1}} PDF/A-1 file(s) were not converted to black and white, to keep them PDF/A-1. Turn off Preserve PDF/A to convert them.',
        { pdfa1 }
      )
    );
  }
  if (unreadable > 0) {
    parts.push(
      trText(
        '{{unreadable}} file(s) could not be read for black-and-white conversion and were compressed normally.',
        { unreadable }
      )
    );
  }
  return parts.join(' ');
}
