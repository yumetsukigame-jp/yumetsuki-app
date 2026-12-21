# Independent quest slots

The callable APIs accept an optional numeric integer `slotId` (1–3); omission
means slot 1, including `grantQuest`. `getQuest` and `joinQuest` return
`allowedSlots`, `slotId`, `sharedFragments`, `fragmentVersion`, and compact
`slots` alongside the chosen `player`. `actQuest` additionally returns
`replay`. The player's fragments are local; reward/claim status is overlaid
from the account. Receipt replay returns the latest shared aggregate.

X matching counts rows, retaining duplicate rows, with at most three slots.
Non-X runs authorize one slot. Initial authorization and configuration version
are frozen. Existing participants retain the original non-X qualification;
only current X matching is reevaluated. Reduced authorization retains every
play and contribution but blocks operations on unauthorized slots. `getQuest`
keeps those slots readable, returning a reason for an unauthorized selection.

`players/{uid}` is the account aggregate plus a legacy slot-one state mirror.
`plays/{1|2|3}` is authoritative for local state. Every mutation reads the
account and all three plays before writing, serializing cross-slot changes.
The aggregate is the sum of valid play contributions; stage four clears only
the arriving play. Play action and event receipts are slot-scoped, with old
slot-one fingerprints and rescue receipts recognized.

Public progress and turn rows use opaque play IDs and slot-labelled names.
`listQuestProgress({kind:"fragments"})` instead returns one sanitized row per
account, with an opaque cursor and shared total; `slotId` selects the own
progress row. Private `settlementPlays` contains the UID/slot mapping. Firestore
rules deny all client access to quest data; these private mappings never
appear in public ranking rows.

Settlement first prepares 25 accounts per transaction, including unmigrated
legacy slot-one states, before selecting play-level minimum quotas. Selection
pages contain at most 100 plays. Results/rewards process 25 accounts per page,
under the 500-write limit even with three plays and account rewards. Existing
account results cursors and score-selection cursors are retained: a private
`selectionId` maintains legacy UID ordering independently of opaque play IDs.
Archived runs are never
re-finalized or migrated by reads. Rewards and shipping remain unique per
run/account, with zero new point debits. Legacy five-fragment reservations
remain reservations, not ranked rewards, and cannot reserve twice per account.

## Exact client contract

```ts
type QuestSlotId = 1 | 2 | 3;
type QuestSlotSummary = {
  slotId: QuestSlotId;
  tileId: string;
  used: number;
  normalGranted: number;
  psaFragments: number; // This play's valid contribution, not the shared total.
  result: QuestResult | null;
};
type SlotView = {
  player: QuestPlayer | null;
  allowedSlots: number; // 0–3, current authorization.
  slotId: QuestSlotId;
  sharedFragments: number;
  fragmentVersion: number;
  slots: QuestSlotSummary[]; // Includes preserved, currently unauthorized plays.
};
```

- `getQuest({runId?, archive?, slotId?})` returns `SlotView` plus the existing
  `run`, `reason`, `forecast`, `dueDice`, `serverNow`. Without `archive:true`,
  the current pointer selects the run; a supplied different run ID is rejected.
  Archives require `runId` and an archived run. Empty/inaccessible runs return
  null run/player and empty slot data. Forecast and due dice use the chosen play.
- `joinQuest({runId, slotId?})` returns `SlotView`. Rejoining adds missing
  authorized slots without resetting existing plays or account rewards.
- `actQuest({runId, requestId, version, action, slotId?})` returns `SlotView`
  plus `replay`. Version belongs to the chosen play. The action fingerprint is
  `[slotId, action, version]`; identical request IDs may independently exist
  in different slots, but an existing receipt cannot change its action/version.
- `grantQuest({runId, uid, grantId, kind, count, reason, slotId?})` targets one
  play and returns `{granted}`. Omission targets slot 1, never all slots.
- `claimQuestEventRescue({runId, source, eventId, slotId?})` also targets one
  play and returns `{granted}`. Event receipts include the slot.
- `adminReleaseQuestDice` retains its existing API. Its global cumulative
  schedule is independently received by every authorized play.
- `listQuestProgress({runId, archive?, turn?, cursor?, slotId?, kind?})`
  defaults to progress; `kind:"fragments"` ranks accounts instead. Its response
  remains `{items, own, stages, nextCursor}`. Progress/turn rows use opaque
  `publicPlayId`, optional `slotId`, and slot-labelled names. Fragment rows use
  the stable account `publicId`, `sharedFragments`, and that total as `score`;
  `own` is the account row. Cursors are opaque public IDs, never UIDs. Ranks
  count strictly higher scores, so tied rows share a rank.

`QuestPlayer.publicId` remains the account's stable public ID; the optional
`publicPlayId` distinguishes plays, with slot 1 retaining the old public ID.
Only account `presentReward` and `psaTicketIssued` are overlaid onto the chosen
play for display. Shipping claims update the account/receipt, not each play.

## Persistence and operational policy

- The root account stores `schemaVersion:2`, current `allowedSlots`, frozen
  `initialAllowedSlots`/`eligibilityVersion`, aggregate `sharedFragments` and
  compatibility `psaFragments`, `fragmentVersion`, reward/claim state, and a
  legacy mirror of slot-one fields. Never treat root `psaFragments` as slot-one
  progress after migration. New joins freeze authorization at join; old accounts
  without snapshot metadata freeze it at their first migration.
- Each play stores its full independent state/version, local fragments and
  collected tiles, normal/bulk/rescue grant counters, pending choice and result.
  New slots start fresh, with no copied progress, dice, collection or rewards.
