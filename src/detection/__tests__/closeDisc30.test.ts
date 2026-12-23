import { describe, expect, it } from "vitest";
import { itFindsTheDisc, PEAK_MPS, wave } from "../../testing/closeDisc";
import { runPipeline } from "../../testing/runPipeline";

describe("disc waved close to the phone, 30 fps", () => {
  itFindsTheDisc(30);

  it("is measured on every swing under a plain ceiling", () => {
    const { outcomes } = runPipeline(wave({ plainLuma: 170 }), 60, 150, 0);
    const speeds = outcomes.flatMap((o) => (o.ok ? [o.speedMps] : []));
    expect(speeds.length).toBeGreaterThanOrEqual(3);
    for (const v of speeds) {
      expect(v).toBeGreaterThan(0.7 * PEAK_MPS);
      expect(v).toBeLessThan(1.05 * PEAK_MPS);
    }
  });
});
