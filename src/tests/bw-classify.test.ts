import { describe, it, expect } from 'vitest';
import { OPS } from 'pdfjs-dist';
import {
  classifyOperatorList,
  coverage,
  multiply,
  type BwOps,
} from '../js/utils/bw-classify';

const ops = OPS as unknown as BwOps;
const LETTER = [0, 0, 612, 792];
type Op = [number, unknown[] | null];

function classify(list: Op[], view = LETTER) {
  return classifyOperatorList(
    list.map(([fn]) => fn),
    list.map(([, args]) => args),
    ops,
    view
  );
}

const fullPage: Op[] = [
  [OPS.save, []],
  [OPS.transform, [612, 0, 0, 792, 0, 0]],
  [OPS.paintImageXObject, ['img_p0_1', 2550, 3300]],
  [OPS.restore, []],
];
const text = (mode: number): Op[] => [
  [OPS.beginText, []],
  [OPS.setTextRenderingMode, [mode]],
  [OPS.showText, [[]]],
  [OPS.endText, []],
];

describe('classifyOperatorList', () => {
  it('accepts one full-page image', () => {
    expect(classify(fullPage)).toEqual({
      scan: true,
      objId: 'img_p0_1',
      matrix: [612, 0, 0, 792, 0, 0],
      coverage: 1,
    });
  });

  it('accepts an invisible OCR text layer (render mode 3 or 7)', () => {
    expect(classify([...fullPage, ...text(3)]).scan).toBe(true);
    expect(classify([...fullPage, ...text(7)]).scan).toBe(true);
  });

  it('rejects visible text on top of the image', () => {
    expect(classify([...fullPage, ...text(0)])).toEqual({
      scan: false,
      reason: 'text',
    });
  });

  it('allows marks hidden under a full-page image, not under a smaller one', () => {
    expect(classify([...text(0), ...fullPage]).scan).toBe(true);
    const fill: Op = [OPS.constructPath, [OPS.fill, [null], null]];
    expect(classify([fill, ...fullPage]).scan).toBe(true);
    const smaller: Op[] = [
      [OPS.transform, [570, 0, 0, 740, 21, 26]],
      [OPS.paintImageXObject, ['img_p0_1', 2550, 3300]],
    ];
    expect(classify([...text(0), ...smaller])).toEqual({
      scan: false,
      reason: 'text',
    });
  });

  it('rejects vector drawing on top, but not clipping paths', () => {
    const stroke: Op = [OPS.constructPath, [OPS.stroke, [null], null]];
    const clip: Op = [OPS.constructPath, [OPS.endPath, [null], null]];
    expect(classify([...fullPage, stroke])).toEqual({
      scan: false,
      reason: 'drawing',
    });
    expect(classify([...fullPage, [OPS.shadingFill, ['sh0']]])).toEqual({
      scan: false,
      reason: 'drawing',
    });
    expect(classify([clip, [OPS.clip, []], ...fullPage]).scan).toBe(true);
  });

  it('rejects pages without exactly one image XObject', () => {
    expect(classify(text(0))).toEqual({ scan: false, reason: 'no-image' });
    expect(classify([...fullPage, ...fullPage])).toEqual({
      scan: false,
      reason: 'several-images',
    });
    expect(
      classify([...fullPage, [OPS.paintInlineImageXObject, [{}]]])
    ).toEqual({ scan: false, reason: 'other-image' });
    expect(classify([...fullPage, [OPS.paintImageMaskXObject, [{}]]])).toEqual({
      scan: false,
      reason: 'other-image',
    });
  });

  it('rejects an image covering too little of the page', () => {
    expect(
      classify([
        [OPS.transform, [300, 0, 0, 400, 0, 0]],
        [OPS.paintImageXObject, ['img_p0_1', 100, 100]],
      ])
    ).toEqual({ scan: false, reason: 'small-image' });
  });

  it('follows form XObjects, save/restore and quarter turns', () => {
    const result = classify([
      [OPS.save, []],
      [OPS.transform, [2, 0, 0, 2, 0, 0]],
      [OPS.paintFormXObjectBegin, [[0, 396, -306, 0, 306, 0], null]],
      [OPS.paintImageXObject, ['g_d0_img_1', 3300, 2550]],
      [OPS.paintFormXObjectEnd, []],
      [OPS.restore, []],
      ...text(3),
    ]);
    expect(result).toEqual({
      scan: true,
      objId: 'g_d0_img_1',
      matrix: [0, 792, -612, 0, 612, 0],
      coverage: 1,
    });
  });

  it('restores the text render mode with the graphics state', () => {
    expect(
      classify([
        ...fullPage,
        [OPS.save, []],
        [OPS.setTextRenderingMode, [3]],
        [OPS.restore, []],
        [OPS.showText, [[]]],
      ])
    ).toEqual({ scan: false, reason: 'text' });
  });
});

describe('matrix helpers', () => {
  it('multiplies like the cm operator', () => {
    expect(multiply([1, 0, 0, 1, 10, 20], [2, 0, 0, 2, 0, 0])).toEqual([
      2, 0, 0, 2, 20, 40,
    ]);
  });

  it('measures coverage of flipped and off-page placements', () => {
    expect(coverage([612, 0, 0, -792, 0, 792], LETTER)).toBe(1);
    expect(coverage([612, 0, 0, 792, 306, 0], LETTER)).toBe(0.5);
    expect(coverage([612, 0, 0, 792, 0, 0], [0, 0, 0, 0])).toBe(0);
  });
});
