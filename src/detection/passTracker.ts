import { fitLine } from "../math/fit";
import { median } from "../vision/image";
import type { Candidate, PassDetection, TrackPoint } from "./types";

export interface TrackerConfig {
  // Plausible disc speeds expressed in disc diameters per second: real
  // speed is v = D · v_px / d_px, so this check needs no camera
  // calibration — only the disc's real diameter.
  minDiametersPerSecond: number;
  maxDiametersPerSecond: number;
  discDiameterM: number;
}

// 0.5 m/s is far below any real throw, but lets a disc waved slowly by
// hand be tracked when testing.
export function trackerConfigFor(
  discDiameterM: number,
  minSpeedMps = 0.5,
  maxSpeedMps = 45,
): TrackerConfig {
  return {
    minDiametersPerSecond: minSpeedMps / discDiameterM,
    maxDiametersPerSecond: maxSpeedMps / discDiameterM,
    discDiameterM,
  };
}

const MAX_MISSES = 1;
// A real pass is seen in several frames; two random blobs a plausible
// distance apart are common in a noisy picture, three in a line are not.
const MIN_POINTS = 3;
// Once a track has a velocity, the next blob must land close to where it
// predicts — loose gates let random blobs extend random tracks.
const GATE_DIAMETERS = 0.6;
const GATE_STEP_FRACTION = 0.15;
// A disc flies across the view, so its track comes from an image edge and
// leaves towards one: extrapolated this many frames beyond its first and
// last detection, the line must reach within one diameter of the edge.
const EDGE_EXTRAPOLATION_FRAMES = 1.5;
// ...and its detections cover a good part of its path across the image
// (the chord through the image along the track). Short chains of random
// blobs, fast or slow, don't.
const MIN_CHORD_FRACTION = 0.4;
// ...across a real stretch of the view, not just clipping a corner.
const MIN_CHORD_DIAMETERS = 6;
// Tracks that start or end inside the picture (a disc waved by hand).
const MIN_POINTS_IN_VIEW = 4;
const MIN_NET_DIAMETERS_IN_VIEW = 0.4;
const MAX_TRACK_POINTS = 40;
// A disc waved by hand is followed right through its turns, so a track also
// ends where the disc turns back; otherwise a whole series of swings would
// be one track, and never a straight one.
const REVERSAL_DIAMETERS = 0.02;
// A swing speeds up and slows down again. Its slow ends (below this share of
// its typical speed) are cut off, leaving the part flown at a steady speed.
const STEADY_SPEED_FRACTION = 0.6;
const SIZE_RATIO_MIN = 0.65;
const SIZE_RATIO_MAX = 1.55;
// A disc looks the same in every frame of its pass: consistently darker
// (or lighter) than the sky by a similar amount. Random blobs flip sign
// and vary in strength.
const CONTRAST_RATIO_MIN = 0.6;
const CONTRAST_RATIO_MAX = 1 / CONTRAST_RATIO_MIN;
// The disc's size barely changes during a pass. The odd frame may still be
// off (a hand in the way, merged with something behind it), so most frames
// have to agree on the size, not all.
const SIZE_TOLERANCE = 0.15;
const MIN_SIZE_AGREEMENT = 0.65;
// Share of a track's frames that may be missing; the very short tracks have
// no slack (see below).
const MAX_GAP_SHARE = 0.2;
const ACCEPT_MAX_RMS_DIAMETERS = 0.25;
// Crossing throws travel far more than this anyway (see the chord rules).
const ACCEPT_MIN_NET_DIAMETERS = 0.4;

interface Track {
  points: TrackPoint[];
  misses: number;
  diameter: number;
  contrast: number;
}

function candidateDiameter(c: Candidate): number {
  // A blob cut off by the image edge has a shrunken minor axis; its
  // longest extent is a better stand-in for the diameter.
  return c.border ? Math.max(c.minor, Math.min(c.major, 2 * c.minor)) : c.minor;
}

function trackDiameter(points: TrackPoint[]): number {
  const full = points.filter((p) => !p.border).map((p) => p.d);
  if (full.length > 0) return median(full);
  return Math.max(...points.map((p) => p.d));
}

