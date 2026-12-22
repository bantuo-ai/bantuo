import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { CARD_CLOSES_ROUTE, CardClosesPost, CARD_PROOFS_ROUTE, CardProofsPost, HoldsPost, idem, itemIdOf2, ItemsPost, kindOutcomeSpec, manifestDecisionTypes, manifestHash, OutcomesPost, PackPost, parseDecisionType, ReceiptsPost, ReplaysPost, ReplaysPreflightPost, rulingId as coreRulingId, RulingsPost, tupleHash, type Hex256, type ItemId, type Outcome, type PackManifest, type ReplayPreflight, type ReplayReport, RedraftsPost, RedraftsPostUnwitnessed } from '@bantuo/core';

/** The person and the seats of the fake ledger when it issues receipts. Made up. */
export const FAKE_PERSON = '0f0e0d0c-0b0a-4908-8706-050403020100';
export const fakeSeatOf = (auth: string | undefined) => {
  const h = createHash('sha256').update(`seat of ${auth ?? ''}`).digest('hex');
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-4${h.slice(13, 16)}-8${h.slice(17, 20)}-${h.slice(20, 32)}`;
};
const WITNESSED = ['/v1/receipts', '/v1/items', '/v1/rulings', '/v1/holds', '/v1/outcomes', '/v1/replays', '/v1/redrafts'];
/** One text for one request whatever its key order (as the ledger's own check has it). */
const stable = (v: unknown): string => (Array.isArray(v) ? `[${v.map(stable).join(',')}]`
  : v !== null && typeof v === 'object' ? `{${Object.keys(v).sort().map((k) => `${JSON.stringify(k)}:${stable((v as Record<string, unknown>)[k])}`).join(',')}}` : JSON.stringify(v) ?? 'null');

/** One receipt the fake ledger gave: who to, for which request, and where it stands. */
export interface FakeReceipt { readonly hash: string; readonly seatId: string; readonly post: string; readonly path: string; readonly mac: string; readonly seq: number; readonly unknownAfter?: boolean; readonly restoredSince?: boolean }
/** One `item.observed` the fake ledger "wrote" in a witnessed request. */
export interface FakeObservation { readonly itemId: string; readonly observation: number; readonly nonce?: string; readonly after: string | null; readonly seatId: string; readonly contentHash: string; readonly seq: number; readonly contentKeyed?: true }

/**
 * An in-process stand-in for the plane's seat API, for the edge's tests. It checks every
 * body against core's wire schemas (strict: an unknown field is a 400, as on the plane),
 * keeps just enough state to answer like the plane, and records every request exactly as
 * it arrived, so a test can say what left the machine.
 */

export interface Captured { readonly method: string; readonly path: string; readonly auth: string | undefined; readonly raw: string }

export interface FakeApiOptions {
  /**
   * The ledger issues receipts (F7; absent: it does not, and a body that carries `witness`, `nonce` or `after` is a
   * `400`, as on a ledger built before them). It follows the real ledger's rules: one receipt per witnessed write; a
   * post id used once (the same request again gets its first receipt); `after` must be a receipt it holds, unless its
   * log says it was restored since the seat's last receipt; once it has given a receipt, a write without `witness` is
   * `WITNESS_REQUIRED`; a new item needs a nonce and its id is `itemIdOf2`. `noCapability`: the plan does not say so.
   */
  witness?: { noCapability?: boolean };
  /**
   * The keyed content hash (12/7), as the real ledger has it: the plan says `capabilities.contentKeyed`, an item digest
   * may say `contentKeyed`, the word is kept with what was written (`items`, `observations`), and a WITNESSED request
   * with an observation about to be written without it is refused whole (`409 CONTENT_HASH_UNKEYED`).
   * `noContentKeyed`: a ledger built BEFORE the word. Its plan does not say it, a digest that carries it is a `400`
   * (an unknown key in a strict body), and it has no gate.
   */
  noContentKeyed?: boolean;
  /** Do the work of the first n requests on a path and then answer 503: the answer never arrives. */
  loseAnswer?: Record<string, number>;
  /** Answer `409 WITNESS_POST_REUSED` to the first n witnessed requests on a path, before any work. */
  reuseFirst?: Record<string, number>;
  /** Every request answers 503. */
  down?: boolean;
  /** GAP-193(e): the plan's `killSwitch`, as given (any JSON, to test a malformed one). Absent: every switch off. */
  killSwitch?: unknown;
  /** Every request answers 401 SEAT_REVOKED. */
  revoked?: boolean;
  /** With `revoked`: the `code` the 401 carries instead of SEAT_REVOKED (any JSON value; GAP-205). */
  revokedCode?: unknown;
  /** Answer 503 to the first n requests on a path. */
  failFirst?: Record<string, number>;
  /** Answer every posted item with this status (as the plane does for another seat's item, or for a seat that is behind). The item is known by its id all the same. */
  itemStatus?: 'duplicate' | 'stale';
  /** Party keys P3b: refuse a CHANGED item that carries no profile link with this code (as the plane does for a keyed item). */
  /** P4: the item ids the person erased. Set: `GET /v1/erased` answers them and an observation of one is `rejected` `ERASED`. */
  erased?: string[];
  /** A plane that names another id in that refusal. */
  erasedAs?: string;
  partyRefuseChanged?: 'SENDER_UNVERIFIED' | 'SENDER_CHANGED' | 'PARTY_KEY_REFUSED';
  /** Party keys P3b: the plan says `partyKeys` only (some item keyed, the switch off). */
  partyKeysKeyedOnly?: boolean;
  /** Reject every hold: `true` as the plane does for an item id it does not know (`UNKNOWN_ITEM`), or with the code given. */
  rejectHolds?: boolean | string;
  /** Reject every ruling that carries draft parts, with this code (as the plane does for a held item: `DRAFT_ON_HELD_ITEM`). A ruling without them is taken. */
  rejectDrafts?: string;
  /**
   * Refuse a whole rulings post with a 400, as the plane's validator does: given the post's rulings, return the answer's
   * code and message, or null to go on. (The plane's Unicode tables may refuse a character this process's tables allow.)
   */
  rulings400?: (rulings: Array<Record<string, unknown>>) => { code: string; message: string } | null;
  /**
   * `POST /v1/outcomes` (T4 P5). Absent: 404, a plane without the route. `501`: the route as it
   * stands before piece C. An object: the route answers per outcome (`recorded`, `replayed`, or
   * `rejected` with `UNKNOWN_ITEM`, `UNKNOWN_RULING`, `OUTCOME_NOT_IN_MANIFEST` or the code
   * `reject` gives); `malformed` answers 200 with a body of another shape.
   */
  outcomes?: 501 | { reject?: (o: Outcome) => string | null; malformed?: boolean };
  /**
   * `POST /v1/replays` and its preflight (T4 P5 piece I). Absent: 404 for both, a ledger
   * without the routes. `501`: both as a seam. An object: the preflight accepts (40 turns fit)
   * unless `preflight` says otherwise (`missing`: 404; an object: the `replays` answer as
   * given, whatever its shape), and the report route takes a report (`recorded`, or
   * `replayed` for a run id it holds), or rejects it with the code `reject` gives, or is
   * missing (`post`: 404 or 501), or answers under another run id (`answerRunId`), or
   * refuses the body (`refuseBody`: a 400 or 413 with that `code`).
   */
  /**
   * Cutover gap C6: re-drafts. Absent: the plan does not offer them and both routes are 404. An object: the plan says
   * `capabilities.redraft`; `GET /v1/redrafts` answers `open` (any JSON: a test may give a malformed one); `POST` checks the
   * body with core's schema and answers each `recorded` (or `replayed` for a card and request it holds), or `rejected` with
   * the code `reject` gives.
   */
  redraft?: { open: unknown; reject?: (r: Record<string, unknown>) => string | null };
  /**
   * Vocabulary version 8: the queue close for answered cards. Absent: the plan does not offer it and the route is 404. An
   * object: the plan says `capabilities.cardClose`; `POST /v1/cards/close` checks the body with core's schema and answers
   * each item `taken` (an item this ledger knows), `rejected` `UNKNOWN_ITEM` (one it does not), or the code `reject` gives.
   */
  cardClose?: { reject?: (itemId: string) => string | null };
  /**
   * Reply proof (12/16). Absent: the plan does not offer it and the route is 404. An object: the plan says
   * `capabilities.cardProof`; `POST /v1/cards/proof` checks the body with core's schema and answers each item `recorded` (an
   * item this ledger knows: kept in `proofs`, the last one wins), `rejected` `UNKNOWN_ITEM`, or the code `reject` gives.
   */
  cardProof?: { reject?: (itemId: string) => string | null };
  /**
   * X parity (12/16): the plan says `capabilities.altDraft` (a ledger that takes a ruling's alternate draft). Absent: it
   * does not, and a rulings post that carries one is refused whole, as a ledger built before the field refuses it.
   */
  altDraft?: boolean;
  /** Party keys P1 (12/20): the plan says `capabilities.partyAuthorId`. */
  partyAuthorId?: boolean;
  /** Party keys P2 (12/20): the plan says `capabilities.partyMemberId`. */
  partyMemberId?: boolean;
  /** Party keys P2 (12/20): the plan says `capabilities.partyKeys` (the person's switch on). */
  partyKeys?: boolean;
  /** X parity: refuse each ruling that carries an alternate with this code (as the plane's `ALT_DRAFT_NOT_X`). */
  rejectAlt?: string;
  replays?: 501 | {
    reject?: string; post?: 404 | 501; answerRunId?: string; refuseBody?: { status: 400 | 413; code: unknown };
    preflight?: 'missing' | Record<string, unknown>;
  };
}

export class FakeApi {
  readonly requests: Captured[] = [];
  readonly manifests = new Map<string, PackManifest>();
  /** `contentKeyed`: the word the digest of the item's latest observation carried (only ever `true`). */
  readonly items = new Map<string, { itemId: string; kind: string; contentHash: string; manifestHash: string; contentKeyed?: true }>();
  /** Party keys P3b: the items refused for their party key (`partyRefuseChanged`), in order. */
  readonly refusedItems: Array<{ externalRef: string; code: string }> = [];
  readonly holds = new Map<string, string>();
  /** Vocabulary version 8: the item ids this ledger closed the card of (`taken`), in order, each once. */
  readonly closed: string[] = [];
  readonly proofs = new Map<string, { url: string; edited: boolean }>();
  /** Cutover gap C6: the re-drafts this ledger took, by `cardId:request`. */
  readonly redrafted = new Map<string, Record<string, unknown>>();
  readonly rulings: unknown[] = [];
  /** T4 P5: the ruling ids this plane gave, with their item; and every outcome it took. */
  readonly rulingIds = new Map<string, string>();
  readonly outcomes: Outcome[] = [];
  private readonly outcomeKeys = new Set<string>();
  /** T4 P5 piece I: every replay report this ledger took. */
  readonly replays: ReplayReport[] = [];
  /** Every preflight question this ledger was asked. */
  readonly preflights: ReplayPreflight[] = [];
  opts: FakeApiOptions;
  /** F7: the receipts given, in order; every observation written in a witnessed request; restore markers (by position). */
  receipts: FakeReceipt[] = [];
  observations: FakeObservation[] = [];
  markers: number[] = [];
  /** Witnessed requests refused, by code. */
  readonly witnessRefused: string[] = [];
  private seq = 0;
  private itemMeta = new Map<string, { observations: number; firstSeat: string; receivedAt: string }>();
  private snapshots: Array<() => void> = [];
  private readonly lost = new Map<string, number>();
  private readonly reused = new Map<string, number>();
  private readonly server: Server;
  private readonly fails = new Map<string, number>();
  url = '';

  constructor(opts: FakeApiOptions = {}) {
    this.opts = opts;
    this.server = createServer((req, res) => {
      let raw = '';
      req.on('data', (c: Buffer) => { raw += c.toString(); });
      req.on('end', () => {
        const path = (req.url ?? '').split('?')[0]!;
        this.requests.push({ method: req.method ?? '', path, auth: req.headers.authorization, raw });
        const [status, body] = this.answer(req.method ?? '', path, raw, req.headers.authorization);
        res.writeHead(status, { 'content-type': 'application/json' });
        res.end(JSON.stringify(body));
      });
    });
  }

  async start(): Promise<this> {
    await new Promise<void>((r) => this.server.listen(0, '127.0.0.1', r));
    this.url = `http://127.0.0.1:${(this.server.address() as AddressInfo).port}`;
    return this;
  }

  close(): Promise<void> { return new Promise((r) => this.server.close(() => r())); }

  /** Everything a request can change, as it stands now: called to undo a request, or to "restore from a backup". */
  private snapshot(): () => void {
    const items = new Map(this.items); const holds = new Map(this.holds); const rulings = [...this.rulings]; const rulingIds = new Map(this.rulingIds);
    const outcomes = [...this.outcomes]; const outcomeKeys = new Set(this.outcomeKeys); const replays = [...this.replays];
    const receipts = [...this.receipts]; const observations = [...this.observations]; const itemMeta = new Map([...this.itemMeta].map(([k, v]) => [k, { ...v }] as const)); const seq = this.seq;
    return () => {
      const put = <K, V>(m: Map<K, V>, from: Map<K, V>) => { m.clear(); for (const [k, v] of from) m.set(k, v); };
      put(this.items, items); put(this.holds, holds); put(this.rulingIds, rulingIds); put(this.itemMeta, itemMeta);
      this.rulings.length = 0; this.rulings.push(...rulings); this.outcomes.length = 0; this.outcomes.push(...outcomes);
      this.outcomeKeys.clear(); for (const k of outcomeKeys) this.outcomeKeys.add(k);
      this.replays.length = 0; this.replays.push(...replays);
      this.receipts = [...receipts]; this.observations = [...observations]; this.seq = seq;
    };
  }

  /**
   * "Restore the ledger from a backup": it forgets everything since it gave the n-th receipt from the end (so its last
   * `n` receipts, and whatever those requests and the ones between wrote, are gone). With `marker` (the default) its log
   * then says so, as the operator's command does; without, it does not.
   */
  forget(n: number, marker = true): void {
    const undo = this.snapshots[this.snapshots.length - n];
    if (!undo) throw new Error('the fake ledger has not given that many receipts');
    undo();
    this.snapshots.length = this.snapshots.length - n;
    if (marker) this.markers.push(++this.seq);
  }

  private restoredSince(seatId: string): boolean {
    const marker = this.markers[this.markers.length - 1];
    if (marker === undefined) return false;
    const mine = this.receipts.filter((r) => r.seatId === seatId).map((r) => r.seq);
    return mine.length === 0 || marker > Math.max(...mine);
  }

  /** A witnessed route on a ledger that issues receipts: the gate, the work, the receipt. */
  private witnessed(path: string, body: unknown, auth: string | undefined): [number, unknown] {
    const refuse = (code: string): [number, unknown] => { this.witnessRefused.push(code); return [409, { code, message: code }]; };
    const b = (typeof body === 'object' && body !== null ? body : {}) as Record<string, unknown>;
    const w = b['witness'] as { post: string; after: string | null; edgeAt: string } | undefined;
    if (path === '/v1/receipts' && !ReceiptsPost.safeParse(body).success) return [400, { code: 'BAD_REQUEST', message: 'invalid body at: witness' }];
    const seatId = fakeSeatOf(auth);
    if (w === undefined) {
      if (this.receipts.length > 0 || this.markers.length > 0) return refuse('WITNESS_REQUIRED');
      if (Array.isArray(b['items']) && (b['items'] as Array<Record<string, unknown>>).some((d) => d['nonce'] !== undefined || d['after'] !== undefined)) return [400, { code: 'BAD_REQUEST', message: 'invalid body at: witness' }];
      return this.route('POST', path, body, null);
    }
    const again = this.reused.get(path) ?? 0;
    if (again < (this.opts.reuseFirst?.[path] ?? 0)) { this.reused.set(path, again + 1); return refuse('WITNESS_POST_REUSED'); }
    const { witness: _w, ...rest } = b;
    const mac = stable({ route: path, body: { ...rest, witness: { post: w.post, after: w.after } } });
    const seen = this.receipts.find((r) => r.seatId === seatId && r.post === w.post);
    // As the real ledger: the refusal of a used post id names the receipt that id has.
    const words = (x: { unknownAfter?: boolean; restoredSince?: boolean }) => ({ ...(x.unknownAfter ? { unknownAfter: true } : {}), ...(x.restoredSince ? { restoredSince: true } : {}) });
    const reusedWith = (x: FakeReceipt): [number, unknown] => { this.witnessRefused.push('WITNESS_POST_REUSED'); return [409, { code: 'WITNESS_POST_REUSED', message: 'WITNESS_POST_REUSED', receipt: x.hash, ...words(x) }]; };
    if (seen && seen.mac !== mac) return reusedWith(seen);
    const unknownAfter = !seen && w.after !== null && !this.receipts.some((r) => r.hash === w.after);
    if (unknownAfter && !this.restoredSince(seatId)) return refuse('WITNESS_AFTER_UNKNOWN');
    const undo = this.snapshot();
    const before = this.seq;
    // Whether the receipt this request gets is the seat's first after a restore marker (asked before it is given).
    const restoredSince = !seen && this.restoredSince(seatId);
    const ctx = { seatId, after: w.after, restored: this.restoredSince(seatId), refused: null as string | null };
    const [status, out] = path === '/v1/receipts' ? [200, { personId: FAKE_PERSON, seatId }] as [number, unknown] : this.route('POST', path, body, ctx);
    if (ctx.refused !== null) { undo(); return refuse(ctx.refused); }
    if (status !== 200) { undo(); return [status, out]; }
    let receipt: string;
    if (seen) {
      // The same request again: its first receipt, and only when it wrote nothing this time.
      if (this.seq !== before) { undo(); return reusedWith(seen); }
      receipt = seen.hash;
    } else {
      receipt = randomBytes(32).toString('hex');
      this.receipts.push({ hash: receipt, seatId, post: w.post, path, mac, seq: ++this.seq, unknownAfter, restoredSince });
      this.snapshots.push(undo);
    }
    const lostN = this.lost.get(path) ?? 0;
    if (lostN < (this.opts.loseAnswer?.[path] ?? 0)) { this.lost.set(path, lostN + 1); return [503, { code: 'UNAVAILABLE', message: 'the answer was lost' }]; }
    // The two words about the receipt, each only when true: read from the receipt itself, so the same request again says the same.
    const flags = { ...words(seen ?? { unknownAfter, restoredSince }), ...(seen ? { replayed: true } : {}) };
    return [200, path === '/v1/receipts' ? { receipt, ...flags, ...(out as object) } : { ...(out as object), receipt, ...flags }];
  }

  private answer(method: string, path: string, raw: string, auth?: string): [number, unknown] {
    if (this.opts.down) return [503, { code: 'UNAVAILABLE', message: 'down' }];
    if (this.opts.revoked) return [401, { code: 'revokedCode' in this.opts ? this.opts.revokedCode : 'SEAT_REVOKED', message: 'seat not authorized' }];
    const left = this.opts.failFirst?.[path] ?? 0;
    const done = this.fails.get(path) ?? 0;
    if (done < left) { this.fails.set(path, done + 1); return [503, { code: 'UNAVAILABLE', message: 'try again' }]; }
    const bad = (where: string): [number, unknown] => [400, { code: 'BAD_REQUEST', message: `invalid body at: ${where}` }];
    let body: unknown;
    if (method === 'POST') { try { body = JSON.parse(raw); } catch { return [400, { code: 'BAD_JSON', message: 'body is not JSON' }]; } }
    if (method === 'POST' && WITNESSED.includes(path)) {
      if (this.opts.witness) return this.witnessed(path, body, auth);
      // A ledger that issues no receipts: the hello is the stub it always was, and the witness fields are unknown keys.
      if (path === '/v1/receipts') return [501, { code: 'NOT_IN_T1', message: 'not in this version' }];
      const b = (typeof body === 'object' && body !== null ? body : {}) as Record<string, unknown>;
      if (b['witness'] !== undefined) return bad('witness');
      if (Array.isArray(b['items']) && (b['items'] as Array<Record<string, unknown>>).some((d) => d !== null && typeof d === 'object' && (d['nonce'] !== undefined || d['after'] !== undefined))) return bad('items');
    }
    return this.route(method, path, body, null);
  }

  /** The routes' own work. `wx`: the request is witnessed (its seat, the receipt it named, whether the log was restored since the seat's last receipt). */
  private route(method: string, path: string, body: unknown, wx: { seatId: string; after: string | null; restored: boolean; refused: string | null } | null): [number, unknown] {
    const bad = (where: string): [number, unknown] => [400, { code: 'BAD_REQUEST', message: `invalid body at: ${where}` }];
    if (method === 'GET' && path === '/v1/sweep/plan') {
      return [200, {
        vocabularyVersion: 1, rules: [], decisionTypes: [], precedents: [], plantedMarkers: [], killSwitch: 'killSwitch' in this.opts ? this.opts.killSwitch : { person: false, channels: { linkedin: false, email: false, x: false } }, cursors: {}, budget: null, labels: {},
        ...((): { capabilities?: Record<string, true> } => {
          // As the real ledger: `contentKeyed` whenever it takes the word (every ledger since K2), `witness` when it issues receipts.
          const caps = { ...(this.opts.noContentKeyed !== true ? { contentKeyed: true as const } : {}), ...(this.opts.witness && this.opts.witness.noCapability !== true ? { witness: true as const } : {}), ...(this.opts.redraft ? { redraft: true as const } : {}), ...(this.opts.cardClose ? { cardClose: true as const } : {}), ...(this.opts.cardProof ? { cardProof: true as const } : {}), ...(this.opts.altDraft ? { altDraft: true as const } : {}), ...(this.opts.partyAuthorId ? { partyAuthorId: true as const } : {}), ...(this.opts.partyMemberId ? { partyMemberId: true as const } : {}), ...(this.opts.partyKeys ? { partyKeys: true as const, partyKeysNew: true as const } : {}), ...(this.opts.partyKeysKeyedOnly ? { partyKeys: true as const } : {}) };
          return Object.keys(caps).length ? { capabilities: caps } : {};
        })(),
      }];
    }
    if (method === 'GET' && path === '/v1/erased' && this.opts.erased) return [200, { itemIds: this.opts.erased }];
    if (method === 'POST' && path === '/v1/packs') {
      const p = PackPost.safeParse(body);
      if (!p.success) return bad(p.error.issues.map((i) => i.path.join('.')).join(', '));
      const h = manifestHash(p.data.manifest);
      this.manifests.set(h, p.data.manifest);
      return [200, { manifestHash: h }];
    }
    if (method === 'POST' && path === '/v1/items') {
      const p = ItemsPost.safeParse(body);
      if (!p.success) return bad(p.error.issues.map((i) => i.path.join('.')).join(', '));
      // A ledger built before the keyed word: `contentKeyed` is an unknown key of a strict body.
      if (this.opts.noContentKeyed === true && p.data.items.some((d) => d.contentKeyed !== undefined)) return bad('items');
      const keyedWord = (d: { contentKeyed?: true | undefined }) => (d.contentKeyed === true ? { contentKeyed: true as const } : {});
      // The gate, as the real ledger asks it: only in a witnessed request, only where an observation is about to be written.
      const unkeyed = (d: { contentKeyed?: true | undefined }) => this.opts.noContentKeyed !== true && d.contentKeyed !== true;
      for (const d of p.data.items) {
        const m = this.manifests.get(d.manifestHash);
        if (!m) return [409, { code: 'UNKNOWN_MANIFEST', message: 'unknown manifest' }];
        if (m.channel !== d.channel || !m.kinds.some((k) => k.kind === d.kind)) return [409, { code: 'KIND_NOT_IN_MANIFEST', message: 'kind' }];
      }
      if (wx) {
        // As the real ledger does it for a witnessed request: the id from the edge's nonce, an observation count, `after` kept only when it is this seat's.
        const out: Array<Record<string, unknown>> = [];
        for (const d of p.data.items) {
          const key = `${d.channel}|${d.externalRef}`;
          const prev = this.items.get(key);
          const meta = prev ? this.itemMeta.get(prev.itemId) : undefined;
          const anchor = (): string | null | undefined => {
            const after = d.after === undefined ? wx.after : d.after;
            if (after === null) return null;
            const r = this.receipts.find((x) => x.hash === after);
            if (!r) { if (!wx.restored) { wx.refused = 'WITNESS_AFTER_UNKNOWN'; return undefined; } return null; }
            return r.seatId === wx.seatId ? after : null;
          };
          if (!prev || !meta) {
            if (d.nonce === undefined) { wx.refused = 'WITNESS_NONCE_REQUIRED'; break; }
            if (unkeyed(d)) { wx.refused = 'CONTENT_HASH_UNKEYED'; break; }
            const itemId = itemIdOf2(FAKE_PERSON, d.nonce);
            if (this.itemMeta.has(itemId)) { wx.refused = 'WITNESS_NONCE_REUSED'; break; }
            const after = anchor();
            if (after === undefined) break;
            this.items.set(key, { itemId, kind: d.kind, contentHash: d.contentHash, manifestHash: d.manifestHash, ...keyedWord(d) });
            this.itemMeta.set(itemId, { observations: 1, firstSeat: wx.seatId, receivedAt: d.receivedAt });
            this.observations.push({ itemId, observation: 1, nonce: d.nonce, after, seatId: wx.seatId, contentHash: d.contentHash, seq: ++this.seq, ...keyedWord(d) });
            out.push({ externalRef: d.externalRef, itemId, status: this.opts.itemStatus ?? 'new', observation: 1 });
          } else if (prev.contentHash === d.contentHash) {
            out.push({ externalRef: d.externalRef, itemId: prev.itemId, status: this.opts.itemStatus ?? (meta.firstSeat === wx.seatId ? 'unchanged' : 'duplicate'), observation: meta.observations });
          } else if (Date.parse(d.receivedAt) < Date.parse(meta.receivedAt)) {
            out.push({ externalRef: d.externalRef, itemId: prev.itemId, status: 'stale', observation: meta.observations });
          } else {
            if (unkeyed(d)) { wx.refused = 'CONTENT_HASH_UNKEYED'; break; }
            const after = anchor();
            if (after === undefined) break;
            meta.observations++;
            meta.receivedAt = d.receivedAt;
            const { contentKeyed: _was, ...kept } = prev;
            this.items.set(key, { ...kept, contentHash: d.contentHash, ...keyedWord(d) });
            this.observations.push({ itemId: prev.itemId, observation: meta.observations, after, seatId: wx.seatId, contentHash: d.contentHash, seq: ++this.seq, ...keyedWord(d) });
            out.push({ externalRef: d.externalRef, itemId: prev.itemId, status: 'changed', observation: meta.observations });
          }
        }
        return [200, { items: out }];
      }
      return [200, {
        items: p.data.items.map((d) => {
          const key = `${d.channel}|${d.externalRef}`;
          const prev = this.items.get(key);
          const itemId = prev?.itemId ?? randomUUID();
          const status = this.opts.itemStatus ?? (!prev ? 'new' : prev.contentHash === d.contentHash ? 'unchanged' : 'changed');
          if (prev && this.opts.erased?.includes(prev.itemId)) return { externalRef: d.externalRef, itemId: this.opts.erasedAs ?? prev.itemId, status: 'rejected', code: 'ERASED' };
          if (status === 'changed' && this.opts.partyRefuseChanged && (this.opts.partyRefuseChanged !== 'SENDER_UNVERIFIED' || d.party.profileUrl === undefined)) {
            this.refusedItems.push({ externalRef: d.externalRef, code: this.opts.partyRefuseChanged });
            return { externalRef: d.externalRef, itemId: prev!.itemId, status: 'rejected', code: this.opts.partyRefuseChanged };
          }
          // The word is kept with a WRITTEN observation only (new, changed), as the real ledger writes it.
          this.items.set(key, { itemId, kind: d.kind, contentHash: d.contentHash, manifestHash: d.manifestHash, ...(status === 'unchanged' && prev ? (prev.contentKeyed ? { contentKeyed: true as const } : {}) : keyedWord(d)) });
          return { externalRef: d.externalRef, itemId, status };
        }),
      }];
    }
    if (method === 'POST' && path === '/v1/holds') {
      const p = HoldsPost.safeParse(body);
      if (!p.success) return bad(p.error.issues.map((i) => i.path.join('.')).join(', '));
      const known = new Set([...this.items.values()].map((i) => i.itemId));
      return [200, {
        holds: p.data.holds.map((h) => {
          if (this.opts.rejectHolds || !known.has(h.itemId)) return { itemId: h.itemId, status: 'rejected', code: typeof this.opts.rejectHolds === 'string' ? this.opts.rejectHolds : 'UNKNOWN_ITEM' };
          const prev = this.holds.get(h.itemId);
          if (prev) return { itemId: h.itemId, holdId: prev, status: 'replayed' };
          const holdId = randomUUID();
          this.holds.set(h.itemId, holdId);
          this.seq++;
          return { itemId: h.itemId, holdId, status: 'raised' };
        }),
      }];
    }
    if (method === 'POST' && path === '/v1/rulings') {
      const p = RulingsPost.safeParse(body);
      if (!p.success) return bad(p.error.issues.map((i) => i.path.join('.')).join(', '));
      if (this.opts.altDraft !== true && p.data.rulings.some((r) => r.altDraft !== undefined || r.altDraftMarks !== undefined)) return bad('unrecognised key(s): altDraft');
      const refuse = this.opts.rulings400?.(p.data.rulings as Array<Record<string, unknown>>) ?? null;
      if (refuse) return [400, refuse];
      return [200, {
        rulings: p.data.rulings.map((r) => {
          const item = [...this.items.values()].find((i) => i.itemId === r.itemId);
          if (!item) return { itemId: r.itemId, status: 'rejected', code: 'UNKNOWN_ITEM' };
          if (this.opts.rejectAlt && r.altDraft !== undefined) return { itemId: r.itemId, status: 'rejected', code: this.opts.rejectAlt };
          if (this.opts.rejectDrafts && (r.draft !== undefined || r.draftMarks !== undefined || r.contextNote !== undefined)) return { itemId: r.itemId, status: 'rejected', code: this.opts.rejectDrafts };
          if (item.contentHash !== r.contentHash) return { itemId: r.itemId, status: 'rejected', code: 'STALE_CONTENT' };
          const m = this.manifests.get(item.manifestHash)!;
          const ok = manifestDecisionTypes(m).filter((t) => parseDecisionType(t).kind === item.kind).includes(r.decisionType as never);
          if (!ok) return { itemId: r.itemId, status: 'rejected', code: 'TYPE_NOT_IN_MANIFEST' };
          const held = this.holds.has(r.itemId);
          // Witnessed: the ruling's id is core's (item, observation, content, tuple), and the same ruling again is `replayed`.
          const rulingId = wx ? coreRulingId(r.itemId as ItemId, this.itemMeta.get(r.itemId)?.observations ?? 1, r.contentHash as Hex256, tupleHash(r.tuple)) : randomUUID().replace(/-/g, '').padEnd(64, '0');
          if (wx && this.rulingIds.has(rulingId)) return { itemId: r.itemId, rulingId, status: 'replayed', verdict: { verdict: 'card', reason: 'shadow', showsRuling: false } };
          this.rulings.push(r);
          this.rulingIds.set(rulingId, r.itemId);
          this.seq++;
          return {
            itemId: r.itemId, rulingId, status: 'recorded',
            verdict: held ? { verdict: 'held', reason: 'hold', showsRuling: false } : { verdict: 'card', reason: r.answer !== 'settle' ? 'answer' : r.edgeChecks.length ? 'validation' : 'shadow', showsRuling: false },
          };
        }),
      }];
    }
    if (method === 'POST' && path === '/v1/outcomes' && this.opts.outcomes !== undefined) {
      if (this.opts.outcomes === 501) return [501, { code: 'NOT_IN_T1', message: 'not in this version' }];
      const o = this.opts.outcomes;
      const p = OutcomesPost.safeParse(body);
      if (!p.success) return bad(p.error.issues.map((i) => i.path.join('.')).join(', '));
      if (o.malformed) return [200, { ok: true }];
      return [200, {
        outcomes: p.data.outcomes.map((x) => {
          const echo = { rulingId: x.rulingId, outcome: x.outcome, basis: x.basis };
          const item = [...this.items.values()].find((i) => i.itemId === x.itemId);
          if (!item) return { ...echo, status: 'rejected', code: 'UNKNOWN_ITEM' };
          if (this.rulingIds.get(x.rulingId) !== x.itemId) return { ...echo, status: 'rejected', code: 'UNKNOWN_RULING' };
          const set = kindOutcomeSpec(this.manifests.get(item.manifestHash)!, item.kind);
          if (!set.some((d) => d.outcome === x.outcome && d.bases.includes(x.basis))) return { ...echo, status: 'rejected', code: 'OUTCOME_NOT_IN_MANIFEST' };
          const code = o.reject?.(x) ?? null;
          if (code) return { ...echo, status: 'rejected', code };
          const key = idem.outcome(x.rulingId, x.outcome, x.basis);
          if (this.outcomeKeys.has(key)) return { ...echo, status: 'replayed' };
          this.outcomeKeys.add(key);
          this.outcomes.push(x);
          this.seq++;
          return { ...echo, status: 'recorded' };
        }),
      }];
    }
    if (method === 'POST' && path === CARD_PROOFS_ROUTE && this.opts.cardProof) {
      const p = CardProofsPost.safeParse(body);
      if (!p.success) return bad(p.error.issues.map((i) => i.path.join('.')).join(', '));
      const known = new Set([...this.items.values()].map((i) => i.itemId));
      return [200, {
        proofs: p.data.proofs.map((c) => {
          const code = this.opts.cardProof!.reject?.(c.itemId) ?? (known.has(c.itemId) ? null : 'UNKNOWN_ITEM');
          if (code !== null) return { itemId: c.itemId, status: 'rejected', code };
          this.proofs.set(c.itemId, { url: c.url, edited: c.edited });
          return { itemId: c.itemId, status: 'recorded' };
        }),
      }];
    }
    if (method === 'POST' && path === CARD_CLOSES_ROUTE && this.opts.cardClose) {
      const p = CardClosesPost.safeParse(body);
      if (!p.success) return bad(p.error.issues.map((i) => i.path.join('.')).join(', '));
      const known = new Set([...this.items.values()].map((i) => i.itemId));
      return [200, {
        closes: p.data.closes.map((c) => {
          const code = this.opts.cardClose!.reject?.(c.itemId) ?? (known.has(c.itemId) ? null : 'UNKNOWN_ITEM');
          if (code !== null) return { itemId: c.itemId, status: 'rejected', code };
          if (!this.closed.includes(c.itemId)) this.closed.push(c.itemId);
          return { itemId: c.itemId, status: 'taken' };
        }),
      }];
    }
    if (path === '/v1/redrafts' && this.opts.redraft) {
      if (method === 'GET') return [200, this.opts.redraft.open];
      const p = (this.opts.witness ? RedraftsPost : RedraftsPostUnwitnessed).safeParse(body);
      if (!p.success) return bad(p.error.issues.map((i) => i.path.join('.')).join(', '));
      return [200, {
        redrafts: p.data.redrafts.map((r) => {
          const echo = { cardId: r.cardId, request: r.request };
          const code = this.opts.redraft!.reject?.(r as unknown as Record<string, unknown>) ?? null;
          if (code !== null) return { ...echo, status: 'rejected', code };
          const key = `${r.cardId}:${r.request}`;
          if (this.redrafted.has(key)) return { ...echo, status: 'replayed' };
          this.redrafted.set(key, r as unknown as Record<string, unknown>);
          this.seq++;
          return { ...echo, status: 'recorded' };
        }),
      }];
    }
    if (method === 'POST' && path === '/v1/replays/preflight' && this.opts.replays !== undefined) {
      if (this.opts.replays === 501) return [501, { code: 'NOT_IN_T1', message: 'not in this version' }];
      if (this.opts.replays.preflight === 'missing') return [404, { code: 'NOT_FOUND', message: 'no such endpoint' }];
      const p = ReplaysPreflightPost.safeParse(body);
      if (!p.success) return bad(p.error.issues.map((i) => i.path.join('.')).join(', '));
      this.preflights.push(p.data.replay);
      return [200, { replays: this.opts.replays.preflight ?? { accepted: true, maxItems: 40 } }];
    }
    if (method === 'POST' && path === '/v1/replays' && this.opts.replays !== undefined) {
      if (this.opts.replays === 501 || this.opts.replays.post === 501) return [501, { code: 'NOT_IN_T1', message: 'not in this version' }];
      if (this.opts.replays.post === 404) return [404, { code: 'NOT_FOUND', message: 'no such endpoint' }];
      const o = this.opts.replays;
      if (o.refuseBody) return [o.refuseBody.status, { code: o.refuseBody.code, message: 'refused' }];
      const p = ReplaysPost.safeParse(body);
      if (!p.success) return bad(p.error.issues.map((i) => i.path.join('.')).join(', '));
      const r = p.data.replay;
      const runId = o.answerRunId ?? r.runId;
      if (o.reject) return [200, { replay: { runId, status: 'rejected', code: o.reject } }];
      if (this.replays.some((x) => x.runId === r.runId)) return [200, { replay: { runId, status: 'replayed' } }];
      this.replays.push(r);
      this.seq++;
      return [200, { replay: { runId, status: 'recorded' } }];
    }
    return [404, { code: 'NOT_FOUND', message: 'no such endpoint' }];
  }
}
