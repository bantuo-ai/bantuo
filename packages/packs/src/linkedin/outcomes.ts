import type { ConnectionsRead, InvitationListRead } from '../types.ts';
import { connectedDay, datesRunNewestFirst, dayCount } from './layouts/connections-2026-12s.ts';
import { normSpace } from './text.ts';

/**
 * T4 P5, spec 1.2 (changed 12/3 after the review of #11455): the two rules that turn page reads
 * into an invite's outcome. Pure code over what the layouts read from the pages' own structure;
 * no model step, no clock, no I/O. Neither rule trusts anything the edge stored from an earlier
 * read except what it says of the invite itself: which layout keyed it, its party's ref and
 * name, and when it was first seen.
 *
 * An invite's outcome needs both reads, in this order:
 *   1. it LEFT the invitation manager (`invitesLeftManager`): absent from a COMPLETE read;
 *   2. the connections page (`inviteOutcomes`): present there is `accepted`; absent from a read
 *      that provably reaches back past the invite is `gone`; anything else stays undetermined.
 * `gone` is an absence, so every doubt keeps it undetermined: it is never a guess. And it is
 * never the person's choice as far as the page can tell (ignored by the person, or withdrawn by
 * the sender), so the manifest declares it with no action: recorded, never scored (F7).
 */

/** An invite the edge watches for an outcome. */
export interface WatchedInvite {
  /** The invite item's external ref. */
  readonly ref: string;
  /** The layout that made that ref (`ParseResult.layout` of the read the item came from). */
  readonly layout: string;
  /** The party's display name as the card showed it, when the edge holds it. Never a match key: it can only WITHHOLD "left". */
  readonly name?: string;
  /** The item's `textKeyed` flag: its ref was keyed from the page's text. Such an invite never "left". */
  readonly textKeyed?: boolean;
}

/**
 * Why a watched invite did not leave the manager by this read:
 *   - `present`: its ref is on the page;
 *   - `no-list`: the read gave no list (the text-first fallback read the page, or its section failed);
 *   - `cards-skipped`: a card was not read, and it could be this invite;
 *   - `incomplete`: the page's own count is missing or is not the number of cards read (a
 *     windowed page: the invite may stand below what loaded). The empty state without its
 *     count is this too;
 *   - `rekeyed`: the invite's ref was made by another layout than this read's, or from the
 *     page's text: the same pending invite would stand here under another ref;
 *   - `same-name`: a card of this read shows the invite party's display name under another ref.
 */
export type InviteStays = 'present' | 'no-list' | 'cards-skipped' | 'incomplete' | 'rekeyed' | 'same-name';

export type InviteLeft =
  | { readonly ref: string; readonly left: true }
  | { readonly ref: string; readonly left: false; readonly why: InviteStays };

const nameKey = (s: string) => normSpace(s).normalize('NFKC').toLowerCase();

/**
 * For each watched invite: whether it LEFT the invitation manager by this read (spec 1.2,
 * changed 12/3 after review). An invite left only when its ref is absent from a read that is
 * COMPLETE:
 *   - the page's own count chip is there and equals the cards the structure shows,
 *   - no card was skipped (a skipped card could be this invite),
 *   - and the empty state counts only with its chip saying zero.
 * There is no other way. In particular "a card first seen earlier is still shown" proves
 * nothing (review of #11455, F1): first-seen order is not list order, because an older invite
 * can come into the window on a later read, so a still-pending invite pushed below the window
 * would read as left.
 *
 * And never (F3) for an invite whose ref this read could not have made: one keyed by another
 * layout than the read's (`rekeyed`), one keyed from the page's text (`rekeyed`), or one whose
 * display name still stands on the page under another ref (`same-name`).
 */
export function invitesLeftManager(list: InvitationListRead | undefined, watched: readonly WatchedInvite[]): InviteLeft[] {
  const present = new Set(list?.refs ?? []);
  const names = new Set((list?.names ?? []).map(nameKey));
  return watched.map((w): InviteLeft => {
    const stays = (why: InviteStays): InviteLeft => ({ ref: w.ref, left: false, why });
    if (!list) return stays('no-list');
    if (present.has(w.ref)) return stays('present');
    if (list.skipped !== 0) return stays('cards-skipped');
    // Complete: worked out again from the page's own count and the cards, and the read's own flag must agree.
    if (list.complete !== true || list.count === undefined || list.count !== list.cards || list.refs.length > list.cards) return stays('incomplete');
    if (w.textKeyed === true || typeof w.layout !== 'string' || w.layout !== list.layout) return stays('rekeyed');
    if (w.name !== undefined && names.has(nameKey(w.name))) return stays('same-name');
    return { ref: w.ref, left: true };
  });
}

/** An invite that left the manager and has no outcome yet. */
export interface LeftInvite {
  /** The invite item's external ref. */
  readonly ref: string;
  /**
   * The item's `partyRef`: the inviter's profile as the connections page keys it, in one form.
   * The ONLY match key. Without it (the item's layout gave none) the invite is never `accepted`
   * and never `gone` from here.
   */
  readonly partyRef?: string;
  /** When the edge first saw the invite on the invitation manager (ISO time). `gone` needs it. */
  readonly firstSeen: string;
  /** The party's display name, when the edge holds it. Never a match key. It can only withhold a `gone`: see `same-name`. */
  readonly name?: string;
  /** The item's `textKeyed` flag. Such an invite is never `gone`. */
  readonly textKeyed?: boolean;
}

