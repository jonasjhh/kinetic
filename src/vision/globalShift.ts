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
}

const MIN_AGREEING_BLOCKS = 3;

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
  for (let gy = 0; gy < gridY; gy++) {
    for (let gx = 0; gx < gridX; gx++) {
      const bx = Math.round(
        reachX + ((gx + 0.5) * usableW) / gridX - block / 2,
      );
      const by = Math.round(
        reachY + ((gy + 0.5) * usableH) / gridY - block / 2,
      );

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
    }
  }
  if (shiftsX.length < MIN_AGREEING_BLOCKS) return null;

  const dx = medianInt(shiftsX);
  const dy = medianInt(shiftsY);
  let agreeing = 0;
  for (let i = 0; i < shiftsX.length; i++) {
    if (Math.abs(shiftsX[i] - dx) <= 1 && Math.abs(shiftsY[i] - dy) <= 1)
      agreeing++;
  }
  return agreeing >= MIN_AGREEING_BLOCKS ? { dx, dy } : null;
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

/**
 * Coarse-to-fine: search on half-resolution copies, then refine by ±1 at
 * full resolution. `halfPrev`/`halfCurr` are caller-owned scratch buffers.
 */
export function estimateShiftPyramid(
  prev: Uint8Array,
  curr: Uint8Array,
  width: number,
  height: number,
  maxShift: number,
  halfPrev: Uint8Array,
  halfCurr: Uint8Array,
): Shift | null {
  halve(prev, width, height, halfPrev);
  halve(curr, width, height, halfCurr);
  const coarse = estimateShift(halfPrev, halfCurr, width >> 1, height >> 1, {
    maxShift: Math.ceil(maxShift / 2),
    gridX: 3,
    gridY: 4,
  });
  if (!coarse) return null;
  return estimateShift(prev, curr, width, height, {
    maxShift: 1,
    guess: { dx: coarse.dx * 2, dy: coarse.dy * 2 },
    step: 2,
    gridX: 3,
    gridY: 4,
  });
}
