import { z } from 'zod';
import { CHANNELS, type Channel } from './ids.ts';

/**
 * The kill switch (design D6, I5; GAP-193(e), pulled forward to before the 1/4 cutover by the founder's
 * amended ruling of 12/11). Per person ("every channel") and per channel. While a switch is on:
 *   - the edge reads nothing and rules nothing on the channels it covers: its sweep stops at the plan
 *     (`planKillSwitch`), before the pack is registered, before any page or model step;
 *   - a ruling the ledger still receives on such a channel (one already in flight when the switch went on)
 *     gets the verdict table's row 3, `card` for the reason `killswitch`, its ruling not shown, and a ruling
 *     that carries a draft is refused (`DRAFT_UNDER_KILL_SWITCH`), so no draft is kept;
 *   - no ruling on such a channel is ever drawn silent (`eligible`, reason `killswitch`).
 *
 * It is state in the LOG, never in a side table: `killswitch.on` and `killswitch.off` are person events
 * (vocabulary version 6), and core folds them into one row per scope (`killSwitches`). The verifier
 * recomputes every draw from the log (check 3); a switch it could not see would make an honest ledger's
 * skipped draws read as `DRAW_MISSING`.
 *
 * Only the person turns a switch on or off, from the queue (`POST /q/v1/killswitch`). Turning one on is
 * free (a stop); turning one off is an act approved with a passkey, like a hold release. No seat route
 * writes either event, and the vocabulary refuses a seat as their actor.
 */
export const KILL_SWITCH_SCOPES = ['person', ...CHANNELS] as const;
export type KillSwitchScope = (typeof KILL_SWITCH_SCOPES)[number];

export function isKillSwitchScope(s: unknown): s is KillSwitchScope {
  return typeof s === 'string' && (KILL_SWITCH_SCOPES as readonly string[]).includes(s);
}

/** The most times one scope may be switched (on and off each count). A bound for the schema, like `ADAPT_SWITCHES_MAX`. */
export const KILL_SWITCH_FLIPS_MAX = 100_000;

/**
 * The sweep plan's `killSwitch` (design "Edge to plane contract"; its shape since T1, P2.9): the person's
 * switch and one per channel. Strict: a key the edge does not know is not read as "off".
 */
export const KillSwitchPlan = z.strictObject({
  person: z.boolean(),
  channels: z.strictObject(Object.fromEntries(CHANNELS.map((c) => [c, z.boolean()])) as Record<Channel, z.ZodBoolean>),
});
export type KillSwitchPlan = z.infer<typeof KillSwitchPlan>;

/** Every switch off: what a ledger with no `killswitch.*` event in a person's log says (and said before the event existed). */
export const KILL_SWITCH_OFF: KillSwitchPlan = { person: false, channels: { linkedin: false, email: false, x: false } };

/**
 * What the edge reads before it reads anything else (GAP-193(e)): whether the plan lets it sweep `channel`.
 * Fail closed: `go` only when the plan's `killSwitch` parses and says exactly `false` for the person AND for
 * the channel. A plan with no `killSwitch`, a malformed one, or one that is on for either scope stops the
 * sweep; `scope` says which (`unreadable` when it could not be read).
 */
export function planKillSwitch(plan: unknown, channel: Channel): { stop: false } | { stop: true; scope: 'person' | Channel | 'unreadable' } {
  const raw = plan !== null && typeof plan === 'object' && !Array.isArray(plan) ? (plan as { killSwitch?: unknown }).killSwitch : undefined;
  const k = KillSwitchPlan.safeParse(raw);
  if (!k.success) return { stop: true, scope: 'unreadable' };
  if (k.data.person !== false) return { stop: true, scope: 'person' };
  if (k.data.channels[channel] !== false) return { stop: true, scope: channel };
  return { stop: false };
}
