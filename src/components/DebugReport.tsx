import { useEffect, useMemo, useRef, useState } from "react";
import type { FrameTrace } from "../analysis/types";
import {
  BLOB_REJECT_LABEL,
  REJECT_LABEL,
  type DebugCapture,
  type DebugStats,
} from "../debug/types";
import type { RejectCode } from "../detection/passTracker";
import type {
  BlobRejectReason,
  Candidate,
  RejectedBlob,
  TrackPoint,
} from "../detection/types";
import { colors, pillButton, secondaryButton } from "../ui/theme";

const CANVAS_WIDTH = 800;
const THUMB_FACTOR = 8;
const MARKER_VISIBLE_SCORE = 4;

const COLOR = {
  candidate: "rgba(200, 200, 200, 0.8)",
  discarded: "#ff3b3b",
  track: "#38e0c4",
  measured: "#f5c065",
  offPath: "#ff6b6b",
  predicted: "#ffffff",
  marker: "#ff4fd8",
  path: "rgba(56, 224, 196, 0.35)",
};

interface FrameView {
  index: number;
  frameIndex: number;
  tMs: number;
  data: Uint8Array;
  candidates: Candidate[];
  rejected: RejectedBlob[];
  point: TrackPoint | null;
  trace: FrameTrace | null;
}

// Shows the frames of one debug capture with everything each stage found
// drawn on top, so a detection can be checked by eye: is the circle on the
// disc, does it move from frame to frame, where did the analysis lose it.
export interface LabelledCapture {
  label: string;
  capture: DebugCapture;
}

export function DebugReport({
  captures,
  stats,
  formatSpeed,
  onSave,
  onClose,
}: {
  captures: LabelledCapture[];
  stats: DebugStats | null;
  formatSpeed: (mps: number) => string;
  onSave: (capture: DebugCapture) => void;
  onClose: () => void;
}) {
  const [tab, setTab] = useState(0);
  const capture = captures[Math.min(tab, captures.length - 1)]?.capture ?? null;
  const views = useMemo(() => (capture ? buildViews(capture) : []), [capture]);
  const [selected, setSelected] = useState(0);
  const [zoom, setZoom] = useState(true);
  useEffect(() => {
    // Start on the first frame where the track has a detection; a plain
    // snapshot is easier to read as whole frames.
    const first = views.findIndex((v) => v.point);
    setSelected(Math.max(0, first));
    setZoom(capture?.kind !== "snapshot");
  }, [views, capture]);

  const view = views[selected];

  return (
    <section style={styles.panel}>
      <div style={styles.header}>
        <h2 style={styles.h2}>Debug capture</h2>
        <button style={pillButton} onClick={onClose}>
          Close
        </button>
      </div>

      {captures.length > 1 && (
        <div style={styles.tabs}>
          {captures.map((c, i) => (
            <button
              key={c.label}
              onClick={() => setTab(i)}
              style={{ ...styles.tab, ...(i === tab ? styles.tabOn : null) }}
            >
              {c.label}
            </button>
          ))}
        </div>
      )}
      <Verdict capture={capture} formatSpeed={formatSpeed} />
      {stats && <StatsTable stats={stats} />}

      {capture && view && (
        <>
          <div style={styles.toolbar}>
            <button
              style={pillButton}
              disabled={selected === 0}
              onClick={() => setSelected((s) => s - 1)}
            >
              ◀
            </button>
            <span style={styles.frameLabel}>
              Frame {selected + 1}/{views.length} · {view.tMs.toFixed(1)} ms
            </span>
            <button
              style={pillButton}
              disabled={selected === views.length - 1}
              onClick={() => setSelected((s) => s + 1)}
            >
              ▶
            </button>
            <button style={pillButton} onClick={() => setZoom((z) => !z)}>
              {zoom ? "Full frame" : "Zoom"}
            </button>
          </div>

          <FrameCanvas
            capture={capture}
            views={views}
            view={view}
            zoom={zoom}
          />
          <FrameDetails view={view} />

          <div style={styles.thumbs}>
            {views.map((v, i) => (
              <Thumb
                key={v.frameIndex}
                view={v}
                width={capture.payload.width}
                height={capture.payload.height}
                selected={i === selected}
                onClick={() => setSelected(i)}
              />
            ))}
          </div>

          <Legend />
          <button
            style={{ ...secondaryButton, marginTop: "0.75rem" }}
            onClick={() => onSave(capture)}
          >
            Save recording (.kinetic)
          </button>
        </>
      )}
    </section>
  );
}

