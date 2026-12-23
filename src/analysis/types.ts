import type {
  Candidate,
  PassDetection,
  RejectedBlob,
} from "../detection/types";
import type { DiscMeasurement } from "./measureDisc";
import type { MarkerReading, SpinResult } from "./spin";

export type ThrowType = "rhbh" | "rhfh" | "lhbh" | "lhfh";

/** Everything the analysis needs about one detected pass. */
export interface PassPayload {
  id: number;
  width: number; // stored-frame resolution
  height: number;
  detScale: number; // stored px per detection px
  frames: { t: number; frameIndex: number; data: Uint8Array }[]; // t in µs
  backgroundFrames: Uint8Array[];
  detection: PassDetection; // detection-resolution coordinates
  framePeriodUs: number | null;
  // Hand-held phone: camera shake accumulated up to each frame (stored px),
  // as measured by the detector. Absent in older recordings.
  cameraShift?: { x: number; y: number }[];
  backgroundShift?: { x: number; y: number }[];
  // Debug mode only: the detector's candidates in each of `frames`
  // (detection-resolution coordinates).
  candidates?: Candidate[][];
  rejectedBlobs?: RejectedBlob[][]; // blobs the detector discarded, and why
}

export interface AnalysisConfig {
  discDiameterM: number;
  // Field of view across the image's long side; gives the focal length,
  // which only affects the (small) vertical speed component.
  fovLongSideDeg: number;
  throwType: ThrowType;
  // Exposure time of each frame when the camera reports it; needed to tell
  // a motion-blurred disc from a tilted one. Null or absent: unknown.
  exposureS?: number | null;
}

/** What the analysis did with each frame — recorded for debug mode. */
export interface FrameTrace {
  frameIndex: number;
  tMs: number;
  // Where the detector's track puts the disc centre (stored px); null when
  // that is outside the image.
  predicted: { x: number; y: number } | null;
  fullyInView: boolean;
  measurement: DiscMeasurement | null;
  onPath: boolean; // measurement close to the prediction
  usedForSpeed: boolean;
  marker: MarkerReading | null;
}

export interface AnalysisTrace {
  frames: FrameTrace[];
  seedDiameterPx: number;
}

export type Confidence = "high" | "medium" | "low";

export interface PassResult {
  ok: true;
  speedMps: number;
  horizontalSpeedMps: number;
  verticalSpeedMps: number;
  launchAngleDeg: number;
  headingDeg: number;
  heightM: number;
  framesUsed: number;
  confidence: Confidence;
  spin: SpinResult | null;
  spinNote: string | null;
}

export interface PassFailure {
  ok: false;
  reason: string;
}

export type PassOutcome = PassResult | PassFailure;

export function expectedSpinSign(throwType: ThrowType): 1 | -1 {
  // Seen from above, a right-hand backhand and a left-hand forehand spin
  // clockwise. Clockwise from above is counter-clockwise in the upward-
  // looking camera image, i.e. a negative rate in image coordinates.
  return throwType === "rhbh" || throwType === "lhfh" ? -1 : 1;
}

export function focalLengthPx(
  width: number,
  height: number,
  fovLongSideDeg: number,
): number {
  const halfFov = (fovLongSideDeg * Math.PI) / 360;
  return Math.max(width, height) / 2 / Math.tan(halfFov);
}
