/* eslint-disable @typescript-eslint/no-require-imports -- Standalone Firestore transaction mocks, no live access. */
const { test } = require("node:test");
const assert = require("node:assert/strict");
const Module = require("node:module");

const targetDate = "2026-12-04";
const jobPath = `nibuichi_daily/${targetDate}`;
let records, chain, failure, maximumWrites, readHook, retryTransaction;
const copy = value => structuredClone(value);
class Ref {
  constructor(path) {
    this.path = path;
    this.id = path.split("/").at(-1);
    this.parent = { id: path.split("/").at(-2) };
  }
  async get() { return snapshot(this); }
  collection(name) { return new Query(`${this.path}/${name}`); }
}
function snapshot(ref) {
  const value = records.has(ref.path) ? copy(records.get(ref.path)) : undefined;
  return { ref, id: ref.id, exists: value !== undefined, data: () => value };
}
class Query {
  constructor(path, filters = [], maximum = Infinity) { Object.assign(this, { path, filters, maximum }); }
  doc(id) { return new Ref(`${this.path}/${id}`); }
  where(key, op, value) { return new Query(this.path, [...this.filters, [key, op, value]], this.maximum); }
  limit(maximum) { return new Query(this.path, this.filters, maximum); }
  async get() {
    const docs = [...records.keys()].filter(path =>
      path.startsWith(`${this.path}/`) && !path.slice(this.path.length + 1).includes("/"))
      .sort().map(path => snapshot(new Ref(path))).filter(doc =>
        this.filters.every(([key, op, value]) => {
          if (op === "==") return doc.data()[key] === value;
          if (op === "in") return value.includes(doc.data()[key]);
          throw Error(`Unsupported ${op}`);
        })).slice(0, this.maximum);
    return { docs, size: docs.length, empty: docs.length === 0 };
  }
}
class Transaction {
  constructor() { this.writes = []; }
  async get(ref) {
    assert.equal(this.writes.length, 0, "All transaction reads precede writes");
    if (readHook) readHook(ref);
    return ref.get();
  }
  set(ref, data, options) { this.writes.push(["set", ref, data, options]); }
  create(ref, data) { this.writes.push(["create", ref, data]); }
  update(ref, data) { this.writes.push(["update", ref, data]); }
  delete(ref) { this.writes.push(["delete", ref]); }
  commit() {
    maximumWrites = Math.max(maximumWrites, this.writes.length);
    assert.ok(this.writes.length <= 500, "Firestore write limit");
    const fault = failure?.(this.writes);
    if (fault === "before") throw Error("Injected commit failure");
    const next = new Map(records);
    for (const [operation, ref, data, options] of this.writes) {
      if (operation === "create") assert.ok(!next.has(ref.path), `Duplicate create ${ref.path}`);
      if (operation === "update") assert.ok(next.has(ref.path), `Missing update ${ref.path}`);
      if (operation === "delete") next.delete(ref.path);
      else next.set(ref.path, copy(operation === "update" || options?.merge
        ? { ...next.get(ref.path), ...data } : data));
    }
    records = next;
    if (fault === "after") throw Error("Injected unknown commit outcome");
  }
}
const db = {
  collection: path => new Query(path),
  runTransaction(callback) {
    const result = chain.then(async () => {
      let tx = new Transaction();
      let value = await callback(tx);
      if (retryTransaction?.(tx.writes)) {
        retryTransaction = undefined;
        tx = new Transaction();
        value = await callback(tx);
      }
      tx.commit();
      return value;
    });
    chain = result.catch(() => {});
    return result;
  },
};
class HttpsError extends Error {
  constructor(code, message) { super(message); this.code = code; }
}
const builder = {
  https: { onCall: handler => ({ run: handler }) },
  pubsub: { schedule: cron => ({ timeZone: () => ({ onRun: handler => ({ run: handler, schedule: cron }) }) }) },
};
const load = Module._load;
Module._load = function(name, ...rest) {
  if (name === "firebase-admin") return { apps: [{}] };
  if (name === "firebase-admin/firestore") return { getFirestore: () => db, Timestamp: { now: () => Date.now() } };
  if (name === "firebase-functions/v1") return { https: { HttpsError }, region: () => builder };
  return load.call(this, name, ...rest);
};
const api = require("../lib/nibuichi");
const { settleNibuichiDate, settlePendingNibuichi, nibuichiDate } = require("../lib/nibuichiSettlement");
Module._load = load;

