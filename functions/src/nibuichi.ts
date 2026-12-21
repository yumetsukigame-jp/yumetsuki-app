import * as admin from "firebase-admin";
import * as functions from "firebase-functions/v1";
import { getFirestore, Timestamp } from "firebase-admin/firestore";

import { nowJST } from "./common/date";
import { NIBUICHI_PREDICTIONS, nibuichiDate, settlePendingNibuichi, continuePendingNibuichi } from "./nibuichiSettlement";

if (!admin.apps.length) {
  admin.initializeApp();
}

const db = getFirestore();
const validPredictions = NIBUICHI_PREDICTIONS;

/* ============================================================
   ★ 自動：ニブイチ前日集計（v1 化）
============================================================ */
export const processNibuichiDaily = functions
  .region("us-east1")
  .pubsub.schedule("5 6 * * *")
  .timeZone("Asia/Tokyo")
  .onRun(async () => {
    await settlePendingNibuichi(db, nibuichiDate(new Date(), true));
  });

export const continueNibuichiDailySettlement = functions
  .region("us-east1")
  .pubsub.schedule("*/5 * * * *")
  .timeZone("Asia/Tokyo")
  .onRun(async () => {
    await continuePendingNibuichi(db);
  });

/* ============================================================
   ★ 手動：ニブイチ前日集計（v1 化）
============================================================ */
export const manualResetNibuichiDaily = functions
  .region("us-east1")
  .https.onCall(async (data, context) => {
    const adminUid = context.auth?.uid;
    if (!adminUid) {
      throw new functions.https.HttpsError(
        "unauthenticated",
        "ログインが必要です"
      );
    }
    const adminSnap = await db.collection("admins").doc(adminUid).get();
    if (!adminSnap.exists) {
      throw new functions.https.HttpsError(
        "permission-denied",
        "管理者のみ手動集計を実行できます"
      );
    }

    return settlePendingNibuichi(db, nibuichiDate(new Date(), true), true);
  });

/* ============================================================
   ★ 週間リセット（v1 化）
============================================================ */
export const resetWeeklyNibuichiStats = functions
  .region("us-east1")
  .pubsub.schedule("55 5 * * 2")
  .timeZone("Asia/Tokyo")
  .onRun(async () => {
    console.log("=== resetWeeklyNibuichiStats START ===");

    const now = nowJST();
    const year = now.getFullYear();
    const week = Math.ceil(
      ((now.getTime() - new Date(year, 0, 1).getTime()) / 86400000 +
        new Date(year, 0, 1).getDay() +
        1) /
        7
    );
    const archiveId = `${year}-Week${week}`;

    const snap = await db.collection("nibuichi_user_stats").get();

    const batch = db.batch();
    const archiveBatch = db.batch();

    for (const docSnap of snap.docs) {
      const data = docSnap.data();
      const uid = docSnap.id;

      const archiveRef = db
        .collection("nibuichi_weekly_archive")
        .doc(archiveId)
        .collection("users")
        .doc(uid);

      archiveBatch.set(archiveRef, {
        uid,
        weeklyTotal: data.weeklyTotal ?? 0,
        weeklyHit: data.weeklyHit ?? 0,
        total: data.total ?? 0,
        hit: data.hit ?? 0,
        archivedAt: Timestamp.now(),
      });

      batch.update(docSnap.ref, {
        weeklyTotal: 0,
        weeklyHit: 0,
      });
    }

    await archiveBatch.commit();
    await batch.commit();

    await db.collection("systemLogs").add({
      type: "weeklyNibuichiReset",
      executedAt: Timestamp.now(),
      archiveId,
    });

    console.log("=== resetWeeklyNibuichiStats END ===");
  });

/* ============================================================
   ★ ニブイチ：月次リセット（v1 化）
============================================================ */
export const resetNibuichiMonthly = functions
  .region("us-east1")
  .pubsub.schedule("55 5 2 * *")
  .timeZone("Asia/Tokyo")
  .onRun(async () => {
    console.log("=== resetNibuichiMonthly START ===");

    const snap = await db.collection("nibuichi_user_stats").get();
    const batch = db.batch();

    for (const docSnap of snap.docs) {
      batch.update(docSnap.ref, {
        monthlyTotal: 0,
        monthlyHit: 0,
        updatedAt: Timestamp.now(),
      });
    }

    await batch.commit();

    await db
      .collection("nibuichi_global_stats")
      .doc("stats")
      .set(
        {
          monthlyResetAt: Timestamp.now(),
        },
        { merge: true }
      );

    await db.collection("systemLogs").add({
      type: "monthlyReset",
      executedAt: Timestamp.now(),
    });

    console.log("=== resetNibuichiMonthly END ===");
  });

