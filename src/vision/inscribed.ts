// The largest circle that fits inside a region. A disc held in a hand
// shows up as one blob — disc plus fingers, hand, arm — but the disc is
// by far the widest part, so the inscribed circle finds it, unaffected by
// what is attached. The same holds for a motion-blurred disc (a "stadium"
// shape): its inscribed circle has the disc's true diameter.

export interface Circle {
  cx: number;
  cy: number;
  r: number;
}

/**
 * Chamfer (3-4) distance transform of a local mask (1 = inside), then the
 * peak. Pixels outside the mask, and outside the w×h box, count as
 * boundary. Returns local coordinates.
 */
export function inscribedCircle(
  inside: Uint8Array,
  w: number,
  h: number,
): Circle | null {
  const dist = new Int32Array(w * h);
  const BIG = 1 << 28;
  for (let i = 0; i < w * h; i++) dist[i] = inside[i] ? BIG : 0;

  const at = (x: number, y: number) =>
    x < 0 || y < 0 || x >= w || y >= h ? 0 : dist[y * w + x];

  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const i = y * w + x;
      if (!dist[i]) continue;
      dist[i] = Math.min(
        dist[i],
        at(x - 1, y) + 3,
        at(x, y - 1) + 3,
        at(x - 1, y - 1) + 4,
        at(x + 1, y - 1) + 4,
      );
    }
  }
  let max = 0;
  for (let y = h - 1; y >= 0; y--) {
    for (let x = w - 1; x >= 0; x--) {
      const i = y * w + x;
      if (!dist[i]) continue;
      dist[i] = Math.min(
        dist[i],
        at(x + 1, y) + 3,
        at(x, y + 1) + 3,
        at(x + 1, y + 1) + 4,
        at(x - 1, y + 1) + 4,
      );
      if (dist[i] > max) max = dist[i];
    }
  }
  if (max === 0) return null;

  // Centre: centroid of the ridge near the peak — stable, and for a
  // blurred disc the middle of its smeared ridge.
  let sx = 0;
  let sy = 0;
  let n = 0;
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      if (dist[y * w + x] >= max - 1) {
        sx += x;
        sy += y;
        n++;
      }
    }
  }
  return { cx: sx / n, cy: sy / n, r: max / 3 + 0.5 };
}

/**
 * Exact radius for a known centre: the distance to the nearest boundary
 * pixel of the region (an inside pixel with an outside 4-neighbour),
 * ignoring boundary pixels on the image edge when `edge` is given.
 */
export function distanceToBoundary(
  inside: Uint8Array,
  w: number,
  h: number,
  cx: number,
  cy: number,
  isImageEdge?: (lx: number, ly: number) => boolean,
): number {
  let best = Infinity;
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const i = y * w + x;
      if (!inside[i]) continue;
      const boundary =
        x === 0 ||
        y === 0 ||
        x === w - 1 ||
        y === h - 1 ||
        !inside[i - 1] ||
        !inside[i + 1] ||
        !inside[i - w] ||
        !inside[i + w];
      if (!boundary || isImageEdge?.(x, y)) continue;
      const d = Math.hypot(x - cx, y - cy);
      if (d < best) best = d;
    }
  }
  // Boundary pixel centres sit half a pixel inside the true edge.
  return best + 0.5;
}

/**
 * Local mask of one 8-connected blob inside its bounding box (+1 margin),
 * with enclosed holes filled.
 */
export function blobMask(
  mask: Uint8Array,
  width: number,
  height: number,
  start: number,
  box: { minX: number; maxX: number; minY: number; maxY: number },
): { inside: Uint8Array; x0: number; y0: number; w: number; h: number } {
  const x0 = box.minX - 1;
  const y0 = box.minY - 1;
  const w = box.maxX - box.minX + 3;
  const h = box.maxY - box.minY + 3;
  const inside = new Uint8Array(w * h);
  const stack = [start];
  inside[(Math.floor(start / width) - y0) * w + (start % width) - x0] = 1;
  while (stack.length) {
    const idx = stack.pop()!;
    const x = idx % width;
    const y = (idx - x) / width;
    for (let ny = y - 1; ny <= y + 1; ny++) {
      if (ny < box.minY || ny > box.maxY || ny < 0 || ny >= height) continue;
      for (let nx = x - 1; nx <= x + 1; nx++) {
        if (nx < box.minX || nx > box.maxX || nx < 0 || nx >= width) continue;
        const local = (ny - y0) * w + (nx - x0);
        if (inside[local] || !mask[ny * width + nx]) continue;
        inside[local] = 1;
        stack.push(ny * width + nx);
      }
    }
  }
  fillHoles(inside, w, h);
  return { inside, x0, y0, w, h };
}

/**
 * Marks enclosed holes as inside: everything not reachable from the box
 * edge without crossing the region. A light marker strip on the disc can
 * match the background and leave holes, which would otherwise shrink the
 * inscribed circle.
 */
export function fillHoles(inside: Uint8Array, w: number, h: number): void {
  const outside = new Uint8Array(w * h);
  const stack: number[] = [];
  const push = (i: number) => {
    if (!inside[i] && !outside[i]) {
      outside[i] = 1;
      stack.push(i);
    }
  };
  for (let x = 0; x < w; x++) {
    push(x);
    push((h - 1) * w + x);
  }
  for (let y = 0; y < h; y++) {
    push(y * w);
    push(y * w + w - 1);
  }
  while (stack.length) {
    const i = stack.pop()!;
    const x = i % w;
    if (x > 0) push(i - 1);
    if (x < w - 1) push(i + 1);
    if (i >= w) push(i - w);
    if (i < (h - 1) * w) push(i + w);
  }
  for (let i = 0; i < w * h; i++) if (!outside[i]) inside[i] = 1;
}
