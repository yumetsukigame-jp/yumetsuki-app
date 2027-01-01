/* eslint-disable @typescript-eslint/no-require-imports -- Real demo-only Firebase Emulator integration tests. */
const assert = require("node:assert/strict");
const { test, after, mock } = require("node:test");
const { randomUUID } = require("node:crypto");
const admin = require("firebase-admin");
const { getFirestore, Timestamp } = require("firebase-admin/firestore");
const { initializeApp, deleteApp } = require("firebase/app");
const { getAuth, connectAuthEmulator, createUserWithEmailAndPassword } = require("firebase/auth");
const { getFirestore: clientFirestore, connectFirestoreEmulator, doc, getDoc, setDoc } = require("firebase/firestore");
if (process.env.GCLOUD_PROJECT !== "demo-yumetsuki" ||
    !/^127\.0\.0\.1:\d+$/.test(process.env.FIRESTORE_EMULATOR_HOST ?? "") ||
    !/^127\.0\.0\.1:\d+$/.test(process.env.FIREBASE_AUTH_EMULATOR_HOST ?? "")) {
  throw new Error("Quest tests require demo-yumetsuki on loopback. Never run on production.");
}
const api = require("../lib/quest");
const { initialQuestState, updateQuestScore } = require("../lib/quest/engine");
const { getYesterdayJST6 } = require("../lib/common/date");
const { rules } = require("./quest-fixtures.cjs");
const db = getFirestore(), clients = [], adminUid = `admin-${randomUUID()}`;
const ctx = (uid) => ({ auth: { uid } });
const setup = db.doc(`admins/${adminUid}`).set({ testOnly: true });
async function call(name, data, actor = adminUid) {
  await setup;
  return api[name].run(data, actor ? ctx(actor) : {});
}
async function run(overrides = {}) {
  const ref = db.collection("questRuns").doc();
  await ref.set({ title: "Emulator only", description: "", thumbnail: "/quest/menu-thumbnail-v2.jpg",
    startsAt: Date.now() - 600000, endsAt: Date.now() + 600000,
    publicFlags: ["public"], xAccountList: [], codeHash: require("node:crypto").createHash("sha256").update("").digest("hex"),
    rules, version: 1, createdAt: Date.now(), state: "published", ...overrides });
  await db.doc("questConfig/current").set({ runId: ref.id });
  return ref;
}
async function join(ref, uid = randomUUID()) {
  await db.doc(`users/${uid}`).set({ displayName: "Test", points: 42 });
  await call("joinQuest", { runId: ref.id }, uid);
  return uid;
}
async function seed(ref, uid, changes) {
  const accountRef = ref.collection("players").doc(uid), playRef = accountRef.collection("plays").doc("1");
  const [account, current, runDoc] = await Promise.all([accountRef.get(), playRef.get(), ref.get()]);
  const player = { ...(current.exists ? current.data() : account.data()), ...changes };
  updateQuestScore(player, runDoc.get("rules"));
  await playRef.set(player);
  const accountFields = Object.fromEntries(["psaTicketIssued", "presentReward", "psaRankWinner"].filter(key => key in changes).map(key => [key, changes[key]]));
  if (Object.keys(accountFields).length) await accountRef.set(accountFields, { merge: true });
  await db.runTransaction(async tx => {
    const saved = await tx.get(accountRef);
    const prepared = await require("../lib/quest/slots").prepareQuestSlots(tx, accountRef, saved.data(), saved.get("allowedSlots") ?? 1, runDoc.get("version"), runDoc.get("rules"));
    prepared.write();
  });
  return player;
}
async function finalizeAll(ref) {
  let result;
  for (let page = 0; page < 80; page++) {
    result = await call("adminFinalizeQuest", { runId: ref.id, confirmed: true });
    if (result.complete) return result;
    assert.notEqual(result.waitingForHope, true, "This fixture expects no open Hope phase");
  }
  throw Error("Fixture settlement did not complete");
}
const action = (ref, uid, version, name = "roll", requestId = randomUUID()) =>
  call("actQuest", { runId: ref.id, requestId, version, action: name }, uid);
