import * as admin from "firebase-admin";
import * as functions from "firebase-functions/v1";
import { createHash, randomInt, randomUUID, timingSafeEqual } from "node:crypto";
import { FieldPath, FieldValue, getFirestore, Timestamp } from "firebase-admin/firestore";
import { getYesterdayJST6 } from "./common/date";
import { matchesXAccountRow } from "./common/normalize";
import { advanceQuest, initialQuestState, questBoard, questNextDiceRelease, questReleaseKeys, questResult, questTile, QuestRuleError } from "./quest/engine";
import { grantNanikaRightPlan } from "./nanikaGachaRights";
import { applyQuestPsa, questFragmentsForfeited } from "./quest/psa";
import { forecastQuest, simulateQuest } from "./quest/simulation";
import { questNormalReleased, questPublicDiceReceived } from "./quest/distribution";
import { questTurnLimit } from "./quest/dice";
import { questInteger, questObject, questText, validateQuestCategoryPrizes, validateQuestDistribution, validateQuestDraft, validateQuestThumbnail, QuestInputError } from "./quest/config";
import { questPresentReward, questRewardRanked } from "./quest/rewards";
import { QUEST_MENU_MODES, questMenuMode } from "./quest/menu";
import { matchingQuestSlots, prepareQuestSlots, questSlotId, slotView, validFragments } from "./quest/slots";
import type { QuestAccount } from "./quest/slots";
import type { QuestAction, QuestCategoryPrizes, QuestDraft, QuestPlayer, QuestProgress, QuestHopeEntry, QuestPublicRun, QuestSummary, QuestPresentReward } from "./quest/types";

if (!admin.apps.length) admin.initializeApp();
const db = getFirestore(), runs = db.collection("questRuns"), current = db.doc("questConfig/current");
const menuSettings = db.doc("questConfig/menu");
const deletions = db.doc("questConfig/deletions").collection("requests");
type Tx = FirebaseFirestore.Transaction;
type Snap = FirebaseFirestore.DocumentSnapshot;
type SettlementPhase = "counts" | "fragmentTotals" | "psa" | "upper" | "lower" | "results";
type ExtensionCandidate = QuestHopeEntry & { uid: string; progress: number };
function compareQuestStanding(a: { score: number; progress: number }, b: { score: number; progress: number }) {
  return a.score - b.score || a.progress - b.progress;
}
type Run = Omit<QuestDraft, "accessCode"> & {
  version: number; state: QuestPublicRun["state"]; codeHash: string;
  simulation?: unknown; simulatedVersion?: number; confirmations?: string;
  adminReleased?: number;
  distributionTransition?: QuestPublicRun["distributionTransition"];
  extraReleased?: number;
  psaReservedCount?: number;
  selection?: { phase: SettlementPhase; count: number; totals?: { upper: number; lower: number }; cursor?: { value: number; id: string } };
  hope?: QuestPublicRun["hope"];
  categoryPrizes?: { revision: number; prizes: QuestCategoryPrizes };
  categoryPrizesLockedAt?: number;
  categoryRightsState?: "pending" | "complete";
  categoryRightsCursor?: string;
  closedAt?: number; cursor?: string; summary?: QuestSummary;
  rewardSnapshot?: QuestPresentReward;
  extension?: {
    previousEndsAt: number;
    hopeCandidates?: ExtensionCandidate[];
    additionalHopeUid?: string;
    addedFragmentWinner?: boolean;
  };
  presentRewardSelected?: number;
  slotsPrepared?: boolean; preparationCursor?: string;
};
const fail = (message: string, code: functions.https.FunctionsErrorCode = "failed-precondition"): never => {
  throw new functions.https.HttpsError(code, message);
};
const hash = (value: string) => createHash("sha256").update(value).digest("hex");
function id(raw: unknown) {
  if (typeof raw !== "string" || !/^[a-zA-Z0-9_-]{1,128}$/.test(raw)) fail("IDが不正です", "invalid-argument");
  return raw as string;
}
function uid(context: functions.https.CallableContext) {
  return context.auth?.uid || fail("ログインしてください", "unauthenticated");
}
async function administrator(context: functions.https.CallableContext) {
  const actor = uid(context);
  if (!(await db.doc(`admins/${actor}`).get()).exists) fail("管理者のみ実行できます", "permission-denied");
  return actor;
}
function callable(handler: (data: unknown, context: functions.https.CallableContext) => Promise<unknown>, timeoutSeconds = 120) {
  return functions.region("us-east1").runWith({ timeoutSeconds, memory: "512MB" }).https.onCall(async (data, context) => {
    try { return await handler(data, context); }
    catch (error) {
      if (error instanceof functions.https.HttpsError) throw error;
      if (error instanceof QuestInputError) fail(error.message, "invalid-argument");
      if (error instanceof QuestRuleError) fail(error.message);
      console.error("クエスト処理エラー", error instanceof Error ? error.message : "unknown");
      return fail("状態を確認できませんでした。再読み込みしてください", "internal");
    }
  });
}
function getRun(snapshot: Snap): Run {
  if (!snapshot.exists) return fail("開催が見つかりません", "not-found");
  return snapshot.data() as Run;
}
function withinHopeCutoff(hope: Run["hope"], entry: QuestHopeEntry) {
  const cutoff = hope?.cutoff, cutoffProgress = hope?.cutoffProgress;
  return cutoff === null || (cutoff !== undefined && (entry.score < cutoff ||
    (entry.score === cutoff && cutoffProgress !== undefined && entry.progress !== undefined &&
      entry.progress < cutoffProgress)));
}
function hasHopeRight(run: Run, actor: string, entry: QuestHopeEntry) {
  return run.extension?.additionalHopeUid === actor || withinHopeCutoff(run.hope, entry);
}
// Keep the previous settlement on disk until a play advances or is settled again.
function playableSlots(run: Run, plays: QuestPlayer[]) {
  return run.extension && run.state === "published"
    ? plays.map(play => ({ ...play, result: null }))
    : plays;
}
function archiveQuestFields(run: Run) {
  return {
    state: "archived",
    ...(Object.values(run.categoryPrizes?.prizes ?? {}).some(prize => prize.kind === "nanika_right")
      ? { categoryRightsState: "pending" } : {}),
  };
}
function isQuestResultFinal(run: Run, actor: string, entry: QuestHopeEntry | undefined, now: number) {
  if (run.state === "archived") return true;
  if (run.state !== "settling" || run.hope?.state !== "open" || run.categoryPrizesLockedAt === undefined) return false;
  return now >= run.hope.endsAt || !entry || !hasHopeRight(run, actor, entry) || Boolean(entry.die);
}
function publicRun(snapshot: Snap): QuestPublicRun {
  const run = getRun(snapshot);
  return { id: snapshot.id, title: run.title, description: run.description, thumbnail: run.thumbnail,
    startsAt: run.startsAt, endsAt: run.endsAt, publicFlags: run.publicFlags, rules: run.rules,
    version: run.version, state: run.state, adminReleased: run.adminReleased ?? 0,
    extraReleased: run.extraReleased ?? 0,
    ...(run.hope ? { hope: run.hope } : {}),
    ...(run.categoryPrizesLockedAt !== undefined ? { categoryPrizesLocked: true } : {}),
    ...(run.distributionTransition ? { distributionTransition: run.distributionTransition } : {}),
    psaRemaining: Math.max(0, (run.rules.psaLimit ?? 0) - (run.psaReservedCount ?? 0)),
    ...(run.rewardSnapshot ? { rewardSnapshot: run.rewardSnapshot } : {}),
    ...(run.state === "archived" && run.summary ? { summary: run.summary } : {}) };
}
function normalReleases(run: Run, player: QuestPlayer, now: number) {
  if (now < run.startsAt) return [];
  if (run.distributionTransition) {
    const received = questPublicDiceReceived(run, player);
    const count = Math.max(0, Math.min(questNormalReleased(run, now) - received, run.rules.maxTurns - player.normalGranted));
    return Array.from({ length: count }, (_, index) => `distribution-${received + index + 1}`);
  }
  const keys = run.rules.distribution.mode === "admin"
    ? Array.from({ length: run.adminReleased ?? 0 }, (_, index) => `bulk-${index + 1}`).slice(player.bulkGranted ?? 0)
    : questReleaseKeys(run.rules, run.startsAt, run.endsAt, now).slice(player.normalGranted);
  return keys.slice(0, Math.max(0, run.rules.maxTurns - player.normalGranted));
}
function extraReleases(run: Run, player: QuestPlayer, now: number) {
  if (now < run.startsAt) return [];
  const keys = Array.from({ length: run.extraReleased ?? 0 }, (_, index) => `extra-bulk-${index + 1}`)
    .slice(player.extraBulkGranted ?? 0);
  return keys.slice(0, Math.max(0, (run.rules.extraTurns ?? 0) - (player.extraGranted ?? 0)));
}
async function grantNibuichiExtraDice(tx: Tx, ref: FirebaseFirestore.DocumentReference, run: Run,
  actor: string, plays: QuestPlayer[], allowedSlots: number, now: number) {
  const limit = run.rules.nibuichiExtraLimit ?? 0;
  if (!limit || now < run.startsAt || now >= run.endsAt || run.closedAt !== undefined) return false;
  const available = plays.filter(play => (play.slotId ?? 1) <= allowedSlots && (!play.result || run.extension) &&
    (play.nibuichiExtraDates?.length ?? 0) < limit &&
    (play.extraGranted ?? 0) + extraReleases(run, play, now).length < (run.rules.extraTurns ?? 0));
  if (!available.length || (await tx.get(current)).get("runId") !== ref.id) return false;

  const jobs = await tx.get(db.collection("nibuichi_daily")
    .where("completedAt", ">=", Timestamp.fromMillis(run.startsAt))
    .where("completedAt", "<", Timestamp.fromMillis(Math.min(now + 1, run.endsAt)))
    .orderBy("completedAt"));
  const finalized = jobs.docs.filter(job => job.get("settlementStatus") === "complete");
  const predictions = await Promise.all(finalized.map(job => tx.get(job.ref.collection("predictions").doc(actor))));
  const hits = predictions.flatMap((prediction, index) => prediction.get("result") &&
    prediction.get("prediction") === prediction.get("result") ? [finalized[index].id] : []).slice(0, limit);

  let changed = false;
  for (const play of available) {
    const previous = play.nibuichiExtraDates ?? [];
    const room = (run.rules.extraTurns ?? 0) - (play.extraGranted ?? 0) - extraReleases(run, play, now).length;
    const dates = hits.filter(date => !previous.includes(date)).slice(0, Math.min(room, limit - previous.length));
    if (!dates.length) continue;
    play.nibuichiExtraDates = [...previous, ...dates];
    play.extraGranted = (play.extraGranted ?? 0) + dates.length;
    play.version++;
    for (const date of dates) {
      const slotId = play.slotId ?? 1;
      tx.create(ref.collection("grants").doc(`nibuichi-extra-${date}_${hash(actor)}_${slotId}`),
        { uid: actor, slotId, kind: "extra", source: "nibuichi", eventId: date, count: 1, at: now });
    }
    changed = true;
  }
  return changed;
}
function assertOpen(run: Run, pointer: Snap, runId: string, now: number) {
  if (run.state !== "published" || pointer.get("runId") !== runId || now < run.startsAt ||
      now >= run.endsAt || run.closedAt !== undefined) fail("開催期間外、または開催回が変更されました");
}
function canRead(run: Run, player: Snap | null, unlock: Snap | null) {
  return run.state !== "draft" && (run.publicFlags.includes("public") || player?.exists || unlock?.exists);
}
function progress(player: QuestPlayer): Omit<QuestProgress, "id"> {
  return { displayName: player.slotId ? `${player.displayName} ${player.slotId}枠目` : player.displayName,
    ...(player.slotId ? { slotId: player.slotId } : {}), tileId: player.tileId, level: player.level, used: player.used, score: player.score };
}
function writeProgress(tx: Tx, ref: FirebaseFirestore.DocumentReference, player: QuestPlayer, turnComplete: boolean) {
  const row = progress(player);
  tx.set(ref.collection("progress").doc(player.publicPlayId ?? player.publicId), row);
  if (turnComplete && player.used > 0) tx.set(ref.collection("turns").doc(String(player.used))
    .collection("players").doc(player.publicPlayId ?? player.publicId), row);
}
function newSummary(): QuestSummary {
  return { total: 0, groups: { top: 0, upper: 0, middle: 0, lower: 0 },
    completed: 0, completedGroups: { top: 0, upper: 0, middle: 0, lower: 0 }, stages: { "1": 0, "2": 0, "3": 0, "4": 0 } };
}
async function participationReason(tx: Tx, run: Run, actor: string, unlock: Snap) {
  const user = await tx.get(db.doc(`users/${actor}`));
  if (!user.exists) return "プロフィールを登録してください";
  if (run.publicFlags.includes("limited") && !unlock.exists) return "専用コードを入力してください";
  if (run.publicFlags.includes("subscriber") && !user.get("subscriber")) return "サブスク限定です";
  if (run.publicFlags.includes("nibuichi_winner")) {
    const prediction = await tx.get(db.doc(`nibuichi_daily/${getYesterdayJST6()}/predictions/${actor}`));
    if (!prediction.exists || !prediction.get("result") || prediction.get("prediction") !== prediction.get("result")) return "前日のニブイチ的中者限定です";
  }
  if (run.publicFlags.includes("x_account_match") &&
      !run.xAccountList.some(line => matchesXAccountRow(line, user.get("xAccount")))) return "登録済みXアカウントが対象一覧と一致しません";
  return null;
}
async function slotEligibility(tx: Tx, run: Run, actor: string, unlock: Snap, existing = false) {
  const reason = existing ? null : await participationReason(tx, run, actor, unlock);
  const user = await tx.get(db.doc(`users/${actor}`));
  const allowedSlots = reason ? 0 :
    matchingQuestSlots(run.xAccountList ?? [], user.get("xAccount"), run.publicFlags.includes("x_account_match"));
  return { reason: reason ?? (allowedSlots === 0 ? "登録済みXアカウントが対象一覧と一致しません" : null), allowedSlots };
}

