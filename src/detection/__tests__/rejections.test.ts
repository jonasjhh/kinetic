import { describe, expect, it } from "vitest";
import { PassTracker, trackerConfigFor, type Rejection } from "../passTracker";
import type { Candidate } from "../types";

const blob = (x: number, y: number): Candidate => ({
  x,
  y,
  major: 12,
  minor: 12,
  count: 110,
  contrast: -80,
  border: false,
});

// Feeds one candidate per frame along the given positions, then empty
// frames until the track finishes, and returns what the tracker reported.
function run(positions: [number, number][]) {
  const tracker = new PassTracker(trackerConfigFor(0.211), 180, 320);
  const rejections: Rejection[] = [];
  tracker.onRejected = (points, r) => {
    if (points.length >= 2) rejections.push(r);
  };
  let accepted = 0;
  const frames = [...positions.map(([x, y]) => [blob(x, y)]), [], [], []];
  frames.forEach((candidates, i) => {
    accepted += tracker.update(i, i / 60, candidates).length;
  });
  return { accepted, rejections };
}

describe("tracker rejection reasons", () => {
  it("accepts a disc crossing the whole view", () => {
    // 26 px/frame for a 12 px disc at 60 fps ≈ 27 m/s.
    const ys = Array.from({ length: 12 }, (_, i) => 8 + 26 * i);
    const { accepted, rejections } = run(ys.map((y) => [90, y]));
    expect(accepted).toBe(1);
    expect(rejections).toHaveLength(0);
  });

  it("says when a track starts in the middle of the image", () => {
    // Three detections starting mid-image: too few for a track that
    // doesn't cross the view (a waved disc needs four).
    const ys = [140, 170, 200];
    const { accepted, rejections } = run(ys.map((y) => [90, y]));
    expect(accepted).toBe(0);
    expect(rejections.map((r) => r.code)).toContain("appeared-mid");
  });

  it("says when a track has too few detections", () => {
    const { rejections } = run([
      [90, 100],
      [90, 140],
    ]);
    expect(rejections.map((r) => r.code)).toEqual(["too-few"]);
  });
});