const auth = { auth: { uid: "operator" } };
function setup(t, count = 1, total = 500, prediction = "nibuni") {
  t.mock.timers.enable({ apis: ["Date"], now: Date.parse("2026-12-05T06:05:00+09:00") });
  records = new Map([
    [`nibuichi_global/${targetDate}`, { result: "nibuni", rewardPoints: total, processed: true }],
    ["admins/operator", {}],
  ]);
  for (let index = 0; index < count; index++) {
    const uid = `u${String(index).padStart(4, "0")}`;
    records.set(`nibuichi_user_predictions/${uid}_${targetDate}`, { uid, date: targetDate, prediction });
    records.set(`users/${uid}`, { points: 0 });
  }
  chain = Promise.resolve();
  failure = undefined;
  readHook = undefined;
  retryTransaction = undefined;
  maximumWrites = 0;
}
function entries(prefix) { return [...records].filter(([path]) => path.startsWith(`${prefix}/`)); }
function failOnce(predicate, when = "before") {
  let once = true;
  failure = writes => {
    if (once && writes.some(predicate)) { once = false; return when; }
    return undefined;
  };
}
function assertSingleAward(total = 500) {
  assert.equal(records.get("users/u0000").points, total);
  assert.equal(entries("pointHistory").length, total ? 1 : 0);
  assert.equal(records.get("nibuichi_user_stats/u0000").total, 1);
  assert.equal(records.get("nibuichi_user_stats/u0000").hit, 1);
  assert.equal(records.get("nibuichi_user_stats/u0000").weeklyTotal, 1);
  assert.equal(entries(`${jobPath}/receipts`).length, 1);
  assert.equal(entries("nibuichi_user_predictions").length, 0);
  assert.equal(entries("systemLogs").length, 1);
}

test("scheduled/manual and simultaneous retries share unique receipt and immutable metadata", async t => {
  setup(t);
  await Promise.all([
    api.processNibuichiDaily.run(), api.manualResetNibuichiDaily.run({}, auth),
    api.processNibuichiDaily.run(), api.manualResetNibuichiDaily.run({}, auth),
  ]);
  assertSingleAward();
  await api.processNibuichiDaily.run();
  assertSingleAward();
  const history = entries("pointHistory")[0][1];
  assert.equal(history.date, targetDate);
  assert.equal(history.targetDate, targetDate);
  assert.equal(history.totalRewardPoints, 500);
  assert.equal(history.winnerCount, 1);
  assert.equal(history.allocatedPoints, 500);
  assert.equal(history.processingKind, "normal");
  assert.equal(history.source, "nibuichi");
  assert.equal(history.reason, "ニブイチ的中");
});

for (const operation of ["archive", "delete", "unknown-payment"]) {
  test(`${operation} failure after payment retries without crediting or counting twice`, async t => {
    setup(t);
    failOnce(([kind, ref]) => operation === "archive"
      ? ref.path.startsWith("nibuichi_user_predictions_archive/")
      : operation === "delete" ? kind === "delete"
        : ref.path.includes("/receipts/"), operation === "unknown-payment" ? "after" : "before");
    await assert.rejects(settleNibuichiDate(db, targetDate), /Injected/);
    assert.equal(records.get("users/u0000").points, 500);
    assert.equal(records.get("nibuichi_user_stats/u0000").total, 1);
    await settleNibuichiDate(db, targetDate);
    assertSingleAward();
  });
}

test("payout transaction failure rolls back balance, stats, daily, history and receipt together", async t => {
  setup(t);
  failOnce(([, ref]) => ref.path.includes("/receipts/"));
  await assert.rejects(settleNibuichiDate(db, targetDate), /Injected/);
  assert.equal(records.get("users/u0000").points, 0);
  for (const prefix of ["pointHistory", "nibuichi_user_stats", `${jobPath}/receipts`, `${jobPath}/predictions`]) {
    assert.equal(entries(prefix).length, 0);
  }
  await settleNibuichiDate(db, targetDate);
  assertSingleAward();
});