export const getQuestMenuAccess = callable(async (raw, context) => {
  questObject(raw, []);
  const actor = context.auth?.uid;
  const [settings, administrator, user] = await Promise.all([
    menuSettings.get(),
    actor ? db.doc(`admins/${actor}`).get() : null,
    actor ? db.doc(`users/${actor}`).get() : null,
  ]);
  const mode = questMenuMode(settings.get("mode"));
  return { mode, version: settings.get("version") ?? 0,
    allowed: administrator?.exists === true || mode === "public" || (mode === "subscriber" && user?.get("subscriber") === true) };
});

export const adminSetQuestMenuAccess = callable(async (raw, context) => {
  const actor = await administrator(context), d = questObject(raw, ["mode", "version"]);
  if (!QUEST_MENU_MODES.includes(d.mode as typeof QUEST_MENU_MODES[number])) fail("メニューの公開範囲を選んでください", "invalid-argument");
  const expected = questInteger(d.version, "設定の版", 0, Number.MAX_SAFE_INTEGER - 1);
  return db.runTransaction(async tx => {
    const previous = await tx.get(menuSettings);
    if ((previous.get("version") ?? 0) !== expected) fail("表示設定が更新されています。再取得してください", "aborted");
    const version = expected + 1;
    tx.set(menuSettings, { mode: d.mode, version, updatedBy: actor, updatedAt: Date.now() });
    return { mode: d.mode, version, allowed: true };
  });
});

export const getQuest = callable(async (raw, context) => {
  const d = questObject(raw, ["runId", "archive", "slotId"]), slotId = questSlotId(d.slotId);
  const actor = context.auth?.uid;
  const pointer = await current.get();
  const runId = d.archive === true ? id(d.runId) : pointer.get("runId") as string | undefined;
  const empty = { run: null, player: null, allowedSlots: 0, slotId, sharedFragments: 0, fragmentVersion: 0, slots: [],
    reason: null, forecast: null, dueDice: 0, dueExtraDice: 0, serverNow: Date.now() };
  if (!runId) return empty;
  if (d.archive !== true && d.runId !== undefined && d.runId !== runId) fail("現在の開催回が変更されました", "aborted");
  const ref = runs.doc(runId);
  let snapshot = await ref.get(), run = getRun(snapshot);
  const [player, unlock] = await Promise.all([
    actor ? ref.collection("players").doc(actor).get() : null,
    actor ? ref.collection("unlocks").doc(actor).get() : null,
  ]);
  if (!canRead(run, player, unlock)) return empty;
  if (d.archive === true && run.state !== "archived") fail("この開催はまだアーカイブされていません");
  let reason: string | null = actor ? null : "ログインしてください";
  let view = { player: null as QuestPlayer | null, allowedSlots: 0, slotId,
    sharedFragments: 0, fragmentVersion: 0, slots: [] as ReturnType<typeof slotView>["slots"] };
  let hopeEntry: QuestHopeEntry | undefined;
  if (actor && unlock) {
    const loaded = await db.runTransaction(async tx => {
      const [latest, latestRun] = await Promise.all([tx.get(ref.collection("players").doc(actor)), tx.get(ref)]);
      const activeRun = getRun(latestRun);
      const eligibility = activeRun.state === "published" && d.archive !== true
        ? await slotEligibility(tx, activeRun, actor, unlock, latest.exists) : { reason: null, allowedSlots: latest.get("allowedSlots") ?? 1 };
      reason = eligibility.reason;
      if (!latest.exists) return { view: { ...view, allowedSlots: eligibility.allowedSlots }, snapshot: latestRun };
      const prepared = await prepareQuestSlots(tx, ref.collection("players").doc(actor),
        latest.data() as QuestAccount, eligibility.allowedSlots, activeRun.version, activeRun.rules);
      const entry = activeRun.hope && (activeRun.extension || ["open", "closed"].includes(activeRun.hope.state))
        ? (await tx.get(ref.collection("hopeEntries").doc(actor))).data() as QuestHopeEntry | undefined
        : undefined;
      if (activeRun.state === "published" && d.archive !== true) {
        if (slotId > eligibility.allowedSlots) reason ??= "現在この枠の参加資格がありません";
        const granted = !eligibility.reason && await grantNibuichiExtraDice(
          tx, ref, activeRun, actor, prepared.plays, eligibility.allowedSlots, Date.now());
        if (prepared.needsWrite || granted) prepared.write();
      }
      return { view: slotView(prepared.account, playableSlots(activeRun, prepared.plays), slotId, eligibility.allowedSlots, activeRun.rules),
        entry, snapshot: latestRun };
    });
    view = loaded.view;
    snapshot = loaded.snapshot;
    run = getRun(snapshot);
    hopeEntry = loaded.entry;
  }
  const hope = hopeEntry && actor && hasHopeRight(run, actor, hopeEntry)
    ? { slotId: hopeEntry.slotId, prepared: hopeEntry.prepared ?? false, die: hopeEntry.die ?? null } : null;
  const p = view.player;
  const resultFinal = Boolean(actor && p?.result && isQuestResultFinal(run, actor, hopeEntry, Date.now()));
  const prize = resultFinal && p?.result ? run.categoryPrizes?.prizes[p.result.group] : undefined;
  const categoryPrize = actor && prize ? {
    prize, choice: (await ref.collection("categoryPrizeClaims").doc(`${actor}_${slotId}`).get()).get("choice") ?? null,
  } : null;
  const due = p ? normalReleases(run, p, Date.now()).length : 0;
  const dueExtra = p ? extraReleases(run, p, Date.now()).length : 0;
  const scheduledTotal = p ? p.normalGranted + normalReleases(run, p, run.endsAt - 1).length : 0;
  const forecast = p && !p.result && run.state === "published" && Date.now() < run.endsAt
    ? forecastQuest(p, run.rules, Math.min(run.rules.maxTurns, Math.max(p.normalGranted, scheduledTotal)) +
      (p.extraGranted ?? 0) + dueExtra)
    : null;
  return { run: publicRun(snapshot), ...view, hope, resultFinal, categoryPrize, reason, forecast,
    dueDice: p && run.state === "published" && Date.now() < run.endsAt && d.archive !== true
      ? due + dueExtra : 0,
    dueExtraDice: p && run.state === "published" && Date.now() < run.endsAt && d.archive !== true
      ? dueExtra : 0,
    serverNow: Date.now() };
});

export const unlockQuest = callable(async (raw, context) => {
  const actor = uid(context), d = questObject(raw, ["code"]);
  const codeHash = hash(questText(d.code, "専用コード", 100));
  return db.runTransaction(async tx => {
    const pointer = await tx.get(current);
    if (!pointer.exists || !pointer.get("runId")) fail("現在の開催はありません", "not-found");
    const ref = runs.doc(pointer.get("runId")), snapshot = await tx.get(ref), run = getRun(snapshot);
    if (run.state !== "published" || Date.now() >= run.endsAt ||
        !timingSafeEqual(Buffer.from(codeHash, "hex"), Buffer.from(run.codeHash, "hex"))) fail("専用コードを確認してください", "permission-denied");
    tx.set(ref.collection("unlocks").doc(actor), { unlockedAt: Date.now() });
    return { runId: ref.id };
  });
});

export const joinQuest = callable(async (raw, context) => {
  const actor = uid(context), d = questObject(raw, ["runId", "slotId"]), slotId = questSlotId(d.slotId), ref = runs.doc(id(d.runId));
  const publicId = randomUUID();
  return db.runTransaction(async tx => {
    const playerRef = ref.collection("players").doc(actor);
    const [snapshot, pointer, previous, unlock, user] = await Promise.all([
      tx.get(ref), tx.get(current), tx.get(playerRef), tx.get(ref.collection("unlocks").doc(actor)), tx.get(db.doc(`users/${actor}`)),
    ]);
    const run = getRun(snapshot);
    assertOpen(run, pointer, ref.id, Date.now());
    if (!canRead(run, previous, unlock)) fail("専用コードを入力してください", "permission-denied");
    const { reason, allowedSlots } = await slotEligibility(tx, run, actor, unlock, previous.exists);
    if (reason || slotId > allowedSlots) fail(reason ?? "この枠の参加資格がありません", "permission-denied");
    assertOpen(run, pointer, ref.id, Date.now());
    const player: QuestPlayer = { ...initialQuestState(), psaFragments: 0, publicId, normalGranted: 0, rescueGranted: 0,
      displayName: String(user.get("displayName") || "星務の補佐役").slice(0, 50),
      result: null, eligibleAt: Date.now(), eligibility: run.publicFlags };
    const prepared = await prepareQuestSlots(tx, playerRef, previous.exists ? previous.data() as QuestAccount : player,
      allowedSlots, run.version, run.rules);
    prepared.write();
    return slotView(prepared.account, playableSlots(run, prepared.plays), slotId, allowedSlots, run.rules);
  });
});

