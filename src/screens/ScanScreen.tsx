import { useCallback, useEffect, useMemo, useState } from "react";
import { controlSupport } from "../camera/cameraControls";
import { useCamera } from "../camera/useCamera";
import type { MarkerCheck } from "../capture/messages";
import { CameraView } from "../components/CameraView";
import {
  DebugReport,
  StatsTable,
  type LabelledCapture,
} from "../components/DebugReport";
import type { DebugCapture } from "../debug/types";
import { SetupChecks } from "../components/SetupChecks";
import { ThrowList } from "../components/ThrowList";
import { useDeviceTilt } from "../device/useDeviceTilt";
import { useScanSession, type ScanPhase } from "../scan/useScanSession";
import { downloadRecording } from "../recording/download";
import { encodeRecording } from "../recording/passRecording";
import type { ScanMode, Settings } from "../settings/settings";
import { colors, help, page, pillButton, primaryButton } from "../ui/theme";

const MARKER_POLL_MS = 300;

const PHASE_TEXT: Record<ScanPhase, string> = {
  idle: "Ready to start. Follow the setup guide if this is your first time.",
  countdown: "Place the phone camera-up…",
  locking: "Locking camera focus and exposure…",
  warming: "Learning the background — keep still…",
  ready: "Watching for throws. Results are spoken aloud.",
};