function buildViews(capture: DebugCapture): FrameView[] {
  const { payload, trace } = capture;
  const t0 = payload.frames[0]?.t ?? 0;
  return payload.frames.map((f, i) => {
    const ft = trace?.frames.find((x) => x.frameIndex === f.frameIndex) ?? null;
    return {
      index: i,
      frameIndex: f.frameIndex,
      tMs: ft ? ft.tMs : (f.t - t0) / 1000,
      data: f.data,
      candidates: payload.candidates?.[i] ?? [],
      rejected: payload.rejectedBlobs?.[i] ?? [],
      point:
        payload.detection.points.find((p) => p.frame === f.frameIndex) ?? null,
      trace: ft,
    };
  });
}

function Verdict({
  capture,
  formatSpeed,
}: {
  capture: DebugCapture | null;
  formatSpeed: (mps: number) => string;
}) {
  let tone: string = colors.warn;
  let text: string;
  if (capture?.kind === "snapshot") {
    text =
      "The last frames before you pressed Stop, with everything the detector saw: grey circles are moving blobs passed on to the tracker, red ones were discarded (the reason is written next to them).";
  } else if (!capture) {
    text =
      "No track lasting two or more frames was found. Either nothing moved over the camera, or the detector didn't see the disc — check the counts below.";
  } else if (capture.kind === "rejectedTrack") {
    const n = capture.payload.detection.points.length;
    text = `No throw accepted. The longest track (${n} detections) was rejected by the tracker: ${capture.rejection?.detail ?? "unknown"}.`;
  } else if (capture.outcome?.ok) {
    const o = capture.outcome;
    tone = colors.accent;
    text = `Measured ${formatSpeed(o.speedMps)}${
      o.spin ? `, ${Math.round(o.spin.rpm)} rpm (${o.spin.confidence})` : ""
    } · launch ${o.launchAngleDeg.toFixed(0)}° · height ${o.heightM.toFixed(2)} m · ${o.framesUsed} frames · ${o.confidence} confidence.${
      o.spinNote ? ` ${o.spinNote}` : ""
    }`;
  } else {
    text = `The tracker accepted the track, but the full-resolution analysis rejected it: ${
      capture.outcome && !capture.outcome.ok
        ? capture.outcome.reason
        : "unknown"
    }`;
  }
  return <p style={{ ...styles.verdict, borderColor: tone }}>{text}</p>;
}

export function StatsTable({ stats }: { stats: DebugStats }) {
  const rejected = Object.entries(stats.rejected) as [RejectCode, number][];
  const discarded = Object.entries(stats.blobsDiscarded) as [
    BlobRejectReason,
    number,
  ][];
  return (
    <div style={styles.stats}>
      {stats.backgroundResets > 0 && (
        <div style={{ color: colors.warn }}>
          Background restarted {stats.backgroundResets}× — the whole picture
          changed, so the phone moved. Lay it still on the ground.
        </div>
      )}
      {discarded.length > 0 && (
        <div>
          Blobs the detector discarded:{" "}
          {discarded
            .sort((a, b) => b[1] - a[1])
            .map(([r, n]) => `${n} ${BLOB_REJECT_LABEL[r]}`)
            .join(", ")}
        </div>
      )}
      <div>Frames analysed: {stats.framesSeen}</div>
      <div>Moving blobs passing the detector: {stats.candidatesSeen}</div>
      <div>Blobs never linked to a second frame: {stats.singletons}</div>
      <div>Tracks accepted: {stats.accepted}</div>
      {rejected.length > 0 && (
        <div style={{ marginTop: "0.3rem" }}>
          Tracks rejected:
          <ul style={styles.ul}>
            {rejected
              .sort((a, b) => b[1] - a[1])
              .map(([code, n]) => (
                <li key={code}>
                  {n} × {REJECT_LABEL[code]}
                </li>
              ))}
          </ul>
        </div>
      )}
    </div>
  );
}

