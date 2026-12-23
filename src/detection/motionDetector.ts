import {
  createLabelBuffers,
  findBlobs,
  type LabelBuffers,
} from "../vision/components";
import { estimateShiftPyramid, type Shift } from "../vision/globalShift";
import { outlinePoints, ransacCircle } from "../vision/circleFit";
import { blobMask, inscribedCircle } from "../vision/inscribed";
import { blobShape } from "../vision/shape";
import type { BlobRejectReason, Candidate, RejectedBlob } from "./types";

// Background = per-pixel median of HISTORY_FRAMES samples spread over the
// last second or so. Spread over *time*, not over consecutive frames: a
// disc waved close to the camera covers a pixel for 0.1–0.3 s, which at
// 60 fps is most of 11 consecutive frames, and would become background.
// Until the history is full every frame is taken, for a quick start. Medians are refreshed a band of rows at a
// time, so the cost per frame stays flat.
const HISTORY_FRAMES = 11;
const HISTORY_INTERVAL_S = 0.09;
const REFRESH_BANDS = 5;

// A pixel is foreground when it differs from the (gain-corrected)
// background by more than SIGMA_K of its own usual variation, measured as
// the median absolute deviation over the same history — so pixels that
// normally flicker (leaves, grass, cloud edges, light bands) need a much
// bigger change than steady sky does, while a disc passing a few times
// doesn't inflate it.
const SIGMA_K = 4;
const MIN_SIGMA = 3;
// ...but only up to a point. The variation can also come from the very thing
// to be detected: where an arm and disc wave back and forth, every pixel
// "flickers", and without a limit the detector goes blind right there.
const MAX_SIGMA = 10;
const MIN_DIFF = 16;
const MAD_TO_SIGMA = 1.4826;

// A disc passing 1.5–5m up is ~10–35px across at detection resolution;
// anything much smaller is noise, anything far bigger is not a disc.
const MIN_BLOB_PIXELS = 20;
const MIN_DIAMETER_PX = 4.5;
// Of the image's short side. Generous so a disc waved close to the camera
// in a hand test still counts; real throws are far smaller.
const MAX_DIAMETER_FRACTION = 0.8;
// A blob is described by its inscribed circle (the disc, whatever hand or
// arm is attached). Blobs much bigger than that circle are long shapes —
// edges, wires, light bands — not a disc with a hand on it.
const MAX_AREA_PER_CIRCLE = 6;
// The disc's rim must be visible around at least this share of the
// circle for the outline fit to be trusted over the inscribed circle.
const MIN_RIM_COVERAGE = 0.4;
// Moment width this much larger than the inscribed circle: not a clean disc.
const ATTACHED_WIDTH_RATIO = 1.12;
// Rejects stationary foreground (someone standing in view) by the pixels
// that changed since the previous frame. An evenly coloured disc only
// changes along its leading edge, so besides a share of the area, a strip
// this many pixels deep across the disc's width is enough.
const MIN_MOVING_FRACTION = 0.25;
const MIN_MOVING_EDGE_PX = 0.5;
const MAX_CANDIDATES = 40;
// Debug mode: blobs from this size up are reported when rejected.
const REPORT_MIN_PIXELS = 8;
const MAX_REPORTED_REJECTS = 15;

// This much of the frame changing at once means the phone itself moved
// (picked up, bumped): start the background over.
const RESET_FOREGROUND_FRACTION = 0.5;

// Hand-held phone: the picture shifts with the hand. Shifts up to this
// many detection pixels per frame are measured and the background model
// is moved to match; newly exposed edges start with a high spread so
// they don't light up as foreground.
const MAX_SHAKE_PX = 12;
const EXPOSED_SIGMA = 30;

// Gain estimate: histogram of frame/background ratios over a pixel subset.
const GAIN_BINS = 200;
const GAIN_MIN = 0.5;
const GAIN_MAX = 2;
const GAIN_SAMPLE_STEP = 7;

// Per-pixel background model (median of recent frames, aligned for camera
// shake) with global exposure-gain compensation. The camera's auto
// exposure is corrected for by estimating one frame-wide brightness
// ratio, instead of resetting the background — resetting would copy
// whatever is in view (including a disc) into it.
export class MotionDetector {
  readonly width: number;
  readonly height: number;
  private history: Uint8Array[];
  private historyCount = 0;
  private historyHead = 0; // next slot to overwrite
  private lastHistoryT = -Infinity;
  private reference: Uint8Array; // gain-matched background, for the shake
  private background: Uint8Array;
  private sigma: Float32Array;
  private refreshBand = 0;
  private sortBuffer = new Uint8Array(HISTORY_FRAMES);
  private previous: Uint8Array;
  private foreground: Uint8Array;
  private moving: Uint8Array;
  private contrast: Float32Array; // signed difference from background
  private buffers: LabelBuffers;
  private gainHistogram = new Uint32Array(GAIN_BINS);
  lastMeanLuma = 0;
  // Debug mode: why blobs were discarded, and how often the background had
  // to start over (the phone itself moved).
  collectRejected = false;
  lastRejected: RejectedBlob[] = [];
  resets = 0;
  // Camera shake, detection px: last frame's shift and the running total.
  lastShift: Shift = { dx: 0, dy: 0 };
  cumulativeShift = { x: 0, y: 0 };
  private halfPrev: Uint8Array;
  private halfCurr: Uint8Array;

