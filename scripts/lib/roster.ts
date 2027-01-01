// Pure helpers for scripts/apply-roster-sheet.ts — no database, so they can be
// unit tested. The roster itself (client names, schedules) never lives in the
// repo: it is read from a JSON file passed on the command line.

export type Day = "MONDAY" | "TUESDAY" | "WEDNESDAY" | "THURSDAY" | "FRIDAY" | "SATURDAY" | "SUNDAY";
export type Location = "HOME" | "CENTER" | "HYBRID" | "SCHOOL" | "DAYCARE";
export type Level = "I" | "II" | "III";

export interface Window { days: Day[]; start: string; end: string } // 24h "HH:MM"

export interface RosterClient {
  name: string;               // first name as on the sheet
  aliases?: string[];         // other first names the app may use (a nickname, a spelling variant)
  lastInitial?: string;       // to tell apart two clients with the same first name
  location: Location;
  femaleOnly: boolean;
  level: 1 | 2 | 3 | 4;       // sheet's "RBT Level Needed"
  windows: Window[];
  note?: string;
}

export interface RosterProvider {
  name: string;
  level: 1 | 2 | 3;
  hours?: { start: string; end: string }; // Mon–Fri; omitted when the sheet gives none
}

export interface RosterFile {
  source: string;
  clients: RosterClient[];
  providers: RosterProvider[];
}

export const WEEKDAYS: Day[] = ["MONDAY", "TUESDAY", "WEDNESDAY", "THURSDAY", "FRIDAY"];

/**
 * Sheet level needed → the client's minimum RBT level in the app.
 * Level 1 ("anyone can cover") sets no minimum, so an RBT without a level is
 * still eligible. The app tops out at III, so level 4 ("not viable for
 * coverage") is stored as III — the closest it can express.
 */
export function clientMinimumLevel(level: 1 | 2 | 3 | 4): Level | null {
  return level === 1 ? null : level === 2 ? "II" : "III";
}

export function providerLevel(level: 1 | 2 | 3): Level {
  return level === 1 ? "I" : level === 2 ? "II" : "III";
}

const toMins = (hhmm: string) => {
  const [h, m] = hhmm.split(":").map(Number);
  return h * 60 + m;
};

export function validateWindow(w: Window): string | null {
  if (!/^\d{2}:\d{2}$/.test(w.start) || !/^\d{2}:\d{2}$/.test(w.end)) return `bad time format ${w.start}–${w.end}`;
  if (toMins(w.end) <= toMins(w.start)) return `end ${w.end} is not after start ${w.start}`;
  if (w.days.length === 0) return "no days";
  return null;
}

/** Availability rows, one per day per window. */
export function availabilityRows(windows: Window[]): Array<{ dayOfWeek: Day; startTime: string; endTime: string }> {
  return windows.flatMap((w) => w.days.map((d) => ({ dayOfWeek: d, startTime: w.start, endTime: w.end })));
}

/** The most common daily session length across the client's days, in hours. */
export function sessionLengthHours(windows: Window[]): number {
  const counts = new Map<number, number>();
  for (const w of windows) {
    const hours = (toMins(w.end) - toMins(w.start)) / 60;
    counts.set(hours, (counts.get(hours) ?? 0) + w.days.length);
  }
  let best = 0, bestCount = -1;
  for (const [hours, n] of counts) if (n > bestCount || (n === bestCount && hours > best)) { best = hours; bestCount = n; }
  return Math.round(best * 100) / 100;
}

export function weeklyHours(windows: Window[]): number {
  return Math.round(windows.reduce((s, w) => s + ((toMins(w.end) - toMins(w.start)) / 60) * w.days.length, 0) * 100) / 100;
}

const DAY_ORDER: Day[] = [...WEEKDAYS, "SATURDAY", "SUNDAY"];
const SHORT: Record<Day, string> = {
  MONDAY: "Mon", TUESDAY: "Tue", WEDNESDAY: "Wed", THURSDAY: "Thu", FRIDAY: "Fri", SATURDAY: "Sat", SUNDAY: "Sun",
};

/** Compact, order-independent description of availability rows, for diffs. */
export function describeAvailability(rows: Array<{ dayOfWeek: string; startTime: string; endTime: string }>): string {
  if (rows.length === 0) return "(none)";
  return [...rows]
    .sort((a, b) => DAY_ORDER.indexOf(a.dayOfWeek as Day) - DAY_ORDER.indexOf(b.dayOfWeek as Day) || a.startTime.localeCompare(b.startTime))
    .map((r) => `${SHORT[r.dayOfWeek as Day] ?? r.dayOfWeek} ${r.startTime}–${r.endTime}`)
    .join(", ");
}

export type MatchResult<T> = { kind: "match"; record: T } | { kind: "none" } | { kind: "ambiguous"; records: T[] };

/**
 * Match a sheet name to exactly one active record by first name (or alias),
 * narrowed by last initial when the sheet gives one. Never guesses: zero or
 * several candidates are reported, not picked.
 */
export function matchByName<T extends { firstName: string; lastName: string }>(
  candidates: T[],
  names: string[],
  lastInitial?: string
): MatchResult<T> {
  const wanted = new Set(names.map((n) => n.trim().toLowerCase()));
  let found = candidates.filter((c) => wanted.has(c.firstName.trim().toLowerCase()));
  if (lastInitial) found = found.filter((c) => c.lastName.trim().toUpperCase().startsWith(lastInitial.toUpperCase()));
  if (found.length === 1) return { kind: "match", record: found[0] };
  if (found.length === 0) return { kind: "none" };
  return { kind: "ambiguous", records: found };
}
