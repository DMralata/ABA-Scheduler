import { describe, expect, it } from "vitest";
import {
  atRiskOfRunningOut, authNotes, daysInclusive, parseRow, remainingPace, selectAuthorizations, serviceCodeOf, toIsoDate, type Row,
} from "../../scripts/lib/authExport";

// Made-up rows in the shape of a CentralReach authorization export.
function row(over: Partial<Row> = {}): Row {
  return {
    clientId: "1001",
    ClientFullName: "Sam  Adams",
    ServiceCodes: " 97153: Adaptive behavior treatment by protocol",
    AuthorizationNumber: "A-1",
    Payor: "Test Health",
    AuthorizationType: "Primary",
    startDate: "7/1/2026",
    endDate: "1/1/2027",
    AuthorizedUnitsAll: "2080.00",
    WorkedUnitsAll: "400.00",
    ScheduledUnitsPendingAll: "100.00",
    ClientLabels: "ABA |Active |Spanish",
    ...over,
  };
}

describe("parsing", () => {
  it("reads dates, service codes and day counts", () => {
    expect(toIsoDate("1/2/2027 12:00:00 AM")).toBe("2027-01-02");
    expect(toIsoDate("nope")).toBeNull();
    expect(serviceCodeOf(" 97155: Adaptive behavior treatment with protocol modification")).toBe("97155");
    expect(daysInclusive("2027-01-01", "2027-01-07")).toBe(7);
  });

  it("turns total units into weekly hours over whole weeks", () => {
    const a = parseRow(row())!;
    expect(a).toMatchObject({ clientName: "Sam Adams", serviceCode: "97153", weeks: 26, authorizedHours: 520, approvedHoursPerWeek: 20, usedHours: 100 });
    expect(a.labels).toEqual(["ABA", "Active", "Spanish"]);
    // 3-month auth, 780 units → 15 h/week
    expect(parseRow(row({ startDate: "11/20/2026", endDate: "2/20/2027", AuthorizedUnitsAll: "780" }))!.approvedHoursPerWeek).toBe(15);
  });

  it("treats placeholder auth numbers as pending / missing", () => {
    expect(parseRow(row({ AuthorizationNumber: "Pending Auth" }))).toMatchObject({ authNumber: null, pending: true });
    expect(parseRow(row({ AuthorizationNumber: "No auth needed" }))).toMatchObject({ authNumber: null, pending: false });
  });

  it("skips rows it can't read", () => {
    expect(parseRow(row({ ServiceCodes: "" }))).toBeNull();
    expect(parseRow(row({ startDate: "2/1/2027", endDate: "1/1/2027" }))).toBeNull();
  });
});

describe("choosing which auths to load", () => {
  it("keeps only the requested code and drops auths that already ended", () => {
    const { byClient, skipped } = selectAuthorizations(
      [row(), row({ ServiceCodes: " 97155: x" }), row({ clientId: "1002", startDate: "1/1/2026", endDate: "6/30/2026" })],
      { asOf: "2027-01-01" }
    );
    expect([...byClient.keys()]).toEqual(["1001"]);
    expect(skipped.map((s) => s.reason)).toEqual(["ended 2026-06-30"]);
  });

  it("keeps a current auth and its back-to-back renewal", () => {
    const { byClient } = selectAuthorizations(
      [row({ startDate: "1/2/2027", endDate: "4/2/2027", AuthorizationNumber: "Pending Auth" }), row()],
      { asOf: "2027-01-01" }
    );
    expect(byClient.get("1001")!.map((a) => a.startDate)).toEqual(["2026-07-01", "2027-01-02"]);
  });

  it("keeps the primary payor when a secondary overlaps it", () => {
    const { byClient, skipped } = selectAuthorizations(
      [row({ AuthorizationType: "Secondary", Payor: "Other Plan" }), row()],
      { asOf: "2027-01-01" }
    );
    expect(byClient.get("1001")).toHaveLength(1);
    expect(byClient.get("1001")![0].primary).toBe(true);
    expect(skipped[0].reason).toMatch(/secondary payor/);
  });
});

describe("remaining hours", () => {
  it("counts only worked units as used", () => {
    const a = parseRow(row({ startDate: "11/1/2026", endDate: "4/30/2027" }))!; // 26 wk, 20 h/wk
    const pace = remainingPace(a, "2027-01-01");
    expect(pace.remainingHours).toBe(420);
    expect(atRiskOfRunningOut(a, "2027-01-01")).toBe(false);
  });

  it("flags an auth that will run out before its end date", () => {
    const a = parseRow(row({ startDate: "11/1/2026", endDate: "4/30/2027", WorkedUnitsAll: "1800" }))!; // 70 h left, ~17 wk
    expect(atRiskOfRunningOut(a, "2027-01-01")).toBe(true);
  });

  it("writes the source and status into the notes", () => {
    const notes = authNotes(parseRow(row({ AuthorizationNumber: "Pending Auth" }))!, "2027-01-01");
    expect(notes).toContain("Test Health");
    expect(notes).toContain("PENDING");
  });
});