function FrameDetails({ view }: { view: FrameView }) {
  const p = view.point;
  const t = view.trace;
  const m = t?.measurement;
  return (
    <div style={styles.details}>
      <div>
        <b>Detector:</b> {view.candidates.length} moving blob
        {view.candidates.length === 1 ? "" : "s"} passed
        {view.rejected.length > 0 &&
          `, ${view.rejected.length} discarded (${view.rejected
            .map((r) => BLOB_REJECT_LABEL[r.reason])
            .join(", ")})`}
        ;{" "}
        {p
          ? `track at (${p.x.toFixed(0)}, ${p.y.toFixed(0)}) det-px, ⌀ ${p.d.toFixed(1)}${p.border ? ", cut by image edge" : ""}`
          : "track not detected in this frame"}
      </div>
      {t && (
        <div>
          <b>Analysis:</b>{" "}
          {!t.predicted
            ? "path is outside the image here"
            : m
              ? `disc ⌀ ${m.diameter.toFixed(1)} px${m.border ? " (cut by edge)" : ""}${
                  m.attached
                    ? " (found by its rim: hand/arm attached or parts blending into the background)"
                    : ""
                }, ${
                  t.onPath ? "on the path" : "OFF the path"
                }${t.usedForSpeed ? ", used for speed" : ", not used"}`
              : t.fullyInView
                ? "NOTHING found although the disc should be fully in view"
                : "nothing found (disc only partly in view)"}
          {t.marker &&
            ` · marker ${t.marker.score >= MARKER_VISIBLE_SCORE ? "seen" : "weak"} (score ${t.marker.score.toFixed(1)})`}
        </div>
      )}
    </div>
  );
}

function FrameCanvas({
  capture,
  views,
  view,
  zoom,
}: {
  capture: DebugCapture;
  views: FrameView[];
  view: FrameView;
  zoom: boolean;
}) {
  const ref = useRef<HTMLCanvasElement | null>(null);
  const { width, height, detScale } = capture.payload;
  const toStored = (v: number) => (v + 0.5) * detScale - 0.5;

  // Zoom window: centred on what the stages found in this frame, sized to
  // a few disc diameters.
  const seedD =
    capture.trace?.seedDiameterPx ||
    capture.payload.detection.diameterPx * detScale;
  const focus = view.trace?.measurement
    ? { x: view.trace.measurement.cx, y: view.trace.measurement.cy }
    : view.point
      ? { x: toStored(view.point.x), y: toStored(view.point.y) }
      : (view.trace?.predicted ??
        nearestFocus(views, view, toStored) ??
        biggestBlob(view, toStored));
  const crop =
    zoom && focus
      ? cropAround(focus, Math.max(4 * seedD, 160), width, height)
      : null;
  const src = crop ?? { x: 0, y: 0, w: width, h: height };
  const canvasHeight = Math.round((CANVAS_WIDTH * src.h) / src.w);

  useEffect(() => {
    const canvas = ref.current;
    const ctx = canvas?.getContext("2d");
    if (!canvas || !ctx) return;
    ctx.imageSmoothingEnabled = !crop;
    ctx.drawImage(
      lumaCanvas(view.data, width, height),
      src.x,
      src.y,
      src.w,
      src.h,
      0,
      0,
      CANVAS_WIDTH,
      canvasHeight,
    );

    const s = CANVAS_WIDTH / src.w;
    const X = (x: number) => (x - src.x) * s;
    const Y = (y: number) => (y - src.y) * s;
    const circle = (
      x: number,
      y: number,
      d: number,
      color: string,
      lw: number,
      dash: number[] = [],
    ) => {
      ctx.beginPath();
      ctx.setLineDash(dash);
      ctx.strokeStyle = color;
      ctx.lineWidth = lw;
      ctx.arc(X(x), Y(y), Math.max(3, (d / 2) * s), 0, 2 * Math.PI);
      ctx.stroke();
      ctx.setLineDash([]);
    };

    // Whole track path across the capture.
    const pts = views.filter((v) => v.point).map((v) => v.point!);
    if (pts.length > 1) {
      ctx.beginPath();
      ctx.strokeStyle = COLOR.path;
      ctx.lineWidth = 3;
      pts.forEach((p, i) => {
        const fn = i === 0 ? ctx.moveTo : ctx.lineTo;
        fn.call(ctx, X(toStored(p.x)), Y(toStored(p.y)));
      });
      ctx.stroke();
    }

    ctx.font = "bold 22px sans-serif";
    for (const r of view.rejected) {
      circle(
        toStored(r.x),
        toStored(r.y),
        Math.max(r.minor, 2) * detScale,
        COLOR.discarded,
        2,
        [4, 4],
      );
      ctx.fillStyle = COLOR.discarded;
      ctx.fillText(
        BLOB_REJECT_LABEL[r.reason],
        X(toStored(r.x)) + 6,
        Y(toStored(r.y)) - 6,
      );
    }
    for (const c of view.candidates) {
      circle(
        toStored(c.x),
        toStored(c.y),
        (c.border ? c.major : c.minor) * detScale,
        COLOR.candidate,
        1.5,
      );
    }
    if (view.point) {
      const p = view.point;
      circle(
        toStored(p.x),
        toStored(p.y),
        p.d * detScale,
        COLOR.track,
        3,
        p.border ? [8, 6] : [],
      );
    }
    const t = view.trace;
    if (t?.predicted) {
      const { x, y } = t.predicted;
      ctx.strokeStyle = COLOR.predicted;
      ctx.lineWidth = 2;
      ctx.beginPath();
      ctx.moveTo(X(x) - 8, Y(y));
      ctx.lineTo(X(x) + 8, Y(y));
      ctx.moveTo(X(x), Y(y) - 8);
      ctx.lineTo(X(x), Y(y) + 8);
      ctx.stroke();
    }
    const m = t?.measurement;
    if (m) {
      const color = t?.onPath ? COLOR.measured : COLOR.offPath;
      circle(m.cx, m.cy, m.diameter, color, 2.5);
      ctx.fillStyle = color;
      ctx.beginPath();
      ctx.arc(X(m.cx), Y(m.cy), 3, 0, 2 * Math.PI);
      ctx.fill();
      if (t?.marker && t.marker.score >= MARKER_VISIBLE_SCORE) {
        const r = (m.diameter / 2) * s;
        ctx.strokeStyle = COLOR.marker;
        ctx.lineWidth = 3;
        ctx.beginPath();
        ctx.moveTo(X(m.cx), Y(m.cy));
        ctx.lineTo(
          X(m.cx) + r * Math.cos(t.marker.angle),
          Y(m.cy) + r * Math.sin(t.marker.angle),
        );
        ctx.stroke();
      }
    }
  });

  return (
    <canvas
      ref={ref}
      width={CANVAS_WIDTH}
      height={canvasHeight}
      style={{
        ...styles.canvas,
        aspectRatio: `${CANVAS_WIDTH} / ${canvasHeight}`,
      }}
    />
  );
}

