// Real-time cancel / move scenarios on the synthetic clinic (see world.ts for
// who is booked when). Every step goes through the app's real server actions
// and API routes, the same code the schedule screen calls, against a fresh
// in-memory Postgres. After each scenario the whole schedule is re-checked
// against the invariants in invariants.ts.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";
import { prisma } from "@/lib/prisma";
import { cancelSession, cancelRestOfDay, removeBlock } from "@/lib/actions/cancellations";
import { bookSession, rescheduleSession, uncancelSession } from "@/lib/actions/sessions";
import { approveProposedSession } from "@/lib/actions/scheduler";
import { fetchMakeupSuggestions, bookMakeupSession } from "@/lib/actions/makeupSuggestions";
import { POST as proposeDay } from "@/app/api/scheduler/propose/route";
import { at, buildSyntheticWorld, dayOf, localTime, realWorldConfigured, TZ, type World } from "./world";
import { checkInvariants, weeklyHours } from "./invariants";

let w: World;

/** The booked session for a client on a weekday of the simulated week (0 = Monday). */
async function sessionOf(client: string, day: number, provider?: string) {
  const s = await prisma.session.findFirst({
    where: {
      clientId: w.clients[client],
      ...(provider ? { providerId: w.providers[provider] } : {}),
      startTime: { gte: at(dayOf(day), "00:00"), lt: at(dayOf(day), "23:59") },
      sessionType: { name: { startsWith: "Direct Therapy" } },
    },
    orderBy: { startTime: "asc" },
  });
  if (!s) throw new Error(`no session for ${client} on day ${day}`);
  return s;
}

const move = (id: string, day: number, start: string, end: string) =>
  rescheduleSession(id, { startTime: at(dayOf(day), start), endTime: at(dayOf(day), end) });

async function propose(day: number, notBefore?: Date) {
  const req = new NextRequest("http://localhost/api/scheduler/propose", {
    method: "POST",
    body: JSON.stringify({ date: dayOf(day), centerId: w.centerId, ...(notBefore ? { notBefore: notBefore.toISOString() } : {}) }),
  });
  const res = await proposeDay(req);
  const body = await res.json();
  expect(res.status, JSON.stringify(body)).toBe(200);
  return prisma.proposedSession.findMany({
    where: { status: "PENDING", startTime: { gte: at(dayOf(day), "00:00"), lt: at(dayOf(day), "23:59") } },
    include: { client: true, provider: true },
  });
}

async function expectClean() {
  expect(await checkInvariants()).toEqual([]);
}