export const actQuest = callable(async (raw, context) => {
  const actor = uid(context), d = questObject(raw, ["runId", "requestId", "version", "action", "slotId"]),
    slotId = questSlotId(d.slotId);
  const ref = runs.doc(id(d.runId)), playerRef = ref.collection("players").doc(actor);
  const actionRef = playerRef.collection("plays").doc(String(slotId)).collection("actions").doc(id(d.requestId));
  const allowed = ["roll", "bridge", "flower", "shortcut-use", "shortcut-skip", "rescue", "sync"];
  if (!allowed.includes(d.action as string)) fail("操作が不正です", "invalid-argument");
  const die = randomInt(1, 7), flowerDraw = randomInt(1, 8), fingerprint = hash(JSON.stringify([slotId, d.action, d.version]));
  return db.runTransaction(async tx => {
    const [snapshot, pointer, previous, saved, legacy, unlock] = await Promise.all([
      tx.get(ref), tx.get(current), tx.get(playerRef), tx.get(actionRef),
      slotId === 1 ? tx.get(playerRef.collection("actions").doc(id(d.requestId))) : Promise.resolve(null),
      tx.get(ref.collection("unlocks").doc(actor)),
    ]);
    const run = getRun(snapshot), now = Date.now();
    if (!previous.exists) fail("先に参加条件を確認してください", "permission-denied");
    const eligibility = await slotEligibility(tx, run, actor, unlock, previous.exists);
    if (slotId > eligibility.allowedSlots) fail(eligibility.reason ?? "この枠の参加資格がありません", "permission-denied");
    const prepared = await prepareQuestSlots(tx, playerRef, previous.data() as QuestAccount, eligibility.allowedSlots, run.version, run.rules);
    const receipt = saved.exists ? saved : legacy?.exists ? legacy : null;
    if (receipt) {
      if (receipt.get("fingerprint") !== fingerprint &&
          !(receipt === legacy && receipt.get("fingerprint") === hash(JSON.stringify([d.action, d.version])))) {
        fail("同じIDで別の操作はできません", "already-exists");
      }
      if (run.state === "published") prepared.write();
      return { ...slotView(prepared.account, playableSlots(run, prepared.plays), slotId, eligibility.allowedSlots, run.rules), replay: true };
    }
    assertOpen(run, pointer, ref.id, now);
    const p = playableSlots(run, prepared.plays).find(play => play.slotId === slotId)!;
    const beforeFragments = validFragments(p, run.rules);
    if (d.version !== p.version) fail("別の操作が反映されています。再読み込みしてください", "aborted");
    if (p.result) fail("結果は確定済みです");
    const releases = normalReleases(run, p, now);
    const bonusReleases = extraReleases(run, p, now);
    const due = releases.length + bonusReleases.length;
    if (run.distributionTransition || run.rules.distribution.mode === "admin") {
      p.bulkGranted = questPublicDiceReceived(run, p) + releases.length;
    }
    p.normalGranted += releases.length;
    if (bonusReleases.length) {
      p.extraGranted = (p.extraGranted ?? 0) + bonusReleases.length;
      p.extraBulkGranted = (p.extraBulkGranted ?? 0) + bonusReleases.length;
    }
    let next: QuestPlayer;
    if (d.action === "sync") {
      if (!due) fail("現在受け取れる配布分はありません");
      next = { ...p, version: p.version + 1, lastTrace: { steps: [], rewards: [] } };
    } else {
      if (d.action === "roll" && p.used >= p.normalGranted + (p.extraGranted ?? 0)) fail("配布済みのサイコロがありません");
      next = { ...p, ...advanceQuest(p, d.action as QuestAction, run.rules, die, flowerDraw) };
      if (run.rules.psaLimit) {
        const taken = run.psaReservedCount ?? 0;
        const prize = applyQuestPsa(p, next,
          !questRewardRanked(run.rules) && prepared.plays.some(play => play.slotId !== slotId && play.psaReserved)
            ? 0 : run.rules.psaLimit - taken, questRewardRanked(run.rules), run.rules);
        next.psaFragments = prize.fragments;
        if (prize.collected) next.psaCollectedTiles = [...(p.psaCollectedTiles ?? []), next.tileId];
        if (prize.newlyReserved || p.psaReserved) next.psaReserved = prize.reserved;
        if (prize.newlyReserved) tx.update(ref, { psaReservedCount: taken + 1 });
        // Reopen a provisional slot only before the run-wide cutoff has been reached.
        if (p.psaReserved && !prize.reserved && taken > 0 && taken < run.rules.psaLimit) {
          tx.update(ref, { psaReservedCount: taken - 1 });
        }
      }
    }
    for (const release of releases) tx.set(ref.collection("grants").doc(`${release}_${hash(actor)}_${slotId}`),
      { uid: actor, slotId, kind: "normal", count: 1, source: release, at: now });
    for (const release of bonusReleases) tx.set(ref.collection("grants").doc(`${release}_${hash(actor)}_${slotId}`),
      { uid: actor, slotId, kind: "extra", count: 1, source: release, at: now });
    if (run.rules.psaForfeitOnAd && questFragmentsForfeited(next, run.rules)) next.psaForfeited = true;
    next.psaFragments = validFragments(next, run.rules);
    const delta = next.psaFragments - beforeFragments;
    prepared.account.sharedFragments = prepared.account.psaFragments = prepared.account.sharedFragments! + delta;
    if (delta) prepared.account.fragmentVersion = (prepared.account.fragmentVersion ?? 0) + 1;
    prepared.plays[prepared.plays.findIndex(play => play.slotId === slotId)] = next;
    prepared.write(); writeProgress(tx, ref, next, !next.pending && d.action !== "sync");
    tx.create(actionRef, { fingerprint, action: d.action, die: d.action === "roll" ? die : null, player: next, at: now });
    return { ...slotView(prepared.account, playableSlots(run, prepared.plays), slotId, eligibility.allowedSlots, run.rules), replay: false };
  });
});

export const adminReleaseQuestDice = callable(async (raw, context) => {
  const administratorUid = await administrator(context);
  const d = questObject(raw, ["runId", "grantId", "count", "reason", "expectedTotal", "kind"]);
  const kind = d.kind === undefined ? "normal" : d.kind;
  if (kind !== "normal" && kind !== "extra") fail("付与種別が不正です", "invalid-argument");
  const ref = runs.doc(id(d.runId)), grantRef = ref.collection("grants").doc(`bulk_${id(d.grantId)}`);
  const count = questInteger(d.count, "全体への配布数", 1, 99), reason = questText(d.reason, "配布理由", 500);
  const expectedTotal = questInteger(d.expectedTotal, "配布済み累計", 0, 99);
  const fingerprint = hash(JSON.stringify(kind === "normal" ? [count, reason, expectedTotal] : [kind, count, reason, expectedTotal]));
  return db.runTransaction(async tx => {
    const [snapshot, pointer, grant] = await Promise.all([tx.get(ref), tx.get(current), tx.get(grantRef)]);
    if (grant.exists) {
      if (grant.get("fingerprint") !== fingerprint) fail("配布IDが使用済みです", "already-exists");
      return { granted: false, releasedTotal: grant.get("releasedTotal"), count: grant.get("count"), kind };
    }
    const run = getRun(snapshot); assertOpen(run, pointer, ref.id, Date.now());
    if (kind === "normal" && run.rules.distribution.mode !== "admin") fail("全体への手動配布は管理者配布方式の開催で行ってください");
    const previous = kind === "normal" ? run.adminReleased ?? 0 : run.extraReleased ?? 0;
    if (previous !== expectedTotal) fail("全体の配布数が更新されています。開催を選択し直してください", "aborted");
    const releasedTotal = previous + count;
    const limit = kind === "normal" ? run.rules.maxTurns : run.rules.extraTurns ?? 0;
    if (releasedTotal > limit) fail(`全体への配布は累計${limit}個までです`);
    tx.update(ref, kind === "normal" ? { adminReleased: releasedTotal } : { extraReleased: releasedTotal });
    tx.create(grantRef, { kind, source: "admin-bulk", count, reason, expectedTotal, releasedTotal,
      administratorUid, fingerprint, at: Date.now() });
    return { granted: true, releasedTotal, count, kind };
  });
});

export const grantQuest = callable(async (raw, context) => {
  const administratorUid = await administrator(context);
  const d = questObject(raw, ["runId", "uid", "grantId", "kind", "count", "reason", "slotId"]), slotId = questSlotId(d.slotId);
  const ref = runs.doc(id(d.runId)), actor = id(d.uid), grantRef = ref.collection("grants").doc(`admin_${id(d.grantId)}`);
  const count = questInteger(d.count, "付与数", 1, 99), reason = questText(d.reason, "付与理由", 500);
  if (d.kind !== "normal" && d.kind !== "extra" && d.kind !== "rescue") fail("付与種別が不正です", "invalid-argument");
  const fingerprint = hash(JSON.stringify([actor, d.kind, count, reason, slotId]));
  return db.runTransaction(async tx => {
    const playerRef = ref.collection("players").doc(actor);
    const [snapshot, pointer, previous, grant, unlock] = await Promise.all([tx.get(ref), tx.get(current), tx.get(playerRef), tx.get(grantRef),
      tx.get(ref.collection("unlocks").doc(actor))]);
    const run = getRun(snapshot);
    const eligibility = await slotEligibility(tx, run, actor, unlock, previous.exists);
    if (slotId > eligibility.allowedSlots) fail(eligibility.reason ?? "この枠の参加資格がありません", "permission-denied");
    if (grant.exists) {
      if (grant.get("fingerprint") !== fingerprint && !(d.kind !== "extra" && slotId === 1 &&
        grant.get("fingerprint") === hash(JSON.stringify([actor, d.kind, count, reason])))) fail("付与IDが使用済みです", "already-exists");
      return { granted: false };
    }
    assertOpen(run, pointer, ref.id, Date.now());
    if (!previous.exists) fail("参加済みの利用者に付与してください");
    const prepared = await prepareQuestSlots(tx, playerRef, previous.data() as QuestAccount, eligibility.allowedSlots, run.version, run.rules);
    const player = prepared.plays.find(play => play.slotId === slotId)!;
    if (d.kind === "normal") {
      if (run.rules.distribution.mode !== "admin" ||
          player.normalGranted + normalReleases(run, player, Date.now()).length + count > run.rules.maxTurns) fail("通常分の付与方式・上限を確認してください");
      player.normalGranted += count;
    } else if (d.kind === "extra") {
      if ((player.extraGranted ?? 0) + extraReleases(run, player, Date.now()).length + count >
          (run.rules.extraTurns ?? 0)) fail("追加分の付与上限を確認してください");
      player.extraGranted = (player.extraGranted ?? 0) + count;
    } else {
      if (!run.rules.rescue.enabled || !run.rules.rescue.adminEnabled ||
          player.rescueGranted + count > run.rules.rescue.maxGrants) fail("救済付与の設定・上限を確認してください");
      player.rescueCredits += count; player.rescueGranted += count;
    }
    player.version++;
    prepared.write();
    tx.create(grantRef, { uid: actor, slotId, kind: d.kind, count, reason, administratorUid, fingerprint, at: Date.now() });
    return { granted: true };
  });
});

