/**
 * Unit tests for scheduler/optimizer.ts — end-to-end scheduling runs.
 *
 * Covers:
 *   - BCBA assigned only when no RBT/BCaBA is available
 *   - Drive time accumulation in estimatedTotalDriveMinutes
 *   - Unscheduled clients don't contribute to drive total
 *   - Skip reasons are surfaced correctly
 *   - Client priority ordering (most remaining hours first)
 *   - Proposals restricted to the targetDate only
 */

import { describe, it, expect } from "vitest";
import { optimize, createWorkingState } from "@/lib/scheduler/optimizer";
import { makeClient, makeRbt, makeBcba, makeBcaBA, makeInput } from "./fixtures";

// ─── BCBA Last Resort ─────────────────────────────────────────────────────────

describe("BCBA as last resort in full scheduling runs", () => {
  it("assigns RBT over BCBA when both are eligible for the same client", () => {
    const client = makeClient();
    const rbt    = makeRbt({ id: "rbt-1" });
    const bcba   = makeBcba({ id: "bcba-1" });
    const input  = makeInput([client], [rbt, bcba]);

    const { proposals } = optimize(input, createWorkingState());

    expect(proposals.length).toBe(1);
    expect(proposals[0].providerId).toBe("rbt-1");
  });

  it("falls back to BCBA when no RBT or BCaBA is available", () => {
    const client = makeClient();
    const bcba   = makeBcba({ id: "bcba-1" });
    const input  = makeInput([client], [bcba]);

    const { proposals } = optimize(input, createWorkingState());

    expect(proposals.length).toBe(1);
    expect(proposals[0].providerId).toBe("bcba-1");
  });

  it("marks the BCBA last-resort in the reasoning string", () => {
    const client = makeClient();
    const bcba   = makeBcba({ id: "bcba-1" });
    const input  = makeInput([client], [bcba]);

    const { proposals } = optimize(input, createWorkingState());

    expect(proposals[0].reasoning).toContain("last resort");
  });

  it("does not include last-resort note when an RBT is assigned", () => {
    const client = makeClient();
    const rbt    = makeRbt({ id: "rbt-1" });
    const input  = makeInput([client], [rbt]);

    const { proposals } = optimize(input, createWorkingState());

    expect(proposals[0].reasoning).not.toContain("last resort");
  });

  it("prefers BCaBA over BCBA across multiple clients", () => {
    const c1 = makeClient({ id: "c1", lastName: "Aardvark" });
    const c2 = makeClient({ id: "c2", lastName: "Zebra" });
    const bcaba = makeBcaBA({ id: "bcaba-1" });
    const bcba  = makeBcba({ id: "bcba-1" });
    const input = makeInput([c1, c2], [bcaba, bcba]);

    const { proposals } = optimize(input, createWorkingState());

    // Both clients should get proposals
    expect(proposals.length).toBe(2);
    // The highest-priority client (c1, same remaining hours → alphabetical) gets BCaBA
    const c1Proposal = proposals.find(p => p.clientId === "c1");
    expect(c1Proposal?.providerId).toBe("bcaba-1");
  });
});

// ─── Drive Time Accumulation ──────────────────────────────────────────────────

