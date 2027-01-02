// Builds a clinic in the throwaway test database: a center, RBTs, clients with
// availability and authorizations, and a week of booked direct-therapy
// sessions for the cancel/move tests to work on.
//
// Two sources:
//   - Synthetic (default, committed): a small made-up clinic with the edge
//     cases the scenario tests rely on.
//   - Real (local only): set REALTIME_ROSTER to the roster JSON and
//     REALTIME_AUTHS to the CentralReach authorization CSV. Both files stay
//     outside this public repo; only this generic loader is committed.

import * as fs from "fs";
import * as XLSX from "xlsx";
import type { DayOfWeek, LocationType, Prisma, RbtLevel } from "@prisma/client";
import { prisma } from "@/lib/prisma";
import { availabilityRows, clientMinimumLevel, providerLevel, WEEKDAYS, type RosterFile } from "../../scripts/lib/roster";
import { matchByName } from "../../scripts/lib/roster";
import { selectAuthorizations, type Row } from "../../scripts/lib/authExport";

export const TZ = "America/New_York";
/** Monday of the simulated week. */
export const WEEK_MONDAY = process.env.REALTIME_WEEK ?? "2027-01-04";

const DAY_NAMES: DayOfWeek[] = ["SUNDAY", "MONDAY", "TUESDAY", "WEDNESDAY", "THURSDAY", "FRIDAY", "SATURDAY"];

// ─── Time helpers ─────────────────────────────────────────────────────────────

/** YYYY-MM-DD of the weekday in the simulated week (0 = Monday). */
export function dayOf(index: number): string {
  const d = new Date(`${WEEK_MONDAY}T12:00:00Z`);
  d.setUTCDate(d.getUTCDate() + index);
  return d.toISOString().slice(0, 10);
}

export function dayOfWeek(date: string): DayOfWeek {
  return DAY_NAMES[new Date(`${date}T12:00:00Z`).getUTCDay()];
}

/** Local wall-clock time in the center's timezone → UTC Date. */
export function at(date: string, hhmm: string): Date {
  const [h, m] = hhmm.split(":").map(Number);
  const guess = new Date(`${date}T${hhmm.padStart(5, "0")}:00Z`);
  const parts = new Intl.DateTimeFormat("en-US", { timeZone: TZ, hour: "2-digit", minute: "2-digit", hour12: false }).formatToParts(guess);
  const localH = Number(parts.find((p) => p.type === "hour")!.value) % 24;
  const localM = Number(parts.find((p) => p.type === "minute")!.value);
  const offsetMins = (localH * 60 + localM) - (h * 60 + m);
  const wrapped = ((offsetMins + 720) % 1440) - 720; // -12h..+12h
  return new Date(guess.getTime() - wrapped * 60_000);
}

/** UTC Date → "HH:MM" in the center's timezone. */
export function localTime(d: Date): string {
  return new Intl.DateTimeFormat("en-GB", { timeZone: TZ, hour: "2-digit", minute: "2-digit", hour12: false }).format(d);
}

export function localDate(d: Date): string {
  return new Intl.DateTimeFormat("en-CA", { timeZone: TZ, year: "numeric", month: "2-digit", day: "2-digit" }).format(d);
}

const mins = (hhmm: string) => { const [h, m] = hhmm.split(":").map(Number); return h * 60 + m; };
const hhmm = (n: number) => `${String(Math.floor(n / 60)).padStart(2, "0")}:${String(n % 60).padStart(2, "0")}`;

// ─── World ────────────────────────────────────────────────────────────────────

export interface World {
  source: "synthetic" | "real";
  centerId: string;
  types: { direct: string; directHome: string; bcba: string; cancellation: string; driveTime: string };
  clients: Record<string, string>;   // label → id
  providers: Record<string, string>; // label → id
  auths: Record<string, string>;     // label → id (synthetic only)
  notes: string[];                   // caveats about how the world was built
}

