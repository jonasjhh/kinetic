import { describe, expect, it } from "vitest";
import { defaultScene, SceneRenderer } from "../../testing/syntheticScene";
import { estimateShift, estimateShiftPyramid } from "../globalShift";
import { blobMask, distanceToBoundary, inscribedCircle } from "../inscribed";

describe("estimateShift", () => {
  it("recovers camera shake on a cluttered background", () => {
    const scene = defaultScene({
      room: true,
      shakePx: 9,
      start: { x: 50, y: 50, z: 2 },
      noise: 3,
    });
    const r = new SceneRenderer(scene);
    const w = scene.width;
    const h = scene.height;
    const half = () => new Uint8Array((w >> 1) * (h >> 1));
    const [hp, hc] = [half(), half()];
    for (const [t0, t1] of [
      [0, 0.033],
      [0.2, 0.233],
      [0.5, 0.517],
    ]) {
      const s0 = r.shake(t0);
      const s1 = r.shake(t1);
      const est = estimateShiftPyramid(
        r.render(t0),
        r.render(t1),
        w,
        h,
        16,
        hp,
        hc,
      )!;
      expect(Math.abs(est.dx - (s1.x - s0.x))).toBeLessThanOrEqual(1);
      expect(Math.abs(est.dy - (s1.y - s0.y))).toBeLessThanOrEqual(1);
    }
  });

  it("gives up on a featureless picture instead of guessing", () => {
    const flat = new Uint8Array(200 * 300).fill(128);
    expect(estimateShift(flat, flat, 200, 300, { maxShift: 4 })).toBeNull();
  });
});

describe("inscribedCircle", () => {
  it("finds the disc in a disc-plus-arm blob", () => {
    const W = 200;
    const H = 300;
    const mask = new Uint8Array(W * H);
    const cx = 90;
    const cy = 100;
    const R = 40;
    for (let y = 0; y < H; y++) {
      for (let x = 0; x < W; x++) {
        const inDisc = Math.hypot(x - cx, y - cy) <= R;
        const inArm = y >= cy && y < H && Math.abs(x - cx) <= 12;
        if (inDisc || inArm) mask[y * W + x] = 1;
      }
    }
    let minX = W,
      maxX = 0,
      minY = H,
      maxY = 0;
    for (let i = 0; i < mask.length; i++) {
      if (!mask[i]) continue;
      const x = i % W;
      const y = (i - x) / W;
      minX = Math.min(minX, x);
      maxX = Math.max(maxX, x);
      minY = Math.min(minY, y);
      maxY = Math.max(maxY, y);
    }
    const region = blobMask(mask, W, H, cy * W + cx, {
      minX,
      maxX,
      minY,
      maxY,
    });
    const c = inscribedCircle(region.inside, region.w, region.h)!;
    expect(c.cx + region.x0).toBeCloseTo(cx, 0);
    expect(Math.abs(c.cy + region.y0 - cy)).toBeLessThan(3);
    const r = distanceToBoundary(region.inside, region.w, region.h, c.cx, c.cy);
    expect(Math.abs(r - R)).toBeLessThan(1.5);
  });
});