test("Firestore rerunning the payout callback produces one atomic award", async t => {
  setup(t);
  retryTransaction = writes => writes.some(([, ref]) => ref.path.includes("/receipts/"));
  await settleNibuichiDate(db, targetDate);
  assertSingleAward();
});

test("capturing and >100 participants resume in bounded transactions across a JST date change", async t => {
  setup(t, 205, 1025);
  let captureChunks = 0;
  failure = writes => {
    if (writes.some(([, ref]) => ref.path.includes("/settlementParticipants/")) && ++captureChunks === 2) return "before";
    return undefined;
  };
  await assert.rejects(settleNibuichiDate(db, targetDate), /Injected/);
  assert.equal(records.get(jobPath).settlementStatus, "capturing");
  assert.equal(entries(`${jobPath}/settlementParticipants`).length, 100);
  assert.equal(entries("pointHistory").length, 0);
  failure = undefined;
  assert.equal((await settleNibuichiDate(db, targetDate)).complete, false);
  assert.equal(entries("pointHistory").length, 100);
  records.set(`nibuichi_global/${targetDate}`, { result: "bakuado", rewardPoints: 999999 });
  t.mock.timers.setTime(Date.parse("2026-12-06T06:05:00+09:00"));
  await settlePendingNibuichi(db, "2026-12-05");
  await settlePendingNibuichi(db, "2026-12-05");
  assert.equal(records.get(jobPath).settlementStatus, "complete");
  assert.equal(entries("pointHistory").length, 205);
  assert.equal(entries("nibuichi_user_predictions").length, 0);
  assert.equal(entries("users").reduce((sum, [, value]) => sum + value.points, 0), 1025);
  assert.ok(entries("pointHistory").every(([, value]) => value.totalRewardPoints === 1025 && value.allocatedPoints === 5));
  assert.ok(maximumWrites <= 100, `Maximum ${maximumWrites} writes`);
});

for (const field of ["user", "userId"]) {
  test(`legacy random/backfill ${field} histories plus daily records are recognized, never recredited`, async t => {
    setup(t, 2);
    records.set("users/u0000", { points: 250 });
    records.set("pointHistory/nibuichi-backfill-old", { [field]: "u0000", date: targetDate, type: "nibuichi", added: 250 });
    records.set(`${jobPath}/predictions/u0000`, {
      uid: "u0000", prediction: "nibuni", result: "nibuni", rewardPoints: 500, perUserReward: 250,
    });
    records.set("nibuichi_user_stats/u0000", { total: 7, hit: 4, weeklyTotal: 3, weeklyHit: 2 });
    await settleNibuichiDate(db, targetDate);
    assert.equal(records.get("users/u0000").points, 250);
    assert.equal(records.get("users/u0001").points, 250);
    assert.equal(entries("pointHistory").length, 2);
    assert.equal(records.get("nibuichi_user_stats/u0000").total, 7);
    assert.equal(records.get(`${jobPath}/receipts/u0000`).creditedPoints, 0);
    assert.deepEqual(records.get(`${jobPath}/receipts/u0000`).legacyHistoryIds, ["nibuichi-backfill-old"]);
  });
}

test("archived and daily-only participants remain in the winner denominator", async t => {
  setup(t);
  records.set(`${jobPath}/predictions/old`, {
    uid: "old", prediction: "nibuni", result: "nibuni", rewardPoints: 500, perUserReward: 250,
  });
  records.set("users/old", { points: 250 });
  records.set(`nibuichi_user_predictions_archive/old_${targetDate}`, { uid: "old", date: targetDate, prediction: "nibuni" });
  records.set(`nibuichi_global/${targetDate}`, { result: "bakuado", rewardPoints: 9999 });
  await settleNibuichiDate(db, targetDate);
  assert.equal(records.get("users/u0000").points, 250);
  assert.equal(records.get("users/old").points, 250);
  assert.equal(records.get(jobPath).winnerCount, 2);
  assert.equal(records.get(jobPath).totalRewardPoints, 500);
  assert.equal(records.get(`${jobPath}/receipts/old`).legacyRecognized, true);
});

