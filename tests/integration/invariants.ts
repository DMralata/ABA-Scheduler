// Rules the live schedule must satisfy after every cancel, move, restore or
// make-up. Read straight from the database, independently of the code paths
// under test, so a bug in an action can't hide behind the same bug here.

import { prisma } from "@/lib/prisma";
import { localDate, TZ } from "./world";

const ACTIVE = ["SCHEDULED", "IN_PROGRESS"] as const;
const COUNTS_TOWARD_AUTH = ["SCHEDULED", "IN_PROGRESS", "COMPLETED"] as const;

/** Monday (YYYY-MM-DD) of the Sunday-to-Saturday week the app uses for auth caps. */
function weekKey(d: Date): string {
  const local = new Date(`${localDate(d)}T12:00:00Z`);
  local.setUTCDate(local.getUTCDate() - local.getUTCDay());
  return local.toISOString().slice(0, 10);
}

const hours = (s: { startTime: Date; endTime: Date }) => (s.endTime.getTime() - s.startTime.getTime()) / 3_600_000;
const label = (s: { client?: { firstName: string } | null; provider?: { firstName: string } | null; startTime: Date; endTime: Date }) =>
  `${s.client?.firstName ?? "—"}/${s.provider?.firstName ?? "—"} ${localDate(s.startTime)} ${s.startTime.toLocaleTimeString("en-US", { timeZone: TZ, hour: "numeric", minute: "2-digit" })}–${s.endTime.toLocaleTimeString("en-US", { timeZone: TZ, hour: "numeric", minute: "2-digit" })}`;

export async function checkInvariants(): Promise<string[]> {
  const problems: string[] = [];
  const sessions = await prisma.session.findMany({
    include: {
      client: { select: { firstName: true } },
      provider: { select: { firstName: true } },
      sessionType: { select: { name: true, serviceCode: true } },
      authorization: { select: { id: true, startDate: true, endDate: true, approvedHoursPerWeek: true } },
    },
    orderBy: { startTime: "asc" },
  });
  const active = sessions.filter((s) => (ACTIVE as readonly string[]).includes(s.status));

  // 1–2. Nobody is in two places at once.
  for (const key of ["providerId", "clientId"] as const) {
    const byParty = new Map<string, typeof active>();
    for (const s of active) {
      const id = s[key];
      if (!id) continue;
      byParty.set(id, [...(byParty.get(id) ?? []), s]);
    }
    for (const list of byParty.values()) {
      for (let i = 1; i < list.length; i++) {
        if (list[i].startTime < list[i - 1].endTime) {
          problems.push(`${key === "providerId" ? "provider" : "client"} double-booked: ${label(list[i - 1])} and ${label(list[i])}`);
        }
      }
    }
  }

  // 3. Every booked direct-therapy session is linked to an auth that covers its date.
  for (const s of active) {
    if (!s.billable || !s.clientId || !s.sessionType.name.startsWith("Direct Therapy")) continue;
    if (!s.authorization) { problems.push(`no authorization linked: ${label(s)}`); continue; }
    const day = localDate(s.startTime);
    const from = s.authorization.startDate.toISOString().slice(0, 10);
    const to = s.authorization.endDate.toISOString().slice(0, 10);
    if (day < from || day > to) problems.push(`authorization ${from}–${to} does not cover ${label(s)}`);
  }

  // 4. Weekly billable hours per auth stay within the authorized hours.
  const perAuthWeek = new Map<string, { hours: number; cap: number; who: string; week: string }>();
  for (const s of sessions) {
    if (!(COUNTS_TOWARD_AUTH as readonly string[]).includes(s.status) || !s.billable || !s.authorization) continue;
    const k = `${s.authorization.id}|${weekKey(s.startTime)}`;
    const cur = perAuthWeek.get(k) ?? { hours: 0, cap: s.authorization.approvedHoursPerWeek, who: s.client?.firstName ?? "?", week: weekKey(s.startTime) };
    cur.hours += hours(s);
    perAuthWeek.set(k, cur);
  }
  for (const v of perAuthWeek.values()) {
    if (v.hours > v.cap + 1e-6) problems.push(`${v.who} over authorized hours week of ${v.week}: ${v.hours} h booked, ${v.cap} h authorized`);
  }

  // 5. A cancelled session is not billed and holds no auth hours.
  for (const s of sessions.filter((x) => x.status === "CANCELLED")) {
    if (s.billable || s.authorizationId) problems.push(`cancelled session still billable/linked: ${label(s)}`);
    if (!s.cancelledBy) problems.push(`cancelled session with no cancelledBy: ${label(s)}`);
  }

  // 6. No approved proposal points at a cancelled session (its hours would be counted twice).
  const stale = await prisma.proposedSession.count({ where: { status: "APPROVED", session: { status: "CANCELLED" } } });
  if (stale) problems.push(`${stale} approved proposal(s) still attached to cancelled sessions`);

  // 7. No orphaned Drive Time next to a cancelled session.
  for (const s of sessions.filter((x) => x.status === "SCHEDULED" && x.sessionType.name === "Drive Time")) {
    const touches = active.some((a) => a.providerId === s.providerId && a.id !== s.id &&
      (a.endTime.getTime() === s.startTime.getTime() || a.startTime.getTime() === s.endTime.getTime()));
    if (!touches) problems.push(`orphaned drive time: ${label(s)}`);
  }

  return problems;
}

/** Billable hours a client has booked in the Sunday–Saturday week containing `date`. */
export async function weeklyHours(clientId: string, date: Date): Promise<number> {
  const key = weekKey(date);
  const sessions = await prisma.session.findMany({
    where: { clientId, billable: true, status: { in: [...COUNTS_TOWARD_AUTH] } },
    select: { startTime: true, endTime: true },
  });
  return sessions.filter((s) => weekKey(s.startTime) === key).reduce((t, s) => t + hours(s), 0);
}
