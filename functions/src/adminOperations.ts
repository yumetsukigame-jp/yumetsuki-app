import * as admin from "firebase-admin";
import * as functions from "firebase-functions/v1";
import { createHash } from "node:crypto";
import { FieldPath, getFirestore, Timestamp } from "firebase-admin/firestore";
import { restoreNanikaShippingPlan } from "./nanikaGacha";
import { grantNanikaRightPlan, nanikaRightCount } from "./nanikaGachaRights";
import { NANIKA_TIERS } from "./nanikaGachaTypes";
import { nanikaGrantReasonError } from "./adminNanikaRightValidation";

if (!admin.apps.length) admin.initializeApp();
const db = getFirestore();
type Tx = FirebaseFirestore.Transaction;

function fail(message: string, code: functions.https.FunctionsErrorCode = "failed-precondition"): never {
  throw new functions.https.HttpsError(code, message);
}
function input(raw: unknown, keys: string[]) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) fail("入力形式が不正です", "invalid-argument");
  const data = raw as Record<string, unknown>;
  if (Object.keys(data).some(key => !keys.includes(key))) fail("指定できない入力項目があります", "invalid-argument");
  return data;
}
function id(raw: unknown) {
  if (typeof raw !== "string" || !raw || raw.length > 250 || raw.includes("/")) fail("IDが不正です", "invalid-argument");
  return raw;
}
function points(raw: unknown) {
  if (typeof raw !== "number" || !Number.isSafeInteger(raw) || raw < 0) fail("ポイントは0以上の整数で指定してください", "invalid-argument");
  return raw;
}
function callable(handler: (raw: unknown, actor: string) => Promise<unknown>) {
  return functions.region("us-east1").https.onCall(async (raw, context) => {
    const actor = context.auth?.uid;
    if (!actor) fail("ログインしてください", "unauthenticated");
    if (!(await db.doc(`admins/${actor}`).get()).exists) fail("管理者のみ実行できます", "permission-denied");
    try { return await handler(raw, actor); }
    catch (error) {
      if (error instanceof functions.https.HttpsError) throw error;
      console.error("管理者のポイント・発送操作に失敗しました", error);
      throw new functions.https.HttpsError("internal", "処理を確認できませんでした。同じ内容で再試行してください");
    }
  });
}

export const adminEditUserPoints = callable(async (raw, actor) => {
  const data = input(raw, ["uid", "requestId", "points", "expectedPoints", "recordHistory", "reason"]);
  const uid = id(data.uid), requestId = id(data.requestId), next = points(data.points), expected = points(data.expectedPoints);
  if (typeof data.recordHistory !== "boolean") fail("履歴の記録有無を選んでください", "invalid-argument");
  const reason = typeof data.reason === "string" ? data.reason.trim() : "";
  if (reason.length > 200 || (data.recordHistory && !reason)) fail("増減理由を1〜200文字で入力してください", "invalid-argument");
  const receiptRef = db.collection("adminPointEdits").doc(createHash("sha256").update(`${actor}\0${requestId}`).digest("hex"));
  return db.runTransaction(async tx => {
    const userRef = db.doc(`users/${uid}`);
    const [user, receipt] = await Promise.all([tx.get(userRef), tx.get(receiptRef)]);
    if (!user.exists) fail("ユーザーが見つかりません", "not-found");
    if (receipt.exists) {
      if (receipt.get("uid") !== uid || receipt.get("points") !== next || receipt.get("expectedPoints") !== expected ||
        receipt.get("recordHistory") !== data.recordHistory || receipt.get("reason") !== reason) fail("前回と同じ内容で再試行してください", "already-exists");
      return { points: points(user.get("points")), delta: receipt.get("delta"), replay: true };
    }
    const balance = points(user.get("points") ?? 0);
    if (balance !== expected) fail("残高が更新されています。再取得してから編集してください", "aborted");
    const delta = next - balance, now = Timestamp.now();
    tx.update(userRef, { points: next });
    tx.create(receiptRef, { uid, actorUid: actor, points: next, expectedPoints: expected, delta,
      recordHistory: data.recordHistory, reason, createdAt: now });
    if (data.recordHistory && delta) tx.create(db.collection("pointHistory").doc(`admin_${receiptRef.id}`), {
      userId: uid, source: "admin-edit", added: delta, reason, previousPoints: balance, pointsAfter: next, actorUid: actor, createdAt: now,
    });
    return { points: next, delta, replay: false };
  });
});

