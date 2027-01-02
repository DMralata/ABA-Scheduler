// Pure helpers for reading a CentralReach authorization export (the
// "Authorizations" report CSV). No database, so they can be unit tested. The
// export itself holds client names and auth numbers and never lives in the
// repo: it is read from a path passed on the command line.
//
// The app stores an authorization as a weekly hour cap over a date range
// (Authorization.approvedHoursPerWeek). CentralReach reports total units over
// the range, so the weekly figure is derived here:
//
//   hours/week = (authorized units / 4) / weeks in the range
//
// Units are 15 minutes for every ABA code. Payers authorize in whole weeks, so
// the week count is rounded — a 6-month auth (~26.4 weeks of calendar days) is
// 26 weeks, which makes 2080 units come out at exactly 20 h/week.

export type Row = Record<string, string>;

export interface ParsedAuth {
  crClientId: string;        // CentralReach client id
  clientName: string;        // full name as in the export
  serviceCode: string;       // e.g. "97153"
  authNumber: string | null; // null when the export says "Pending Auth" / "No auth needed"
  pending: boolean;          // renewal submitted, not yet approved
  payor: string;
  primary: boolean;
  startDate: string;         // YYYY-MM-DD
  endDate: string;           // YYYY-MM-DD
  weeks: number;
  authorizedHours: number;   // total over the range
  usedHours: number;         // worked (converted + unconverted)
  scheduledHours: number;    // scheduled but not yet worked
  approvedHoursPerWeek: number;
  labels: string[];
}

const UNITS_PER_HOUR = 4;

/** "7/1/2026 12:00:00 AM" or "7/1/2026" → "2026-07-01". */
export function toIsoDate(s: string): string | null {
  const m = s.trim().match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})/);
  if (!m) return null;
  return `${m[3]}-${m[1].padStart(2, "0")}-${m[2].padStart(2, "0")}`;
}

/** " 97153: Adaptive behavior treatment by protocol" → "97153". */
export function serviceCodeOf(s: string): string | null {
  const m = s.match(/(\d{5})/);
  return m ? m[1] : null;
}

const num = (s: string | undefined) => {
  const n = parseFloat(s ?? "");
  return Number.isFinite(n) ? n : 0;
};

/** Inclusive calendar days between two YYYY-MM-DD dates. */
export function daysInclusive(start: string, end: string): number {
  return Math.round((Date.parse(`${end}T00:00:00Z`) - Date.parse(`${start}T00:00:00Z`)) / 86_400_000) + 1;
}

const roundQuarter = (n: number) => Math.round(n * 4) / 4;

/** Auth numbers CentralReach uses as placeholders rather than real numbers. */
function realAuthNumber(s: string): string | null {
  const t = s.trim();
  if (!t || /pending|no\s+auth|not\s+needed/i.test(t)) return null;
  return t;
}

export function parseRow(row: Row): ParsedAuth | null {
  const serviceCode = serviceCodeOf(row.ServiceCodes ?? "");
  const startDate = toIsoDate(row.startDate || row.ActualStartDate || "");
  const endDate = toIsoDate(row.endDate || row.ActualEndDate || "");
  if (!serviceCode || !startDate || !endDate || endDate < startDate) return null;

  const weeks = Math.max(1, Math.round(daysInclusive(startDate, endDate) / 7));
  const authorizedHours = num(row.AuthorizedUnitsAll) / UNITS_PER_HOUR;
  const rawNumber = (row.AuthorizationNumber ?? "").trim();

  return {
    crClientId: (row.clientId ?? "").trim(),
    clientName: (row.ClientFullName ?? "").replace(/\s+/g, " ").trim(),
    serviceCode,
    authNumber: realAuthNumber(rawNumber),
    pending: /pending/i.test(rawNumber),
    payor: (row.Payor ?? "").replace(/\s+/g, " ").trim(),
    primary: (row.AuthorizationType ?? "Primary").trim().toLowerCase() !== "secondary",
    startDate,
    endDate,
    weeks,
    authorizedHours,
    usedHours: num(row.WorkedUnitsAll) / UNITS_PER_HOUR,
    scheduledHours: num(row.ScheduledUnitsPendingAll) / UNITS_PER_HOUR,
    approvedHoursPerWeek: roundQuarter(authorizedHours / weeks),
    labels: (row.ClientLabels ?? "").split("|").map((l) => l.trim()).filter(Boolean),
  };
}