export const claimQuestEventRescue = callable(async (raw, context) => {
  const actor = uid(context), d = questObject(raw, ["runId", "source", "eventId", "slotId"]), slotId = questSlotId(d.slotId);
  if (!["neraiuchi", "nibuichi"].includes(d.source as string)) fail("救済対象の企画ではありません");
  const eventId = id(d.eventId), source = d.source as string;
  const ref = runs.doc(id(d.runId)), playerRef = ref.collection("players").doc(actor);
  const grantRef = ref.collection("grants").doc(hash(`${source}:${eventId}:${actor}:${slotId}`));
  return db.runTransaction(async tx => {
    const [snapshot, pointer, previous, grant, legacy, unlock] = await Promise.all([tx.get(ref), tx.get(current), tx.get(playerRef), tx.get(grantRef),
      slotId === 1 ? tx.get(ref.collection("grants").doc(hash(`${source}:${eventId}:${actor}`))) : Promise.resolve(null),
      tx.get(ref.collection("unlocks").doc(actor))]);
    const run = getRun(snapshot);
    const eligibility = await slotEligibility(tx, run, actor, unlock, previous.exists);
    if (slotId > eligibility.allowedSlots) fail(eligibility.reason ?? "この枠の参加資格がありません", "permission-denied");
    if (grant.exists || legacy?.exists) return { granted: false };
    assertOpen(run, pointer, ref.id, Date.now());
    if (!run.rules.rescue.enabled || !run.rules.rescue.eventSources.includes(source as "neraiuchi" | "nibuichi")) fail("この開催では対象外の救済です");
    if (!previous.exists) fail("先にクエストへ参加してください");
    const prepared = await prepareQuestSlots(tx, playerRef, previous.data() as QuestAccount, eligibility.allowedSlots, run.version, run.rules);
    const player = prepared.plays.find(play => play.slotId === slotId)!;
    if (player.rescueGranted >= run.rules.rescue.maxGrants) fail("救済の付与上限です");
    if (source === "nibuichi") {
      if (!/^\d{4}-\d{2}-\d{2}$/.test(eventId)) fail("日付が不正です");
      const prediction = await tx.get(db.doc(`nibuichi_daily/${eventId}/predictions/${actor}`));
      const resultAt = prediction.get("createdAt")?.toMillis?.() as number | undefined;
      if (!prediction.exists || !prediction.get("result") || prediction.get("prediction") !== prediction.get("result") ||
          !resultAt || resultAt < run.startsAt || resultAt >= run.endsAt) fail("開催期間内に確定した的中結果を確認できません");
    } else {
      const active = await tx.get(db.doc(`neraiuchiEvents/${eventId}`));
      const archived = await tx.get(db.doc(`neraiuchiEventsArchive/${eventId}`));
      const event = active.exists ? active : archived;
      const entry = await tx.get(event.ref.collection("entries").doc(actor));
      const state = event.get("state");
      const released = state === "closed" || state === "archived" ||
        (state === "published" && Date.now() >= event.get("endsAt")?.toMillis?.());
      const endedAt = (event.get("closedAt") ?? event.get("endsAt"))?.toMillis?.() as number | undefined;
      if (event.get("archiving") === true || (!active.exists && event.get("archiveComplete") !== true)) {
        fail("勝利結果を整理中です。少し待って再確認してください", "unavailable");
      }
      if (!entry.exists || entry.get("isWinner") !== true || !endedAt ||
          !released || endedAt > Date.now() || endedAt < run.startsAt || endedAt >= run.endsAt) fail("開催期間内に発表された勝利結果を確認できません");
    }
    assertOpen(run, pointer, ref.id, Date.now());
    player.rescueGranted++; player.rescueCredits++; player.version++;
    prepared.write();
    tx.create(grantRef, { uid: actor, slotId, kind: "rescue", source, eventId, count: 1, at: Date.now() });
    return { granted: true };
  });
});

export const listQuestProgress = callable(async (raw, context) => {
  const actor = uid(context), d = questObject(raw, ["runId", "archive", "turn", "cursor", "slotId", "kind"]),
    slotId = questSlotId(d.slotId);
  if (d.kind !== undefined && d.kind !== "progress" && d.kind !== "fragments") fail("順位の種類が不正です", "invalid-argument");
  const ref = runs.doc(id(d.runId)), [snapshot, pointer, player, unlock] = await Promise.all([
    ref.get(), current.get(), ref.collection("players").doc(actor).get(), ref.collection("unlocks").doc(actor).get(),
  ]);
  const run = getRun(snapshot);
  if (!canRead(run, player, unlock)) fail("この開催を閲覧できません", "permission-denied");
  if (d.archive === true ? run.state !== "archived" : pointer.get("runId") !== ref.id) fail("開催回を選び直してください");
  const collection = d.kind === "fragments" ? ref.collection("players")
    : d.turn === undefined ? ref.collection("progress")
    : ref.collection("turns").doc(String(questInteger(d.turn, "使用回数", 1, questTurnLimit(run.rules)))).collection("players");
  const fragments = d.kind === "fragments";
  const field = fragments ? "psaFragments" : "score";
  const ordered = collection.orderBy(field, "desc").orderBy(FieldPath.documentId());
  const pageSize = 25;
  const after = d.cursor === undefined ? undefined : fragments
    ? (await collection.where("publicId", "==", id(d.cursor)).limit(1).get()).docs[0]
    : await collection.doc(id(d.cursor)).get();
  if (d.cursor !== undefined && !after?.exists) fail("続きを取得できません");

  const boardProgress = new Map(questBoard(run.rules.boardVersion).stages
    .flatMap(stage => stage.tiles.map(tile => [tile.id, tile.progress] as const)));
  const progressAt = (snapshot: Snap) => boardProgress.get(snapshot.get("tileId")) ?? -1;
  const scoreOf = (snapshot: Snap): number => snapshot.get(field);
  const compareTied = (a: Snap, b: Snap) => progressAt(b) - progressAt(a) ||
    (a.id < b.id ? -1 : Number(a.id > b.id));
  const scoreGroups = new Map<number, Promise<Snap[]>>();
  function sameScore(score: number) {
    let group = scoreGroups.get(score);
    if (!group) {
      group = collection.where("score", "==", score).get().then(result => result.docs.sort(compareTied));
      scoreGroups.set(score, group);
    }
    return group;
  }

  let page: Snap[];
  if (fragments) {
    page = (await (after ? ordered.startAfter(after) : ordered).limit(pageSize + 1).get()).docs;
  } else {
    page = after ? (await sameScore(scoreOf(after))).filter(doc => compareTied(doc, after) > 0) : [];
    if (page.length <= pageSize) {
      const limit = pageSize + 1 - page.length;
      const lower = (await (after ? ordered.startAfter(scoreOf(after)) : ordered).limit(limit).get()).docs;
      const boundary = lower.length === limit ? scoreOf(lower[lower.length - 1]) : undefined;
      // Only the final score group can have members outside the query's limit.
      const complete = new Map<number, Snap[]>();
      for (const doc of lower) {
        const score = scoreOf(doc);
        if (score === boundary) break;
        const group = complete.get(score) ?? [];
        group.push(doc);
        complete.set(score, group);
      }
      for (const [score, group] of complete) {
        group.sort(compareTied);
        scoreGroups.set(score, Promise.resolve(group));
        page.push(...group);
      }
      if (boundary !== undefined) page.push(...await sameScore(boundary));
    }
  }

  const higherCounts = new Map<number, Promise<number>>();
  async function row(snapshot: Snap): Promise<QuestProgress> {
    const value = snapshot.data() as Omit<QuestProgress, "id">, score = scoreOf(snapshot);
    let higher = higherCounts.get(score);
    if (!higher) {
      higher = collection.where(field, ">", score).count().get().then(count => count.data().count);
      higherCounts.set(score, higher);
    }
    const aheadOnBoard = fragments ? 0 : (await sameScore(score)).filter(doc => progressAt(doc) > progressAt(snapshot)).length;
    return { id: fragments ? snapshot.get("publicId") : snapshot.id,
      displayName: value.displayName, tileId: value.tileId, ...(value.slotId ? { slotId: value.slotId } : {}),
      ...(fragments ? { sharedFragments: snapshot.get("sharedFragments") ?? snapshot.get("psaFragments") ?? 0 } : {}),
      ...(value.hopePromoted ? { hopePromoted: true } : {}),
      level: value.level, used: value.used, score, rank: await higher + aheadOnBoard + 1 };
  }
  const ownPlay = player.exists && !fragments ? await player.ref.collection("plays").doc(String(slotId)).get() : null;
  const own = player.exists ? await collection.doc(fragments ? actor :
    ownPlay?.get("publicPlayId") ?? (slotId === 1 ? player.get("publicId") : "missing")).get() : null;
  const stages = await Promise.all([1, 2, 3, 4].map(async stage => {
    const count = await collection.where("tileId", ">=", `s${stage}-`).where("tileId", "<", `s${stage + 1}-`).count().get();
    return { stage, count: count.data().count };
  }));
  const visible = page.slice(0, pageSize);
  const last = visible[visible.length - 1];
  return { items: await Promise.all(visible.map(row)), own: own?.exists ? await row(own) : null,
    stages, nextCursor: page.length > pageSize ? fragments ? last.get("publicId") : last.id : null };
});

export const listQuestArchives = callable(async (raw) => {
  const d = questObject(raw, ["cursor"]);
  let query = runs.where("state", "==", "archived").where("publicFlags", "array-contains", "public")
    .orderBy("endsAt", "desc").orderBy(FieldPath.documentId()).limit(20);
  if (d.cursor !== undefined) {
    const after = await runs.doc(id(d.cursor)).get();
    if (!after.exists || after.get("state") !== "archived" || !after.get("publicFlags").includes("public")) fail("アーカイブを更新してください");
    query = query.startAfter(after);
  }
  const snapshot = await query.get();
  return { items: snapshot.docs.map(publicRun),
    nextCursor: snapshot.size === 20 ? snapshot.docs[19].id : null };
});

export const adminSaveQuest = callable(async (raw, context) => {
  await administrator(context);
  const d = questObject(raw, ["runId", "version", "draft"]);
  const draft = validateQuestDraft(d.draft), ref = d.runId ? runs.doc(id(d.runId)) : runs.doc();
  const { accessCode, ...configuration } = draft;
  configuration.rules.psaForfeitOnAd = true;
  if (!d.runId && !configuration.rules.presentReward) {
    configuration.rules = { ...configuration.rules, psaLimit: 0, psaRanking: true,
      presentReward: { winnerCount: 0, selection: "fragment_rank" } };
  }
  const version = await db.runTransaction(async tx => {
    const previous = await tx.get(ref);
    if (d.runId && !previous.exists) fail("開催が削除されています。一覧を更新してください", "not-found");
    if (previous.exists && (previous.get("state") !== "draft" || previous.get("version") !== d.version)) fail("公開済み、または設定が更新されています");
    const version = (previous.get("version") ?? 0) + 1;
    const categoryPrizes = previous.get("categoryPrizes");
    tx.set(ref, { ...configuration, ...(categoryPrizes ? { categoryPrizes } : {}), codeHash: hash(accessCode), state: "draft", version, createdAt: previous.get("createdAt") ?? Date.now() });
    return version;
  });
  return { runId: ref.id, version };
});

export const adminUpdateQuestDistribution = callable(async (raw, context) => {
  await administrator(context);
  const d = questObject(raw, ["runId", "revision", "distribution"]);
  const revision = questInteger(d.revision, "配布方式の版", 0, Number.MAX_SAFE_INTEGER - 1);
  const ref = runs.doc(id(d.runId));
  return db.runTransaction(async tx => {
    const [snapshot, pointer] = await Promise.all([tx.get(ref), tx.get(current)]);
    const run = getRun(snapshot);
    const now = Date.now();
    assertOpen(run, pointer, ref.id, now);
    if (revision !== (run.distributionTransition?.revision ?? 0)) {
      fail("配布方式が更新されています。開催を選び直してください", "aborted");
    }
    const carried = questNormalReleased(run, now);
    const remaining = run.rules.maxTurns - carried;
    const distribution = validateQuestDistribution(d.distribution, now + 1, run.endsAt, remaining);
    const currentDistribution = run.rules.distribution;
    const sameSchedule = currentDistribution.releaseAt.filter(at => at > now).join(",") === distribution.releaseAt.join(",");
    if (currentDistribution.mode === distribution.mode && sameSchedule &&
        currentDistribution.dailyStartHourJst === distribution.dailyStartHourJst &&
        currentDistribution.intervalHours === distribution.intervalHours &&
        currentDistribution.intervalCount === distribution.intervalCount) return { carried };
    const rules = { ...run.rules, distribution };
    let startsAt = now;
    if (distribution.mode === "interval") startsAt += (distribution.intervalHours ?? 24) * 3600000;
    if (distribution.mode === "daily") {
      startsAt = questNextDiceRelease(rules, now, run.endsAt, now)?.at ?? run.endsAt;
    }
    if (distribution.mode !== "admin" && remaining > 0 && startsAt >= run.endsAt) {
      fail("開催終了までに次の配布日時がありません");
    }
    tx.update(ref, {
      rules,
      adminReleased: carried,
      distributionTransition: {
        revision: revision + 1, startsAt, carried,
        firstMode: run.distributionTransition?.firstMode ?? run.rules.distribution.mode,
      },
    });
    return { carried };
  });
});