after(async () => {
  mock.restoreAll();
  await Promise.all(clients.map(deleteApp));
  await Promise.all(admin.apps.map(app => app.delete()));
});
test("menu settings default to admin, support subscribers/public, reject unauthorized or stale writes, and do not restrict Quest APIs", async () => {
  const ref = await run(), ordinary = randomUUID(), subscriber = randomUUID();
  await Promise.all([
    db.doc("questConfig/menu").delete(),
    db.doc(`users/${ordinary}`).set({ subscriber: false }),
    db.doc(`users/${subscriber}`).set({ subscriber: true }),
  ]);
  assert.deepEqual(await call("getQuestMenuAccess", {}, adminUid), { mode: "admin", version: 0, allowed: true });
  for (const actor of [ordinary, subscriber, null]) {
    assert.deepEqual(await call("getQuestMenuAccess", {}, actor), { mode: "admin", version: 0, allowed: false });
  }
  assert.equal((await call("getQuest", {}, ordinary)).run.id, ref.id);
  await assert.rejects(call("adminSetQuestMenuAccess", { mode: "public", version: 0 }, ordinary), { code: "permission-denied" });
  await assert.rejects(call("adminSetQuestMenuAccess", { mode: "public", version: 0 }, null), { code: "unauthenticated" });
  await call("adminSetQuestMenuAccess", { mode: "subscriber", version: 0 });
  assert.equal((await call("getQuestMenuAccess", {}, ordinary)).allowed, false);
  assert.equal((await call("getQuestMenuAccess", {}, subscriber)).allowed, true);
  assert.equal((await call("getQuestMenuAccess", {}, adminUid)).allowed, true);
  assert.equal((await call("getQuestMenuAccess", {}, null)).allowed, false);
  await db.doc(`users/${subscriber}`).update({ subscriber: "true" });
  assert.equal((await call("getQuestMenuAccess", {}, subscriber)).allowed, false);
  await assert.rejects(call("adminSetQuestMenuAccess", { mode: "public", version: 0 }), { code: "aborted" });
  await call("adminSetQuestMenuAccess", { mode: "public", version: 1 });
  for (const actor of [ordinary, subscriber, adminUid, null]) assert.equal((await call("getQuestMenuAccess", {}, actor)).allowed, true);
  const changes = await Promise.allSettled(["admin", "subscriber"].map(mode => call("adminSetQuestMenuAccess", { mode, version: 2 })));
  assert.equal(changes.filter(item => item.status === "fulfilled").length, 1);
  assert.equal(changes.filter(item => item.status === "rejected" && item.reason.code === "aborted").length, 1);
  await call("adminSetQuestMenuAccess", { mode: "admin", version: 3 });
  await assert.rejects(call("adminSetQuestMenuAccess", { mode: "unsupported", version: 4 }), { code: "invalid-argument" });
  assert.equal((await db.doc("questConfig/current").get()).get("runId"), ref.id);
  assert.deepEqual(Object.keys(await call("getQuestMenuAccess", {})).sort(), ["allowed", "mode", "version"]);
});
test("current run/player/ranking never mixes past runs, and archive selection is explicit", async () => {
  const past = await run(), uid = await join(past);
  await seed(past, uid, { tileId: "s3-10", used: 9, starPoints: 48 });
  await finalizeAll(past);
  const current = await run();
  await db.doc(`users/${uid}`).set({ points: 42 });
  const before = await call("getQuest", {}, uid);
  assert.equal(before.run.id, current.id);
  assert.equal(before.player, null);
  await call("joinQuest", { runId: current.id }, uid);
  assert.equal((await call("getQuest", {}, uid)).player.tileId, "s1-00");
  await assert.rejects(call("getQuest", { runId: past.id }, uid), { code: "aborted" });
  await assert.rejects(call("listQuestProgress", { runId: past.id }, uid));
  assert.equal((await call("getQuest", { runId: past.id, archive: true }, uid)).player.tileId, "s3-10");
  assert.equal((await call("listQuestProgress", { runId: current.id }, uid)).items.length, 1);
  const publicData = JSON.stringify(await call("getQuest", {}, null));
  assert.ok(!publicData.includes("codeHash"));
  assert.ok(!publicData.includes("xAccountList"));
});
test("concurrent resend is exactly once; conflicting request IDs/versions reject; replay survives close", async () => {
  const ref = await run(), uid = await join(ref);
  await seed(ref, uid, { normalGranted: 14 });
  const requestId = randomUUID();
  const results = await Promise.all(Array.from({ length: 5 }, () => action(ref, uid, 0, "roll", requestId)));
  assert.ok(results.every(item => item.player.used === 1 && item.player.lastDie === results[0].player.lastDie));
  assert.equal((await ref.collection("players").doc(uid).collection("plays").doc("1").collection("actions").get()).size, 1);
  await assert.rejects(action(ref, uid, 0, "sync", requestId), { code: "already-exists" });
  const concurrent = await Promise.allSettled([action(ref, uid, 1), action(ref, uid, 1)]);
  assert.equal(concurrent.filter(item => item.status === "fulfilled").length, 1);
  await call("adminFinalizeQuest", { runId: ref.id, confirmed: true });
  const latest = (await ref.collection("players").doc(uid).collection("plays").doc("1").get()).data();
  assert.deepEqual((await action(ref, uid, 0, "roll", requestId)).player, latest);
  assert.equal(latest.used, 2);
  await assert.rejects(action(ref, uid, 2));
  assert.equal((await db.doc(`users/${uid}`).get()).get("points"), 42);
});
test("fork zero/remaining-step state resumes after reconnect without another die", async () => {
  const ref = await run(), uid = await join(ref);
  const pending = { ...initialQuestState(), tileId: "s3-05", used: 8, normalGranted: 14,
    starPoints: 35, pending: { kind: "branch", steps: 3 }, version: 8, lastDie: 5 };
  await seed(ref, uid, pending);
  const reload = await call("getQuest", {}, uid);
  assert.deepEqual(reload.player.pending, pending.pending);
  const requestId = randomUUID();
  const chosen = await action(ref, uid, 8, "flower", requestId);
  assert.equal(chosen.player.tileId, "s3-loop-03");
  assert.equal(chosen.player.used, 8);
  assert.equal(chosen.player.starPoints, 66);
  assert.deepEqual((await action(ref, uid, 8, "flower", requestId)).player, chosen.player);
  const snapshot = await ref.collection("turns").doc("8").collection("players").doc(chosen.player.publicId).get();
  assert.equal(snapshot.get("tileId"), "s3-loop-03");
});
test("shortcut offer survives reload; decline remains optional and idempotent", async () => {
  const ref = await run(), uid = await join(ref);
  await seed(ref, uid, { used: 5, tileId: "s1-07", starPoints: 12, normalGranted: 14,
    originalRolls: [1, 2, 1, 2, 1], shortcut: "offered", pending: { kind: "shortcut", steps: 0 } });
  assert.equal((await call("getQuest", {}, uid)).player.pending.kind, "shortcut");
  await assert.rejects(action(ref, uid, 0));
  const chosen = await action(ref, uid, 0, "shortcut-skip");
  assert.equal(chosen.player.tileId, "s1-07");
  assert.equal(chosen.player.used, 5);
  assert.equal(chosen.player.shortcut, "declined");
});
test("v3 flower draw, rewards and recorded path persist once across concurrent resend", async () => {
  const ref = await run({ rules: { ...rules, boardVersion: "quest-board-v3" } }), actor = await join(ref);
  await seed(ref, actor, { tileId: "s3-05", used: 8, normalGranted: 14, version: 8,
    pending: { kind: "branch", steps: 3 }, lastDie: 5, starPoints: 35 });
  const requestId = randomUUID();
  const results = await Promise.all(Array.from({ length: 4 }, () => action(ref, actor, 8, "flower", requestId)));
  for (const result of results) assert.deepEqual(result.player, results[0].player);
  const player = results[0].player;
  assert.ok(["s3-loop-00", "s3-loop-01", "s3-loop-02", "s3-loop-03", "s3-loop-04", "s3-loop-05", "s3-20"].includes(player.tileId));
  assert.equal(player.used, 8);
  assert.equal(player.lastDie, 5);
  assert.equal(player.lastTrace.steps[0].from, "s3-05");
  assert.deepEqual((await call("getQuest", {}, actor)).player.visitedPaths, player.visitedPaths);
  assert.equal((await ref.collection("players").doc(actor).collection("plays").doc("1").collection("actions").get()).size, 1);
  assert.equal((await ref.collection("turns").doc("8").collection("players").doc(player.publicId).get()).get("tileId"), player.tileId);
});
test("configured 1 and 99 turn limits agree across saved draft, release, roll, ranking and finalization", async () => {
  for (const maxTurns of [1, 99]) {
    const configured = { ...rules, boardVersion: "quest-board-v3", maxTurns, rescue: { ...rules.rescue,
      enabled: false, adminEnabled: false, eventSources: [], fromTurn: maxTurns, simulationTurn: maxTurns, simulationRate: 0 } };
    const saved = await call("adminSaveQuest", { draft: { title: "Synthetic configurable limit", description: "",
      thumbnail: "/quest/menu-thumbnail-v2.jpg", startsAt: Date.now() - 600000, endsAt: Date.now() + 600000,
      publicFlags: ["public"], xAccountList: [], accessCode: "", rules: configured } });
    const ref = db.collection("questRuns").doc(saved.runId);
    assert.equal((await ref.get()).get("rules.maxTurns"), maxTurns);
    await ref.update({ state: "published" });
    await db.doc("questConfig/current").set({ runId: ref.id });
    const actor = await join(ref);
    const release = { runId: ref.id, grantId: randomUUID(), count: maxTurns, expectedTotal: 0, reason: "Synthetic cap" };
    assert.equal((await call("adminReleaseQuestDice", release)).releasedTotal, maxTurns);
    assert.equal((await call("getQuest", {}, actor)).dueDice, maxTurns);
    await assert.rejects(call("grantQuest", { runId: ref.id, uid: actor, grantId: randomUUID(), kind: "normal", count: 1, reason: "Over cap" }));
    const synced = await action(ref, actor, 0, "sync");
    assert.equal(synced.player.normalGranted, maxTurns);
    await seed(ref, actor, { used: maxTurns - 1, tileId: "s2-00" });
    const rolled = await action(ref, actor, synced.player.version);
    assert.equal(rolled.player.used, maxTurns);
    await assert.rejects(action(ref, actor, rolled.player.version));
    const ranking = await call("listQuestProgress", { runId: ref.id, turn: maxTurns }, actor);
    assert.equal(ranking.items[0].used, maxTurns);
    await assert.rejects(call("listQuestProgress", { runId: ref.id, turn: maxTurns + 1 }, actor));
    const finalized = await finalizeAll(ref);
    assert.equal(finalized.summary.completed, 1);
    assert.equal((await call("getQuest", { runId: ref.id, archive: true }, actor)).player.result.used, maxTurns);
  }
});
test("normal/rescue admin grants are atomic, capped, and individually idempotent", async () => {
  const ref = await run(), uid = await join(ref);
  const grant = { runId: ref.id, uid, grantId: randomUUID(), kind: "normal", count: 14, reason: "Synthetic only" };
  const results = await Promise.all(Array.from({ length: 4 }, () => call("grantQuest", grant)));
  assert.equal(results.filter(item => item.granted).length, 1);
  await assert.rejects(call("grantQuest", { ...grant, count: 1 }), { code: "already-exists" });
  await assert.rejects(call("grantQuest", { ...grant, grantId: randomUUID() }));
  const rescue = { ...grant, grantId: randomUUID(), kind: "rescue", count: 1 };
  await call("grantQuest", rescue);
  await call("grantQuest", rescue);
  const player = (await ref.collection("players").doc(uid).get()).data();
  assert.equal(player.normalGranted, 14);
  assert.equal(player.rescueCredits, 1);
  assert.equal(player.version, 2);
  await assert.rejects(call("grantQuest", { ...rescue, grantId: randomUUID() }));
  await assert.rejects(call("grantQuest", grant, uid), { code: "permission-denied" });
});
test("bulk releases carry over to late joiners, replay exactly once, and reject concurrent stale releases", async () => {
  const ref = await run(), uid = await join(ref);
  const release = { runId: ref.id, grantId: randomUUID(), count: 2, expectedTotal: 0, reason: "Synthetic bulk release" };
  await assert.rejects(call("adminReleaseQuestDice", release, uid), { code: "permission-denied" });
  await assert.rejects(call("adminReleaseQuestDice", release, null), { code: "unauthenticated" });
  const delivered = await Promise.all(Array.from({ length: 4 }, () => call("adminReleaseQuestDice", release)));
  assert.equal(delivered.filter(result => result.granted).length, 1);
  await assert.rejects(call("adminReleaseQuestDice", { ...release, count: 1 }), { code: "already-exists" });
  const competing = await Promise.allSettled(Array.from({ length: 2 }, () => call("adminReleaseQuestDice",
    { ...release, grantId: randomUUID(), count: 1, expectedTotal: 2 })));
  assert.equal(competing.filter(result => result.status === "fulfilled").length, 1);
  assert.equal(competing.find(result => result.status === "rejected").reason.code, "aborted");
  assert.equal((await ref.get()).get("adminReleased"), 3);
  assert.equal((await call("adminListQuest", {})).items.find(item => item.id === ref.id).adminReleased, 3);
  const late = await join(ref);
  for (const actor of [uid, late]) {
    const view = await call("getQuest", {}, actor);
    assert.equal(view.dueDice, 3);
    assert.equal(view.run.adminReleased, 3);
    assert.equal(view.player.normalGranted, 0);
    const requestId = randomUUID();
    const received = await action(ref, actor, 0, "sync", requestId);
    assert.equal(received.player.normalGranted, 3);
    assert.equal(received.player.bulkGranted, 3);
    assert.equal(received.player.used, 0);
    assert.equal(received.player.tileId, initialQuestState().tileId);
    assert.deepEqual((await action(ref, actor, 0, "sync", requestId)).player, received.player);
    assert.equal((await call("getQuest", {}, actor)).dueDice, 0);
  }
  assert.equal((await ref.collection("grants").get()).size, 8);
});
test("bulk releases and legacy individual grants share the 14-die cap, including unclaimed releases", async () => {
  const ref = await run(), legacy = await join(ref), unclaimed = await join(ref);
  await seed(ref, legacy, { normalGranted: 13 });
  const release = { runId: ref.id, grantId: randomUUID(), count: 3, expectedTotal: 0, reason: "Synthetic cap check" };
  await call("adminReleaseQuestDice", release);
  assert.equal((await call("getQuest", {}, legacy)).dueDice, 1);
  const individual = { runId: ref.id, uid: unclaimed, grantId: randomUUID(), kind: "normal", count: 12, reason: "Synthetic individual grant" };
  await assert.rejects(call("grantQuest", individual));
  await call("grantQuest", { ...individual, count: 11 });
  for (const actor of [legacy, unclaimed]) {
    const version = actor === legacy ? 0 : 1;
    assert.equal((await action(ref, actor, version, "sync")).player.normalGranted, 14);
  }
  await call("adminReleaseQuestDice", { ...release, grantId: randomUUID(), count: 11, expectedTotal: 3 });
  await assert.rejects(call("adminReleaseQuestDice", { ...release, grantId: randomUUID(), count: 1, expectedTotal: 14 }));
  assert.equal((await call("getQuest", {}, legacy)).dueDice, 0);
  const late = await join(ref);
  assert.equal((await call("getQuest", {}, late)).dueDice, 14);
  assert.equal((await action(ref, late, 0, "sync")).player.normalGranted, 14);
  await assert.rejects(call("grantQuest", { ...individual, uid: late, count: 1, grantId: randomUUID() }));
});
test("bulk release claims roll once on replay and serialize with concurrent individual grants", async () => {
  const ref = await run(), uid = await join(ref);
  const release = { runId: ref.id, grantId: randomUUID(), count: 1, expectedTotal: 0, reason: "Synthetic roll" };
  await call("adminReleaseQuestDice", release);
  const requestId = randomUUID();
  const outcomes = await Promise.all(Array.from({ length: 4 }, () => action(ref, uid, 0, "roll", requestId)));
  assert.equal(outcomes.filter(result => !result.replay).length, 1);
  assert.ok(outcomes.every(result => result.player.normalGranted === 1 && result.player.bulkGranted === 1 && result.player.used === 1));
  assert.equal((await ref.collection("grants").get()).size, 2);
  const race = await run(), actor = await join(race);
  await Promise.allSettled([
    call("adminReleaseQuestDice", { ...release, runId: race.id, grantId: randomUUID() }),
    call("grantQuest", { runId: race.id, uid: actor, grantId: randomUUID(), kind: "normal", count: 14, reason: "Synthetic race" }),
  ]);
  const view = await call("getQuest", {}, actor);
  assert.equal(view.run.adminReleased, 1);
  assert.ok(view.player.normalGranted + view.dueDice <= 14);
});
test("bulk releases reject scheduled, stale and closed runs while committed replay survives finalization", async () => {
  const scheduled = await run({ rules: { ...rules, distribution: { ...rules.distribution, mode: "daily" } } });
  const request = { runId: scheduled.id, grantId: randomUUID(), count: 1, expectedTotal: 0, reason: "Synthetic close race" };
  await assert.rejects(call("adminReleaseQuestDice", request));
  const ref = await run(), uid = await join(ref);
  await assert.rejects(call("adminReleaseQuestDice", request));
  const release = { ...request, runId: ref.id, grantId: randomUUID() };
  const [delivery] = await Promise.allSettled([
    call("adminReleaseQuestDice", release), call("adminFinalizeQuest", { runId: ref.id, confirmed: true }),
  ]);
  assert.equal((await call("getQuest", {}, uid)).dueDice, 0);
  await finalizeAll(ref);
  assert.equal((await call("getQuest", { runId: ref.id, archive: true }, uid)).dueDice, 0);
  assert.ok([0, 1].includes((await ref.get()).get("adminReleased") ?? 0));
  if (delivery.status === "fulfilled") assert.equal((await call("adminReleaseQuestDice", release)).granted, false);
  else await assert.rejects(call("adminReleaseQuestDice", release));
  await assert.rejects(call("adminReleaseQuestDice", { ...release, grantId: randomUUID(), expectedTotal: 1 }));
});
test("daily carry-over grants use unique day+uid IDs and synchronize just once", async () => {
  const startsAt = Date.now() - 3 * 86400000;
  const ref = await run({ startsAt, rules: { ...rules, distribution: { ...rules.distribution, mode: "daily" } } });
  const uid = await join(ref), requestId = randomUUID();
  const received = await action(ref, uid, 0, "sync", requestId);
  assert.equal(received.player.normalGranted, 4);
  assert.equal((await action(ref, uid, 0, "sync", requestId)).player.normalGranted, 4);
  const grants = await ref.collection("grants").get();
  assert.equal(grants.size, 4);
  assert.ok(grants.docs.every(doc => doc.id.startsWith("day-") && doc.get("count") === 1));
  await assert.rejects(action(ref, uid, 1, "sync"));
  const unclaimed = await join(ref);
  assert.equal((await call("getQuest", {}, unclaimed)).dueDice, 4);
  await finalizeAll(ref);
  assert.equal((await call("getQuest", {}, unclaimed)).dueDice, 0);
  assert.equal((await call("getQuest", { runId: ref.id, archive: true }, unclaimed)).dueDice, 0);
});
test("eligibility flags are conjunctive, normalized like gacha, and saved at join", async () => {
  const ref = await run({ publicFlags: ["public", "subscriber", "nibuichi_winner", "x_account_match"], xAccountList: ["＠TEST_user"] });
  const uid = randomUUID();
  await db.doc(`users/${uid}`).set({ subscriber: false, xAccount: "@test_user" });
  await assert.rejects(call("joinQuest", { runId: ref.id }, uid), { code: "permission-denied" });
  await db.doc(`users/${uid}`).update({ subscriber: true });
  await assert.rejects(call("joinQuest", { runId: ref.id }, uid), { code: "permission-denied" });
  await db.doc(`nibuichi_daily/${getYesterdayJST6()}/predictions/${uid}`).set({ prediction: "nibuichi", result: "nibuichi" });
  await call("joinQuest", { runId: ref.id }, uid);
  await db.doc(`users/${uid}`).update({ subscriber: false, xAccount: "@other" });
  await seed(ref, uid, { normalGranted: 1 });
  await assert.rejects(action(ref, uid, 0), { code: "permission-denied" });
});
test("private codes unlock only their run, do not bypass eligibility, and never leak in archives or guest data", async () => {
  const code = "quest-test-code", codeHash = require("node:crypto").createHash("sha256").update(code).digest("hex");
  const ref = await run({ publicFlags: ["limited", "subscriber"], codeHash });
  const uid = randomUUID();
  await db.doc(`users/${uid}`).set({ subscriber: false });
  assert.equal((await call("getQuest", {}, uid)).run, null);
  await assert.rejects(call("unlockQuest", { code: "wrong-code" }, uid), { code: "permission-denied" });
  await call("unlockQuest", { code }, uid);
  assert.equal((await call("getQuest", {}, uid)).reason, "サブスク限定です");
  await assert.rejects(call("joinQuest", { runId: ref.id }, uid), { code: "permission-denied" });
  await db.doc(`users/${uid}`).update({ subscriber: true });
  await call("joinQuest", { runId: ref.id }, uid);
  await finalizeAll(ref);
  assert.ok(!JSON.stringify(await call("listQuestArchives", {})).includes(ref.id));
  await assert.rejects(call("listQuestArchives", { cursor: ref.id }));
  assert.equal((await call("getQuest", { runId: ref.id, archive: true }, uid)).run.id, ref.id);
  const publicRun = await run();
  await publicRun.collection("players").doc("_guest").set({ privateValue: "must-not-leak" });
  assert.equal((await call("getQuest", {}, null)).player, null);
});
test("event rescue verifies real result schema, release time, source and duplicate delivery", async () => {
  const ref = await run(), uid = await join(ref), eventId = "2026-11-23";
  await db.doc(`nibuichi_daily/${eventId}/predictions/${uid}`).set({
    prediction: "nibuichi", result: "nibuichi", createdAt: Timestamp.now(),
  });
  const claim = { runId: ref.id, source: "nibuichi", eventId };
  assert.equal((await call("claimQuestEventRescue", claim, uid)).granted, true);
  assert.equal((await call("claimQuestEventRescue", claim, uid)).granted, false);
  const other = await join(ref), neraiuchiId = randomUUID();
  await db.doc(`neraiuchiEvents/${neraiuchiId}`).set({ state: "draft", endsAt: Timestamp.fromMillis(Date.now() - 1000) });
  await db.doc(`neraiuchiEvents/${neraiuchiId}/entries/${other}`).set({ isWinner: true });
  const win = { runId: ref.id, source: "neraiuchi", eventId: neraiuchiId };
  await assert.rejects(call("claimQuestEventRescue", win, other));
  await db.doc(`neraiuchiEvents/${neraiuchiId}`).update({ state: "closed", closedAt: Timestamp.now() });
  assert.equal((await call("claimQuestEventRescue", win, other)).granted, true);
});
test("end-exclusive time and concurrent finalization cannot advance or grant after closure", async () => {
  const ref = await run(), uid = await join(ref);
  await seed(ref, uid, { normalGranted: 14 });
  await Promise.allSettled([action(ref, uid, 0), call("adminFinalizeQuest", { runId: ref.id, confirmed: true })]);
  await finalizeAll(ref);
  const player = (await ref.collection("players").doc(uid).get()).data();
  assert.equal(player.result.used, player.used);
  assert.equal(player.result.tileId, player.tileId);
  assert.ok([0, 1].includes(player.used));
  await assert.rejects(action(ref, uid, player.version));
  await assert.rejects(call("grantQuest", { runId: ref.id, uid, grantId: randomUUID(), kind: "rescue", count: 1, reason: "closed" }));
  const ended = await run({ endsAt: Date.now() + 1000 }), person = await join(ended);
  await seed(ended, person, { normalGranted: 14 });
  const end = (await ended.get()).get("endsAt");
  try {
    mock.method(Date, "now", () => end);
    await assert.rejects(action(ended, person, 0));
  } finally { mock.restoreAll(); }
  const granting = await run(), target = await join(granting);
  const grant = { runId: granting.id, uid: target, grantId: randomUUID(), kind: "rescue", count: 1, reason: "close race" };
  const [delivery] = await Promise.allSettled([call("grantQuest", grant),
    call("adminFinalizeQuest", { runId: granting.id, confirmed: true })]);
  await finalizeAll(granting);
  const frozen = (await granting.collection("players").doc(target).get()).data();
  assert.ok([0, 1].includes(frozen.rescueCredits));
  assert.ok(frozen.result);
  if (delivery.status === "fulfilled") assert.equal((await call("grantQuest", grant)).granted, false);
  else await assert.rejects(call("grantQuest", grant));
});
test("finalization resumes pages, hides partial summary, and never double-counts", async () => {
  const ref = await run(), batch = db.batch();
  for (let i = 0; i < 105; i++) batch.set(ref.collection("players").doc(`test-${String(i).padStart(3, "0")}`), {
    ...initialQuestState(), publicId: randomUUID(), displayName: "Test", normalGranted: 0,
    rescueGranted: 0, result: null, used: i % 2 ? 14 : 0, eligibleAt: Date.now(), eligibility: ["public"],
  });
  await batch.commit();
  const first = await call("adminFinalizeQuest", { runId: ref.id, confirmed: true });
  assert.equal(first.complete, false);
  assert.equal((await ref.get()).get("preparationCursor"), "test-024");
  assert.equal((await call("getQuest", {}, null)).run.summary, undefined);
  const second = await finalizeAll(ref);
  assert.equal(second.complete, true);
  assert.equal(second.summary.total, 105);
  assert.equal(second.summary.completed, 52);
  assert.deepEqual(await call("adminFinalizeQuest", { runId: ref.id, confirmed: true }), second);
  assert.equal((await ref.get()).get("state"), "archived");
});
test("tie ranks paginate consistently without exposing UID/private data", async () => {
  const ref = await run(), uid = await join(ref), batch = db.batch();
  for (let i = 0; i < 30; i++) batch.set(ref.collection("progress").doc(`public-${String(i).padStart(2, "0")}`), {
    displayName: `Test ${i}`, tileId: i >= 6 ? "s3-04" : "s3-03", level: 4, used: 9, score: 50, uid: "MUST_NOT_LEAK", originalRolls: [6],
  });
  await batch.commit();
  const first = await call("listQuestProgress", { runId: ref.id }, uid);
  const second = await call("listQuestProgress", { runId: ref.id, cursor: first.nextCursor }, uid);
  assert.equal(first.items.length, 25);
  assert.equal(new Set([...first.items, ...second.items].map(row => row.id)).size, 31);
  assert.deepEqual(first.items.map(row => row.rank), [...Array(24).fill(1), 25]);
  assert.deepEqual(second.items.map(row => row.rank), [...Array(5).fill(25), 31]);
  assert.equal(second.nextCursor, null);
  assert.equal(first.own.rank, 31);
  assert.ok(!JSON.stringify(first).includes("MUST_NOT_LEAK"));
  assert.ok(!JSON.stringify(first).includes("originalRolls"));
});
test("admin deletion confirms identity and version, removes every state and descendants, and keeps unrelated data", async () => {
  const survivor = await run(), survivingActor = await join(survivor);
  for (const state of ["draft", "published", "settling", "archived"]) {
    const ref = await run(), actor = await join(ref);
    await seed(ref, actor, { normalGranted: 14 });
    const descendants = [
      ref.collection("players").doc(actor).collection("actions").doc("saved-action"),
      ref.collection("turns").doc("1").collection("players").doc("saved-progress"),
      ref.collection("grants").doc("saved-grant"),
      ref.collection("unlocks").doc(actor),
    ];
    await Promise.all(descendants.map(doc => doc.set({ testOnly: true })));
    await ref.update({ state });
    const request = { runId: ref.id, version: 1, title: "Emulator only", confirmed: true };
    await assert.rejects(call("adminDeleteQuest", request, actor), { code: "permission-denied" });
    await assert.rejects(call("adminDeleteQuest", request, null), { code: "unauthenticated" });
    await assert.rejects(call("adminDeleteQuest", { ...request, title: "Wrong event" }), { code: "invalid-argument" });
    await assert.rejects(call("adminDeleteQuest", { ...request, version: 2 }), { code: "aborted" });
    await assert.rejects(call("adminDeleteQuest", { ...request, confirmed: false }));
    assert.equal((await ref.get()).get("state"), state);
    const deleted = await Promise.all([call("adminDeleteQuest", request), call("adminDeleteQuest", request)]);
    assert.ok(deleted.every(result => result.deleted));
    assert.equal((await ref.get()).exists, false);
    assert.equal((await ref.collection("players").doc(actor).get()).exists, false);
    for (const doc of descendants) assert.equal((await doc.get()).exists, false);
    assert.equal((await db.doc("questConfig/current").get()).exists, false);
    assert.equal((await call("adminListQuest", { runId: ref.id })).items.length, 0);
    assert.equal((await call("adminDeleteQuest", request)).replay, true);
    await assert.rejects(action(ref, actor, 0), { code: "not-found" });
    assert.equal((await db.doc(`users/${actor}`).get()).get("points"), 42);
  }
  assert.equal((await survivor.get()).exists, true);
  assert.equal((await survivor.collection("players").doc(survivingActor).get()).exists, true);
  const batch = db.batch(), data = (await survivor.get()).data();
  for (let index = 0; index < 21; index++) batch.set(db.collection("questRuns").doc(), { ...data, createdAt: Date.now() + index + 1 });
  await batch.commit();
  assert.ok((await call("adminListQuest", {})).items.every(item => item.id !== survivor.id));
  assert.equal((await call("adminListQuest", { runId: survivor.id })).items[0].id, survivor.id);
});
test("admin deletion stops writes, resumes failed cleanup automatically, and cannot resurrect a deleted run", async () => {
  const ref = await run(), actor = await join(ref);
  await seed(ref, actor, { normalGranted: 14 });
  const request = { runId: ref.id, version: 1, title: "Emulator only", confirmed: true };
  const outage = mock.method(db, "recursiveDelete", async () => { throw new Error("Synthetic cleanup outage"); });
  try { await assert.rejects(call("adminDeleteQuest", request), { code: "internal" }); }
  finally { outage.mock.restore(); }
  assert.equal((await ref.get()).get("state"), "deleting");
  assert.equal((await call("getQuest", {}, actor)).run, null);
  await assert.rejects(action(ref, actor, 0));
  const draft = { title: "Emulator only", description: "", thumbnail: "/quest/menu-thumbnail-v2.jpg",
    startsAt: Date.now() - 600000, endsAt: Date.now() + 600000,
    publicFlags: ["public"], xAccountList: [], accessCode: "", rules };
  await assert.rejects(call("adminSaveQuest", { runId: ref.id, version: 1, draft }));
  await call("adminFinalizeQuest", { runId: ref.id, confirmed: true });
  assert.equal((await ref.get()).get("state"), "deleting");
  const next = await run(), nextActor = await join(next);
  await api.finalizeEndedQuest.run({});
  assert.equal((await ref.get()).exists, false);
  assert.equal((await ref.collection("players").doc(actor).get()).exists, false);
  assert.equal((await db.doc("questConfig/current").get()).get("runId"), next.id);
  assert.equal((await next.collection("players").doc(nextActor).get()).exists, true);
  assert.equal((await call("adminDeleteQuest", request)).replay, true);
  await assert.rejects(call("adminSaveQuest", { runId: ref.id, version: 1, draft }), { code: "not-found" });
  await call("adminFinalizeQuest", { runId: ref.id, confirmed: true });
  assert.equal((await ref.get()).exists, false);
});
test("publishing needs no simulation or review but preserves confirmation, version, period and admin checks", async () => {
  const old = await run();
  await finalizeAll(old);
  const draft = {
    title: "Test draft", description: "", thumbnail: "/quest/menu-thumbnail-v2.jpg",
    startsAt: Date.now() + 600000, endsAt: Date.now() + 1200000, publicFlags: ["public"],
    xAccountList: [], accessCode: "", rules,
  };
  const saved = await call("adminSaveQuest", { draft });
  const publish = { runId: saved.runId, version: saved.version, confirmed: true };
  await assert.rejects(call("adminPublishQuest", { ...publish, confirmed: false }));
  await assert.rejects(call("adminPublishQuest", publish, randomUUID()), { code: "permission-denied" });
  await db.doc(`questRuns/${saved.runId}`).update({ endsAt: Date.now() - 1 });
  await assert.rejects(call("adminPublishQuest", publish));
  const updated = await call("adminSaveQuest", { runId: saved.runId, version: saved.version, draft });
  await assert.rejects(call("adminPublishQuest", publish));
  await assert.rejects(call("adminPublishQuest", { ...publish, version: updated.version, confirmed: false }));
  await call("adminPublishQuest", { ...publish, version: updated.version });
  const published = await db.doc(`questRuns/${saved.runId}`).get();
  assert.equal(published.get("state"), "published");
  assert.equal(published.get("simulation"), undefined);
  assert.equal(published.get("confirmations"), "");
  await assert.rejects(call("adminSaveQuest", { runId: saved.runId, version: updated.version + 1, draft }));
  const another = await call("adminSaveQuest", { draft });
  await assert.rejects(call("adminPublishQuest", { ...another, confirmed: true }));
  await finalizeAll(db.doc(`questRuns/${saved.runId}`));
  await call("adminPublishQuest", { ...another, confirmed: true, reviewNote: "" });
});
test("client Rules deny all Quest data to participants and admins, including nested/private paths", async () => {
  const app = initializeApp({ projectId: "demo-yumetsuki", apiKey: "fake-api-key" }, `quest-${randomUUID()}`);
  clients.push(app);
  const auth = getAuth(app);
  connectAuthEmulator(auth, `http://${process.env.FIREBASE_AUTH_EMULATOR_HOST}`, { disableWarnings: true });
  const user = (await createUserWithEmailAndPassword(auth, `quest-${randomUUID()}@example.test`, "test-password")).user;
  await db.doc(`admins/${user.uid}`).set({ testOnly: true });
  const store = clientFirestore(app);
  const [host, port] = process.env.FIRESTORE_EMULATOR_HOST.split(":");
  connectFirestoreEmulator(store, host, Number(port));
  for (const path of ["questConfig/current", "questRuns/private", `questRuns/private/players/${user.uid}`,
    "questRuns/private/progress/public", "questRuns/private/turns/8/players/public", "questRuns/private/grants/id"]) {
    await db.doc(path).set({ secret: true });
    await assert.rejects(getDoc(doc(store, path)), { code: "permission-denied" });
    await assert.rejects(setDoc(doc(store, path), { score: 999 }), { code: "permission-denied" });
  }
});

