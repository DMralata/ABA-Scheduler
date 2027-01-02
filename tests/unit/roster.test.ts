import { describe, it, expect } from "vitest";
import {
  availabilityRows, clientMinimumLevel, describeAvailability, matchByName,
  providerLevel, sessionLengthHours, validateWindow, weeklyHours, WEEKDAYS,
} from "../../scripts/lib/roster";

describe("level mapping", () => {
  it("sets no minimum for level 1 so unleveled RBTs stay eligible", () => {
    expect(clientMinimumLevel(1)).toBeNull();
    expect(clientMinimumLevel(2)).toBe("II");
    expect(clientMinimumLevel(3)).toBe("III");
    expect(clientMinimumLevel(4)).toBe("III");
    expect(providerLevel(1)).toBe("I");
    expect(providerLevel(3)).toBe("III");
  });
});

describe("windows", () => {
  const split = [
    { days: ["MONDAY", "TUESDAY", "WEDNESDAY", "THURSDAY"] as const, start: "13:30", end: "16:00" },
    { days: ["FRIDAY"] as const, start: "09:00", end: "11:00" },
  ].map((w) => ({ ...w, days: [...w.days] }));

  it("expands to one row per day", () => {
    expect(availabilityRows(split)).toHaveLength(5);
  });
  it("uses the most common daily length as the session length", () => {
    expect(sessionLengthHours(split)).toBe(2.5);
    expect(sessionLengthHours([{ days: WEEKDAYS, start: "09:00", end: "12:30" }])).toBe(3.5);
  });
  it("totals weekly hours", () => {
    expect(weeklyHours(split)).toBe(12);
  });
  it("rejects malformed or backwards windows", () => {
    expect(validateWindow({ days: ["MONDAY"], start: "14:00", end: "02:00" })).toMatch(/not after/);
    expect(validateWindow({ days: ["MONDAY"], start: "2:00", end: "06:00" })).toMatch(/format/);
    expect(validateWindow({ days: [], start: "09:00", end: "10:00" })).toMatch(/no days/);
    expect(validateWindow({ days: ["MONDAY"], start: "09:00", end: "10:00" })).toBeNull();
  });
  it("describes availability independent of row order", () => {
    const a = describeAvailability([
      { dayOfWeek: "FRIDAY", startTime: "09:00", endTime: "11:00" },
      { dayOfWeek: "MONDAY", startTime: "13:30", endTime: "16:00" },
    ]);
    expect(a).toBe("Mon 13:30–16:00, Fri 09:00–11:00");
    expect(describeAvailability([])).toBe("(none)");
  });
});

describe("matchByName", () => {
  const people = [
    { id: 1, firstName: "Sam", lastName: "Adams" },
    { id: 2, firstName: "Sam", lastName: "Baker" },
    { id: 3, firstName: "Robert", lastName: "Cole" },
  ];
  it("uses the last initial to tell namesakes apart", () => {
    expect(matchByName(people, ["Sam"], "B")).toEqual({ kind: "match", record: people[1] });
  });
  it("never guesses between namesakes", () => {
    expect(matchByName(people, ["Sam"]).kind).toBe("ambiguous");
  });
  it("matches an alias, case-insensitively", () => {
    expect(matchByName(people, ["Bobby", "robert"])).toEqual({ kind: "match", record: people[2] });
  });
  it("reports no match", () => {
    expect(matchByName(people, ["Zed"]).kind).toBe("none");
  });
});