export function ScanScreen({
  settings,
  update,
  onOpenSettings,
  onOpenGuide,
}: {
  settings: Settings;
  update: (patch: Partial<Settings>) => void;
  onOpenSettings: () => void;
  onOpenGuide: () => void;
}) {
  const camera = useCamera();
  const tilt = useDeviceTilt();
  const session = useScanSession({
    track: camera.track,
    videoRef: camera.videoRef,
    settings,
    tilt,
  });
  const { pipeline, phase } = session;
  const scanning = phase !== "idle";

  const [markerChecking, setMarkerChecking] = useState(false);
  const [marker, setMarker] = useState<MarkerCheck | null>(null);

  const support = useMemo(
    () => (camera.track ? controlSupport(camera.track) : null),
    [camera.track],
  );
  const standalone = useMemo(
    () =>
      window.matchMedia("(display-mode: standalone)").matches ||
      window.matchMedia("(display-mode: fullscreen)").matches,
    [],
  );

  // Show detected blobs on the preview whenever it can be seen — in debug
  // mode also while scanning, since you may be watching the screen.
  const { setOverlay, checkMarker } = pipeline;
  useEffect(() => {
    if (!camera.track) return;
    setOverlay(!scanning || session.debug);
  }, [camera.track, scanning, session.debug, setOverlay]);

  useEffect(() => {
    if (!markerChecking) return;
    let cancelled = false;
    const poll = async () => {
      while (!cancelled) {
        const result = await checkMarker();
        if (cancelled) return;
        setMarker((prev) =>
          prev && prev.markerScore >= 4 && result.markerScore < 4
            ? prev
            : result,
        );
        await new Promise((r) => setTimeout(r, MARKER_POLL_MS));
      }
    };
    void poll();
    return () => {
      cancelled = true;
    };
  }, [markerChecking, checkMarker]);

  const saveLastPass = useCallback(async () => {
    const buffer = await pipeline.exportLastPass();
    if (buffer) downloadRecording(buffer);
  }, [pipeline]);

  const debugCaptures: LabelledCapture[] = [
    session.debugCapture && {
      label: session.debugCapture.outcome?.ok
        ? "Measured throw"
        : "Accepted track",
      capture: session.debugCapture,
    },
    session.nearMiss && {
      label: "Longest rejected track",
      capture: session.nearMiss,
    },
    session.snapshot && {
      label: "Last second before Stop",
      capture: session.snapshot,
    },
  ].filter((c): c is LabelledCapture => !!c);
  const saveDebugCapture = (capture: DebugCapture) => {
    downloadRecording(
      encodeRecording({
        payload: capture.payload,
        config: session.analysisConfig,
        outcome: capture.outcome,
      }),
    );
  };

  const toggleScan = () => {
    if (scanning) {
      session.stop();
    } else {
      setMarkerChecking(false);
      void session.start();
    }
  };

  return (
    <main style={page}>
      <div style={styles.header}>
        <h1 style={styles.h1}>Kinetic</h1>
        <div style={styles.headerButtons}>
          <button style={pillButton} onClick={onOpenGuide}>
            Guide
          </button>
          <button
            style={pillButton}
            onClick={onOpenSettings}
            disabled={scanning}
          >
            Settings
          </button>
        </div>
      </div>

      {camera.status === "error" && <p style={styles.error}>{camera.error}</p>}
      {pipeline.error && (
        <p style={styles.error}>Capture error: {pipeline.error}</p>
      )}

      <CameraView
        videoRef={camera.videoRef}
        aspect={pipeline.health ?? camera.settings}
        blobs={pipeline.overlay}
        showMarkerGuide={markerChecking}
      />

      <p style={styles.status}>
        {phase === "countdown"
          ? `${PHASE_TEXT.countdown} ${session.countdown}`
          : phase === "ready" && session.debug
            ? "Debug: watching for one throw. It stops after the first one."
            : PHASE_TEXT[phase]}
      </p>

      <div style={styles.modes} role="radiogroup" aria-label="Mode">
        {(["continuous", "debug"] as ScanMode[]).map((m) => (
          <button
            key={m}
            role="radio"
            aria-checked={settings.mode === m}
            disabled={scanning}
            onClick={() => {
              session.clearDebug();
              update({ mode: m });
            }}
            style={{
              ...styles.mode,
              ...(settings.mode === m ? styles.modeOn : null),
            }}
          >
            {m === "continuous" ? "Continuous" : "Debug (one throw)"}
          </button>
        ))}
      </div>

      <button
        style={{
          ...primaryButton,
          background: scanning ? colors.bad : colors.accent,
        }}
        onClick={toggleScan}
        disabled={camera.status !== "ready"}
      >
        {scanning ? (session.debug ? "Stop and show frames" : "Stop") : "Start"}
      </button>

      {session.debug && scanning && (
        <div style={styles.live}>
          <p style={styles.liveHelp}>
            Grey circles: moving blobs passed to the tracker. Red: blobs the
            detector discarded, with the reason. Testing by hand: holding the
            phone is fine. Wave the disc up and down the screen (along the
            phone's long side), about 50 cm or more from the camera — sideways
            it fills too much of the narrow picture to be tracked.
          </p>
          {pipeline.debugStats && <StatsTable stats={pipeline.debugStats} />}
        </div>
      )}

      {!session.debug && (
        <ThrowList
          throws={session.throws}
          formatSpeed={session.formatSpeed}
          onSaveLast={() => void saveLastPass()}
        />
      )}
      {session.debug && session.debugDone && !scanning && (
        <DebugReport
          captures={debugCaptures}
          stats={pipeline.debugStats}
          formatSpeed={session.formatSpeed}
          onSave={saveDebugCapture}
          onClose={session.clearDebug}
        />
      )}

      <SetupChecks
        health={pipeline.health}
        support={support}
        controls={session.controls}
        tilt={tilt}
        wakeLockSupported={"wakeLock" in navigator}
        standalone={standalone}
        marker={marker}
        markerChecking={markerChecking}
        onToggleMarkerCheck={() => {
          setMarker(null);
          setMarkerChecking((v) => !v);
        }}
      />
      {!scanning && (
        <p style={help}>
          Wave a disc over the camera — a circle marks each moving object the
          detector sees.
        </p>
      )}
    </main>
  );
}

const styles: Record<string, React.CSSProperties> = {
  header: {
    display: "flex",
    justifyContent: "space-between",
    alignItems: "center",
  },
  headerButtons: { display: "flex", gap: "0.5rem" },
  h1: { margin: 0 },
  error: { color: colors.bad },
  modes: { display: "flex", gap: "0.4rem", marginBottom: "0.75rem" },
  mode: {
    flex: 1,
    padding: "0.5rem",
    borderRadius: 999,
    border: `1px solid ${colors.border}`,
    background: "transparent",
    color: colors.muted,
    fontSize: "0.9rem",
  },
  modeOn: {
    background: colors.panel,
    color: colors.text,
    borderColor: colors.accent,
  },
  live: {
    marginTop: "0.75rem",
    padding: "0.6rem 0.75rem",
    borderRadius: 12,
    background: colors.panel,
  },
  liveHelp: {
    margin: "0 0 0.4rem",
    fontSize: "0.8rem",
    color: colors.muted,
    lineHeight: 1.4,
  },
  status: { textAlign: "center", color: colors.muted, margin: "0.75rem 0" },
};