// Links per-frame candidates into tracks with a constant-velocity model and
// reports tracks that look like a disc pass. Every candidate is considered
// — not just the biggest blob — so the thrower's body or arm moving
// elsewhere in view can't hide the disc.
export class PassTracker {
  private tracks: Track[] = [];
  private lastEmittedFrame = -1;
  private config: TrackerConfig;
  private readonly width: number;
  private readonly height: number;

  // Called for every finished track that isn't accepted, with the rule it
  // failed. Used by debug mode; continuous mode leaves it unset.
  onRejected: ((points: TrackPoint[], rejection: Rejection) => void) | null =
    null;

  constructor(config: TrackerConfig, width: number, height: number) {
    this.config = config;
    this.width = width;
    this.height = height;
  }

  setConfig(config: TrackerConfig): void {
    this.config = config;
  }

  reset(): void {
    this.tracks = [];
  }

  update(frame: number, t: number, candidates: Candidate[]): PassDetection[] {
    const pairs: { track: number; candidate: number; cost: number }[] = [];

    this.tracks.forEach((track, ti) => {
      const last = track.points[track.points.length - 1];
      const dt = t - last.t;
      if (dt <= 0) return;
      const velocity = trackVelocity(track.points);

      candidates.forEach((c, ci) => {
        const cd = candidateDiameter(c);
        if (!c.border && !last.border) {
          const ratio = cd / track.diameter;
          if (ratio < SIZE_RATIO_MIN || ratio > SIZE_RATIO_MAX) return;
        }
        const contrastRatio = c.contrast / track.contrast;
        if (
          !(contrastRatio >= CONTRAST_RATIO_MIN) ||
          contrastRatio > CONTRAST_RATIO_MAX
        ) {
          return;
        }
        if (velocity) {
          const px = last.x + velocity.vx * dt;
          const py = last.y + velocity.vy * dt;
          const err = Math.hypot(c.x - px, c.y - py);
          const gate = Math.max(
            GATE_DIAMETERS * track.diameter,
            GATE_STEP_FRACTION * Math.hypot(velocity.vx, velocity.vy) * dt,
          );
          if (err > gate) return;
          pairs.push({ track: ti, candidate: ci, cost: err / gate });
        } else {
          const dist = Math.hypot(c.x - last.x, c.y - last.y);
          const dps = dist / (track.diameter * dt);
          if (
            dps < this.config.minDiametersPerSecond ||
            dps > this.config.maxDiametersPerSecond
          ) {
            return;
          }
          const sizeCost = Math.abs(Math.log(cd / track.diameter));
          pairs.push({ track: ti, candidate: ci, cost: 1 + sizeCost });
        }
      });
    });

    pairs.sort((a, b) => a.cost - b.cost);
    const trackTaken = new Set<number>();
    const candidateTaken = new Set<number>();
    const turned: Track[] = []; // swings that ended by turning back
    for (const pair of pairs) {
      if (trackTaken.has(pair.track) || candidateTaken.has(pair.candidate))
        continue;
      trackTaken.add(pair.track);
      candidateTaken.add(pair.candidate);
      const track = this.tracks[pair.track];
      const point = toPoint(frame, t, candidates[pair.candidate]);
      if (turnsBack(track, point)) {
        turned.push({ ...track, points: track.points });
        track.points = [track.points[track.points.length - 1]];
      }
      track.points.push(point);
      track.misses = 0;
      track.diameter = trackDiameter(track.points);
      track.contrast = median(track.points.map((p) => p.contrast));
    }

    const finished: PassDetection[] = [];
    const surviving: Track[] = [];
    const finish = (track: Track) => {
      const verdict = this.evaluate(track);
      if (!verdict.ok) {
        this.onRejected?.(track.points, {
          code: verdict.code,
          detail: verdict.detail,
        });
      } else if (verdict.pass.firstFrame > this.lastEmittedFrame) {
        this.lastEmittedFrame = verdict.pass.lastFrame;
        finished.push(verdict.pass);
      }
    };
    turned.forEach(finish);
    this.tracks.forEach((track, ti) => {
      if (!trackTaken.has(ti)) track.misses++;
      const done =
        track.misses > MAX_MISSES || track.points.length >= MAX_TRACK_POINTS;
      if (!done) {
        surviving.push(track);
        return;
      }
      finish(track);
    });

    candidates.forEach((c, ci) => {
      if (candidateTaken.has(ci)) return;
      surviving.push({
        points: [toPoint(frame, t, c)],
        misses: 0,
        diameter: candidateDiameter(c),
        contrast: c.contrast,
      });
    });
    this.tracks = surviving;
    return finished;
  }