export const adminGetUserNanikaRights = callable(async raw => {
  const data = input(raw, ["uid"]), uid = id(data.uid);
  const [user, rights] = await Promise.all([db.doc(`users/${uid}`).get(), db.doc(`nanikaGachaRights/${uid}`).get()]);
  if (!user.exists) fail("ユーザーが見つかりません", "not-found");
  return { uid, items: NANIKA_TIERS.map(tier => ({ tier: tier.id, remainingRights: nanikaRightCount(rights, tier.id) })) };
});

export const adminGrantNanikaRight = callable(async (raw, actor) => {
  const data = input(raw, ["uid", "tier", "requestId", "confirmed", "reason"]);
  const uid = id(data.uid), requestId = id(data.requestId);
  const tier = NANIKA_TIERS.find(tier => tier.id === data.tier)?.id;
  if (!tier || data.confirmed !== true) fail("ガチャと1回分の付与を確認してください", "invalid-argument");
  const reasonError = nanikaGrantReasonError(data.reason);
  if (reasonError) fail(reasonError, "invalid-argument");
  const reason = typeof data.reason === "string" ? data.reason.trim() : "";
  const receiptRef = db.collection("adminNanikaRightGrants").doc(createHash("sha256").update(`${actor}\0${requestId}`).digest("hex"));
  return db.runTransaction(async tx => {
    const [receipt, user, rights] = await Promise.all([tx.get(receiptRef), tx.get(db.doc(`users/${uid}`)),
      tx.get(db.doc(`nanikaGachaRights/${uid}`))]);
    if (receipt.exists) {
      if (receipt.get("uid") !== uid || receipt.get("tier") !== tier || receipt.get("reason") !== reason) fail("同じ対象・ガチャ・理由で再試行してください", "already-exists");
      return { remainingRights: receipt.get("remainingRights"), replay: true };
    }
    if (!user.exists) fail("ユーザーが見つかりません", "not-found");
    const previousRights = nanikaRightCount(rights, tier), grant = await grantNanikaRightPlan(tx, uid, tier);
    const remainingRights = previousRights + 1;
    const record = { actorUid: actor, uid, tier, count: 1, requestId, reason, previousRights, remainingRights,
      source: "admin-grant", createdAt: Timestamp.now() };
    grant();
    tx.create(receiptRef, record);
    tx.create(db.collection("nanikaGachaAudit").doc(`admin_right_${receiptRef.id}`), record);
    return { remainingRights, replay: false };
  });
});

async function shippingState(tx: Tx, data: Record<string, unknown>) {
  const documentId = id(data.id);
  const collection = ({ pending: "shippingPending", done: "shippingDone", legacy: "selectedRewards", history: "shippingHistory" } as Record<string, string>)[String(data.source)];
  if (!collection) fail("この履歴は操作できません", "invalid-argument");
  const original = await tx.get(db.collection(collection).doc(documentId));
  const requestId = original.exists ? id(original.get("requestId") ?? documentId) : id(data.requestId);
  if (data.requestId !== requestId) fail("申請の情報が変更されています", "aborted");
  const cancellationRef = db.collection("shippingCancellations").doc(requestId);
  const [cancellation, done, pending, legacy, history] = await Promise.all([
    tx.get(cancellationRef), tx.get(db.collection("shippingDone").doc(requestId)),
    tx.get(db.collection("shippingPending").doc(requestId)), tx.get(db.collection("selectedRewards").doc(requestId)),
    tx.get(db.collection("shippingHistory").doc(requestId)),
  ]);
  const record = original.exists ? original.data()! : pending.exists ? pending.data()! : legacy.exists ? legacy.data()! : done.data();
  if (!record && !cancellation.exists) fail("発送申請が見つかりません", "not-found");
  const uid = record ? id(record.uid ?? (collection === "selectedRewards" ? documentId : undefined)) : cancellation.get("uid");
  if (uid !== data.uid) fail("申請のユーザーが変更されています", "aborted");
  const alias = await tx.get(db.collection("selectedRewards").doc(uid));
  const matchingAlias = alias.exists && alias.get("requestId") === requestId ? alias : null;
  return { original, requestId, cancellationRef, cancellation, done, pending, legacy, history, matchingAlias, record, uid };
}

