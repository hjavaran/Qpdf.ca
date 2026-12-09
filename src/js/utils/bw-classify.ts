// Black-and-white conversion of scanned pages: which pages are scans.
//
// Works on a pdf.js operator list (page.getOperatorList(), annotations
// excluded) and is pure, so it can be unit-tested with hand-made lists. A
// page counts as a scan when exactly one image XObject is painted, once,
// covering (nearly) the whole page, and nothing else visible is drawn on top
// of it: invisible text (render mode 3 or 7, as OCR layers use) is fine,
// visible text or vector drawing is not.

/** The pdf.js OPS codes the classifier needs (pass pdfjsLib.OPS). */
export interface BwOps {
  save: number;
  restore: number;
  transform: number;
  paintFormXObjectBegin: number;
  paintFormXObjectEnd: number;
  setTextRenderingMode: number;
  showText: number;
  showSpacedText: number;
  nextLineShowText: number;
  nextLineSetSpacingShowText: number;
  constructPath: number;
  endPath: number;
  stroke: number;
  closeStroke: number;
  fill: number;
  eoFill: number;
  fillStroke: number;
  eoFillStroke: number;
  closeFillStroke: number;
  closeEOFillStroke: number;
  shadingFill: number;
  paintImageXObject: number;
  paintImageXObjectRepeat: number;
  paintInlineImageXObject: number;
  paintInlineImageXObjectGroup: number;
  paintImageMaskXObject: number;
  paintImageMaskXObjectGroup: number;
  paintImageMaskXObjectRepeat: number;
  paintSolidColorImageMask: number;
  rawFillPath?: number;
}

/** Share of the page an image must cover to count as a full-page scan. */
export const BW_MIN_COVERAGE = 0.8;
/** Coverage above which anything drawn underneath the image is hidden. */
export const BW_HIDING_COVERAGE = 0.98;

export type Matrix = [number, number, number, number, number, number];

export type BwPageVerdict =
  | {
      scan: true;
      /** pdf.js object id of the decoded image (page.objs / commonObjs). */
      objId: string;
      /** Unit square to user space at the time of painting. */
      matrix: Matrix;
      /** Share of the page (crop box) the image covers, 0..1. */
      coverage: number;
    }
  | {
      scan: false;
      reason:
        | 'no-image'
        | 'several-images'
        | 'other-image'
        | 'small-image'
        | 'text'
        | 'drawing';
    };

/** m1 then m2, in PDF's row-vector convention (as the cm operator). */
export function multiply(m1: readonly number[], m2: readonly number[]): Matrix {
  return [
    m1[0] * m2[0] + m1[1] * m2[2],
    m1[0] * m2[1] + m1[1] * m2[3],
    m1[2] * m2[0] + m1[3] * m2[2],
    m1[2] * m2[1] + m1[3] * m2[3],
    m1[4] * m2[0] + m1[5] * m2[2] + m2[4],
    m1[4] * m2[1] + m1[5] * m2[3] + m2[5],
  ];
}

/**
 * Share of the page box [x0 y0 x1 y1] covered by the unit square drawn with
 * `m`, using the square's bounding box (exact for the axis-aligned and
 * quarter-turned placements scans use).
 */
export function coverage(
  m: readonly number[],
  view: readonly number[]
): number {
  const xs = [m[4], m[0] + m[4], m[2] + m[4], m[0] + m[2] + m[4]];
  const ys = [m[5], m[1] + m[5], m[3] + m[5], m[1] + m[3] + m[5]];
  const vx0 = Math.min(view[0], view[2]);
  const vx1 = Math.max(view[0], view[2]);
  const vy0 = Math.min(view[1], view[3]);
  const vy1 = Math.max(view[1], view[3]);
  const area = (vx1 - vx0) * (vy1 - vy0);
  if (!(area > 0)) return 0;
  const w = Math.min(vx1, Math.max(...xs)) - Math.max(vx0, Math.min(...xs));
  const h = Math.min(vy1, Math.max(...ys)) - Math.max(vy0, Math.min(...ys));
  return w > 0 && h > 0 ? (w * h) / area : 0;
}

const IDENTITY: Matrix = [1, 0, 0, 1, 0, 0];

