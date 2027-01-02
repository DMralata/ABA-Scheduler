// ─── Apply a roster sheet ─────────────────────────────────────────────────────
// Updates client and RBT scheduling data from a roster file:
//   Clients:   availability (days/times), default session length, preferred
//              location, female-RBT-only, minimum RBT level
//   Providers: availability (Mon–Fri working hours), RBT level
//
// The roster is a JSON file (see scripts/lib/roster.ts → RosterFile) kept
// OUTSIDE the repo — this repository is public, so names and schedules must
// never be committed.
//
// Usage:
//   npx tsx scripts/apply-roster-sheet.ts --file ~/path/roster.json            # dry run: prints every change
//   npx tsx scripts/apply-roster-sheet.ts --file ~/path/roster.json --apply    # writes
//
// Safety:
//   - Dry run by default. Nothing is written without --apply.
//   - Matches active records by first name (plus aliases / last initial).
//     Never creates anyone, never deactivates anyone, never guesses between
//     two people with the same name — those are reported and skipped.
//   - Availability is replaced per person, in one transaction per person.
//   - Existing sessions, authorizations and proposals are not touched.

import { PrismaClient } from "@prisma/client";
import * as fs from "fs";
import * as path from "path";
import {
  availabilityRows, clientMinimumLevel, describeAvailability, matchByName,
  providerLevel, sessionLengthHours, validateWindow, weeklyHours, WEEKDAYS,
  type RosterFile,
} from "./lib/roster";

const prisma = new PrismaClient();

function arg(name: string): string | undefined {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 ? process.argv[i + 1] : undefined;
}
const FILE = arg("file");
const APPLY = process.argv.includes("--apply");

if (!FILE) {
  console.error("Usage: npx tsx scripts/apply-roster-sheet.ts --file <roster.json> [--apply]");
  process.exit(1);
}

type Change = { field: string; from: string; to: string };
const fmt = (v: unknown) => (v === null || v === undefined || v === "" ? "—" : String(v));

