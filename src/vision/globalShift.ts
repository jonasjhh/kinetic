// Estimates how far the whole picture moved between two frames — camera
// shake when the phone is held in a hand. The frame is split into a grid
// of blocks; each textured block finds its best match (lowest sum of
// absolute differences) and the median of the block shifts is taken, so a
// moving disc covering some blocks doesn't drag the estimate.
//
// Convention: curr(x, y) ≈ prev(x − dx, y − dy).

export interface Shift {
  dx: number;
  dy: number;
}

export interface ShiftOptions {
  maxShift: number; // search radius around `guess`, px
  guess?: Shift;
  step?: number; // pixel subsampling inside a block
  gridX?: number;
  gridY?: number;
  minStd?: number; // blocks flatter than this carry no information
  // Leaves out blocks showing a moving object rather than the scene.
  // (x, y) is the block's top-left corner in `curr`.
  skipBlock?: (x: number, y: number, size: number) => boolean;
}

const MIN_AGREEING_BLOCKS = 3;
// When the camera moves, *everything* moves. So most of the picture has to
// agree, blocks too flat to tell included, and on all four sides of it.
// A few agreeing blocks in one region are an object moving, not the camera;
// and with nothing but a flat backdrop, there is no shake worth correcting.
const MIN_AGREEING_SHARE = 0.6;
// Once the moving object is known and left out, less will do.
const MIN_AGREEING_SHARE_MASKED = 0.4;

export function estimateShift(
  prev: Uint8Array,
  curr: Uint8Array,
  width: number,
  height: number,
  options: ShiftOptions,
): Shift | null {
  const { maxShift } = options;
  const guess = options.guess ?? { dx: 0, dy: 0 };
  const step = options.step ?? 1;
  const gridX = options.gridX ?? 4;
  const gridY = options.gridY ?? 6;
  const minStd = options.minStd ?? 4;

  const reachX = maxShift + Math.abs(guess.dx);
  const reachY = maxShift + Math.abs(guess.dy);
  const usableW = width - 2 * reachX;
  const usableH = height - 2 * reachY;
  if (usableW <= gridX * 4 || usableH <= gridY * 4) return null;
  const block = Math.floor(Math.min(usableW / gridX, usableH / gridY) * 0.8);
  if (block < 4) return null;

  const shiftsX: number[] = [];
  const shiftsY: number[] = [];
  const cells: { gx: number; gy: number }[] = [];
  let considered = 0;
  let skipped = 0;
  for (let gy = 0; gy < gridY; gy++) {
    for (let gx = 0; gx < gridX; gx++) {
      const bx = Math.round(
        reachX + ((gx + 0.5) * usableW) / gridX - block / 2,
      );
      const by = Math.round(
        reachY + ((gy + 0.5) * usableH) / gridY - block / 2,
      );

      if (options.skipBlock?.(bx, by, block)) {
        skipped++;
        continue;
      }
      considered++;

      // Skip flat blocks (plain sky, a blank wall): any shift fits them.
      let sum = 0;
      let sumSq = 0;
      let n = 0;
      for (let y = by; y < by + block; y += step) {
        for (let x = bx; x < bx + block; x += step) {
          const v = curr[y * width + x];
          sum += v;
          sumSq += v * v;
          n++;
        }
      }
      const mean = sum / n;
      if (Math.sqrt(Math.max(0, sumSq / n - mean * mean)) < minStd) continue;

      let best = Infinity;
      let bestDx = 0;
      let bestDy = 0;
      for (let dy = guess.dy - maxShift; dy <= guess.dy + maxShift; dy++) {
        for (let dx = guess.dx - maxShift; dx <= guess.dx + maxShift; dx++) {
          let sad = 0;
          for (let y = by; y < by + block && sad < best; y += step) {
            const rc = y * width;
            const rp = (y - dy) * width - dx;
            for (let x = bx; x < bx + block; x += step) {
              const d = curr[rc + x] - prev[rp + x];
              sad += d < 0 ? -d : d;
            }
          }
          if (sad < best) {
            best = sad;
            bestDx = dx;
            bestDy = dy;
          }
        }
      }
      shiftsX.push(bestDx);
      shiftsY.push(bestDy);
      cells.push({ gx, gy });
    }
  }
  const minAgreeing = Math.max(
    MIN_AGREEING_BLOCKS,
    (skipped ? MIN_AGREEING_SHARE_MASKED : MIN_AGREEING_SHARE) * considered,
  );
  if (shiftsX.length < minAgreeing) return null;

  const dx = medianInt(shiftsX);
  const dy = medianInt(shiftsY);
  const agreeing = cells.filter(
    (_, i) => Math.abs(shiftsX[i] - dx) <= 1 && Math.abs(shiftsY[i] - dy) <= 1,
  );
  const allSides =
    skipped > 0 ||
    (agreeing.some((c) => c.gx === 0) &&
      agreeing.some((c) => c.gx === gridX - 1) &&
      agreeing.some((c) => c.gy === 0) &&
      agreeing.some((c) => c.gy === gridY - 1));
  return agreeing.length >= minAgreeing && allSides ? { dx, dy } : null;
}