/**
 * Why an invite stays undetermined after a connections read:
 *   - `no-read`: the page gave no rows (not read, not recognized, its section failed);
 *   - `rows-skipped`: a row of the page was not read, and it could be this invite's party;
 *   - `order-unknown`: the page's own dates do not show it lists the newest connection first
 *     (one row only, a row with no date, a row older than the one after it, one day throughout);
 *   - `rekeyed`: the invite has no party ref, or its ref was keyed from the page's text: no row
 *     of this page could carry it, so its absence says nothing;
 *   - `same-name`: a row shows the invite party's display name under another profile ref;
 *   - `not-reached`: the read does not reach back past the invite. Its oldest row is not at
 *     least one day earlier than the day the invite was first seen (or that time is unknown),
 *     so an accepted invite could stand further down than the page loaded: accept 25 in one
 *     sitting and a page of 20 shows none of the first five.
 */
export type InviteUndetermined = 'no-read' | 'rows-skipped' | 'order-unknown' | 'rekeyed' | 'same-name' | 'not-reached';

export type InviteOutcome =
  | { readonly ref: string; readonly outcome: 'accepted'; readonly basis: 'connections'; readonly dateText?: string }
  | { readonly ref: string; readonly outcome: 'gone'; readonly basis: 'connections' }
  | { readonly ref: string; readonly outcome: null; readonly why: InviteUndetermined };

/** A first-seen time: an ISO instant with its zone, nothing looser (a bare date would be read in the machine's own zone). */
const ISO_TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d{1,9})?)?(?:Z|[+-]\d{2}:\d{2})$/;
/** The most a place's clock runs behind UTC, in hours: the earliest calendar day an instant can fall on anywhere. */
const ZONE_BEHIND_HOURS = 12;

/**
 * The earliest calendar day (a count of days) an instant can be on in any time zone, or null
 * when the time does not parse. The page shows `Connected on` as a day in the viewer's zone,
 * which this code does not know; taking the earliest day errs toward `not-reached`.
 */
export function earliestDayOf(iso: string): number | null {
  const t = typeof iso === 'string' && ISO_TIME.test(iso) ? Date.parse(iso) : NaN;
  return Number.isFinite(t) ? Math.floor((t - ZONE_BEHIND_HOURS * 3_600_000) / 86_400_000) : null;
}

/**
 * What one connections read says of the invites that left the manager (spec 1.2, changed 12/3
 * after review). Call it only with invites `invitesLeftManager` returned as left, on this sweep
 * or an earlier one.
 *
 *   - `accepted`: a row's `ref` equals the invite's `partyRef` (the profile link in one form:
 *     review of #11455, F6). A name never makes it, and an outcome row is never read for it.
 *   - `gone`: no row carries the party ref, AND no row was skipped, AND the rows' own dates run
 *     newest first, AND the read REACHES BACK past the invite: the page's OLDEST row was
 *     connected at least one day EARLIER than the day the invite was first seen. A connection
 *     made from this invite is dated on or after that day, so on a newest-first page it stands
 *     above that oldest row: on the page, had it been made. AND no row shows the party's name,
 *     AND the invite was not keyed from the page's text. The page cannot tell "ignored by the
 *     person" from "withdrawn by the sender".
 *   - otherwise undetermined, with the reason.
 *
 * There are no anchors (F2): "the read reaches a connection seen in an earlier read" proved
 * nothing about an invite accepted before that earlier read, and trusted stored state. The
 * reach-back rule needs only the page's own dates and the invite's first-seen time. It does
 * not trust the read's `newestFirst` flag either: the order is worked out again from the rows.
 */
export function inviteOutcomes(read: { readonly connections?: ConnectionsRead }, left: readonly LeftInvite[]): InviteOutcome[] {
  const c = read.connections;
  const rows = c?.rows ?? [];
  const byRef = new Map(rows.map((r) => [r.ref, r] as const).reverse());
  const names = new Set(rows.map((r) => nameKey(r.name)));
  const ordered = c?.newestFirst === true && datesRunNewestFirst(rows.map((r) => r.dateText));
  const last = rows[rows.length - 1];
  const oldest = last?.dateText !== undefined ? dayCount(connectedDay(last.dateText)) : null;
  return left.map((inv): InviteOutcome => {
    const hit = typeof inv.partyRef === 'string' && inv.partyRef !== '' ? byRef.get(inv.partyRef) : undefined;
    if (hit) return { ref: inv.ref, outcome: 'accepted', basis: 'connections', ...(hit.dateText !== undefined ? { dateText: hit.dateText } : {}) };
    const no = (why: InviteUndetermined): InviteOutcome => ({ ref: inv.ref, outcome: null, why });
    if (!c || !rows.length) return no('no-read');
    if (c.rowsSkipped !== 0) return no('rows-skipped');
    if (!ordered) return no('order-unknown');
    if (inv.textKeyed === true || typeof inv.partyRef !== 'string' || inv.partyRef === '') return no('rekeyed');
    if (inv.name !== undefined && names.has(nameKey(inv.name))) return no('same-name');
    const seen = earliestDayOf(inv.firstSeen);
    if (seen === null || oldest === null || !(oldest <= seen - 1)) return no('not-reached');
    return { ref: inv.ref, outcome: 'gone', basis: 'connections' };
  });
}
