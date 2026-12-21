import { createHash } from "crypto";
import { Firestore, Timestamp, Transaction } from "firebase-admin/firestore";
import { https } from "firebase-functions/v1";

export const NIBUICHI_PREDICTIONS = ["bakuado", "nibuni", "nibuichi", "nibuzero"];
const PAGE_SIZE = 100;

export function nibuichiDate(now: Date = new Date(), yesterday = false): string {
  return new Date(now.getTime() + (3 - (yesterday ? 24 : 0)) * 3600000)
    .toISOString().slice(0, 10);
}

export function safeNibuichiInteger(value: unknown, label: string): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) {
    throw new https.HttpsError("failed-precondition", `${label}は0以上の安全な整数で指定してください`);
  }
  return value;
}

interface Participant {
  uid: string;
  prediction: string;
  sourceIds: string[];
  legacyDaily: boolean;
  legacyAllocation: number | null;
}

interface Settlement {
  date: string;
  result: string;
  totalRewardPoints: number;
  participantCount: number;
  winnerCount: number;
  allocationPoints: number;
  fingerprint: string;
}

function validUid(uid: unknown): uid is string {
  return typeof uid === "string" && uid.length > 0 && !uid.includes("/");
}

function fingerprint(participants: Participant[]): string {
  return createHash("sha256").update(JSON.stringify(participants)).digest("hex");
}

function isNibuichiHistory(value: FirebaseFirestore.DocumentData): boolean {
  return value.type === "nibuichi" || value.source === "nibuichi";
}

// Sources remain intact until every participant has been durably captured.
async function discover(db: Firestore, tx: Transaction, date: string, global: FirebaseFirestore.DocumentData) {
  const active = await tx.get(db.collection("nibuichi_user_predictions").where("date", "==", date));
  const archive = await tx.get(db.collection("nibuichi_user_predictions_archive").where("date", "==", date));
  const daily = await tx.get(db.collection("nibuichi_daily").doc(date).collection("predictions"));
  const histories = [
    ...(await tx.get(db.collection("pointHistory").where("date", "==", date))).docs,
    ...(await tx.get(db.collection("pointHistory").where("targetDate", "==", date))).docs,
  ].filter(doc => isNibuichiHistory(doc.data()));
  const participants = new Map<string, Participant>();
  let result = global.result;
  let total = global.rewardPoints === undefined ? 0 : global.rewardPoints;
  const oldResults = new Set(daily.docs.map(doc => doc.data().result).filter(value => value !== undefined));
  const oldTotals = new Set(daily.docs.map(doc => doc.data().rewardPoints).filter(value => value !== undefined));
  if (oldResults.size > 1 || oldTotals.size > 1) {
    throw new https.HttpsError("failed-precondition", "保存済みの日次配分が不整合です");
  }
  // A partially completed legacy run is authoritative, not today's edited settings.
  if (oldResults.size) result = [...oldResults][0];
  if (oldTotals.size) total = [...oldTotals][0];
  if (!NIBUICHI_PREDICTIONS.includes(result)) {
    throw new https.HttpsError("failed-precondition", "結果の値が不正です");
  }
  total = safeNibuichiInteger(total, "配布総額");
  const add = (uid: unknown, prediction: unknown) => {
    if (!validUid(uid) || typeof prediction !== "string" || !NIBUICHI_PREDICTIONS.includes(prediction)) {
      throw new https.HttpsError("failed-precondition", "予想スナップショットが不正です");
    }
    const previous = participants.get(uid);
    if (previous && previous.prediction !== prediction) {
      throw new https.HttpsError("failed-precondition", "同一ユーザーの予想が不整合です");
    }
    const participant = previous ?? { uid, prediction, sourceIds: [], legacyDaily: false, legacyAllocation: null };
    participants.set(uid, participant);
    return participant;
  };
  for (const doc of [...active.docs, ...archive.docs]) {
    const value = doc.data();
    const participant = add(value.uid, value.prediction);
    if (doc.ref.parent.id === "nibuichi_user_predictions") participant.sourceIds.push(doc.id);
  }
  for (const doc of daily.docs) {
    const value = doc.data();
    if (value.uid !== undefined && value.uid !== doc.id) {
      throw new https.HttpsError("failed-precondition", "保存済み日次結果のユーザーが不整合です");
    }
    const participant = add(value.uid ?? doc.id, value.prediction);
    participant.legacyDaily = true;
    if (value.perUserReward !== undefined) {
      participant.legacyAllocation = safeNibuichiInteger(value.perUserReward, "保存済み配分額");
    }
  }
  for (const doc of histories) {
    const value = doc.data();
    if (value.user !== undefined && value.userId !== undefined && value.user !== value.userId) {
      throw new https.HttpsError("failed-precondition", "既存履歴のユーザーが不整合です");
    }
    const uid = value.userId ?? value.user;
    if (!validUid(uid)) throw new https.HttpsError("failed-precondition", "既存履歴のユーザーが不正です");
    // Historical backfills may lack prediction; a positive hit payment implies the result.
    if (!participants.has(uid)) add(uid, value.prediction ?? result);
  }
  const list = [...participants.values()].sort((a, b) => a.uid.localeCompare(b.uid));
  for (const participant of list) participant.sourceIds.sort();
  const winnerCount = list.filter(value => value.prediction === result).length;
  return {
    participants: list,
    settlement: {
      date, result, totalRewardPoints: total, participantCount: list.length, winnerCount,
      allocationPoints: winnerCount ? Math.floor(total / winnerCount) : 0,
      fingerprint: fingerprint(list),
    } satisfies Settlement,
  };
}

