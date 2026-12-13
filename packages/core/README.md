# @bantuo/core

The shared core of Bantuo, used by the edge (the Claude Code plugin), the hosted ledger
and the offline verifier. It has no I/O, so all three can run the same code. That is
what lets the verifier recheck what the ledger did.

## What it holds

| Module | What it does |
| --- | --- |
| `canonical` | Canonical JSON (RFC 8785). Refuses anything it cannot represent exactly (NaN, `undefined`, lone surrogates, class instances), so two different values can never hash the same |
| `chain` | The per-person hash chain: `hash = SHA-256(prev_hash ‖ canonical(event))`, starting from a genesis derived from the person id. `verifyChain` returns the first broken `seq` and why. Since 12/4 it also fails an event dated before the event before it (`time-goes-back`; `timeGoesBack`, `EVENT_TIME_SLACK_MS` = 0: every rule that compares two event times rests on the times never going back). That holds from the log's first `epoch.opened` on (second round of 12/4): the rules that need it are the sampler's, and a log from before the sampler was not written in time order, so before the first epoch a back-step of up to 5 seconds (`OLD_LOG_BACK_STEP_MAX_MS`) is COUNTED, not failed (`backSteps`, `largestBackStepMicros` on a passing result); a larger one fails there too. The ledger's own append refuses a back-step always. **What a pass proves:** the log is internally consistent. **What it does not prove:** that nothing was removed or rewritten. The hashes need no secret, so a party able to recompute them (the ledger is) can drop, change or cut off events and hash the rest again. That stays so until a head hash is held outside the ledger: head receipts, which the verifier's check 7 reads from the edge's receipts file (it was not built when this line was first written; corrected 2026-12-08). A cut export binds less: see the verifier's README, "A cut export" |
| `events` | The closed event vocabulary, version 2 (version 1 and ONE added name, `epoch.abandoned`, written by the ledger: an epoch ends without its seed, reason `operator-stop` or `seed-lost`; `vocabularyVersionOf(types)` gives the lowest version that holds a log, 1 unless it has that event, and an export states that number; `VOCABULARY_VERSIONS`, `EVENT_TYPES_SINCE`). `item.observed` gained the optional `manifestListed` (only ever `true`: the ledger says the item's manifest is on its accepted list) and, with the adapting recommendation, the optional `patternFields` (`{ mutuals: 'yes' | 'no' }`: the page fact an invite's pattern key is made from; written only while the ledger's adaptation is on; never content, never shown). Version 1: every event type, who may write it (seat, person or ledger), and whether it carries content. Types whose milestone has not come are reserved and refused. T4 P5 gave payloads to four reserved names (`outcome.observed`, written by a seat; `check.drawn`, `epoch.opened`, `epoch.closed`, written by the ledger) and added no name, so the version is still 1. It also added optional fields to two payloads (`verdict.issued`: `patternKey`, `evidenceAction`, `shownAction`, `shapedBy`, written together; `card.opened`: `ask`) and the verdict value `silent`. A new field is never written as `null`, `false` or a default: it is left out, so every earlier event validates and hashes as it did. A verifier built before P5 refuses an event with a new field or the `silent` value, by name |
| `payload-lint` | Proves that no event payload can hold free text. Payloads hold ids, enums, numbers, booleans, hashes and timestamps; content (quoted spans, reasons, drafts) is stored apart, encrypted, and can be deleted without breaking the chain |
| `wire` | The schemas for what crosses from the edge: item digests, rulings, holds, verdicts, with their caps (a quoted span is at most 280 characters, a reason 140, a draft 2,000, 100 items or holds a post). Every object is strict: an unknown field is an error. An item digest may carry the optional `patternFields` (`PatternFields`: a strict object with the one optional key `mutuals`, `yes` or `no`; a digest without it is the digest it was): the facts a pattern key is made from, kept apart from `fields` because they are not evidence and are never shown. Also the pack manifest (a pack's kinds, their actions and each action's class: `private`, `under-name` or `never`), its hash, and the decision types it allows. Since T3 a kind may also declare its answer set (each answer naming the action it means, if any) and its due period, together; `kindQueueSpec` reads them, or falls back to one answer per action plus `need-more`, due in 7 days. Since T4 P4 (manifest 0.3.0) a kind may also declare, together, its card shape (`card`: `draft` or `recommendation`) and its `marks` (`{ mark, label, action? }`, at most 8: what a person can mark as done; a mark may name one of the kind's actions, and its label is one line of plain display text of at most 40 characters: letters, digits, spaces and basic punctuation only, no word that mixes Latin, Cyrillic or Greek (`mixedScriptWord`), not one of the card page's own button texts (`RESERVED_MARK_LABELS`), and not the label of another mark of its kind, compared NFKC and case-folded (`foldLabel`). A label that contradicts its action cannot be told by a rule: the plane shows cards only under manifests on its accepted list); `kindCardSpec` reads them and returns null for a kind that declares none. Both are optional, so a manifest without them parses and hashes exactly as before, and its cards stay blind. An item digest may carry an `excerpt` (at most 280 characters, cut by code at the edge) for the blind card. A manifest may declare `deepLinkHosts`, the exact hosts its deep links may use (`deepLinkHostsOf`; earlier manifests get the channel's default). `cutCodePoints` (`text`) cuts a string to a UTF-16 cap without splitting a surrogate pair. `findWholeToken`, `standsWholeToken` and `standsAsQuote` (`token-match`) are the one rule for whether a token, or a quoted stretch, stands whole in a text: not inside a longer word or number (a space or an apostrophe between two digits joins them, and a word of magnitude or `am`/`pm` after a number makes it another), an address only when it is delimited by white space with nothing between but brackets, quote marks and sentence punctuation, a link's path in its own case, a long identifier exactly; the edge's fact check and the plane's card both call it. Since T4 a ruling may carry, beside its `draft`: `contextNote` (`{ stands, wants }`: where the conversation stands and what the other person wants; one line each, 600 characters together; no control or format character, lone surrogate, private-use or unassigned code point or invisible filler, single spaces as the only white space, at most 4 combining marks on a base character; `cleanContextNote` makes model text fit and takes anything a model returns, and a note it would change is refused, so stored text is canonical) and `draftMarks` (at most 40 marks `{ start, end, source }`, offsets into the draft in UTF-16 units, in order and not overlapping; `source` is `{ kind: 'span', text }`, a quoted span of at most 280 characters, or `{ kind: 'none' }` for a claim with no source: the draft is kept and the claim is marked; a span may also carry `by: 'self' | 'other'`, whose words the quote is, as the edge found it: the person's own message, or the other person's message or the item's text; optional, and a mark without it is valid and stored exactly as before). A mark's source is **quoted by the drafter, checked at the edge**: it has no offsets, and neither the ledger nor the verifier can check it (the ledger never has the body), so a card may call it "quoted by the drafter", never "verified"; its text is one line under the note's character rule (`cleanMarkSourceText`). A `draft` keeps its lines (`\n`), tabs, ZWJ, ZWNJ and variation selectors and may hold no other invisible character: no other C0 or C1 control (`\r` included), no bidi control or other format character, nothing from the Unicode tag block, no lone surrogate, U+FEFF, line or paragraph separator, or invisible filler; and since the review of T4 P4 no other default-ignorable code point (the combining grapheme joiner, the Khmer inherent vowels, U+2065, U+FFF0 to U+FFF8, the unassigned default-ignorable ranges; the Mongolian free variation selectors are kept), no private-use code point, no noncharacter and no U+FFFC (`DRAFT_FORBIDDEN`), and at most 4 combining marks on one base character, a variation selector counting as one (`DRAFT_COMBINING_MARKS`). `cleanDraft` makes `\r\n` a `\n`, removes the rest and cuts the marks past the fourth; clean the draft before computing its marks. Where a joiner or a selector sits is not core's rule: the plane's card hides a misplaced one. `checkDraftMarks`, `checkContextNote` and `unsourcedClaims` are the pure checks; a ruling refused by them names one of `DRAFT_CHECK_CODES` (for example `MARKS_WITHOUT_DRAFT`, `MARK_OVERLAP`, `DRAFT_FORBIDDEN_CHARACTER`, `MARK_SOURCE_FORBIDDEN_CHARACTER`, `MARK_SOURCES_TOO_LONG` (the marks' quoted sources are over 1,200 characters together, `CAPS.markSourceChars`), `CONTEXT_NOTE_WHITE_SPACE`, `DRAFT_COMBINING_MARKS`, `DRAFT_WITHOUT_RULING` for a draft on a `null` answer). The `ruling.recorded` event records only `hasContextNote` and the count `unsourcedMarks`, both optional and left out when there is nothing to record, so earlier events and exports are unchanged; the event refuses what the wire refuses (`unsourcedMarks` only with `hasDraft: true`, neither field on a `null` answer). A payload refused for a key the vocabulary does not know names the key in its error (keys only, never a value) |
| `act` | An act a person approves with one passkey touch: `{type, ids, person, nonce, expiresAt}` and its hash. The plane uses the hash as the WebAuthn challenge, so one touch approves one named act |
| `span-check` | `checkSpan(body, span)`: a quoted span must be exactly the body's text at its offsets (UTF-16 code units) and at most 280 characters, else `SPAN_NOT_IN_BODY` or `SPAN_TOO_LONG`. Shared by the edge and the verifier |
| `ids`, `idempotency` | Ids (a ruling id is derived from what was ruled, so it cannot be chosen; since 12/4 an item id is derived too, `itemIdOf(personId, firstObservationKey)`: SHA-256 of the canonical JSON of `["bantuo/item/v1", personId, key]`, its first 16 bytes written as a version-8 UUID. The ruling id is made from the item id and feeds the draw, so a freely chosen item id was a number the ledger could try again. The limit, plainly: item ids are still chosen by the ledger, so which items are drawn is not yet bound. The key is the ledger's own, an HMAC the verifier cannot recompute, and a ledger can try keys. Binding it needs a commitment from the edge, which is not built) and the idempotency keys, spelled once. Since T4 P5 an outcome is keyed `outcome:<rulingId>:<outcome>:<basis>` (one of each per ruling; the earlier `outcome:<itemId>:<kind>` was never written), a draw `draw:<rulingId>`, an epoch `epoch-open:<n>` and `epoch-close:<n>` |
| `outcome` | T4 P5, pure functions. `replyDistance(draft, sent)` returns `{ draftClass, distancePct }` and nothing else: no text, no token, no length. Both texts are normalised here (`replyTokens`: NFKC; line ends to `\n`; curly quotes straight, every dash `-`; lower case; then tokens: each Han, Hiragana or Katakana character, elsewhere a run of letters and digits with an inner apostrophe). `distancePct` is the token edit distance over the longer length, as a whole per cent; 0 is `as-written`, 1 to 50 `edited`, 51 to 100 `rewritten`; 0 only when the token sequences are equal; both empty: null. Cost: O(n × m) time, O(m) memory, each side cut to 2,000 tokens, so at most 4 million cells whatever the input. Texts that are equal up to the cap while either goes on past it are not known to be equal: the distance is then 1 (`edited`), never 0. **The tokeniser's limits:** a symbol or an emoji is not a token, so a reply that differs from its draft only by an emoji, a currency sign or punctuation is `as-written`; a script written without spaces other than Han, Hiragana and Katakana (Thai, Lao, Khmer, Burmese) is one token per unbroken run, so one changed word there changes a whole run. **What the distance can reveal:** the ledger has the draft, so for a very short draft the integer narrows the edit (a 2-token draft gives 0, 50 or 100 unless the reply is longer: it says how many tokens changed and bounds the reply's length in tokens); it names no token and no position, and the scale is not coarsened for short drafts. An outcome's `observedAt` is whole seconds, on the wire and in the log (`toWholeSecond` is what the edge calls; a fraction is refused, not dropped). `outcomeRefusal(outcome, context)` gives the refusal code of one posted outcome (`OUTCOME_NOT_IN_MANIFEST`, `OUTCOME_BEFORE_RULING`, `OUTCOME_IN_FUTURE`, `OUTCOME_BEFORE_DUE`, `RULING_VOIDED`, `DRAFT_CLASS_NOT_ALLOWED`, `CLASS_DISTANCE_MISMATCH`) or null; the ledger's door and the verifier call the same function. `silentResult(rulingAction, observed)` scores a silent check against the ruling's own action: `match`, `mismatch`, or `open` (nothing confirmed, or nothing that can be scored). `isConfirming(observation)`: an observation is confirmed only on a confirming basis (`thread`, `connections`, `followers`). Changed 12/3 after review: that holds for `no-reply` too. A `no-reply` read from the messaging `list` is recorded and never scores (the row cannot tell silence from "the person answered and the sender repeated their last message"); only a `no-reply` with basis `thread` scores. `canScore` follows: a `no-reply` declared for the list alone makes its actions unscorable. `isConfirming`: a `thread`, `connections` or `followers` read, or a `no-reply`; a reply seen only in the messaging list is recorded and never scores |
| `sampler` | T4 P5, pure functions; the seed and every time are arguments. `drawU(seed, rulingId)`: the first 6 bytes, big-endian, of `HMAC-SHA256(seed bytes, "bantuo/draw/v1\n" + rulingId)`, an integer below 2^48. `isDrawn(u, silentPerMille)`: `u × 1000 < silentPerMille × 2^48`, in integers. A rate is at most `PER_MILLE_MAX`, 200 in a thousand: the event, the fold and `isDrawn` refuse more. `seedHash(seed, personId, epoch)`: SHA-256 of `"bantuo/seed/v1\n" + personId + "\n" + epoch + "\n"` followed by the seed's 32 bytes, what `epoch.opened` commits to; the same seed under another person or epoch has another hash. `eligible(input)`: whether a ruling may be drawn at all; never when planted, held, IN VIEW (`inView`, reason `in-view`: the item has an open, deferred or parked card, or an earlier ruling on the same observation; `rulingInView(itemCards, earlierRulings)` in `folds` decides it), under an UNLISTED manifest (`listed` must be exactly `true`, reason `unlisted`), under the kill switch (since vocabulary 6 read from the log: the ruling's fold row says `killSwitch`), not a would-be settle, failing an edge check, posted more than 24 hours after its item observation, or when no outcome of the kind can SCORE its action (`canScore`: the outcome lists the action and has a confirming basis, or is `no-reply`; an action only a list read could show is unscorable). Every guard must be exactly `false` to pass: `undefined` is not eligible, with the reason named. `epochWeekStart(at)`: Monday 00:00 UTC. **Since 12/4 (the second look):** `epochMayCloseAt(openedAt, at)`: an epoch closes only in a later Monday-week than it opened in; `epochOverdueAt(openedAt)`: the second Monday after it opened, from which an epoch that is still open is overdue (the verifier's `EPOCH_OVERDUE`); `EPOCHS_MAX` (1,000): the most epochs a log may hold, which the schema refuses past. `epoch.opened` carries TWO hashes: `seedHash` (this epoch's) and `nextSeedHash` (the next epoch's, over a seed the ledger makes and seals when it opens this one), and the fold requires an epoch that follows a CLOSED epoch to open with the hash that epoch committed to, so the hash of a week's seed stands in the log one epoch before the week's rulings do (`epoch.opened` changed in place, under the same vocabulary version: no live log holds one). That is a statement about the order of the log and no more: the ledger makes every seed and writes every event, so without a head hash held outside it nothing proves a seed is older than the rulings it decides. Epoch 1 commits to itself: rulings the ledger knew before epoch 1 opened and wrote after it can be steered, so epoch 1's checks are left out of every rate (`epochTaint`, in `folds/measures`). After an ABANDONED epoch the next may open with the committed hash or a new one (second round of 12/4: a ledger that lost the committed seed could otherwise never sample again); the verifier reports every abandonment, and a new chain, as PARTIAL. Who can steer a draw: the edge cannot compute one (no seed) though it chooses part of what a ruling id is made from; the ledger holds the seed and can compute every draw of the open epoch, so the draw is checkable afterwards, not blind to the ledger |
| `adapt` | T4 P5, pure functions. `patternKey(kind, evidenceAction, features)`: `ignore-n0-m1` for an invite (the action, note, mutuals), the action alone for a follower, null for anything else. `itemPatternKey(itemRow, evidenceAction)` makes it from an item's own row (`personWritten`, `patternFields.mutuals`) for the ledger and the verifier alike; an invite with no `mutuals` fact has no key. `patternCases(state, markActions)`: the decided cases the folds hold (the scored outcome decides; with none, the person's mark on the ruling's own card, never a one-tap card's). `gone` (an invite that left the list and is not in connections: its sender may have withdrawn it) decides nothing by itself: it counts as the person's ignore only when their own mark or a one-tap answer confirms it, and is otherwise not decided. `patternCasesAt(events, beforeSeq)`: the cases as a verdict saw them, from the fold of the events before it; a verifier must use this and not filter the final state, because a case decided by a mark and later by an outcome keeps only the later decision. `patternWindow`: a key's 8 most recent decided cases before a ruling on one channel and kind, with a case answered "an exception" or "a slip" (`label-wrong`) left out. `patternState`: `choices` once 5 of the 8 are contrary to the evidence, `evidence` again at 3 or fewer, unchanged at 4; it is recomputed from the cases, so no state is stored. `adapt(input)` returns `{ shownAction, shapedBy }` and takes no ruling: it returns the evidence for any kind but `invite` and `follower`, with no key, and unless every guard (held, instruction, trigger, do-not-engage, validation failed, escalated) is exactly `false`. On a tie between actions the most recent contrary case wins. Changed 12/3 after the review of the ledger's adapting recommendation: `patternCases` gives ONE case per item and observation (the latest ruling of it whose verdict carries a key; an earlier ruling contributes nothing under any key), NO case on an item that was ever held (its hold row exists, open or released), and a mark that contradicts a `gone` observed for the item decides nothing (`GONE_CONTRADICTS`: `accept`; where the `gone` names its own actions the mark must be one of them); a case is item-local (the cases of a state cut down to some items' rows are those items' cases), and `PatternCase` carries `itemId` and `observation`. `AdaptInput.keyedRulings` (required): how many earlier verdicts carry the key's text; above `PATTERN_KEYED_MAX` (5,000) the key no longer adapts. `ADAPT_PROMOTES` (the founder, 12/3, option B): which actions may be shown first, per kind: an invite's `ignore`, a follower's `skip`, the non-engaging action only (`mayPromote`); `adapt(input, promotes?)` returns `choices` only for a habit toward such an action and the evidence otherwise, with the case still in its window, so check 10 fails a verdict that says `choices` toward `accept`. `patternHabit(input)`: the habit itself (`{ action, count, window }`, or null under any guard, the cap, another kind, no key, or a state of `evidence`). `habitNote(input, promotes?)`: the habit when its action may NOT be promoted, for a card's factual line ("accepted 6 of the last 8"); never a recommendation and in no event. `patternFeatureWords(kind, patternKey)`: a key's features in words (`a note` / `no note`, `a mutual connection` / `no mutual connection`; none for a follower), so a page never parses a key |
| `folds` | Pure reducers that rebuild the state (seats, decision types, items, rulings, verdicts, holds, cards, checks; since T4 P5 outcomes, silent checks and epochs) from the events. **Since 12/4 (the second look):** (1) an event written by a seat folds only when the log created that seat, it is not revoked, it has not expired at the event's time, and it holds the scope the event needs (`SEAT_EVENT_SCOPE`; `seatProblem(state, event)` says which of the four is wrong); `touchedKeys(payload, actor)` and `viewOf` name the seat's row by the event's actor, so a caller that folds a seat's event without its actor gets a refusal. (2) The order of a log is a rule too, `eventOrderProblem(prev, event)`: no event is dated before the one before it, and the event right after an `epoch.closed` is the `epoch.opened` of the next epoch. A reducer sees one event at a time and cannot check that; `foldAll` does, and so do the ledger's append and the verifier. (3) Epochs: an opening after a closed epoch must carry the seed hash that epoch committed to (`EpochRow.nextSeedHash`), and a close must fall in a later Monday-week than the opening. **Second round of 12/4:** rule (1) and the time half of rule (2) hold from the log's first `epoch.opened` on (the reducer reads epoch 1's row, `FIRST_EPOCH_KEY`, which `touchedKeys` names for every seat event). Before it an honest log from before the sampler can hold a seat's event written just after the seat was revoked, or two events a few milliseconds out of order; the verifier counts them and says so. An outcome for a check of an abandoned epoch never scores (the check is left out at the abandonment and stays so). The card and check reducers enforce the queue's rules themselves: an answer only on an open, unheld card, once per ruling, with an outcome the fold recomputes (only a would-be settle is scored); a miss only after a re-read that did not say "agent right, label wrong"; done only after the blind answer and, on a mismatch, the re-read; Later never past the due date, a second Later parks; expiry only at the due date, with an unanswered check dropped, never counted. Since T4 P4 the reducers read the verdict's `showsRuling` (`rulingIsShown`): a ruling shown on its card takes no blind answer, its card is marked done without one (the mark is `card.acted`'s `action`, its action `answerAction`), and its expiry drops no check; a held verdict can never show its ruling. No payload and no fold row gained a field: the vocabulary is still version 1, and every earlier log folds as it did. **T4 P5.** `outcomes` (by ruling id): the first and latest observation, `scored` (the first confirmed SCORABLE one that may count, which every count reads; for a silent ruling it is set exactly when the check is a match or a mismatch and is the observation the check was scored on), the class and distance, how many, and which `outcome:basis` pairs were seen. `silentChecks` (by ruling id): a ruling the sampler drew, its epoch and due date, `result` (`open`, `match`, `mismatch`, or `left-out`, with `leftOut` saying why: `held` after the draw, `voided`, or `late-outcome`), its one-tap card and pick. An outcome is recorded and never scores when: its event's time is at or past the check's 30-day "not observed" point (the ruling is revealed then); its ruling is voided (the reply was written with the successor in view and may be posted for it too); it is a `no-reply` after a `replied` seen in the list (the check stays open for a thread read); or it matches no action. The outcome reducer also refuses an `observedAt` more than 5 minutes after the event's own time (`OUTCOME_IN_FUTURE`) and, for a silent ruling, one not after the time it was recorded (`OUTCOME_BEFORE_RULING`). `epochs` (by number): the seed's hash, the rate, the draws, and the seed once closed; an ABANDONED epoch (`epoch.abandoned`) is not open, never has a seed, and carries `abandoned` (the reason) and `abandonedSeq`. Abandoning leaves out EVERY check drawn in the epoch (`leftOut: 'epoch-abandoned'`, a scored one included, and its outcome row's `scored` becomes null), no ruling is drawn in it afterwards, it never closes, and the next epoch may open. That event touches rows its payload does not name: `viewOf(state, event)` (exported; `foldAll` and the verifier use it) and `abandonedCheckIds` name them. `silentCheckHidden(state, check, now)` (`folds/measures`) says whether a check is still hidden from the person: open inside its 30 days, or a mismatch with no one-tap card yet. `SilentStatus` gains `left-out-abandoned` and `SilentMeasures` `leftOutAbandoned`. The reducers hold these rules themselves: an outcome is refused unless its ruling is already in the fold at a lower `seq` with its verdict issued (`OUTCOME_BEFORE_RULING`; I4), is on that ruling's item, is written by the seat it names, carries no content, has the key of its ruling, outcome and basis, and is the first of that pair; a voided ruling takes only a reply read on its thread; a silent check takes `no-reply` only at or after its due date. A ruling is silent exactly when it was drawn: a `silent` verdict needs a draw, a drawn ruling takes no other verdict, and a silent verdict never shows its ruling. A draw comes before the verdict, in an open epoch whose rate is not 0, for a ruling recorded after that epoch opened, and never for an escalated, `null` or voided ruling or a held item. A silent ruling is on no card before its outcome, except a held card, the one-tap card its mismatch opened, or a card of an item held after the draw (that check is left out). A silent check is scored once, on the first confirmed outcome. A `no-reply` read from the list is not confirmed (12/3); one read on the thread is, also after a reply seen in the list. The one-tap card (`card.opened` with `ask`) opens only for a silent mismatch, once; its answer is a `check.reread` on the open card with one of three picks (`one-off` is not offered); the card is done only after it; unanswered at expiry, the check is dropped. T3's `check.answered` and `miss.confirmed` do not apply to a silent check. An epoch closes only with the seed its opening committed to for that person and epoch; no seed hash and no seed is used by two epochs; epochs are numbered from 1 with no gap and one is open at a time. A verdict's pattern fields are accepted only for an invite or follower ruling, with `evidenceAction` the ruling's own action, a `patternKey` that starts with it, and `shapedBy` saying truthfully which action is shown; `choices` only on a shown card of a would-be settle. A log written before P5 folds to the rows it always did and to nothing in the three new folds (`PRE_P5_FOLD_NAMES`, `P5_FOLD_NAMES`) |
| `folds/measures` | **Since 12/4:** a silent check counts as a match or a miss only when its epoch has CLOSED (`epochCounts`: closed with its seed revealed, so its draws can be redone); until then it is in ONE number, `silent.waitingForEpoch`, in no per-action row, no draft measure and no rate. **Third round of 12/4:** and only when its epoch is VOUCHED FOR. `epochTaint(state, epoch)` says why an epoch is not: `first-epoch` (nothing before it committed its seed), `abandoned`, `after-abandonment` (the epoch before it was abandoned, so its seed is the first of a chain again), `rate-changed` (it opened at another rate than the epoch before it; that epoch only). An epoch is clean exactly when the epoch before it closed normally, had committed this epoch's seed hash, and had the same rate. A check of an epoch that is not vouched for is in ONE number, `silent.leftOutEpoch`, for good, and in no match, miss, per-action row, draft measure or rate. It is read from the epochs fold alone, so the ledger's page and the verifier agree; `MeasuresInput.leftOutEpochKinds` lets the verifier leave out further epochs for one kind (`epochKindKey`). What it costs an honest operator is a week or two of checks (the first week, the week of a changed rate, the week after a reseed), never a kind's rate. **Abandoned epochs are the exception to "left out":** every check DRAWN in an abandoned epoch counts as a MISS in the rate, for good, whatever its outcome was (`rateCounts(silent)`: matches, and misses plus `leftOutAbandoned`; the one place a rate's two numbers are made, used by the ledger's page and the verifier). It is its own number, in no `matches`, `misses`, per-action row or draft measure. Left out of the rate instead, an abandoned bad week would print a flattering rate from the other weeks. And `noiseFloorOf` returns null when any run of the group is dated after `now`: a reading that cannot see one of the runs is no reading of the lowest. T4 P5: the counts, as pure functions of the folds, the time and the marks' actions (`markActionsOf(events)`: the card fold keeps a mark's id, not its action). `measures(state, { now, markActions })` returns, per channel, kind and tuple: `silent` (open, not observed after 30 days, left out as held, as voided and as late, each its own count, awaiting an answer, unanswered, "agent right", matches and misses, the same by the ruling's action, and the blind draft classes with the median distance) and `shown` (approvals: proposals same or different, drafts by class with "lightly edited" as 1 to 20, marks, marked but not observed, marks that differ from what was seen). **Only silently ruled items enter a check count**: the silent block reads the `silentChecks` fold and nothing else; what a person did on a card that showed the proposal is counted in `shown` and never added to it. `silentStatus` says where one check stands; an unanswered or expired one-tap card is left out and is never a miss, and an open check never counts against anyone. `markAgainstOutcome` compares a mark with the outcome; both are kept and nothing is asked. `checkRate(counts, noiseFloor)` returns a rate only with a noise floor over at least 20 items and at least 20 scored checks; otherwise the reason and no number. **Changed 12/5 after the second look (D1):** a rate it returns carries the counts both figures are made of and its `standing` against the floor, `above-floor` only past a margin that grows as the sample shrinks (`floorMarginPoints`), `not-distinguishable` inside it, `below-floor` always; the rule "more than 5 points from the floor on either side" is gone (see "The rate against the floor" below). It fails closed: counts that are not non-negative safe integers, or a floor whose percentage is not exactly its own counts' (`agreeAB` of `items`), give "too few checks" or "no noise floor", never a rate |

## Changed 12/5 after the second look (batch F6: scoring and adaptation)

Findings O2 to O8, A1 to A7, S2, S4 and G1 to G5 of the second review of 12/4, and decisions
D2, D3 and D4 that followed it. Everything here is off by default on the ledger, and no live
log holds a P5 event. Each rule has a test that was seen to fail with the rule removed.

### Two numbers for every rate, from the same counts (D2, G4)

`rateCounts(silent)` gives `{ matches, misses, drawn, unscored }` and `checkRate` takes it:

- **The rate** is `matches` of the scored checks (`matches + misses`).
- **The lower bound** is `matches` of `drawn`: every check the sampler drew in a week that
  counts, whatever became of it. Each drawn check that was left out (held, voided, seen too
  late), not observed in 30 days, unanswered on its quick check, or lost to timing counts as
  a miss. So does a difference still waiting for its answer, and one answered "a slip".
- **No headline rate** when more than a third of the drawn checks were never scored
  (`unscored × 3 > drawn`, `UNSCORED_ONE_IN`). Then `checkRate` returns `headline: false`
  and only the lower bound is printed, with the reason.
- **The limit, in fixed words** (`SELECTIVE_SILENCE_LIMIT`), printed on the page and in the
  verifier's report beside every rate: "an edge that reports only agreeing outcomes raises
  the first number, not the second".

A check that is still OPEN (drawn, nothing observed, inside its 30 days) is in neither number
yet: it is hidden from the person, and the ledger's page counts nothing that is hidden. It
enters the lower bound when it is revealed as "not observed".

Worked examples, against a floor of 16 of 20 (80.0%):

| Matched | Missed | Never scored | Rate | Lower bound | Headline |
| --- | --- | --- | --- | --- | --- |
| 20 | 0 | 0 | 20 of 20 (100.0%) | 20 of 20 (100.0%) | yes |
| 20 | 0 | 8 (voided before their outcome) | 20 of 20 (100.0%) | 20 of 28 (71.4%) | yes: 8 × 3 = 24 is not more than 28 |
| 20 | 0 | 10 | 20 of 20 (100.0%) | 20 of 30 (66.7%) | yes: exactly a third |
| 20 | 0 | 11 | not printed | 20 of 31 (64.5%) | no: 33 is more than 31 |
| 20 | 0 | 40 (an edge that reported only what agreed) | not printed | 20 of 60 (33.3%) | no |
| 18 | 2 | 4 | 18 of 20 (90.0%) | 18 of 24 (75.0%) | yes |
| 14 | 6 | 20 | not printed | 14 of 40 (35.0%) | no |

`rateLine` prints both, for the page's words and the verifier's report alike:

```
matched 20 of 20 (100.0%); agent against agent 14 of 20 (70.0%) over 1 run; above the floor (margin 19.4 points); lower bound 20 of 28 (71.4%) with every drawn check that was left out, voided, held, not observed, unanswered or lost to timing counted as a miss: not distinguishable from the agent's own noise at this sample size, 1.4 points above (margin 22.1 points); an edge that reports only agreeing outcomes raises the first number, not the second
no headline rate: 11 of 31 drawn checks were never scored (more than a third); agent against agent 14 of 20 (70.0%) over 1 run; lower bound 20 of 31 (64.5%) with every drawn check that was left out, voided, held, not observed, unanswered or lost to timing counted as a miss: not distinguishable from the agent's own noise at this sample size, 5.5 points below (margin 22.3 points); an edge that reports only agreeing outcomes raises the first number, not the second
```

### What was kept out of the sample on the ledger's own word counts as a miss (G1, G2, G5)

Two things rest on the ledger's word alone: the time it wrote on a ruling (a ruling dated
more than 24 hours after its item is never drawn) and the flag it wrote on an item (an item
that does not say its manifest is listed is never drawn). Before, the verifier's walk counted
them, and an epoch that lost too many draws was LEFT OUT of the rate, which let a bad week be
dropped after the fact with two late-dated rulings; and the ledger's page did not count them
at all. Now core counts them from the folds (`samplingLosses(state, manifests)`), so the page
and the verifier agree with nothing passed between them:

