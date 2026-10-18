import { fitLine } from "../math/fit";
import { createLabelBuffers } from "../vision/components";
import { estimateShift } from "../vision/globalShift";
import { widthAcross } from "../vision/shape";
import { fitKinematics, type KinematicSample } from "./kinematics";
import {
  measureDisc,
  type DiscMeasurement,
  type MeasureBuffers,
  type Offset,
} from "./measureDisc";
import {
  estimateSpin,
  markerPolarity,
  measureMarker,
  selectMarkerSamples,
} from "./spin";
import { regularizeTimestamps } from "./timestamps";
import {
  expectedSpinSign,
  focalLengthPx,
  type AnalysisConfig,
  type AnalysisTrace,
  type FrameTrace,
  type Confidence,
  type PassOutcome,
  type PassPayload,
} from "./types";

const MAX_MEDIAN_FRAMES = 15;
const MIN_PLAUSIBLE_MPS = 0.5; // a disc waved slowly by hand
const MAX_PLAUSIBLE_MPS = 60;
const BORDER_WEIGHT = 0.3;
// Acceptance: enough frames with the disc measured at full resolution.
const MIN_SAMPLES = 3;
const MIN_FULL_FRAMES = 2;
const MAX_RESIDUAL_M = 0.08;
const MAX_SIZE_SPREAD = 1.35;
const MAX_PATH_ANGLE_DEG = 45;

interface FrameMeasurement {
  t: number; // seconds
  data: Uint8Array;
  m: DiscMeasurement;
  trace: FrameTrace;
  offset: Offset; // camera shake relative to the reference frame
}