export const adminUpdateQuestThumbnail = callable(async (raw, context) => {
  await administrator(context);
  const d = questObject(raw, ["runId", "expectedThumbnail", "thumbnail"]);
  const thumbnail = validateQuestThumbnail(d.thumbnail);
  const ref = runs.doc(id(d.runId));
  return db.runTransaction(async tx => {
    const run = getRun(await tx.get(ref));
    if (run.state !== "published" || run.closedAt !== undefined || Date.now() >= run.endsAt) {
      fail("公開中の開催で画像を変更できます");
    }
    if (run.thumbnail === thumbnail) return { thumbnail };
    if (run.thumbnail !== d.expectedThumbnail) fail("画像が更新されています。開催を選び直してください", "aborted");
    tx.update(ref, { thumbnail });
    return { thumbnail };
  });
});

export const adminSaveQuestCategoryPrizes = callable(async (raw, context) => {
  await administrator(context);
  const d = questObject(raw, ["runId", "revision", "prizes"]);
  const revision = questInteger(d.revision, "賞品設定の版", 0, Number.MAX_SAFE_INTEGER - 1);
  const prizes = validateQuestCategoryPrizes(d.prizes);
  const ref = runs.doc(id(d.runId));
  return db.runTransaction(async tx => {
    const run = getRun(await tx.get(ref));
    if (!["draft", "published", "settling"].includes(run.state)) fail("アーカイブ前の開催を選んでください");
    if (run.categoryPrizesLockedAt !== undefined) fail("ニブイチの希望の受付開始時に賞品設定を確定しました");
    if ((run.categoryPrizes?.revision ?? 0) !== revision) {
      fail("賞品設定が更新されています。開催を選び直してください", "aborted");
    }
    const categoryPrizes = { revision: revision + 1, prizes };
    tx.update(ref, { categoryPrizes });
    return categoryPrizes;
  });
});

export const adminListQuest = callable(async (raw, context) => {
  await administrator(context); const d = questObject(raw, ["cursor", "runId"]);
  const row = (doc: Snap) => ({
    ...publicRun(doc), categoryPrizes: doc.get("categoryPrizes") ?? null, xAccountList: doc.get("xAccountList"), simulation: doc.get("simulation") ?? null,
    simulatedVersion: doc.get("simulatedVersion") ?? null,
  });
  if (d.runId !== undefined) {
    if (d.cursor !== undefined) fail("開催IDとカーソルは併用できません", "invalid-argument");
    const snapshot = await runs.doc(id(d.runId)).get();
    return { items: snapshot.exists ? [row(snapshot)] : [], nextCursor: null };
  }
  let query = runs.orderBy("createdAt", "desc").orderBy(FieldPath.documentId()).limit(20);
  if (d.cursor) {
    const after = await runs.doc(id(d.cursor)).get();
    if (!after.exists) fail("一覧を更新してください");
    query = query.startAfter(after);
  }
  const snapshot = await query.get();
  return { items: snapshot.docs.map(row), nextCursor: snapshot.size === 20 ? snapshot.docs[19].id : null };
});

async function finishDeletion(runId: string, receipt: FirebaseFirestore.DocumentReference) {
  const ref = runs.doc(runId), snapshot = await ref.get();
  if (snapshot.exists && snapshot.get("state") !== "deleting") fail("削除対象の状態が変更されています", "aborted");
  await db.recursiveDelete(ref);
  await receipt.update({ state: "deleted", completedAt: Date.now() });
}
export const adminDeleteQuest = callable(async (raw, context) => {
  const actor = await administrator(context);
  const d = questObject(raw, ["runId", "version", "title", "confirmed"]);
  if (d.confirmed !== true) fail("完全削除の確認が必要です");
  const ref = runs.doc(id(d.runId)), receipt = deletions.doc(ref.id);
  const version = questInteger(d.version, "開催の版", 1, Number.MAX_SAFE_INTEGER);
  const title = questText(d.title, "確認する開催名", 120);
  const replay = await db.runTransaction(async tx => {
    const [snapshot, pointer, saved] = await Promise.all([tx.get(ref), tx.get(current), tx.get(receipt)]);
    if (saved.exists) {
      if (saved.get("version") !== version || saved.get("title") !== title) fail("削除確認の内容が一致しません", "aborted");
      return saved.get("state") === "deleted";
    }
    const run = getRun(snapshot);
    if (run.version !== version) fail("開催設定が更新されています。一覧を更新してください", "aborted");
    if (run.title !== title) fail("開催名が一致しません", "invalid-argument");
    if (run.state === "deleting") fail("削除記録を確認できません");
    tx.update(ref, { state: "deleting", closedAt: run.closedAt ?? Date.now() });
    if (pointer.get("runId") === ref.id) tx.delete(current);
    tx.create(receipt, { state: "deleting", version, title, actor, startedAt: Date.now() });
    return false;
  });
  if (replay) return { deleted: true, replay: true };
  await finishDeletion(ref.id, receipt);
  return { deleted: true, replay: false };
}, 540);

export const adminSimulateQuest = callable(async (raw, context) => {
  await administrator(context); const d = questObject(raw, ["runId", "version"]), ref = runs.doc(id(d.runId));
  const snapshot = await ref.get(), run = getRun(snapshot);
  if (run.state !== "draft" || run.version !== d.version) fail("下書きを保存し直してください");
  const reports = (["bridge", "flower", "mixed"] as const).flatMap(policy =>
    [true, false].map(shortcut => simulateQuest(run.rules, 20000, policy, shortcut)));
  await db.runTransaction(async tx => {
    const latest = await tx.get(ref);
    if (latest.get("version") !== run.version || latest.get("state") !== "draft") fail("設定が変更されました", "aborted");
    tx.update(ref, { simulation: reports, simulatedVersion: run.version });
  });
  return { reports };
});

export const adminPublishQuest = callable(async (raw, context) => {
  const actor = await administrator(context), d = questObject(raw, ["runId", "version", "confirmed", "reviewNote"]);
  if (d.confirmed !== true) fail("未確定項目の確認が必要です");
  const note = d.reviewNote === undefined ? "" : questText(d.reviewNote, "確認メモ", 2000, true);
  const ref = runs.doc(id(d.runId));
  return db.runTransaction(async tx => {
    const [snapshot, pointer] = await Promise.all([tx.get(ref), tx.get(current)]);
    const run = getRun(snapshot);
    const previous = pointer.get("runId") ? await tx.get(runs.doc(pointer.get("runId"))) : null;
    if (previous?.exists && previous.get("state") !== "archived") fail("現在の開催を確定・アーカイブしてから公開してください");
    if (run.state !== "draft" || d.version !== run.version ||
        run.endsAt <= Date.now()) fail("開催設定・期間を確認してください");
    tx.update(ref, { state: "published", "rules.psaForfeitOnAd": true, version: run.version + 1, confirmations: note, publishedBy: actor, publishedAt: Date.now() });
    tx.set(current, { runId: ref.id });
    return { runId: ref.id };
  });
});

async function selectQuestWinners(tx: Tx, ref: FirebaseFirestore.DocumentReference, run: Run) {
  const minimums = !!(run.rules.upperSeats || run.rules.lowerSeats);
  const ranked = questRewardRanked(run.rules) && questPresentReward(run.rules).winnerCount > 0;
  const adjustFragments = run.rules.psaForfeitOnAd && questPresentReward(run.rules).winnerCount > 0;
  const phases: SettlementPhase[] = [
    ...(minimums ? ["counts" as const] : []),
    ...(!adjustFragments && ranked ? ["psa" as const] : []),
    ...(run.rules.upperSeats ? ["upper" as const] : []),
    ...(run.rules.lowerSeats ? ["lower" as const] : []),
    ...(adjustFragments ? ["fragmentTotals" as const] : []),
    ...(adjustFragments && ranked ? ["psa" as const] : []),
    "results",
  ];
  const restart = minimums && !!run.selection && !run.selection.totals && run.selection.phase !== "counts";
  const selection: NonNullable<Run["selection"]> = restart ? { phase: "counts", count: 0 } : run.selection ?? { phase: phases[0], count: 0 };
  const { phase, cursor } = selection;
  const totals = { ...selection.totals ?? { upper: 0, lower: 0 } };
  if (phase === "results") return false;
  if (phase === "counts") {
    let query = ref.collection("settlementPlays").orderBy("selectionId").limit(100);
    if (cursor) query = query.startAfter(cursor.id);
    const page = await tx.get(query);
    for (const doc of page.docs) {
      const group = questResult(doc.data() as QuestPlayer, run.rules).group;
      if (group === "top" || group === "upper") totals.upper++;
      if (group === "lower") totals.lower++;
      if (doc.get("quotaGroup")) tx.update(doc.ref, { quotaGroup: FieldValue.delete() });
    }
    const last = page.docs[page.size - 1];
    tx.update(ref, { state: "settling", closedAt: run.closedAt ?? Date.now(),
      ...(restart ? { cursor: "", summary: newSummary() } : {}),
      selection: page.size < 100 ? { phase: phases[1], count: 0, totals }
        : { phase, count: 0, totals, cursor: { value: 0, id: last!.get("selectionId") } } });
    return true;
  }
  if (phase === "fragmentTotals") {
    let query = ref.collection("players").orderBy(FieldPath.documentId()).limit(25);
    if (cursor) query = query.startAfter(cursor.id);
    const page = await tx.get(query);
    const accounts = await Promise.all(page.docs.map(async account => {
      const plays = await tx.get(account.ref.collection("plays"));
      const all = await Promise.all(plays.docs.map(async doc => {
        const play = doc.data() as QuestPlayer;
        const rankRef = ref.collection("settlementPlays").doc(play.publicPlayId!);
        const rank = await tx.get(rankRef);
        const forfeited = rank.get("quotaGroup") === "upper" || questFragmentsForfeited(play, run.rules);
        return { doc, play, rankRef, forfeited };
      }));
      return { account, all };
    }));
    for (const { account, all } of accounts) {
      let count = 0, reserved = false;
      for (const { doc, play, rankRef, forfeited } of all) {
        if (!forfeited) {
          count += play.psaFragments ?? 0;
          reserved ||= Boolean(play.psaReserved);
        } else if (!play.psaForfeited || play.psaFragments || play.psaReserved) {
          const loss = { psaForfeited: true, psaFragments: 0, psaReserved: false };
          tx.update(doc.ref, loss);
          tx.update(rankRef, loss);
        }
      }
      if (account.get("sharedFragments") !== count || account.get("psaReserved") !== reserved) {
        tx.update(account.ref, { sharedFragments: count, psaFragments: count, psaReserved: reserved,
          fragmentVersion: FieldValue.increment(1) });
        tx.update(ref.collection("fragmentProgress").doc(account.get("publicId")), { score: count, sharedFragments: count });
      }
    }
    tx.update(ref, { selection: page.size < 25
      ? { phase: phases[phases.indexOf(phase) + 1], count: 0, totals }
      : { phase, count: 0, totals, cursor: { value: 0, id: page.docs[page.size - 1].id } } });
    return true;
  }
  const field = phase === "psa" ? "psaFragments" : "score";
  const direction = phase === "lower" ? "asc" : "desc";
  const limit = (phase === "psa" ? questPresentReward(run.rules).winnerCount : phase === "upper" ? run.rules.upperSeats : run.rules.lowerSeats) ?? 0;
  if (phase !== "psa" && totals[phase] >= limit) {
    tx.update(ref, { selection: { phase: phases[phases.indexOf(phase) + 1], count: 0, totals } });
    return true;
  }
  if (run.extension && (phase === "upper" || phase === "lower")) {
    const settlement = ref.collection("settlementPlays");
    const ordered = settlement.orderBy("score", direction);
    const nextScore = (await tx.get((cursor ? ordered.startAfter(cursor.value) : ordered).limit(1))).docs[0]?.get("score");
    if (nextScore !== undefined) {
      const tiedScore = await tx.get(settlement.where("score", "==", nextScore));
      const byProgress = new Map<number, { doc: Snap; group: NonNullable<QuestPlayer["result"]>["group"] }[]>();
      for (const doc of tiedScore.docs) {
        const player = doc.data() as QuestPlayer;
        const group = questResult(player, run.rules).group;
        if (group === "top" || group === phase || doc.get("quotaGroup")) continue;
        const progress = questTile(player.tileId, run.rules.boardVersion).progress;
        const tied = byProgress.get(progress) ?? [];
        tied.push({ doc, group });
        byProgress.set(progress, tied);
      }
      const progressOrder = [...byProgress.keys()].sort((a, b) => phase === "upper" ? b - a : a - b);
      for (const progress of progressOrder) {
        const tied = byProgress.get(progress)!;
        const upper = tied.filter(item => item.group === "upper").length;
        if (phase === "lower" && upper > Math.max(0, totals.upper - (run.rules.upperSeats ?? 0))) continue;
        for (const { doc, group } of tied) {
          tx.update(doc.ref, { quotaGroup: phase });
          totals[phase]++;
          if (phase === "upper" && group === "lower") totals.lower--;
          if (phase === "lower" && group === "upper") totals.upper--;
        }
        if (totals[phase] >= limit) break;
      }
    }
    tx.update(ref, { selection: nextScore === undefined || totals[phase] >= limit
      ? { phase: phases[phases.indexOf(phase) + 1], count: 0, totals }
      : { phase, count: 0, totals, cursor: { value: nextScore, id: "" } } });
    return true;
  }
  let query = ref.collection(phase === "psa" ? "players" : "settlementPlays").orderBy(field, direction)
    .orderBy(phase === "psa" ? FieldPath.documentId() : "selectionId", direction).limit(100);
  if (cursor) query = query.startAfter(cursor.value, cursor.id);
  const page = await tx.get(query);
  let count = selection.count;
  let addedFragmentWinner = run.extension?.addedFragmentWinner ?? false;
  let done = page.size < 100;
  for (const doc of page.docs) {
    const player = doc.data() as QuestPlayer;
    if (phase === "psa" && !(player.psaFragments ?? 0)) { done = true; break; }
    const group = questResult(player, run.rules).group;
    if (phase === "psa" ? validFragments(player, run.rules) === 0 && doc.get("schemaVersion") !== 2 :
      group === "top" || doc.get("quotaGroup") || group === phase) continue;
    if (phase === "lower" && group === "upper" && totals.upper <= (run.rules.upperSeats ?? 0)) continue;
    if (phase === "psa" && run.extension && doc.get("psaRankWinner") !== true) {
      if (addedFragmentWinner) {
        count++;
        if (count >= limit) { done = true; break; }
        continue;
      }
      addedFragmentWinner = true;
    }
    tx.update(doc.ref, phase === "psa" ? { psaRankWinner: true } : { quotaGroup: phase });
    if (phase === "psa") count++;
    else {
      totals[phase]++;
      if (phase === "upper" && group === "lower") totals.lower--;
      if (phase === "lower" && group === "upper") totals.upper--;
    }
    if ((phase === "psa" ? count : totals[phase]) >= limit) { done = true; break; }
  }
  const last = page.docs[page.docs.length - 1];
  tx.update(ref, { state: "settling", closedAt: run.closedAt ?? Date.now(),
    ...(phase === "psa" && run.extension ? {
      extension: { ...run.extension, addedFragmentWinner },
      ...(done ? { presentRewardSelected: (run.presentRewardSelected ?? 0) + Number(addedFragmentWinner) } : {}),
    } : phase === "psa" && done ? { presentRewardSelected: count } : {}), selection: done
    ? { phase: phases[phases.indexOf(phase) + 1], count: 0, totals }
    : { phase, count, totals, cursor: { value: last.get(field), id: phase === "psa" ? last.id : last.get("selectionId") } } });
  return true;
}

