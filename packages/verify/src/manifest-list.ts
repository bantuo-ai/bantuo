/**
 * The pack manifests this verifier ACCEPTS (second look of 12/4, V5), by hash.
 *
 * Why the verifier has a list of its own. A manifest decides how a check is scored: it says
 * which outcomes a kind has and which actions each one matches. The export carries the
 * manifests, each under its own hash, and each item's event says whether the ledger "listed"
 * its manifest (`manifestListed`). Both are the ledger's word. A ledger could carry a
 * manifest in which one outcome matches every action, mark it listed, and every check under
 * it would be a match. So the verifier ships the hashes of the manifests published in
 * `@bantuo/packs` and compares:
 *
 *   - a check that was scored under any other manifest makes check 8 PARTIAL, and no rate is
 *     given for that kind;
 *   - the report prints every manifest the log's items name: its id, version and hash, and
 *     whether it is on this list;
 *   - while an epoch with a rate above 0 is open, an item under a manifest on this list must
 *     carry `manifestListed`. Leaving it out would make that item's rulings impossible to
 *     draw, which is a way to choose what is checked: check 3 fails (`LISTED_FLAG_MISSING`).
 *
 * The hashes are those of LinkedIn 0.2.0, 0.3.0 and 0.4.0, and X 0.1.0 (since 0.23.0, founder 12/15; the ledger has listed
 * it since the X pack was released, 12/14), as `@bantuo/packs` defines them
 * (`manifestHash`: SHA-256 of the canonical JSON). A test in `@bantuo/packs` recomputes each
 * from the pack's own manifests and fails when this list and the pack differ; a test here
 * reads the pack's pinned hashes. A new pack version means a new verifier release.
 *
 * This list must never hold a manifest the ledger's own list does not (12/4, third round,
 * R5): while an epoch draws, an item under a manifest on THIS list must say `manifestListed`,
 * and a ledger that does not list the manifest cannot say so, so its honest log would fail.
 * The ledger's package has a test that every hash here is on its list.
 *
 * 0.4.0 (the first manifest that declares outcomes) joined this list in 0.18.0 (cutover piece
 * B6, 12/10), in the same change that put it on the ledger's list and made it the manifest the
 * pack registers. 0.18.0 was not yet published, so there is one verifier release for the skip
 * line and for 0.4.0. What an EARLIER verifier (0.17.0, run on exports of a ledger that lists
 * 0.4.0) does with a log whose items name it: with no epoch drawing, it prints that manifest as
 * "NOT on this verifier's list" and every implemented check still passes (exit 0). Once an
 * epoch draws (the silent tenth), check 3 is PARTIAL (`UNLISTED_MANIFEST_IN_DRAWING_EPOCH`),
 * a check scored under it makes check 8 PARTIAL (`SCORED_UNDER_UNLISTED_MANIFEST`), no rate is
 * printed for its kind, and the result is "PARTIAL ... This is not a pass" (exit 3). No check
 * fails. So publish this verifier before the ledger lists 0.4.0, and in any case before the
 * sampler's rate goes above 0.
 */
export interface AcceptedManifest { readonly id: string; readonly version: string; readonly hash: string }

export const ACCEPTED_MANIFESTS: readonly AcceptedManifest[] = [
  { id: 'pack-linkedin', version: '0.2.0', hash: '4ae41fb2d4a7b248c498be998af3d9e70f20339a926e2993d6d27caa14815bcf' },
  { id: 'pack-linkedin', version: '0.3.0', hash: '01fafad02bd1d710812639b10bcdb9b1f30f407a24ff9ea90c418cdf0ae14de0' },
  { id: 'pack-linkedin', version: '0.4.0', hash: '383e3aa2aaa7c16d131fb6b61b9afb3b58c2d3e6e5368fd4e7317631060b8761' },
  { id: 'pack-x', version: '0.1.0', hash: 'a21af66cc2bddfd4434ef7623c5c16daaff0543009a376195c157084cb4798a1' },
];

/**
 * Piece 6 (0.15.0): THE LONGEST A CARD OF AN ACCEPTED MANIFEST STAYS OPEN, in days: the largest `dueDays` any kind of any
 * manifest on the list declares, as `@bantuo/packs` declares them. The verifier ships hashes, not manifests, so the
 * number is pinned here beside the list (and kept out of the list's own entries, which the packs package reads as
 * text); a test reads the pack's source and fails when the two differ. It is read by one rule: how long an unanswered
 * spot-check card can hold a CUT export back (`cut.ts`).
 */
export const ACCEPTED_LONGEST_DUE_DAYS = 14;

/** Whether a manifest (by its hash) is one this verifier release accepts. */
export function isAcceptedManifest(hash: string): boolean {
  return ACCEPTED_MANIFESTS.some((m) => m.hash === hash);
}
