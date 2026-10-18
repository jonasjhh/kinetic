import { describe, expect, it } from "vitest";
import { runPipeline } from "../../testing/runPipeline";
import { defaultScene, type SceneConfig } from "../../testing/syntheticScene";

// Holding the phone and waving a disc ~50 cm in front of it: the camera
// shakes, the background is a cluttered room, a hand/arm is attached to
// the disc, and the disc swings back and forth, turning inside the
// picture. Peak speed 2π·hz·amplitude ≈ 1.9 m/s.
const AMPLITUDE_M = 0.22;
const HZ = 1.4;
const PEAK_MPS = 2 * Math.PI * HZ * AMPLITUDE_M;

function wave(overrides: Partial<SceneConfig> = {}): SceneConfig {
  return defaultScene({
    room: true,
    shakePx: 6,
    armWidthM: 0.07,
    start: { x: 0.02, y: 0, z: 0.5 },
    velocity: { x: 0, y: 0, z: 0 },
    wave: { amplitudeM: AMPLITUDE_M, hz: HZ },
    exposureS: 0.008,
    spinRps: 0,
    markerLuma: null,
    noise: 3,
    seed: 31,
    ...overrides,
  });
}

describe("hand-held phone, disc waved in front of it", () => {
  it("measures the wave", () => {
    const { outcomes } = runPipeline(wave(), 30, 90, 0);
    const ok = outcomes.filter((o) => o.ok);
    expect(ok.length).toBeGreaterThanOrEqual(1);
    // Each swing is fitted with one straight-line speed: between the
    // average (2/π of the peak) and the peak of the swing.
    for (const o of ok) {
      if (!o.ok) continue;
      expect(o.speedMps).toBeGreaterThan(PEAK_MPS * 0.55);
      expect(o.speedMps).toBeLessThan(PEAK_MPS * 1.1);
    }
  });

  it("measures a wave at 60 fps", () => {
    const { outcomes } = runPipeline(wave({ seed: 32 }), 60, 150, 0);
    const ok = outcomes.filter((o) => o.ok);
    expect(ok.length).toBeGreaterThanOrEqual(1);
  });

  it("reports nothing while the shaking phone sees no disc", () => {
    const scene = wave({ start: { x: 50, y: 50, z: 0.5 }, armWidthM: null });
    const { passes, outcomes } = runPipeline(scene, 30, 150, 0);
    expect(outcomes.filter((o) => o.ok)).toHaveLength(0);
    expect(passes).toHaveLength(0);
  });

  // Variations, so this doesn't hinge on one scene.
  const variants: [string, Partial<SceneConfig>, number][] = [
    ["another room and shake", { seed: 41 }, PEAK_MPS],
    [
      "slow wave (~1.2 m/s peak)",
      { wave: { amplitudeM: 0.2, hz: 1, axis: "y" }, seed: 43 },
      2 * Math.PI * 0.2,
    ],
    [
      "disc at 40 cm",
      {
        start: { x: 0.02, y: 0, z: 0.4 },
        wave: { amplitudeM: 0.16, hz: 1.5 },
        seed: 44,
      },
      2 * Math.PI * 1.5 * 0.16,
    ],
    ["no arm visible", { armWidthM: null, seed: 45 }, PEAK_MPS],
    ["outdoors against sky", { room: false, seed: 46 }, PEAK_MPS],
  ];
  for (const [name, overrides, peak] of variants) {
    it(`measures: ${name}`, () => {
      const { outcomes } = runPipeline(wave(overrides), 30, 90, 0);
      const ok = outcomes.filter((o) => o.ok);
      expect(ok.length).toBeGreaterThanOrEqual(1);
      for (const o of ok) {
        if (!o.ok) continue;
        expect(o.speedMps).toBeGreaterThan(peak * 0.55);
        expect(o.speedMps).toBeLessThan(peak * 1.15);
      }
    });
  }

  // Along the phone's long side (the direction the guide asks for) every
  // scene must be measured.
  for (const seed of [50, 51, 52]) {
    it(`measures an up-and-down wave in room ${seed}`, () => {
      const { outcomes } = runPipeline(wave({ seed }), 30, 90, 0);
      const ok = outcomes.filter((o) => o.ok);
      expect(ok.length).toBeGreaterThanOrEqual(2);
    });
  }

  // Sideways in portrait the disc fills over half the picture's width at
  // 50 cm and is mostly cut off at the edges, so swings are often missed —
  // but a speed that is reported must be right.
  it("never reports a wrong speed for sideways waves", () => {
    const peak = 2 * Math.PI * 1.4 * 0.1;
    for (const seed of [50, 51, 52, 53, 54, 55]) {
      const { outcomes } = runPipeline(
        wave({ wave: { amplitudeM: 0.1, hz: 1.4, axis: "x" }, seed }),
        30,
        90,
        0,
      );
      for (const o of outcomes) {
        if (!o.ok) continue;
        expect(o.speedMps).toBeGreaterThan(peak * 0.5);
        expect(o.speedMps).toBeLessThan(peak * 1.2);
      }
    }
  });
});