  constructor(width: number, height: number) {
    this.width = width;
    this.height = height;
    const n = width * height;
    this.history = Array.from(
      { length: HISTORY_FRAMES },
      () => new Uint8Array(n),
    );
    this.background = new Uint8Array(n);
    this.reference = new Uint8Array(n);
    this.sigma = new Float32Array(n);
    this.previous = new Uint8Array(n);
    this.foreground = new Uint8Array(n);
    this.moving = new Uint8Array(n);
    this.contrast = new Float32Array(n);
    this.buffers = createLabelBuffers(n);
    const half = (width >> 1) * (height >> 1);
    this.halfPrev = new Uint8Array(half);
    this.halfCurr = new Uint8Array(half);
  }

  get warmedUp(): boolean {
    return this.historyCount >= HISTORY_FRAMES;
  }

  reset(): void {
    this.historyCount = 0;
    this.historyHead = 0;
  }

  /** `t`: the frame's capture time in seconds. */
  process(frame: Uint8Array, t: number): Candidate[] {
    const n = this.width * this.height;
    const { foreground, moving, contrast } = this;

    let lumaSum = 0;
    for (let i = 0; i < n; i++) lumaSum += frame[i];
    this.lastMeanLuma = lumaSum / n;
    this.lastRejected = [];

    if (this.historyCount > 0) this.compensateShake(frame);
    if (!this.warmedUp) {
      this.pushHistory(frame, t);
      this.foreground.fill(0);
      if (this.warmedUp) this.refreshBackground(0, this.height);
      return [];
    }

    // Refresh one band of rows from the history (shifted with the shake
    // in between, so the stale bands stay aligned).
    const band = Math.ceil(this.height / REFRESH_BANDS);
    const y0 = this.refreshBand * band;
    this.refreshBackground(y0, Math.min(this.height, y0 + band));
    this.refreshBand = (this.refreshBand + 1) % REFRESH_BANDS;

    const { background, sigma, previous } = this;
    const gain = this.estimateGain(frame);
    let foregroundCount = 0;
    for (let i = 0; i < n; i++) {
      const value = frame[i];
      const expected = gain * background[i];
      const threshold = Math.max(MIN_DIFF, SIGMA_K * gain * sigma[i]);
      contrast[i] = value - expected;
      const isForeground = Math.abs(value - expected) > threshold ? 1 : 0;
      foreground[i] = isForeground;
      foregroundCount += isForeground;
      moving[i] = Math.abs(value - previous[i]) > MIN_DIFF ? 1 : 0;
    }

    if (foregroundCount > n * RESET_FOREGROUND_FRACTION) {
      this.reset();
      this.resets++;
      this.pushHistory(frame, t);
      foreground.fill(0);
      return [];
    }

    const blobs = findBlobs(foreground, this.width, this.height, this.buffers, {
      minPixels: this.collectRejected ? REPORT_MIN_PIXELS : MIN_BLOB_PIXELS,
      aux: moving,
      values: contrast,
    });
    this.pushHistory(frame, t);

    const candidates: Candidate[] = [];
    const rejected: RejectedBlob[] = [];
    for (const blob of blobs) {
      const shape = blobShape(blob);
      // Most blobs are specks of noise: settle those from their moments
      // alone, before any of the costlier shape analysis.
      if (blob.count < MIN_BLOB_PIXELS || shape.minor < MIN_DIAMETER_PX) {
        if (this.collectRejected) {
          rejected.push({
            x: shape.cx,
            y: shape.cy,
            major: shape.major,
            minor: shape.minor,
            reason: "small",
          });
        }
        continue;
      }
      const region = blobMask(
        foreground,
        this.width,
        this.height,
        blob.start,
        blob,
      );
      const circle = inscribedCircle(region.inside, region.w, region.h);
      let r = circle ? circle.r : 0;
      let cx = circle ? circle.cx + region.x0 : shape.cx;
      let cy = circle ? circle.cy + region.y0 : shape.cy;
      // A clean disc (also when motion-blurred): the moments describe it
      // exactly, and its width across matches the inscribed circle. When
      // they disagree, something is attached (a hand, an arm) or the disc
      // blends into the background in places (notches); then a robust fit
      // to the visible rim finds the disc.
      const clean = shape.minor <= ATTACHED_WIDTH_RATIO * 2 * r;
      let irregular = false;
      if (clean) {
        r = shape.minor / 2;
        cx = shape.cx;
        cy = shape.cy;
      } else if (blob.count >= MIN_BLOB_PIXELS && 2 * r >= MIN_DIAMETER_PX) {
        const outline = outlinePoints(
          region.inside,
          region.w,
          region.h,
          region.x0,
          region.y0,
          this.width,
          this.height,
        );
        const fit = ransacCircle(outline.xs, outline.ys, {
          minR: r * 0.9,
          maxR: (MAX_DIAMETER_FRACTION * Math.min(this.width, this.height)) / 2,
          seed: blob.start,
        });
        if (fit && fit.coverage >= MIN_RIM_COVERAGE) {
          r = fit.r;
          cx = fit.cx;
          cy = fit.cy;
        } else {
          // Not a clean disc and no round rim to fit: a chunk of an arm,
          // a shadow, a piece of furniture — not a disc.
          irregular = true;
        }
      }
      const d = 2 * r;
      let reason: BlobRejectReason | null = null;
      if (blob.count < MIN_BLOB_PIXELS || d < MIN_DIAMETER_PX) reason = "small";
      else if (d > MAX_DIAMETER_FRACTION * Math.min(this.width, this.height))
        reason = "large";
      else if (blob.count > MAX_AREA_PER_CIRCLE * Math.PI * r * r)
        reason = "elongated";
      else if (irregular) reason = "irregular";
      else if (
        blob.auxCount <
        Math.min(MIN_MOVING_FRACTION * blob.count, MIN_MOVING_EDGE_PX * d)
      )
        reason = "static";
      if (reason) {
        if (this.collectRejected) {
          rejected.push({ x: cx, y: cy, major: shape.major, minor: d, reason });
        }
        continue;
      }
      candidates.push({
        x: cx,
        y: cy,
        // Whole blob's extent (disc plus anything attached); the tracker
        // uses `minor`, the inscribed circle's diameter, as the disc size.
        major: Math.max(shape.major, d),
        minor: d,
        count: blob.count,
        contrast: this.contrastWithin(cx, cy, 0.8 * r),
        // Cut by the image edge: the disc itself reaches it, not just an
        // arm holding it.
        border:
          cx - r < 1.5 ||
          cy - r < 1.5 ||
          cx + r > this.width - 2.5 ||
          cy + r > this.height - 2.5,
      });
    }
    if (this.collectRejected) {
      rejected.sort((a, b) => b.major * b.minor - a.major * a.minor);
      this.lastRejected = rejected.slice(0, MAX_REPORTED_REJECTS);
    }
    candidates.sort((a, b) => b.count - a.count);
    return candidates.length > MAX_CANDIDATES
      ? candidates.slice(0, MAX_CANDIDATES)
      : candidates;
  }

