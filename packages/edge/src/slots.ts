import type { RawItem } from '@bantuo/packs';

/**
 * Same-name rows (founder decision 12/11): the pack gives each row of a group that only a name
 * can tell apart its own SLOT ref (`RawItem.refSlots`, in list order; slot 0 is the ref the name
 * had alone). List order moves whenever one of the conversations gets a new message, so before
 * the store sees the group it is RE-PAIRED here:
 *
 *   1. a row whose content is unchanged against a slot's stored item keeps that slot (`unchangedAt`
 *      is the store's own test: the same kind and content hash, i.e. the same name and preview);
 *   2. the other rows take the free slots, in list order.
 *
 * So when ONE of the rows changes, the other keeps its ref and its history, and the changed one
 * takes the remaining slot. Every row of the group is kept as its own item: none is dropped, and
 * the refs of a group are distinct by construction, so the read's `duplicate_ref` drop never
 * touches them.
 *
 * The limit (stated, not solved): when two or more rows of a group change between two sweeps,
 * the free slots are handed out in list order and may be swapped against the conversations they
 * held before. The rows are still all items (all cards); what can go wrong is only which earlier
 * item each continues. A thread read is never offered for such a row (a search by the name cannot
 * tell which conversation opens), so no conversation is bound to a slot and no outcome is watched
 * through one (the list makes no outcome row for a name another row shows).
 *
 * A group whose slots are not well formed (fewer rows than slots, a ref that is not one of the
 * slots, a slot twice) is left exactly as the pack gave it.
 */
export function repairSlots(items: readonly RawItem[], unchangedAt: (raw: RawItem, ref: string) => boolean): RawItem[] {
  const groups = new Map<string, number[]>();
  items.forEach((it, i) => {
    const s = it.refSlots;
    if (!s || s.length < 2 || !s.includes(it.externalRef)) return;
    const k = s.join('\n');
    groups.set(k, [...(groups.get(k) ?? []), i]);
  });
  const out = [...items];
  for (const idx of groups.values()) {
    const slots = items[idx[0]!]!.refSlots!;
    if (idx.length !== slots.length || new Set(slots).size !== slots.length) continue;
    const taken = new Set<string>();
    const chosen = new Map<number, string>();
    for (const i of idx) {
      const keep = slots.find((s) => !taken.has(s) && unchangedAt(items[i]!, s));
      if (keep !== undefined) { taken.add(keep); chosen.set(i, keep); }
    }
    const free = slots.filter((s) => !taken.has(s));
    for (const i of idx) if (!chosen.has(i)) chosen.set(i, free.shift()!);
    for (const i of idx) out[i] = { ...items[i]!, externalRef: chosen.get(i)! };
  }
  return out;
}
