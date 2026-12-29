import { randomUUID } from "node:crypto";
import { matchesXAccountRow } from "../common/normalize";
import { initialQuestState } from "./engine";
import { questFragmentsForfeited } from "./psa";
import { QuestInputError } from "./config";
import type { QuestPlayer, QuestRules, QuestSlotId, QuestSlotSummary } from "./types";

export type QuestAccount = QuestPlayer & {
  schemaVersion?: number; allowedSlots?: number; initialAllowedSlots?: number; eligibilityVersion?: number;
  sharedFragments?: number; fragmentVersion?: number;
};
export function questSlotId(raw: unknown): QuestSlotId {
  if (raw === undefined) return 1;
  if (typeof raw !== "number" || !Number.isInteger(raw) || raw < 1 || raw > 3) {
    throw new QuestInputError("枠番号は1〜3の整数で指定してください");
  }
  return raw as QuestSlotId;
}
export function matchingQuestSlots(rows: string[], handle: unknown, xRequired: boolean) {
  return xRequired ? Math.min(3, rows.filter(row => matchesXAccountRow(row, handle)).length) : 1;
}
export function validFragments(play: QuestPlayer, rules?: QuestRules) {
  return questFragmentsForfeited(play, rules) ? 0 : play.psaFragments ?? 0;
}
export function slotView(account: QuestAccount, plays: QuestPlayer[], slotId: QuestSlotId, allowedSlots: number, rules?: QuestRules) {
  const chosen = plays.find(play => play.slotId === slotId);
  const player = chosen ? { ...chosen, publicId: account.publicId,
    ...(account.presentReward ? { presentReward: account.presentReward } : {}),
    ...(account.psaTicketIssued !== undefined ? { psaTicketIssued: account.psaTicketIssued } : {}) } : null;
  const slots: QuestSlotSummary[] = plays.map(play => ({ slotId: play.slotId ?? 1, tileId: play.tileId,
    used: play.used, normalGranted: play.normalGranted, psaFragments: validFragments(play, rules), result: play.result }));
  return { player, allowedSlots, slotId, sharedFragments: account.sharedFragments ?? validFragments(account, rules),
    fragmentVersion: account.fragmentVersion ?? 0, slots };
}
// Read every slot first, then return a deferred writer so callers can finish their receipt/event reads.
export async function prepareQuestSlots(tx: FirebaseFirestore.Transaction, ref: FirebaseFirestore.DocumentReference,
  previous: QuestAccount, allowedSlots: number, version: number, rules?: QuestRules) {
  const snapshots = await Promise.all(([1, 2, 3] as const).map(slot => tx.get(ref.collection("plays").doc(String(slot)))));
  const plays: QuestPlayer[] = [];
  for (const slotId of [1, 2, 3] as const) {
    const snapshot = snapshots[slotId - 1];
    if (snapshot.exists) plays.push(snapshot.data() as QuestPlayer);
    else if (slotId === 1) {
      const { schemaVersion, allowedSlots: ignored, initialAllowedSlots, eligibilityVersion, sharedFragments,
        fragmentVersion, presentReward, ...legacy } = previous;
      void schemaVersion; void ignored; void initialAllowedSlots; void eligibilityVersion; void sharedFragments;
      void fragmentVersion; void presentReward;
      plays.push({ ...legacy, slotId, publicPlayId: previous.publicId, psaFragments: validFragments(previous, rules) });
    } else if (slotId <= allowedSlots) {
      plays.push({ ...initialQuestState(), slotId, publicId: previous.publicId, publicPlayId: randomUUID(),
        displayName: previous.displayName, normalGranted: 0, rescueGranted: 0, result: null,
        psaFragments: 0, eligibleAt: Date.now(), eligibility: previous.eligibility ?? [] });
    }
  }
  const account: QuestAccount = { ...previous, schemaVersion: 2, allowedSlots,
    initialAllowedSlots: previous.initialAllowedSlots ?? allowedSlots,
    eligibilityVersion: previous.eligibilityVersion ?? version,
    sharedFragments: plays.reduce((sum, play) => sum + validFragments(play, rules), 0),
    psaFragments: plays.reduce((sum, play) => sum + validFragments(play, rules), 0),
    fragmentVersion: previous.fragmentVersion ?? 0 };
  // Routine reads do not rewrite every play and ranking row. Mutating callers still
  // use write() unconditionally; display reads persist only migration/eligibility repairs.
  const needsWrite = plays.some(play => !snapshots[(play.slotId ?? 1) - 1].exists) ||
    (["schemaVersion", "allowedSlots", "initialAllowedSlots", "eligibilityVersion",
      "sharedFragments", "psaFragments", "fragmentVersion"] as const).some(key => previous[key] !== account[key]);
  const runRef = ref.parent.parent!;
  function write() {
    const first = plays.find(play => play.slotId === 1)!;
    const { psaFragments, psaReserved, presentReward, psaTicketIssued, ...mirror } = first;
    void psaFragments; void psaReserved; void presentReward; void psaTicketIssued;
    Object.assign(account, mirror);
    if (plays.some(play => play.psaReserved !== undefined)) {
      account.psaReserved = plays.some(play => play.psaReserved && !questFragmentsForfeited(play, rules));
    }
    tx.set(ref, account);
    for (const play of plays) {
      tx.set(ref.collection("plays").doc(String(play.slotId)), play);
      tx.set(runRef.collection("settlementPlays").doc(play.publicPlayId!), { ...play, uid: ref.id,
        selectionId: play.slotId === 1 ? ref.id : `${ref.id}~${play.slotId}` });
      tx.set(runRef.collection("progress").doc(play.publicPlayId!), {
        displayName: `${play.displayName} ${play.slotId}枠目`, slotId: play.slotId,
        tileId: play.tileId, level: play.level, used: play.used, score: play.score });
    }
    tx.set(runRef.collection("fragmentProgress").doc(account.publicId), {
      displayName: account.displayName, tileId: "s1-01", level: 1, used: 0,
      score: account.sharedFragments, sharedFragments: account.sharedFragments });
  }
  return { account, plays, write, needsWrite };
}
