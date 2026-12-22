/**
 * The time zone of a thread read (founder decision of 12/19, option b).
 *
 * LinkedIn shows a message's day header and time on the viewer's clock, and the browser runs on
 * this machine's clock. A message's join hash is over that day and time (`threadMessageHash`), so
 * after the machine moves to another zone the same message shows another time, and often another
 * day: it no longer joins what is held. A whole read then replaced the thread (a re-summary); a
 * partial read was stored again after a gap mark (duplicates until the cap trimmed them); and the
 * time a stored message was sent (`shownAt`) could no longer be told.
 *
 * So each thread keeps the zone of the reads that stored it, and a read in another zone first MOVES
 * what is held into the read's zone (`Store.mergeThread`): each message whose day and time can be
 * told is given the same instant on the new clock, written as an absolute date (`Dec 18, 2026`) and
 * a time in the form it was shown in, and its hash is made again from those. The read then joins as
 * any other. A message whose day cannot be told (no day header, a label in a form not known) is
 * left as it is; as before, a read that does not join it adds a gap mark or replaces, and never
 * drops a message.
 *
 * Only this machine's clock is used: the browser's zone is the machine's, and the zone is taken at
 * the read's one time (`readAt`, E1). A read during which the zone changed is refused like one that
 * ran across midnight (`thread_day_changed`).
 */

import { existsSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';

/** This machine's zone, as an IANA name (`America/Los_Angeles`). */
export function localZone(): string {
  return Intl.DateTimeFormat().resolvedOptions().timeZone;
}

/** Whether `zone` is a zone this runtime knows. */
export function knownZone(zone: string): boolean {
  if (!/^[A-Za-z0-9_+\-/]{1,64}$/.test(zone)) return false;
  try { new Intl.DateTimeFormat('en-US', { timeZone: zone }); return true; } catch { return false; }
}

interface Wall { readonly y: number; readonly mo: number; readonly d: number; readonly h: number; readonly mi: number }

const fmts = new Map<string, Intl.DateTimeFormat>();
/** The wall clock of an instant in a zone. */
export function wallIn(t: number, zone: string): Wall {
  let f = fmts.get(zone);
  if (!f) {
    f = new Intl.DateTimeFormat('en-US', { timeZone: zone, hourCycle: 'h23', year: 'numeric', month: 'numeric', day: 'numeric', hour: 'numeric', minute: 'numeric' });
    fmts.set(zone, f);
  }
  const p = Object.fromEntries(f.formatToParts(new Date(t)).map((x) => [x.type, x.value]));
  return { y: Number(p['year']), mo: Number(p['month']), d: Number(p['day']), h: Number(p['hour']) % 24, mi: Number(p['minute']) };
}

const sameWall = (a: Wall, b: Wall) => a.y === b.y && a.mo === b.mo && a.d === b.d && a.h === b.h && a.mi === b.mi;

/**
 * The instant a wall clock names in a zone, or null when the zone never shows it (the hour skipped
 * when clocks go forward). A wall time shown twice (the hour repeated when clocks go back) is the
 * earlier of the two.
 */
export function instantOf(w: Wall, zone: string): number | null {
  const asUtc = Date.UTC(w.y, w.mo - 1, w.d, w.h, w.mi);
  const offsetAt = (t: number) => { const x = wallIn(t, zone); return Date.UTC(x.y, x.mo - 1, x.d, x.h, x.mi) - t; };
  // Offsets around it, wide enough for every zone (UTC-12 to UTC+14) and its change of clocks (review of #12992).
  const cands = [...new Set([-26, -12, 0, 12, 26].map((h) => asUtc - offsetAt(asUtc + h * 3600e3)))].sort((a, b) => a - b);
  for (const t of cands) if (sameWall(wallIn(t, zone), w)) return t;
  return null;
}

const SHOWN = /^(\s*)(\d{1,2}):(\d{2})(\s?)([AaPp][Mm])?(\s*)$/;
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const pad2 = (n: number) => String(n).padStart(2, '0');

/**
 * A stored message's day and shown time moved from one zone to another: the new day as an
 * absolute date label and the new time in the form the old one was shown in (12 or 24 hours, the
 * same spacing and case). `dk` is the day as `dayKey` made it when the message was read
 * (`d:YYYY-MM-DD`). Null when the day or time cannot be told, or the old zone never showed it.
 */
export function moveShown(dk: string, time: string, from: string, to: string): { day: string; time: string } | null {
  const day = /^d:(\d{4})-(\d{2})-(\d{2})$/.exec(dk);
  const t = SHOWN.exec(time);
  if (!day || !t) return null;
  let h = Number(t[2]);
  const mi = Number(t[3]);
  const half = t[5];
  if (half !== undefined) { if (h < 1 || h > 12) return null; h = (h % 12) + (half.toUpperCase() === 'PM' ? 12 : 0); }
  if (h > 23 || mi > 59) return null;
  const at = instantOf({ y: Number(day[1]), mo: Number(day[2]), d: Number(day[3]), h, mi }, from);
  if (at === null) return null;
  const w = wallIn(at, to);
  let hour: string;
  let ap = '';
  if (half !== undefined) {
    const h12 = w.h % 12 || 12;
    // A 12-hour time is padded only when it was (`09:41 AM`); `11:30 PM` says nothing, and the site writes `9:41 AM`.
    hour = t[2]!.startsWith('0') ? pad2(h12) : String(h12);
    const word = w.h < 12 ? 'AM' : 'PM';
    ap = half === half.toLowerCase() ? word.toLowerCase() : word;
  } else {
    // A 24-hour time with two hour digits (`21:05`, `09:05`) is taken as padded; one digit (`9:05`) as not.
    hour = t[2]!.length === 2 ? pad2(w.h) : String(w.h);
  }
  return { day: `${MONTHS[w.mo - 1]} ${w.d}, ${w.y}`, time: `${t[1]}${hour}:${pad2(w.mi)}${t[4]}${ap}${t[6]}` };
}

/**
 * `bantuo-edge thread-zone status`: how many held threads were stored in each zone (`null`: before the zone was kept).
 * Counts and zone names only. Reads only: the store opened read-only, no key. Null when there is no store yet.
 */
export function threadZoneStatus(file: string): Array<{ zone: string | null; threads: number }> | null {
  if (!existsSync(file)) return null;
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    if (!db.prepare(`select 1 from sqlite_master where type = 'table' and name = 'thread'`).get()) return [];
    const hasZone = (db.prepare('pragma table_info(thread)').all() as Array<{ name: string }>).some((c) => c.name === 'zone');
    const rows = db.prepare(hasZone ? 'select zone, count(*) as n from thread group by zone order by zone' : 'select null as zone, count(*) as n from thread').all() as Array<{ zone: string | null; n: number }>;
    return rows.filter((r) => Number(r.n) > 0).map((r) => ({ zone: r.zone, threads: Number(r.n) }));
  } finally { db.close(); }
}

/**
 * `bantuo-edge thread-zone set-unknown <zone>`: the zone the threads stored before the zone was kept were read in
 * (the zone this machine was on then). Only threads with no zone are set; the count is returned. The zone is not a
 * sealed value: no key is used. The caller holds the sweep lock.
 */
export function setUnknownThreadZone(file: string, zone: string): number {
  if (!knownZone(zone)) throw new Error(`not a known time zone: ${JSON.stringify(zone)}`);
  if (!existsSync(file)) return 0;
  const db = new DatabaseSync(file);
  try {
    if (!db.prepare(`select 1 from sqlite_master where type = 'table' and name = 'thread'`).get()) return 0;
    if (!(db.prepare('pragma table_info(thread)').all() as Array<{ name: string }>).some((c) => c.name === 'zone')) db.exec('alter table thread add column zone text');
    return Number(db.prepare('update thread set zone = ? where zone is null').run(zone).changes);
  } finally { db.close(); }
}