function biggestBlob(
  view: FrameView,
  toStored: (v: number) => number,
): { x: number; y: number } | null {
  const all = [...view.candidates, ...view.rejected];
  if (all.length === 0) return null;
  const big = all.reduce((a, b) =>
    b.major * b.minor > a.major * a.minor ? b : a,
  );
  return { x: toStored(big.x), y: toStored(big.y) };
}

function nearestFocus(
  views: FrameView[],
  view: FrameView,
  toStored: (v: number) => number,
): { x: number; y: number } | null {
  let best: TrackPoint | null = null;
  let bestGap = Infinity;
  for (const v of views) {
    if (!v.point) continue;
    const gap = Math.abs(v.index - view.index);
    if (gap < bestGap) {
      bestGap = gap;
      best = v.point;
    }
  }
  return best ? { x: toStored(best.x), y: toStored(best.y) } : null;
}

function cropAround(
  c: { x: number; y: number },
  size: number,
  width: number,
  height: number,
) {
  const w = Math.min(size, width);
  const h = Math.min(size, height);
  return {
    x: Math.min(Math.max(0, c.x - w / 2), width - w),
    y: Math.min(Math.max(0, c.y - h / 2), height - h),
    w,
    h,
  };
}

// One reusable canvas holding the current frame as a grey image.
let scratch: HTMLCanvasElement | null = null;
function lumaCanvas(data: Uint8Array, width: number, height: number) {
  if (!scratch) scratch = document.createElement("canvas");
  if (scratch.width !== width || scratch.height !== height) {
    scratch.width = width;
    scratch.height = height;
  }
  const ctx = scratch.getContext("2d")!;
  const image = ctx.createImageData(width, height);
  const px = image.data;
  for (let i = 0, p = 0; i < data.length; i++, p += 4) {
    px[p] = px[p + 1] = px[p + 2] = data[i];
    px[p + 3] = 255;
  }
  ctx.putImageData(image, 0, 0);
  return scratch;
}