// Full-resolution analysis of one detected pass, run off the capture path:
// median background → per-frame disc silhouette → kinematic fit (speed) →
// marker angles (spin). When `trace` is given, what happened to every frame
// is recorded in it (debug mode); the analysis itself is identical.
export function analyzePass(
  payload: PassPayload,
  config: AnalysisConfig,
  trace?: AnalysisTrace,
): PassOutcome {
  const { width, height, detScale, frames, detection } = payload;
  if (frames.length < 2) {
    return { ok: false, reason: "Too few frames were captured for this pass." };
  }

  const times = regularizeTimestamps(
    frames.map((f) => f.t),
    payload.framePeriodUs,
  );
  const frameTime = new Map<number, number>();
  frames.forEach((f, i) => frameTime.set(f.frameIndex, times[i]));

  // The detector's track (detection px, per detection time) predicts where
  // to look in every frame, including frames it didn't report — typically
  // the disc half-entered or half-left at either end of the pass.
  const toStored = (v: number) => (v + 0.5) * detScale - 0.5;
  const detPoints = detection.points.filter((p) => frameTime.has(p.frame));
  if (detPoints.length < 2) {
    return { ok: false, reason: "Pass frames were no longer buffered." };
  }
  const dt = detPoints.map((p) => frameTime.get(p.frame)!);
  const trackX = fitLine(
    dt,
    detPoints.map((p) => toStored(p.x)),
  );
  const trackY = fitLine(
    dt,
    detPoints.map((p) => toStored(p.y)),
  );
  const seedDiameter = detection.diameterPx * detScale;
  const frameTraces: FrameTrace[] = frames.map((f, i) => ({
    frameIndex: f.frameIndex,
    tMs: times[i] * 1000,
    predicted: null,
    fullyInView: false,
    measurement: null,
    onPath: false,
    usedForSpeed: false,
    marker: null,
  }));
  if (trace) {
    trace.frames = frameTraces;
    trace.seedDiameterPx = seedDiameter;
  }
  const seedMajor =
    Math.max(...detection.points.map((p) => p.major)) * detScale;
  let motion = unit(trackX.slope, trackY.slope);

  const alignment = alignFrames(payload);
  // Where the track puts the disc in each pass frame (that frame's own
  // coordinates), so those pixels are kept out of the background.
  const discAt = frames.map((_, i) => ({
    x: trackX.intercept + trackX.slope * times[i],
    y: trackY.intercept + trackY.slope * times[i],
  }));
  const background = medianBackground(
    payload,
    seedMajor + seedDiameter,
    alignment,
    { centres: discAt, radius: 0.6 * seedDiameter + 4 },
  );
  const buffers: MeasureBuffers = {
    mask: new Uint8Array(width * height),
    labels: createLabelBuffers(width * height),
    histogram: new Uint32Array(256),
  };

  const firstPoint = detection.points[0];
  const lastPoint = detection.points[detection.points.length - 1];
  const firstStored = { x: toStored(firstPoint.x), y: toStored(firstPoint.y) };
  const lastStored = { x: toStored(lastPoint.x), y: toStored(lastPoint.y) };
  const measured: FrameMeasurement[] = [];
  let missing = 0;
  frames.forEach((frame, i) => {
    const t = times[i];
    const x = trackX.intercept + trackX.slope * t;
    const y = trackY.intercept + trackY.slope * t;
    const r = seedDiameter / 2;
    if (x < -r || y < -r || x > width - 1 + r || y > height - 1 + r) return;
    const ft = frameTraces[i];
    ft.predicted = { x, y };
    const m = measureDisc(
      frame.data,
      background,
      width,
      height,
      { x, y, d: seedDiameter, major: seedMajor },
      motion,
      buffers,
      alignment.frames[i],
    );
    if (m)
      measured.push({
        t,
        data: frame.data,
        m,
        trace: ft,
        offset: alignment.frames[i],
      });
    const fullyInView =
      x >= r && y >= r && x <= width - 1 - r && y <= height - 1 - r;
    const nearPath = !!m && Math.hypot(m.cx - x, m.cy - y) < 0.5 * seedDiameter;
    ft.measurement = m;
    ft.fullyInView = fullyInView;
    ft.onPath = nearPath;
    // A disc waved by hand starts and stops inside the picture: just
    // before and after its track it is still there, slowing down near the
    // first / last detection rather than on the straight-line path. A
    // chance chain of unrelated blobs has nothing there at all.
    const outsideTrack =
      frame.frameIndex < detection.firstFrame ||
      frame.frameIndex > detection.lastFrame;
    const nearEnd =
      !!m &&
      outsideTrack &&
      detection.points.length >= 4 &&
      Math.min(
        Math.hypot(m.cx - firstStored.x, m.cy - firstStored.y),
        Math.hypot(m.cx - lastStored.x, m.cy - lastStored.y),
      ) < seedDiameter;
    if (fullyInView && !nearPath && !nearEnd) missing++;
  });

  // Continuity: wherever the fitted path puts the disc fully in view, it
  // must actually be there. A disc can't vanish mid-flight; a chance
  // alignment of unrelated blobs has nothing before or after it.
  if (missing > 0) {
    return {
      ok: false,
      reason: "The object vanished mid-flight — not a disc.",
    };
  }

  let full = measured.filter((f) => !f.m.border);
  full = rejectSizeOutliers(full);
  if (full.length >= 2) {
    const fx = fitLine(
      full.map((f) => f.t),
      full.map((f) => f.m.cx - f.offset.x),
    );
    const fy = fitLine(
      full.map((f) => f.t),
      full.map((f) => f.m.cy - f.offset.y),
    );
    motion = unit(fx.slope, fy.slope);
    for (const f of full) {
      if (!f.m.attached)
        f.m.diameter = widthAcross(f.m.shape, motion.x, motion.y);
    }
  }

  for (const f of full) f.trace.usedForSpeed = true;
  const samples: KinematicSample[] = full.map((f) => ({
    t: f.t,
    // Positions in the reference frame's coordinates: camera shake removed.
    u: f.m.cx - f.offset.x,
    v: f.m.cy - f.offset.y,
    d: f.m.diameter,
    sigmaD: 0.015 * f.m.diameter + 0.7,
    weight: 1,
  }));
  if (full.length < 3) {
    for (const f of measured) {
      if (!f.m.border || !f.m.circle) continue;
      const d = 2 * f.m.circle.r;
      f.trace.usedForSpeed = true;
      samples.push({
        t: f.t,
        u: f.m.circle.cx - f.offset.x,
        v: f.m.circle.cy - f.offset.y,
        d,
        sigmaD: 3 * (0.015 * d + 0.7),
        weight: BORDER_WEIGHT,
      });
    }
  }
  if (samples.length < MIN_SAMPLES || full.length < MIN_FULL_FRAMES) {
    return {
      ok: false,
      reason: "The disc wasn't clearly visible in enough frames.",
    };
  }
  samples.sort((a, b) => a.t - b.t);

  const f = focalLengthPx(width, height, config.fovLongSideDeg);
  const fit = fitKinematics(samples, {
    cu: (width - 1) / 2,
    cv: (height - 1) / 2,
    focalLengthPx: f,
    discDiameterM: config.discDiameterM,
  });
  if (!fit) return { ok: false, reason: "Speed fit failed." };

  // A disc's size barely changes during a pass. Wildly varying sizes mean
  // the measurements weren't all of one disc — e.g. the end of an arm cut
  // off by the image edge — and the size is the scale for the speed.
  const sizes = samples.map((x) => x.d);
  if (Math.max(...sizes) / Math.min(...sizes) > MAX_SIZE_SPREAD) {
    return {
      ok: false,
      reason: "Its size changed too much between frames to be one disc.",
    };
  }
  // A disc flies roughly level past the camera; a path steeper than this
  // comes from sizes changing, not from flight.
  if (Math.abs(fit.launchAngleDeg) > MAX_PATH_ANGLE_DEG) {
    return {
      ok: false,
      reason: `Path ${fit.launchAngleDeg.toFixed(0)}° from level — not a disc flying past.`,
    };
  }
  if (fit.speedMps < MIN_PLAUSIBLE_MPS || fit.speedMps > MAX_PLAUSIBLE_MPS) {
    return {
      ok: false,
      reason: `Implausible speed (${fit.speedMps.toFixed(1)} m/s) — probably not a disc.`,
    };
  }

  // A disc flies a straight line over a pass this short; centres that
  // scatter around the fitted line were not one object.
  if (fit.rmsResidualM > MAX_RESIDUAL_M) {
    return { ok: false, reason: "Not a straight flight path." };
  }

  let confidence: Confidence;
  if (full.length >= 3 && fit.rmsResidualM < 0.04) confidence = "high";
  else if (full.length >= 2 && fit.rmsResidualM < 0.1) confidence = "medium";
  else confidence = "low";

  const markerMeasurements = full.flatMap((fm) => {
    const marker = measureMarker(
      fm.data,
      width,
      height,
      fm.m.cx,
      fm.m.cy,
      fm.m.diameter / 2,
    );
    return marker ? [{ t: fm.t, marker, trace: fm.trace }] : [];
  });
  if (markerMeasurements.length > 0) {
    const key = markerPolarity(markerMeasurements);
    for (const mm of markerMeasurements) mm.trace.marker = mm.marker[key];
  }
  const spinSamples = selectMarkerSamples(markerMeasurements);
  const spin = estimateSpin(spinSamples, {
    preferredSign: expectedSpinSign(config.throwType),
  });
  const spinNote = spin
    ? null
    : "Spin marker not seen — put a strip of light tape from the centre to the rim on the underside.";

  return {
    ok: true,
    speedMps: fit.speedMps,
    horizontalSpeedMps: fit.horizontalSpeedMps,
    verticalSpeedMps: fit.vz,
    launchAngleDeg: fit.launchAngleDeg,
    headingDeg: fit.headingDeg,
    heightM: fit.heightM,
    framesUsed: samples.length,
    confidence,
    spin,
    spinNote,
  };
}