async function capture(db: Firestore, date: string, deadline: number): Promise<boolean> {
  const ref = db.collection("nibuichi_daily").doc(date);
  const discovery = await db.runTransaction(async tx => {
    const job = await tx.get(ref);
    if (job.exists && job.data()!.settlementStatus !== undefined && job.data()!.settlementStatus !== "capturing") return null;
    const global = await tx.get(db.collection("nibuichi_global").doc(date));
    if (!global.exists) return null;
    const found = await discover(db, tx, date, global.data()!);
    if (job.data()?.settlementStatus === "capturing") {
      if (found.settlement.fingerprint !== job.data()!.fingerprint) {
        throw new https.HttpsError("failed-precondition", "精算中の参加者が変更されています");
      }
      found.settlement = job.data() as Settlement;
    } else {
      tx.set(ref, { ...found.settlement, settlementStatus: "capturing", startedAt: Timestamp.now() }, { merge: true });
    }
    return found;
  });
  if (!discovery) return (await ref.get()).exists;
  const captured = await ref.collection("settlementParticipants").get();
  const capturedUids = new Set(captured.docs.map(doc => doc.id));
  const pending = discovery.participants.filter(value => !capturedUids.has(value.uid));
  for (let offset = 0; offset < pending.length; offset += PAGE_SIZE) {
    if (Date.now() >= deadline) return true;
    const chunk = pending.slice(offset, offset + PAGE_SIZE);
    await db.runTransaction(async tx => {
      const job = await tx.get(ref);
      if (job.data()!.settlementStatus !== "capturing") return;
      const refs = chunk.map(value => ref.collection("settlementParticipants").doc(value.uid));
      const existing = await Promise.all(refs.map(value => tx.get(value)));
      chunk.forEach((value, index) => {
        if (!existing[index].exists) {
          const allocationPoints = value.legacyAllocation ??
            (value.prediction === discovery.settlement.result ? discovery.settlement.allocationPoints : 0);
          tx.create(refs[index], { ...value, allocationPoints, cleaned: false });
        }
      });
    });
  }
  await db.runTransaction(async tx => {
    const job = await tx.get(ref);
    if (job.data()!.settlementStatus !== "capturing") return;
    const participants = await tx.get(ref.collection("settlementParticipants"));
    if (participants.size !== job.data()!.participantCount) {
      throw new https.HttpsError("failed-precondition", "参加者の保存が未完了です");
    }
    tx.update(ref, { settlementStatus: "ready", frozenAt: Timestamp.now() });
  });
  return true;
}