for (const kind of ["type", "source"]) {
  for (const field of ["user", "userId"]) {
    test(`history-only targetDate/${field}/${kind} backfill is migrated without a fresh payment or stats`, async t => {
      setup(t, 0);
      records.set("users/old", { points: 500 });
      records.set("pointHistory/nibuichi-backfill-history-only", {
        [field]: "old", targetDate, [kind]: "nibuichi", added: 500,
      });
      await settleNibuichiDate(db, targetDate);
      assert.equal(records.get("users/old").points, 500);
      assert.equal(entries("pointHistory").length, 1);
      assert.equal(entries("nibuichi_user_stats").length, 0);
      assert.equal(records.get(`${jobPath}/receipts/old`).creditedPoints, 0);
    });
  }
}

  for (const field of ["user", "userId"]) {
    test(`source-only ${field} payment without a daily result prevents repeated balance/stat credit`, async t => {
      setup(t, 2);
      records.set("users/u0000", { points: 250 });
      records.set("pointHistory/legacy-source", { [field]: "u0000", date: targetDate, source: "nibuichi", added: 250 });
      await settleNibuichiDate(db, targetDate);
      assert.equal(records.get("users/u0000").points, 250);
      assert.equal(records.get("users/u0001").points, 250);
      assert.equal(records.has("nibuichi_user_stats/u0000"), false);
      assert.deepEqual(records.get(`${jobPath}/receipts/u0000`).legacyHistoryIds, ["legacy-source"]);
      assert.equal(entries("pointHistory").length, 2);
    });
  }

  test("five-minute continuation resumes capturing/ready only, without starting yesterday or current results", async t => {
    setup(t, 205, 1025);
    let chunks = 0;
    failure = writes => {
      if (writes.some(([, ref]) => ref.path.includes("/settlementParticipants/")) && ++chunks === 2) return "before";
      return undefined;
    };
    await assert.rejects(settleNibuichiDate(db, targetDate), /Injected/);
    assert.equal(records.get(jobPath).settlementStatus, "capturing");
    failure = undefined;
    t.mock.timers.setTime(Date.parse("2026-12-06T06:05:00+09:00"));
    for (const date of ["2026-12-05", "2026-12-06"]) {
      records.set(`nibuichi_global/${date}`, { result: "nibuni", rewardPoints: 500 });
      records.set(`nibuichi_user_predictions/unstarted_${date}`, { uid: "unstarted", date, prediction: "nibuni" });
    }
    records.set("users/unstarted", { points: 0 });
    records.set("nibuichi_daily/2026-12-02", { settlementStatus: "complete" });
    records.set("nibuichi_user_predictions/complete_2026-12-02", { uid: "complete", date: "2026-12-02", prediction: "nibuni" });
    assert.equal(api.continueNibuichiDailySettlement.schedule, "*/5 * * * *");
    await api.continueNibuichiDailySettlement.run();
    assert.equal(records.get(jobPath).settlementStatus, "complete");
    assert.equal(entries("pointHistory").length, 205);
    for (const date of ["2026-12-05", "2026-12-06"]) {
      assert.equal(records.has(`nibuichi_daily/${date}`), false);
      assert.ok(records.has(`nibuichi_user_predictions/unstarted_${date}`));
    }
    assert.ok(records.has("nibuichi_user_predictions/complete_2026-12-02"));
    assert.equal(records.get("users/unstarted").points, 0);
    const before = copy([...records]);
    await api.continueNibuichiDailySettlement.run();
    assert.deepEqual([...records], before);
  });

  test("five-minute continuation is page-bounded and resumes a ready job on the next invocation", async t => {
    setup(t, 1101, 1101);
    await settleNibuichiDate(db, targetDate);
    assert.equal(records.get(jobPath).settlementStatus, "ready");
    await api.continueNibuichiDailySettlement.run();
    assert.equal(records.get(jobPath).settlementStatus, "ready");
    assert.equal(entries("pointHistory").length, 1100);
    await api.continueNibuichiDailySettlement.run();
    assert.equal(records.get(jobPath).settlementStatus, "complete");
    assert.equal(entries("pointHistory").length, 1101);
    assert.ok(maximumWrites <= 100);
  });