  private nearEdge(x: number, y: number, margin: number): boolean {
    return (
      x < margin ||
      y < margin ||
      x > this.width - 1 - margin ||
      y > this.height - 1 - margin
    );
  }

  /** Length of the line through (x, y) along (dx, dy) inside the image. */
  private chordLength(x: number, y: number, dx: number, dy: number): number {
    let lo = -Infinity;
    let hi = Infinity;
    const clip = (p: number, d: number, max: number) => {
      if (Math.abs(d) < 1e-9) return;
      const a = (0 - p) / d;
      const b = (max - p) / d;
      lo = Math.max(lo, Math.min(a, b));
      hi = Math.min(hi, Math.max(a, b));
    };
    clip(x, dx, this.width - 1);
    clip(y, dy, this.height - 1);
    const len = Math.hypot(dx, dy);
    return hi > lo && Number.isFinite(hi - lo) ? (hi - lo) * len : 0;
  }

  private evaluate(track: Track): Verdict {
    const points = steadyPart(track.points);
    if (points.length < MIN_POINTS)
      return reject(
        "too-few",
        `only ${points.length} detections (need ${MIN_POINTS})`,
      );
    const gaps =
      points[points.length - 1].frame - points[0].frame + 1 - points.length;
    // A three-frame track has no slack: a real pass that short is seen in
    // consecutive frames.
    const allowedGaps =
      points.length > MIN_POINTS
        ? Math.max(1, Math.floor(MAX_GAP_SHARE * points.length))
        : 0;
    if (gaps > allowedGaps)
      return reject("gaps", `${gaps} missed frames inside the track`);
    const full = points.filter((p) => !p.border);
    if (full.length === 0) return reject("never-full", "never fully in view");

    const diameter = median(full.map((p) => p.d));
    const agreeing = full.filter(
      (p) => Math.abs(p.d / diameter - 1) <= SIZE_TOLERANCE,
    ).length;
    if (
      agreeing <
      Math.max(
        Math.min(full.length, MIN_POINTS),
        MIN_SIZE_AGREEMENT * full.length,
      )
    )
      return reject(
        "size",
        `only ${agreeing} of ${full.length} frames agree on its size`,
      );

    const t = points.map((p) => p.t);
    const fx = fitLine(
      t,
      points.map((p) => p.x),
    );
    const fy = fitLine(
      t,
      points.map((p) => p.y),
    );
    const dps = Math.hypot(fx.slope, fy.slope) / diameter;
    if (
      dps < this.config.minDiametersPerSecond ||
      dps > this.config.maxDiametersPerSecond
    ) {
      return reject(
        "speed",
        `speed ${(dps * this.config.discDiameterM).toFixed(1)} m/s outside the plausible range`,
      );
    }

    const first = points[0];
    const last = points[points.length - 1];
    const net = Math.hypot(last.x - first.x, last.y - first.y);
    if (net < ACCEPT_MIN_NET_DIAMETERS * diameter)
      return reject("barely-moved", "barely moved");

    const rms = Math.hypot(fx.rms, fy.rms);
    if (rms > ACCEPT_MAX_RMS_DIAMETERS * diameter)
      return reject("not-straight", "path is not straight");

    const frameDt = minPositiveStep(t);
    const reachesEdge = (time: number) =>
      this.nearEdge(
        fx.intercept + fx.slope * time,
        fy.intercept + fy.slope * time,
        diameter,
      );
    const entered =
      first.border ||
      reachesEdge(first.t - EDGE_EXTRAPOLATION_FRAMES * frameDt);
    const left =
      last.border || reachesEdge(last.t + EDGE_EXTRAPOLATION_FRAMES * frameDt);
    const chord = this.chordLength(
      (first.x + last.x) / 2,
      (first.y + last.y) / 2,
      fx.slope,
      fy.slope,
    );
    const crossedView =
      entered &&
      left &&
      net >= MIN_CHORD_FRACTION * chord &&
      chord >= MIN_CHORD_DIAMETERS * diameter;

    // Two ways to qualify. A throw crosses the view (needs only 3 frames,
    // which a fast throw at 30 fps may be limited to). A disc waved by hand
    // starts and stops inside the picture, so instead it must be seen in
    // more consecutive frames, which chance alignments of noise are not.
    const steadyInView =
      points.length >= MIN_POINTS_IN_VIEW &&
      net >= MIN_NET_DIAMETERS_IN_VIEW * diameter;
    if (!crossedView && !steadyInView) {
      if (points.length < MIN_POINTS_IN_VIEW) {
        if (!entered)
          return reject("appeared-mid", "appeared in the middle of the image");
        if (!left)
          return reject("vanished-mid", "vanished in the middle of the image");
        return reject(
          "short-path",
          "covered too little of its path across the image",
        );
      }
      return reject("barely-moved", "moved less than 0.4 of its diameter");
    }

    return {
      ok: true,
      pass: {
        points,
        firstFrame: first.frame,
        lastFrame: last.frame,
        diameterPx: diameter,
        diametersPerSecond: dps,
      },
    };
  }
}