export const adminCancelShipping = callable(async (raw, actor) => {
  const data = input(raw, ["id", "source", "requestId", "uid", "refundPoints", "refundRight", "confirmed"]);
  if (data.confirmed !== true) fail("キャンセルの確認が必要です", "invalid-argument");
  const rightChoice = data.refundRight === "original" ? "original" : NANIKA_TIERS.find(tier => tier.id === data.refundRight)?.id;
  if (data.refundRight !== undefined && (!rightChoice || data.refundPoints !== undefined)) {
    fail("返還ポイントまたはガチャ権利のどちらか一方を指定してください", "invalid-argument");
  }
  const refund = rightChoice ? 0 : points(data.refundPoints);
  return db.runTransaction(async tx => {
    const state = await shippingState(tx, data);
    const { requestId, uid, record, cancellation, cancellationRef, done } = state;
    if (cancellation.exists) {
      if (cancellation.get("refundPoints") !== refund || cancellation.get("refundRightChoice") !== rightChoice) {
        fail("すでに別の内容でキャンセル済みです", "already-exists");
      }
      return { refundPoints: refund, ...(rightChoice ? { refundRightTier: cancellation.get("refundRightTier") } : {}),
        stockRestored: cancellation.get("stockRestored") === true, replay: true };
    }
    if (done.exists || state.history.get("shipped") === true || ["done", "cancelled"].includes(state.history.get("status")) ||
      record!.shipped === true || record!.status === "done" || record!.status === "cancelled") fail("発送済み・キャンセル済みの申請はキャンセルできません");
    const userRef = db.doc(`users/${uid}`), user = await tx.get(userRef);
    if (!user.exists) fail("ユーザーが見つかりません", "not-found");
    const balance = rightChoice ? 0 : points(user.get("points") ?? 0);
    if (!Number.isSafeInteger(balance + refund)) fail("ポイント残高が上限を超えます");
    const redemption = await tx.get(db.collection("rewardRedemptions").doc(requestId));
    const imageId = record!.nanikaImageId ?? (typeof record!.image === "string" ? record!.image.match(/^\/api\/nanika-gacha\/images\/([a-zA-Z0-9_-]+)$/)?.[1] : null);
    const adjustable = imageId || record!.source === "nanika-gacha" || record!.source === "neraiuchi" ||
      requestId.startsWith("gacha_") || String(record!.name).includes("（ガチャ）");
    if (!rightChoice) {
      const fixedCost = redemption.exists ? points(redemption.get("cost")) : points(record!.cost);
      if ((record!.source === "quest" && refund !== 0) || ((!adjustable || redemption.exists) && refund !== fixedCost)) fail("通常の商品交換は消費したポイント数で返還してください");
    }
    if (redemption.exists && (redemption.get("uid") !== uid || redemption.get("rewardId") !== record!.rewardId)) fail("商品交換の記録が一致しません");
    const nanikaRestore = imageId ? await restoreNanikaShippingPlan(tx, id(imageId), requestId, uid) : null;
    const rightTier = rightChoice === "original" ? nanikaRestore?.originalTier : rightChoice;
    if (rightChoice && !rightTier) fail("元のガチャの種類を確認できません。付与する種類を指定してください");
    const grantRight = rightTier ? await grantNanikaRightPlan(tx, uid, rightTier) : null;
    let restore: (() => void) | null = null;
    let stockRestored = false;
    if (nanikaRestore) {
      restore = () => nanikaRestore.restore(refund, rightTier);
      stockRestored = true;
    } else if (!adjustable && typeof record!.rewardId === "string" && record!.rewardId) {
      const reward = await tx.get(db.collection("rewards").doc(id(record!.rewardId)));
      if (reward.exists) {
        const stock = points(reward.get("stock"));
        if (!Number.isSafeInteger(stock + 1)) fail("在庫数が上限を超えます");
        restore = () => tx.update(reward.ref, { stock: stock + 1 });
        stockRestored = true;
      }
    }
    const now = Timestamp.now();
    const result = { ...record, uid, requestId, status: "cancelled", shipped: false, cancelledAt: now,
      refundPoints: refund, ...(rightTier ? { refundRightTier: rightTier, refundRightChoice: rightChoice } : {}),
      stockRestored, cancelledBy: actor };
    if (!rightChoice) tx.update(userRef, { points: balance + refund });
    grantRight?.();
    restore?.();
    tx.create(cancellationRef, result);
    tx.set(db.collection("shippingHistory").doc(requestId), result);
    const mirrors = [state.original.ref, state.pending.ref, state.legacy.ref, ...(state.matchingAlias ? [state.matchingAlias.ref] : [])];
    for (const ref of new Map(mirrors.map(ref => [ref.path, ref])).values()) {
      if (ref.path !== `shippingHistory/${requestId}`) tx.delete(ref);
    }
    if (refund) tx.create(db.collection("pointHistory").doc(`shipping_cancel_${requestId}`), {
      userId: uid, source: "shipping-cancel", added: refund, requestId,
      reason: `発送申請キャンセル：${String(record!.name ?? record!.rewardName ?? "景品")}`,
      previousPoints: balance, pointsAfter: balance + refund, actorUid: actor, createdAt: now,
    });
    return { refundPoints: refund, ...(rightTier ? { refundRightTier: rightTier } : {}), stockRestored, replay: false };
  });
});

