import { chmodSync, closeSync, existsSync, openSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import {
  DIGEST_VERSION, EDGE_NEVER_SENT, JOURNAL_GENESIS, journalAckLink, journalLink, RECEIPTS_FORMAT, RECEIPTS_VERSION, ReceiptsFile, type PlanReadSaw, type ReceiptsAnswer, type ReceiptsEntry, type ReceiptsRow,
} from '@bantuo/core';
import { mkdirPrivate } from './captures.ts';

/**
 * The edge's journal of receipts (the edge as witness): `witness.db` in the data folder.
 * ONE journal per install, whatever seat the edge holds (a seat lasts 90 days; `seatId` is
 * on every row). It is made the first time witnessing is used and never before.
 *
 * It holds no text of an item, no span, no name and no reference: ids, hashes, closed words
 * and times (the shape is core's `ReceiptsRow`, which says what a holder of it still learns).
 * It is kept PLAIN, not sealed under the store key: the person must be able to hand its
 * export to a verifier, and sealing would make a lost keychain item a lost journal. The file
 * is readable by its owner only (0600); keep it as private as the store.
 *
 * A row is written BEFORE its request is sent (`begin`) and completed when the answer comes
 * (`answer`): a process that dies in between leaves the row, with no answer, as evidence
 * that something may have left the machine. Rows are chained, and answers are chained in the
 * order they came (core's `journalLink`, `journalAckLink`); the two heads and the two counts
 * are kept beside the rows, so a journal whose tail was cut is seen when it is opened.
 *
 * WAL mode, written through (`synchronous = full`): the row is on disk before the request
 * leaves, and a reader (`receipts export`) is never kept out by a sweep that is writing.
 */

export const JOURNAL_FILE = 'witness.db';
export const JOURNAL_FILE_MODE = 0o600;

type PostRow = Extract<ReceiptsRow, { kind: 'post' }>;
/** A post row as it is begun: everything fixed before the request leaves. */
export type NewPost = Pick<PostRow, 'seatId' | 'route' | 'post' | 'sentAfter' | 'sentAt' | 'entries'> & { probe?: true };
/** An answer as the session gives it: its place among the answers and in the ledger's order are the journal's to say. */
export type NewAnswer = Omit<ReceiptsAnswer, 'n' | 'order'>;
export interface HeldReceipt { readonly n: number; readonly receipt: string; readonly seatId: string | null; readonly order: number | null; readonly answerN: number; readonly lost: boolean }

export const journalPath = (dataDir: string) => join(dataDir, JOURNAL_FILE);

/** The journal file is there and cannot be used: not a database, or its rows do not come to the head and count kept beside them. */
export class JournalUnreadable extends Error {
  constructor(why: string) { super(`the journal of receipts (witness.db) cannot be read: ${why}`); this.name = 'JournalUnreadable'; }
}

/**
 * The journal's last row says this install is retired (`bantuo-edge witness retire`): nothing is written after it, by
 * anything. The one thing still done with such a journal is to read and export it.
 */
export class JournalRetired extends Error {
  constructor() { super('the journal of receipts (witness.db) says this install is retired: nothing is written after that row'); this.name = 'JournalRetired'; }
}

/** What stands in the data folder: no file; a file with no row in it; a journal; or a file that is not a usable journal. */
export type JournalState = 'missing' | 'empty' | 'ok' | 'unreadable';

interface Raw { n: number; sent: string; link: string; answer: string | null; ack_link: string | null }

export class Journal {
  private readonly db: DatabaseSync;

  private constructor(db: DatabaseSync) { this.db = db; }

  /** Whether a journal file is in the data folder (it is made only when witnessing is first used). */
  static exists(dataDir: string): boolean { return existsSync(journalPath(dataDir)); }

  /** What stands in the data folder, without changing it. Never throws. */
  static state(dataDir: string): JournalState {
    const file = journalPath(dataDir);
    if (!existsSync(file)) return 'missing';
    try {
      if (statSync(file).size === 0) return 'empty';
      const j = Journal.open(dataDir, { readOnly: true });
      if (!j) return 'missing';
      try { return j.count() === 0 ? 'empty' : 'ok'; } finally { j.close(); }
    } catch { return 'unreadable'; }
  }

  /**
   * Open the journal; with `create`, make it when it is not there. Null: there is none and none was asked for.
   * Throws `JournalUnreadable` for a file that is not a journal or whose rows do not come to its kept head and count.
   */
  static open(dataDir: string, o: { create?: boolean; readOnly?: boolean } = {}): Journal | null {
    const file = journalPath(dataDir);
    if (!existsSync(file)) {
      if (o.create !== true) return null;
      mkdirPrivate(dataDir);
      // Made empty with its mode first, so the file is never there with a wider one.
      closeSync(openSync(file, 'a', JOURNAL_FILE_MODE));
    }
    let db: DatabaseSync | undefined;
    try {
      if (o.readOnly !== true) chmodSync(file, JOURNAL_FILE_MODE);
      const fresh = statSync(file).size === 0;
      if (fresh && o.readOnly === true) { db = new DatabaseSync(':memory:'); }
      else db = new DatabaseSync(file, o.readOnly === true ? { readOnly: true } : {});
      db.exec('pragma busy_timeout = 5000');
      if (o.readOnly !== true) {
        db.exec(`
          pragma journal_mode = wal;
          pragma synchronous = full;
          create table if not exists row (n integer primary key, kind text not null, sent text not null, link text not null, answer text, ack_link text);
          create table if not exists meta (k text primary key, v text not null);
          create table if not exists lost_receipt (receipt text primary key, restore_n integer not null);
        `);
      } else if (fresh) {
        db.exec('create table row (n integer primary key, kind text not null, sent text not null, link text not null, answer text, ack_link text); create table meta (k text primary key, v text not null); create table lost_receipt (receipt text primary key, restore_n integer not null);');
      }
      const j = new Journal(db);
      j.check();
      return j;
    } catch (e) {
      try { db?.close(); } catch { /* it never opened */ }
      throw e instanceof JournalUnreadable ? e : new JournalUnreadable((e as Error).message.slice(0, 120));
    }
  }

  close() { this.db.close(); }

  /** The rows must come to what is kept beside them: the count, the last link, the count of answers and the last answer's link. */
  private check() {
    const n = this.count();
    const kept = this.meta('count');
    if (kept === null) { if (n !== 0) throw new JournalUnreadable('it has rows and no count'); return; }
    if (Number(kept) !== n) throw new JournalUnreadable(`it holds ${n} row(s) and says it has ${kept}: rows were removed`);
    const last = this.db.prepare('select link from row order by n desc limit 1').get() as { link: string } | undefined;
    if ((last?.link ?? JOURNAL_GENESIS) !== (this.meta('head') ?? JOURNAL_GENESIS)) throw new JournalUnreadable('its last row is not the one it ended on');
    const answers = Number((this.db.prepare('select count(*) as n from row where answer is not null').get() as { n: number }).n);
    if (answers !== Number(this.meta('answers') ?? '0')) throw new JournalUnreadable('an answer was removed');
  }

  private meta(k: string): string | null {
    return (this.db.prepare('select v from meta where k = ?').get(k) as { v: string } | undefined)?.v ?? null;
  }
  private setMeta(k: string, v: string) {
    this.db.prepare('insert into meta (k, v) values (?, ?) on conflict (k) do update set v = excluded.v').run(k, v);
  }

  /** The person the ledger said this edge works for (the first hello's answer), or null. */
  personId(): string | null { return this.meta('personId'); }
  setPersonId(id: string) { this.setMeta('personId', id); }

  count(): number { return Number((this.db.prepare('select count(*) as n from row').get() as { n: number }).n); }
  isEmpty(): boolean { return this.count() === 0; }
  /** The number the next row will get. */
  nextN(): number { return this.count() + 1; }

  private decode(r: Raw): ReceiptsRow {
    return { ...(JSON.parse(r.sent) as object), link: r.link, answer: r.answer === null ? null : JSON.parse(r.answer) as ReceiptsAnswer, ackLink: r.ack_link } as ReceiptsRow;
  }

  rows(): ReceiptsRow[] {
    return (this.db.prepare('select n, sent, link, answer, ack_link from row order by n').all() as unknown as Raw[]).map((r) => this.decode(r));
  }
  /** The number of the journal's last row (0: none). */
  lastN(): number {
    return (this.db.prepare('select coalesce(max(n), 0) as n from row').get() as { n: number }).n;
  }
  /**
   * CG-c: whether a row AFTER row `n` is one of the acts that end a copy-guard refusal: a gap row, an earlier-record row,
   * a retired row, or a request the ledger answered with a receipt (a run that sent). Reads only.
   */
  actedAfter(n: number): boolean {
    for (const r of this.db.prepare('select n, sent, link, answer, ack_link from row where n > ? order by n').all(n) as unknown as Raw[]) {
      const row = this.decode(r);
      if (row.kind === 'gap' || row.kind === 'earlier-record' || row.kind === 'retired') return true;
      if (row.kind === 'post' && row.answer !== null && row.answer.receipt !== null) return true;
    }
    return false;
  }
  row(n: number): ReceiptsRow | null {
    const r = this.db.prepare('select n, sent, link, answer, ack_link from row where n = ?').get(n) as unknown as Raw | undefined;
    return r ? this.decode(r) : null;
  }

  private tx<T>(fn: () => T): T {
    this.db.exec('begin immediate');
    try { const out = fn(); this.db.exec('commit'); return out; } catch (e) { this.db.exec('rollback'); throw e; }
  }

  /** One row, appended in one transaction that reads the previous link and moves the kept head and count. */
  private append(kind: ReceiptsRow['kind'], body: Record<string, unknown>, also?: (n: number) => void): number {
    return this.tx(() => {
      const last = this.db.prepare('select n, kind, link from row order by n desc limit 1').get() as { n: number; kind: string; link: string } | undefined;
      // A retired install writes nothing more: the `retired` row is the last row for good (a reader refuses a file where it is not).
      if (last?.kind === 'retired') throw new JournalRetired();
      const n = (last ? Number(last.n) : 0) + 1;
      const sent = { n, kind, ...body };
      const link = journalLink(last?.link ?? JOURNAL_GENESIS, sent);
      this.db.prepare('insert into row (n, kind, sent, link) values (?, ?, ?, ?)').run(n, kind, JSON.stringify(sent), link);
      this.setMeta('count', String(n));
      this.setMeta('head', link);
      also?.(n);
      return n;
    });
  }

  /** A request about to be sent. Returns the row's number. */
  begin(p: NewPost): number {
    return this.append('post', {
      dv: DIGEST_VERSION, seatId: p.seatId, route: p.route, post: p.post, sentAfter: p.sentAfter, sentAt: p.sentAt,
      ...(p.probe === true ? { probe: true } : {}), entries: p.entries,
    });
  }

  /**
   * How the request of row `n` ended. Written once: a row that has an answer keeps it.
   *
   * THE NEWEST RECEIPT. A receipt becomes the newest (it gets the next `order`, and the next request names it) only
   * when it is known to stand after every receipt counted so far: the ledger gave it just now (`first`), or the
   * request it answers named the newest one. A receipt that comes back for a request sent again, which named an older
   * receipt, stands somewhere after THAT one and no more is known: it gets no `order` and never becomes the newest
   * (naming it would date a new observation by an old receipt, and its ruling would lose its anchor for nothing).
   */
  answer(n: number, a: NewAnswer, o: { first: boolean } = { first: true }): boolean {
    return this.tx(() => {
      // Nor is an answer written into a retired journal: its last row names the newest receipt it held, and that must stay so.
      if (this.isRetired()) throw new JournalRetired();
      const r = this.db.prepare('select link, sent from row where n = ? and kind = ? and answer is null').get(n, 'post') as { link: string; sent: string } | undefined;
      if (!r) return false;
      const answers = Number(this.meta('answers') ?? '0') + 1;
      const newest = this.meta('newest');
      const advance = a.receipt !== null && (o.first || (JSON.parse(r.sent) as { sentAfter: string | null }).sentAfter === newest);
      const order = advance ? Number(this.meta('order') ?? '0') + 1 : null;
      const full: ReceiptsAnswer = { n: answers, at: a.at, status: a.status, receipt: a.receipt, order, code: a.code, seatId: a.seatId,
        ...(a.personId !== undefined ? { personId: a.personId } : {}), ...(a.unknownAfter ? { unknownAfter: true as const } : {}), ...(a.restoredSince ? { restoredSince: true as const } : {}), ...(a.replayed ? { replayed: true as const } : {}),
        ...(a.resent ? { resent: true as const } : {}), ...(a.lastSentAt !== undefined ? { lastSentAt: a.lastSentAt } : {}), acks: a.acks };
      const ackLink = journalAckLink(this.meta('ackHead') ?? JOURNAL_GENESIS, r.link, full);
      this.db.prepare('update row set answer = ?, ack_link = ? where n = ? and answer is null').run(JSON.stringify(full), ackLink, n);
      this.setMeta('answers', String(answers));
      this.setMeta('ackHead', ackLink);
      // The copy guard's mark on a row it stopped goes with the row's answer (it was sent again and answered, or closed).
      this.db.prepare('delete from meta where k = ?').run(`stopped:${n}`);
      if (order !== null) { this.setMeta('order', String(order)); this.setMeta('newest', a.receipt!); }
      return true;
    });
  }

  /** The person's own word that rows may be missing before this one (`bantuo-edge witness gap`). */
  gap(at: string, o: { journalLost?: boolean } = {}): number {
    return this.append('gap', { at, lastReceipt: this.newestReceipt(), ...(o.journalLost === true ? { journalLost: true } : {}) });
  }

  /**
   * The person's own word that this install is finished (`bantuo-edge witness retire`): the journal's LAST row, naming the
   * newest receipt it holds. After it `append` and `answer` refuse, so the row stays last and what it names stays the newest.
   */
  retire(at: string): number {
    return this.append('retired', { at, lastReceipt: this.newestReceipt() });
  }
  /**
   * The person's own word that this data folder was started on a sign-in that had an earlier record (`bantuo-edge witness
   * earlier-record`; piece 6, fix round 2). A row like any other: it may stand anywhere, and it changes nothing the edge does.
   */
  earlierRecord(at: string): number {
    return this.append('earlier-record', { at, lastReceipt: this.newestReceipt() });
  }
  /**
   * GAP-193(e): one read of the sweep plan, with what it said of the kill switch for the sweep's channel and the newest
   * receipt held now. Written right after the read and before anything is sent (a stopped sweep too: the read that SAW a
   * stop is the one a verifier needs), and ONLY WHEN SOMETHING CHANGED since the channel's last plan row: what the plan
   * says (the first read, each stop and resume), or the newest receipt held (fix round 1 of #12269: so every sweep that
   * sent since the last row is placed again, and a ledger that keeps saying "running" while its log says "stopped" meets
   * a read its log contradicts). The sweep calls it once, so at most one row a sweep; and a silent ledger, which gives no
   * receipt, still adds no row (`exportedAt`). Null: nothing written.
   */
  plan(at: string, channel: string, saw: PlanReadSaw, o: { heldThen?: string | null } = {}): number | null {
    // `heldThen`: the newest receipt held AT THE READ, when the row is written after it (a journal started by this sweep: its
    // hello went first, so its receipt is newer than the read). Else the newest held now.
    const held = o.heldThen !== undefined ? o.heldThen : this.newestReceipt();
    const last = this.lastPlan(channel);
    if (last !== null && last.saw === saw && last.lastReceipt === held) return null;
    return this.append('plan', { at, channel, saw, lastReceipt: held });
  }
  /** The journal's latest plan row for `channel`: what it said and the receipt it named; null when it has none. */
  lastPlan(channel: string): { saw: PlanReadSaw; lastReceipt: string | null } | null {
    for (const r of this.db.prepare(`select sent from row where kind = 'plan' order by n desc`).all() as Array<{ sent: string }>) {
      const row = JSON.parse(r.sent) as { channel?: unknown; saw?: unknown; lastReceipt?: unknown };
      if (row.channel === channel) return { saw: row.saw as PlanReadSaw, lastReceipt: typeof row.lastReceipt === 'string' ? row.lastReceipt : null };
    }
    return null;
  }
  /** What the journal's latest plan row for `channel` says, or null when it has none. */
  lastPlanSaw(channel: string): PlanReadSaw | null {
    return this.lastPlan(channel)?.saw ?? null;
  }
  /** Whether the journal already holds that word. */
  saysEarlierRecord(): boolean {
    return this.db.prepare('select 1 from row where kind = ? limit 1').get('earlier-record') !== undefined;
  }
  /** Whether the last row says the install is retired. */
  isRetired(): boolean {
    return (this.db.prepare('select kind from row order by n desc limit 1').get() as { kind: string } | undefined)?.kind === 'retired';
  }

  /** The edge's own note of what it found after the ledger said it took a receipt it does not hold; and which receipts it then counts as gone. */
  restore(at: string, r: { seen: number; lost: string | null; lastHeld: string | null; gone: readonly string[] }): number {
    // The row and its list in ONE transaction: a note with no list would leave what was lost never sent again.
    return this.append('restore', { at, seen: r.seen, lost: r.lost, lastHeld: r.lastHeld, lostReceipts: r.gone.length },
      (n) => { for (const g of r.gone) this.db.prepare('insert or ignore into lost_receipt (receipt, restore_n) values (?, ?)').run(g, n); });
  }
  /** The receipts restore row `n` counted as gone. */
  goneIn(n: number): string[] {
    return (this.db.prepare('select receipt from lost_receipt where restore_n = ?').all(n) as Array<{ receipt: string }>).map((x) => x.receipt);
  }

  /**
   * The ledger said (in an answer) that it was restored (`unknownAfter`: it took a receipt its log does not hold;
   * `restoredSince`: the receipt is the seat's first after a restore marker, whatever the request named), and no
   * `restore` row has dealt with that answer yet: the search for what it still holds is owed, on this sweep or any
   * later one. Null: nothing owed. `lost`: the receipt the request named, when the ledger said it does not hold it.
   */
  restoreOwed(): { seen: number; lost: string | null } | null {
    let flagged: { seen: number; lost: string | null } | null = null;
    let dealt = 0;
    for (const r of this.rows()) {
      if (r.kind === 'restore') dealt = Math.max(dealt, r.seen);
      if (r.kind === 'post' && r.answer !== null && (r.answer.unknownAfter === true || r.answer.restoredSince === true) && (flagged === null || r.answer.n > flagged.seen)) {
        flagged = { seen: r.answer.n, lost: r.answer.unknownAfter === true ? r.sentAfter : null };
      }
    }
    return flagged !== null && flagged.seen > dealt ? flagged : null;
  }

  /** Every receipt held: those whose place in the ledger's order is known, in that order, then the others in the order they came. */
  receipts(): HeldReceipt[] {
    const gone = new Set((this.db.prepare('select receipt from lost_receipt').all() as Array<{ receipt: string }>).map((x) => x.receipt));
    const out: HeldReceipt[] = [];
    for (const r of this.rows()) {
      if (r.kind === 'post' && r.answer?.receipt) out.push({ n: r.n, receipt: r.answer.receipt, seatId: r.answer.seatId, order: r.answer.order, answerN: r.answer.n, lost: gone.has(r.answer.receipt) });
    }
    return out.sort((a, b) => (a.order === null ? (b.order === null ? a.answerN - b.answerN : 1) : b.order === null ? -1 : a.order - b.order));
  }

  /** The newest receipt in the ledger's order as this journal knows it: what the next request names as `after`. Null: none yet. */
  newestReceipt(): string | null { return this.meta('newest'); }

  /** The seat of the last answer that named one, or null. */
  lastSeat(): string | null {
    let seat: string | null = null;
    let at = 0;
    for (const r of this.rows()) if (r.kind === 'post' && r.answer && r.answer.seatId !== null && r.answer.n > at) { seat = r.answer.seatId; at = r.answer.n; }
    return seat;
  }

  /** Post rows whose request has no answer yet, oldest first. */
  pending(): PostRow[] {
    return this.rows().filter((r): r is PostRow => r.kind === 'post' && r.answer === null);
  }

  /**
   * THE COPY GUARD (CG-b): whether this journal holds a post row with this post id, answered or open (rule 5 of the check:
   * an open row covers a request whose answer was lost).
   */
  holdsPost(post: string): boolean {
    return this.rows().some((r) => r.kind === 'post' && r.post === post);
  }
  /** The kind of the last row written BEFORE row `n` (with `n` null: the journal's last row). Null: there is none. */
  kindBefore(n: number | null): ReceiptsRow['kind'] | null {
    // GAP-193(e): a `plan` row is a read, not an act: it never stands between a run and the person's word before it.
    const r = (n === null
      ? this.db.prepare(`select kind from row where kind <> 'plan' order by n desc limit 1`).get()
      : this.db.prepare(`select kind from row where n < ? and kind <> 'plan' order by n desc limit 1`).get(n)) as { kind: string } | undefined;
    return (r?.kind as ReceiptsRow['kind'] | undefined) ?? null;
  }
  /**
   * A row the copy guard STOPPED: journaled first, then the ledger said this data folder was behind (or did not answer the
   * question), so the request never left. Kept beside the rows (the journal's own `meta`, in no file the verifier reads),
   * so `witness retire` can close it without the store's key. The mark goes when the row is answered.
   */
  markStopped(n: number) { this.setMeta(`stopped:${n}`, '1'); }
  isStopped(n: number): boolean { return this.meta(`stopped:${n}`) === '1'; }
  unmarkStopped(n: number) { this.db.prepare('delete from meta where k = ?').run(`stopped:${n}`); }
  /** The open rows the guard stopped, oldest first. */
  stoppedOpen(): PostRow[] { return this.pending().filter((r) => this.isStopped(r.n)); }
  /**
   * `witness retire` (Q10 a+): every open row the guard stopped is closed with the edge's code `EDGE_NEVER_SENT` (no status,
   * no receipt: the shape `EDGE_TIMED_OUT` already has), BEFORE the `retired` row. Read by a verifier from 0.17.0 as not
   * sent. Returns how many.
   */
  closeStopped(at: string): number {
    let n = 0;
    for (const r of this.stoppedOpen()) {
      if (this.answer(r.n, { at, status: null, receipt: null, code: EDGE_NEVER_SENT, seatId: r.seatId, acks: [] }, { first: false })) n++;
    }
    return n;
  }

  /**
   * The journal as the file the verifier takes (`--receipts`). The same journal and the same `exportedAt` give the same bytes.
   * `exportedAt` (piece 6b): WHEN THE FILE IS WRITTEN, by this computer's clock. `bantuo-edge receipts export` gives it on
   * EVERY export, whatever its hello came to; it is a key of the file and of no row, so it is under neither chain. Without
   * it (a caller that only reads the journal) the file has no such key, as before piece 6b.
   */
  export(o: { exportedAt?: string } = {}): ReceiptsFile {
    // One read transaction: a sweep writing meanwhile changes nothing of what this export sees.
    this.db.exec('begin');
    try {
      const rows = this.rows();
      const seats: string[] = [];
      const see = (s: string | null | undefined) => { if (typeof s === 'string' && !seats.includes(s)) seats.push(s); };
      for (const r of rows) if (r.kind === 'post') { see(r.seatId); see(r.answer?.seatId); }
      const lastAnswer = rows.filter((r) => r.answer !== null).sort((a, b) => b.answer!.n - a.answer!.n)[0];
      return ReceiptsFile.parse({
        format: RECEIPTS_FORMAT, version: RECEIPTS_VERSION, personId: this.personId(), seats,
        head: rows.length ? rows[rows.length - 1]!.link : JOURNAL_GENESIS, ackHead: lastAnswer?.ackLink ?? JOURNAL_GENESIS,
        // The file's own word, exactly when its last row is the `retired` row (core's `receiptsChainBreak` holds the two together).
        ...(rows.length && rows[rows.length - 1]!.kind === 'retired' ? { retired: true as const } : {}),
        ...(o.exportedAt !== undefined ? { exportedAt: o.exportedAt } : {}), rows,
      });
    } finally { this.db.exec('rollback'); }
  }
}

/** The file's text: two-space JSON and a final line feed. */
export function receiptsText(file: ReceiptsFile): string { return `${JSON.stringify(file, null, 2)}\n`; }

export type { ReceiptsEntry };
