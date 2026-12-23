import { describe, expect, it } from "vitest";
import { runPipeline } from "../../testing/runPipeline";
import { defaultScene } from "../../testing/syntheticScene";

// Sideways in portrait the disc fills over half the picture's width at
// 50 cm and is mostly cut off at the edges, so swings are often missed —
// but a speed that is reported must be right.
describe("disc waved sideways", () => {
  const peak = 2 * Math.PI * 1.4 * 0.1;
  for (const seed of [50, 51, 52, 53, 54, 55]) {
    it(`never reports a wrong speed in room ${seed}`, () => {
      const scene = defaultScene({
        room: true,
        shakePx: 6,
        armWidthM: 0.07,
        start: { x: 0.02, y: 0, z: 0.5 },
        velocity: { x: 0, y: 0, z: 0 },
        wave: { amplitudeM: 0.1, hz: 1.4, axis: "x" },
        exposureS: 0.008,
        spinRps: 0,
        markerLuma: null,
        noise: 3,
        seed,
      });
      const { outcomes } = runPipeline(scene, 30, 90, 0);
      for (const o of outcomes) {
        if (!o.ok) continue;
        expect(o.speedMps).toBeGreaterThan(peak * 0.5);
        expect(o.speedMps).toBeLessThan(peak * 1.2);
      }
    });
  }
});