export async function resetDatabase() {
  const tables = await prisma.$queryRaw<Array<{ tablename: string }>>`
    SELECT tablename FROM pg_tables WHERE schemaname = 'public' AND tablename <> '_prisma_migrations'`;
  if (tables.length) {
    await prisma.$executeRawUnsafe(`TRUNCATE ${tables.map((t) => `"${t.tablename}"`).join(", ")} RESTART IDENTITY CASCADE`);
  }
}

async function baseTypesAndCenter() {
  const mk = (name: string, billable: boolean, serviceCode: string | null, requiresBcba = false) =>
    prisma.sessionType.create({ data: { name, billable, serviceCode, requiresBcba } });
  const [direct, directHome, bcba, cancellation, driveTime] = [
    await mk("Direct Therapy", true, "97153"),
    await mk("Direct Therapy Home", true, "97153"),
    await mk("BCBA Supervision", true, "97155", true),
    await mk("Cancellation", false, null),
    await mk("Drive Time", false, null),
  ];
  const center = await prisma.center.create({
    data: { name: "Test Center", timezone: TZ, defaultSessionHours: 4, latitude: 35.79, longitude: -78.78 },
  });
  return {
    centerId: center.id,
    types: { direct: direct.id, directHome: directHome.id, bcba: bcba.id, cancellation: cancellation.id, driveTime: driveTime.id },
  };
}

type ProviderSpec = { label: string; gender?: string; level?: RbtLevel | null; position?: "RBT" | "BCBA"; start?: string; end?: string; days?: DayOfWeek[] };

async function createProvider(centerId: string, p: ProviderSpec) {
  return prisma.provider.create({
    data: {
      firstName: p.label, lastName: "Test", position: p.position ?? "RBT", rbtLevel: p.level ?? null,
      gender: p.gender ?? "female", centerId,
      availability: { create: (p.days ?? WEEKDAYS).map((d) => ({ dayOfWeek: d, startTime: p.start ?? "08:00", endTime: p.end ?? "18:00" })) },
    },
  });
}

type ClientSpec = {
  label: string; location?: LocationType; femaleOnly?: boolean; minLevel?: RbtLevel | null;
  windows: Array<{ days: DayOfWeek[]; start: string; end: string }>;
  lat?: number; lng?: number;
};

async function createClient(centerId: string, c: ClientSpec) {
  return prisma.client.create({
    data: {
      firstName: c.label, lastName: "Test", dateOfBirth: new Date("2018-01-01"), gender: "unknown",
      activeDate: new Date("2025-01-01"), insurance: "Test Payor", centerId,
      preferredLocation: c.location ?? "CENTER", femaleProviderOnly: c.femaleOnly ?? false, minimumRbtLevel: c.minLevel ?? null,
      latitude: c.lat ?? null, longitude: c.lng ?? null,
      street: c.lat != null ? "1 Test St" : null, city: c.lat != null ? "Cary" : null, state: c.lat != null ? "NC" : null,
      availability: { create: c.windows.flatMap((w) => w.days.map((d) => ({ dayOfWeek: d, startTime: w.start, endTime: w.end }))) },
    },
  });
}

async function createAuth(clientId: string, start: string, end: string, perWeek: number, notes?: string) {
  return prisma.authorization.create({
    data: {
      clientId, serviceCode: "97153", approvedHoursPerWeek: perWeek, authNumber: `TEST-${start}`,
      startDate: new Date(`${start}T00:00:00.000Z`), endDate: new Date(`${end}T00:00:00.000Z`), notes: notes ?? null,
    },
  });
}

/** Books a session straight into the DB (baseline only — tests go through the real actions). */
async function seedSession(w: Pick<World, "centerId" | "types">, s: {
  clientId: string; providerId: string; date: string; start: string; end: string; authorizationId: string | null; location?: LocationType;
}) {
  const location = s.location ?? "CENTER";
  const data: Prisma.SessionUncheckedCreateInput = {
    name: "Direct Therapy", sessionTypeId: location === "HOME" ? w.types.directHome : w.types.direct,
    clientId: s.clientId, providerId: s.providerId, authorizationId: s.authorizationId,
    startTime: at(s.date, s.start), endTime: at(s.date, s.end), timezone: TZ, billable: true,
    status: "SCHEDULED", locationType: location, centerId: w.centerId,
  };
  return prisma.session.create({ data });
}