export const adminSetShippingStatus = callable(async (raw, actor) => {
  const data = input(raw, ["id", "source", "requestId", "uid", "shipped"]);
  if (typeof data.shipped !== "boolean") fail("発送状態が不正です", "invalid-argument");
  return db.runTransaction(async tx => {
    const state = await shippingState(tx, data);
    if (state.cancellation.exists || state.history.get("status") === "cancelled") fail("キャンセル済みの申請は再発送できません");
    const { requestId, record, uid } = state;
    if (!data.shipped && !state.done.exists && record!.status !== "done" && record!.shipped !== true) return { shipped: false };
    if (data.shipped && state.done.exists) return { shipped: true };
    const value = { ...record, uid, requestId, status: data.shipped ? "done" : "pending",
      shipped: data.shipped, shippedAt: data.shipped ? Timestamp.now() : null, updatedBy: actor };
    tx.set(db.collection(data.shipped ? "shippingDone" : "shippingPending").doc(requestId), value);
    tx.set(state.legacy.ref, value);
    if (state.matchingAlias) tx.set(state.matchingAlias.ref, value);
    if (state.original.ref.parent.id === "selectedRewards" && state.original.id !== requestId) tx.set(state.original.ref, value);
    if (data.shipped) {
      tx.delete(state.pending.ref);
      tx.set(db.collection("shippingHistory").doc(requestId), value);
    } else {
      tx.delete(state.done.ref);
      tx.delete(db.collection("shippingHistory").doc(requestId));
    }
    if (state.original.id !== requestId && state.original.ref.parent.id !== "selectedRewards") tx.delete(state.original.ref);
    return { shipped: data.shipped };
  });
});

