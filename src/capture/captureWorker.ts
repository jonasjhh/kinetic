import { measureMarker } from "../analysis/spin";
import { MotionDetector } from "../detection/motionDetector";
import {
  PassTracker,
  trackerConfigFor,
  type Rejection,
} from "../detection/passTracker";
import type {
  Candidate,
  PassDetection,
  RejectedBlob,
  TrackPoint,
} from "../detection/types";
import { emptyDebugStats, type DebugStats } from "../debug/types";
import { boxDownsample, median } from "../vision/image";
import { buildPassPayload, FrameRing } from "./frameRing";
import type {
  AnalyzeRequest,
  CaptureCommand,
  CaptureEvent,
  CaptureHealth,
  OverlayBlob,
} from "./messages";
import { MARKER_GUIDE_RADIUS } from "./markerGuide";
import { createLumaReader, frameSize } from "./readLuma";
import { workerScope as scope } from "./workerScope";

// Receives every camera frame, keeps the last ~40 in a ring buffer, runs
// the low-resolution detector and hands confirmed passes to the analysis
// worker. It never pauses: there is no cooldown, and analysis happens
// elsewhere, so a throw can't arrive while the pipeline is "busy".

const RING_CAPACITY = 40;
const DETECTION_LONG_SIDE = 320;
const MAX_STORED_LONG_SIDE = 1400;
const HEALTH_INTERVAL_MS = 500;
const OVERLAY_INTERVAL_MS = 100;
const PERIOD_WINDOW = 90;
const MAX_QUEUED_FRAMES = 2;

interface Geometry {
  rawWidth: number;
  rawHeight: number;
  storeFactor: number;
  width: number;
  height: number;
  detFactor: number;
  detWidth: number;
  detHeight: number;
  raw: Uint8Array | null;
  det: Uint8Array;
  ring: FrameRing;
  detector: MotionDetector;
  tracker: PassTracker;
}

const post = (event: CaptureEvent, transfer: Transferable[] = []) =>
  scope.postMessage(event, transfer);

const reader = createLumaReader();
let analysisPort: MessagePort | null = null;
let source: CaptureHealth["source"] = "track-processor";
let discDiameterM = 0.211;
let geometry: Geometry | null = null;
let frameCounter = 0;
let passId = 0;

let armed = false;
let armedAnnounced = false;
let overlayEnabled = false;
let lastOverlayPost = 0;
let markerCheckPending = false;
const brightnessRequests: number[] = [];

let lastTimestamp: number | null = null;
const periods: number[] = [];
let droppedFrames = 0;
let totalFrames = 0;
let processingSum = 0;
let processingCount = 0;
let lastHealthPost = 0;
let reportedError = false;

// Debug mode: same pipeline, plus per-frame candidates, tracker
// rejections and the frames of the most promising rejected track.
let debugMode = false;
let debugStats: DebugStats = emptyDebugStats();
let bestRejectedPoints = 1;
const candidateRing: {
  index: number;
  list: Candidate[];
  rejected: RejectedBlob[];
}[] = Array.from({ length: RING_CAPACITY }, () => ({
  index: -1,
  list: [],
  rejected: [],
}));
let resetsAtArm = 0;
const SNAPSHOT_FRAMES = 30;

const queue: VideoFrame[] = [];
let draining = false;