test("continuation deadline interrupts snapshot capture safely and the next invocation resumes it", async t => {
  setup(t, 205, 1025);
  failOnce(([, ref]) => ref.path.includes("/settlementParticipants/"));
  await assert.rejects(settleNibuichiDate(db, targetDate), /Injected/);
  failure = undefined;
  const start = Date.now();
  readHook = ref => {
    if (ref.path === "nibuichi_user_predictions") t.mock.timers.setTime(start + 50000);
  };
  await api.continueNibuichiDailySettlement.run();
  assert.equal(records.get(jobPath).settlementStatus, "capturing");
  assert.equal(entries("pointHistory").length, 0);
  readHook = undefined;
  await api.continueNibuichiDailySettlement.run();
  assert.equal(records.get(jobPath).settlementStatus, "complete");
  assert.equal(entries("pointHistory").length, 205);
});

for (const [count, total, prediction] of [[0, 500, "nibuni"], [2, 500, "bakuado"], [2, 0, "nibuni"]]) {
  test(`zero case: participants=${count}, total=${total}, prediction=${prediction}`, async t => {
    setup(t, count, total, prediction);
    await settleNibuichiDate(db, targetDate);
    await settleNibuichiDate(db, targetDate);
    assert.equal(entries("pointHistory").length, 0);
    assert.equal(entries(`${jobPath}/receipts`).length, count);
    assert.equal(entries("nibuichi_user_predictions").length, 0);
    for (const [, stats] of entries("nibuichi_user_stats")) {
      assert.equal(stats.total, 1);
      assert.equal(stats.hit, Number(prediction === "nibuni"));
    }
  });
}

for (const invalid of [null, -1, 0.5, "500", Infinity, NaN, Number.MAX_SAFE_INTEGER + 1]) {
  test(`invalid pool ${String(invalid)} is rejected before snapshot or writes`, async t => {
    setup(t, 1, invalid);
    await assert.rejects(settleNibuichiDate(db, targetDate), { code: "failed-precondition" });
    assert.equal(records.has(jobPath), false);
    await assert.rejects(api.submitNibuichiResult.run({ result: "nibuni", rewardPoints: invalid }, auth), { code: "invalid-argument" });
    assert.equal(records.get("users/u0000").points, 0);
  });
}

for (const balance of [null, -1, 0.5, "0", Infinity, Number.MAX_SAFE_INTEGER - 100]) {
  test(`invalid/overflowing balance ${String(balance)} cannot partially settle`, async t => {
    setup(t);
    records.set("users/u0000", { points: balance });
    await assert.rejects(settleNibuichiDate(db, targetDate), { code: "failed-precondition" });
    assert.equal(records.get("users/u0000").points, balance);
    assert.equal(entries("pointHistory").length, 0);
    assert.equal(entries(`${jobPath}/receipts`).length, 0);
    assert.equal(entries("nibuichi_user_stats").length, 0);
  });
}

test("concurrent prediction creation and result submission respect a frozen job and duplicate creation", async t => {
  setup(t, 0);
  const context = { auth: { uid: "new-user" } };
  const outcomes = await Promise.allSettled([
    api.saveNibuichiPrediction.run({ prediction: "nibuni" }, context),
    api.saveNibuichiPrediction.run({ prediction: "bakuado" }, context),
  ]);
  assert.equal(outcomes.filter(value => value.status === "fulfilled").length, 1);
  assert.equal(outcomes.find(value => value.status === "rejected").reason.code, "already-exists");
  const today = nibuichiDate();
  records.set(`nibuichi_daily/${today}`, { settlementStatus: "capturing" });
  await assert.rejects(api.saveNibuichiPrediction.run({ prediction: "nibuni" }, { auth: { uid: "other" } }),
    { code: "failed-precondition" });
  await assert.rejects(api.submitNibuichiResult.run({ result: "nibuni", rewardPoints: 10 }, auth),
    { code: "failed-precondition" });
});