async function pay(db: Firestore, date: string, uid: string, processingKind: "normal") {
  const jobRef = db.collection("nibuichi_daily").doc(date);
  const participantRef = jobRef.collection("settlementParticipants").doc(uid);
  const receiptRef = jobRef.collection("receipts").doc(uid);
  await db.runTransaction(async tx => {
    const receipt = await tx.get(receiptRef);
    if (receipt.exists) return;
    const job = (await tx.get(jobRef)).data()!;
    if (!["ready", "complete"].includes(job.settlementStatus)) {
      throw new https.HttpsError("failed-precondition", "精算スナップショットが未確定です");
    }
    const participant = (await tx.get(participantRef)).data()!;
    const dailyRef = jobRef.collection("predictions").doc(uid);
    const daily = await tx.get(dailyRef);
    const histories = [
      ...(await tx.get(db.collection("pointHistory").where("user", "==", uid))).docs,
      ...(await tx.get(db.collection("pointHistory").where("userId", "==", uid))).docs,
    ].filter(doc => {
      const value = doc.data();
      return isNibuichiHistory(value) && (value.date === date || value.targetDate === date);
    });
    const legacyHistoryIds = [...new Set(histories.map(doc => doc.id))];
    // Legacy daily writes preceded the payment batch. Treat ambiguous positive daily
    // records conservatively: never automatically reissue or reduce historical points.
    const legacy = legacyHistoryIds.length > 0 || (daily.exists && (daily.data()!.perUserReward ?? 0) > 0);
    const allocation = safeNibuichiInteger(participant.allocationPoints, "配分額");
    const credit = legacy ? 0 : allocation;
    const userRef = db.collection("users").doc(uid);
    const user = await tx.get(userRef);
    if (credit > 0 && !user.exists) throw new https.HttpsError("failed-precondition", "ユーザーが存在しません");
    const points = user.data()?.points;
    const balance = user.exists ? safeNibuichiInteger(points === undefined ? 0 : points, "残高") : 0;
    const nextBalance = safeNibuichiInteger(balance + credit, "付与後残高");
    const statsRef = db.collection("nibuichi_user_stats").doc(uid);
    const stats = (await tx.get(statsRef)).data() ?? {};
    const hit = participant.prediction === job.result;
    const countStats = !daily.exists && !legacyHistoryIds.length;
    const updatedStats: Record<string, number> = {};
    if (countStats) {
      for (const key of ["total", "hit", "weeklyTotal", "weeklyHit"]) {
        updatedStats[key] = safeNibuichiInteger(
          safeNibuichiInteger(stats[key] ?? 0, key) + (key.endsWith("Hit") || key === "hit" ? Number(hit) : 1), key);
      }
    }
    const now = Timestamp.now();
    const metadata = {
      date, targetDate: date, uid, prediction: participant.prediction, result: job.result,
      totalRewardPoints: job.totalRewardPoints, winnerCount: job.winnerCount,
      allocatedPoints: allocation, processingKind,
    };
    if (credit > 0) {
      tx.update(userRef, { points: nextBalance });
      const historyRef = db.collection("pointHistory").doc(`nibuichi-${date}-${uid}`);
      tx.create(historyRef, {
        ...metadata, id: historyRef.id, user: uid, userId: uid, type: "nibuichi",
        source: "nibuichi", reason: "ニブイチ的中",
        added: credit, createdAt: now,
      });
    }
    if (countStats) tx.set(statsRef, { ...updatedStats, updatedAt: now }, { merge: true });
    if (!daily.exists) {
      tx.create(dailyRef, {
        ...metadata, rewardPoints: job.totalRewardPoints, perUserReward: allocation, createdAt: now,
      });
    }
    tx.create(receiptRef, {
      ...metadata, creditedPoints: credit, legacyHistoryIds, legacyRecognized: legacy,
      statsCounted: countStats, createdAt: now,
    });
  });
}