test("PSA last slot is atomic and fallback rewards settle once", async () => {
  const random = mock.method(require("node:crypto"), "randomInt", (_min, max) => max === 7 ? 2 : 1);
  try {
    const ref = await run({ rules: { ...rules, psaLimit: 2 } });
    const users = await Promise.all([join(ref), join(ref), join(ref)]);
    await Promise.all(users.map(uid => seed(ref, uid, { psaFragments: 4, normalGranted: 3 })));
    const requests = users.map(() => randomUUID());
    const results = await Promise.all(users.map((uid, index) => action(ref, uid, 0, "roll", requests[index])));
    const reserved = users.filter((_uid, index) => results[index].player.psaReserved);
    assert.equal(reserved.length, 2);
    assert.equal((await ref.get()).get("psaReservedCount"), 2);
    const replay = await Promise.all(users.map((uid, index) => action(ref, uid, 0, "roll", requests[index])));
    assert.ok(replay.every(result => result.replay));
    assert.equal((await ref.get()).get("psaReservedCount"), 2);
    const tower = await seed(ref, reserved[0], { tileId: "s3-20" });
    const moved = await action(ref, reserved[0], tower.version);
    assert.equal(moved.player.psaReserved, false);
    assert.equal(moved.player.psaFragments, 0);
    assert.equal((await ref.get()).get("psaReservedCount"), 2);
    const loser = users.find(uid => !reserved.includes(uid));
    const retry = await seed(ref, loser, { tileId: "s1-00" });
    const closed = await action(ref, loser, retry.version);
    assert.equal(closed.player.psaFragments, 4);
    assert.notEqual(closed.player.psaReserved, true);
    assert.equal((await call("getQuest", {}, loser)).run.psaRemaining, 0);
    await db.doc(`nanikaGachaRights/${reserved[1]}`).set({ uid: reserved[1], psa: 2, points: 7 });
    await Promise.all(Array.from({ length: 2 }, () => call("adminFinalizeQuest", { runId: ref.id, confirmed: true })));
    await call("adminFinalizeQuest", { runId: ref.id, confirmed: true });
    assert.equal((await db.doc(`nanikaGachaRights/${reserved[0]}`).get()).exists, false);
    const rights = await db.doc(`nanikaGachaRights/${reserved[1]}`).get();
    assert.equal(rights.get("psa"), 3);
    assert.equal(rights.get("points"), 7);
    assert.equal((await ref.collection("players").doc(reserved[1]).get()).get("psaTicketIssued"), true);
    assert.equal((await db.doc(`nanikaGachaRights/${loser}`).get()).exists, false);
  } finally { random.mock.restore(); }
});