export const adminGetPointHistory = callable(async raw => {
  const data = input(raw, ["uid", "cursor"]);
  const uid = id(data.uid);
  let cursor: { seconds: number; nanoseconds: number; id: string } | null = null;
  if (data.cursor !== undefined) {
    const value = input(data.cursor, ["seconds", "nanoseconds", "id"]);
    cursor = { seconds: points(value.seconds), nanoseconds: points(value.nanoseconds), id: id(value.id) };
    if (cursor.seconds > 253402300799 || cursor.nanoseconds >= 1000000000) fail("履歴の位置が不正です", "invalid-argument");
  }
  const pages = await Promise.all(["userId", "user"].map(field => {
    let query = db.collection("pointHistory").where(field, "==", uid).orderBy("createdAt", "desc").orderBy(FieldPath.documentId(), "desc").limit(51);
    if (cursor) query = query.startAfter(new Timestamp(cursor.seconds, cursor.nanoseconds), cursor.id);
    return query.get();
  }));
  const documents = [...new Map(pages.flatMap(page => page.docs).map(doc => [doc.id, doc])).values()];
  const date = (value: unknown) => value instanceof Timestamp ? value.toMillis() : 0;
  documents.sort((a, b) => {
    const first = a.get("createdAt") as Timestamp, second = b.get("createdAt") as Timestamp;
    return second.seconds - first.seconds || second.nanoseconds - first.nanoseconds || (a.id < b.id ? 1 : a.id > b.id ? -1 : 0);
  });
  const selected = documents.slice(0, 50);
  const codes = [...new Set(selected.map(doc => doc.get("code")).filter((code): code is string => typeof code === "string" && !!code && !code.includes("/") && code.length <= 250))];
  const codeDocs = codes.length ? await db.getAll(...codes.map(code => db.collection("validCodes").doc(code))) : [];
  const types = new Map(codeDocs.map(doc => [doc.id, doc.get("type")]));
  const last = selected[selected.length - 1];
  const nonnegative = (value: unknown) => typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : null;
  const targetDate = (doc: FirebaseFirestore.DocumentSnapshot) => {
    const value = doc.get("date") ?? doc.get("targetDate");
    if (typeof value === "string" && /^\d{4}-\d{2}-\d{2}$/.test(value)) return value;
    return doc.id.startsWith("nibuichi-backfill-") ? doc.id.match(/\d{4}-\d{2}-\d{2}/)?.[0] ?? null : null;
  };
  const nibuichi = (doc: FirebaseFirestore.DocumentSnapshot) => doc.get("source") === "nibuichi" || doc.get("type") === "nibuichi";
  const dates = [...new Set(selected.filter(nibuichi).map(targetDate).filter((date): date is string => date !== null))];
  const daily = dates.length ? await db.getAll(...dates.map(date => db.doc(`nibuichi_daily/${date}/predictions/${uid}`))) : [];
  const allocations = new Map(dates.map((date, index) => [date, daily[index]]));
  return { items: selected.map(doc => ({
    id: doc.id, added: typeof doc.get("added") === "number" ? doc.get("added") : 0, createdAt: date(doc.get("createdAt")),
    source: doc.get("source") ?? (nibuichi(doc) ? "nibuichi" : null), code: doc.get("code") ?? null, type: doc.get("type") ?? types.get(doc.get("code")) ?? null,
    reason: doc.get("reason") ?? null, pointsAfter: doc.get("pointsAfter") ?? null,
    ...(nibuichi(doc) ? { date: targetDate(doc),
      totalRewardPoints: nonnegative(doc.get("totalRewardPoints")) ?? nonnegative(allocations.get(targetDate(doc) ?? "")?.get("rewardPoints")),
      winnerCount: nonnegative(doc.get("winnerCount")),
      allocatedPoints: nonnegative(doc.get("allocatedPoints")) ?? nonnegative(allocations.get(targetDate(doc) ?? "")?.get("perUserReward")),
      processingKind: ["normal", "backfill", "correction"].includes(doc.get("processingKind")) ? doc.get("processingKind") : null } : {}),
  })), nextCursor: last && (documents.length > 50 || pages.some(page => page.size === 51))
    ? { seconds: last.get("createdAt").seconds, nanoseconds: last.get("createdAt").nanoseconds, id: last.id } : null };
});