function unit(x: number, y: number): { x: number; y: number } {
  const len = Math.hypot(x, y);
  return len > 0 ? { x: x / len, y: y / len } : { x: 1, y: 0 };
}

// A frame whose silhouette merged with something else (a shadow, a leaf)
// shows up as a diameter far from the rest.
function rejectSizeOutliers(frames: FrameMeasurement[]): FrameMeasurement[] {
  if (frames.length < 3) return frames;
  const sizes = frames.map((f) => f.m.diameter).sort((a, b) => a - b);
  const med = sizes[sizes.length >> 1];
  return frames.filter((f) => Math.abs(f.m.diameter / med - 1) < 0.2);
}

interface Alignment {
  // Offset of each pass / background frame relative to the reference
  // frame: frame(x) = reference(x − offset).
  frames: Offset[];
  background: Offset[];
  moved: boolean; // any non-zero offset (hand-held phone)
}

// Camera shake between frames. The detector's running estimate (coarse:
// detection-resolution steps) is refined against the middle pass frame
// at full resolution; flat pictures (open sky) keep the coarse value.
function alignFrames(payload: PassPayload): Alignment {
  const { width, height, detScale, frames } = payload;
  const refIndex = frames.length >> 1;
  const ref = frames[refIndex].data;
  const refShift = payload.cameraShift?.[refIndex] ?? { x: 0, y: 0 };
  const maxShift = payload.cameraShift ? detScale + 1 : 2;
  const align = (data: Uint8Array, shift?: { x: number; y: number }) => {
    const coarse = {
      dx: Math.round((shift?.x ?? refShift.x) - refShift.x),
      dy: Math.round((shift?.y ?? refShift.y) - refShift.y),
    };
    if (data === ref) return { x: 0, y: 0 };
    const fine =
      estimateShift(ref, data, width, height, {
        maxShift,
        guess: coarse,
        step: 6,
      }) ?? coarse;
    return { x: fine.dx, y: fine.dy };
  };
  const aligned = frames.map((f, i) => align(f.data, payload.cameraShift?.[i]));
  const background = payload.backgroundFrames.map((b, i) =>
    align(b, payload.backgroundShift?.[i]),
  );
  const moved = [...aligned, ...background].some((o) => o.x !== 0 || o.y !== 0);
  return { frames: aligned, background, moved };
}