test("prediction/result requests crossing JST06 fail instead of writing the stale date", async t => {
  setup(t, 0);
  t.mock.timers.setTime(Date.parse("2026-12-05T05:59:59.999+09:00"));
  readHook = ref => {
    if (ref.path === jobPath) t.mock.timers.setTime(Date.parse("2026-12-05T06:00:00+09:00"));
  };
  await assert.rejects(api.saveNibuichiPrediction.run({ prediction: "nibuni" }, { auth: { uid: "late-user" } }),
    { code: "failed-precondition" });
  assert.equal(entries("nibuichi_user_predictions").length, 0);
  t.mock.timers.setTime(Date.parse("2026-12-05T05:59:59.999+09:00"));
  await assert.rejects(api.submitNibuichiResult.run({ result: "bakuado", rewardPoints: 10 }, auth),
    { code: "failed-precondition" });
  assert.equal(records.get(`nibuichi_global/${targetDate}`).result, "nibuni");
});

test("a failed user's overflow does not prevent another eligible user's atomic settlement", async t => {
  setup(t, 2);
  records.set("users/u0000", { points: Number.MAX_SAFE_INTEGER });
  await assert.rejects(settleNibuichiDate(db, targetDate), { code: "failed-precondition" });
  assert.equal(records.get("users/u0001").points, 250);
  assert.equal(records.get(`${jobPath}/receipts/u0001`).creditedPoints, 250);
  assert.equal(records.get(`${jobPath}/receipts/u0000`), undefined);
});

test("the safe-integer upper bound is allowed", async t => {
  setup(t, 1, Number.MAX_SAFE_INTEGER);
  await settleNibuichiDate(db, targetDate);
  assertSingleAward(Number.MAX_SAFE_INTEGER);
});

test("statistics overflow rolls back payment", async t => {
  setup(t, 1, 500);
  records.set("nibuichi_user_stats/u0000", { total: Number.MAX_SAFE_INTEGER });
  await assert.rejects(settleNibuichiDate(db, targetDate), { code: "failed-precondition" });
  assert.equal(records.get("users/u0000").points, 0);
  assert.equal(entries("pointHistory").length, 0);
});

test("cleanup preserves an existing matching archive", async t => {
  setup(t);
  const archivePath = `nibuichi_user_predictions_archive/u0000_${targetDate}`;
  const archive = { uid: "u0000", date: targetDate, prediction: "nibuni", archivedAt: 123 };
  records.set(archivePath, archive);
  await settleNibuichiDate(db, targetDate);
  assert.deepEqual(records.get(archivePath), archive);
  assertSingleAward();
});

test("cleanup refuses a conflicting archive without losing the original or recrediting", async t => {
  setup(t);
  failOnce(([, ref]) => ref.path.startsWith("nibuichi_user_predictions_archive/"));
  await assert.rejects(settleNibuichiDate(db, targetDate), /Injected/);
  records.set(`nibuichi_user_predictions_archive/u0000_${targetDate}`, {
    uid: "other", date: targetDate, prediction: "nibuni",
  });
  await assert.rejects(settleNibuichiDate(db, targetDate), { code: "failed-precondition" });
  assert.equal(records.get("users/u0000").points, 500);
  assert.equal(entries("nibuichi_user_predictions").length, 1);
  assert.equal(entries("pointHistory").length, 1);
});

test("JST06 dates are host-timezone independent at day, month and year boundaries", () => {
  for (const [timestamp, expected] of [
    ["2026-12-05T05:59:59.999+09:00", "2026-12-04"],
    ["2026-12-05T06:00:00+09:00", "2026-12-05"],
    ["2027-01-01T05:59:59.999+09:00", "2026-12-31"],
    ["2027-01-01T06:00:00+09:00", "2027-01-01"],
    ["2026-03-01T05:59:59.999+09:00", "2026-02-28"],
  ]) {
    assert.equal(nibuichiDate(new Date(timestamp)), expected);
    assert.equal(nibuichiDate(new Date(timestamp), true),
      new Date(Date.parse(`${expected}T00:00:00Z`) - 86400000).toISOString().slice(0, 10));
  }
});

test("current-day settlement is forbidden even if an administrator pre-created a result", async t => {
  setup(t, 0);
  await assert.rejects(settleNibuichiDate(db, nibuichiDate()), { code: "failed-precondition" });
});