export interface AuthSelection {
  /** Auths to load, grouped by CentralReach client id. */
  byClient: Map<string, ParsedAuth[]>;
  /** Rows left out, with the reason — shown to the person running the import. */
  skipped: Array<{ auth: ParsedAuth; reason: string }>;
}

const overlaps = (a: ParsedAuth, b: ParsedAuth) => a.startDate <= b.endDate && b.startDate <= a.endDate;

/**
 * Picks the authorizations the scheduler should enforce for one service code
 * (97153 direct therapy by default).
 *
 * - Rows for other codes are ignored (not reported — they are not scheduling caps).
 * - Rows that have already ended before `asOf` are skipped.
 * - When a primary and a secondary payor cover overlapping dates, the primary
 *   is kept: the app matches the first covering auth, and two would make the
 *   weekly cap ambiguous.
 * - A current auth and its renewal (back to back) are both kept.
 */
export function selectAuthorizations(rows: Row[], opts: { serviceCode?: string; asOf: string }): AuthSelection {
  const code = opts.serviceCode ?? "97153";
  const byClient = new Map<string, ParsedAuth[]>();
  const skipped: AuthSelection["skipped"] = [];

  for (const row of rows) {
    const auth = parseRow(row);
    if (!auth || auth.serviceCode !== code) continue;
    if (auth.endDate < opts.asOf) { skipped.push({ auth, reason: `ended ${auth.endDate}` }); continue; }
    const list = byClient.get(auth.crClientId) ?? [];
    list.push(auth);
    byClient.set(auth.crClientId, list);
  }

  for (const [id, list] of byClient) {
    const kept: ParsedAuth[] = [];
    // Primary first so it wins any overlap; then by start date.
    for (const auth of [...list].sort((a, b) => Number(b.primary) - Number(a.primary) || a.startDate.localeCompare(b.startDate))) {
      const clash = kept.find((k) => overlaps(k, auth));
      if (clash) {
        skipped.push({
          auth,
          reason: clash.primary && !auth.primary
            ? `secondary payor overlaps the primary auth (${clash.payor})`
            : `overlaps another ${code} auth ${clash.startDate}–${clash.endDate}`,
        });
        continue;
      }
      kept.push(auth);
    }
    byClient.set(id, kept.sort((a, b) => a.startDate.localeCompare(b.startDate)));
  }

  return { byClient, skipped };
}

/**
 * Hours still deliverable on an auth and the weekly pace that allows for the
 * rest of its range. The weekly cap alone can't see this: a client who ran
 * over in earlier weeks can be under the weekly cap every week from now on and
 * still run out of units before the end date. Only worked units count as
 * used — CentralReach's scheduled units run months ahead and are exactly what
 * cancellations and moves change.
 */
export function remainingPace(auth: ParsedAuth, asOf: string): { remainingHours: number; weeksLeft: number; sustainablePerWeek: number } {
  const remainingHours = Math.round(Math.max(0, auth.authorizedHours - auth.usedHours) * 100) / 100;
  const from = asOf > auth.startDate ? asOf : auth.startDate;
  const weeksLeft = Math.max(1 / 7, daysInclusive(from, auth.endDate) / 7);
  return {
    remainingHours,
    weeksLeft: Math.round(weeksLeft * 10) / 10,
    sustainablePerWeek: roundQuarter(remainingHours / weeksLeft),
  };
}

/** Auths whose remaining hours can't cover the weekly cap through the end date. */
export function atRiskOfRunningOut(auth: ParsedAuth, asOf: string): boolean {
  const pace = remainingPace(auth, asOf);
  return pace.weeksLeft >= 1 && pace.sustainablePerWeek < auth.approvedHoursPerWeek;
}

/** Text saved in Authorization.notes so the source of the numbers is visible in the app. */
export function authNotes(auth: ParsedAuth, asOf: string): string {
  const pace = remainingPace(auth, asOf);
  const parts = [
    `Imported from CentralReach ${asOf}`,
    `${auth.payor}${auth.primary ? "" : " (secondary)"}`,
    `${auth.authorizedHours} h over ${auth.weeks} wk`,
    `${pace.remainingHours} h left as of ${asOf}`,
  ];
  if (auth.pending) parts.push("PENDING — renewal submitted, not yet approved");
  return parts.join(" · ");
}