scope.onmessage = (e: MessageEvent<CaptureCommand>) => {
  const msg = e.data;
  switch (msg.type) {
    case "init":
      analysisPort = msg.analysisPort;
      discDiameterM = msg.discDiameterM;
      source = msg.source;
      if (msg.readable) void pump(msg.readable);
      break;
    case "frame":
      queue.push(msg.frame);
      while (queue.length > MAX_QUEUED_FRAMES) queue.shift()!.close();
      void drain();
      break;
    case "arm":
      armed = true;
      armedAnnounced = false;
      debugStats = emptyDebugStats();
      bestRejectedPoints = 1;
      resetsAtArm = geometry?.detector.resets ?? 0;
      geometry?.detector.reset();
      geometry?.tracker.reset();
      break;
    case "disarm":
      armed = false;
      geometry?.tracker.reset();
      break;
    case "config":
      discDiameterM = msg.discDiameterM;
      geometry?.tracker.setConfig(trackerConfigFor(discDiameterM));
      break;
    case "overlay":
      overlayEnabled = msg.enabled;
      break;
    case "markerCheck":
      markerCheckPending = true;
      break;
    case "brightness":
      brightnessRequests.push(msg.requestId);
      break;
    case "debug":
      debugMode = msg.enabled;
      if (geometry) geometry.detector.collectRejected = debugMode;
      break;
    case "snapshot":
      postSnapshot();
      break;
    case "resetHealth":
      droppedFrames = 0;
      totalFrames = 0;
      break;
  }
};

async function pump(readable: ReadableStream<VideoFrame>) {
  const r = readable.getReader();
  for (;;) {
    const { value, done } = await r.read();
    if (done) return;
    await processFrame(value);
  }
}

async function drain() {
  if (draining) return;
  draining = true;
  while (queue.length) await processFrame(queue.shift()!);
  draining = false;
}

async function processFrame(frame: VideoFrame) {
  const started = performance.now();
  try {
    const { width: rawWidth, height: rawHeight } = frameSize(frame);
    const g = ensureGeometry(rawWidth, rawHeight);
    const index = frameCounter++;
    const t = frame.timestamp;

    const target = g.raw ?? g.ring.slotFor(index);
    await reader.read(frame, target, rawWidth, rawHeight);
    frame.close(); // release the camera buffer as early as possible
    const stored = g.ring.slotFor(index);
    if (g.raw) {
      boxDownsample(g.raw, rawWidth, g.storeFactor, stored, g.width, g.height);
    }
    g.ring.commit(index, t);
    trackTiming(t);

    boxDownsample(stored, g.width, g.detFactor, g.det, g.detWidth, g.detHeight);
    const candidates = g.detector.process(g.det, t / 1e6);
    const shake = g.detector.cumulativeShift;
    g.ring.commit(index, t, {
      x: shake.x * g.detFactor,
      y: shake.y * g.detFactor,
    });
    if (debugMode) {
      // Kept for every frame, armed or not, so Stop can show what the
      // detector saw even when no track ever formed.
      const slot = candidateRing[index % RING_CAPACITY];
      slot.index = index;
      slot.list = candidates;
      slot.rejected = g.detector.lastRejected;
      if (armed) {
        debugStats.backgroundResets = g.detector.resets - resetsAtArm;
        for (const r of g.detector.lastRejected) {
          debugStats.blobsDiscarded[r.reason] =
            (debugStats.blobsDiscarded[r.reason] ?? 0) + 1;
        }
      }
    }

    if (armed && g.detector.warmedUp) {
      if (!armedAnnounced) {
        armedAnnounced = true;
        post({ type: "armed" });
      }
      if (debugMode) {
        debugStats.framesSeen++;
        debugStats.candidatesSeen += candidates.length;
      }
      for (const pass of g.tracker.update(index, t / 1e6, candidates)) {
        emitPass(g, pass);
        if (debugMode) {
          // Debug mode measures one throw, then stops.
          debugStats.accepted++;
          armed = false;
          break;
        }
      }
    }

    while (brightnessRequests.length) {
      post({
        type: "brightness",
        requestId: brightnessRequests.shift()!,
        meanLuma: g.detector.lastMeanLuma,
      });
    }

    const now = performance.now();
    if (overlayEnabled && now - lastOverlayPost > OVERLAY_INTERVAL_MS) {
      lastOverlayPost = now;
      const blobs: OverlayBlob[] = candidates.slice(0, 10).map((c) => ({
        x: (c.x + 0.5) / g.detWidth,
        y: (c.y + 0.5) / g.detHeight,
        d: (c.border ? c.major : c.minor) / g.detWidth,
      }));
      if (debugMode) {
        for (const r of g.detector.lastRejected.slice(0, 6)) {
          blobs.push({
            x: (r.x + 0.5) / g.detWidth,
            y: (r.y + 0.5) / g.detHeight,
            d: Math.max(r.minor, 2) / g.detWidth,
            rejected: r.reason,
          });
        }
      }
      post({ type: "overlay", blobs });
    }

    if (markerCheckPending) {
      markerCheckPending = false;
      const radius = MARKER_GUIDE_RADIUS * Math.min(g.width, g.height);
      const marker = measureMarker(
        stored,
        g.width,
        g.height,
        (g.width - 1) / 2,
        (g.height - 1) / 2,
        radius,
      );
      const score = marker
        ? Math.max(marker.bright.score, marker.dark.score)
        : 0;
      post({
        type: "markerCheck",
        result: { discFound: marker !== null, markerScore: score },
      });
    }
  } catch (err) {
    if (!reportedError) {
      reportedError = true;
      post({
        type: "error",
        message: err instanceof Error ? err.message : String(err),
      });
    }
  } finally {
    frame.close();
    processingSum += performance.now() - started;
    processingCount++;
    maybePostHealth();
  }
}