test("PSA slots released before the cap remain available, and tiles are collectible only once", async () => {
  const random = mock.method(require("node:crypto"), "randomInt", (_min, max) => max === 7 ? 2 : 1);
  try {
    const ref = await run({ rules: { ...rules, psaLimit: 2 } });
    const first = await join(ref), second = await join(ref);
    await seed(ref, first, { psaFragments: 4, normalGranted: 3 });
    const reserved = await action(ref, first, 0);
    assert.equal(reserved.player.psaReserved, true);
    assert.equal((await ref.get()).get("psaReservedCount"), 1);
    const tower = await seed(ref, first, { tileId: "s3-20" });
    await action(ref, first, tower.version);
    assert.equal((await ref.get()).get("psaReservedCount"), 0);
    await seed(ref, second, { normalGranted: 3 });
    const fragment = await action(ref, second, 0);
    assert.equal(fragment.player.psaFragments, 1);
    const revisit = await seed(ref, second, { tileId: "s1-00" });
    const same = await action(ref, second, revisit.version);
    assert.equal(same.player.psaFragments, 1);
    assert.deepEqual(same.player.psaCollectedTiles, ["s1-02"]);
  } finally { random.mock.restore(); }
});

test("PSA disabled and legacy runs neither collect fragments nor issue tickets", async () => {
  const random = mock.method(require("node:crypto"), "randomInt", (_min, max) => max === 7 ? 2 : 1);
  try {
    for (const configured of [rules, { ...rules, psaLimit: 0 }]) {
      const ref = await run({ rules: configured }), uid = await join(ref);
      await seed(ref, uid, { psaFragments: 4, normalGranted: 3 });
      const moved = await action(ref, uid, 0);
      assert.equal(moved.player.psaFragments, 4);
      assert.notEqual(moved.player.psaReserved, true);
      await seed(ref, uid, { psaReserved: true });
      await call("adminFinalizeQuest", { runId: ref.id, confirmed: true });
      assert.equal((await db.doc(`nanikaGachaRights/${uid}`).get()).exists, false);
    }
  } finally { random.mock.restore(); }
});