function Thumb({
  view,
  width,
  height,
  selected,
  onClick,
}: {
  view: FrameView;
  width: number;
  height: number;
  selected: boolean;
  onClick: () => void;
}) {
  const ref = useRef<HTMLCanvasElement | null>(null);
  const tw = Math.floor(width / THUMB_FACTOR);
  const th = Math.floor(height / THUMB_FACTOR);
  useEffect(() => {
    const ctx = ref.current?.getContext("2d");
    if (!ctx) return;
    const image = ctx.createImageData(tw, th);
    for (let y = 0; y < th; y++) {
      for (let x = 0; x < tw; x++) {
        const v = view.data[y * THUMB_FACTOR * width + x * THUMB_FACTOR];
        const p = (y * tw + x) * 4;
        image.data[p] = image.data[p + 1] = image.data[p + 2] = v;
        image.data[p + 3] = 255;
      }
    }
    ctx.putImageData(image, 0, 0);
  }, [view, tw, th, width]);

  const status = view.trace?.measurement
    ? view.trace.onPath
      ? COLOR.measured
      : COLOR.offPath
    : view.point
      ? COLOR.track
      : "transparent";
  return (
    <button
      onClick={onClick}
      style={{
        ...styles.thumb,
        outlineColor: selected ? colors.text : "transparent",
      }}
    >
      <canvas ref={ref} width={tw} height={th} style={styles.thumbCanvas} />
      <span style={{ ...styles.thumbDot, background: status }} />
    </button>
  );
}

function Legend() {
  const item = (color: string, label: string) => (
    <span style={styles.legendItem}>
      <span style={{ ...styles.legendSwatch, background: color }} />
      {label}
    </span>
  );
  return (
    <div style={styles.legend}>
      {item(COLOR.candidate, "moving blob passed on (detector)")}
      {item(COLOR.discarded, "blob discarded by the detector")}
      {item(COLOR.track, "track (dashed: cut by edge)")}
      {item(COLOR.predicted, "+ predicted path position")}
      {item(COLOR.measured, "disc measured at full res")}
      {item(COLOR.offPath, "measured, but off the path")}
      {item(COLOR.marker, "spin marker angle")}
    </div>
  );
}

const styles: Record<string, React.CSSProperties> = {
  panel: {
    marginTop: "1rem",
    padding: "0.75rem",
    borderRadius: 12,
    background: colors.panel,
  },
  header: {
    display: "flex",
    justifyContent: "space-between",
    alignItems: "center",
  },
  h2: { margin: 0, fontSize: "1.05rem" },
  verdict: {
    margin: "0.6rem 0",
    padding: "0.5rem 0.65rem",
    borderLeft: "4px solid",
    background: colors.background,
    fontSize: "0.88rem",
    lineHeight: 1.4,
  },
  stats: { fontSize: "0.8rem", color: colors.muted, lineHeight: 1.45 },
  ul: { margin: "0.15rem 0 0", paddingLeft: "1.2rem" },
  toolbar: {
    display: "flex",
    alignItems: "center",
    gap: "0.4rem",
    margin: "0.75rem 0 0.4rem",
  },
  frameLabel: { flex: 1, textAlign: "center", fontSize: "0.85rem" },
  canvas: {
    width: "100%",
    display: "block",
    borderRadius: 6,
    background: "#000",
  },
  details: {
    fontSize: "0.8rem",
    color: colors.muted,
    lineHeight: 1.45,
    marginTop: "0.4rem",
  },
  thumbs: {
    display: "flex",
    gap: 4,
    overflowX: "auto",
    marginTop: "0.6rem",
    paddingBottom: 4,
  },
  thumb: {
    position: "relative",
    padding: 0,
    border: "none",
    background: "none",
    outline: "2px solid",
    outlineOffset: 1,
    borderRadius: 3,
    flexShrink: 0,
  },
  thumbCanvas: { display: "block", height: 64, width: "auto", borderRadius: 3 },
  thumbDot: {
    position: "absolute",
    top: 3,
    right: 3,
    width: 8,
    height: 8,
    borderRadius: "50%",
  },
  tabs: { display: "flex", gap: 4, flexWrap: "wrap", marginTop: "0.5rem" },
  tab: {
    padding: "0.35rem 0.7rem",
    borderRadius: 999,
    border: `1px solid ${colors.border}`,
    background: "transparent",
    color: colors.muted,
    fontSize: "0.8rem",
  },
  tabOn: { color: colors.text, borderColor: colors.accent },
  legend: {
    display: "flex",
    flexWrap: "wrap",
    gap: "0.3rem 0.8rem",
    marginTop: "0.6rem",
    fontSize: "0.75rem",
    color: colors.muted,
  },
  legendItem: { display: "inline-flex", alignItems: "center", gap: 4 },
  legendSwatch: {
    width: 10,
    height: 10,
    borderRadius: 2,
    display: "inline-block",
  },
};