// ─── Synthetic clinic ─────────────────────────────────────────────────────────
//
// Providers (all Mon–Fri 08:00–18:00 unless noted):
//   Ava  F, level III          Bea  F, level II       Cal  M, level III
//   Dee  F, level II           Eve  F, level III, 14:00–18:00 only
//   Fay  BCBA
//
// Clients, their authorization, and the booked week:
//   Sam   09–12 M–F       15 h/wk   Ava 09–12 M–F              (at cap: 15 h)
//   Tia   12–18 M–F       20 h/wk   Bea 13–17 M–F              (at cap: 20 h)
//   Uma   09–15 M–F       20 h/wk   Cal 09–13 M–Th (16 h)      + Dee 13–14 Mon (17 h)
//   Vic   11–17 M–Th      12 h/wk   Ava 14–17 M–Th             female only, level II
//   Wes   HOME 15–18 M–F  10 h/wk   Eve 15–17 M–F              approved homes: Bea, Eve
//   Xan   09–12 M–F       10 h/wk   Bea 09–11 M–F              current auth ends Wed; PENDING renewal from Thu
//   Yul   09–17 M–F       none      (auth expired last week)
//   Zed   08–18 M–F       30 h/wk   Dee 08–10 Mon, Tue

export async function buildSyntheticWorld(): Promise<World> {
  await resetDatabase();
  const base = await baseTypesAndCenter();
  const w: World = { source: "synthetic", ...base, clients: {}, providers: {}, auths: {}, notes: [] };

  const providers: ProviderSpec[] = [
    { label: "Ava", level: "III" }, { label: "Bea", level: "II" }, { label: "Cal", gender: "male", level: "III" },
    { label: "Dee", level: "II" }, { label: "Eve", level: "III", start: "14:00", end: "18:00" },
    { label: "Fay", position: "BCBA", level: null },
  ];
  for (const p of providers) w.providers[p.label] = (await createProvider(w.centerId, p)).id;

  const M_F = WEEKDAYS as DayOfWeek[];
  const M_TH: DayOfWeek[] = ["MONDAY", "TUESDAY", "WEDNESDAY", "THURSDAY"];
  const clients: ClientSpec[] = [
    { label: "Sam", windows: [{ days: M_F, start: "09:00", end: "12:00" }] },
    { label: "Tia", windows: [{ days: M_F, start: "12:00", end: "18:00" }] },
    { label: "Uma", windows: [{ days: M_F, start: "09:00", end: "15:00" }] },
    { label: "Vic", femaleOnly: true, minLevel: "II", windows: [{ days: M_TH, start: "11:00", end: "17:00" }] },
    { label: "Wes", location: "HOME", windows: [{ days: M_F, start: "15:00", end: "18:00" }], lat: 35.8, lng: -78.8 },
    { label: "Xan", windows: [{ days: M_F, start: "09:00", end: "12:00" }] },
    { label: "Yul", windows: [{ days: M_F, start: "09:00", end: "17:00" }] },
    { label: "Zed", windows: [{ days: M_F, start: "08:00", end: "18:00" }] },
  ];
  for (const c of clients) w.clients[c.label] = (await createClient(w.centerId, c)).id;

  for (const who of ["Bea", "Eve"]) {
    await prisma.approvedHome.create({ data: { clientId: w.clients.Wes, providerId: w.providers[who] } });
  }

  const wk = { start: "2026-10-01", end: "2027-03-31" };
  w.auths.Sam = (await createAuth(w.clients.Sam, wk.start, wk.end, 15)).id;
  w.auths.Tia = (await createAuth(w.clients.Tia, wk.start, wk.end, 20)).id;
  w.auths.Uma = (await createAuth(w.clients.Uma, wk.start, wk.end, 20)).id;
  w.auths.Vic = (await createAuth(w.clients.Vic, wk.start, wk.end, 12)).id;
  w.auths.Wes = (await createAuth(w.clients.Wes, wk.start, wk.end, 10)).id;
  w.auths.Xan = (await createAuth(w.clients.Xan, "2026-07-07", dayOf(2), 10)).id;
  w.auths.XanRenewal = (await createAuth(w.clients.Xan, dayOf(3), "2027-04-06", 10, "PENDING — renewal submitted, not yet approved")).id;
  w.auths.Yul = (await createAuth(w.clients.Yul, "2026-07-01", "2026-12-31", 20)).id;
  w.auths.Zed = (await createAuth(w.clients.Zed, wk.start, wk.end, 30)).id;

  const book = (client: string, provider: string, days: number[], start: string, end: string, auth?: (d: number) => string, location?: LocationType) =>
    Promise.all(days.map((d) => seedSession(w, {
      clientId: w.clients[client], providerId: w.providers[provider], date: dayOf(d), start, end,
      authorizationId: auth ? auth(d) : w.auths[client], location,
    })));

  await book("Sam", "Ava", [0, 1, 2, 3, 4], "09:00", "12:00");
  await book("Tia", "Bea", [0, 1, 2, 3, 4], "13:00", "17:00");
  await book("Uma", "Cal", [0, 1, 2, 3], "09:00", "13:00");
  await book("Uma", "Dee", [0], "13:00", "14:00");
  await book("Vic", "Ava", [0, 1, 2, 3], "14:00", "17:00");
  await book("Wes", "Eve", [0, 1, 2, 3, 4], "15:00", "17:00", undefined, "HOME");
  await book("Xan", "Bea", [0, 1, 2, 3, 4], "09:00", "11:00", (d) => (d <= 2 ? w.auths.Xan : w.auths.XanRenewal));
  await book("Zed", "Dee", [0, 1], "08:00", "10:00");

  return w;
}

