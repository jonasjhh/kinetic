import { describe, expect, it } from "vitest";
import { judgePass } from "../discEvidence";

const clean = {
  found: 8,
  missing: 0,
  sizeSpread: 1.05,
  residualM: 0.01,
  pathAngleDeg: 3,
};

describe("judgePass", () => {
  it("accepts a clean pass", () => {
    expect(judgePass(clean).ok).toBe(true);
    expect(judgePass({ ...clean, found: 3 }).ok).toBe(true);
  });

  it("forgives a single flaw", () => {
    expect(judgePass({ ...clean, missing: 1 }).ok).toBe(true);
    expect(judgePass({ ...clean, sizeSpread: 1.4 }).ok).toBe(true);
    expect(judgePass({ ...clean, residualM: 0.09 }).ok).toBe(true);
  });

  it("rejects a short chain with nothing before or after it", () => {
    expect(judgePass({ ...clean, found: 3, missing: 2 }).ok).toBe(false);
    expect(judgePass({ ...clean, found: 5, missing: 1 }).ok).toBe(false);
  });

  it("rejects several flaws together, or one extreme one", () => {
    expect(judgePass({ ...clean, sizeSpread: 1.45, residualM: 0.09 }).ok).toBe(
      false,
    );
    expect(judgePass({ ...clean, sizeSpread: 2 }).ok).toBe(false);
    expect(judgePass({ ...clean, pathAngleDeg: 75 }).ok).toBe(false);
  });
});