function ensureGeometry(rawWidth: number, rawHeight: number): Geometry {
  if (
    geometry &&
    geometry.rawWidth === rawWidth &&
    geometry.rawHeight === rawHeight
  ) {
    return geometry;
  }
  const storeFactor =
    Math.max(rawWidth, rawHeight) > MAX_STORED_LONG_SIDE ? 2 : 1;
  const width = Math.floor(rawWidth / storeFactor);
  const height = Math.floor(rawHeight / storeFactor);
  const detFactor = Math.max(
    1,
    // Rounded up, so the detection image never exceeds ~320 px a side.
    Math.ceil(Math.max(width, height) / DETECTION_LONG_SIDE - 0.1),
  );
  const detWidth = Math.floor(width / detFactor);
  const detHeight = Math.floor(height / detFactor);
  geometry = {
    rawWidth,
    rawHeight,
    storeFactor,
    width,
    height,
    detFactor,
    detWidth,
    detHeight,
    raw: storeFactor > 1 ? new Uint8Array(rawWidth * rawHeight) : null,
    det: new Uint8Array(detWidth * detHeight),
    ring: new FrameRing(width, height, RING_CAPACITY),
    detector: new MotionDetector(detWidth, detHeight),
    tracker: new PassTracker(
      trackerConfigFor(discDiameterM),
      detWidth,
      detHeight,
    ),
  };
  geometry.tracker.onRejected = onTrackRejected;
  geometry.detector.collectRejected = debugMode;
  armedAnnounced = false;
  return geometry;
}

function emitPass(g: Geometry, pass: Parameters<typeof buildPassPayload>[1]) {
  if (!analysisPort) return;
  const id = ++passId;
  const payload = buildPassPayload(
    g.ring,
    pass,
    id,
    g.detFactor,
    framePeriodUs(),
  );
  const transfer: Transferable[] = [
    ...payload.frames.map((f) => f.data.buffer as ArrayBuffer),
    ...payload.backgroundFrames.map((b) => b.buffer as ArrayBuffer),
  ];
  if (debugMode) {
    payload.candidates = candidatesFor(payload);
    payload.rejectedBlobs = rejectedBlobsFor(payload);
  }
  const request: AnalyzeRequest = {
    type: "analyze",
    payload,
    debug: debugMode,
  };
  analysisPort.postMessage(request, transfer);
}

function candidatesFor(payload: { frames: { frameIndex: number }[] }) {
  return payload.frames.map((f) => {
    const slot = candidateRing[f.frameIndex % RING_CAPACITY];
    return slot.index === f.frameIndex ? slot.list : [];
  });
}

function rejectedBlobsFor(payload: { frames: { frameIndex: number }[] }) {
  return payload.frames.map((f) => {
    const slot = candidateRing[f.frameIndex % RING_CAPACITY];
    return slot.index === f.frameIndex ? slot.rejected : [];
  });
}

