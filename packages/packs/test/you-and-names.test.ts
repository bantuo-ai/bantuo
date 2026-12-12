import { describe, expect, it } from 'vitest';
import { cut, framed, node, parsePage, PLANTED_FOOTER, SEEN_SLOTS, START_PAGES, URLS } from '../src/linkedin/index.ts';
import { keyedRef } from '../src/index.ts';
import type { ParseResult } from '../src/types.ts';

// 12/11 founder decisions, from hand-built fixtures only (every name, date and preview is made up):
//   1. a READ row whose preview starts "You:" is a card (an item), not dropped as `self_last`;
//      an UNREAD row is never the person's own last word, whatever its preview says;
//   2. rows that share a name (no thread link) are each kept as an item, by slot, never keyed
//      from the preview.
// The capture of 12/11 showed why: the "You:" marker is the start of the preview node's text,
// with no node or attribute of its own, and the list rows carry no link or id at all.

const NOW = new Date('2026-12-11T12:00:00Z');
const REF = keyedRef(new Uint8Array(32).fill(7));
const MSGP = START_PAGES[2]!;

type Row = { name: string; date?: string; preview: string; unread?: boolean; thread?: string };
/** A messaging list in the real list's shape (listitem > button|link > name, date, preview [, Unread messages]); text and structure agree. */
function list(rows: Row[]): ParseResult {
  const text = framed('', URLS.messaging, `Messaging\nFocused\nUnread\nJump to active conversation details\n\n${rows.map((x) => `${x.name}\n\n${x.date ?? 'Mar 3'}\n\n${x.preview}${x.unread ? '\n\n1' : ''}`).join('\n\n')}\n\nMore inboxes\n\n${PLANTED_FOOTER}`);
  let r = 1;
  const links = [node(0, 'main', r++), node(1, 'heading', r++, 'Messaging'), node(1, 'list', r++), ...rows.flatMap((x) => [
    node(2, 'listitem', r++), x.thread ? node(3, 'link', r++, undefined, `href="https://www.linkedin.com/messaging/thread/${x.thread}/"`) : node(3, 'button', r++),
    node(4, 'generic', r++, x.name), node(4, 'generic', r++, x.date ?? 'Mar 3'), node(4, 'generic', r++, cut(x.preview)),
    ...(x.unread ? [node(4, 'generic', r++, 'Unread messages')] : []),
  ])].join('\n');
  return parsePage(MSGP, { pageText: text, links, navigateResult: `Navigated to ${URLS.messaging}` }, NOW, REF);
}

describe('12/11: a read "You:" row is a card; an unread row is never the person\'s own last word', () => {
  const NAME = 'Madeup Contact';
  const conv = REF('dm-list', NAME);

  it('GUARD: a read "You: " row is an item under its OWN ref family; the conversation\'s outcome row and confirm page stay under the conversation\'s ref', () => {
    const r = list([{ name: NAME, preview: 'You: see you Tuesday' }]);
    expect(r.items.map((i) => [i.externalRef, i.fields])).toEqual([[REF('dm-list-self', NAME), { unread: 'no', 'last-speaker': 'self' }]]);
    // Never the conversation's ref: the conversation's item keeps the content its ruling was made on (the outcome step's `itemOf`).
    expect(r.items.some((i) => i.externalRef === conv)).toBe(false);
    expect(r.outcomeRows).toEqual([{ kind: 'dm', outcome: 'replied', basis: 'list', itemRef: conv }]);
    expect(Object.keys(r.confirmPages ?? {})).toEqual([conv]);
    expect(r.skipped).toBeUndefined();
    // No reply-owed thread read is offered for it.
    expect(r.follow).toEqual([]);
    // With its own thread link: `dm-self:<id>`, never the conversation's `dm:<id>`.
    expect(list([{ name: NAME, preview: 'You: see you Tuesday', thread: 'madeup-thread-1' }]).items.map((i) => i.externalRef)).toEqual(['dm-self:madeup-thread-1']);
  });

  it('GUARD: the same words on an UNREAD row: an item in the conversation\'s family, last-speaker unknown, no replied row, no confirm page', () => {
    const r = list([{ name: NAME, preview: 'You: see you Tuesday', unread: true }]);
    expect(r.items.map((i) => [i.externalRef, i.fields])).toEqual([[conv, { unread: 'yes', 'last-speaker': 'unknown' }]]);
    expect(r.outcomeRows).toBeUndefined();
    expect(r.confirmPages).toBeUndefined();
    expect(list([{ name: NAME, preview: 'You sent an attachment', unread: true }]).items[0]!.fields).toEqual({ unread: 'yes', 'last-speaker': 'unknown' });
  });
});

