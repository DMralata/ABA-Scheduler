// A simulated busy week: a long random stream of the things that happen in
// real time — client and provider cancellations, call-outs for the rest of the
// day, sessions dragged to a new time or day, lengthened or shortened,
// cancellations restored, make-ups booked from the suggestions, and same-day
// auto-schedule swaps approved. Every operation goes through the app's real
// server actions; after every one the whole schedule is re-checked.
//
// Rejections are expected (a move onto a booked RBT should be refused) — what
// must never happen is a crash or a schedule that breaks an invariant.
//
//   REALTIME_OPS=400 REALTIME_SEED=7 npm run test:realtime
//
// With REALTIME_ROSTER / REALTIME_AUTHS set (see world.ts) this runs on the
// real clinic instead of the made-up one.

import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import * as fs from "fs";
import { NextRequest } from "next/server";
import { prisma } from "@/lib/prisma";
import { cancelSession, cancelRestOfDay, removeBlock } from "@/lib/actions/cancellations";
import { rescheduleSession, uncancelSession } from "@/lib/actions/sessions";
import { approveProposedSession } from "@/lib/actions/scheduler";
import { fetchMakeupSuggestions, bookMakeupSession } from "@/lib/actions/makeupSuggestions";
import { POST as proposeDay } from "@/app/api/scheduler/propose/route";
import { at, buildWorld, dayOf, localDate, localTime, type World } from "./world";
import { checkInvariants } from "./invariants";

const OPS = Number(process.env.REALTIME_OPS ?? 150);
const SEED = Number(process.env.REALTIME_SEED ?? 20270104);

// Small deterministic PRNG so a failing run can be replayed with the same seed.
function mulberry32(seed: number) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

type Outcome = { op: string; ok: boolean; detail: string; why?: string };

let w: World;
const rand = mulberry32(SEED);
const pick = <T,>(xs: T[]): T => xs[Math.floor(rand() * xs.length)];
const MIN = 60_000;

async function activeDirectSessions() {
  return prisma.session.findMany({
    where: { status: "SCHEDULED", billable: true, clientId: { not: null }, sessionType: { name: { startsWith: "Direct Therapy" } } },
    include: { client: { select: { firstName: true } }, provider: { select: { firstName: true } } },
    orderBy: { id: "asc" },
  });
}

const describeSession = (s: { client: { firstName: string } | null; provider: { firstName: string } | null; startTime: Date; endTime: Date }) =>
  `${s.client?.firstName}/${s.provider?.firstName} ${localDate(s.startTime)} ${localTime(s.startTime)}–${localTime(s.endTime)}`;

const reason = (r: { success: boolean; error?: string; failures?: Array<{ reason: string }> }) =>
  r.success ? "ok" : (r.failures?.map((f) => f.reason).join("; ") || r.error || "rejected");