function medianInt(values: number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[sorted.length >> 1];
}

/** Box-halves an image (for a coarse search before a fine one). */
export function halve(
  src: Uint8Array,
  width: number,
  height: number,
  dst: Uint8Array,
): void {
  const w = width >> 1;
  const h = height >> 1;
  for (let y = 0; y < h; y++) {
    const r0 = 2 * y * width;
    const r1 = r0 + width;
    for (let x = 0; x < w; x++) {
      const i = 2 * x;
      dst[y * w + x] =
        (src[r0 + i] + src[r0 + i + 1] + src[r1 + i] + src[r1 + i + 1] + 2) >>
        2;
    }
  }
}

const PYRAMID_GRID = { gridX: 3, gridY: 4 };
const MAX_OBJECT_SHARE = 0.1;

/**
 * Coarse-to-fine: search on half-resolution copies, then refine by ±1 at
 * full resolution. `halfPrev`/`halfCurr` are caller-owned scratch buffers.
 *
 * Blocks covered by `objects` (a mask of pixels known to belong to something
 * in front of the scene) are left out; if the rest can't settle it, the
 * whole picture is tried.
 */
export function estimateShiftPyramid(
  prev: Uint8Array,
  curr: Uint8Array,
  width: number,
  height: number,
  maxShift: number,
  halfPrev: Uint8Array,
  halfCurr: Uint8Array,
  objects?: Uint8Array,
): Shift | null {
  halve(prev, width, height, halfPrev);
  halve(curr, width, height, halfCurr);
  const search = (mask?: Uint8Array): Shift | null => {
    const skipAt = (scale: number) =>
      mask &&
      ((x: number, y: number, size: number) =>
        coveredShare(mask, width, x * scale, y * scale, size * scale) >
        MAX_OBJECT_SHARE);
    const coarse = estimateShift(halfPrev, halfCurr, width >> 1, height >> 1, {
      ...PYRAMID_GRID,
      maxShift: Math.ceil(maxShift / 2),
      skipBlock: skipAt(2),
    });
    if (!coarse) return null;
    return estimateShift(prev, curr, width, height, {
      ...PYRAMID_GRID,
      maxShift: 1,
      guess: { dx: coarse.dx * 2, dy: coarse.dy * 2 },
      step: 2,
      skipBlock: skipAt(1),
    });
  };
  return search(objects) ?? (objects ? search() : null);
}

function coveredShare(
  mask: Uint8Array,
  width: number,
  x0: number,
  y0: number,
  size: number,
): number {
  let covered = 0;
  let n = 0;
  for (let y = y0; y < y0 + size; y += 2) {
    for (let x = x0; x < x0 + size; x += 2) {
      covered += mask[y * width + x];
      n++;
    }
  }
  return covered / n;
}
