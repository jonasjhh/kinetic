import { describe, expect, it } from "vitest";
import { MotionDetector } from "../../detection/motionDetector";
import { PassTracker, trackerConfigFor } from "../../detection/passTracker";
import { runPipeline } from "../../testing/runPipeline";
import { defaultScene, SceneRenderer } from "../../testing/syntheticScene";
import { boxDownsample } from "../../vision/image";
import type { PassOutcome } from "../types";

function expectResult(outcome: PassOutcome | undefined) {
  expect(outcome).toBeDefined();
  if (!outcome || !outcome.ok) {
    throw new Error(
      `analysis failed: ${outcome && !outcome.ok ? outcome.reason : "none"}`,
    );
  }
  return outcome;
}

describe("full pipeline on synthetic throws", () => {
  it("measures a 25 m/s, 1080 rpm pass at 60 fps", () => {
    const scene = defaultScene();
    const { passes, outcomes } = runPipeline(scene, 60, 45, 0.4);
    expect(passes).toHaveLength(1);
    const result = expectResult(outcomes[0]);
    const trueSpeed = Math.hypot(
      scene.velocity.x,
      scene.velocity.y,
      scene.velocity.z,
    );
    expect(result.speedMps / trueSpeed).toBeGreaterThan(0.97);
    expect(result.speedMps / trueSpeed).toBeLessThan(1.03);
    expect(result.heightM).toBeGreaterThan(1.8);
    expect(result.heightM).toBeLessThan(2.3);
    expect(result.spin).not.toBeNull();
    expect(result.spin!.rpm).toBeGreaterThan(1080 * 0.97);
    expect(result.spin!.rpm).toBeLessThan(1080 * 1.03);
    expect(result.spin!.directionFromAbove).toBe("cw");
  });

  it("records a per-frame trace for debug mode", () => {
    const scene = defaultScene({ seed: 4 });
    const { payloads, outcomes, traces } = runPipeline(scene, 60, 45, 0.4, {
      trace: true,
    });
    expect(payloads).toHaveLength(1);
    expectResult(outcomes[0]);
    const frames = traces[0].frames;
    expect(frames).toHaveLength(payloads[0].frames.length);
    const used = frames.filter((f) => f.usedForSpeed);
    expect(used.length).toBeGreaterThanOrEqual(3);
    expect(used.every((f) => f.onPath && f.measurement)).toBe(true);
    expect(frames.some((f) => f.marker && f.marker.score >= 4)).toBe(true);
  });

  it("measures a disc moved slowly by hand close to the camera", () => {
    // ~3 m/s, 0.8 m above the lens: the disc is ~120 px across here.
    const scene = defaultScene({
      start: { x: 0.05, y: 0.7, z: 0.8 },
      velocity: { x: 0, y: -3, z: 0 },
      spinRps: -2,
      markerLuma: null,
      seed: 21,
    });
    const { passes, outcomes } = runPipeline(scene, 30, 60, 0.6);
    expect(passes).toHaveLength(1);
    const result = expectResult(outcomes[0]);
    expect(result.speedMps / 3).toBeGreaterThan(0.95);
    expect(result.speedMps / 3).toBeLessThan(1.05);
  });

  it("handles 30 fps with 4 ms motion blur", () => {
    const scene = defaultScene({
      exposureS: 0.004,
      velocity: { x: 0.5, y: -30, z: 0 },
      spinRps: -14,
      seed: 7,
    });
    const { passes, outcomes } = runPipeline(scene, 30, 25, 0.5);
    expect(passes).toHaveLength(1);
    const result = expectResult(outcomes[0]);
    const trueSpeed = Math.hypot(scene.velocity.x, scene.velocity.y);
    expect(result.speedMps / trueSpeed).toBeGreaterThan(0.96);
    expect(result.speedMps / trueSpeed).toBeLessThan(1.04);
  });

  it("measures speed without a marker and says spin is unavailable", () => {
    const scene = defaultScene({ markerLuma: null, seed: 3 });
    const { outcomes } = runPipeline(scene, 60, 45, 0.4);
    const result = expectResult(outcomes[0]);
    expect(result.spin).toBeNull();
    expect(result.spinNote).toMatch(/marker/);
  });

  it("finds the disc while a big object (the thrower) moves in view", () => {
    const scene = defaultScene({
      seed: 11,
      // Bigger than the disc and moving the whole time, like an arm and
      // body at the edge of the frame.
      distractor: { u: 250, v: 380, w: 90, h: 200, vu: -60, vv: 40 },
    });
    const { passes, outcomes } = runPipeline(scene, 60, 45, 0.4);
    expect(passes).toHaveLength(1);
    const result = expectResult(outcomes[0]);
    const trueSpeed = Math.hypot(
      scene.velocity.x,
      scene.velocity.y,
      scene.velocity.z,
    );
    expect(result.speedMps / trueSpeed).toBeGreaterThan(0.95);
    expect(result.speedMps / trueSpeed).toBeLessThan(1.05);
  });

  it("measures a disc thrown with hyzer", () => {
    const scene = defaultScene({
      tiltDeg: 30,
      velocity: { x: 1, y: -21, z: 1 },
    });
    const result = runPipeline(scene, 60, 45, 0.4).outcomes[0];
    expect(result?.ok).toBe(true);
    if (!result?.ok) return;
    // Without correcting for the tilt this reads 14% too fast.
    expect(Math.abs(result.speedMps / Math.hypot(1, 21, 1) - 1)).toBeLessThan(
      0.04,
    );
  });

  it("ignores a large object drifting slowly through view", () => {
    // Somebody leaning over the phone. (Not a big circle: one drifting
    // slowly looks exactly like a disc waved slowly, closer by.)
    const scene = defaultScene({
      start: { x: 50, y: 50, z: 2 },
      markerLuma: null,
      distractor: { u: 90, v: 500, w: 150, h: 420, vu: 0, vv: -300 },
    });
    // Tracker still assumes a real disc size (0.211 m).
    const renderer = new SceneRenderer(scene);
    const detW = 180;
    const detH = 320;
    const det = new Uint8Array(detW * detH);
    const detector = new MotionDetector(detW, detH);
    const tracker = new PassTracker(trackerConfigFor(0.211), detW, detH);
    let passes = 0;
    for (let i = 0; i < 90; i++) {
      boxDownsample(renderer.render(i / 60 - 0.3), 360, 2, det, detW, detH);
      const candidates = detector.process(det, i / 60);
      if (detector.warmedUp)
        passes += tracker.update(i, i / 60, candidates).length;
    }
    expect(passes).toBe(0);
  });
});