  // Mean signed contrast of foreground pixels inside a circle — the disc's
  // own brightness against the background, not its hand's.
  private contrastWithin(cx: number, cy: number, r: number): number {
    const x0 = Math.max(0, Math.floor(cx - r));
    const x1 = Math.min(this.width - 1, Math.ceil(cx + r));
    const y0 = Math.max(0, Math.floor(cy - r));
    const y1 = Math.min(this.height - 1, Math.ceil(cy + r));
    let sum = 0;
    let n = 0;
    for (let y = y0; y <= y1; y++) {
      for (let x = x0; x <= x1; x++) {
        const i = y * this.width + x;
        if (!this.foreground[i] || (x - cx) ** 2 + (y - cy) ** 2 > r * r)
          continue;
        sum += this.contrast[i];
        n++;
      }
    }
    return n ? sum / n : 0;
  }

  private pushHistory(frame: Uint8Array, t: number): void {
    this.previous.set(frame);
    const elapsed = t - this.lastHistoryT;
    if (this.warmedUp && elapsed >= 0 && elapsed < HISTORY_INTERVAL_S) return;
    this.lastHistoryT = t;
    this.history[this.historyHead].set(frame);
    this.historyHead = (this.historyHead + 1) % HISTORY_FRAMES;
    if (this.historyCount < HISTORY_FRAMES) this.historyCount++;
  }