test("interval batches carry over to late joiners and concurrent claims grant each slot once", async () => {
  const hour = 3600000;
  const ref = await run({ startsAt: Date.now() - 7 * hour, endsAt: Date.now() + 24 * hour,
    rules: { ...rules, distribution: { ...rules.distribution, mode: "interval", intervalHours: 2, intervalCount: 3 } } });
  const uid = await join(ref);
  assert.equal((await call("getQuest", {}, uid)).dueDice, 12);
  const request = randomUUID();
  const rolls = await Promise.all(Array.from({ length: 4 }, () => action(ref, uid, 0, "roll", request)));
  assert.ok(rolls.every(result => result.player.normalGranted === 12 && result.player.used === 1));
  assert.equal((await ref.collection("grants").get()).size, 12);
  await ref.update({ startsAt: Date.now() - 9 * hour });
  const syncId = randomUUID();
  const synced = await Promise.all(Array.from({ length: 3 }, () => action(ref, uid, 1, "sync", syncId)));
  assert.ok(synced.every(result => result.player.normalGranted === 14 && result.player.used === 1));
  assert.equal((await ref.collection("grants").get()).size, 14);
  assert.equal((await call("getQuest", {}, uid)).dueDice, 0);
  const late = await join(ref);
  assert.equal((await call("getQuest", {}, late)).dueDice, 14);
  const received = await action(ref, late, 0, "sync");
  assert.equal(received.player.normalGranted, 14);
  assert.equal((await ref.collection("grants").get()).size, 28);
  await assert.rejects(call("adminReleaseQuestDice", { runId: ref.id, grantId: randomUUID(), count: 1,
    reason: "Emulator only", expectedTotal: 0 }));
});