describe.skipIf(realWorldConfigured())("real-time cancellations and moves", () => {
  beforeEach(async () => {
    w = await buildSyntheticWorld();
    // "Now" is Monday 7:30 AM, before the day's first session.
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(at(dayOf(0), "07:30"));
  });
  afterEach(() => { vi.useRealTimers(); });

  it("starts from a valid schedule", async () => {
    await expectClean();
  });

  // ── Cancelling ──────────────────────────────────────────────────────────────

  it("client cancels: session is cancelled, unbilled, and its hours come off the auth", async () => {
    const s = await sessionOf("Sam", 0);
    const before = await weeklyHours(w.clients.Sam, s.startTime);
    const r = await cancelSession(s.id, "CLIENT", "SICK", "Fever");
    expect(r.success).toBe(true);

    const after = await prisma.session.findUniqueOrThrow({ where: { id: s.id }, include: { sessionType: true } });
    expect(after).toMatchObject({ status: "CANCELLED", cancelledBy: "CLIENT", billable: false, authorizationId: null, cancellationReason: "SICK" });
    expect(after.sessionType.name).toBe("Cancellation");
    expect(after.notes).toContain("Fever");
    expect(await weeklyHours(w.clients.Sam, s.startTime)).toBe(before - 3);
    expect(await prisma.auditLog.count({ where: { resourceId: s.id } })).toBe(1);
    await expectClean();
  });

  it("provider cancels: the client's session is cancelled and marked provider-cancelled", async () => {
    const s = await sessionOf("Uma", 1);
    expect((await cancelSession(s.id, "PROVIDER", "PROVIDER_SICK")).success).toBe(true);
    expect(await prisma.session.findUniqueOrThrow({ where: { id: s.id } })).toMatchObject({ status: "CANCELLED", cancelledBy: "PROVIDER" });
    await expectClean();
  });

  it("refuses to cancel a session twice, or one already completed", async () => {
    const s = await sessionOf("Sam", 1);
    expect((await cancelSession(s.id, "CLIENT")).success).toBe(true);
    const again = await cancelSession(s.id, "CLIENT");
    expect(again).toMatchObject({ success: false, error: expect.stringMatching(/cancelled/) });

    const done = await sessionOf("Sam", 2);
    await prisma.session.update({ where: { id: done.id }, data: { status: "COMPLETED" } });
    expect(await cancelSession(done.id, "CLIENT")).toMatchObject({ success: false, error: expect.stringMatching(/completed/) });
    await expectClean();
  });

  it("cancelling removes the drive time attached to that session", async () => {
    // Home visit with a drive block right before it.
    const s = await sessionOf("Wes", 0);
    await prisma.session.create({
      data: {
        name: "Drive Time", sessionTypeId: w.types.driveTime, providerId: w.providers.Eve, billable: false, status: "SCHEDULED",
        startTime: at(dayOf(0), "14:45"), endTime: at(dayOf(0), "15:00"), timezone: TZ,
      },
    });
    expect((await cancelSession(s.id, "CLIENT")).success).toBe(true);
    expect(await prisma.session.count({ where: { sessionTypeId: w.types.driveTime } })).toBe(0);
    await expectClean();
  });

  it("cancelling an auto-scheduled session releases its approved proposal", async () => {
    const s = await sessionOf("Zed", 0);
    await prisma.proposedSession.create({
      data: {
        weekOf: at(dayOf(0), "00:00"), clientId: w.clients.Zed, providerId: w.providers.Dee, sessionTypeId: w.types.direct,
        authorizationId: w.auths.Zed, startTime: s.startTime, endTime: s.endTime, status: "APPROVED", sessionId: s.id,
      },
    });
    expect((await cancelSession(s.id, "CLIENT")).success).toBe(true);
    expect(await prisma.proposedSession.findFirstOrThrow({ where: { sessionId: s.id } })).toMatchObject({ status: "REJECTED" });
    await expectClean();
  });

  it("provider calls out for the rest of the day: later sessions that day cancel, other days don't, and the RBT can't be rebooked", async () => {
    vi.setSystemTime(at(dayOf(2), "08:45"));
    const first = await sessionOf("Xan", 2, "Bea"); // Bea's 9:00 on Wednesday
    const r = await cancelRestOfDay(first.id, "PROVIDER");
    expect(r).toMatchObject({ success: true, data: { cancelledCount: 2 } }); // Xan 9–11, Tia 1–5

    const wed = await prisma.session.findMany({ where: { providerId: w.providers.Bea, startTime: { gte: at(dayOf(2), "00:00"), lt: at(dayOf(3), "00:00") } } });
    expect(wed.every((s) => s.status === "CANCELLED" && s.cancelledBy === "PROVIDER")).toBe(true);
    const thu = await prisma.session.findMany({ where: { providerId: w.providers.Bea, startTime: { gte: at(dayOf(3), "00:00"), lt: at(dayOf(4), "00:00") } } });
    expect(thu.every((s) => s.status === "SCHEDULED")).toBe(true);
    expect(await prisma.providerBlock.count({ where: { providerId: w.providers.Bea } })).toBe(1);

    // Bea is blocked for the rest of Wednesday.
    const rebook = await bookSession({
      name: "Direct Therapy", sessionTypeId: w.types.direct, providerId: w.providers.Bea, clientId: w.clients.Zed,
      startTime: at(dayOf(2), "15:00"), endTime: at(dayOf(2), "16:00"), billable: true, locationType: "CENTER", centerId: w.centerId,
    });
    expect(rebook.success).toBe(false);
    await expectClean();

    // She comes back after all: lifting the block restores both sessions.
    const block = await prisma.providerBlock.findFirstOrThrow({ where: { providerId: w.providers.Bea } });
    expect(await removeBlock(block.id, "PROVIDER", true)).toMatchObject({ success: true, data: { restoredCount: 2 } });
    await expectClean();
  });

  it("client leaves early: the rest of their day is cancelled and blocked", async () => {
    vi.setSystemTime(at(dayOf(0), "12:30"));
    const s = await sessionOf("Uma", 0, "Dee"); // 1–2 PM with Dee, after the 9–1 with Cal
    expect(await cancelRestOfDay(s.id, "CLIENT")).toMatchObject({ success: true, data: { cancelledCount: 1 } });
    expect((await sessionOf("Uma", 0, "Cal")).status).toBe("SCHEDULED"); // earlier session untouched
    expect(await prisma.clientBlock.count({ where: { clientId: w.clients.Uma } })).toBe(1);
    await expectClean();
  });

  // ── Moving ─────────────────────────────────────────────────────────────────

  it("moves a session within both schedules and keeps its authorization", async () => {
    const s = await sessionOf("Uma", 2);
    const r = await move(s.id, 2, "10:00", "14:00");
    expect(r.success, JSON.stringify(r)).toBe(true);
    const after = await prisma.session.findUniqueOrThrow({ where: { id: s.id } });
    expect(localTime(after.startTime)).toBe("10:00");
    expect(after.authorizationId).toBe(w.auths.Uma);
    await expectClean();
  });

  it("moving a home visit clears the drive time that led to it", async () => {
    const s = await sessionOf("Wes", 0); // Eve 3–5 PM
    await prisma.session.create({
      data: {
        name: "Drive Time", sessionTypeId: w.types.driveTime, providerId: w.providers.Eve, billable: false, status: "SCHEDULED",
        startTime: at(dayOf(0), "14:45"), endTime: at(dayOf(0), "15:00"), timezone: TZ,
      },
    });
    expect((await move(s.id, 0, "15:30", "17:30")).success).toBe(true);
    expect(await prisma.session.count({ where: { sessionTypeId: w.types.driveTime } })).toBe(0);
    await expectClean();
  });

  it("auto-scheduling a day with a cancelled home visit adds no drive time for it", async () => {
    vi.setSystemTime(at(dayOf(1), "07:00"));
    await cancelSession((await sessionOf("Wes", 1)).id, "CLIENT");
    await propose(1);
    await propose(1);
    await expectClean();
  });

  it("refuses a move onto time the RBT already has booked", async () => {
    const vic = await sessionOf("Vic", 0); // Ava 2–5; Ava also has Sam 9–12
    const r = await move(vic.id, 0, "11:00", "14:00");
    expect(r.success).toBe(false);
    expect(JSON.stringify(r)).toMatch(/Provider already has|overlap|already/i);
    await expectClean();
  });

  it("refuses a move onto time the client already has booked with someone else", async () => {
    const dee = await sessionOf("Uma", 0, "Dee"); // 1–2 PM; Uma is with Cal 9–1
    const r = await move(dee.id, 0, "12:00", "13:00");
    expect(r.success).toBe(false);
    expect(JSON.stringify(r)).toMatch(/Client already has|overlap|already/i);
    await expectClean();
  });

  it("refuses a move outside the client's available hours", async () => {
    const s = await sessionOf("Sam", 3); // Sam is available 9–12
    const r = await move(s.id, 3, "13:00", "16:00");
    expect(r.success).toBe(false);
    expect(JSON.stringify(r)).toMatch(/availab/i);
    await expectClean();
  });

  it("refuses to lengthen a session past the client's weekly authorized hours", async () => {
    const s = await sessionOf("Tia", 0); // Tia is booked to her full 20 h
    const r = await move(s.id, 0, "12:30", "17:00");
    expect(r.success).toBe(false);
    expect(JSON.stringify(r)).toMatch(/20 hours\/week|exceeding/);
    await expectClean();
  });

  it("after a client cancellation, the freed hours can be made up by lengthening another day", async () => {
    const tue = await sessionOf("Tia", 1);
    expect((await cancelSession(tue.id, "CLIENT")).success).toBe(true); // 20 → 16 h
    const mon = await sessionOf("Tia", 0);
    const r = await move(mon.id, 0, "12:00", "17:00"); // +1 h → 17 h
    expect(r.success, JSON.stringify(r)).toBe(true);
    expect(await weeklyHours(w.clients.Tia, mon.startTime)).toBe(17);
    await expectClean();
  });

  it("moving a session past the end of the current auth relinks it to the renewal", async () => {
    const wed = await sessionOf("Xan", 2); // last day of the current auth
    expect(wed.authorizationId).toBe(w.auths.Xan);
    // Move Wednesday's session to Thursday, after Thursday's — renewal period.
    const r = await move(wed.id, 3, "11:00", "12:00");
    expect(r.success, JSON.stringify(r)).toBe(true);
    expect((await prisma.session.findUniqueOrThrow({ where: { id: wed.id } })).authorizationId).toBe(w.auths.XanRenewal);
    await expectClean();
  });

  it("refuses to book a client whose authorization has expired", async () => {
    const r = await bookSession({
      name: "Direct Therapy", sessionTypeId: w.types.direct, providerId: w.providers.Dee, clientId: w.clients.Yul,
      startTime: at(dayOf(0), "14:00"), endTime: at(dayOf(0), "16:00"), billable: true, locationType: "CENTER", centerId: w.centerId,
    });
    expect(r.success).toBe(false);
    expect(JSON.stringify(r)).toMatch(/no active authorization/i);
    await expectClean();
  });

  it("refuses to move a cancelled session", async () => {
    const s = await sessionOf("Sam", 4);
    await cancelSession(s.id, "CLIENT");
    expect(await move(s.id, 4, "09:30", "11:30")).toMatchObject({ success: false, error: expect.stringMatching(/cancelled/) });
    await expectClean();
  });

  it("refuses to move a home session to an RBT who isn't approved for that home", async () => {
    const s = await sessionOf("Wes", 1);
    await prisma.session.update({ where: { id: s.id }, data: { providerId: w.providers.Dee } }); // simulate a swap attempt
    const r = await move(s.id, 1, "15:30", "17:30");
    expect(r.success).toBe(false);
    expect(JSON.stringify(r)).toMatch(/approved/i);
  });

  it("two schedulers drag sessions into the same RBT slot at once: exactly one wins", async () => {
    const zed = await sessionOf("Zed", 0);        // Dee 8–10
    const uma = await sessionOf("Uma", 0, "Dee"); // Dee 1–2
    const results = await Promise.all([
      move(zed.id, 0, "14:00", "15:00"),
      move(uma.id, 0, "14:00", "15:00"),
    ]);
    expect(results.filter((r) => r.success)).toHaveLength(1);
    await expectClean();
  });

  // ── Restoring and make-ups ────────────────────────────────────────────────

  it("restoring a cancelled session relinks its authorization", async () => {
    const s = await sessionOf("Sam", 2);
    await cancelSession(s.id, "CLIENT");
    expect((await uncancelSession(s.id)).success).toBe(true);
    expect(await prisma.session.findUniqueOrThrow({ where: { id: s.id } })).toMatchObject({ status: "SCHEDULED", authorizationId: w.auths.Sam, billable: true });
    await expectClean();
  });

  it("make-up after a cancellation: suggestions stay within the auth, and booking one keeps the week legal", async () => {
    const s = await sessionOf("Tia", 0);
    await cancelSession(s.id, "CLIENT");
    const result = await fetchMakeupSuggestions(s.id);
    expect(result).not.toBeNull();
    expect(result!.authHeadroom).toBeCloseTo(4);
    for (const sug of result!.suggestions) expect(sug.availableMinutes).toBeLessThanOrEqual(4 * 60);
    if (result!.suggestions.length) {
      const r = await bookMakeupSession(result!, result!.suggestions[0]);
      expect(r.success, r.error).toBe(true);
    }
    await expectClean();
  });

  it("make-up suggestions still work for a session on the last day of an auth", async () => {
    const wed = await sessionOf("Xan", 2); // Xan's current auth ends Wednesday
    await cancelSession(wed.id, "CLIENT");
    expect(await fetchMakeupSuggestions(wed.id)).not.toBeNull();
    expect((await uncancelSession(wed.id)).success).toBe(true);
    expect((await prisma.session.findUniqueOrThrow({ where: { id: wed.id } })).authorizationId).toBe(w.auths.Xan);
    await expectClean();
  });

  it("restoring a cancellation after its make-up is booked elsewhere doesn't push the client over their hours", async () => {
    // Tia (20 h cap, fully booked) cancels Thursday; the hours are made up Friday 12–1 and Monday 5–6.
    const thu = await sessionOf("Tia", 3);
    await cancelSession(thu.id, "CLIENT"); // 16 h
    const mk = (day: number, start: string, end: string) => bookSession({
      name: "Make-up session", sessionTypeId: w.types.direct, providerId: w.providers.Bea, clientId: w.clients.Tia,
      startTime: at(dayOf(day), start), endTime: at(dayOf(day), end), billable: true, locationType: "CENTER", centerId: w.centerId,
    });
    expect((await mk(4, "12:00", "13:00")).success).toBe(true); // 17 h
    expect((await mk(0, "17:00", "18:00")).success).toBe(true); // 18 h
    // Family says Thursday works after all. Restoring it (4 h) would make 22 h.
    const r = await uncancelSession(thu.id);
    if (r.success) {
      expect(await weeklyHours(w.clients.Tia, thu.startTime)).toBeLessThanOrEqual(20);
    } else {
      expect(r.error).toMatch(/authorized|hours/i);
    }
    await expectClean();
  });

  // ── Same-day swaps (auto-schedule after cancellations) ────────────────────

  it("a single cancellation creates no new proposals", async () => {
    vi.setSystemTime(at(dayOf(3), "07:00"));
    await cancelSession((await sessionOf("Uma", 3)).id, "PROVIDER");
    const proposals = await propose(3);
    expect(proposals.map((p) => `${p.client.firstName}/${p.provider.firstName}`)).toEqual([]);
    await expectClean();
  });

  it("provider cancels + a different client cancels the same day: the freed RBT is offered to the displaced client only", async () => {
    vi.setSystemTime(at(dayOf(3), "07:00"));
    await cancelSession((await sessionOf("Uma", 3)).id, "PROVIDER"); // Cal out → Uma displaced 9–1
    await cancelSession((await sessionOf("Sam", 3)).id, "CLIENT");   // Sam out → Ava free 9–12
    const proposals = await propose(3);
    expect(proposals.length).toBeGreaterThan(0);
    for (const p of proposals) {
      expect(p.clientId).toBe(w.clients.Uma);
      expect(p.providerId).toBe(w.providers.Ava);
    }
    // Approve the swap: it becomes a booked session linked to Uma's auth.
    const approved = await approveProposedSession(proposals[0].id);
    expect(approved.success, JSON.stringify(approved)).toBe(true);
    const booked = await prisma.session.findFirstOrThrow({ where: { clientId: w.clients.Uma, providerId: w.providers.Ava, status: "SCHEDULED" } });
    expect(booked.authorizationId).toBe(w.auths.Uma);
    await expectClean();
  });

  it("mid-day: proposals never start before 'now'", async () => {
    vi.setSystemTime(at(dayOf(3), "10:15"));
    await cancelSession((await sessionOf("Uma", 3)).id, "PROVIDER");
    await cancelSession((await sessionOf("Sam", 3)).id, "CLIENT");
    const proposals = await propose(3, at(dayOf(3), "10:15"));
    for (const p of proposals) expect(p.startTime.getTime()).toBeGreaterThanOrEqual(at(dayOf(3), "10:15").getTime());
    await expectClean();
  });
});