- A mutation reads the account and all three plays before any writes. It
  applies the chosen play's before/after fragment delta to the shared aggregate.
  `fragmentVersion` increments when the aggregate changes. Replay reads current
  plays/account rather than returning a saved receipt's stale shared count.
- Current X row matching governs operations; initial non-X participation
  conditions do not get rechecked against a different day's nibuichi outcome
  or changed subscription. Reduced authorization blocks actions/admin grants/
  event rescue for unauthorized slots, but does not delete progress, change
  contributions, or cancel earned settlement participation.
- Every preserved play receives a result and counts toward progress quotas and
  play-level summary totals, even if it is currently unauthorized. Positive
  valid contributions from any remaining play keep the account eligible for
  fragment ranking/reward. If all three reach stage four, shared fragments are
  zero and the account receives no fragment-ranked reward; its play results
  still finalize normally.
- A published `getQuest` can lazily prepare only the requesting account, with
  at most three plays/11 writes. Settling and archived reads do not persist
  migration or add plays. The test fixture verifies legacy archive reads leave
  the entire store unchanged.
- Old action receipts remain at their original root path and are recognized
  only for slot 1 with the old `[action, version]` fingerprint. Unconfirmed old
  requests execute against migrated slot one's retained version/pending choice.
  Old admin grant fingerprints and event rescue IDs are likewise recognized
  for slot 1 only. Original normal grant counters prevent schedule regranting.
- Old five-fragment reservations are not converted to ranking. Another play
  cannot reserve while a valid reservation already exists. A loss invalidates
  only that play's reservation; another surviving reservation qualifies the
  account once. Existing ticket flags and reward receipts prevent reissuance.

Settlement closes operations first, then prepares all accounts in 25-account
pages before any new play selection. Mixed legacy/multiplay runs therefore
cannot omit unmigrated accounts. Counts/upper/lower selection use private flat
play records; fragment selection uses account roots. Selection pages are capped
at 100. Private `selectionId` is UID for slot 1 and UID plus a slot suffix for
other plays; it retains old settling selection tie/cursor ordering while public
rows remain opaque. Saved account results cursors remain unchanged. Result/
reward pages process 25 accounts, finalize all their plays, and issue at most
one reward per run/UID. The transaction fixture checks read-before-write and
the 500-write ceiling on every transaction.

`summary.total`, `groups`, `completed`, `completedGroups`, and `stages` are
play-level. New `accounts` and `plays` distinguish units. For resumed legacy
result pages, the old single-play summary total seeds both counts; already
finalized accounts are not recounted. Archived finalization is a no-op.
Recursive deletion removes play/action/settlement descendants and retains an
idempotent deletion receipt outside the run.

## Acceptance coverage

The supplied JSON contains **20 IDs**, not 21. All backend IDs have focused
coverage in `functions/test/quest-present-admin.test.cjs`. Below, test titles
are abbreviated to their unique leading phrase.

| Acceptance ID | Focused test(s) |
| --- | --- |
| `eligibility-row-count` | slot authorization counts matching rows |
| `repeat-handle-in-one-row` | slot authorization counts matching rows |
| `duplicate-rows-are-entitlements` | slot authorization counts matching rows |
| `independent-progress` | one-slot repeated pickup; bulk schedules; old pending action executes |
| `same-tile-different-slots` | same tile yields once per slot |
| `same-tile-repeat` | one-slot repeated pickup; same tile yields once per slot |
| `partial-stage4-loss` | stage four invalidates only arriving contribution |
| `loss-retry` | stage four invalidates only arriving contribution |
| `all-slots-stage4` | stage four invalidates only arriving contribution |
| `concurrent-pickups` | same tile yields once per slot |
| `concurrent-loss-and-pickup` | stage four invalidates only arriving contribution |
| `stale-replay` | same tile yields once per slot; old pending action executes |
| `cross-slot-request` | same tile yields once per slot (same ID independently accepted, changed fingerprint rejected) |
| `restore-pending-choice` | bulk schedules; old pending action executes |
| `legacy-migration` | legacy migration preserves progress; old pending action executes |
| `one-reward-per-account` | progress and minimum quotas; over 100 mixed migrated accounts |
| `slot1-stage4-other-slots-valid` | progress and minimum quotas; legacy five-fragment reservations |
| `unauthorized-slot` | slot authorization; qualification reduction preserves contributions |
| `mobile-identity` | Client/browser-only: intentionally left to parent validation |
| `finalize-retry` | over 100 mixed migrated accounts; old settled/archived results; old paginated fragment selection |

Additional regression coverage:

- **121 mixed accounts / 151 plays / 101 rewards:** mixed migration before
  selection, ten play-level upper quota results, concurrent finalizers/retries,
  unique reward UID/path and exactly one right per selected account.
- **Independent rescue:** old slot-one event receipt blocks only slot 1;
  slots 2 and 3 each claim once; consuming slot-two rescue leaves slot three
  unchanged; old admin grant fingerprints replay without another grant.
- **Old cursors:** over-100 score selection preserves legacy UID tie order
  despite reversed opaque IDs; over-100 fragment selection resumes 100 saved
  winners and adds exactly one; saved results cursor skips finalized accounts.
- **Continuity/deletion:** old saved action receipts replay without moving;
  old unresolved branch requests execute/replay on migrated slot 1; recursive
  deletion removes descendants and safely replays.

Remaining validation scope is real Firestore/emulator concurrency/index
execution and mobile/keyboard/browser identity. Backend validation uses an
isolated serialized transactional fixture with simulated callback retries,
not production data or business calls.