async function cleanup(db: Firestore, date: string, uid: string) {
  const jobRef = db.collection("nibuichi_daily").doc(date);
  const participantRef = jobRef.collection("settlementParticipants").doc(uid);
  await db.runTransaction(async tx => {
    const participant = await tx.get(participantRef);
    if (participant.data()!.cleaned) return;
    const receipt = await tx.get(jobRef.collection("receipts").doc(uid));
    if (!receipt.exists) throw new https.HttpsError("failed-precondition", "受取未確定です");
    const ids = participant.data()!.sourceIds as string[];
    const sources = await Promise.all(ids.map(id => tx.get(db.collection("nibuichi_user_predictions").doc(id))));
    const archives = await Promise.all(ids.map(id => tx.get(db.collection("nibuichi_user_predictions_archive").doc(id))));
    sources.forEach((source, index) => {
      if (!source.exists) return;
      const value = source.data()!;
      if (value.date !== date || value.uid !== uid || value.prediction !== participant.data()!.prediction) {
        throw new https.HttpsError("failed-precondition", "退避対象の予想が変更されています");
      }
      if (archives[index].exists) {
        const archive = archives[index].data()!;
        if (archive.uid !== uid || archive.date !== date || archive.prediction !== value.prediction) {
          throw new https.HttpsError("failed-precondition", "保存済みの退避予想が不整合です");
        }
      } else {
        tx.create(archives[index].ref, { ...value, archivedAt: Timestamp.now() });
      }
      tx.delete(source.ref);
    });
    tx.update(participantRef, { cleaned: true });
  });
}

export async function settleNibuichiDate(db: Firestore, date: string, manual = false, deadline = Infinity) {
  if (date >= nibuichiDate()) throw new https.HttpsError("failed-precondition", "終了した対象日のみ精算できます");
  if (!await capture(db, date, deadline)) return { message: "昨日の結果が未登録のため終了", targetDate: date };
  const jobRef = db.collection("nibuichi_daily").doc(date);
  const job = (await jobRef.get()).data()!;
  if (!job.settlementStatus) return { message: "昨日の結果が未登録のため終了", targetDate: date };
  if (job.settlementStatus === "capturing") {
    return { message: `ニブイチ参加者保存継続中（対象日：${date}）`, targetDate: date, complete: false };
  }
  const pending = await jobRef.collection("settlementParticipants").where("cleaned", "==", false).limit(PAGE_SIZE).get();
  let failure: unknown;
  for (const participant of pending.docs) {
    if (Date.now() >= deadline) break;
    try {
      await pay(db, date, participant.id, "normal");
      await cleanup(db, date, participant.id);
    } catch (error) {
      failure ??= error;
    }
  }
  if (failure) throw failure;
  await db.runTransaction(async tx => {
    const current = await tx.get(jobRef);
    if (current.data()!.settlementStatus === "complete") return;
    const remaining = await tx.get(jobRef.collection("settlementParticipants").where("cleaned", "==", false).limit(1));
    if (!remaining.empty) return;
    tx.update(jobRef, { settlementStatus: "complete", completedAt: Timestamp.now() });
    tx.create(db.collection("systemLogs").doc(`nibuichi-${date}`), {
      type: "nibuichiDailyReset", executedAt: Timestamp.now(), targetDate: date,
      hitCount: job.winnerCount, manual,
    });
  });
  const complete = (await jobRef.get()).data()!.settlementStatus === "complete";
  return { message: complete ? `ニブイチ集計完了（対象日：${date}）` : `ニブイチ集計継続中（対象日：${date}）`,
    targetDate: date, complete };
}

async function drainNibuichiDates(db: Firestore, dates: string[], manual: boolean) {
  const deadline = Date.now() + 40000;
  let response;
  let failure: unknown;
  let pages = 0;
  for (const date of dates) {
    try {
      while (pages < 10) {
        pages++;
        response = await settleNibuichiDate(db, date, manual, deadline);
        if (response.complete !== false || Date.now() >= deadline) break;
      }
    } catch (error) {
      failure ??= error;
    }
    if (pages >= 10 || Date.now() >= deadline) break;
  }
  if (failure) throw failure;
  return response!;
}

export async function settlePendingNibuichi(db: Firestore, yesterday: string, manual = false) {
  const pending = await db.collection("nibuichi_daily").where("settlementStatus", "in", ["capturing", "ready"]).get();
  const dates = [...new Set([...pending.docs.map(doc => doc.id), yesterday])].sort();
  return drainNibuichiDates(db, dates, manual);
}

export async function continuePendingNibuichi(db: Firestore): Promise<void> {
  const pending = await db.collection("nibuichi_daily")
    .where("settlementStatus", "in", ["capturing", "ready"]).limit(10).get();
  const dates = pending.docs.map(doc => doc.id).filter(date => date < nibuichiDate()).sort();
  await drainNibuichiDates(db, dates, false);
}