async function main() {
  const roster = JSON.parse(fs.readFileSync(path.resolve(FILE!), "utf8")) as RosterFile;
  console.log(`${APPLY ? "APPLYING" : "DRY RUN (no changes written)"} — roster: ${roster.source}\n`);

  // Validate every window before touching anything.
  const problems: string[] = [];
  for (const c of roster.clients) {
    for (const w of c.windows) {
      const p = validateWindow(w);
      if (p) problems.push(`client ${c.name}: ${p}`);
    }
  }
  for (const p of roster.providers) {
    if (p.hours) {
      const e = validateWindow({ days: WEEKDAYS, ...p.hours });
      if (e) problems.push(`provider ${p.name}: ${e}`);
    }
  }
  if (problems.length) {
    console.error("Roster file has problems — nothing done:\n  " + problems.join("\n  "));
    process.exit(1);
  }

  const now = new Date();
  const activeClients = await prisma.client.findMany({
    where: { OR: [{ terminationDate: null }, { terminationDate: { gt: now } }] },
    select: {
      id: true, firstName: true, lastName: true, preferredLocation: true,
      femaleProviderOnly: true, minimumRbtLevel: true, defaultSessionHours: true,
      availability: { select: { dayOfWeek: true, startTime: true, endTime: true } },
    },
  });
  const activeProviders = await prisma.provider.findMany({
    where: { status: "ACTIVE" },
    select: {
      id: true, firstName: true, lastName: true, rbtLevel: true, position: true,
      availability: { select: { dayOfWeek: true, startTime: true, endTime: true } },
    },
  });

  const skipped: string[] = [];
  let clientsChanged = 0, providersChanged = 0, unchanged = 0;

  // ── Clients ────────────────────────────────────────────────────────────────
  console.log("CLIENTS");
  for (const row of roster.clients) {
    const label = row.lastInitial ? `${row.name} ${row.lastInitial}.` : row.name;
    const m = matchByName(activeClients, [row.name, ...(row.aliases ?? [])], row.lastInitial);
    if (m.kind === "none") { skipped.push(`client ${label}: no active client with that first name`); continue; }
    if (m.kind === "ambiguous") {
      skipped.push(`client ${label}: ${m.records.length} active matches (${m.records.map((r) => r.lastName).join(", ")}) — add a last initial`);
      continue;
    }
    const db = m.record;
    const rows = availabilityRows(row.windows);
    const next = {
      preferredLocation: row.location,
      femaleProviderOnly: row.femaleOnly,
      minimumRbtLevel: clientMinimumLevel(row.level),
      defaultSessionHours: sessionLengthHours(row.windows),
    };
    const changes: Change[] = [];
    if (db.preferredLocation !== next.preferredLocation) changes.push({ field: "location", from: fmt(db.preferredLocation), to: next.preferredLocation });
    if (db.femaleProviderOnly !== next.femaleProviderOnly) changes.push({ field: "female RBT only", from: fmt(db.femaleProviderOnly), to: String(next.femaleProviderOnly) });
    if ((db.minimumRbtLevel ?? null) !== next.minimumRbtLevel) changes.push({ field: "min RBT level", from: fmt(db.minimumRbtLevel), to: fmt(next.minimumRbtLevel) });
    if ((db.defaultSessionHours ?? null) !== next.defaultSessionHours) changes.push({ field: "session hours", from: fmt(db.defaultSessionHours), to: String(next.defaultSessionHours) });
    const before = describeAvailability(db.availability), after = describeAvailability(rows);
    if (before !== after) changes.push({ field: "availability", from: before, to: after });

    const header = `  ${db.firstName} ${db.lastName}  (${weeklyHours(row.windows)} h/week${row.level === 4 ? ", sheet level 4 → stored as III" : ""}${row.note ? `; ${row.note}` : ""})`;
    if (changes.length === 0) { unchanged++; console.log(`${header} — already matches`); continue; }
    console.log(header);
    for (const c of changes) console.log(`      ${c.field}: ${c.from}  →  ${c.to}`);
    clientsChanged++;

    if (APPLY) {
      await prisma.$transaction([
        prisma.client.update({ where: { id: db.id }, data: next }),
        prisma.clientAvailability.deleteMany({ where: { clientId: db.id } }),
        prisma.clientAvailability.createMany({ data: rows.map((r) => ({ clientId: db.id, ...r })) }),
      ]);
    }
  }

  // ── Providers ──────────────────────────────────────────────────────────────
  console.log("\nRBTS");
  for (const row of roster.providers) {
    const m = matchByName(activeProviders.filter((p) => p.position === "RBT"), [row.name]);
    if (m.kind === "none") { skipped.push(`RBT ${row.name}: no active RBT with that first name`); continue; }
    if (m.kind === "ambiguous") {
      skipped.push(`RBT ${row.name}: ${m.records.length} active matches (${m.records.map((r) => r.lastName).join(", ")})`);
      continue;
    }
    const db = m.record;
    const level = providerLevel(row.level);
    const rows = row.hours ? availabilityRows([{ days: WEEKDAYS, ...row.hours }]) : null;
    const changes: Change[] = [];
    if (db.rbtLevel !== level) changes.push({ field: "RBT level", from: fmt(db.rbtLevel), to: level });
    if (rows) {
      const before = describeAvailability(db.availability), after = describeAvailability(rows);
      if (before !== after) changes.push({ field: "availability", from: before, to: after });
    }
    const header = `  ${db.firstName} ${db.lastName}${rows ? "" : "  (no hours on the sheet — availability left as is)"}`;
    if (changes.length === 0) { unchanged++; console.log(`${header} — already matches`); continue; }
    console.log(header);
    for (const c of changes) console.log(`      ${c.field}: ${c.from}  →  ${c.to}`);
    providersChanged++;

    if (APPLY) {
      await prisma.$transaction([
        prisma.provider.update({ where: { id: db.id }, data: { rbtLevel: level } }),
        ...(rows
          ? [
              prisma.providerAvailability.deleteMany({ where: { providerId: db.id } }),
              prisma.providerAvailability.createMany({ data: rows.map((r) => ({ providerId: db.id, ...r })) }),
            ]
          : []),
      ]);
    }
  }

  // ── Report ─────────────────────────────────────────────────────────────────
  console.log(`\n${APPLY ? "Updated" : "Would update"}: ${clientsChanged} client(s), ${providersChanged} RBT(s). Already matching: ${unchanged}.`);
  if (skipped.length) {
    console.log(`\nSkipped (${skipped.length}) — nothing changed for these:`);
    for (const s of skipped) console.log(`  - ${s}`);
  }
  if (!APPLY) console.log("\nDry run only. Re-run with --apply to write these changes.");
}

main()
  .catch((e) => { console.error(e); process.exit(1); })
  .finally(() => prisma.$disconnect());