describe("estimatedTotalDriveMinutes", () => {
  it("is 0 when no drive matrix is provided", () => {
    const client = makeClient();
    const rbt    = makeRbt({ id: "rbt-1" });
    const input  = makeInput([client], [rbt]);

    const result = optimize(input, createWorkingState());

    expect(result.estimatedTotalDriveMinutes).toBe(0);
    expect(result.totalClientsScheduled).toBe(1);
  });

  it("reflects drive time from the matrix for a single scheduled client", () => {
    const client = makeClient({ id: "client-1", preferredLocation: "HOME" });
    const rbt    = makeRbt({ id: "rbt-1" });
    const drive  = { "rbt-1": { "client-1": 18 } };
    const input  = makeInput([client], [rbt], drive);

    const result = optimize(input, createWorkingState());

    expect(result.estimatedTotalDriveMinutes).toBe(18);
  });

  it("sums drive time across multiple scheduled clients", () => {
    const c1 = makeClient({ id: "c1", lastName: "Alpha", sessionHours: 2, preferredLocation: "HOME" });
    const c2 = makeClient({ id: "c2", lastName: "Beta",  sessionHours: 2, preferredLocation: "HOME" });
    // Two RBTs so they each take one client (load balancing)
    const rbt1 = makeRbt({ id: "rbt-1", lastName: "Arbt" });
    const rbt2 = makeRbt({ id: "rbt-2", lastName: "Brbt" });
    const drive = {
      "rbt-1": { "c1": 10, "c2": 25 },
      "rbt-2": { "c1": 30, "c2": 12 },
    };
    const input = makeInput([c1, c2], [rbt1, rbt2], drive);

    const result = optimize(input, createWorkingState());

    expect(result.totalClientsScheduled).toBe(2);
    // The total is the sum over what was actually scheduled. Which RBT takes
    // which client is not this test's business: day-consolidation ranks above
    // drive time, so one RBT already working that day can take both.
    const expected = result.proposals.reduce(
      (sum, p) => sum + drive[p.providerId as keyof typeof drive][p.clientId as "c1" | "c2"], 0);
    expect(result.estimatedTotalDriveMinutes).toBe(expected);
    expect(expected).toBeGreaterThan(0);
  });

  it("does not include drive time for unscheduled clients", () => {
    // Client with no authorization → skipped by optimizer
    const scheduled   = makeClient({ id: "c1", authorizationId: "auth-1", preferredLocation: "HOME" });
    const noAuth      = makeClient({ id: "c2", authorizationId: null, preferredLocation: "HOME" });
    const rbt         = makeRbt({ id: "rbt-1" });
    const drive = {
      "rbt-1": { "c1": 20, "c2": 99 },
    };
    const input = makeInput([scheduled, noAuth], [rbt], drive);

    const result = optimize(input, createWorkingState());

    expect(result.totalClientsScheduled).toBe(1);
    // Only the scheduled client's drive time should be counted
    expect(result.estimatedTotalDriveMinutes).toBe(20);
  });

  it("optimizer prefers the provider with shorter drive time to break same-tier ties", () => {
    const client = makeClient({ id: "client-1", preferredLocation: "HOME" });
    const rbtNear = makeRbt({ id: "rbt-near", lastName: "Near" });
    const rbtFar  = makeRbt({ id: "rbt-far",  lastName: "Far"  });
    const drive = {
      "rbt-near": { "client-1": 5  },
      "rbt-far":  { "client-1": 45 },
    };
    const input = makeInput([client], [rbtNear, rbtFar], drive);

    const result = optimize(input, createWorkingState());

    expect(result.proposals[0].providerId).toBe("rbt-near");
    expect(result.estimatedTotalDriveMinutes).toBe(5);
  });

  it("does not count home drive time, or warn about it, for a CENTER client", () => {
    // The provider drives to the clinic. Counting the distance to the client's
    // home inflated the week's drive estimate and raised a "High drive time"
    // warning for a trip nobody makes.
    const client = makeClient({ id: "client-1", preferredLocation: "CENTER" });
    const rbt    = makeRbt({ id: "rbt-1" });
    const drive  = { "rbt-1": { "client-1": 55 } };
    const input  = makeInput([client], [rbt], drive);

    const result = optimize(input, createWorkingState());

    expect(result.totalClientsScheduled).toBe(1);
    expect(result.proposals[0].locationType).toBe("CENTER");
    expect(result.estimatedTotalDriveMinutes).toBe(0);
    expect(result.warnings.some((w) => w.startsWith("High drive time"))).toBe(false);
  });
});

// ─── Skip Reasons ─────────────────────────────────────────────────────────────

describe("skip reasons", () => {
  it("records a skip reason when a client has no authorization", () => {
    const client = makeClient({ authorizationId: null });
    const rbt    = makeRbt({ id: "rbt-1" });
    const input  = makeInput([client], [rbt]);

    const { skipReasons, totalClientsUnscheduled } = optimize(input, createWorkingState());

    expect(totalClientsUnscheduled).toBe(1);
    expect(skipReasons["client-1"]).toMatch(/no active authorization/i);
  });

  it("records a skip reason when the client's weekly hours are exhausted", () => {
    const client = makeClient({ approvedWeeklyHours: 2, usedHoursThisWeek: 2, sessionHours: 2 });
    const rbt    = makeRbt({ id: "rbt-1" });
    const input  = makeInput([client], [rbt]);

    const { skipReasons } = optimize(input, createWorkingState());

    expect(skipReasons["client-1"]).toMatch(/remaining/i);
  });

  it("records a skip reason when no providers are available due to constraints", () => {
    const client = makeClient({ spanish: true });
    const rbt    = makeRbt({ id: "rbt-1", spanish: false }); // doesn't speak Spanish
    const input  = makeInput([client], [rbt]);

    const { skipReasons } = optimize(input, createWorkingState());

    expect(skipReasons["client-1"]).toMatch(/No eligible providers/i);
  });

  it("records a skip reason when the client has no availability windows", () => {
    const client = makeClient({ availability: [] });
    const rbt    = makeRbt({ id: "rbt-1" });
    const input  = makeInput([client], [rbt]);

    const { skipReasons } = optimize(input, createWorkingState());

    expect(skipReasons["client-1"]).toMatch(/no availability/i);
  });
});

