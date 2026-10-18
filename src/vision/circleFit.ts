import type { Circle } from "./inscribed";

// Robust circle fit to outline points (RANSAC): repeatedly take three
// points, form the circle through them, and count how many outline points
// lie on it. The disc's rim dominates; outline points that belong to an
// attached hand or arm, or that run along gaps where the disc blends into
// a similar-looking background, simply don't vote. The winner is refined
// with a least-squares fit to its inliers.

export interface CircleFit extends Circle {
  inliers: number;
  coverage: number; // share of the circle's angle covered by inliers, 0..1
}

const ANGLE_BINS = 36;
const MAX_VOTERS = 200;

export function ransacCircle(
  xs: number[],
  ys: number[],
  options: {
    minR: number;
    maxR: number;
    tolerance?: number;
    iterations?: number;
    seed?: number;
  },
): CircleFit | null {
  if (xs.length < 8) return null;
  // Scoring every candidate circle against every outline point is the
  // cost; a few hundred evenly spread points are plenty to vote.
  if (xs.length > MAX_VOTERS) {
    const step = xs.length / MAX_VOTERS;
    const sx: number[] = [];
    const sy: number[] = [];
    for (let i = 0; i < MAX_VOTERS; i++) {
      sx.push(xs[Math.floor(i * step)]);
      sy.push(ys[Math.floor(i * step)]);
    }
    xs = sx;
    ys = sy;
  }
  const n = xs.length;
  const tol = options.tolerance ?? 1.5;
  const iterations = options.iterations ?? 120;
  let state = (options.seed ?? 12345) >>> 0;
  const rand = () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return state / 4294967296;
  };

  let best: Circle | null = null;
  let bestCount = 0;
  for (let it = 0; it < iterations; it++) {
    const a = Math.floor(rand() * n);
    const b = Math.floor(rand() * n);
    const c = Math.floor(rand() * n);
    if (a === b || b === c || a === c) continue;
    const circle = circleThrough(xs[a], ys[a], xs[b], ys[b], xs[c], ys[c]);
    if (!circle || circle.r < options.minR || circle.r > options.maxR) continue;
    let count = 0;
    for (let i = 0; i < n; i++) {
      if (
        Math.abs(Math.hypot(xs[i] - circle.cx, ys[i] - circle.cy) - circle.r) <=
        tol
      )
        count++;
    }
    if (count > bestCount) {
      bestCount = count;
      best = circle;
    }
  }
  if (!best) return null;

  const ix: number[] = [];
  const iy: number[] = [];
  for (let i = 0; i < n; i++) {
    if (
      Math.abs(Math.hypot(xs[i] - best.cx, ys[i] - best.cy) - best.r) <= tol
    ) {
      ix.push(xs[i]);
      iy.push(ys[i]);
    }
  }
  const refined = leastSquaresCircle(ix, iy) ?? best;
  const bins = new Uint8Array(ANGLE_BINS);
  for (let i = 0; i < ix.length; i++) {
    const a = Math.atan2(iy[i] - refined.cy, ix[i] - refined.cx);
    bins[
      Math.min(
        ANGLE_BINS - 1,
        Math.floor(((a + Math.PI) / (2 * Math.PI)) * ANGLE_BINS),
      )
    ] = 1;
  }
  let covered = 0;
  for (let i = 0; i < ANGLE_BINS; i++) covered += bins[i];
  return { ...refined, inliers: ix.length, coverage: covered / ANGLE_BINS };
}

function circleThrough(
  x1: number,
  y1: number,
  x2: number,
  y2: number,
  x3: number,
  y3: number,
): Circle | null {
  const d = 2 * (x1 * (y2 - y3) + x2 * (y3 - y1) + x3 * (y1 - y2));
  if (Math.abs(d) < 1e-6) return null;
  const s1 = x1 * x1 + y1 * y1;
  const s2 = x2 * x2 + y2 * y2;
  const s3 = x3 * x3 + y3 * y3;
  const cx = (s1 * (y2 - y3) + s2 * (y3 - y1) + s3 * (y1 - y2)) / d;
  const cy = (s1 * (x3 - x2) + s2 * (x1 - x3) + s3 * (x2 - x1)) / d;
  return { cx, cy, r: Math.hypot(x1 - cx, y1 - cy) };
}

// Kåsa fit: minimise Σ (x² + y² + A·x + B·y + C)².
function leastSquaresCircle(xs: number[], ys: number[]): Circle | null {
  if (xs.length < 3) return null;
  let sx = 0,
    sy = 0,
    sxx = 0,
    syy = 0,
    sxy = 0,
    sz = 0,
    sxz = 0,
    syz = 0;
  const n = xs.length;
  for (let i = 0; i < n; i++) {
    const x = xs[i];
    const y = ys[i];
    const z = x * x + y * y;
    sx += x;
    sy += y;
    sxx += x * x;
    syy += y * y;
    sxy += x * y;
    sz += z;
    sxz += x * z;
    syz += y * z;
  }
  // [sxx sxy sx; sxy syy sy; sx sy n] · [A B C] = −[sxz syz sz]
  const m = [
    [sxx, sxy, sx, -sxz],
    [sxy, syy, sy, -syz],
    [sx, sy, n, -sz],
  ];
  for (let col = 0; col < 3; col++) {
    let p = col;
    for (let r = col + 1; r < 3; r++)
      if (Math.abs(m[r][col]) > Math.abs(m[p][col])) p = r;
    if (Math.abs(m[p][col]) < 1e-9) return null;
    [m[col], m[p]] = [m[p], m[col]];
    for (let r = 0; r < 3; r++) {
      if (r === col) continue;
      const f = m[r][col] / m[col][col];
      for (let k = col; k < 4; k++) m[r][k] -= f * m[col][k];
    }
  }
  const A = m[0][3] / m[0][0];
  const B = m[1][3] / m[1][1];
  const C = m[2][3] / m[2][2];
  const cx = -A / 2;
  const cy = -B / 2;
  const rr = cx * cx + cy * cy - C;
  return rr > 0 ? { cx, cy, r: Math.sqrt(rr) } : null;
}

/** Outline pixels of a local mask, skipping those on the image edge. */
export function outlinePoints(
  inside: Uint8Array,
  w: number,
  h: number,
  x0: number,
  y0: number,
  imageWidth: number,
  imageHeight: number,
): { xs: number[]; ys: number[] } {
  const xs: number[] = [];
  const ys: number[] = [];
  for (let y = 1; y < h - 1; y++) {
    for (let x = 1; x < w - 1; x++) {
      const i = y * w + x;
      if (!inside[i]) continue;
      if (inside[i - 1] && inside[i + 1] && inside[i - w] && inside[i + w])
        continue;
      const gx = x + x0;
      const gy = y + y0;
      if (gx <= 0 || gy <= 0 || gx >= imageWidth - 1 || gy >= imageHeight - 1)
        continue;
      xs.push(gx);
      ys.push(gy);
    }
  }
  return { xs, ys };
}