// ─── Real clinic (local only) ─────────────────────────────────────────────────
//
// Clients and RBTs come from the roster JSON, authorizations from the
// CentralReach export. The baseline week is built greedily: each client's
// roster windows are filled with the first RBT who is free, qualified and
// working, until the client's weekly auth is used. RBT gender isn't on the
// roster, so every RBT is treated as female (female-only clients stay
// bookable); drive times are estimates (no Maps key in tests).

export function realWorldConfigured(): boolean {
  return !!(process.env.REALTIME_ROSTER && process.env.REALTIME_AUTHS);
}

export async function buildRealWorld(): Promise<World> {
  const roster = JSON.parse(fs.readFileSync(process.env.REALTIME_ROSTER!, "utf8")) as RosterFile;
  const wb = XLSX.readFile(process.env.REALTIME_AUTHS!, { raw: true });
  const rows = XLSX.utils.sheet_to_json<Row>(wb.Sheets[wb.SheetNames[0]], { raw: false, defval: "" });
  const { byClient } = selectAuthorizations(rows, { asOf: dayOf(0) });

  await resetDatabase();
  const base = await baseTypesAndCenter();
  const w: World = { source: "real", ...base, clients: {}, providers: {}, auths: {}, notes: [] };
  w.notes.push("RBT gender is not on the roster — every RBT treated as female.");
  w.notes.push("No Maps key in tests — drive times are estimates / the 15-minute minimum.");

  const providerRows: Array<{ id: string; level: RbtLevel; start: string; end: string }> = [];
  for (const p of roster.providers) {
    if (!p.hours) { w.notes.push(`RBT ${p.name}: no hours on the roster — left out.`); continue; }
    const created = await createProvider(w.centerId, { label: p.name, level: providerLevel(p.level), start: p.hours.start, end: p.hours.end });
    w.providers[p.name] = created.id;
    providerRows.push({ id: created.id, level: providerLevel(p.level), start: p.hours.start, end: p.hours.end });
  }

  // Match roster clients to export clients by first name (+ aliases / last initial).
  const exportClients = [...byClient.values()].map((list) => ({
    // Last word as the last name, so a middle initial doesn't hide it ("Noah J Davis" is Noah D.).
    auths: list, firstName: list[0].clientName.split(" ")[0], lastName: list[0].clientName.split(" ").slice(-1)[0],
  }));

  const levelRank = (l: RbtLevel | null) => (l === "III" ? 3 : l === "II" ? 2 : l === "I" ? 1 : 0);
  const providerBusy = new Map<string, Array<[number, number]>>(); // providerId → [startMs, endMs]
  const free = (pid: string, s: Date, e: Date) =>
    !(providerBusy.get(pid) ?? []).some(([a, b]) => a < e.getTime() && s.getTime() < b);

  for (const rc of roster.clients) {
    const label = rc.lastInitial ? `${rc.name} ${rc.lastInitial}.` : rc.name;
    const m = matchByName(exportClients, [rc.name, ...(rc.aliases ?? [])], rc.lastInitial);
    const minLevel = clientMinimumLevel(rc.level);
    const location: LocationType = rc.location === "HYBRID" ? "CENTER" : rc.location;
    const created = await createClient(w.centerId, {
      label: rc.name, location: rc.location, femaleOnly: rc.femaleOnly, minLevel,
      windows: rc.windows, lat: location === "HOME" ? 35.79 : undefined, lng: location === "HOME" ? -78.78 : undefined,
    });
    await prisma.client.update({ where: { id: created.id }, data: { lastName: m.kind === "match" ? m.record.lastName : "(no auth)" } });
    w.clients[label] = created.id;

    if (m.kind !== "match") {
      w.notes.push(`${label}: ${m.kind === "none" ? "no 97153 auth in the export" : "more than one export match"} — no sessions booked.`);
      continue;
    }

    const authIds: Array<{ id: string; start: string; end: string; perWeek: number }> = [];
    for (const a of m.record.auths) {
      const auth = await createAuth(created.id, a.startDate, a.endDate, a.approvedHoursPerWeek, a.pending ? "PENDING" : undefined);
      authIds.push({ id: auth.id, start: a.startDate, end: a.endDate, perWeek: a.approvedHoursPerWeek });
    }

    const usedByAuth = new Map<string, number>();
    const rows2 = availabilityRows(rc.windows);
    for (let d = 0; d < 5; d++) {
      const date = dayOf(d);
      const auth = authIds.find((a) => a.start <= date && date <= a.end);
      if (!auth) continue;
      for (const win of rows2.filter((r) => r.dayOfWeek === dayOfWeek(date))) {
        const left = auth.perWeek - (usedByAuth.get(auth.id) ?? 0);
        const lenMins = Math.min(mins(win.endTime) - mins(win.startTime), Math.floor(left * 4) * 15);
        if (lenMins < 60) continue;
        const start = win.startTime, end = hhmm(mins(win.startTime) + lenMins);
        const s = at(date, start), e = at(date, end);
        const rbt = providerRows.find((p) =>
          levelRank(p.level) >= levelRank(minLevel) &&
          mins(p.start) <= mins(start) && mins(end) <= mins(p.end) &&
          free(p.id, s, e));
        if (!rbt) continue;
        if (location === "HOME") {
          await prisma.approvedHome.upsert({
            where: { clientId_providerId: { clientId: created.id, providerId: rbt.id } },
            update: {}, create: { clientId: created.id, providerId: rbt.id },
          });
        }
        await seedSession(w, { clientId: created.id, providerId: rbt.id, date, start, end, authorizationId: auth.id, location });
        providerBusy.set(rbt.id, [...(providerBusy.get(rbt.id) ?? []), [s.getTime(), e.getTime()]]);
        usedByAuth.set(auth.id, (usedByAuth.get(auth.id) ?? 0) + lenMins / 60);
      }
    }
  }
  return w;
}

export async function buildWorld(): Promise<World> {
  return realWorldConfigured() ? buildRealWorld() : buildSyntheticWorld();
}
