// Decides whether a tracked object behaved like a disc. Real footage has the
// odd unclear frame, a hand in the way or a wobble, so no single flaw is a
// veto: what speaks for a disc is weighed against what speaks against it.

export interface PassObservations {
  // Frames in which the path puts the disc fully in view: where it was
  // indeed found, and where it wasn't.
  found: number;
  missing: number;
  sizeSpread: number; // largest / smallest apparent diameter
  residualM: number; // scatter around a straight line
  pathAngleDeg: number; // away from level
}

export type Verdict = { ok: true } | { ok: false; reason: string };

// A chance alignment of unrelated blobs is found in a few frames and has
// nothing before or after them. So a missing frame weighs more than a found
// one, but a disc seen in many frames can afford a few.
const MISSING_WEIGHT = 2.5;
const MIN_PRESENCE = 2.6;

// How disc-like the measurements are: each scores +1 up to `good`, 0 at
// `neutral`, and falls on at the same rate beyond.
const MIN_SCORE = -3;
const MIN_TOTAL = 1; // of 3

function score(value: number, good: number, neutral: number): number {
  const s = (neutral - value) / (neutral - good);
  return Math.max(MIN_SCORE, Math.min(1, s));
}

export function judgePass(o: PassObservations): Verdict {
  if (o.missing > 0 && o.found - MISSING_WEIGHT * o.missing < MIN_PRESENCE) {
    return {
      ok: false,
      reason: "The object vanished mid-flight — not a disc.",
    };
  }
  const scores: [number, string][] = [
    [
      score(o.sizeSpread, 1.1, 1.35),
      "Its size changed too much between frames to be one disc.",
    ],
    [score(o.residualM, 0.02, 0.08), "Not a straight flight path."],
    [
      score(Math.abs(o.pathAngleDeg), 25, 45),
      `Path ${o.pathAngleDeg.toFixed(0)}° from level — not a disc flying past.`,
    ],
  ];
  const total = scores.reduce((sum, [s]) => sum + s, 0);
  if (total >= MIN_TOTAL) return { ok: true };
  scores.sort((a, b) => a[0] - b[0]);
  return { ok: false, reason: scores[0][1] };
}
