import { describe, expect, it } from "vitest";
import { runPipeline } from "../../testing/runPipeline";
import {
  defaultScene,
  SceneRenderer,
  type SceneConfig,
} from "../../testing/syntheticScene";
import { boxDownsample } from "../../vision/image";
import { MotionDetector } from "../motionDetector";

// A disc waved ~50 cm above the phone fills half the picture and moves
// little per frame. The detector used to take it for camera shake (nothing
// else under a plain ceiling has any texture), for background, or for
// something standing still.
const AMPLITUDE_M = 0.22;
const HZ = 1;
const PEAK_MPS = 2 * Math.PI * HZ * AMPLITUDE_M;

function wave(overrides: Partial<SceneConfig>): SceneConfig {
  return defaultScene({
    start: { x: 0.02, y: 0, z: 0.5 },
    velocity: { x: 0, y: 0, z: 0 },
    wave: { amplitudeM: AMPLITUDE_M, hz: HZ },
    armWidthM: 0.07,
    spinRps: 0,
    exposureS: 0.008,
    markerLuma: null,
    printContrast: 35,
    discLuma: 80,
    ...overrides,
  });
}

// Share of the frames in the fast part of the swings with the disc found.
function shareFound(scene: SceneConfig, fps: number): number {
  const renderer = new SceneRenderer(scene);
  const [w, h] = [scene.width / 2, scene.height / 2];
  const det = new Uint8Array(w * h);
  const detector = new MotionDetector(w, h);
  const f = scene.focalLengthPx / 2;
  const z = scene.start.z;
  let found = 0;
  let total = 0;
  for (let i = 0; i < 2.5 * fps; i++) {
    const t = i / fps;
    boxDownsample(renderer.render(t), scene.width, 2, det, w, h);
    const candidates = detector.process(det, t);
    if (t < 1 || Math.abs(Math.cos(2 * Math.PI * HZ * t)) < 0.5) continue;
    const x = w / 2 + (f * scene.start.x) / z;
    const y = h / 2 + (f * AMPLITUDE_M * Math.sin(2 * Math.PI * HZ * t)) / z;
    const d = (f * scene.discDiameterM) / z;
    total++;
    if (
      candidates.some(
        (c) =>
          Math.hypot(c.x - x, c.y - y) < 0.2 * d &&
          Math.abs(c.minor / d - 1) < 0.2,
      )
    )
      found++;
  }
  return found / total;
}

const backdrops: [string, Partial<SceneConfig>][] = [
  ["a plain ceiling", { plainLuma: 170 }],
  [
    "a plain ceiling, evenly coloured disc",
    { plainLuma: 170, printContrast: 0 },
  ],
  ["a plain ceiling, shaky hand", { plainLuma: 170, shakePx: 6 }],
  ["open sky", {}],
  ["a cluttered room", { room: true }],
  ["a cluttered room, shaky hand", { room: true, shakePx: 6 }],
];

describe("disc waved close to the phone", () => {
  for (const [name, overrides] of backdrops) {
    for (const fps of [30, 60]) {
      it(`is found against ${name} at ${fps} fps`, () => {
        expect(shareFound(wave(overrides), fps)).toBeGreaterThan(0.85);
      });
    }
  }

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