async function step(): Promise<Outcome | null> {
  const roll = rand();
  const sessions = await activeDirectSessions();

  if (roll < 0.28 && sessions.length) {
    const s = pick(sessions);
    const by = rand() < 0.7 ? "CLIENT" : "PROVIDER";
    const r = await cancelSession(s.id, by, by === "CLIENT" ? "SICK" : "PROVIDER_SICK");
    return { op: `cancel (${by.toLowerCase()})`, ok: r.success, detail: `${describeSession(s)} → ${reason(r)}`, why: reason(r) };
  }

  if (roll < 0.63 && sessions.length) {
    const s = pick(sessions);
    const len = s.endTime.getTime() - s.startTime.getTime();
    const kind = pick(["shift", "shift", "other day", "lengthen", "shorten"] as const);
    let start = s.startTime, end = s.endTime;
    if (kind === "shift") {
      const delta = pick([-120, -90, -60, -30, 30, 60, 90, 120]) * MIN;
      start = new Date(start.getTime() + delta); end = new Date(end.getTime() + delta);
    } else if (kind === "other day") {
      const day = Math.floor(rand() * 5);
      start = at(dayOf(day), localTime(s.startTime)); end = new Date(start.getTime() + len);
    } else if (kind === "lengthen") {
      end = new Date(end.getTime() + pick([30, 60]) * MIN);
    } else {
      if (len <= 90 * MIN) return null;
      end = new Date(end.getTime() - 30 * MIN);
    }
    const r = await rescheduleSession(s.id, { startTime: start, endTime: end });
    return { op: `move (${kind})`, ok: r.success, detail: `${describeSession(s)} → ${localDate(start)} ${localTime(start)}–${localTime(end)}: ${reason(r)}`, why: reason(r) };
  }

  if (roll < 0.73) {
    const cancelled = await prisma.session.findMany({
      where: { status: "CANCELLED", clientId: { not: null } },
      include: { client: { select: { firstName: true } }, provider: { select: { firstName: true } } },
      orderBy: { id: "asc" },
    });
    if (!cancelled.length) return null;
    const s = pick(cancelled);
    const r = await uncancelSession(s.id);
    return { op: "restore", ok: r.success, detail: `${describeSession(s)} → ${reason(r)}`, why: reason(r) };
  }

  if (roll < 0.86) {
    const cancelled = await prisma.session.findMany({
      where: { status: "CANCELLED", clientId: { not: null } },
      include: { client: { select: { firstName: true } }, provider: { select: { firstName: true } } },
      orderBy: { id: "asc" },
    });
    if (!cancelled.length) return null;
    const s = pick(cancelled);
    const result = await fetchMakeupSuggestions(s.id);
    if (!result?.suggestions.length) return { op: "make-up", ok: false, detail: `${describeSession(s)} → no suggestions`, why: result ? "make-up: no open slot this week" : "make-up: not offered for this session" };
    const sug = pick(result.suggestions);
    const r = await bookMakeupSession(result, sug);
    return { op: `make-up (${sug.type.toLowerCase()})`, ok: r.success, detail: `${describeSession(s)} → ${sug.suggestionText}: ${r.success ? "ok" : r.error}`, why: r.error };
  }

  if (roll < 0.93 && sessions.length) {
    const s = pick(sessions);
    const party = rand() < 0.5 ? "CLIENT" : "PROVIDER";
    const r = await cancelRestOfDay(s.id, party);
    const out: Outcome = { op: `rest of day (${party.toLowerCase()})`, ok: r.success, detail: `${describeSession(s)} → ${r.success ? `${r.data.cancelledCount} cancelled` : r.error}`, why: r.success ? undefined : r.error };
    // Half the time they come back and the block is lifted with sessions restored.
    if (r.success && rand() < 0.5) {
      const block = party === "PROVIDER"
        ? await prisma.providerBlock.findFirst({ where: { providerId: s.providerId! }, orderBy: { createdAt: "desc" } })
        : await prisma.clientBlock.findFirst({ where: { clientId: s.clientId! }, orderBy: { createdAt: "desc" } });
      if (block) {
        const rb = await removeBlock(block.id, party, true);
        out.detail += ` · block lifted, ${rb.success ? rb.data.restoredCount : 0} restored`;
      }
    }
    return out;
  }

  // Same-day auto-schedule after cancellations, then approve whatever it proposes.
  const day = Math.floor(rand() * 5);
  const res = await proposeDay(new NextRequest("http://localhost/api/scheduler/propose", {
    method: "POST", body: JSON.stringify({ date: dayOf(day), centerId: w.centerId }),
  }));
  if (res.status !== 200) return { op: "auto-schedule day", ok: false, detail: `${dayOf(day)} → HTTP ${res.status} ${JSON.stringify(await res.json())}` };
  const pending = await prisma.proposedSession.findMany({ where: { status: "PENDING" }, orderBy: { startTime: "asc" } });
  let approved = 0;
  for (const p of pending) if ((await approveProposedSession(p.id)).success) approved++;
  await prisma.proposedSession.updateMany({ where: { status: "PENDING" }, data: { status: "REJECTED", rejectionReason: "test cleanup" } });
  return { op: "auto-schedule day", ok: true, detail: `${dayOf(day)} → ${pending.length} proposed, ${approved} approved` };
}

