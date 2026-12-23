import type { PassDetection } from "../detection/types";
import type { PassPayload } from "../analysis/types";

interface Slot {
  data: Uint8Array;
  t: number; // µs
  index: number; // capture frame counter, -1 = empty
  // Camera shake accumulated up to this frame, stored px (hand-held).
  shift: { x: number; y: number };
}

// Fixed-size ring of greyscale frames, allocated once. The most recent
// ~0.5–1s of video is always held, so when a pass is confirmed (a couple
// of frames after the disc has left) every frame of it — plus clean frames
// from just before it — is still available at full resolution.
export class FrameRing {
  readonly width: number;
  readonly height: number;
  readonly capacity: number;
  private slots: Slot[];

  constructor(width: number, height: number, capacity: number) {
    this.capacity = capacity;
    this.width = width;
    this.height = height;
    this.slots = Array.from({ length: capacity }, () => ({
      data: new Uint8Array(width * height),
      t: 0,
      index: -1,
      shift: { x: 0, y: 0 },
    }));
  }

  /** The buffer to write frame `index` into; commit() after filling it. */
  slotFor(index: number): Uint8Array {
    return this.slots[index % this.slots.length].data;
  }

  commit(index: number, t: number, shift = { x: 0, y: 0 }): void {
    const slot = this.slots[index % this.slots.length];
    slot.index = index;
    slot.t = t;
    slot.shift = { x: shift.x, y: shift.y };
  }

  get(
    index: number,
  ): { data: Uint8Array; t: number; shift: { x: number; y: number } } | null {
    const slot = this.slots[index % this.slots.length];
    return slot.index === index ? slot : null;
  }
}

const BACKGROUND_GAP = 3; // frames skipped right before the pass
const BACKGROUND_FRAMES = 8;

/** Copies the frames of a pass (and a few before it) out of the ring. */
export function buildPassPayload(
  ring: FrameRing,
  detection: PassDetection,
  id: number,
  detScale: number,
  framePeriodUs: number | null,
): PassPayload {
  const frames: PassPayload["frames"] = [];
  const cameraShift: { x: number; y: number }[] = [];
  for (let i = detection.firstFrame - 1; i <= detection.lastFrame + 1; i++) {
    const f = ring.get(i);
    if (!f) continue;
    frames.push({ t: f.t, frameIndex: i, data: f.data.slice() });
    cameraShift.push(f.shift);
  }
  const backgroundFrames: Uint8Array[] = [];
  const backgroundShift: { x: number; y: number }[] = [];
  // Spread over everything still buffered from before the pass: just before
  // it, a disc waved by hand is turning and hardly moves, so consecutive
  // frames would all show it in the same place.
  const end = detection.firstFrame - BACKGROUND_GAP;
  const available: number[] = [];
  for (let i = Math.max(0, end - ring.capacity); i <= end; i++) {
    if (ring.get(i)) available.push(i);
  }
  const step = Math.max(1, available.length / BACKGROUND_FRAMES);
  for (let k = available.length - 1; k >= 0; k -= step) {
    const f = ring.get(available[Math.round(k)])!;
    backgroundFrames.push(f.data.slice());
    backgroundShift.push(f.shift);
  }
  return {
    id,
    width: ring.width,
    height: ring.height,
    detScale,
    frames,
    backgroundFrames,
    detection,
    framePeriodUs,
    cameraShift,
    backgroundShift,
  };
}
