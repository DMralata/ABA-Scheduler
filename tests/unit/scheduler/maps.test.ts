import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import {
  ROUTE_MATRIX_URL, applyRouteMatrixElements, getDriveTimeMatrix, toWaypoint,
  type Location,
} from "@/lib/scheduler/maps";

const grid = (r: number, c: number) => Array.from({ length: r }, () => new Array(c).fill(0));

describe("toWaypoint", () => {
  it("sends an address string as an address", () => {
    expect(toWaypoint("1 Main St, Raleigh, NC")).toEqual({ waypoint: { address: "1 Main St, Raleigh, NC" } });
  });
  it("sends coordinates as latLng", () => {
    expect(toWaypoint({ lat: 35.7, lng: -78.6 })).toEqual({
      waypoint: { location: { latLng: { latitude: 35.7, longitude: -78.6 } } },
    });
  });
});

describe("applyRouteMatrixElements", () => {
  it("places each element by index and converts seconds to minutes", () => {
    const mins = grid(2, 2), meters = grid(2, 2);
    applyRouteMatrixElements([
      { originIndex: 1, destinationIndex: 0, condition: "ROUTE_EXISTS", duration: "1500s", distanceMeters: 20000, status: {} },
      // proto3 omits zero indexes — this is origin 0, destination 1
      { destinationIndex: 1, condition: "ROUTE_EXISTS", duration: "90s", distanceMeters: 800 },
    ], 0, 0, mins, meters);
    expect(mins).toEqual([[0, 2], [25, 0]]);
    expect(meters[1][0]).toBe(20000);
  });

  it("leaves a pair unknown (0) when there is no route or an error", () => {
    const mins = grid(1, 2), meters = grid(1, 2);
    applyRouteMatrixElements([
      { originIndex: 0, destinationIndex: 0, condition: "ROUTE_NOT_FOUND" },
      { originIndex: 0, destinationIndex: 1, condition: "ROUTE_EXISTS", duration: "600s", status: { code: 5, message: "NOT_FOUND" } },
    ], 0, 0, mins, meters);
    expect(mins).toEqual([[0, 0]]);
  });

  it("applies chunk offsets", () => {
    const mins = grid(30, 30), meters = grid(30, 30);
    applyRouteMatrixElements([{ originIndex: 2, destinationIndex: 3, condition: "ROUTE_EXISTS", duration: "120s" }], 25, 25, mins, meters);
    expect(mins[27][28]).toBe(2);
  });
});

describe("getDriveTimeMatrix", () => {
  const fetchMock = vi.fn();
  beforeEach(() => {
    vi.stubGlobal("fetch", fetchMock);
    vi.stubEnv("GOOGLE_MAPS_API_KEY", "test-key");
    vi.spyOn(console, "log").mockImplementation(() => {});
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
    fetchMock.mockReset();
  });

  it("calls computeRouteMatrix with the key in a header, never the URL", async () => {
    fetchMock.mockResolvedValue({ ok: true, json: async () => [
      { originIndex: 0, destinationIndex: 0, condition: "ROUTE_EXISTS", duration: "600s", distanceMeters: 9000 },
    ] });
    const result = await getDriveTimeMatrix(["A St"], [{ lat: 1, lng: 2 }]);

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe(ROUTE_MATRIX_URL);
    expect(url).not.toContain("test-key");
    expect(init.headers["X-Goog-Api-Key"]).toBe("test-key");
    expect(init.headers["X-Goog-FieldMask"]).toContain("duration");
    const body = JSON.parse(init.body);
    expect(body.travelMode).toBe("DRIVE");
    expect(body.origins).toEqual([{ waypoint: { address: "A St" } }]);
    expect(result.driveMinutes).toEqual([[10]]);
  });

  it("splits into requests within the 25 × 25 limit and stitches the results", async () => {
    fetchMock.mockImplementation(async (_url: string, init: { body: string }) => {
      const body = JSON.parse(init.body);
      expect(body.origins.length).toBeLessThanOrEqual(25);
      expect(body.destinations.length).toBeLessThanOrEqual(25);
      const els = [];
      for (let o = 0; o < body.origins.length; o++)
        for (let d = 0; d < body.destinations.length; d++)
          els.push({ originIndex: o, destinationIndex: d, condition: "ROUTE_EXISTS", duration: "60s" });
      return { ok: true, json: async () => els };
    });
    const origins: Location[] = Array.from({ length: 30 }, (_, i) => `origin ${i}`);
    const dests: Location[] = Array.from({ length: 27 }, (_, i) => `dest ${i}`);

    const result = await getDriveTimeMatrix(origins, dests);

    expect(fetchMock).toHaveBeenCalledTimes(4); // 2 origin chunks × 2 destination chunks
    expect(result.driveMinutes.every((row) => row.every((m) => m === 1))).toBe(true);
  });

  it("throws on an HTTP error so the routes fall back to estimates", async () => {
    fetchMock.mockResolvedValue({ ok: false, status: 403, statusText: "Forbidden", text: async () => "API not enabled" });
    await expect(getDriveTimeMatrix(["A"], ["B"])).rejects.toThrow(/403.*API not enabled/);
  });

  it("refuses to run without a key", async () => {
    vi.stubEnv("GOOGLE_MAPS_API_KEY", "");
    await expect(getDriveTimeMatrix(["A"], ["B"])).rejects.toThrow(/GOOGLE_MAPS_API_KEY/);
  });
});