export type RejectCode =
  | "too-few"
  | "gaps"
  | "never-full"
  | "size"
  | "speed"
  | "barely-moved"
  | "not-straight"
  | "appeared-mid"
  | "vanished-mid"
  | "short-path";

export interface Rejection {
  code: RejectCode;
  detail: string;
}

type Verdict = { ok: true; pass: PassDetection } | ({ ok: false } & Rejection);

function reject(code: RejectCode, detail: string): Verdict {
  return { ok: false, code, detail };
}

// Whether `next` heads back against the way the track has come so far.
function turnsBack(track: Track, next: TrackPoint): boolean {
  const { points, diameter } = track;
  if (points.length < 3) return false;
  const first = points[0];
  const last = points[points.length - 1];
  const dx = last.x - first.x;
  const dy = last.y - first.y;
  const length = Math.hypot(dx, dy);
  if (length < ACCEPT_MIN_NET_DIAMETERS * diameter) return false;
  const along = ((next.x - last.x) * dx + (next.y - last.y) * dy) / length;
  return along < -REVERSAL_DIAMETERS * diameter;
}

// Drops the slow ends of a swing that starts or ends inside the picture. A
// throw flies at a constant speed, so nothing of it is dropped.
function steadyPart(points: TrackPoint[]): TrackPoint[] {
  if (points.length <= MIN_POINTS_IN_VIEW) return points;
  const steps = points
    .slice(1)
    .map(
      (p, i) =>
        Math.hypot(p.x - points[i].x, p.y - points[i].y) / (p.t - points[i].t),
    );
  // Upper quartile: the typical speed in the fast part, not a single jump.
  const sorted = [...steps].sort((a, b) => a - b);
  const slow = STEADY_SPEED_FRACTION * sorted[Math.floor(0.75 * steps.length)];
  let from = 0;
  let to = points.length - 1;
  while (
    !points[from].border &&
    to - from >= MIN_POINTS_IN_VIEW &&
    steps[from] < slow
  )
    from++;
  while (
    !points[to].border &&
    to - from >= MIN_POINTS_IN_VIEW &&
    steps[to - 1] < slow
  )
    to--;
  return points.slice(from, to + 1);
}

function minPositiveStep(t: number[]): number {
  let step = Infinity;
  for (let i = 1; i < t.length; i++) {
    const d = t[i] - t[i - 1];
    if (d > 0 && d < step) step = d;
  }
  return Number.isFinite(step) ? step : 0;
}

function toPoint(frame: number, t: number, c: Candidate): TrackPoint {
  return {
    frame,
    t,
    x: c.x,
    y: c.y,
    d: candidateDiameter(c),
    major: c.major,
    border: c.border,
    contrast: c.contrast,
  };
}

function trackVelocity(
  points: TrackPoint[],
): { vx: number; vy: number } | null {
  if (points.length < 2) return null;
  const recent = points.slice(-4);
  const t = recent.map((p) => p.t);
  return {
    vx: fitLine(
      t,
      recent.map((p) => p.x),
    ).slope,
    vy: fitLine(
      t,
      recent.map((p) => p.y),
    ).slope,
  };
}