// Per-pixel median over the frames just before the pass plus a spread of
// the pass frames themselves, each aligned to the reference frame. The
// disc covers any given pixel in only a few of them, so the median is the
// scene without the disc. With a still phone it is only computed inside
// the band the disc travels through.
function medianBackground(
  payload: PassPayload,
  margin: number,
  alignment: Alignment,
  disc: { centres: { x: number; y: number }[]; radius: number },
): Uint8Array {
  const { width, height, detScale, detection } = payload;
  const background = new Uint8Array(width * height);

  const room = Math.max(3, MAX_MEDIAN_FRAMES - payload.backgroundFrames.length);
  const step = Math.max(1, payload.frames.length / room);
  const sources: {
    data: Uint8Array;
    offset: Offset;
    disc: { x: number; y: number } | null;
  }[] = payload.backgroundFrames.map((data, i) => ({
    data,
    offset: alignment.background[i],
    disc: null,
  }));
  for (
    let i = 0;
    i < payload.frames.length && sources.length < MAX_MEDIAN_FRAMES;
    i += step
  ) {
    const k = Math.floor(i);
    sources.push({
      data: payload.frames[k].data,
      offset: alignment.frames[k],
      disc: disc.centres[k],
    });
  }
  const r2 = disc.radius * disc.radius;

  let rect = { x0: 0, y0: 0, x1: width - 1, y1: height - 1 };
  if (!alignment.moved) {
    const xs = detection.points.map((p) => (p.x + 0.5) * detScale);
    const ys = detection.points.map((p) => (p.y + 0.5) * detScale);
    const pad = 2.5 * margin + 10;
    // The pass may continue past the detected points (partial frames at
    // the edges), so extend the band along the direction of travel to the
    // image edges.
    const x0 = Math.max(0, Math.floor(Math.min(...xs) - pad));
    const x1 = Math.min(width - 1, Math.ceil(Math.max(...xs) + pad));
    const y0 = Math.max(0, Math.floor(Math.min(...ys) - pad));
    const y1 = Math.min(height - 1, Math.ceil(Math.max(...ys) + pad));
    rect =
      y1 - y0 >= x1 - x0
        ? { x0, x1, y0: 0, y1: height - 1 }
        : { x0: 0, x1: width - 1, y0, y1 };
  }

  const values = new Uint8Array(sources.length);
  for (let y = rect.y0; y <= rect.y1; y++) {
    for (let x = rect.x0; x <= rect.x1; x++) {
      // reference(x, y) = source(x + offset, y + offset)
      let n = 0;
      for (const src of sources) {
        const sx = x + src.offset.x;
        const sy = y + src.offset.y;
        if (sx < 0 || sy < 0 || sx >= width || sy >= height) continue;
        // Skip the disc itself in pass frames: a big, slow disc (waved
        // close to the camera) would otherwise end up in the background.
        if (src.disc && (sx - src.disc.x) ** 2 + (sy - src.disc.y) ** 2 < r2)
          continue;
        const v = src.data[sy * width + sx];
        let j = n - 1;
        while (j >= 0 && values[j] > v) {
          values[j + 1] = values[j];
          j--;
        }
        values[j + 1] = v;
        n++;
      }
      background[y * width + x] = n ? values[n >> 1] : 0;
    }
  }
  return background;
}