export const saveNibuichiPrediction = functions
  .region("us-east1")
  .https.onCall(async (data, context) => {
    const uid = context.auth?.uid;
    if (!uid) {
      throw new functions.https.HttpsError("unauthenticated", "ログインが必要です");
    }

    const prediction = data.prediction;
    if (!validPredictions.includes(prediction)) {
      throw new functions.https.HttpsError("invalid-argument", "予想の値が不正です");
    }

    const date = nibuichiDate();

    const ref = db
      .collection("nibuichi_user_predictions")
      .doc(`${uid}_${date}`);

    await db.runTransaction(async tx => {
      const snap = await tx.get(ref);
      const job = await tx.get(db.collection("nibuichi_daily").doc(date));
      if (date !== nibuichiDate() || job.data()?.settlementStatus) {
        throw new functions.https.HttpsError("failed-precondition", "予想受付期間が終了しました");
      }
      if (snap.exists) {
        throw new functions.https.HttpsError("already-exists", "本日はすでに予想済みです");
      }
      tx.create(ref, { uid, date, prediction, fixed: false, createdAt: Timestamp.now() });
    });

    return { message: "予想を保存しました" };
  });

export const submitNibuichiResult = functions
  .region("us-east1")
  .https.onCall(async (data, context) => {
    const uid = context.auth?.uid;
    if (!uid) {
      throw new functions.https.HttpsError("unauthenticated", "ログインが必要です");
    }

    const result = data.result;
    const rewardPoints = data.rewardPoints === undefined ? 0 : data.rewardPoints;

    const adminSnap = await db.collection("admins").doc(uid).get();
    if (!adminSnap.exists) {
      throw new functions.https.HttpsError(
        "permission-denied",
        "管理者のみ結果を登録できます"
      );
    }

    if (!validPredictions.includes(result)) {
      throw new functions.https.HttpsError("invalid-argument", "結果の値が不正です");
    }
    if (typeof rewardPoints !== "number" || !Number.isSafeInteger(rewardPoints) || rewardPoints < 0) {
      throw new functions.https.HttpsError("invalid-argument", "配布総額は0以上の安全な整数で指定してください");
    }
    const date = nibuichiDate();

    const ref = db.collection("nibuichi_global").doc(date);

    await db.runTransaction(async tx => {
      const job = await tx.get(db.collection("nibuichi_daily").doc(date));
      if (date !== nibuichiDate() || job.data()?.settlementStatus) {
        throw new functions.https.HttpsError("failed-precondition", "確定済みの配分は変更できません");
      }
      tx.set(ref, { date, result, rewardPoints, processed: true, updatedAt: Timestamp.now() }, { merge: true });
    });

    return { message: "今日の結果を登録しました" };
  });

export const editNibuichiGlobalStats = functions
  .region("us-east1")
  .https.onCall(async (data, context) => {
    const uid = context.auth?.uid;
    if (!uid) {
      throw new functions.https.HttpsError("unauthenticated", "ログインが必要です");
    }

    const adminSnap = await db.collection("admins").doc(uid).get();
    if (!adminSnap.exists) {
      throw new functions.https.HttpsError(
        "permission-denied",
        "管理者のみ総合戦績を更新できます"
      );
    }

    const { win, draw, lose, bakuado } = data;
    const values = [win, draw, lose, bakuado];
    if (
      values.some(
        (value) =>
          typeof value !== "number" ||
          !Number.isFinite(value) ||
          !Number.isInteger(value) ||
          value < 0
      )
    ) {
      throw new functions.https.HttpsError(
        "invalid-argument",
        "勝・分・敗・爆アドは0以上の整数で指定してください"
      );
    }

    await db.collection("nibuichi_global_stats").doc("stats").set(
      {
        win,
        draw,
        lose,
        bakuado,
        updatedAt: Timestamp.now(),
      },
      { merge: true }
    );

    return { message: "総合戦績を更新しました" };
  });

export const getNibuichiUserStats = functions
  .region("us-east1")
  .https.onCall(async (data, context) => {
    const uid = context.auth?.uid;
    if (!uid) {
      throw new functions.https.HttpsError("unauthenticated", "ログインが必要です");
    }

    const today = nibuichiDate();

    const statsRef = db.collection("nibuichi_user_stats").doc(uid);
    const statsSnap = await statsRef.get();
    const stats = statsSnap.exists ? statsSnap.data() : { total: 0, hit: 0 };

    const predRef = db
      .collection("nibuichi_user_predictions")
      .doc(`${uid}_${today}`);
    const predSnap = await predRef.get();
    const todayPrediction = predSnap.exists ? predSnap.data() : null;

    const globalStatsRef = db.collection("nibuichi_global_stats").doc("stats");
    const globalStatsSnap = await globalStatsRef.get();
    const global = globalStatsSnap.exists
      ? globalStatsSnap.data()
      : { win: 0, draw: 0, lose: 0, bakuado: 0 };

    const todayResultRef = db.collection("nibuichi_global").doc(today);
    const todayResultSnap = await todayResultRef.get();
    const todayResult = todayResultSnap.exists ? todayResultSnap.data() : null;

    return {
      stats,
      todayPrediction,
      global,
      todayResult,
    };
  });