test("rank settlement awards by fragments and counts top toward the upper minimum without capping lower", async () => {
  const ref = await run({ rules: { ...rules, psaLimit: 1, psaRanking: true, upperSeats: 1, lowerSeats: 1 } });
  const uids = await Promise.all(Array.from({ length: 4 }, () => join(ref)));
  await Promise.all([
    seed(ref, uids[0], { tileId: "s4-08", level: 15, starPoints: 168, reachedStages: [1, 2, 3, 4] }),
    seed(ref, uids[1], { tileId: "s3-17", psaFragments: 2 }),
    seed(ref, uids[2], { tileId: "s2-05", psaFragments: 6 }),
    seed(ref, uids[3], { tileId: "s1-02", psaFragments: 4 }),
  ]);
  let response;
  for (let i = 0; i < 6 && !response?.complete; i++) {
    response = await call("adminFinalizeQuest", { runId: ref.id, confirmed: true });
  }
  assert.equal(response.complete, true);
  const results = await Promise.all(uids.map(uid => ref.collection("players").doc(uid).get()));
  assert.deepEqual(results.map(doc => doc.get("result.group")), ["top", "middle", "lower", "lower"]);
  assert.equal((await db.doc(`nanikaGachaRights/${uids[2]}`).get()).get("psa"), 1);
  assert.equal((await db.doc(`nanikaGachaRights/${uids[3]}`).get()).exists, false);
  await call("adminFinalizeQuest", { runId: ref.id, confirmed: true });
  assert.equal((await db.doc(`nanikaGachaRights/${uids[2]}`).get()).get("psa"), 1);
});

test("minimum settlement paginates tied candidates and concurrent retries without duplicate rights", async () => {
  const ref = await run({ rules: { ...rules, psaLimit: 103, psaRanking: true, upperSeats: 3, lowerSeats: 4 } });
  const ids = Array.from({ length: 205 }, (_, index) => `rank-${ref.id}-${String(index).padStart(3, "0")}`);
  const batch = db.batch();
  for (const uid of ids) {
    const player = { ...initialQuestState(), publicId: uid, displayName: "Test", normalGranted: 14,
      rescueGranted: 0, result: null, eligibleAt: Date.now(), eligibility: ["public"],
      psaFragments: 2, rescueUsed: true, used: 14 };
    updateQuestScore(player, rules);
    batch.set(ref.collection("players").doc(uid), player);
  }
  await batch.commit();
  let complete = false;
  for (let attempt = 0; attempt < 15 && !complete; attempt++) {
    const responses = await Promise.all(Array.from({ length: 2 }, () =>
      call("adminFinalizeQuest", { runId: ref.id, confirmed: true })));
    complete = responses.some(response => response.complete);
  }
  assert.equal(complete, true);
  const players = (await ref.collection("players").orderBy(admin.firestore.FieldPath.documentId()).get()).docs;
  assert.equal(players.filter(doc => doc.get("psaTicketIssued")).length, 103);
  assert.deepEqual(players.filter(doc => doc.get("psaTicketIssued")).map(doc => doc.id), ids.slice(-103));
  assert.deepEqual(players.filter(doc => doc.get("result.group") === "upper").map(doc => doc.id), ids.slice(-3));
  assert.deepEqual(players.filter(doc => doc.get("result.group") === "lower").map(doc => doc.id), ids.slice(0, 4));
  const summary = (await ref.get()).get("summary");
  assert.equal(summary.total, 205);
  assert.deepEqual(summary.groups, { top: 0, upper: 3, middle: 198, lower: 4 });
  await call("adminFinalizeQuest", { runId: ref.id, confirmed: true });
  const rights = await Promise.all(ids.slice(-103).map(uid => db.doc(`nanikaGachaRights/${uid}`).get()));
  assert.ok(rights.every(doc => doc.get("psa") === 1));
});

test("minimum shortages prioritize upper and ranked PSA excludes empty or stage-four players", async () => {
  const ref = await run({ rules: { ...rules, psaLimit: 10, psaRanking: true, upperSeats: 10, lowerSeats: 10 } });
  const ids = await Promise.all(Array.from({ length: 3 }, () => join(ref)));
  await seed(ref, ids[0], { tileId: "s4-00", reachedStages: [1, 2, 3, 4], psaFragments: 8 });
  await seed(ref, ids[1], { psaFragments: 1 });
  let response;
  for (let attempt = 0; attempt < 10 && !response?.complete; attempt++) {
    response = await call("adminFinalizeQuest", { runId: ref.id, confirmed: true });
  }
  assert.equal(response.complete, true);
  const players = await Promise.all(ids.map(uid => ref.collection("players").doc(uid).get()));
  assert.ok(players.every(doc => doc.get("result.group") === "upper"));
  assert.deepEqual(players.map(doc => doc.get("psaTicketIssued") === true), [false, true, false]);
});

async function settleMinimumRun(ref) {
  let response;
  for (let attempt = 0; attempt < 30 && !response?.complete; attempt++) {
    response = await call("adminFinalizeQuest", { runId: ref.id, confirmed: true });
  }
  assert.equal(response.complete, true);
  return (await ref.collection("players").get()).docs;
}

test("minimums retain all score-qualified upper and lower players, and unmodified middle players", async () => {
  const ref = await run({ rules: { ...rules, upperSeats: 2, lowerSeats: 2 } });
  const changes = [
    { tileId: "s4-08", starPoints: 168, reachedStages: [1, 2, 3, 4] },
    { tileId: "s4-00", starPoints: 60 }, { tileId: "s4-00", starPoints: 72 },
    { tileId: "s3-15" }, { tileId: "s1-01" }, { tileId: "s1-02" }, { tileId: "s1-03" },
  ];
  const ids = await Promise.all(changes.map(() => join(ref)));
  await Promise.all(ids.map((uid, index) => seed(ref, uid, changes[index])));
  await settleMinimumRun(ref);
  const players = await Promise.all(ids.map(uid => ref.collection("players").doc(uid).get()));
  assert.deepEqual(players.map(doc => doc.get("result.group")), ["top", "upper", "upper", "middle", "lower", "lower", "lower"]);
  assert.deepEqual((await ref.get()).get("summary.groups"), { top: 1, upper: 2, middle: 1, lower: 3 });
});

test("upper shortages promote only the deficit and leave the remaining score-based lower group intact", async () => {
  const ref = await run({ rules: { ...rules, upperSeats: 2, lowerSeats: 0 } });
  const ids = await Promise.all(Array.from({ length: 4 }, () => join(ref)));
  await Promise.all(ids.map((uid, index) => seed(ref, uid, { tileId: `s1-0${index + 1}` })));
  await settleMinimumRun(ref);
  const players = await Promise.all(ids.map(uid => ref.collection("players").doc(uid).get()));
  assert.deepEqual(players.map(doc => doc.get("result.group")), ["lower", "lower", "upper", "upper"]);
});

test("lower shortages can demote surplus upper players but never top or the upper minimum", async () => {
  for (const upperSeats of [3, 5]) {
    const ref = await run({ rules: { ...rules, upperSeats, lowerSeats: 2 } });
    const ids = await Promise.all(Array.from({ length: 5 }, () => join(ref)));
    await seed(ref, ids[0], { tileId: "s4-08", starPoints: 168, reachedStages: [1, 2, 3, 4] });
    await Promise.all(ids.slice(1).map((uid, index) => seed(ref, uid, { tileId: "s4-00", starPoints: 36 + index * 12 })));
    await settleMinimumRun(ref);
    const players = await Promise.all(ids.map(uid => ref.collection("players").doc(uid).get()));
    assert.deepEqual(players.map(doc => doc.get("result.group")), upperSeats === 3
      ? ["top", "lower", "lower", "upper", "upper"] : ["top", "upper", "upper", "upper", "upper"]);
  }
});