- The fold writes on each ruling row, from a log's first epoch on: `manifestHash` (the
  manifest the item named at the ruling), `epoch` (the epoch open then), `lost` (`late` or
  `unlisted`: only for a ruling that settles, with no failed edge check, on an item that is
  not held) and `unlisted`. An item row keeps `observedAt`, the ledger's time of its latest
  observation. A log from before the sampler folds to the rows it always did.
- **G2.** Every ruling the epoch's seed draws that carries `lost` is a miss in its kind's
  rate (`lostToTiming`), whether or not a threshold is passed. Staying at exactly a tenth no
  longer passes in full: 18 matches and 2 late rulings is 18 of 20, not 18 of 18.
- **G1 (as changed by S-1 after the review of F6).** A lost ruling is ONE miss and nothing
  else. For a day a week that lost more than a tenth of its would-be draws had EVERY drawn
  check counted as a miss. That rule read the number of rulings the seed would draw, and a
  page that hides open checks counts fewer of those than the verifier: with 34 matches, 3
  hidden checks and 4 late rulings the page said 0 of 38 and the verifier 34 of 38 (and the
  page's number moved with a hidden check). The forgery it was for stays closed without it:
  a bad week is never left out, so its real misses count, and each late ruling the seed
  draws is one more. The threshold (`EpochKindLoss.overThreshold`: more than a tenth, at
  least 2) only decides whether the verifier's check 3 is PARTIAL, from the full log.
- **S-2 (after the review of F6): a throwaway ruling.** A ruling on an observation that
  already has one is "in view" and never drawn, so an edge could post a throwaway ruling
  under a scratch tuple first and keep the real one out of the sample for free. The item row
  keeps the first ruling of its current observation (`firstRuling`: its time, its seat, and
  whether any ruling of the observation was drawn); a later ruling by the SAME seat, when
  none was drawn, is `lost: 'in-view'` (no time bound of its own: more than 24 hours after
  its item a ruling is `late`, and the first ruling is not before the item), and counts as a miss when the seed
  draws it. The cost: an honest edge that re-rules an observation under a new tuple inside a
  day pays a miss for each such ruling the seed draws. Any other second ruling is in view as
  before; the verifier's check 3 prints how many seed-drawn rulings were in view.
- **S2-2 (second review of F6): a manifest the reader does not accept.** `measures` takes
  `unacceptedManifests`; a settling ruling the seed draws, never drawn, under one of them is
  a miss whatever that manifest says can be scored (`LostRuling.reason: 'unaccepted'`). Only
  the verifier passes it (its list is its own), so on such a log the page and the verifier
  differ by exactly those misses; the plane's README says so and a test pins both numbers.
- **Known costs.** An honest re-ruling of the same observation by the same seat is charged
  and can never match (the edge as built does not do it). A throwaway ruling under another
  seat, written by a plane that cheats, is not caught until F7. A throwaway observation
  charges nothing (a growing thread looks the same); the verifier makes check 3 PARTIAL on
  the share of seed-drawn rulings that were in view.
- **S-3.** A drawn check of an ABANDONED epoch that had already been left out for another
  reason (voided, with its outcome) is a miss in the rate like the rest of that week
  (`abandonedOther`); it was in neither number.
- `manifests` tells a ruling that could have been drawn from one that never could (no outcome
  of its kind scores its action); without its manifest a ruling counts as one that could.
- **What it does not weigh, and so over-counts:** whether the item was already in view at
  the ruling (on an open card, or ruled before on the same observation). A ruling row cannot
  say it. A late-dated ruling on such an item counts as lost.
- `groupManifestOf` reads the ruling row's own `manifestHash`, so an item observed again
  under a new manifest changes no group's manifest, and no rate, before a ruling is made
  under it.

### A reply after a `no-reply` match (D3)

A silent check on a `skip` ruling that was scored a MATCH on a `no-reply` (by the due date
nobody had replied) is turned into a MISMATCH by a reply read on the thread inside the 30
days, exactly as the opposite case works. The check row gets `flipped: true`, is scored on
the reply, and gets a one-tap card like any mismatch. Not by a reply seen only in the list,
not at or past the 30-day point, not for a voided ruling or an item held since the draw, and
never twice.

### The door's margin and the ledger's clock (O6, O7)

`outcomeRefusal` holds two rules the ledger's door used to hold alone, so the verifier's
check 8 recomputes them. O6: an outcome is dated after the ruling's second, rounded up, plus
2 seconds (`OUTCOME_AFTER_RULING_MS`, `outcomeFloor`), and never before the ruling's draw
(`OutcomeContext.drawnAt`). O7: a `no-reply` needs BOTH clocks at or past its due time: the
edge's `observedAt` and the ledger's `now`. The edge's clock may run up to 5 minutes ahead,
and on that clock alone a `no-reply` could be posted before it was due. The fold refuses a
silent check's `no-reply` whose event is written before the due time.

### The adaptation window (D4, A1, A3, A5, S2)

`patternWindow`, `patternState`, `patternHabit` and `adapt` read a key's cases through
`caseInEvidence(case, now)` and one rule more, at `now`, the time of the verdict being
written (`AdaptInput.now`, required: no time, no window):

- **A1.** A case whose own card was shown adapted (`shapedBy: 'choices'`) is in the window
  only when the person decided AGAINST the action shown first. A case that followed an
  adapted card is no new evidence of a choice. As first built it counted as one more
  contrary case, so an adapted pattern confirmed itself for ever.
- **A3, one per sender bucket (A-3, A-8 after the review of F6).** A window holds at most ONE
  case per sender BUCKET: the latest. The bucket is `item.observed.patternFields.sender`:
  one byte (2 hex characters), the first byte of the edge's HMAC-SHA-256, under its store
  key, of the label `adapt-sender/v1` and the other party's key. For a day this field was the
  edge's full keyed hash of the party: a stable per-person id in a payload, against the
  standing rule that party keys are content (`wire.ts`; the exception that remains is
  recorded in DESIGN-RULES section 1a, accepted by the founder on 12/5). What a bucket
  is: one per party KEY (the profile handle when the page gave one, else the display name),
  not per person: a sender who changes their name gets a new bucket; two senders share one
  about 1 time in 256 (among 8 senders some two do about 1 time in 10: one case fewer, which
  keeps the evidence, the safe side); a new store key puts everyone in new buckets. A case
  on an item that states no bucket is in no window.
- **A3, 90 days (A-5).** A case leaves every window 90 days after the ledger wrote the
  OBSERVATION ITS RULING WAS MADE ON (`RulingRow.observedAt`, copied from the item row when
  the ruling was recorded: the ledger's clock, not the edge's `receivedAt`). It was the
  item's LATEST observation, which a later change to the item moved forward.
- **A-6, no flapping.** A LAPSE is a moment at which a case turned 90 days old and the key's
  state went from `choices` to `evidence` by that alone. From the last lapse on, only cases
  NEWER than it count: the pattern adapts again only on 8 cases all newer than the lapse,
  never on a few new ones beside the old ones that are left. A function of the cases and
  `now` (`lapseFloor`), so the ledger and check 10 agree. `patternSince` (and
  `PatternHabit.since`) is the time of the observation behind the case that turned the key
  to `choices`: the card says "It has been shown first since <day>".
- **A5.** One case per item and observation, as before, but it is the latest ruling that IS
  decided: a second ruling on an observation no longer erases a decided case.
- **S2, A4.** An observation with a silent check that is still open, or a mismatch with no
  one-tap card and no answer, gives no case: a hidden outcome must not move a shown-first
  action or a habit line.

Worked examples (evidence: accept; the person ignores):

| Cases | Shown first |
| --- | --- |
| 8 sender buckets, each ignored once | ignore (adapted) |
| ONE bucket, ignored 8 times: one case | accept (the evidence) |
| 7 buckets ignored, and an 8th bucket ignored 5 times: 8 cases | ignore |
| 4 buckets ignored, and one bucket ignored 20 times: 5 cases | accept |
| 8 buckets ignored, 91 days ago | accept |
| 8 buckets ignored, exactly 90 days ago | ignore |
| 8 ignored with no bucket stated | accept |
| 8 ignored, two of them sharing a bucket by chance (about 1 time in 10): 7 cases | accept (one case short: the safe side) |
| adapted, then 12 cards shown "ignore" first and ignored | ignore: none of the 12 is a case; the window is still the first 8 |
| the same, read 91 days after the first 8 | accept: the pattern lapsed |
| adapted, then 5 cards shown "ignore" first that the person ACCEPTS | accept: the last 8 hold 3 contrary cases |
| adapted on days 0 to 3, 4 agreeing cases on days 4 and 5; read on day 92 | accept: cases 0 to 3 are 90 days old, the rest give 4 of 8: a lapse |
| the same, then 5 new contrary cases on days 92 to 94, read on day 95 | accept: five cases newer than the lapse are not a window (the plain rule said ignore: 5 of the last 8) |
| the same with 8 new contrary cases, read on day 97 | ignore, "shown first since" day 95 |

**One sweep (A2-4).** `adapt` goes through a key's cases once in time order, keeping per
sender bucket its latest case, and at each moment a case turns 90 days old compares the
state before and after: at most 2 x 256 case visits per such moment, so the work is linear
in the key's history (`patternWork` counts it; a test holds 5,000 cases to the bound and
holds the sweep to the first build's answers on 300 seeded histories). As first built it
filtered and replayed every case at every such moment: 481 ms at the cap, under the
person's lock.

`ADAPT_RULE_VERSION` is 3: a habit stored under an earlier rule is not read, and the log's
`adapt.started` carries the version in force (`ruleVersion`), which check 10 requires to be
the one it recomputes under.

**For the verifier only: `WindowVariant`.** The facts a window is made from are the ledger's
own words (below). `adapt`, `patternState` and `patternWindow` take a variant that reads the
same cases under other facts: `keepRepeatSenders` (the one-per-sender rule not applied) and
`extraAgreeing` (more cases, each counted as one that agreed with the evidence). Check 10
asks of every adapted verdict whether it stands under both. The ledger never passes one.

### Vocabulary version 3: when adaptation is on

Two names were added, written by the ledger: `adapt.started` and `adapt.stopped`, payload
`{ n }`, the n-th switch of the log (odd starts, even stops; key `adapt-switch:<n>`). They
change no fold row. Without them a log could not tell "adaptation was turned off" from "keys
were left out to steer a window", so turning it off after it was on failed the verifier's
check 10 for good. `vocabularyVersionOf` says 3 only for a log that holds one of them.
`item.observed.patternFields` gained the optional `sender` (a hash) and its `mutuals` became
optional beside it (a follower has a sender and no mutual line); it is still never empty.

## Vocabulary version 4: receipts (12/5)

"The edge as witness": the parts of it that live in core. A ledger writes these events only
with its own switch on, and an edge sends the fields only with `witness.enabled` on and a
ledger that says it issues receipts; both are off by default. A log that holds none of this
validates, hashes, folds and counts exactly as it did. The verifier reads the edge's record
with `--receipts` and checks the log against it (its check 7, steps 7a to 7f).

**`receipt.issued`** (the ledger writes it; no content): the last event of one seat request.
Payload `{ seatId, post, nonce }` and nothing else: `post` is a UUID the seat makes per
request (key `receipt:<seatId>:<post>`, so a retry writes nothing), `nonce` is 32 random bytes
the ledger makes. **The receipt is the event's hash.** No sequence number, count or time is in
the payload or the key, and the nonce means a seat that holds the previous hash cannot
recompute this one, so a receipt does not say how many events the ledger wrote before it. A
receipt binds every event at or before it. It is not signed. The optional `unknownAfter` (a
receipt the seat presented that the log does not hold) is recorded and read by no rule yet.

**`log.restored`** (the ledger writes it; no content): payload `{ n }`, the n-th restore of
the log from a backup, from 1 (key `log-restored:<n>`). Its place in the chain is the cut.
The fold records where each stands (`restores`); no rule reads it yet.

`vocabularyVersionOf` says 4 only for a log that holds one of the two.

**Folds.** `receipts`, keyed by the receipt: `{ receipt, seatId, seq, epoch, lastSeq }`, where
`epoch` is the newest epoch that had opened when it was written (open or not; 0 for none).
`restores`, keyed by `n`: `{ n, seq, lastSeq }`. Both are in `FOLD_NAMES` (`WITNESS_FOLD_NAMES`);
like `replays`, a table is in an export only when it has a row.

**`itemIdOf2(personId, nonce)`** stands beside `itemIdOf`: SHA-256 over the canonical JSON of
`["bantuo/item/v2", personId, nonce]`, the first 16 bytes as a UUID. The nonce is 32 random
bytes the EDGE makes before it sends a new item, so the ledger does not choose the id.

**`item.observed`** gained two optional fields, each left out when it has nothing to say:
`nonce` (first observation only; the fold refuses one whose hash is not the item's id) and
`after` (the receipt the seat held when it sent the observation; the fold refuses one that
names no earlier receipt of that seat). The item row then carries `afterEpoch`: the epoch
that receipt stands in.

**Anchored.** `eligible` has one more required input, `anchored`, and `NEVER_SILENT` one more
reason, `unanchored` (tried after `late`, before `unlisted`). The rule (`seedAnchored`): a
ruling recorded in epoch E is anchored when the receipt its observation names stands at or
after the first event that holds the hash of E's seed. That event is `epoch.opened(E - 1)`
when its `nextSeedHash` is `epoch.opened(E).seedHash`, and `epoch.opened(E)` itself otherwise.
So the week may turn once between the receipt and the ruling, not twice; epoch 1, and an
epoch opened on a new seed after an abandonment, are anchored only by a receipt written
after their own opening. Then the seed was fixed before the ledger saw the item.

- **Before a log's first receipt nothing is unanchored**: `anchored` reads true and every
  row is what it was.
- **From the first receipt on**, the fold writes `unanchored: true` on the row of a ruling
  that is not anchored, refuses a `check.drawn` for it, and (when the ruling could have been
  drawn) marks it `lost: 'unanchored'`. Like a late one, it is **one miss** in the rate when
  the epoch's seed draws it: which receipt an item was sent after is the ledger's own word.
  The cost to an honest log: an item posted before the first receipt and ruled after it.
  Turn witnessing on before the sampler and there is none.
- **A different thing: a check DRAWN before the log's first receipt.** Its ruling was not
  unanchored (the log had no receipt then). Once the log has a receipt, such a check is in
  no match, miss or headline rate, for good (`drawnBeforeWitness`). It has its own count,
  `silent.drawnBeforeReceipt` (optional, present only above 0; not part of `leftOutEpoch`),
  and it **stays in the rate's lower bound as a miss** and counts as never scored
  (`rateCounts`). Otherwise a ledger could write its first receipt after a bad stretch and
  have every earlier miss dropped for nothing: 20 matched and 8 missed before the first
  receipt, then 20 matched after it, is a lower bound of 20 of 48 and no headline rate
  (28 of 48 never scored is more than a third).

The reasons a ruling the seed draws is counted as lost (`RulingRow.lost`, one miss each):
`late`, `unanchored`, `unlisted`, `in-view`.

**The verifier's pricing input (piece 5b): `MeasuresInput.witness`.** What the verifier's
check 7 found against the person's own receipts file, as counts for `measures` to price.
ONLY THE VERIFIER passes it, as with `unacceptedManifests`: the ledger's page never holds a
receipts file. Absent, or with nothing in it, `measures` returns key for key what it did.

| Field of `WitnessPricing` | What `measures` does with it |
| --- | --- |
| `extraMisses: { channel, kind, tupleHash, reason }[]` | Each is ONE miss and ONE drawn check of its kind and tuple, in its own count (`silent.witnessMisses`), never in `misses`. One whose `reason` is `draw-dodged` (a ruling the ledger recorded a week late) is also in `silent.dodgedMisses`, so a report can say it in its own words. `rateCounts` adds it to `misses` and to `drawn`, like `lostToTiming`. A kind and tuple the log holds no ruling of gets a group of its own |
| `unvouchedMatches: Set<rulingId>` | A check on one that would count as a MATCH is not a match (`silent.unvouchedMatches`). It is already drawn; `rateCounts` adds it to `unscored`, so it is a miss in the lower bound, in no headline rate, and weighs in the one-third rule. A miss stays a miss |
| `chargedElsewhere: Set<rulingId>` | The fold's own charge for such a ruling (`samplingLosses`) is skipped: the verifier charged it itself, so it counts once |
| `withheldDifferences: Set<rulingId>` | The edge sent an outcome that differs from the ruling's action and the ledger did not take it (the founder, 12/8, option B). A check on such a ruling that the log never scored (`result: 'open'`: open, not observed, or read as left out because its ruling is voided or its item held since the draw, both the ledger's own events) or scored a match is a MISS (`silent.withheldMisses`, part of `misses`). The verifier leaves a ruling out of the set when a void or a hold someone vouches for stands behind it. One left out at an outcome that did arrive or with its abandoned week, awaiting an answer, answered or already a miss is as it was |

| `extraUnscored: { channel, kind, tupleHash, reason }[]` (piece 5d) | Each is ONE drawn check that was never scored, of its kind and tuple (`silent.witnessUnscored`): a ruling the seed draws that was never drawn because of something no receipts file vouches for (a hold by a seat no file knows, before the ruling). `rateCounts` adds it to `drawn` and to `unscored`: a miss in the lower bound, in no headline figure |
| `lateDifferences: Set<rulingId>` (piece 5d) | A check on such a ruling that the log LEFT OUT AS LATE (`late-outcome`) is a MISS (`silent.lateOutcomeMisses`, part of `misses`): the edge first sent the differing outcome inside the 30 days by its own clock. Any other reading of the check is as it was |

An `extraMisses` entry whose `reason` begins `turn-` (piece 5d: recorded in a week the
ledger had left open past its Monday turn) is also in `silent.turnMisses`.

**Piece 5e adds no field and changes nothing in core.** The verifier's last part of piece 5
uses the input above as it is. What is new is WHICH events it folds before it calls
`measures`: with a receipts file, the log up to the newest receipt the file holds (what
stands after it, the tail, is in no count), read at that receipt's own time (`now`). It is
the same fold, the same `measures` and the same `witness` input: there is no second way of
counting. A match the verifier will not count (a ruling held across a week's turn into a
week whose seed draws it; an outcome recorded by a seat no file knows) goes in
`unvouchedMatches`, and a changed item held across a turn in `extraMisses` with the reason
`draw-dodged`, like the cases before them.

The counts are optional keys of `silent`, present only when the input counted
something. (`withheldDifferences` is a fourth field the design's table did not have: the
design's three could not turn one check into a miss without counting it as drawn twice.)

**For whoever folds one event at a time** (`viewOf` does all three): `receipt.issued` is in
`NEWEST_EPOCH_EVENTS`; for a `ruling.recorded` in a log that holds a receipt, load any one
receipt row and the row of the epoch before the newest (`WITNESS_EVENTS`); for a
`log.restored`, load the restore before it. An `item.observed` names its receipt itself
(`touchedKeys`).

**The wire** (added with the ledger that issues receipts). `Witness` is
`{ post, after, edgeAt }`: a UUID the seat makes per request and sends again on a retry, the
newest receipt it held when it sent (or null), and its clock (read for a ledger's request
log only, never written to the chain). It is an optional key, `witness`, on the five request
bodies that write under the person's lock: `ItemsPost`, `RulingsPost`, `HoldsPost`,
`OutcomesPost`, `ReplaysPost`. `ReceiptsPost` (`{ witness }`) is the hello: a request that
writes only its receipt. `ItemDigest` gained the optional `nonce` (32 random bytes the edge
made for the item) and `after` (the receipt the edge held when it first sent the item;
absent, the request's stands for it; an explicit `null` says "no receipt", the request's is
then NOT used, and a ruling on that observation is unanchored: the form for an item sent
again with hindsight). A pack registration and a replay preflight take no
lock and no witness.

**The keyed-hash marker** (`contentKeyed`; optional, only ever `true`, never `false`). On
`ItemDigest` it is the edge's word that `contentHash` is keyed under a key only the edge
holds; a ledger cannot check it and writes it on `item.observed` as it was said. The item's
fold row carries the latest observation's. A ruling's hash is keyed exactly when the hash of
the observation it rules is, so `ruling.recorded` has no marker. It is not a witness field:
`ItemDigestUnwitnessed` keeps it. It is a field under the standing rule, so the vocabulary
version does not move, and an event, row, entry or digest without it is byte for byte what it
was. Request bodies and payloads are strict: a ledger or a verifier built before the field
refuses a digest or an event that carries it, by name, so the ledger is updated first and an
edge sends the marker only to a ledger that says it takes it. The edge writes it for every
item it hashes under its content key (an HMAC-SHA-256 under a key derived from its store
key, with a subkey per item; the construction is in the edge's README); an item it first
read before it keyed its hashes goes without the marker until its content changes.
So that a verifier built before the field never gets as far as that event, a ledger exports a
log that holds the marker under an export format number of its own (4: format 3 in every key
and table), which that verifier refuses whole, in one line ("a newer export"). The format
number is chosen per log, by what the log holds: a log with no marker keeps the number it had.

Each of the five has an `Unwitnessed` twin (`ItemsPostUnwitnessed`, `ItemDigestUnwitnessed`,
and so on): the body as it was before these fields, made from the same schema with the
keys left out. A ledger that issues no receipts parses with those, so the new keys are
unknown keys to it and refused as any unknown key is. A test holds the two in step.

**`itemPatternFields(digest)`** is the one filter for an item's pattern facts: kept only
for a kind that may adapt (`ADAPT_KINDS`), `mutuals` only for an invite, `sender` only as a
bucket, and never an empty object. A ledger writes what it returns on `item.observed`; a
seat that keeps a digest of what it sent, and a verifier that recomputes it, call the same
function.

**Not done here:** the verifier's rules over receipts (its check 7 and its rule for an item
id made from a nonce are in `@bantuo/verify`), and any accounting of a restore
(`log.restored`): the verifier reports one as not yet accounted for.


### The receipts file (`receipts`): the edge's journal as the verifier takes it

*(GAP-193(e), 0.20.0)* A sixth row kind, `plan`: one read of the sweep plan, written by the edge whenever what the plan
says of the kill switch for its channel changes (`saw`: `running`, `stopped` or `unreadable`, `PLAN_READ_SAW`), with the
newest receipt it held when it read it (`lastReceipt`). No request and no answer; chained like every row. It places the read
in the ledger's log from the edge's side, so the verifier knows which stops a sweep saw and which writes were in flight. A
verifier before 0.20.0 refuses a file that holds one.

`ReceiptsFile` is the schema of what `bantuo-edge receipts export` writes and the verifier
reads with `--receipts`: one JSON document,
`{ format: "bantuo-receipts", version: 1, personId, seats, head, ackHead, rows }` (and
`exportedAt`, optional, since piece 6 of the edge as witness: when the file was written, by
the edge's own clock, in whole seconds. The edge writes it on every `receipts export`. It is
a key of the file and of no row, so it is under neither chain: the same journal exported
twice differs in this key alone. It is there because it is the only thing in the file that
moves while a ledger is silent, and the verifier measures the age of a cut export to it. It
is the person's own clock and unsigned, like the rest of the file. A file without it still
reads; a verifier older than 0.15.0 refuses a file WITH it, by its "update the verifier"
line, so the verifier (0.16.0 or later; 0.17.0 is the one to publish) is released before
the edge that writes it, and the ledger
hands out cut exports only after both; and
`retired: true` exactly when the last row is a `retired` row). Every object is strict.

**What a holder of the file learns.** No text of an item, no span, no name, no link, no
reference, no draft. But: the person and seat ids; a timeline of every request (route, time,
how many things it carried); per item its nonce, its ledger id, its content hash, its
manifest, when it was received, the receipt it was sent after and (piece 5b) its channel and
kind; per ruling its item,
decision type, answer and edge-check codes; per hold its item and reason; per outcome its
name, basis, time and, for a reply to a draft, the draft's class and distance.

**What stays guessable without a key** (K5, with F7 piece 7: the keyed content hash design,
section 7.3, which replaces the "unkeyed" warning that stood here). An item entry that says
`contentKeyed: true` holds a hash the edge made under a key that never leaves its machine. So
someone who holds this file or the ledger's export, and no key, no longer learns whether a
given text is the text of any item. They still learn:

- That an item arrived, its kind, and when it was received. A sender who knows when they sent
  can match an item by its time.
- How it was ruled: the decision type, the answer, the edge-check codes, whether a draft was
  made, and the outcome with its time.
- Counts: spans, trigger hits, requests per sweep, items per request.
- For invitations and followers: whether there were mutual connections, and the one-byte
  sender bucket, which links two items of one sender inside one person's log.
- From this file alone, by trying the few values that are not in the clear (the digest,
  below): the same kind, counts, mutual-connections fact and bucket.
- For an item first read before the keyed build and not changed since: everything, as
  before. Its entry has no marker (or it is a ruling entry with `observation: null`, which
  rules an item first sent before the journal began), and its hash is unkeyed: someone who
  can guess that message's text (its sender can) can confirm from the file that it arrived,
  when, and how it was ruled.

A ruling entry has no marker of its own: its `contentHash`, and the `rulingId` made from it,
are keyed exactly when the observation it rules is. The marker is the edge's word; nothing in
the file can check it. The same list, with what the keyed hash does not protect, is in the
edge's README ("What a holder of your log or your receipts file still learns"). The file is
to be kept as private as the edge's store. It is not encrypted because the person must be
able to hand it to a verifier.

Rows are in the journal's order (`n` from 1). Five kinds:

| `kind` | What it is |
| --- | --- |
| `post` | One request to a route that writes under the person's lock, or a hello (`WITNESS_ROUTES`). `dv` (the version of its digests, `DIGEST_VERSION`), `seatId` (the seat the edge believed it was), `route`, `post` (the request's own id), `sentAfter` (the receipt it named, or null), `sentAt`, `entries`; then `answer` (null until one came). `probe: true` marks a hello sent to ask whether the ledger holds `sentAfter` |
| `gap` | The person's own word that rows may be missing before it: the data folder was restored from a backup, or (`journalLost`, then it is the first row) the journal itself was lost. `at`, `lastReceipt` |
| `restore` | **The edge's own note, advisory.** The ledger said (in the answer numbered `seen`) that it took a receipt its log does not hold; `lost` is that receipt, `lastHeld` the newest the ledger still said it holds (or null), `lostReceipts` how many of the journal's it no longer said it holds. A reader never takes it as an excuse for a missing receipt: only the log's own `log.restored` excuses anything |
| `retired` | (Piece 5b; the founder, 12/6.) The person's own word (`bantuo-edge witness retire`) that this install sends nothing more. `at`, `lastReceipt` (the newest receipt the journal held). Always the LAST row: `receiptsChainBreak` gives `retired` for a file where it is not, where the file's `retired` and its last row disagree, or where the row names another receipt than the newest the rows hold (the highest `answer.order`). The row is inside the chain of `link`s and under `head`, like every row. The chains are unkeyed and unsigned: they show a file that was cut or damaged, not one written again by someone who holds it |
| `earlier-record` | (Piece 6.) The person's own word (`bantuo-edge witness earlier-record`) that this data folder was started on a sign-in that already had a record in another data folder: a reinstall, a new folder after a retire, the fresh folder after a copied one. `at`, `lastReceipt` (the newest receipt the journal held then, or null). It may stand anywhere, and it is inside the chain like every row. A reader may use it for ONE thing (the verifier does: one reading of a cut export). It is not the word that a journal was lost. A reader built before the row existed refuses a file that holds one |

An **answer** (`ReceiptsAnswer`): `n` (its place among the answers, in the order they came),
`at`, `status` (null when the edge closed the row itself: `code` is then `EDGE_NO_BODY`,
`EDGE_SEAT_CHANGED` or `EDGE_TIMED_OUT`; with the copy guard also `EDGE_NEVER_SENT`, a
request the guard stopped and `witness retire` closed, or `EDGE_RECORD_BEHIND`, a run's hello
closed at once when its opening check was told this data folder is behind: both never left,
and a verifier from 0.17.0 reads them so; an older one reads `EDGE_NEVER_SENT` as "may have
left", which is why the verifier is published first), `receipt`, `order`, `code`,
`seatId`, one `ack` per entry, and optionally `unknownAfter`, `restoredSince` and `replayed`
(the ledger's own words about the receipt: core's `WitnessAnswer`), `resent` and `lastSentAt` (the answer came
to the same bytes sent again by a later sweep), `personId` (a hello).

**`COPY_GUARD_ROUTE`** (`/v1/receipts/newest`, the copy guard): the edge's read-only question
whether its data folder is behind. It is no `WITNESS_ROUTES` route: it is never journaled,
and nothing of its answer is in the file. What it changes in a file is only what the edge
then does (a request stopped and left open, the two codes above, and the person's own gap
row), never a new row kind or a format version.

**`order`** is the receipt's place in the ledger's log as the edge knows it: a counter that
grows by one with each receipt known to stand after every one counted before (a first
answer, or the receipt of a request that named the newest). It is null for a receipt that
came back for a request sent again: that receipt stands somewhere after the row's
`sentAfter`, and no more is known. The newest receipt, the one the next request names, is
the one with the highest `order`. A reader checks each row by itself (its receipt stands
after its own `sentAfter`), not against the rows' order.

An **entry** is what the request said of one thing, fixed before it left:

- `item`: `digest`, `nonce`, `contentHash`, `manifestHash`, `receivedAt`, `after`, and
  (piece 5b; optional, so a file written before them still reads) `channel` and `kind`: both
  are inside the digest already, so the digest and `dv` are what they were; they are in the
  clear so a reader can place an item the ledger never recorded. For an entry matched with
  its event a reader compares them with the event's; for one with no event they are the
  edge's own word. The
  digest's `after` is the one the edge SENT; the ledger writes `after` on the event only when
  it names a receipt it gave the same seat. **The rule for a reader:** the matched event must
  be written by the row's seat; recompute the digest with the entry's `after`; then the
  event's `after` must equal the entry's, except that an event WITHOUT `after` is excused in
  two cases only: the entry's `after` is absent from the log and the row's receipt is its
  seat's first after a `log.restored` marker; or the entry's `after` is a receipt the log
  gave another seat. The edge as built produces neither on its own requests
  (it says hello first after a restore, and fixes `after` again after a new seat). An item
  entry may also say `contentKeyed: true` (see the keyed-hash marker above): it is inside the
  digest only when it is there, so an entry without it has the digest it always had and `dv`
  is still 1; the event's marker must equal the entry's, with no excuse.
  **`witnessItemEntry(digest, nonce, after)`** makes the whole entry (the clear fields and
  the digest) from the one digest object an edge sends, and is the only way the edge makes
  one: the marker is on the entry exactly when it is inside the digest. Because
  the manifest, the time and (piece 5b) the channel and kind are in the clear, what is left of
  the digest to guess is small (two flags, two small counts, the mutual-connections fact, a
  one-byte sender bucket): a holder of the file can find them by trying a few thousand hashes, at most a few
  hundred thousand.
- `ruling`: `digest` and `itemId`, `observation`, `rulingId`, `contentHash`, `tupleHash`,
  `decisionType`, `answer`, `edgeChecks`. The digest covers `rulingId` and the ruling's own
  facts, not the item, the observation, the content hash or the tuple hash: those are bound
  through `rulingId`. With `rulingId: null` (the edge did not know the observation) nothing
  binds them, and a reader compares those four clear fields with the event's itself.
- `outcome`: `digest` and its wire fields. `hold`: `digest`, `itemId`, `reason`. `replay`:
  `digest`, `runId`.

An **ack** is the ledger's word for an entry: `recorded`, `known`, `duplicate` (several map
to ONE `item.duplicate` event), `stale`, `refused` (with its code), `landed` (the request
reached the ledger and has a receipt, learned from `WITNESS_POST_REUSED`; what the ledger
said of the entry is not known), or `none`; for an item also the id and observation the
ledger answered. `adopted` (the answered id is not the one made from the entry's nonce) and
the header's `seats` are redundant: a reader recomputes both.

**The digests** (`witnessItemDigest`, `witnessRulingDigest`, `witnessOutcomeDigest`,
`witnessHoldDigest`, `witnessReplayDigest`; version `DIGEST_VERSION`, on each post row as
`dv`) are SHA-256 over the canonical JSON of fields the ledger writes in the event's CLEAR
payload, so a reader recomputes each from an export alone. An item's is over `channel, kind,
contentHash, receivedAt, firstOfKind, personWritten, triggerHitCount, spanCount,
manifestHash`, its pattern facts as `itemPatternFields` gives them (the one function the
ledger writes them with), the entry's `nonce`, and `after` when it is not null. The nonce is
the edge's on every observation; the event carries it on the first only, so a reader takes it
from the entry and checks the first observation's separately. Content (text, spans, the
sender check's result, a draft) is in no digest: it is not bound.

**The local chains.** `link` is SHA-256 of the previous row's `link` (64 zeros before the
first), a line feed, and the canonical JSON of the row without `link`, `answer` and
`ackLink` (`journalLink`, `journalSentPart`). One post id can have two receipts in the log,
under two seats (an open hello sent again after a new sign-in): a receipt is keyed by seat and
post id. The journal's `unknownAfter` and `restoredSince` can be checked against the log when
the receipt is in it: said by the journal and not borne out by the log is a failure; in the
log and missing from the journal's answer is partial at most. Answers are chained in the order they came:
`ackLink` is SHA-256 of the previous ANSWER's `ackLink` (64 zeros before the first), a line
feed, the row's `link`, a line feed, and the canonical JSON of `answer` (`journalAckLink`).
`head` and `ackHead` are the last of each. `receiptsChainBreak(file)` returns the first row
that does not follow, or null: it sees a changed, removed or reordered row, a changed answer,
an answer set back to null (the answers no longer count 1, 2, 3), and a file that ends before
its `head` or `ackHead`. The edge also keeps both heads and both counts beside its rows and
refuses a journal that does not come to them. The chains show a damaged file. They prove
nothing to anyone else: nothing in them is secret or signed.

## Vocabulary version 6: the kill switch (12/11, GAP-193(e))

`killswitch.on` and `killswitch.off` (`killswitch.ts`), reserved since version 1, get payloads: `{ scope, n }` and
`{ scope, n, actHash, assertionHash }`. `scope` is `person` (every channel) or one channel (`KILL_SWITCH_SCOPES`); `n`
counts that scope's switches from 1 with no gap, odd ones on, and the key is `idem.killSwitch(scope, n)`. Both are
PERSON events only (narrower than the design's D6, which let a seat raise it). The fold keeps one row per scope
(`killSwitches`, `KillSwitchRow`); a `ruling.recorded` while a switch covers its item's channel writes `killSwitch: true` on
its row (`killSwitchCovers`; `viewOf` loads every scope's row for it, `KILL_SWITCH_EVENTS`), and such a ruling is never
drawn (`check.drawn` refused) and takes only the verdict table's row 3 (`card`, reason `killswitch`, not shown) or `held`.
The reason `killswitch` is refused on any other ruling. A log that holds either event states vocabulary 6, so a verifier
that reads 1 to 5 refuses it whole in one line. `planKillSwitch(plan, channel)` is what the edge reads before anything
else: it sweeps only when the plan's `killSwitch` parses and says exactly `false` for the person and the channel.

## Vocabulary version 7: re-draft from a note (12/12, cutover gap C6)

`draft.redraft_requested` (person) and `draft.redrafted` (seat), reserved since version 1 in the Drafts group of unit 13,
get payloads (`redraft.ts`): `{ cardId, itemId, rulingId, version, request }` and the same with `result` (`drafted`, or a
closed code saying why no draft was made), `seatId` and, with a draft, `hasContextNote` and `unsourcedMarks`. The note
(the person's own words) and the new draft are CONTENT, encrypted, never in a payload. `request` counts a card's requests
from 1 and is the key (`idem.redraftRequested`, `idem.redrafted`); at most `REDRAFTS_PER_CARD_MAX` (3) per card. The card
fold keeps `redraft: { version, pending, requests }` on the card's row, only once a request was made: one open request at
a time, on the version the card shows, on an open, unheld, shown card of the ruling it names; the answer only to the open
request, with content exactly when a draft was made, and then the card's draft is one version on. A card updated to
another ruling drops it. `draft.redrafted` needs `rulings:write`. A log that holds either event states vocabulary 7, so a
verifier that reads 1 to 6 refuses it whole in one line. The witness gains a seventh locked write, `/v1/redrafts`, with a
`redraft` journal entry (`witnessRedraftDigest`: the payload's facts, never the draft).

The same version gives a payload to `draft.edited` (cutover gap C7, edit on the card; `edit.ts`), a PLANE event: the
person's edit saved on the card, compared with the draft version the card shows. `{ cardId, itemId, rulingId, version,
edit, source: 'card', draftClass, distancePct }`: the class and the distance are the outcome's own measure
(`replyDistance`) and must agree; the edited text is content, present exactly when the class is not `as-written`. The card
fold keeps `edit: { version, n, kept }`. Actors narrowed to the plane (an edit seen in the channel is not built). The edge
never receives the text: its outcome step keeps classing a sent reply against the draft the card showed.

## Test vectors

`test/vectors/chain-v1.json` holds a short chain with the canonical text and the hashes
of every event. Another implementation of the chain has to reproduce them exactly.
They are regenerated (`npm run vectors`) when the chain format changes, which comes with
a version bump, or when the events they are made from change (T2 added a hold and the
item's manifest hash; T3 added a card, the release of the hold, a blind answer, its
re-read, the confirmed miss, done, and a second hold under its own key; the format did
not change). T4 P5 did not regenerate them: the vectors are a log written before P5, and a
test pins that they, and the rows they fold to, are unchanged. Each regeneration is re-checked with
an independent implementation before it is checked in.

## Run

```bash
npm install
npm run check   # types
npm test        # unit tests, including the test vectors
npm run build   # dist/
```

Node 22.12 or later.

## Not in this version

Twenty-three event types have payloads so far: seats, decision types, items, rulings and
verdicts (the ledger, T1); `hold.raised` (the edge sweep, T2); from the queue (T3)
`hold.released` (a person only, with the hashes of the act and its passkey assertion),
the six card events, `check.answered` and `check.reread` (a person only) and
`miss.confirmed`; and from T4 P5 `outcome.observed`, `check.drawn`, `epoch.opened` and
`epoch.closed`. A hold is keyed `hold:<itemId>:<n>`, the item's nth hold; T2's
`hold:<itemId>` reads as the first. The rest of the basis validator and the other folds
(rules, precedents) arrive with the milestones that use them.

**`replay.run` (T4 P5, piece I; `src/replay.ts`; changed after its security review of 12/3).**
The baseline replay's report: a reserved name given its payload, so no name was added and the
vocabulary version did not move. Counts only: `runId`, `channel`, `kind` (`dm` only),
`manifestHash`, `tupleHash` (ONE hash: the edge posts the tuple itself and the ledger hashes
it; a tuple's parts are a model name and versions, which a payload may not hold), `items` (1
to 40), `agreeAB`, `agreePersonA`, `agreePersonB`, `personReplied`, `started`, `incomplete`,
`flagged`, `oneSided` (12/5, see below), `at` (whole seconds),
`seatId`. The schema refuses counts that do not add up (`replayArithmeticProblem`: no count
above `items`; the two runs no further apart on the person than the turns they disagreed
on; and since 12/5 the three rules below).

**Changed 12/5 after the second look (R3): a one-sided turn is a disagreement.** The payload
changed IN PLACE (no live log holds a `replay.run`). `items` is every turn run A ruled. A
turn run B then flagged, failed on or answered unusably is ONE-SIDED: it stays in `items`,
is not in `agreeAB`, and run B matched nobody on it (`oneSided` says how many). Before, such
a turn was dropped and replaced, and a run whose two runs parted on 10 of 36 turns was
posted as "26 of 26". The payload also says how many turns were `started` and how many were
dropped before they could count (`incomplete`: run A gave no usable answer; `flagged`: run
A's extractor flagged an instruction). `replayArithmeticProblem` holds three more rules:
`started` is exactly `items + incomplete + flagged` and at most 50 (`started`); `oneSided`
is at most `items - agreeAB` and `agreePersonB` at most `items - oneSided` (`one-sided`);
and **the quarter rule**: when `(incomplete + flagged + oneSided) * 4 > started` the run is
no measurement (`too-many-dropped`). The event schema, the ledger's door and the verifier
all call it. Worked examples:

| Started | Items | Agreed | Incomplete | Flagged | One-sided | Result |
| --- | --- | --- | --- | --- | --- | --- |
| 20 | 20 | 14 | 0 | 0 | 0 | accepted: 14 of 20 |
| 36 | 26 | 26 | 0 | 0 | 0 | refused, `started`: 36 is not 26 + 0 + 0 (the forgery of 12/4) |
| 36 | 36 | 26 | 0 | 0 | 10 | refused, `too-many-dropped`: 10 × 4 = 40 is more than 36 |
| 40 | 36 | 26 | 2 | 2 | 6 | accepted: 10 × 4 = 40 is not more than 40; the floor is 26 of 36 (72.2%) |
| 40 | 36 | 26 | 2 | 2 | 7 | refused, `too-many-dropped`: 11 × 4 = 44 |
| 28 | 20 | 14 | 0 | 8 | 0 | refused, `too-many-dropped`: flagged turns count too |
| 20 | 20 | 18 | 0 | 0 | 3 | refused, `one-sided`: only 2 turns were disagreements | The reducer refuses a run dated ahead of its event past 5 minutes or more than 30 days
before it, and a run inside 6 days of the last run of the same channel, kind and tuple, by
the events' own times (`REPLAY_TOO_SOON`).

The `replays` fold keeps, per channel, kind and tuple (`replayKey`), EVERY run that can still
be a floor (`ReplayRow.runs`, oldest first; a run RECORDED more than 90 days before a later
run's event is dropped; `count` is all of them), because the floor is not the newest run:

```ts
noiseFloorOf(
  state: Pick<FoldState, 'replays'> & Partial<Pick<FoldState, 'rulings' | 'items'>>,
  group: { channel: string; kind: string; tupleHash: string; manifestHash?: string },
  now: string,
): { items: number; agreeAB: number; agreementPct: number; at: string; recordedAt: string; source: 'edge-reported'; runs: number; runsUnderCurrentManifest: number; pooled: Array<{ recordedAt: string; items: number; agreeAB: number }> } | null
```

**Changed 12/5 after the second look (R2, R8) and after the review of F5 (pooled).** It
returns the agreement POOLED over ALL of the group's runs the ledger RECORDED in the 90 days
before `now`, **whatever manifest each ran under**: the sum of their agreed turns over the
sum of their turns (`agreeAB` of `items`, both sums; `agreementPct` is `100 × agreeAB /
items`). For one day it was the LOWEST of those runs. Once a margin exists that is the
flattering choice: the lowest of many honest runs lies well under the agent's true
self-agreement, and a low floor makes "above the floor" easy (with the rate's true value
equal to the floor's, 15 honest weekly runs printed "above the floor" more than half the
time). A pooled figure gets more exact with every run, and one low run moves it by its share
only. Before 12/5 only runs under the group's current manifest were weighed, and the current
manifest is whatever the edge's latest item names: one item and one ruling under a new
manifest retired a low floor (70% became 100%). Now a new manifest retires nothing; only
time (90 days) or a new tuple does. Separately, at least ONE of those runs must have been
made under the group's CURRENT manifest (`group.manifestHash`, or, when absent,
`groupManifestOf(state, group)`: the manifest of the item of the group's most recent
ruling). Otherwise there is no floor: `noiseFloorReading(state, group, now)` gives the same
floor or the reason (`no-run`, `expired`, `no-run-under-current-manifest`,
`now-before-a-run`, `unreadable`; `NO_FLOOR_WORDS` has the fixed words, "no floor under the
current manifest" among them), so a page can say which. **The 90 days are the ledger's time
(R8):** a run is pooled by `recordedAt`, the time of its event, not by `at`, the edge's own
clock, which an edge may set up to 30 days back. `recordedAt` and `at` are the NEWEST pooled
run's; `source` is the constant `NOISE_FLOOR_SOURCE` (the figure is the edge's own report);
`runs` is how many were pooled, `largestRun` the turns of the largest of them (what the
margin counts the floor as, below), `runsUnderCurrentManifest` how many of those ran under the
current manifest, and `pooled` lists each one (`recordedAt`, `items`, `agreeAB`), oldest
first, for the verifier to print. It never throws. It is what `checkRate` takes as its
second argument, for the ledger's page and the verifier alike.

**A run holds at least 20 turns** (`REPLAY_ITEMS_MIN`; review of F5). A smaller one is no
measurement: `replayArithmeticProblem` says `too-few-items`, so the ledger's door refuses
it, the event's schema refuses it, and the verifier's check 11 fails on it.

**The limit, until an edge-held receipt exists (F7): the edge chooses when to run and which
run to post.** An edge changed for the purpose can run as often as it likes on its own
machine and post only the run it prefers, once in 6 days. The ledger bounds the claim (one
run in 6 days, every run of 90 days pooled, at least 20 turns a run, the quarter rule); it
cannot see a run that was made and not posted, and it cannot tell a true count from an
invented one: a single posted run of "0 of 20" is a floor of 0%, and any rate is above it.

### The rate against the floor (D1, the founder, 12/5; as changed after the review of F5)

Every rate and every floor is printed WITH the counts it is made of, everywhere (the page,
its JSON, the verifier's report): `countPct(n, of)` gives "14 of 20 (70.0%)"; `pctText` says
"100.0" only when every one is counted and "0.0" only when none is (1,999 of 2,000 is
"99.9"). `rateLine(rate)` is THE sentence, and `rateSentence(counts, floor)` is the same
sentence made from counts alone (it runs `checkRate` itself): the verifier's report prints
the first and the ledger's page the second, so the two cannot drift.

```
matched 20 of 20 (100.0%); agent against agent 131 of 160 (81.9%) over 8 runs; above the floor (margin 16.3 points, counting the floor as one run of 20 turns)
matched 14 of 20 (70.0%); agent against agent 16 of 20 (80.0%) over 1 run; not distinguishable from the agent's own noise at this sample size, 10.0 points below (margin 22.9 points)
matched 8 of 20 (40.0%); agent against agent 16 of 20 (80.0%) over 1 run; below the floor (margin 25.5 points)
```

A rate that may be shown is described in one of three ways (`RateStanding`,
`RATE_STANDING_WORDS`), symmetric about the floor:

- **above the floor** only when it is above it by MORE than the margin;
- **not distinguishable from the agent's own noise at this sample size** when it is within
  the margin on EITHER side; the sentence then says which side the raw figure fell on
  ("10.0 points below", "2.5 points above", "level with the floor");
- **below the floor** only when it is below it by MORE than the margin.

The rate and both counts are printed in every case, with the margin, so a low rate is never
hidden. (For a day "below the floor" was said for any rate under the floor, by however
little. That is the same indistinguishable case stated as a fact: with no real difference it
was printed about half the time.)

The margin (`floorMarginPoints`), in points:

```
margin = max(5, 1.645 × 100 × sqrt( c(1 − c) × (1/n + 1/k) ))        c = (x + y′ + 1) / (n + k + 2)
```

with x of n the checks that matched, **k the turns of ONE run** (the largest run in the
pool; `NoiseFloor.largestRun`), and y′ the pooled proportion scaled to k: y′ = (agreed turns
/ pooled turns) × k, not rounded (it is a quantity in the formula, never printed). In plain
words: it is the usual test for whether two proportions differ, one-sided at about one in
twenty; the margin is 1.645 standard errors of the difference, computed as if the two shared
one true rate (`c`; the +1 and +2 keep it from collapsing to 0 when every check matched and
every turn agreed). So when there is no real difference, there is about a one-in-twenty
chance of calling noise "above the floor" and about a one-in-twenty chance of calling it
"below", at one comparison. It grows as either sample shrinks, and it is never under 5
points. The printed percentages stay x/n and y/k.

**Why the margin counts the floor as one run's worth of turns (second review of F5).** The
printed floor is pooled over every run of the 90 days. But the edge replays the newest
resolved turn of each conversation in every run, so 13 weekly runs of 26 turns are mostly
the SAME 26 turns measured 13 times, not 338 independent turns. A margin made from all 338
called noise "above" or "below" 10% to 17% of the time each on such a log (below). The
ledger cannot see which turns a run held, so the margin takes one run's worth: the honest
bound until the edge reports distinct turns (F7). When more than one run is pooled the
sentence says so: "(margin 16.3 points, counting the floor as one run of 20 turns)". Its
cost: more runs sharpen the printed figure and not the margin, so a real difference is
called less often (the last table below).

| Matched | Floor (agent against agent) | Margin | Printed as |
| --- | --- | --- | --- |
| 20 of 20 (100.0%) | 20 of 20 (100.0%) | 7.9 points | not distinguishable, level with the floor |
| 40 of 40 (100.0%) | 37 of 40 (92.5%) | 7.9 points | not distinguishable, 7.5 points above |
| 20 of 20 (100.0%) | 14 of 20 (70.0%) | 19.4 points | above the floor |
| 14 of 20 (70.0%) | 16 of 20 (80.0%) | 22.9 points | not distinguishable, 10.0 points below (for a day: "below the floor") |
| 18 of 20 (90.0%) | 16 of 20 (80.0%) | 19.4 points | not distinguishable, 10.0 points above |
| 19 of 20 (95.0%) | 14 of 20 (70.0%) | 20.4 points | above the floor |
| 16 of 20 (80.0%) | 14 of 20 (70.0%) | 22.9 points | not distinguishable, 10.0 points above (under the first rule: a rate "outside the noise") |
| 15 of 20 (75.0%) | 15 of 20 (75.0%) | 22.9 points | not distinguishable, level with the floor |
| 8 of 20 (40.0%) | 16 of 20 (80.0%) | 25.5 points | below the floor |
| 180 of 200 (90.0%) | 32 of 40 (80.0%), one run | 9.3 points | above the floor (the same 10 points as row 5, on larger samples) |
| 180 of 200 (90.0%) | 32 of 40 (80.0%), two runs of 20 | 12.2 points | not distinguishable, 10.0 points above (the same counts; the margin counts one run of 20) |
| 170 of 200 (85.0%) | 32 of 40 (80.0%), one run | 10.5 points | not distinguishable, 5.0 points above |
| 149 of 200 (74.5%) | 30 of 40 (75.0%), one run | 12.4 points | not distinguishable, 0.5 points below |
| 20 of 20 (100.0%) | 131 of 160 (81.9%) over 8 runs of 20 | 16.3 points | above the floor |
| 85 of 100 (85.0%) | 131 of 160 (81.9%) over 8 runs of 20 | 14.8 points | not distinguishable, 3.1 points above |
| 95 of 100 (95.0%) | 131 of 160 (81.9%) over 8 runs of 20 | 10.9 points | above the floor |
| 60 of 100 (60.0%) | 131 of 160 (81.9%) over 8 runs of 20 | 19.4 points | below the floor |

**What the rule does when there is nothing to find** (`test/t4-f5-margin.test.ts` holds
every figure; the true rate EQUALS the agent's true self-agreement throughout).

*Independent turns, exactly.* Nothing is sampled: every number of matching checks and every
number of agreeing turns is enumerated, each pair is put through `checkRate`, and the
probabilities are added.

| Grid | Rows | Worst "above" | Worst "below" | Bound held |
| --- | --- | --- | --- | --- |
| 70%, 85%, 90%; 20, 40, 100 checks; 1, 5, 15 runs of 20 turns | 27 | 6.08% | 5.22% | 7.0% each |
| the same with runs of 40 turns | 27 | 5.29% | 6.08% | 7.0% each |
| 5%, 10%, 90%, 95%; 200, 500, 1,000, 2,000 checks against one run of 20 or of 40 turns; 20 checks against one run of 40 | 36 | 7.46% | 7.46% | 7.5% each |

The worst of the third grid is 2,000 checks against one run of 20 turns at 95% (above) and
at 5% (below): a floor of 20 turns moves in steps of 5 points, and at a true 95% it reads
85% or lower 7.5% of the time. That is above "one in twenty", and it is what a 20-turn
floor can give.

*The same turns in every run, by seeded simulation* (4,000 trials a row, a fixed
generator). The model: 26 conversations, each run replays the same 26 turns; each turn is,
independently with probability 0.3, one the agent is unsure of (its two runs agree on a coin
flip, afresh in every run), the others always agree: a true self-agreement of 85%; the
checks are independent draws at 85%.

| Runs x turns | Checks | "Above" | "Below" | With every pooled turn counted (the margin of one review): above, below |
| --- | --- | --- | --- | --- |
| 5 x 26 | 100 | 2.45% | 1.25% | 9.75%, 11.55% |
| 5 x 26 | 400 | 1.80% | 0.70% | 12.43%, 14.80% |
| 5 x 26 | 1,000 | 1.63% | 0.40% | 14.35%, 15.08% |
| 13 x 26 | 100 | 1.95% | 0.75% | 11.43%, 15.35% |
| 13 x 26 | 400 | 1.45% | 0.35% | 16.40%, 16.58% |
| 13 x 26 | 1,000 | 1.15% | 0.18% | 16.15%, 15.55% |

The test holds 7.5% for each. Under this model the one-run margin is on the cautious side.

**And when there IS something** (exact, independent turns): a true 15-point edge at 100
checks is called "above the floor" 26.5% of the time against a floor of 50% from 20-turn
runs, 47.6% against 70%, 60.5% against 75%; 47.2% with fifteen runs instead of five; 64.0%
against 70% from one 40-turn run, and 70.8% from five. While the margin counted every pooled
turn these were 69.5% to 93.1%: that margin was too narrow whenever the runs replayed the
same turns. A longer run (the edge's `baseline.maxItems`, up to 40) is what buys power now.
The 20-turn figures above are the FIVE-run case (100 pooled turns, margin of one run of
20). With a single 20-turn run the margin is the same and the printed floor is coarser: the
same edge is called "above" 35.9% of the time against a floor of 50%, 48.1% against 70% and
55.5% against 75%. Both sets are pinned in `test/t4-f5-margin.test.ts`.

The run size the margin uses (`largestRun`) is the largest of exactly the runs in the pool:
the runs recorded in the 90 days, whatever their manifest. An expired 40-turn run beside
20-turn runs in the window gives 20; a 40-turn run under another manifest inside the window
gives 40 (it is pooled, so it is counted). Both are pinned in `test/t4-f5.test.ts`.

Its limits, plainly. "About one in twenty" is at ONE comparison: a person with four kinds,
read every week, will see a wrong "above" or "below" now and then. The exact grids treat the
floor's turns and the checks as independent draws at one true rate each; the simulation is
one dependence model, not every one. And none of it says whether the edge's counts are true:
a single posted run of "0 of 20" is a floor of 0%, and any rate is above it, until F7.

`ReplayReport` and `ReplaysPost` are the wire shape (strict; the report carries `tuple`, the
object a ruling carries, not a hash); `ReplayPreflight`, `ReplaysPreflightPost` and
`replayPreflightAnswer` are the question an edge asks before any model call and its answer
(`{ accepted, reason?, nextAllowedAt?, maxItems? }`); `replayRefusal` is the ledger's door:
the kind, the manifest, the tuple's extractor version against the manifest's
(`REPLAY_TUPLE_NOT_MANIFESTS`), the cap, the arithmetic, `items` against the items the ledger
knows (`REPLAY_ITEMS_OVER_KNOWN`), the time (`REPLAY_IN_FUTURE`, `REPLAY_TOO_OLD`), a ruling
of that kind under the tuple in the last 30 days (`REPLAY_TUPLE_NOT_RULED`), and the interval
(`REPLAY_TOO_SOON`).

What core does not check for outcomes, because the folds do not hold it: that a SHOWN
ruling's outcome has an `observedAt` after its ruling event's `at` (the ruling row has no
time, and adding one would change every earlier fold; for a silent ruling the fold does
check it, against the draw's time), that a shown ruling's `no-reply` is not before its
ruling's own due time, and that a class is sent only for a ruling with a draft. `outcomeRefusal`
checks all three when it is given those facts; the ledger's door has them, and the
verifier reads them from the events. The time an edge reports is the edge's own clock. The
24-hour rule bounds one thing: the time between the ledger receiving an item observation
and receiving its ruling. An edge changed to hold back the item as well, watch the
outcome, and then post the item, the ruling and the outcome in order is not caught by
core at all. **The due time of a `no-reply` is the ruling's own** (changed 12/3 after the review of the
ledger's outcomes endpoint): `noReplyDueOf(rulingAt, dueDays)`, the time of the
`ruling.recorded` event plus the kind's `dueDays` as the manifest declares them
(`kindNoReplyDays`: no default is read in; a kind that declares none takes no `no-reply`).
It is the same for every ruling, drawn or not, on a card or not, and it is never a card's
due date. `OutcomeContext.dueAt` is that value. `check.drawn.dueAt` must equal it: the fold
cannot check the equality (a ruling row has no time and no manifest is in the fold), so the
ledger writes it so and the verifier's check 8 recomputes it.

**A mismatch that can no longer be asked about is left out** (same review):
`oneTapBar(state, check, now)` says why an unanswered silent mismatch can get no answer:
`voided` (its ruling was voided), `held` (its item was held after it was scored, the hold
kept or released), `turn-passed` (no one-tap card `ONE_TAP_TURN_DAYS`, 37, days after the
draw). `silentStatus` then says `left-out-voided`, `left-out-held` or `unanswered`, never
"awaiting an answer", and `silentCheckHidden` is false. The reducers refuse a one-tap card
(`card.opened` with `ask`) and a one-tap answer (`check.reread`) for such a check. All of it
is a function of the log and the time: no event was added.

Also not core's: the rules of spec section 11, "What B, C and E must do that
core cannot".

## License

Apache License 2.0.