// ─── Client Priority Ordering ─────────────────────────────────────────────────

describe("client priority ordering", () => {
  it("schedules the client closest to their weekly cap first", () => {
    // c1 has fewer remaining hours — process first to lock them in before their window closes.
    const c1 = makeClient({ id: "c1", lastName: "Alpha", approvedWeeklyHours: 5,  usedHoursThisWeek: 2 }); // 3h remaining
    const c2 = makeClient({ id: "c2", lastName: "Zeta",  approvedWeeklyHours: 10, usedHoursThisWeek: 2 }); // 8h remaining
    // Constrain the provider to exactly one 2-hour window so only one client can be served.
    const rbt = makeRbt({
      id: "rbt-1",
      availability: [{ dayOfWeek: "MONDAY", startTime: "08:00", endTime: "10:00" }],
    });
    const input = makeInput([c1, c2], [rbt]);

    const { proposals } = optimize(input, createWorkingState());

    expect(proposals.length).toBe(1);
    expect(proposals[0].clientId).toBe("c1");
  });

  it("falls back to client id ordering when all priority fields tie", () => {
    const c1 = makeClient({ id: "c1", lastName: "Mendez" });
    const c2 = makeClient({ id: "c2", lastName: "Adams"  });
    const rbt = makeRbt({ id: "rbt-1" });
    const input = makeInput([c1, c2], [rbt]);

    const { proposals } = optimize(input, createWorkingState());

    // Final tiebreaker is client.id ascending → c1 wins.
    expect(proposals[0].clientId).toBe("c1");
  });
});

// ─── Distance Feasibility ─────────────────────────────────────────────────────

describe("distance feasibility is enforced on every pass", () => {
  it("never assigns a HOME client to a provider beyond the 45-minute cap, even on the retry pass", () => {
    // The only provider is 50 minutes away. The first pass rejects them; the
    // retry pass used to relax the cap and book them anyway.
    const client = makeClient({ id: "client-1", preferredLocation: "HOME" });
    const rbt    = makeRbt({ id: "rbt-far" });
    const input  = makeInput([client], [rbt], { "rbt-far": { "client-1": 50 } });

    const result = optimize(input, createWorkingState());

    expect(result.proposals).toHaveLength(0);
    expect(result.totalClientsScheduled).toBe(0);
  });

  it("still fills the provider when the client is within reach", () => {
    const client = makeClient({ id: "client-1", preferredLocation: "HOME" });
    const rbt    = makeRbt({ id: "rbt-near" });
    const input  = makeInput([client], [rbt], { "rbt-near": { "client-1": 20 } });

    const result = optimize(input, createWorkingState());

    expect(result.proposals).toHaveLength(1);
    expect(result.proposals[0].providerId).toBe("rbt-near");
  });

  it("leaves real travel time between back-to-back HOME sessions", () => {
    // The provider already has client A at home 08:00–10:00. Client B is 40
    // minutes from A, so B cannot start before 10:40 — not the 15-minute floor.
    const clientB = makeClient({ id: "client-b", preferredLocation: "HOME" });
    const rbt = makeRbt({
      id: "rbt-1",
      bookedWindows: [{ dayOfWeek: "MONDAY", startTime: "08:00", endTime: "10:00", clientId: "client-a", locationType: "HOME" }],
    });
    const drive = { "rbt-1": { "client-b": 10 }, "client-a": { "client-b": 40 }, "client-b": { "client-a": 40 } };
    const input = makeInput([clientB], [rbt], drive);

    const result = optimize(input, createWorkingState());

    expect(result.proposals).toHaveLength(1);
    const [h, m] = result.proposals[0].startTime.split(":").map(Number);
    expect(h * 60 + m).toBeGreaterThanOrEqual(10 * 60 + 40);
  });
});