test("only a lower minimum shortage overrides rescue; other rescued players retain middle", async () => {
  const ref = await run({ rules: { ...rules, lowerSeats: 1 } });
  const ids = await Promise.all(Array.from({ length: 3 }, () => join(ref)));
  await Promise.all(ids.map((uid, index) => seed(ref, uid, { tileId: `s1-0${index + 1}`, rescueUsed: true })));
  await settleMinimumRun(ref);
  const players = await Promise.all(ids.map(uid => ref.collection("players").doc(uid).get()));
  assert.deepEqual(players.map(doc => doc.get("result.group")), ["lower", "middle", "middle"]);
  assert.ok(players.every(doc => doc.get("result.rescueUsed") === true));
});

test("unfinished fixed-seat settlement restarts its counts and clears old selections without repeating PSA rights", async () => {
  const ref = await run({ rules: { ...rules, upperSeats: 1, lowerSeats: 1, psaLimit: 1 } });
  const ids = await Promise.all(Array.from({ length: 2 }, () => join(ref)));
  await seed(ref, ids[0], { tileId: "s1-01", quotaGroup: "upper", psaReserved: true, psaTicketIssued: true });
  await seed(ref, ids[1], { tileId: "s4-00", starPoints: 60, quotaGroup: "lower" });
  await db.doc(`nanikaGachaRights/${ids[0]}`).set({ psa: 1 });
  await ref.update({ state: "settling", selection: { phase: "results", count: 0 }, cursor: ids[0],
    summary: { total: 1, groups: { top: 0, upper: 1, middle: 0, lower: 0 },
      completed: 0, completedGroups: { top: 0, upper: 0, middle: 0, lower: 0 }, stages: { 1: 1, 2: 0, 3: 0, 4: 0 } } });
  await settleMinimumRun(ref);
  const players = await Promise.all(ids.map(uid => ref.collection("players").doc(uid).get()));
  assert.deepEqual(players.map(doc => doc.get("result.group")), ["lower", "upper"]);
  assert.equal((await ref.get()).get("summary.total"), 2);
  assert.equal((await db.doc(`nanikaGachaRights/${ids[0]}`).get()).get("psa"), 1);
});

test("one-day reopening preserves settled Hope and fragment rights through recalculation", async () => {
  const now = Date.now();
  const ref = await run({ rules: { ...rules, psaLimit: 1, psaRanking: true,
    rescue: { ...rules.rescue, enabled: false } }, adminReleased: 14 });
  const won = await join(ref), waiting = await join(ref), newCandidate = await join(ref);
  const wonAccount = ref.collection("players").doc(won);
  const wonPlay = wonAccount.collection("plays").doc("1");
  await wonPlay.update({ psaFragments: 5 });
  const initial = await call("getQuest", {}, won);
  await action(ref, won, initial.player.version);
  await ref.update({ endsAt: now - 1, hope: { state: "queued", candidateLimit: 3,
    challengerLimit: 2, startsAt: now - 1, endsAt: now + 600000 } });
  const finalize = () => call("adminFinalizeQuest", { runId: ref.id, confirmed: true });
  for (let i = 0; i < 10; i++) {
    if ((await finalize()).waitingForHope) break;
  }
  const priorHope = (await ref.get()).get("hope");
  assert.equal(priorHope.state, "open");
  // Seed a resolved win and a separate unresolved right with deterministic scores.
  const wonEntryRef = ref.collection("hopeEntries").doc(won);
  const waitingEntryRef = ref.collection("hopeEntries").doc(waiting);
  const wonEntry = { ...(await wonEntryRef.get()).data(), score: 0, prepared: true, die: 6, resolvedAt: now };
  const waitingEntry = { ...(await waitingEntryRef.get()).data(), score: 1, prepared: true };
  await wonEntryRef.set(wonEntry);
  await waitingEntryRef.set(waitingEntry);
  const originalReceipt = (await ref.collection("rewards").doc(won).get()).data();
  assert.ok(originalReceipt);
  const { startsAt, ...pausedHope } = priorHope;
  await ref.update({ hope: { ...pausedHope, state: "ready", cutoff: 2, endsAt: now + 600000 },
    categoryPrizes: { revision: 3, prizes: {} } });
  const extension = { runId: ref.id, hopeEndsAt: now + 172800000 };
  await assert.rejects(call("adminExtendSettledQuest", extension, won), { code: "permission-denied" });
  assert.equal((await call("adminExtendSettledQuest", extension)).endsAt, now - 1 + 86400000);
  await assert.rejects(call("adminExtendSettledQuest", extension));
  const reopened = await call("getQuest", {}, won);
  assert.equal(reopened.run.state, "published");
  assert.equal(reopened.player.used, 1);
  assert.equal(reopened.player.result, null);
  assert.equal(reopened.hope.die, 6);
  assert.equal((await action(ref, won, reopened.player.version)).player.used, 2);
  await assert.rejects(call("playQuestHope", { runId: ref.id, slotId: 1, action: "roll" }, waiting));
  await assert.rejects(finalize());
  await wonPlay.update({ psaFragments: 0 });
  await ref.collection("players").doc(newCandidate).collection("plays").doc("1").update({ psaFragments: 6 });
  await ref.update({ endsAt: now - 1, "hope.startsAt": now - 1 });
  for (let i = 0; i < 10; i++) {
    if ((await finalize()).waitingForHope) break;
  }
  assert.equal((await ref.get()).get("hope.state"), "open");
  assert.deepEqual((await wonEntryRef.get()).data(), wonEntry);
  assert.deepEqual((await waitingEntryRef.get()).data(), waitingEntry);
  assert.equal((await wonPlay.get()).get("result.hopePromoted"), true);
  assert.deepEqual((await ref.collection("rewards").doc(won).get()).data(), originalReceipt);
  assert.equal((await db.doc(`nanikaGachaRights/${won}`).get()).get("psa"), 1);
  assert.equal((await db.doc(`nanikaGachaRights/${newCandidate}`).get()).get("psa"), 1);
  assert.equal((await ref.get()).get("summary.presentRewards"), undefined);
  assert.equal((await ref.get()).get("categoryPrizes.revision"), 3);
  const listed = await call("adminListQuestHope", { runId: ref.id });
  assert.equal(listed.items.length, 3);
  assert.ok((await call("getQuest", {}, newCandidate)).hope);
  assert.equal((await call("playQuestHope", { runId: ref.id, slotId: 1, action: "roll" }, won)).die, 6);
});

test("extended settlement orders equal scores by board progress and keeps exact quota ties together", async () => {
  const now = Date.now(), ref = await run({
    rules: { ...rules, upperSeats: 1, lowerSeats: 1 },
  });
  const ids = ["first-low", "second-high", "third-middle", "fourth-high", "fifth-low"]
    .map(label => `${label}-${ref.id}`);
  for (const [index, tileId] of ["s1-01", "s1-05", "s1-03", "s1-05", "s1-01"].entries()) {
    await join(ref, ids[index]);
    await ref.collection("players").doc(ids[index]).collection("plays").doc("1").update({ score: 55, tileId });
  }
  await ref.update({ endsAt: now - 1, extension: { previousEndsAt: now - 86400000 } });
  await settleMinimumRun(ref);
  const results = await Promise.all(ids.map(uid => ref.collection("players").doc(uid).get()));
  assert.deepEqual(results.map(doc => doc.get("result.group")), ["lower", "upper", "middle", "upper", "lower"]);
});

test("extended Hope selects the less advanced equal-score candidate and passes on an exact tie", async () => {
  for (const tied of [false, true]) {
    const now = Date.now(), ref = await run();
    const more = await join(ref), less = await join(ref), held = await join(ref);
    const plays = ref.collection("players");
    await plays.doc(more).collection("plays").doc("1").update({ score: 24, tileId: "s1-04" });
    await plays.doc(less).collection("plays").doc("1").update({ score: 24, tileId: tied ? "s1-04" : "s1-02" });
    const heldPlay = (await plays.doc(held).collection("plays").doc("1").get()).data();
    const entry = { slotId: 1, score: 1, playId: heldPlay.publicPlayId, displayName: heldPlay.displayName,
      prepared: true, die: 5, resolvedAt: now };
    await ref.collection("hopeEntries").doc(held).set(entry);
    await ref.update({ endsAt: now - 1, extension: { previousEndsAt: now - 86400000 },
      hope: { state: "queued", candidateLimit: 1, challengerLimit: 1, cutoff: 2,
        startsAt: now - 1, endsAt: now + 600000 } });
    for (let i = 0; i < 10; i++) {
      if ((await call("adminFinalizeQuest", { runId: ref.id, confirmed: true })).waitingForHope) break;
    }
    assert.equal((await ref.get()).get("hope.state"), "open");
    assert.equal((await ref.get()).get("extension.additionalHopeUid"), tied ? undefined : less);
    assert.deepEqual((await ref.collection("hopeEntries").doc(held).get()).data(), entry);
    assert.equal((await plays.doc(held).collection("plays").doc("1").get()).get("result.hopePromoted"), true);
    assert.equal((await ref.collection("hopeEntries").get()).size, tied ? 1 : 2);
  }
});

