// Drive-time estimates for pairs the Maps API could not answer.
//
// The matrix uses 0 for "unknown", and the engine treats 0 as close enough:
// the 45-minute cap is not applied and consecutive sessions get only the
// 15-minute floor. With no Maps key (or a failed call) that is every pair,
// so distance stopped constraining anything. Where both ends have stored
// coordinates we can do much better than 0.
//
// Pure — no network, no database. The propose routes call it after the Maps
// lookup, whether that lookup succeeded, partly succeeded or failed.

import { haversineMeters } from "./schoolLocation";

export interface Coord {
  lat: number;
  lng: number;
}

// Roads are longer than a straight line. 1.3 is a common urban/suburban
// detour factor; at 35 mph it keeps estimates on the cautious side, which is
// the safe direction for a feasibility check.
export const ROAD_FACTOR = 1.3;
const METERS_PER_MINUTE = 56_000 / 60; // 35 mph

/** Estimated drive minutes between two points, rounded up, at least 1. */
export function estimateDriveMinutes(a: Coord, b: Coord): number {
  const meters = haversineMeters(a.lat, a.lng, b.lat, b.lng) * ROAD_FACTOR;
  return Math.max(1, Math.ceil(meters / METERS_PER_MINUTE));
}

/**
 * Fill every unknown (0 or missing) origin→destination entry that has
 * coordinates at both ends. Mutates `driveMinutes`; returns how many were filled.
 * An origin equal to its destination is left alone.
 */
export function fillUnknownDriveTimes(
  driveMinutes: Record<string, Record<string, number>>,
  coords: Map<string, Coord | null | undefined>,
  originIds: string[],
  destinationIds: string[]
): number {
  let filled = 0;
  for (const from of originIds) {
    const a = coords.get(from);
    if (!a) continue;
    for (const to of destinationIds) {
      if (from === to) continue;
      if ((driveMinutes[from]?.[to] ?? 0) > 0) continue;
      const b = coords.get(to);
      if (!b) continue;
      driveMinutes[from] = driveMinutes[from] ?? {};
      driveMinutes[from][to] = estimateDriveMinutes(a, b);
      filled++;
    }
  }
  return filled;
}

/** Coordinates as a Coord, or null when either half is missing. */
export function coordOf(lat: number | null | undefined, lng: number | null | undefined): Coord | null {
  return lat != null && lng != null ? { lat, lng } : null;
}
