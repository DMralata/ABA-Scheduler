// Google Maps drive-time helper.
// Returns drive time in minutes between a set of origins and destinations,
// using the Routes API's computeRouteMatrix (REST) — no extra package required.

interface LatLng {
  lat: number;
  lng: number;
}

// Accepts either a lat/lng pair or a plain address string.
// Address strings are geocoded by Google on the fly — more accurate than
// manually seeded coordinates when addresses are known.
export type Location = LatLng | string;

interface DistanceMatrixResult {
  // driveMinutes[originIndex][destinationIndex]
  driveMinutes: number[][];
  // distanceMeters[originIndex][destinationIndex]
  distanceMeters: number[][];
}

// Routes API (computeRouteMatrix). The legacy Distance Matrix API cannot be
// enabled on Google Cloud projects created from October 2026 onward, and the
// project this app now uses is one of those.
export const ROUTE_MATRIX_URL = "https://routes.googleapis.com/distanceMatrix/v2:computeRouteMatrix";

// Per-request limits for a DRIVE matrix: at most 625 elements (origins ×
// destinations), and at most 50 waypoints given as addresses. 25 × 25 stays
// inside both whatever mix of addresses and coordinates a request holds.
const MAX_ORIGINS_PER_REQUEST = 25;
const MAX_DESTS_PER_REQUEST = 25;

type Waypoint =
  | { waypoint: { address: string } }
  | { waypoint: { location: { latLng: { latitude: number; longitude: number } } } };

export function toWaypoint(loc: Location): Waypoint {
  if (typeof loc === "string") return { waypoint: { address: loc } };
  return { waypoint: { location: { latLng: { latitude: loc.lat, longitude: loc.lng } } } };
}

export interface RouteMatrixElement {
  originIndex?: number;         // omitted when 0 (proto3 default)
  destinationIndex?: number;    // omitted when 0
  status?: { code?: number; message?: string };
  condition?: string;           // "ROUTE_EXISTS" | "ROUTE_NOT_FOUND" | ...
  distanceMeters?: number;
  duration?: string;            // e.g. "1234s"
}

/**
 * Write one response's elements into the full matrices. An element with an
 * error status, or without a route, is left at 0 — unknown, which the
 * routes then try to estimate from coordinates.
 */
export function applyRouteMatrixElements(
  elements: RouteMatrixElement[],
  originOffset: number,
  destOffset: number,
  driveMinutes: number[][],
  distanceMeters: number[][]
): void {
  for (const el of elements) {
    if (el.status?.code) continue;
    if (el.condition !== "ROUTE_EXISTS") continue;
    const seconds = parseFloat((el.duration ?? "").replace(/s$/, ""));
    if (!Number.isFinite(seconds)) continue;
    const ri = originOffset + (el.originIndex ?? 0);
    const ci = destOffset + (el.destinationIndex ?? 0);
    if (!driveMinutes[ri] || ci >= driveMinutes[ri].length) continue;
    driveMinutes[ri][ci] = Math.round(seconds / 60);
    distanceMeters[ri][ci] = el.distanceMeters ?? 0;
  }
}

/**
 * Fetches drive times for all origin→destination pairs, batching as needed.
 * Returns a 2D matrix where result[i][j] = minutes from origins[i] to destinations[j].
 *
 * Any pair without a route stays 0 (unknown).
 */
export async function getDriveTimeMatrix(
  origins: Location[],
  destinations: Location[]
): Promise<DistanceMatrixResult> {
  const apiKey = process.env.GOOGLE_MAPS_API_KEY;
  if (!apiKey) {
    throw new Error("GOOGLE_MAPS_API_KEY is not set");
  }

  if (origins.length === 0 || destinations.length === 0) {
    return { driveMinutes: [], distanceMeters: [] };
  }

  const driveMinutes: number[][] = Array.from({ length: origins.length }, () =>
    new Array(destinations.length).fill(0)
  );
  const distanceMeters: number[][] = Array.from({ length: origins.length }, () =>
    new Array(destinations.length).fill(0)
  );

  let requests = 0, routed = 0;
  for (let originStart = 0; originStart < origins.length; originStart += MAX_ORIGINS_PER_REQUEST) {
    const originChunk = origins.slice(originStart, originStart + MAX_ORIGINS_PER_REQUEST);

    for (let destStart = 0; destStart < destinations.length; destStart += MAX_DESTS_PER_REQUEST) {
      const destChunk = destinations.slice(destStart, destStart + MAX_DESTS_PER_REQUEST);

      // The key travels in a header, so nothing secret ends up in a logged URL.
      const res = await fetch(ROUTE_MATRIX_URL, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Goog-Api-Key": apiKey,
          "X-Goog-FieldMask": "originIndex,destinationIndex,status,condition,distanceMeters,duration",
        },
        body: JSON.stringify({
          origins: originChunk.map(toWaypoint),
          destinations: destChunk.map(toWaypoint),
          travelMode: "DRIVE",
          // Scheduling is for future days, so live traffic is not the point,
          // and traffic-unaware requests are billed at the basic rate.
          routingPreference: "TRAFFIC_UNAWARE",
        }),
      });
      requests++;

      if (!res.ok) {
        const detail = await res.text().catch(() => "");
        throw new Error(`Google Routes API error: ${res.status} ${res.statusText}${detail ? ` — ${detail.slice(0, 300)}` : ""}`);
      }

      const elements = (await res.json()) as RouteMatrixElement[];
      if (!Array.isArray(elements)) {
        throw new Error("Google Routes API returned an unexpected response (not an array)");
      }
      routed += elements.filter((e) => e.condition === "ROUTE_EXISTS" && !e.status?.code).length;
      applyRouteMatrixElements(elements, originStart, destStart, driveMinutes, distanceMeters);
    }
  }

  console.log(`[maps] Routes API: ${requests} request(s), ${routed}/${origins.length * destinations.length} pairs routed`);
  return { driveMinutes, distanceMeters };
}