test("future Hope uses a candidate's lowest guarantee slot and skips exact cutoff ties", async () => {
  for (const exactTie of [false, true]) {
    const now = Date.now();
    const ref = await run({ rules: { ...rules, rescue: { ...rules.rescue, enabled: false } } });
    const mixed = await join(ref), single = await join(ref);
    const players = ref.collection("players");
    for (const [uid, slot, score, tileId] of [
      [mixed, 1, 45, "s2-05"],
      [mixed, 2, 42, "s2-02"],
      [mixed, 3, 58, "s3-05"],
      [single, 1, 42, exactTie ? "s2-02" : "s2-03"],
    ]) {
      const actor = players.doc(uid), play = actor.collection("plays").doc(String(slot));
      const seed = (await actor.collection("plays").doc("1").get()).data();
      await play.set({ ...seed, slotId: slot, publicPlayId: slot === 1 ? seed.publicPlayId : randomUUID(),
        score, tileId, used: 14 });
    }
    await ref.update({ endsAt: now - 1, hope: { state: "queued", candidateLimit: 1, challengerLimit: 1,
      startsAt: now - 1, endsAt: now + 600000 } });
    for (let i = 0; i < 10; i++) {
      if ((await call("adminFinalizeQuest", { runId: ref.id, confirmed: true })).waitingForHope) break;
    }
    const preview = await call("adminListQuestHope", { runId: ref.id });
    assert.deepEqual(preview.items.map(x => [x.slotId, x.score]), exactTie ? [] : [[2, 42]]);
    const mixedView = await call("getQuest", {}, mixed);
    const singleView = await call("getQuest", {}, single);
    assert.equal(mixedView.hope?.slotId, exactTie ? undefined : 2);
    assert.equal(singleView.hope, null);
    await assert.rejects(call("playQuestHope", { runId: ref.id, slotId: 1, action: "prepare" }, single), { code: "permission-denied" });
    if (!exactTie) {
      assert.equal((await call("playQuestHope", { runId: ref.id, slotId: 2, action: "prepare" }, mixed)).prepared, true);
    }
  }
});

test("Hope opening freezes prizes and releases each account's per-slot claims when its results become final", async () => {
  const ref = await run({ rules: { ...rules, rescue: { ...rules.rescue, enabled: false } } });
  const outsider = await join(ref), challenger = await join(ref), expiry = await join(ref);
  const play = (uid, slot = 1) => ref.collection("players").doc(uid).collection("plays").doc(String(slot));
  await play(outsider).update({ score: 80 });
  await play(challenger).update({ score: 20 });
  await play(challenger, 2).set({ ...(await play(challenger).get()).data(), slotId: 2,
    publicPlayId: randomUUID(), score: 30 });
  await play(expiry).update({ score: 25 });

  const save = revision => call("adminSaveQuestCategoryPrizes", { runId: ref.id, revision,
    prizes: { upper: { kind: "points", points: 50 }, middle: { kind: "points", points: 20 },
      lower: { kind: "points", points: 10 } } });
  const claim = (actor, slotId = 1) => call("claimQuestCategoryPrize", { runId: ref.id, slotId, choice: "points" }, actor);
  const view = (actor, slotId = 1) => call("getQuest", { runId: ref.id, slotId }, actor);
  const finalize = () => call("adminFinalizeQuest", { runId: ref.id, confirmed: true });
  await save(0);
  const now = Date.now();
  await ref.update({ endsAt: now - 1, hope: { state: "queued", candidateLimit: 2, challengerLimit: 2,
    endsAt: now + 600000 } });
  for (let i = 0; i < 12; i++) if ((await finalize()).waitingForHope) break;
  assert.equal((await ref.get()).get("hope.state"), "ready");
  assert.equal((await view(outsider)).resultFinal, false);
  await assert.rejects(claim(outsider), { code: "failed-precondition" });
  await save(1);
  await call("adminStartQuestHope", { runId: ref.id, endsAt: now + 600000 });
  await assert.rejects(save(2), { code: "failed-precondition" });

  const outsiderView = await view(outsider);
  assert.equal(outsiderView.run.categoryPrizesLocked, true);
  assert.equal(outsiderView.resultFinal, true);
  assert.equal(outsiderView.categoryPrize.prize.points, 50);
  await Promise.all([claim(outsider), claim(outsider)]);
  assert.equal((await db.doc(`users/${outsider}`).get()).get("points"), 92);

  assert.equal((await view(challenger, 2)).resultFinal, false);
  await assert.rejects(claim(challenger, 2), { code: "failed-precondition" });
  await call("playQuestHope", { runId: ref.id, slotId: 1, action: "prepare" }, challenger);
  await assert.rejects(claim(challenger), { code: "failed-precondition" });
  const { die } = await call("playQuestHope", { runId: ref.id, slotId: 1, action: "roll" }, challenger);
  assert.equal((await view(challenger)).categoryPrize.prize.points, die >= 4 ? 20 : 10);
  assert.equal((await view(challenger, 2)).resultFinal, true);
  await Promise.all([claim(challenger), claim(challenger, 2)]);
  assert.equal((await db.doc(`users/${challenger}`).get()).get("points"), die >= 4 ? 72 : 62);

  await assert.rejects(claim(expiry), { code: "failed-precondition" });
  await ref.update({ "hope.endsAt": Date.now() - 1 });
  assert.equal((await view(expiry)).resultFinal, true);
  await claim(expiry);
  assert.equal(await finalize().then(result => result.complete), true);
  await claim(expiry);
  assert.equal((await db.doc(`users/${expiry}`).get()).get("points"), 52);
});

test("new Quest fragment receipts are ranked after Ad quota losses while the other slots keep their fragments", async () => {
  const ref = await run({ rules: { ...rules, psaForfeitOnAd: true, psaLimit: 1, psaRanking: true,
    upperSeats: 1, upperMin: 68 } });
  const promoted = await join(ref), winner = await join(ref);
  const slots = ref.collection("players").doc(promoted).collection("plays");
  const first = await slots.doc("1").get();
  await slots.doc("1").update({ score: 65, tileId: "s3-10", psaFragments: 10 });
  await slots.doc("2").set({ ...first.data(), slotId: 2, publicPlayId: randomUUID(),
    score: 32, tileId: "s2-02", psaFragments: 2 });
  await ref.collection("players").doc(winner).collection("plays").doc("1").update({
    score: 62, tileId: "s4-00", reachedStages: [1, 2, 3, 4], psaFragments: 5,
  });
  await settleMinimumRun(ref);
  const [upper, remaining, tower] = await Promise.all([slots.doc("1").get(), slots.doc("2").get(),
    ref.collection("players").doc(winner).collection("plays").doc("1").get()]);
  assert.equal(upper.get("result.group"), "upper");
  assert.equal(upper.get("psaForfeited"), true);
  assert.equal(upper.get("psaFragments"), 0);
  assert.equal(remaining.get("psaFragments"), 2);
  assert.equal((await slots.parent.get()).get("psaFragments"), 2);
  assert.equal(tower.get("result.group"), "middle");
  assert.equal(tower.get("psaFragments"), 5);
  assert.equal((await ref.collection("rewards").doc(winner).get()).exists, true);
  assert.equal((await ref.collection("rewards").doc(promoted).get()).exists, false);
});

test("archiving automatically issues unclaimed gacha rights once per slot, including multiple rights of one tier", async () => {
  const ref = await run();
  const winner = await join(ref), other = await join(ref);
  const slots = ref.collection("players").doc(winner).collection("plays");
  const first = (await slots.doc("1").get()).data();
  await slots.doc("2").set({ ...first, slotId: 2, publicPlayId: randomUUID() });
  await slots.doc("3").set({ ...first, slotId: 3, publicPlayId: randomUUID() });
  const otherSlot = ref.collection("players").doc(other).collection("plays").doc("1");
  await otherSlot.update({ score: 58 });
  await ref.update({ categoryPrizes: { revision: 1, prizes: { lower: { kind: "nanika_right", tier: "satellite" },
    middle: { kind: "points", points: 30 } } } });
  await db.doc(`nanikaGachaRights/${winner}`).set({ satellite: 1 });
  await ref.collection("categoryPrizeClaims").doc(`${winner}_1`).set({ choice: "nanika_right" });
  await settleMinimumRun(ref);
  assert.equal((await ref.get()).get("categoryRightsState"), "pending");
  await api.finalizeEndedQuest.run({});
  await api.finalizeEndedQuest.run({});
  const claim = await ref.collection("categoryPrizeClaims").get();
  assert.equal(claim.size, 3);
  assert.equal(claim.docs.filter(d => d.get("automatic") === true).length, 2);
  assert.equal((await db.doc(`nanikaGachaRights/${winner}`).get()).get("satellite"), 3);
  assert.equal((await ref.get()).get("categoryRightsState"), "complete");
  assert.equal((await db.doc(`users/${other}`).get()).get("points"), 42);
});