describe('12/11: rows that share a name are each kept, by slot; never keyed from the preview', () => {
  const NAME = 'Madeup Twin';
  const slots = [REF('dm-list', NAME), REF('dm-list-slot', NAME, '1')];

  it('GUARD: two rows of one name (no thread link) are two items with distinct slot refs; slot 0 is the name\'s own ref; both carry the group', () => {
    const r = list([{ name: NAME, preview: 'First person writes here' }, { name: 'Madeup Other', preview: 'Unrelated' }, { name: NAME, preview: 'Second person writes here' }]);
    const twins = r.items.filter((i) => i.party.name === NAME);
    expect(twins.map((i) => i.externalRef)).toEqual(slots);
    expect(twins.map((i) => i.refSlots)).toEqual([slots, slots]);
    // A name no other row shows: its own ref, no group.
    const other = r.items.find((i) => i.party.name === 'Madeup Other')!;
    expect([other.externalRef, other.refSlots]).toEqual([REF('dm-list', 'Madeup Other'), undefined]);
    // E4 still: no thread search and no outcome row for a name another row shows.
    expect(r.follow.map((p) => p.thread?.sender)).toEqual(['Madeup Other']);
    expect((r.outcomeRows ?? []).map((o) => o.itemRef)).toEqual([REF('dm-list', 'Madeup Other')]);
    // The list load's mark names no ref for a twin at the top (the edge may re-pair it).
    expect(r.mayMarkRead![0]!.itemRef).toBeUndefined();
  });

  it('GUARD: the slot refs do not depend on the preview: a new message changes no ref', () => {
    const a = list([{ name: NAME, preview: 'First person writes here' }, { name: NAME, preview: 'Second person writes here' }]);
    const b = list([{ name: NAME, preview: 'A brand new message from the first' }, { name: NAME, preview: 'Second person writes here' }]);
    expect(b.items.map((i) => i.externalRef)).toEqual(a.items.map((i) => i.externalRef));
    expect(a.items.map((i) => i.externalRef)).toEqual(slots);
  });

  it('a "You:" row and a row the other person ended, of one name, are in different families: each keeps its family\'s own ref, no group', () => {
    const r = list([{ name: NAME, preview: 'You: thanks' }, { name: NAME, preview: 'Did you get my note?' }]);
    expect(r.items.map((i) => [i.externalRef, i.refSlots])).toEqual([[REF('dm-list-self', NAME), undefined], [REF('dm-list', NAME), undefined]]);
  });

  it('three of one name: three distinct slots, in list order; two "You:" rows of one name are a group of their own family', () => {
    const r = list([{ name: NAME, preview: 'one' }, { name: NAME, preview: 'two' }, { name: NAME, preview: 'three' }]);
    expect(r.items.map((i) => i.externalRef)).toEqual([...slots, REF('dm-list-slot', NAME, '2')]);
    const selfTwins = list([{ name: NAME, preview: 'You: one' }, { name: NAME, preview: 'You: two' }]);
    expect(selfTwins.items.map((i) => i.externalRef)).toEqual([REF('dm-list-self', NAME), REF('dm-list-self-slot', NAME, '1')]);
  });
});

describe('12/11 fix round: what the edge needs to bound "You:" cards and to label same-name cards', () => {
  const NAME = 'Madeup Seen';

  it('GUARD: a "You:" row lists every ref its conversation may be stored under (both families, the name and its slots); no other row does', () => {
    const r = list([{ name: NAME, preview: 'You: thanks' }, { name: 'Madeup Other', preview: 'Hello there' }, { name: 'Madeup Unread', preview: 'You: hm', unread: true }]);
    const [mine, other, unread] = r.items as [typeof r.items[0], typeof r.items[0], typeof r.items[0]];
    expect(mine.seenUnder).toEqual(expect.arrayContaining([REF('dm-list', NAME), REF('dm-list-self', NAME), REF('dm-list-slot', NAME, '1'), REF('dm-list-self-slot', NAME, '8')]));
    expect(mine.seenUnder).toHaveLength(2 + 2 * SEEN_SLOTS);
    expect(other.seenUnder).toBeUndefined();
    expect(unread.seenUnder).toBeUndefined();
    // With its own thread link: both families' refs of that thread.
    expect(list([{ name: NAME, preview: 'You: thanks', thread: 'madeup-thread-2' }]).items[0]!.seenUnder).toEqual(['dm:madeup-thread-2', 'dm-self:madeup-thread-2']);
  });

  it('GUARD: a row whose name another row shows carries the page field same-name yes (a word, nothing else); a unique name or a thread link, none', () => {
    const r = list([{ name: NAME, preview: 'First' }, { name: NAME, preview: 'You: second' }, { name: 'Madeup Other', preview: 'Third' }, { name: NAME, preview: 'Linked', thread: 'madeup-thread-3' }]);
    expect(r.items.map((i) => [i.party.name, i.fields?.['same-name']])).toEqual([[NAME, 'yes'], [NAME, 'yes'], ['Madeup Other', undefined], [NAME, undefined]]);
    expect(Object.keys(r.items[0]!.fields!).sort()).toEqual(['last-speaker', 'same-name', 'unread']);
  });
});