/**
 * Builds the full drive time lookup map for the scheduler in a SINGLE API call.
 *
 * Origins  = all providers + all clients (combined)
 * Destinations = all clients
 *
 * Returns driveMinutes[id][clientId] where id is either a providerId or a clientId:
 *   driveMinutes[providerId][clientId] — provider home → client home (assignment ranking)
 *   driveMinutes[clientId][clientId]  — client home → client home (consecutive-session gap)
 *
 * Using a single API call avoids rate-limit failures that occurred when two parallel
 * calls were made (provider→client and client→client separately).
 *
 * All arrays must be parallel: providerIds[i] corresponds to providerLocations[i], etc.
 */
export async function buildAllDriveTimeMaps(
  providerIds: string[],
  providerLocations: (Location | null)[],
  clientIds: string[],
  clientLocations: (Location | null)[]
): Promise<{ driveMinutes: Record<string, Record<string, number>>; distanceMeters: Record<string, Record<string, number>> }> {
  const validProviders = providerIds
    .map((id, i) => ({ id, loc: providerLocations[i] }))
    .filter((p): p is { id: string; loc: Location } => p.loc !== null);

  const validClients = clientIds
    .map((id, i) => ({ id, loc: clientLocations[i] }))
    .filter((c): c is { id: string; loc: Location } => c.loc !== null);

  // Initialize all pairs to 0
  const driveResult: Record<string, Record<string, number>> = {};
  const distResult: Record<string, Record<string, number>> = {};
  for (const pid of providerIds) {
    driveResult[pid] = {}; distResult[pid] = {};
    for (const cid of clientIds) { driveResult[pid][cid] = 0; distResult[pid][cid] = 0; }
  }
  for (const fromCid of clientIds) {
    if (!driveResult[fromCid]) { driveResult[fromCid] = {}; distResult[fromCid] = {}; }
    for (const toCid of clientIds) { driveResult[fromCid][toCid] = 0; distResult[fromCid][toCid] = 0; }
  }

  if (validClients.length === 0) return { driveMinutes: driveResult, distanceMeters: distResult };

  // Origins = valid providers then valid clients; destinations = valid clients only
  const origins = [...validProviders, ...validClients];

  const { driveMinutes, distanceMeters } = await getDriveTimeMatrix(
    origins.map((o) => o.loc),
    validClients.map((c) => c.loc)
  );

  origins.forEach((origin, i) => {
    validClients.forEach((dest, j) => {
      driveResult[origin.id][dest.id] = driveMinutes[i]?.[j] ?? 0;
      distResult[origin.id][dest.id] = distanceMeters[i]?.[j] ?? 0;
    });
  });

  return { driveMinutes: driveResult, distanceMeters: distResult };
}

/**
 * Legacy helper — kept for scripts that only need provider→client data.
 * New code should use buildAllDriveTimeMaps.
 */
export async function buildDriveTimeMap(
  providerIds: string[],
  providerLocations: (Location | null)[],
  clientIds: string[],
  clientLocations: (Location | null)[]
): Promise<Record<string, Record<string, number>>> {
  const validProviders = providerIds
    .map((id, i) => ({ id, loc: providerLocations[i] }))
    .filter((p): p is { id: string; loc: Location } => p.loc !== null);

  const validClients = clientIds
    .map((id, i) => ({ id, loc: clientLocations[i] }))
    .filter((c): c is { id: string; loc: Location } => c.loc !== null);

  const result: Record<string, Record<string, number>> = {};
  for (const pid of providerIds) {
    result[pid] = {};
    for (const cid of clientIds) result[pid][cid] = 0;
  }

  if (validProviders.length === 0 || validClients.length === 0) return result;

  const { driveMinutes } = await getDriveTimeMatrix(
    validProviders.map((p) => p.loc),
    validClients.map((c) => c.loc)
  );

  validProviders.forEach((provider, i) => {
    validClients.forEach((client, j) => {
      result[provider.id][client.id] = driveMinutes[i]?.[j] ?? 0;
    });
  });

  return result;
}
