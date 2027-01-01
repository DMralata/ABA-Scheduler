import { describe, it, expect } from "vitest";
import { estimateDriveMinutes, fillUnknownDriveTimes, coordOf, ROAD_FACTOR } from "@/lib/scheduler/driveEstimate";

// Raleigh and Durham, NC city centres: ~37 km apart in a straight line.
const RALEIGH = { lat: 35.7796, lng: -78.6382 };
const DURHAM  = { lat: 35.9940, lng: -78.8986 };

describe("estimateDriveMinutes", () => {
  it("is cautious: straight line × road factor at 35 mph, rounded up", () => {
    const minutes = estimateDriveMinutes(RALEIGH, DURHAM);
    // ~33 km straight → ×1.3 ≈ 43 km at 56 km/h ≈ 46 min
    expect(ROAD_FACTOR).toBe(1.3);
    expect(minutes).toBeGreaterThanOrEqual(40);
    expect(minutes).toBeLessThanOrEqual(55);
    expect(Number.isInteger(minutes)).toBe(true);
  });

  it("is at least 1 minute for two distinct points, even very close ones", () => {
    expect(estimateDriveMinutes(RALEIGH, { lat: 35.7797, lng: -78.6382 })).toBe(1);
  });
});

describe("fillUnknownDriveTimes", () => {
  const coords = new Map([
    ["p1", RALEIGH],
    ["c1", DURHAM],
    ["c2", { lat: 35.7800, lng: -78.6400 }],
    ["c3", null],
  ]);

  it("fills unknown (0 or missing) pairs that have coordinates at both ends", () => {
    const m: Record<string, Record<string, number>> = { p1: { c1: 0 } };
    const filled = fillUnknownDriveTimes(m, coords, ["p1"], ["c1", "c2"]);
    expect(filled).toBe(2);
    expect(m.p1.c1).toBeGreaterThan(0);
    expect(m.p1.c2).toBeGreaterThan(0);
  });

  it("never overwrites a real Maps result", () => {
    const m = { p1: { c1: 12 } };
    fillUnknownDriveTimes(m, coords, ["p1"], ["c1"]);
    expect(m.p1.c1).toBe(12);
  });

  it("leaves a pair unknown when either end has no coordinates", () => {
    const m: Record<string, Record<string, number>> = { p1: { c3: 0 } };
    expect(fillUnknownDriveTimes(m, coords, ["p1", "c3"], ["c3", "c1"])).toBe(1); // only p1→c1
    expect(m.p1.c3).toBe(0);
    expect(m.c3?.c1 ?? 0).toBe(0);
  });

  it("skips an origin paired with itself", () => {
    const m: Record<string, Record<string, number>> = {};
    fillUnknownDriveTimes(m, coords, ["c1"], ["c1"]);
    expect(m.c1?.c1 ?? 0).toBe(0);
  });
});

describe("coordOf", () => {
  it("needs both halves", () => {
    expect(coordOf(1, 2)).toEqual({ lat: 1, lng: 2 });
    expect(coordOf(1, null)).toBeNull();
    expect(coordOf(undefined, 2)).toBeNull();
  });
});
