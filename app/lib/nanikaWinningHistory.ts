import { FieldPath, Timestamp, type Firestore } from "firebase-admin/firestore";
import { NANIKA_TIERS, type NanikaTier } from "../../functions/src/nanikaGachaTypes";
import type { NanikaWinningEntry, NanikaWinningPage } from "./nanikaWinningHistoryTypes";

import { nanikaWinningPrize } from "./nanikaWinningPrize";

const PAGE_SIZE = 20;
const JST = 9 * 60 * 60 * 1000;
type Cursor = { version: 1; tier: NanikaTier; asOf: number; lastAt: number; lastId: string };
type HistoryQuery = { tier: NanikaTier; cursor?: Cursor };
export class NanikaWinningRequestError extends Error {
  constructor(message: string, readonly status = 400) { super(message); }
}

// Same local time one calendar month earlier in Japan; clamp month-end dates.
export function nanikaWinningSince(now: number): number {
  const date = new Date(now + JST);
  const lastDay = new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), 0)).getUTCDate();
  return Date.UTC(date.getUTCFullYear(), date.getUTCMonth() - 1, Math.min(date.getUTCDate(), lastDay),
    date.getUTCHours(), date.getUTCMinutes(), date.getUTCSeconds(), date.getUTCMilliseconds()) - JST;
}

export function parseNanikaWinningQuery(params: URLSearchParams, now = Date.now()): HistoryQuery {
  const tier = NANIKA_TIERS.find(item => item.id === params.get("tier"))?.id;
  if (!tier || [...params.keys()].some(key => key !== "tier" && key !== "cursor")) {
    throw new NanikaWinningRequestError("当選履歴のカテゴリー・指定が不正です。");
  }
  const token = params.get("cursor");
  if (token === null) return { tier };
  try {
    if (token.length > 512 || !/^[a-zA-Z0-9_-]+$/.test(token)) throw Error();
    const c = JSON.parse(Buffer.from(token, "base64url").toString("utf8")) as Cursor;
    const since = Math.max(nanikaWinningSince(now), nanikaWinningSince(c.asOf));
    if (c.version !== 1 || c.tier !== tier || !Number.isSafeInteger(c.asOf) || c.asOf > now ||
        c.asOf < nanikaWinningSince(now) || !Number.isSafeInteger(c.lastAt) || c.lastAt < since || c.lastAt > c.asOf ||
        typeof c.lastId !== "string" || !/^[a-zA-Z0-9_-]{1,100}$/.test(c.lastId)) throw Error();
    return { tier, cursor: c };
  } catch {
    throw new NanikaWinningRequestError("続きの当選履歴を取得できません。最新の履歴に更新してください。");
  }
}

export async function listNanikaWinningHistory(db: Firestore, { tier, cursor }: HistoryQuery, now = Date.now()): Promise<NanikaWinningPage> {
  const asOf = cursor?.asOf ?? now;
  // Even a long-lived cursor must never extend the public window into older history.
  const since = Math.max(nanikaWinningSince(now), nanikaWinningSince(asOf));
  let query = db.collection("nanikaGachaReceipts").where("tier", "==", tier)
    .where("acceptedAt", ">=", Timestamp.fromMillis(since)).where("acceptedAt", "<=", Timestamp.fromMillis(asOf))
    .orderBy("acceptedAt", "desc").orderBy(FieldPath.documentId(), "desc");
  if (cursor) query = query.startAfter(Timestamp.fromMillis(cursor.lastAt), cursor.lastId);
  const snapshot = await query.select("uid", "name", "imageId", "acceptedAt", "deadline", "choice", "automatic",
    "shippingCancelled", "cancellationPoints", "cancellationRightTier", "exchangePoints").limit(PAGE_SIZE + 1).get();
  const records = snapshot.docs.slice(0, PAGE_SIZE);
  const uids = [...new Set(records.map(record => record.get("uid"))
    .filter((uid): uid is string => typeof uid === "string" && !!uid && !uid.includes("/")))];
  const shipping = records.filter(record => record.get("choice") === "shipping" && record.get("shippingCancelled") !== true);
  // Both joins are bounded by this page. Never read all users or all shipping records.
  const [users, shipped] = await Promise.all([
    uids.length ? db.getAll(...uids.map(uid => db.doc(`users/${uid}`)), { fieldMask: ["displayName"] }) : [],
    shipping.length ? db.getAll(...shipping.map(record => db.doc(`shippingDone/${record.id}`)), { fieldMask: ["shipped", "status"] }) : [],
  ]);
  const names = new Map(users.map(user => [user.id, user.get("displayName")]));
  const shippedIds = new Set(shipped.filter(doc => doc.exists && (doc.get("shipped") === true || doc.get("status") === "done")).map(doc => doc.id));
  const items: NanikaWinningEntry[] = records.map(record => {
    const choice = record.get("choice");
    const status = record.get("shippingCancelled") === true
      ? (record.get("cancellationRightTier") ? "shipping_cancelled_right" : "shipping_cancelled") : choice === "points" ? "points" :
      choice === "shipping" ? (shippedIds.has(record.id) ? "shipped" : "shipping_requested") : "pending";
    const nickname = names.get(record.get("uid"));
    const points = record.get(status === "shipping_cancelled" ? "cancellationPoints" : "exchangePoints");
    const deadline = record.get("deadline");
    return {
      id: record.id, ...nanikaWinningPrize(record.get("name"), record.get("imageId"), tier),
      nickname: typeof nickname === "string" && nickname.trim() ? nickname.trim() : "ニックネーム未登録",
      acceptedAt: record.get("acceptedAt").toMillis(), status,
      points: (status === "points" || status === "shipping_cancelled") && Number.isSafeInteger(points) && points >= 0 ? points : null,
      automatic: record.get("automatic") === true,
      expired: status === "pending" && deadline instanceof Timestamp && deadline.toMillis() <= now,
    };
  });
  const last = records[records.length - 1];
  return {
    items, since, asOf,
    nextCursor: snapshot.size > PAGE_SIZE ? Buffer.from(JSON.stringify({ version: 1, tier, asOf,
      lastAt: last.get("acceptedAt").toMillis(), lastId: last.id } satisfies Cursor)).toString("base64url") : null,
  };
}
