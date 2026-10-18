# Kinetic

A PWA that measures a disc golf throw's speed and spin: the phone lies on
the ground, camera up, and the disc flies over it. Android (Chrome) first.

## How it works

- **Capture** (`src/capture/`): every camera frame goes, with its capture
  timestamp, to a worker via `MediaStreamTrackProcessor` (fallback:
  `requestVideoFrameCallback`). The last ~40 greyscale frames stay in a ring
  buffer. Nothing pauses, so no throw is missed.
- **Detection** (`src/detection/`): an adaptive background model with
  exposure-gain correction finds every moving blob. A constant-velocity
  tracker accepts only straight, disc-sized tracks moving 4–45 m/s, measured
  in disc diameters per second, so no calibration is needed.
- **Analysis** (`src/analysis/`, separate worker): full-resolution disc
  silhouettes, then a blur-free diameter (width across the motion), then
  speed from `p = (u − cu)/d`, `q = (v − cv)/d`, which are linear in time and
  need no focal length. Spin comes from a tape marker's angle across frames,
  resolved with a coherence search that handles aliasing.
- **Setup** (`src/screens/SetupGuideScreen.tsx`, `src/components/SetupChecks.tsx`):
  a guide on first launch, live checks (fps, dropped frames, camera
  controls, level, marker), and spoken results and warnings while the phone
  lies screen-down.

## Modes

- **Continuous**: measures throw after throw with the phone left on the
  ground; results are spoken and listed.
- **Debug (one throw)**: the same pipeline, but it stops after the first
  throw and shows its frames. Each frame shows the detector's moving blobs,
  the track, the predicted path position, the full-resolution disc
  measurement and the spin marker. It also shows why the tracker or the
  analysis rejected a track, and counts for the whole session. If no throw
  is accepted, it shows the longest track the tracker turned down. While it
  runs, the preview marks every moving blob: grey if passed on to the
  tracker, red with the reason if the detector discarded it. "Stop and show
  frames" always shows the last second before Stop, so you can see what the
  detector saw even when nothing was tracked.

The phone can also be held in the hand for testing indoors. Camera shake is
measured each frame and compensated for, the background model is a
shake-aligned per-pixel median of recent frames, and the disc is found by
fitting a circle to its visible rim, so a hand or arm attached to it, or
parts blending into the background, don't throw the measurement off. Wave
the disc along the phone's long side, about 50 cm or more away.

## Tests

    pnpm test

The tests render synthetic throws and run them through the full pipeline.
Real passes saved from the app ("Save last detection", which also keeps
rejected ones) can go in `recordings/`
and are replayed through the analysis as well.

Frontend + integrations for phone sensors and camera. Extracted from the
`medisc` monorepo into its own repo — separate Cloudflare Worker, separate
deploy pipeline, no shared database or identity system.

## Stack

- React 18 + TypeScript, built with Vite
- Cloudflare Workers (static assets + a minimal Hono API), no D1/database yet
- pnpm as the package manager (own lockfile, independent of the repo root)

## Getting started

    pnpm install
    pnpm dev

## Local development

Run the Worker and the Vite dev server side by side — Vite proxies `/api/*`
to `http://localhost:8788`:

    pnpm worker:dev   # terminal 1
    pnpm dev          # terminal 2

## Deploying

    pnpm worker:deploy

Pushing to `main` also triggers `.github/workflows/deploy.yml` automatically.
It needs its own `CLOUDFLARE_API_TOKEN` / `CLOUDFLARE_ACCOUNT_ID` repository
secrets configured on this repo (GitHub Actions secrets are per-repo, so the
ones on `medisc` are not visible here).

## Notes

- Deploys to `kinetic.<account>.workers.dev` — no custom domain/DNS setup.
  Camera (`getUserMedia`) and motion sensor (`DeviceMotionEvent`/
  `DeviceOrientationEvent`) browser APIs require a secure context, which this
  URL already satisfies.