describe(`busy week: ${OPS} random real-time changes (seed ${SEED})`, () => {
  const outcomes: Outcome[] = [];
  const violations: Array<{ after: Outcome; problems: string[] }> = [];
  const crashes: Array<{ op: number; error: string }> = [];
  let baseline = { sessions: 0, hours: 0 };

  beforeAll(async () => {
    w = await buildWorld();
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(at(dayOf(0), "07:00"));
    const s = await activeDirectSessions();
    baseline = { sessions: s.length, hours: s.reduce((t, x) => t + (x.endTime.getTime() - x.startTime.getTime()) / 3_600_000, 0) };
  });

  afterAll(async () => {
    vi.useRealTimers();
    const s = await activeDirectSessions();
    const hours = s.reduce((t, x) => t + (x.endTime.getTime() - x.startTime.getTime()) / 3_600_000, 0);
    const byOp = new Map<string, { ok: number; rejected: number }>();
    for (const o of outcomes) {
      const k = o.op.replace(/ \(.*\)$/, "");
      const cur = byOp.get(k) ?? { ok: 0, rejected: 0 };
      if (o.ok) cur.ok++; else cur.rejected++;
      byOp.set(k, cur);
    }
    const rejections = new Map<string, number>();
    for (const o of outcomes.filter((x) => !x.ok)) {
      const why = (o.why ?? "rejected")
        .replace(/from [A-Z][a-z]{2} \d+, [\d:]+ [AP]M to [A-Z][a-z]{2} \d+, [\d:]+ [AP]M/g, "at that time")
        .replace(/\d+(\.\d+)?/g, "#").slice(0, 140);
      rejections.set(why, (rejections.get(why) ?? 0) + 1);
    }
    const report = {
      world: w.source, seed: SEED, operations: outcomes.length,
      baseline, end: { sessions: s.length, hours: Math.round(hours * 100) / 100 },
      byOperation: Object.fromEntries(byOp),
      topRejectionReasons: [...rejections.entries()].sort((a, b) => b[1] - a[1]).slice(0, 12),
      violations: violations.length, crashes: crashes.length, notes: w.notes,
    };
    console.log("\n" + JSON.stringify(report, null, 2));
    if (process.env.REALTIME_REPORT) {
      fs.writeFileSync(process.env.REALTIME_REPORT, JSON.stringify({ ...report, log: outcomes, violationDetail: violations, crashDetail: crashes }, null, 2));
    }
  });

  it("starts from a valid schedule", async () => {
    expect(await checkInvariants()).toEqual([]);
    expect(baseline.sessions).toBeGreaterThan(0);
  });

  it("keeps the schedule valid through every change", async () => {
    for (let i = 0; i < OPS; i++) {
      let outcome: Outcome | null = null;
      try {
        outcome = await step();
      } catch (e) {
        crashes.push({ op: i, error: e instanceof Error ? `${e.message}\n${e.stack}` : String(e) });
        continue;
      }
      if (!outcome) continue;
      outcomes.push(outcome);
      // A make-up the app suggested must be bookable — offering a slot the
      // booking rules then refuse is a bug, not an expected rejection.
      if (outcome.op.startsWith("make-up (") && !outcome.ok) {
        violations.push({ after: outcome, problems: [`suggested make-up could not be booked: ${outcome.why}`] });
        break;
      }
      const problems = await checkInvariants();
      if (problems.length) {
        violations.push({ after: outcome, problems });
        break; // later ops would build on a broken schedule
      }
    }
    expect(crashes).toEqual([]);
    expect(violations).toEqual([]);
    expect(outcomes.filter((o) => o.ok).length).toBeGreaterThan(OPS / 4);
  });
});
