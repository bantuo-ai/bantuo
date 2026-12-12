/**
 * GAP-194, the "flag now" part (founder ruling 2026-12-11, amended): the ruler reads text the
 * other person wrote (capped quotes and the extractor's fields), so a ruling on such an item must
 * not settle on its own. That gate ("an item that is first of its kind or person-written can
 * never settle") belongs to S1, the settle path. Until S1 nothing settles: `settle` only picks the
 * To reply lane and makes a ruling eligible for a silent spot-check. So for now the ruling is
 * FLAGGED, not changed: the card carries a muted note for later (once Bantuo can settle items by
 * itself, it will never settle one like this alone; nothing changes today), and the answer, the
 * lane, the draw and every rate stay exactly as they were.
 *
 * WHY THE FLAG IS DERIVED, NOT RECORDED (measured 12/11):
 *   - `eligible()` refuses any ruling with an edge check (`edgeChecks !== 0`), and about a dozen
 *     other readers count `ruling.recorded.edgeChecks` (core's fold, the plane's sampler and
 *     adaptation, the verifier's walk and its witness check, the published 0.19.0 included).
 *     Every LinkedIn DM and comment is `personWritten`, so codes added to `edgeChecks` would take
 *     every DM and comment out of the spot-checks: what the amendment set out to avoid.
 *   - Both facts are already in the log, chained and witnessed: `item.observed` carries
 *     `firstOfKind` and `personWritten` (the edge sends them with every digest), and core's fold
 *     keeps them on the item row. So the flag is a pure function of the item row and the ruling's
 *     answer. No event, wire field or edge-check code is added, the vocabulary does not move, and
 *     no verifier has to be released first.
 *
 * The item row keeps the FIRST observation's flags (a re-observation does not overwrite them),
 * so an item that was first of its kind stays flagged after an edit: editing a first message
 * does not launder it. A missing or non-boolean flag counts as set (fail closed).
 *
 * These codes are NOT edge-check codes and must never be added to `EDGE_CHECK_CODES`: an edge
 * check means "a check failed", and every reader above treats one as "never silent".
 */
export const S1_ESCALATION_CODES = ['FIRST_OF_KIND', 'PERSON_WRITTEN'] as const;
export type S1EscalationCode = (typeof S1_ESCALATION_CODES)[number];

/** The item facts the flag reads: core's `ItemRow` (and `item.observed`) carry both. */
export interface EscalationFacts {
  readonly firstOfKind?: unknown;
  readonly personWritten?: unknown;
}

/**
 * Why the S1 gate would escalate this ruling: empty unless the answer is `settle` and the item is
 * first of its kind or person-written. Informational until S1: nothing that decides a lane, a
 * draw or a rate may read it.
 */
export function s1Escalations(item: EscalationFacts, answer: string): S1EscalationCode[] {
  if (answer !== 'settle') return [];
  const out: S1EscalationCode[] = [];
  if (item.firstOfKind !== false) out.push('FIRST_OF_KIND');
  if (item.personWritten !== false) out.push('PERSON_WRITTEN');
  return out;
}