export const adminScheduleQuestHope = callable(async (raw, context) => {
  await administrator(context);
  const d = questObject(raw, ["runId", "candidateLimit", "challengerLimit", "startsAt", "endsAt"]);
  const candidateLimit = questInteger(d.candidateLimit, "下位の候補者人数", 1, 100000);
  const challengerLimit = questInteger(d.challengerLimit, "挑戦できる人数", 1, candidateLimit);
  const startsAt = d.startsAt === undefined ? undefined : questInteger(d.startsAt, "挑戦開始日時", 1, 253402300799999);
  const endsAt = questInteger(d.endsAt, "挑戦終了日時", 1, 253402300799999);
  const ref = runs.doc(id(d.runId));
  return db.runTransaction(async tx => {
    const [snapshot, pointer] = await Promise.all([tx.get(ref), tx.get(current)]);
    const run = getRun(snapshot), hope = run.hope, now = Date.now();
    if (pointer.get("runId") !== ref.id || (run.state !== "published" && run.state !== "settling")) {
      fail("現在の開催を選んでください");
    }
    if (run.extension) fail("延長した開催の予約は変更できません");
    if (!hope && (run.state !== "published" || run.slotsPrepared)) fail("通常集計が始まる前に予約してください");
    if (hope && (!["queued", "selecting", "ready"].includes(hope.state) || now >= (hope.startsAt ?? hope.endsAt))) {
      fail("予約した開始時刻の前まで変更できます");
    }
    if (run.rules.rescue.enabled) fail("従来の救済がオフの開催で利用できます");
    if (startsAt !== undefined && (startsAt < run.endsAt || startsAt <= now)) {
      fail("挑戦開始日時は通常プレイ終了日時以降の未来に指定してください");
    }
    if (endsAt <= Math.max(run.endsAt, now, startsAt ?? 0)) fail("挑戦終了日時は開始後に指定してください");
    tx.update(ref, { hope: {
      state: hope?.state === "ready" ? "selecting" : hope?.state ?? "queued",
      candidateLimit, challengerLimit, ...(startsAt === undefined ? {} : { startsAt }), endsAt,
      ...(hope?.order ? { order: hope.order } : {}),
    } });
    return { scheduled: true };
  });
});

export const adminStartQuestHope = callable(async (raw, context) => {
  await administrator(context);
  const d = questObject(raw, ["runId", "endsAt"]);
  const endsAt = questInteger(d.endsAt, "挑戦終了日時", 1, 253402300799999);
  const ref = runs.doc(id(d.runId));
  return db.runTransaction(async tx => {
    const run = getRun(await tx.get(ref));
    const hope = run.hope;
    if (run.state !== "settling" || hope?.state !== "ready" || Date.now() >= hope.endsAt) {
      return fail("通常集計が完了し、開始待ちの開催を選んでください");
    }
    if (hope.startsAt !== undefined) fail("日時を予約した開催は開始時刻になると自動で始まります");
    if (endsAt <= Date.now()) fail("挑戦の終了日時は現在より後に指定してください");
    tx.update(ref, { hope: { ...hope, state: "open", endsAt }, categoryPrizesLockedAt: Date.now() });
    return { started: true };
  });
});

export const adminListQuestHope = callable(async (raw, context) => {
  await administrator(context);
  const d = questObject(raw, ["runId", "cursor"]);
  const ref = runs.doc(id(d.runId)), run = getRun(await ref.get());
  if (!run.hope || !["ready", "open", "closed"].includes(run.hope.state)) return fail("通常集計の完了後に対象者を確認できます");
  const entries = ref.collection("hopeEntries");
  const comparison = run.hope.cutoffProgress === undefined ? "<" : "<=";
  let query = (run.hope.cutoff === null ? entries : entries.where("score", comparison, run.hope.cutoff ?? 0))
    .orderBy("score").orderBy(FieldPath.documentId()).limit(26);
  if (d.cursor !== undefined) {
    const cursor = await entries.doc(id(d.cursor)).get();
    if (!cursor.exists) fail("一覧を更新してください");
    query = query.startAfter(cursor);
  }
  const [page, added] = await Promise.all([
    query.get(),
    !d.cursor && run.extension?.additionalHopeUid
      ? entries.doc(run.extension.additionalHopeUid).get() : undefined,
  ]);
  const visible = page.docs.slice(0, 25).filter(doc => withinHopeCutoff(run.hope, doc.data() as QuestHopeEntry));
  if (added?.exists && !withinHopeCutoff(run.hope, added.data() as QuestHopeEntry)) {
    visible.unshift(added as FirebaseFirestore.QueryDocumentSnapshot);
  }
  return { items: visible.map(doc => {
    const entry = doc.data() as QuestHopeEntry;
    return { displayName: entry.displayName, slotId: entry.slotId, score: entry.score, ...(entry.playScore !== undefined && entry.playScore !== entry.score ? { playScore: entry.playScore } : {}), die: entry.die ?? null };
  }), nextCursor: page.size > 25 ? page.docs[24].id : null };
});

export const adminCloseQuestHope = callable(async (raw, context) => {
  await administrator(context);
  const d = questObject(raw, ["runId"]);
  const ref = runs.doc(id(d.runId));
  return db.runTransaction(async tx => {
    const run = getRun(await tx.get(ref));
    if (run.state !== "settling" || !run.hope || !["ready", "open"].includes(run.hope.state)) return fail("開始待ちまたは挑戦受付中の開催を選んでください");
    tx.update(ref, { ...archiveQuestFields(run), hope: { ...run.hope, state: "closed" } });
    return { complete: true };
  });
});

export const playQuestHope = callable(async (raw, context) => {
  const actor = uid(context), d = questObject(raw, ["runId", "slotId", "action"]), slotId = questSlotId(d.slotId);
  if (d.action !== "prepare" && d.action !== "roll") fail("挑戦操作が不正です", "invalid-argument");
  const die = randomInt(1, 7);
  const ref = runs.doc(id(d.runId)), entryRef = ref.collection("hopeEntries").doc(actor);
  const accountRef = ref.collection("players").doc(actor), playRef = accountRef.collection("plays").doc(String(slotId));
  return db.runTransaction(async tx => {
    const [snapshot, entryDoc, playDoc] = await Promise.all([tx.get(ref), tx.get(entryRef), tx.get(playRef)]);
    const run = getRun(snapshot), hope = run.hope, entry = entryDoc.data() as QuestHopeEntry | undefined;
    if (!hope || !entry || entry.slotId !== slotId || !hasHopeRight(run, actor, entry)) {
      return fail("このプレイ枠は挑戦対象外です", "permission-denied");
    }
    if (entry.die) return { prepared: true, die: entry.die };
    if (run.state !== "settling" || hope.state !== "open" || Date.now() >= hope.endsAt) fail("挑戦受付は終了しました");
    if (d.action === "prepare") {
      if (!entry.prepared) tx.update(entryRef, { prepared: true });
      return { prepared: true, die: null };
    }
    if (!entry.prepared) fail("先にニブイチの希望に挑んでください");
    const play = playDoc.data() as QuestPlayer | undefined;
    if (!play?.result || (play.result.group !== "lower" && !run.extension) || !run.summary) return fail("挑戦できる結果を確認できません");
    tx.update(entryRef, { die, resolvedAt: Date.now() });
    if (die >= 4 && play.result.group === "lower") {
      const result = { ...play.result, group: "middle", hopePromoted: true };
      tx.update(playRef, { result });
      if (slotId === 1) tx.update(accountRef, { result });
      tx.update(ref.collection("settlementPlays").doc(entry.playId), { result });
      tx.update(ref.collection("progress").doc(entry.playId), { hopePromoted: true });
      const summary = structuredClone(run.summary);
      summary.groups.lower--; summary.groups.middle++;
      if (play.used >= run.rules.maxTurns) {
        summary.completedGroups.lower--; summary.completedGroups.middle++;
      }
      tx.update(ref, { summary });
    }
    return { prepared: true, die };
  });
});