// Debug: the last ~second of frames, regardless of whether anything was
// tracked, with the detector's accepted and discarded blobs.
function postSnapshot() {
  const g = geometry;
  if (!g) return;
  const frames: { t: number; frameIndex: number; data: Uint8Array }[] = [];
  for (let i = frameCounter - SNAPSHOT_FRAMES; i < frameCounter; i++) {
    const f = i >= 0 ? g.ring.get(i) : null;
    if (f) frames.push({ t: f.t, frameIndex: i, data: f.data.slice() });
  }
  if (frames.length === 0) return;
  const payload = {
    id: 0,
    width: g.width,
    height: g.height,
    detScale: g.detFactor,
    frames,
    backgroundFrames: [],
    detection: {
      points: [],
      firstFrame: frames[0].frameIndex,
      lastFrame: frames[frames.length - 1].frameIndex,
      diameterPx: 0,
      diametersPerSecond: 0,
    },
    framePeriodUs: framePeriodUs(),
  };
  post(
    {
      type: "debugCapture",
      capture: {
        kind: "snapshot",
        payload: {
          ...payload,
          candidates: candidatesFor(payload),
          rejectedBlobs: rejectedBlobsFor(payload),
        },
        rejection: null,
        outcome: null,
        trace: null,
      },
    },
    frames.map((f) => f.data.buffer as ArrayBuffer),
  );
}

// Every finished track the tracker turns down is counted; the frames of
// the longest one so far are sent to main, so a throw the tracker missed
// can still be inspected.
function onTrackRejected(points: TrackPoint[], rejection: Rejection) {
  if (!debugMode || !armed || !geometry) return;
  if (points.length < 2) {
    debugStats.singletons++;
    return;
  }
  debugStats.rejected[rejection.code] =
    (debugStats.rejected[rejection.code] ?? 0) + 1;
  if (points.length <= bestRejectedPoints) return;
  bestRejectedPoints = points.length;

  const detection: PassDetection = {
    points,
    firstFrame: points[0].frame,
    lastFrame: points[points.length - 1].frame,
    diameterPx: median(points.map((p) => p.d)),
    diametersPerSecond: 0,
  };
  const payload = buildPassPayload(
    geometry.ring,
    detection,
    0,
    geometry.detFactor,
    framePeriodUs(),
  );
  payload.candidates = candidatesFor(payload);
  payload.rejectedBlobs = rejectedBlobsFor(payload);
  post(
    {
      type: "debugCapture",
      capture: {
        kind: "rejectedTrack",
        payload,
        rejection,
        outcome: null,
        trace: null,
      },
    },
    [
      ...payload.frames.map((f) => f.data.buffer as ArrayBuffer),
      ...payload.backgroundFrames.map((b) => b.buffer as ArrayBuffer),
    ],
  );
}

function framePeriodUs(): number | null {
  return periods.length >= 10 ? median(periods) : null;
}

function trackTiming(t: number) {
  totalFrames++;
  if (lastTimestamp !== null) {
    const dt = t - lastTimestamp;
    if (dt > 0) {
      const period = framePeriodUs();
      if (period && dt > 1.5 * period) {
        droppedFrames += Math.round(dt / period) - 1;
      }
      periods.push(dt);
      if (periods.length > PERIOD_WINDOW) periods.shift();
    }
  }
  lastTimestamp = t;
}

function maybePostHealth() {
  const now = performance.now();
  if (now - lastHealthPost < HEALTH_INTERVAL_MS || !geometry) return;
  lastHealthPost = now;
  if (debugMode) post({ type: "debugStats", stats: debugStats });
  const period = framePeriodUs();
  post({
    type: "health",
    health: {
      fps: period ? 1e6 / period : 0,
      droppedFrames,
      totalFrames,
      meanLuma: geometry.detector.lastMeanLuma,
      width: geometry.rawWidth,
      height: geometry.rawHeight,
      processingMs: processingCount ? processingSum / processingCount : 0,
      source,
    },
  });
  processingSum = 0;
  processingCount = 0;
}