export function classifyOperatorList(
  fnArray: ArrayLike<number>,
  argsArray: ArrayLike<unknown>,
  ops: BwOps,
  view: readonly number[]
): BwPageVerdict {
  const textOps = new Set([
    ops.showText,
    ops.showSpacedText,
    ops.nextLineShowText,
    ops.nextLineSetSpacingShowText,
  ]);
  const paintOps = new Set([
    ops.stroke,
    ops.closeStroke,
    ops.fill,
    ops.eoFill,
    ops.fillStroke,
    ops.eoFillStroke,
    ops.closeFillStroke,
    ops.closeEOFillStroke,
  ]);
  const otherImageOps = new Set([
    ops.paintImageXObjectRepeat,
    ops.paintInlineImageXObject,
    ops.paintInlineImageXObjectGroup,
    ops.paintImageMaskXObject,
    ops.paintImageMaskXObjectGroup,
    ops.paintImageMaskXObjectRepeat,
    ops.paintSolidColorImageMask,
  ]);

  let ctm: Matrix = IDENTITY;
  let renderMode = 0;
  const stack: { ctm: Matrix; renderMode: number }[] = [];
  let image: { objId: string; matrix: Matrix } | null = null;
  let images = 0;
  let otherImage = false;
  // Visible marks, split by whether they come before or after the image.
  let textBefore = false;
  let textAfter = false;
  let drawingBefore = false;
  let drawingAfter = false;

  const mark = (kind: 'text' | 'drawing') => {
    if (kind === 'text') {
      if (images > 0) textAfter = true;
      else textBefore = true;
    } else if (images > 0) drawingAfter = true;
    else drawingBefore = true;
  };

  for (let i = 0; i < fnArray.length; i++) {
    const fn = fnArray[i];
    const args = argsArray[i] as unknown[] | null;
    if (fn === ops.save) {
      stack.push({ ctm, renderMode });
    } else if (fn === ops.restore) {
      const top = stack.pop();
      if (top) ({ ctm, renderMode } = top);
    } else if (fn === ops.transform) {
      ctm = multiply(args as number[], ctm);
    } else if (fn === ops.paintFormXObjectBegin) {
      stack.push({ ctm, renderMode });
      const matrix = args?.[0] as number[] | null | undefined;
      if (matrix && matrix.length === 6) ctm = multiply(matrix, ctm);
    } else if (fn === ops.paintFormXObjectEnd) {
      const top = stack.pop();
      if (top) ({ ctm, renderMode } = top);
    } else if (fn === ops.setTextRenderingMode) {
      renderMode = Number(args?.[0]) || 0;
    } else if (textOps.has(fn)) {
      // 3: invisible; 7: clip only. Both draw nothing.
      if (renderMode !== 3 && renderMode !== 7) mark('text');
    } else if (fn === ops.constructPath) {
      // pdf.js 5 folds the painting operator into constructPath's first
      // argument; endPath means the path only clips.
      const paint = args?.[0];
      if (typeof paint === 'number' && paint !== ops.endPath) mark('drawing');
    } else if (
      paintOps.has(fn) ||
      fn === ops.shadingFill ||
      (ops.rawFillPath !== undefined && fn === ops.rawFillPath)
    ) {
      mark('drawing');
    } else if (fn === ops.paintImageXObject) {
      images++;
      if (images === 1) image = { objId: String(args?.[0]), matrix: ctm };
    } else if (otherImageOps.has(fn)) {
      otherImage = true;
    }
  }

  if (otherImage) return { scan: false, reason: 'other-image' };
  if (images === 0 || !image) return { scan: false, reason: 'no-image' };
  if (images > 1) return { scan: false, reason: 'several-images' };
  const cover = coverage(image.matrix, view);
  if (cover < BW_MIN_COVERAGE) return { scan: false, reason: 'small-image' };
  const hides = cover >= BW_HIDING_COVERAGE;
  if (textAfter || (textBefore && !hides))
    return { scan: false, reason: 'text' };
  if (drawingAfter || (drawingBefore && !hides)) {
    return { scan: false, reason: 'drawing' };
  }
  return {
    scan: true,
    objId: image.objId,
    matrix: image.matrix,
    coverage: cover,
  };
}