  // Median and median absolute deviation over the history, for rows
  // [y0, y1).
  private refreshBackground(y0: number, y1: number): void {
    const { width, history, background, sigma } = this;
    const values = this.sortBuffer;
    const mid = HISTORY_FRAMES >> 1;
    for (let i = y0 * width; i < y1 * width; i++) {
      for (let k = 0; k < HISTORY_FRAMES; k++) {
        const v = history[k][i];
        let j = k - 1;
        while (j >= 0 && values[j] > v) {
          values[j + 1] = values[j];
          j--;
        }
        values[j + 1] = v;
      }
      const median = values[mid];
      // Median absolute deviation: the values are sorted, so distances
      // from the median grow outward on both sides — walk outward taking
      // the nearer side until the middle-ranked distance is reached.
      let lo = mid - 1;
      let hi = mid + 1;
      let mad = 0;
      for (let k = 0; k < mid; k++) {
        const dl = lo >= 0 ? median - values[lo] : 256;
        const dh = hi < HISTORY_FRAMES ? values[hi] - median : 256;
        if (dl <= dh) {
          mad = dl;
          lo--;
        } else {
          mad = dh;
          hi++;
        }
      }
      background[i] = median;
      sigma[i] = Math.min(MAX_SIGMA, Math.max(MIN_SIGMA, MAD_TO_SIGMA * mad));
    }
  }

  // Measures how far the picture moved against the background model (which
  // is aligned to the previous frame, so this is one frame's movement, but
  // without rounding errors adding up from frame to frame) and moves
  // the history, background and previous frame by the same amount. Newly
  // exposed edges take the current frame's values (so they read as
  // background, not as foreground).
  private compensateShake(frame: Uint8Array): void {
    let reference = this.previous;
    if (this.warmedUp) {
      const gain = this.estimateGain(frame);
      reference = this.reference;
      for (let i = 0; i < reference.length; i++)
        reference[i] = Math.min(255, gain * this.background[i] + 0.5);
    }
    const shift = estimateShiftPyramid(
      reference,
      frame,
      this.width,
      this.height,
      MAX_SHAKE_PX,
      this.halfPrev,
      this.halfCurr,
      this.foreground, // still the previous frame's
    );
    this.lastShift = shift ?? { dx: 0, dy: 0 };
    if (!shift || (shift.dx === 0 && shift.dy === 0)) return;
    const { dx, dy } = shift;
    this.cumulativeShift.x += dx;
    this.cumulativeShift.y += dy;

    for (const h of this.history) this.shiftInPlace(h, dx, dy, frame);
    this.shiftInPlace(this.previous, dx, dy, frame);
    this.shiftInPlace(this.background, dx, dy, frame);
    this.shiftInPlace(this.sigma, dx, dy, EXPOSED_SIGMA);
  }

  // a'(x, y) = a(x − dx, y − dy), row by row with block moves; pixels with
  // no source take the current frame's value (or a constant).
  private shiftInPlace(
    a: Uint8Array | Float32Array,
    dx: number,
    dy: number,
    fill: Uint8Array | number,
  ): void {
    const { width, height } = this;
    const fillRange = (from: number, to: number) => {
      if (typeof fill === "number") a.fill(fill, from, to);
      else a.set(fill.subarray(from, to), from);
    };
    const rows = dy > 0 ? height - 1 : 0;
    const step = dy > 0 ? -1 : 1;
    for (let k = 0, y = rows; k < height; k++, y += step) {
      const row = y * width;
      const sy = y - dy;
      if (sy < 0 || sy >= height) {
        fillRange(row, row + width);
        continue;
      }
      const src = sy * width;
      if (dx >= 0) {
        a.copyWithin(row + dx, src, src + width - dx);
        fillRange(row, row + Math.min(dx, width));
      } else {
        a.copyWithin(row, src - dx, src + width);
        fillRange(row + width + dx, row + width);
      }
    }
  }

  /** Median of frame/background over a pixel subset, ignoring clipped pixels. */
  private estimateGain(frame: Uint8Array): number {
    const histogram = this.gainHistogram;
    histogram.fill(0);
    let samples = 0;
    const n = this.width * this.height;
    for (let i = 0; i < n; i += GAIN_SAMPLE_STEP) {
      const value = frame[i];
      const bg = this.background[i];
      if (value < 6 || value > 249 || bg < 8) continue;
      const ratio = value / bg;
      if (ratio < GAIN_MIN || ratio >= GAIN_MAX) continue;
      histogram[
        Math.floor(((ratio - GAIN_MIN) / (GAIN_MAX - GAIN_MIN)) * GAIN_BINS)
      ]++;
      samples++;
    }
    if (samples < 100) return 1;
    let seen = 0;
    for (let b = 0; b < GAIN_BINS; b++) {
      seen += histogram[b];
      if (seen * 2 >= samples) {
        return GAIN_MIN + ((b + 0.5) / GAIN_BINS) * (GAIN_MAX - GAIN_MIN);
      }
    }
    return 1;
  }
}