async function finalizePage(ref: FirebaseFirestore.DocumentReference, allowEarly: boolean) {
  return db.runTransaction(async tx => {
    const snapshot = await tx.get(ref);
    if (!snapshot.exists) return { complete: true };
    const run = getRun(snapshot);
    if (run.state === "deleting") return { complete: true };
    if (run.state === "archived") return { complete: true, summary: run.summary };
    if (run.state !== "published" && run.state !== "settling") fail("公開済み開催を指定してください");
    if (!allowEarly && run.state === "published" && Date.now() < run.endsAt) fail("まだ開催中です");
    if (run.hope?.state === "open" || run.hope?.state === "ready") {
      if (Date.now() >= run.hope.endsAt) {
        tx.update(ref, { ...archiveQuestFields(run), hope: { ...run.hope, state: "closed" } });
        return { complete: true, summary: run.summary };
      }
      if (run.hope.state === "ready" && run.hope.startsAt !== undefined && Date.now() >= run.hope.startsAt) {
        tx.update(ref, { hope: { ...run.hope, state: "open" }, categoryPrizesLockedAt: Date.now() });
      }
      return { complete: false, waitingForHope: true };
    }
    if (run.hope?.state === "selecting") {
      const entries = ref.collection("hopeEntries");
      const excluded = await tx.get(entries.orderBy("score").offset(run.hope.challengerLimit).limit(1));
      const cutoff = excluded.docs[0]?.get("score") ?? null;
      // The first excluded standing also excludes everyone tied with it.
      let cutoffProgress: number | undefined;
      if (cutoff !== null && run.hope.order === "guarantee") {
        const [before, tied] = await Promise.all([
          tx.get(entries.where("score", "<", cutoff).count()),
          tx.get(entries.where("score", "==", cutoff)),
        ]);
        const progress = tied.docs.map(doc => doc.get("progress") as number).sort((a, b) => a - b);
        cutoffProgress = progress[run.hope.challengerLimit - before.data().count];
      }
      const boundary = { cutoff, ...(cutoffProgress === undefined ? {} : { cutoffProgress }) };
      if (Date.now() >= run.hope.endsAt) {
        tx.update(ref, { ...archiveQuestFields(run), hope: { ...run.hope, state: "closed", ...boundary } });
        return { complete: true, summary: run.summary };
      }
      const ready = run.hope.startsAt === undefined || Date.now() < run.hope.startsAt;
      tx.update(ref, { hope: { ...run.hope, state: ready ? "ready" : "open", ...boundary },
        ...(!ready ? { categoryPrizesLockedAt: Date.now() } : {}),
      });
      return { complete: false, waitingForHope: true };
    } else if (run.hope?.state === "queued" && Date.now() < run.endsAt) {
      fail("ニブイチの希望を予定している開催は、通常プレイの終了後に集計します");
    }

    if (!run.slotsPrepared) {
      let query = ref.collection("players").orderBy(FieldPath.documentId()).limit(25);
      if (run.preparationCursor) query = query.startAfter(run.preparationCursor);
      const page = await tx.get(query);
      const prepared = await Promise.all(page.docs.map(doc => prepareQuestSlots(tx, doc.ref,
        doc.data() as QuestAccount, doc.get("allowedSlots") ?? 1, run.version, run.rules)));
      prepared.forEach(item => item.write());
      tx.update(ref, { state: "settling", closedAt: run.closedAt ?? Date.now(),
        preparationCursor: page.docs[page.size - 1]?.id ?? run.preparationCursor ?? "",
        slotsPrepared: page.size < 25,
        ...(run.state === "published" && run.hope?.state === "queued" && !run.extension
          ? { hope: { ...run.hope, order: "guarantee" } } : {}),
      });
      return { complete: false };
    }
    const reward = run.rewardSnapshot ?? questPresentReward(run.rules);
    if (await selectQuestWinners(tx, ref, run)) {
      if (!run.rewardSnapshot) tx.update(ref, { rewardSnapshot: reward });
      return { complete: false };
    }
    let query = ref.collection("players").orderBy(FieldPath.documentId()).limit(25);
    if (run.cursor) query = query.startAfter(run.cursor);
    const page = await tx.get(query);
    const playPages = new Map(await Promise.all(page.docs.map(async doc => [doc.id,
      await tx.get(doc.ref.collection("plays").orderBy(FieldPath.documentId()))] as const)));
    const settlement = new Map(await Promise.all([...playPages.values()].flatMap(page => page.docs)
      .map(async doc => [doc.get("publicPlayId"), await tx.get(ref.collection("settlementPlays").doc(doc.get("publicPlayId")))] as const)));
    // The old cutoff and entries represent already-earned rights, including resolved rolls.
    const existingHope = new Map(await Promise.all(run.extension ? page.docs.map(async doc =>
      [doc.id, (await tx.get(ref.collection("hopeEntries").doc(doc.id))).data() as QuestHopeEntry | undefined] as const)
      : []));
    const hopeCandidates = [...(run.extension?.hopeCandidates ?? [])];
    const byGuarantee = Boolean(run.extension) || run.hope?.order === "guarantee";
    const summary = structuredClone(run.summary ?? newSummary());
    summary.accounts ??= summary.total;
    summary.plays ??= summary.total;
    const grants = new Map(await Promise.all(page.docs
      .filter(doc => reward.winnerCount > 0 && (
        (run.extension && doc.get("presentReward")) ||
        (doc.get(questRewardRanked(run.rules) ? "psaRankWinner" : "psaReserved") === true &&
        (questRewardRanked(run.rules) ? (doc.get("sharedFragments") ?? doc.get("psaFragments") ?? 0) > 0 :
          doc.get("schemaVersion") === 2 || !(doc.get("reachedStages") as number[]).includes(4)))))
      .map(async doc => {
        const receiptRef = ref.collection("rewards").doc(doc.id);
        const [receipt, user] = await Promise.all([tx.get(receiptRef), tx.get(db.doc(`users/${doc.id}`))]);
        const benefit = reward.benefit!;
        const issued = receipt.exists || doc.get("psaTicketIssued") === true;
        const pending = !issued && !user.exists && run.rules.presentReward !== undefined;
        const grant = !issued && !pending && benefit.kind === "nanika_right"
          ? await grantNanikaRightPlan(tx, doc.id, benefit.tier) : null;
        return [doc.id, { receiptRef, receipt, benefit, issued, pending, grant }] as const;
      })));
    if (run.rules.presentReward) summary.presentRewards ??= { selected: run.presentRewardSelected ?? 0,
      issued: 0, pending: 0, shortage: Math.max(0, reward.winnerCount - (run.presentRewardSelected ?? 0)) };
    for (const snapshot of page.docs) {
      let result = snapshot.get("result");
      let guarantee: QuestHopeEntry | undefined;
      let bestScore = -Infinity;
      let guaranteeProgress = -Infinity, played = 0, middleCount = 0;
      let allLower = true, anyAd = false;
      summary.accounts = (summary.accounts ?? 0) + 1;
      for (const playDoc of playPages.get(snapshot.id)!.docs) {
        const player = playDoc.data() as QuestPlayer;
        const playResult = questResult(player, run.rules);
        if ((run.rules.upperSeats || run.rules.lowerSeats) && playResult.naturalGroup !== "top") {
          playResult.group = (settlement.get(player.publicPlayId!)?.get("quotaGroup") as "upper" | "lower" | undefined) ?? playResult.group;
        }
        const prior = existingHope.get(snapshot.id);
        if (prior && prior.slotId === player.slotId && (prior.die ?? 0) >= 4 &&
            hasHopeRight(run, snapshot.id, prior)) {
          if (playResult.group === "lower") playResult.group = "middle";
          playResult.hopePromoted = true;
          tx.update(ref.collection("progress").doc(prior.playId), { hopePromoted: true });
        }
        if (run.hope?.state === "queued") {
          allLower &&= playResult.group === "lower";
          anyAd ||= playResult.group === "upper" || playResult.group === "top";
          played += Number(player.used > 0);
          middleCount += Number(playResult.group === "middle");
          const progress = questTile(player.tileId, run.rules.boardVersion).progress;
          const standing = { score: playResult.score, progress };
          bestScore = Math.max(bestScore, playResult.score);
          const comparison = guarantee ? compareQuestStanding(standing, { score: guarantee.score, progress: guaranteeProgress }) : 0;
          if (playResult.group === "lower" && player.slotId && player.publicPlayId &&
              (!guarantee || (byGuarantee ? comparison < 0 : playResult.score > guarantee.score))) {
            guarantee = { slotId: player.slotId, score: playResult.score, playId: player.publicPlayId, displayName: player.displayName };
            guaranteeProgress = progress;
          }
        }
        if (player.slotId === 1) result = playResult;
        summary.total++; summary.plays = (summary.plays ?? 0) + 1; summary.groups[playResult.group]++;
        if (player.used >= run.rules.maxTurns) { summary.completed++; summary.completedGroups[playResult.group]++; }
        for (const stage of player.reachedStages) summary.stages[String(stage)]++;
        tx.update(playDoc.ref, { result: playResult });
        tx.update(ref.collection("settlementPlays").doc(player.publicPlayId!), { result: playResult });
      }
      if (guarantee && (allLower || (playPages.get(snapshot.id)!.size === 3 && played === 3 && !anyAd && middleCount === 1))) {
        const candidate = { ...guarantee, playScore: guarantee.score,
          ...(byGuarantee ? { progress: guaranteeProgress } : { score: bestScore }) };
        const prior = existingHope.get(snapshot.id);
        if (!run.extension) {
          tx.create(ref.collection("hopeEntries").doc(snapshot.id), candidate);
        } else if (!prior || !hasHopeRight(run, snapshot.id, prior)) {
          hopeCandidates.push({ ...candidate, uid: snapshot.id, progress: guaranteeProgress });
          hopeCandidates.sort(compareQuestStanding);
          hopeCandidates.splice(2);
        }
      }
      const grant = grants.get(snapshot.id);
      if (grant) {
        grant.grant?.();
        if (!grant.issued && !grant.pending) tx.create(grant.receiptRef, {
          uid: snapshot.id, runId: ref.id, benefit: grant.benefit, status: "issued", issuedAt: Date.now(),
        });
        const status = grant.pending ? "pending" : grant.receipt.get("status") === "claimed" ? "claimed" : "issued";
        tx.update(snapshot.ref, { result, presentReward: { benefit: grant.benefit, status,
          ...(grant.receipt.get("requestId") ? { requestId: grant.receipt.get("requestId") } : {}) },
          ...(grant.benefit.kind === "nanika_right" && !grant.pending ? { psaTicketIssued: true } : {}) });
        if (summary.presentRewards) summary.presentRewards[grant.pending ? "pending" : "issued"]++;
      } else tx.update(snapshot.ref, { result });
    }
    const baseComplete = page.size < 25;
    const startHope = baseComplete && run.hope?.state === "queued";
    const complete = baseComplete && !startHope;
    // An additional seat is only awarded if its boundary is not tied.
    const [first, second] = hopeCandidates;
    const winner = startHope && run.extension && first && (!second || compareQuestStanding(first, second) !== 0) ? first : undefined;
    if (winner) {
      const { uid: winnerUid, ...entry } = winner;
      tx.set(ref.collection("hopeEntries").doc(winnerUid), entry);
    }
    tx.update(ref, { ...(complete ? archiveQuestFields(run) : { state: "settling" }),
      ...(run.extension ? { extension: { ...run.extension, hopeCandidates: baseComplete ? [] : hopeCandidates,
        ...(winner ? { additionalHopeUid: winner.uid } : {}) } } : {}),
      ...(startHope ? { hope: { ...run.hope, state: run.extension ? "ready" : "selecting" } } : {}),
      closedAt: run.closedAt ?? Date.now(),
      cursor: page.docs[page.size - 1]?.id ?? run.cursor ?? "", summary, rewardSnapshot: reward });
    return { complete, summary };
  });
}
export const claimQuestCategoryPrize = callable(async (raw, context) => {
  const actor = uid(context), d = questObject(raw, ["runId", "slotId", "choice"]), slotId = questSlotId(d.slotId);
  if (d.choice !== "shipping" && d.choice !== "points" && d.choice !== "nanika_right") fail("賞品の受取方法を選んでください", "invalid-argument");
  const choice = d.choice;
  const ref = runs.doc(id(d.runId)), userRef = db.doc(`users/${actor}`);
  const accountRef = ref.collection("players").doc(actor);
  const claimRef = ref.collection("categoryPrizeClaims").doc(`${actor}_${slotId}`);
  const requestId = `quest_category_${hash(JSON.stringify([ref.id, actor, slotId]))}`;
  return db.runTransaction(async tx => {
    const [snapshot, play, receipt, user, hopeEntry] = await Promise.all([
      tx.get(ref), tx.get(accountRef.collection("plays").doc(String(slotId))), tx.get(claimRef), tx.get(userRef),
      tx.get(ref.collection("hopeEntries").doc(actor)),
    ]);
    const run = getRun(snapshot), result = (play.data() as QuestPlayer | undefined)?.result;
    if (!result || !isQuestResultFinal(run, actor, hopeEntry.data() as QuestHopeEntry | undefined, Date.now())) {
      return fail("結果が確定したプレイ枠を選んでください");
    }
    if (receipt.exists) {
      if (receipt.get("choice") !== choice) fail("別の方法で受取済みです", "already-exists");
      return { choice };
    }
    const prize = run.categoryPrizes?.prizes[result.group];
    if (!prize || (prize.kind !== choice && !(prize.kind === "shipping" && choice === "points"))) {
      return fail("この賞品の受取方法を確認してください");
    }
    if (!user.exists) fail("プロフィールを確認してください");
    const grantRight = prize.kind === "nanika_right" ? await grantNanikaRightPlan(tx, actor, prize.tier) : null;
    const now = Timestamp.now();
    if (grantRight) grantRight();
    if (choice === "shipping" && prize.kind === "shipping") {
      const record = { requestId, uid: actor, source: "quest", questRunId: ref.id, questCategory: result.group, slotId,
        name: prize.name, cost: 0, image: null, requestedAt: now, timestamp: now, status: "pending", shipped: false,
        userName: user.get("name") ?? "", userEmail: user.get("email") ?? "", userX: user.get("xAccount") ?? "",
        userNickname: user.get("displayName") ?? "", xAccountConfirmed: user.get("xAccountConfirmed") ?? false };
      tx.create(db.doc(`shippingPending/${requestId}`), record);
      tx.create(db.doc(`selectedRewards/${requestId}`), record);
    }
    if (choice === "points" && prize.kind !== "nanika_right") {
      const points = prize.kind === "points" ? prize.points : prize.conversionPoints;
      const balance = questInteger(user.get("points") ?? 0, "ポイント残高", 0, Number.MAX_SAFE_INTEGER - points);
      if (points > 0) {
        tx.update(userRef, { points: balance + points });
        tx.create(db.doc(`pointHistory/${requestId}`), { userId: actor, source: "quest-category",
          added: points, requestId, reason: `クエスト賞品：${run.title}`, pointsAfter: balance + points, createdAt: now });
      }
    }
    tx.create(claimRef, { uid: actor, slotId, group: result.group, prize, choice, requestId, claimedAt: now });
    return { choice };
  });
});

