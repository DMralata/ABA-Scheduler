// ─── Import authorizations (CentralReach) ─────────────────────────────────────
// Loads direct-therapy (97153) authorizations from a CentralReach
// "Authorizations" report CSV into the app, as weekly hour caps the scheduler
// and the book/move/cancel actions enforce.
//
// The export holds client names and auth numbers, so it stays OUTSIDE the repo
// (this repository is public). Pass its path on the command line.
//
// Usage:
//   npx tsx scripts/import-authorizations.ts --file ~/Downloads/auths.csv              # dry run
//   npx tsx scripts/import-authorizations.ts --file ~/Downloads/auths.csv --apply      # writes
//   options: --as-of YYYY-MM-DD (default today) · --code 97153
//
// Safety:
//   - Dry run by default. Nothing is written without --apply.
//   - Clients are matched by CentralReach id (Client.externalId), then full
//     name, then a unique first name. No match or more than one → skipped and
//     reported, never guessed. No client is created.
//   - An auth is updated in place when the client already has one with the
//     same service code and start date; otherwise it is created. Other auths
//     are never deleted.
//   - Renewals CentralReach lists as "Pending Auth" are loaded (so the
//     scheduler can book past the current end date) with PENDING in the notes.

import { PrismaClient } from "@prisma/client";
import * as XLSX from "xlsx";
import * as path from "path";
import { authNotes, atRiskOfRunningOut, remainingPace, selectAuthorizations, type Row } from "./lib/authExport";

const prisma = new PrismaClient();

function arg(name: string): string | undefined {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 ? process.argv[i + 1] : undefined;
}
const FILE = arg("file");
const APPLY = process.argv.includes("--apply");
const CODE = arg("code") ?? "97153";
const AS_OF = arg("as-of") ?? new Date().toISOString().slice(0, 10);

if (!FILE) {
  console.error("Usage: npx tsx scripts/import-authorizations.ts --file <auths.csv> [--apply] [--as-of YYYY-MM-DD] [--code 97153]");
  process.exit(1);
}

const norm = (s: string) => s.toLowerCase().replace(/[^a-z]/g, "");

async function main() {
  const wb = XLSX.readFile(path.resolve(FILE!), { raw: true });
  const rows = XLSX.utils.sheet_to_json<Row>(wb.Sheets[wb.SheetNames[0]], { raw: false, defval: "" });
  const { byClient, skipped } = selectAuthorizations(rows, { serviceCode: CODE, asOf: AS_OF });
  console.log(`${APPLY ? "APPLYING" : "DRY RUN (no changes written)"} — ${rows.length} rows, ${byClient.size} clients with ${CODE} auths, as of ${AS_OF}\n`);

  // Auths are matched to sessions by service code. Both direct-therapy session
  // types must carry it, or home sessions won't find the auth.
  const directTypes = await prisma.sessionType.findMany({
    where: { name: { in: ["Direct Therapy", "Direct Therapy Home"] } },
    select: { name: true, serviceCode: true },
  });
  for (const t of directTypes) {
    if (t.serviceCode !== CODE) {
      console.log(`⚠ Session type "${t.name}" has service code ${t.serviceCode ?? "(none)"}, not ${CODE} — its sessions won't match these auths. Set it to ${CODE} before relying on them.\n`);
    }
  }

  const now = new Date();
  const clients = await prisma.client.findMany({
    where: { OR: [{ terminationDate: null }, { terminationDate: { gt: now } }] },
    select: {
      id: true, externalId: true, firstName: true, lastName: true,
      authorizations: { select: { id: true, serviceCode: true, startDate: true, endDate: true, approvedHoursPerWeek: true, authNumber: true } },
    },
  });

  const unmatched: string[] = [];
  let created = 0, updated = 0, same = 0;

  for (const [crId, auths] of byClient) {
    const fullName = auths[0].clientName;
    const first = fullName.split(" ")[0];
    let client = clients.find((c) => c.externalId === crId);
    if (!client) {
      const byFull = clients.filter((c) => norm(`${c.firstName}${c.lastName}`) === norm(fullName));
      const byFirst = clients.filter((c) => norm(c.firstName) === norm(first));
      if (byFull.length === 1) client = byFull[0];
      else if (byFull.length === 0 && byFirst.length === 1) client = byFirst[0];
      else {
        unmatched.push(`${fullName}: ${byFull.length || byFirst.length ? `${byFull.length || byFirst.length} possible matches` : "no active client"}`);
        continue;
      }
    }

    console.log(`  ${client.firstName} ${client.lastName}`);
    for (const a of auths) {
      const start = new Date(`${a.startDate}T00:00:00.000Z`);
      const end = new Date(`${a.endDate}T00:00:00.000Z`);
      const data = {
        authNumber: a.authNumber,
        serviceCode: a.serviceCode,
        fundingSource: a.payor,
        approvedHoursPerWeek: a.approvedHoursPerWeek,
        startDate: start,
        endDate: end,
        notes: authNotes(a, AS_OF),
      };
      const pace = remainingPace(a, AS_OF);
      const flags = [
        a.pending ? "PENDING renewal" : "",
        atRiskOfRunningOut(a, AS_OF) ? `only ${pace.sustainablePerWeek} h/wk left to the end date` : "",
      ].filter(Boolean).join("; ");
      const label = `${a.startDate} → ${a.endDate}  ${a.approvedHoursPerWeek} h/wk${flags ? `  (${flags})` : ""}`;

      const existing = client.authorizations.find(
        (x) => x.serviceCode === a.serviceCode && x.startDate.toISOString().slice(0, 10) === a.startDate
      );
      if (!existing) {
        console.log(`      + ${label}`);
        created++;
        if (APPLY) await prisma.authorization.create({ data: { clientId: client.id, ...data } });
        continue;
      }
      const changed =
        existing.endDate.toISOString().slice(0, 10) !== a.endDate ||
        existing.approvedHoursPerWeek !== a.approvedHoursPerWeek ||
        (existing.authNumber ?? null) !== a.authNumber;
      if (!changed) { same++; console.log(`      = ${label}`); continue; }
      console.log(`      ~ ${label}   (was ${existing.endDate.toISOString().slice(0, 10)}, ${existing.approvedHoursPerWeek} h/wk)`);
      updated++;
      if (APPLY) await prisma.authorization.update({ where: { id: existing.id }, data });
    }
  }

  console.log(`\n${APPLY ? "Done" : "Would do"}: ${created} created, ${updated} updated, ${same} already matching.`);
  if (skipped.length) {
    console.log(`\nLeft out (${skipped.length}):`);
    for (const s of skipped) console.log(`  - ${s.auth.clientName} ${s.auth.startDate}–${s.auth.endDate}: ${s.reason}`);
  }
  if (unmatched.length) {
    console.log(`\nNo client in the app (${unmatched.length}) — nothing loaded for these:`);
    for (const u of unmatched) console.log(`  - ${u}`);
  }
  if (!APPLY) console.log("\nDry run only. Re-run with --apply to write these changes.");
}

main()
  .catch((e) => { console.error(e); process.exit(1); })
  .finally(() => prisma.$disconnect());
