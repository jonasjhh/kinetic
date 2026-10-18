import type {
  AnalysisTrace,
  PassOutcome,
  PassPayload,
} from "../analysis/types";
import type { RejectCode, Rejection } from "../detection/passTracker";
import type { BlobRejectReason } from "../detection/types";

// Debug mode runs exactly the same pipeline as continuous mode; these are
// the extra records it collects so each stage can be inspected.

/** Frames of one track plus what each stage made of them. */
export interface DebugCapture {
  // "analyzed": the tracker accepted the track and the full analysis ran.
  // "rejectedTrack": the tracker turned it down; `rejection` says why.
  // "snapshot": simply the last frames before Stop, with whatever the
  // detector saw in them.
  kind: "analyzed" | "rejectedTrack" | "snapshot";
  payload: PassPayload; // includes the detector's candidates per frame
  rejection: Rejection | null;
  outcome: PassOutcome | null;
  trace: AnalysisTrace | null;
}

/** Running counts for the current debug session. */
export interface DebugStats {
  framesSeen: number;
  candidatesSeen: number; // moving blobs that passed the detector's filters
  singletons: number; // blobs never linked to a second frame
  rejected: Partial<Record<RejectCode, number>>; // tracks of ≥2 detections
  accepted: number;
  blobsDiscarded: Partial<Record<BlobRejectReason, number>>; // by the detector
  backgroundResets: number; // the whole picture changed: the phone moved
}

export function emptyDebugStats(): DebugStats {
  return {
    framesSeen: 0,
    candidatesSeen: 0,
    singletons: 0,
    rejected: {},
    accepted: 0,
    blobsDiscarded: {},
    backgroundResets: 0,
  };
}

export const BLOB_REJECT_LABEL: Record<BlobRejectReason, string> = {
  small: "too small",
  large: "too large",
  elongated: "too long and thin",
  ragged: "ragged, not disc-shaped",
  static: "not moving",
};

export const REJECT_LABEL: Record<RejectCode, string> = {
  "too-few": "seen in too few frames",
  gaps: "missed frames mid-track",
  "never-full": "never fully in view",
  size: "size changed between frames",
  speed: "speed not plausible for a disc",
  "barely-moved": "barely moved",
  "not-straight": "path not straight",
  "appeared-mid": "appeared mid-image",
  "vanished-mid": "vanished mid-image",
  "short-path": "covered too little of the view",
};