export const claimQuestPresentShipping = callable(async (raw, context) => {
  const actor = uid(context), d = questObject(raw, ["runId", "confirmed"]);
  if (d.confirmed !== true) fail("発送申請の確認が必要です", "invalid-argument");
  const ref = runs.doc(id(d.runId)), receiptRef = ref.collection("rewards").doc(actor);
  const requestId = `quest_${hash(`${ref.id}\0${actor}`)}`;
  return db.runTransaction(async tx => {
    const [run, receipt, user, pending, done, cancelled, legacy] = await Promise.all([
      tx.get(ref), tx.get(receiptRef), tx.get(db.doc(`users/${actor}`)),
      tx.get(db.doc(`shippingPending/${requestId}`)), tx.get(db.doc(`shippingDone/${requestId}`)),
      tx.get(db.doc(`shippingCancellations/${requestId}`)), tx.get(db.doc(`selectedRewards/${requestId}`)),
    ]);
    if (!run.exists || !receipt.exists) fail("発送プレゼントの当選資格がありません", "not-found");
    const benefit = receipt.get("benefit") as QuestPresentReward["benefit"];
    if (benefit?.kind !== "shipping" || receipt.get("uid") !== actor) return fail("発送プレゼントの当選資格がありません", "permission-denied");
    if (receipt.get("status") === "claimed") return { requestId, replay: true };
    if (!user.exists) fail("プロフィールを確認してください");
    if (receipt.get("status") !== "issued" || cancelled.exists || pending.exists || done.exists || legacy.exists) fail("発送受付の状態を確認してください");
    const now = admin.firestore.Timestamp.now();
    const record = { requestId, uid: actor, source: "quest", questRunId: ref.id, name: benefit.name,
      cost: 0, image: benefit.image ?? "/quest/menu-thumbnail-v2.jpg", requestedAt: now, timestamp: now,
      status: "pending", shipped: false, userName: user.get("name") ?? "", userEmail: user.get("email") ?? "",
      userX: user.get("xAccount") ?? "", userNickname: user.get("displayName") ?? "",
      xAccountConfirmed: user.get("xAccountConfirmed") ?? false };
    tx.create(db.doc(`shippingPending/${requestId}`), record);
    tx.create(db.doc(`selectedRewards/${requestId}`), record);
    tx.update(receiptRef, { status: "claimed", requestId, claimedAt: Date.now() });
    tx.update(ref.collection("players").doc(actor), { presentReward: { benefit, status: "claimed", requestId } });
    return { requestId, replay: false };
  });
});
export const adminExtendSettledQuest = callable(async (raw, context) => {
  await administrator(context);
  const d = questObject(raw, ["runId", "hopeEndsAt"]);
  const hopeEndsAt = questInteger(d.hopeEndsAt, "挑戦終了日時", 1, 253402300799999);
  const ref = runs.doc(id(d.runId));
  return db.runTransaction(async tx => {
    const [snapshot, pointer] = await Promise.all([tx.get(ref), tx.get(current)]);
    const run = getRun(snapshot);
    if (run.extension) return fail("この開催は延長済みです");
    if (pointer.get("runId") !== ref.id || run.state !== "settling" ||
        run.hope?.state !== "ready" || run.hope.startsAt !== undefined ||
        run.closedAt === undefined || !run.slotsPrepared || !run.summary || run.hope.cutoff === undefined) {
      return fail("通常集計済みで挑戦受付を停止した現行の開催を選んでください");
    }
    const endsAt = run.endsAt + 86_400_000;
    if (endsAt <= Date.now() || hopeEndsAt <= endsAt) return fail("延長後の開催日時を確認してください");
    tx.update(ref, {
      state: "published", endsAt,
      closedAt: FieldValue.delete(), cursor: FieldValue.delete(), selection: FieldValue.delete(),
      summary: FieldValue.delete(), slotsPrepared: false, preparationCursor: FieldValue.delete(),
      extension: { previousEndsAt: run.endsAt },
      hope: { ...run.hope, state: "queued", startsAt: endsAt, endsAt: hopeEndsAt },
    });
    return { endsAt, hopeEndsAt };
  });
});
export const adminFinalizeQuest = callable(async (raw, context) => {
  await administrator(context); const d = questObject(raw, ["runId", "confirmed"]);
  if (d.confirmed !== true) fail("進行と付与の停止を確認してください");
  return finalizePage(runs.doc(id(d.runId)), true);
});
async function grantArchivedQuestCategoryRights(ref: FirebaseFirestore.DocumentReference) {
  return db.runTransaction(async tx => {
    const run = getRun(await tx.get(ref));
    if (run.state !== "archived" || run.categoryRightsState !== "pending") return true;
    let query = ref.collection("players").orderBy(FieldPath.documentId()).limit(10);
    if (run.categoryRightsCursor) query = query.startAfter(run.categoryRightsCursor);
    const page = await tx.get(query);
    const plans = await Promise.all(page.docs.map(async account => {
      const actor = account.id;
      const plays = await tx.get(account.ref.collection("plays"));
      const missing = await Promise.all(plays.docs.map(async doc => {
        const player = doc.data() as QuestPlayer;
        const group = player.result?.group;
        const prize = group && run.categoryPrizes?.prizes[group];
        const slotId = player.slotId;
        if (!group || !slotId || prize?.kind !== "nanika_right") return null;
        const receipt = await tx.get(ref.collection("categoryPrizeClaims").doc(`${actor}_${slotId}`));
        return receipt.exists ? null : { receipt, slotId, group, prize };
      }));
      const claims = missing.filter((claim): claim is NonNullable<typeof claim> => claim !== null);
      const counts = new Map<(typeof claims)[number]["prize"]["tier"], number>();
      for (const { prize } of claims) counts.set(prize.tier, (counts.get(prize.tier) ?? 0) + 1);
      const grants = await Promise.all([...counts].map(([tier, count]) => grantNanikaRightPlan(tx, actor, tier, count)));
      return { actor, claims, grants };
    }));
    for (const { actor, claims, grants } of plans) {
      for (const grant of grants) grant();
      for (const { receipt, slotId, group, prize } of claims) {
        const requestId = `quest_category_${hash(JSON.stringify([ref.id, actor, slotId]))}`;
        tx.create(receipt.ref, { uid: actor, slotId, group, prize, choice: "nanika_right",
          requestId, claimedAt: Date.now(), automatic: true });
      }
    }
    const complete = page.size < 10;
    tx.update(ref, complete
      ? { categoryRightsState: "complete", categoryRightsCursor: FieldValue.delete() }
      : { categoryRightsCursor: page.docs[page.size - 1].id });
    return complete;
  });
}

export const finalizeEndedQuest = functions.region("us-east1").runWith({ timeoutSeconds: 540 })
  .pubsub.schedule("every 5 minutes").timeZone("Asia/Tokyo").onRun(async () => {
    const deadline = Date.now() + 240000;
    const pending = await runs.where("state", "in", ["published", "settling"]).limit(10).get();
    for (const snapshot of pending.docs) {
      if (Date.now() >= deadline) break;
      if (snapshot.get("state") === "settling" || Date.now() >= snapshot.get("endsAt")) {
        try {
          let complete = false;
          while (!complete && Date.now() < deadline) {
            const result = await finalizePage(snapshot.ref, false);
            if (result.waitingForHope) break;
            complete = result.complete;
          }
        } catch (error) {
          console.error("クエストの集計再開に失敗", snapshot.id, error instanceof Error ? error.message : "unknown");
        }
      }
    }
    const claims = await runs.where("categoryRightsState", "==", "pending").limit(10).get();
    for (const snapshot of claims.docs) {
      if (Date.now() >= deadline) break;
      try {
        while (Date.now() < deadline && !(await grantArchivedQuestCategoryRights(snapshot.ref))) {
          // The cursor advances in the same transaction as each page's receipts.
        }
      } catch (error) {
        console.error("クエストのガチャ権利の自動付与に失敗", snapshot.id, error instanceof Error ? error.message : "unknown");
      }
    }
    const removing = await deletions.where("state", "==", "deleting").limit(3).get();
    for (const snapshot of removing.docs) {
      if (Date.now() >= deadline) break;
      try { await finishDeletion(snapshot.id, snapshot.ref); }
      catch (error) { console.error("クエスト削除の再開失敗", snapshot.id, error instanceof Error ? error.message : "unknown"); }
    }
  });
