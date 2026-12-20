const assert = require("node:assert/strict");
const { test, before, after } = require("node:test");
const admin = require("firebase-admin");
const sharp = require("sharp");
const project = "demo-yumetsuki-release";
const host = process.env.FIRESTORE_EMULATOR_HOST;
if (!host || !/^(127\.0\.0\.1|localhost):\d+$/.test(host)) throw new Error("Local emulator required");
admin.initializeApp({ projectId: project });
const db = admin.firestore();
const fulfillment = require("../lib/fulfillment");
const nanika = require("../lib/nanikaGacha");
const profiles = require("../lib/userProfile");
const gacha = require("../lib/gacha");
const operations = require("../lib/adminOperations");
const context = uid => ({ auth: { uid, token: { email: `${uid}@example.invalid` } } });
const call = (api, name, data, uid = "admin") => api[name].run(data, context(uid));
before(async () => {
  await db.doc("admins/admin").set({});
  for (const uid of ["alice", "bob"]) await db.doc(`users/${uid}`).set({ points: 100, xAccount: `@${uid}` });
});
after(async () => {
  assert.equal((await fetch(`http://${host}/emulator/v1/projects/${project}/databases/(default)/documents`, { method: "DELETE" })).status, 200);
  await require("firebase-admin/app").deleteApp(admin.app());
});
test("real transactions preserve last-item stock and replay-safe reward spending", async () => {
  await db.doc("rewards/item").set({ name: "Fixture", cost: 30, stock: 1 });
  const requests = ["alice", "bob"].map(uid => ({ rewardId: "item", requestId: uid, cost: 30, participantUid: uid, confirmed: true }));
  const outcomes = await Promise.allSettled(requests.map(request => call(fulfillment, "redeemReward", request, request.participantUid)));
  assert.equal(outcomes.filter(result => result.status === "fulfilled").length, 1);
  const winnerIndex = outcomes.findIndex(result => result.status === "fulfilled");
  await call(fulfillment, "redeemReward", requests[winnerIndex], requests[winnerIndex].participantUid);
  assert.equal((await db.doc("rewards/item").get()).get("stock"), 0);
  assert.equal((await db.doc("users/alice").get()).get("points") + (await db.doc("users/bob").get()).get("points"), 170);
});
test("real ordinary draw and shipping claim preserve net points and exclude a second prize", async () => {
  await db.doc("users/alice").update({ points: 100 });
  await db.doc("gachaCodes/code").set({
    title: "Fixture", mode: "count", resetType: "none", publicFlags: [], thumbnail: "original.png",
    point: { cost: 10, maxPerUser: 5 },
    frames: [
      { label: "WIN", rewardMin: 20, rewardMax: 20, maxCount: 1, shippingEnabled: true },
      { label: "LOSE", rewardMin: 0, rewardMax: 0, maxCount: 0 },
    ],
  });
  const result = await call(gacha, "useGachaCode", { code: "code" }, "alice");
  const request = { resultId: result.resultId, choice: "shipping", participantUid: "alice", confirmed: true };
  const first = await call(fulfillment, "claimGachaShipping", request, "alice");
  const repeated = await call(fulfillment, "claimGachaShipping", request, "alice");
  assert.equal(first.requestId, repeated.requestId);
  assert.equal((await db.doc("users/alice").get()).get("points"), 90);
  assert.equal((await db.doc(`shippingPending/${first.requestId}`).get()).get("cost"), 20);
});
test("real Nanika binary images, reservation, archive and expired conversion work together", async () => {
  await db.doc("users/alice").update({ points: 100 });
  const image = await sharp({ create: { width: 320, height: 480, channels: 3, background: "#18678a" } }).png().toBuffer();
  await call(nanika, "adminUploadNanikaImage", { tier: "psa", id: "fixture", name: "Fixture", base64: image.toString("base64") });
  assert.ok(Buffer.isBuffer((await db.doc("nanikaGachaImages/fixture").get()).get("thumbnail")));
  await call(nanika, "adminSaveNanikaGacha", { tier: "psa", version: 0, fee: 10, exchangePoints: 30, visible: true, xAccounts: ["@alice"] });
  let slot = (await db.doc("nanikaGachaSlots/psa").get()).data();
  const { receipt } = await call(nanika, "drawNanikaGacha", {
    tier: "psa", requestId: "once", fee: 10, exchangePoints: 30, roundId: slot.roundId, consent72h: true, participantUid: "alice",
  }, "alice");
  assert.equal(receipt.deadline - receipt.acceptedAt, 72 * 3600000);
  slot = (await db.doc("nanikaGachaSlots/psa").get()).data();
  await call(nanika, "adminEndNanikaGacha", { tier: "psa", roundId: slot.roundId, version: slot.version, confirmed: true });
  assert.equal((await db.doc(`nanikaGachaRounds/${slot.roundId}`).get()).exists, false);
  await db.doc(`nanikaGachaReceipts/${receipt.id}`).update({ deadline: admin.firestore.Timestamp.fromMillis(Date.now() - 1) });
  const response = await call(nanika, "getNanikaGachaReceipt", { id: receipt.id }, "alice");
  assert.equal(response.receipt.automatic, true);
  assert.equal((await db.doc("users/alice").get()).get("points"), 120);
  assert.equal((await db.doc(`nanikaGachaArchives/${slot.roundId}/entries/${receipt.id}`).get()).get("choice"), "points");
  assert.equal((await db.doc("nanikaGachaInventory/psa").get()).get("available"), 1);
});
test("real profile signup, frozen X and admin edits retain uniqueness", async () => {
  await call(profiles, "createUserProfile", { name: "Carol", displayName: "Carol", xAccount: "@carol" }, "carol");
  await db.doc("users/carol").update({ xAccountConfirmed: true });
  await assert.rejects(call(profiles, "updateUserProfile", { name: "Carol", displayName: "Carol", xAccount: "@new" }, "carol"), error => error.code === "permission-denied");
  await call(profiles, "adminUpdateUserXAccount", { uid: "carol", xAccount: "@new" });
  await assert.rejects(call(profiles, "createUserProfile", { name: "Other", displayName: "Other", xAccount: "@new" }, "other"), error => error.code === "already-exists");
  await call(profiles, "adminDeleteUserProfile", { uid: "carol" });
  await call(profiles, "createUserProfile", { name: "Other", displayName: "Other", xAccount: "@new" }, "other");
  assert.equal((await db.doc("users/other").get()).get("points"), 0);
});

test("admin cancellation refunds a merchandise redemption once, restores stock and preserves history", async () => {
  await db.doc("users/alice").update({ points: 100 });
  await db.doc("rewards/cancel-item").set({ name: "Cancel fixture", cost: 30, stock: 1 });
  const claim = await call(fulfillment, "redeemReward",
    { rewardId: "cancel-item", requestId: "cancel-item", cost: 30, participantUid: "alice", confirmed: true }, "alice");
  await db.doc("selectedRewards/alice").set((await db.doc(`selectedRewards/${claim.requestId}`).get()).data());
  const data = { id: claim.requestId, requestId: claim.requestId, source: "pending", uid: "alice", refundPoints: 30, confirmed: true };
  await assert.rejects(call(operations, "adminCancelShipping", data, "alice"), error => error.code === "permission-denied");
  await assert.rejects(call(operations, "adminCancelShipping", { ...data, confirmed: false }));
  await assert.rejects(call(operations, "adminCancelShipping", { ...data, refundPoints: 31 }));
  assert.equal((await db.doc("users/alice").get()).get("points"), 70);
  const results = await Promise.all([call(operations, "adminCancelShipping", data), call(operations, "adminCancelShipping", data)]);
  assert.equal(results.filter(result => !result.replay).length, 1);
  assert.equal((await db.doc("users/alice").get()).get("points"), 100);
  assert.equal((await db.doc("rewards/cancel-item").get()).get("stock"), 1);
  assert.equal((await db.doc(`shippingPending/${claim.requestId}`).get()).exists, false);
  assert.equal((await db.doc(`selectedRewards/${claim.requestId}`).get()).exists, false);
  assert.equal((await db.doc("selectedRewards/alice").get()).exists, false);
  assert.equal((await db.doc(`shippingHistory/${claim.requestId}`).get()).get("status"), "cancelled");
  assert.equal((await db.doc(`pointHistory/${claim.requestId}_spend`).get()).get("added"), -30);
  assert.equal((await db.doc(`pointHistory/shipping_cancel_${claim.requestId}`).get()).get("added"), 30);
  await assert.rejects(call(operations, "adminSetShippingStatus", {
    id: data.id, requestId: data.requestId, source: data.source, uid: data.uid, shipped: true,
  }));
  await assert.rejects(call(operations, "adminSetShippingStatus", {
    id: data.id, requestId: data.requestId, source: "history", uid: data.uid, shipped: true,
  }));
  await assert.rejects(call(operations, "adminCancelShipping", { ...data, refundPoints: 60 }), error => error.code === "already-exists");
});

test("admin cancellation accepts chosen prize conversion points and atomically restores a Nanika candidate", async () => {
  await db.doc("users/alice").update({ points: 100 });
  const requestId = "cancel-nanika", imageId = "cancel-image";
  await db.doc(`nanikaGachaImages/${imageId}`).set({ state: "shipping", fulfillmentId: requestId, tier: "present" });
  await db.doc("nanikaGachaInventory/present").set({ available: 0 });
  await db.doc("nanikaGachaInventory/present/pages/0").set({ ids: [] });
  await db.doc(`nanikaGachaReceipts/${requestId}`).set({ uid: "alice", imageId, tier: "present", roundId: "cancel-round", choice: "shipping" });
  const record = { requestId, uid: "alice", name: "Prize", cost: 30, source: "nanika-gacha",
    rewardId: requestId, nanikaImageId: imageId, status: "pending", shipped: false };
  await db.doc(`shippingPending/${requestId}`).set(record);
  await db.doc(`selectedRewards/${requestId}`).set(record);
  const data = { id: requestId, requestId, uid: "alice", source: "pending", refundPoints: 71, confirmed: true };
  await call(operations, "adminCancelShipping", data);
  await call(operations, "adminCancelShipping", data);
  assert.equal((await db.doc("users/alice").get()).get("points"), 171);
  assert.equal((await db.doc("nanikaGachaInventory/present").get()).get("available"), 1);
  assert.deepEqual((await db.doc("nanikaGachaInventory/present/pages/0").get()).get("ids"), [imageId]);
  assert.equal((await db.doc(`nanikaGachaImages/${imageId}`).get()).get("state"), "ready");
  assert.equal((await db.doc(`nanikaGachaReceipts/${requestId}`).get()).get("shippingCancelled"), true);
  assert.equal((await db.doc(`nanikaGachaHistory/alice/entries/${requestId}`).get()).get("cancellationPoints"), 71);
});

test("shipped requests reject cancellation and legacy requests retain their user identity", async () => {
  const requestId = "shipped-fixture", record = { requestId, uid: "alice", rewardId: "cancel-item", cost: 30, status: "pending", shipped: false };
  await db.doc(`shippingPending/${requestId}`).set(record);
  const identity = { id: requestId, requestId, uid: "alice", source: "pending" };
  await call(operations, "adminSetShippingStatus", { ...identity, shipped: true });
  const before = (await db.doc("users/alice").get()).get("points");
  await assert.rejects(call(operations, "adminCancelShipping", { ...identity, refundPoints: 30, confirmed: true }));
  assert.equal((await db.doc("users/alice").get()).get("points"), before);
  await db.doc("selectedRewards/bob").set({ name: "Legacy", cost: 10, status: "pending" });
  const legacy = { id: "bob", requestId: "bob", uid: "bob", source: "legacy", refundPoints: 10, confirmed: true };
  await call(operations, "adminCancelShipping", legacy);
  assert.equal((await db.doc("shippingHistory/bob").get()).get("uid"), "bob");
});

test("cancellation rejects point overflow and allows zero conversion without granting extra points", async () => {
  await db.doc("users/overflow-fixture").set({ points: Number.MAX_SAFE_INTEGER });
  const record = { requestId: "zero-conversion", uid: "overflow-fixture", source: "neraiuchi",
    name: "Conversion fixture", cost: 10, status: "pending" };
  await db.doc("shippingPending/zero-conversion").set(record);
  const data = { id: record.requestId, requestId: record.requestId, uid: record.uid, source: "pending", refundPoints: 1, confirmed: true };
  await assert.rejects(call(operations, "adminCancelShipping", data));
  assert.equal((await db.doc(`shippingCancellations/${record.requestId}`).get()).exists, false);
  assert.equal((await db.doc(`shippingPending/${record.requestId}`).get()).exists, true);
  await call(operations, "adminCancelShipping", { ...data, refundPoints: 0 });
  assert.equal((await db.doc("users/overflow-fixture").get()).get("points"), Number.MAX_SAFE_INTEGER);
  assert.equal((await db.doc(`pointHistory/shipping_cancel_${record.requestId}`).get()).exists, false);
});

test("cancel-versus-ship races permit only one outcome", async () => {
  await db.doc("users/race-fixture").set({ points: 100 });
  const requestId = "gacha_race-fixture", record = { requestId, uid: "race-fixture", name: "Race fixture", cost: 10, status: "pending" };
  await db.doc(`shippingPending/${requestId}`).set(record);
  const identity = { id: requestId, requestId, uid: record.uid, source: "pending" };
  const results = await Promise.allSettled([
    call(operations, "adminCancelShipping", { ...identity, refundPoints: 20, confirmed: true }),
    call(operations, "adminSetShippingStatus", { ...identity, shipped: true }),
  ]);
  assert.equal(results.filter(result => result.status === "fulfilled").length, 1);
  const cancelled = (await db.doc(`shippingCancellations/${requestId}`).get()).exists;
  assert.equal((await db.doc(`shippingDone/${requestId}`).get()).exists, !cancelled);
  assert.equal((await db.doc("users/race-fixture").get()).get("points"), cancelled ? 120 : 100);
});

test("admin edits optionally record signed changes and reasons, reject stale balances and replay exactly once", async () => {
  await db.doc("users/point-editor").set({ points: 100 });
  const data = { uid: "point-editor", requestId: "point-edit", points: 80, expectedPoints: 100, recordHistory: true, reason: "調整理由" };
  await assert.rejects(call(operations, "adminEditUserPoints", data, "alice"), error => error.code === "permission-denied");
  await assert.rejects(call(operations, "adminEditUserPoints", { ...data, reason: "" }), error => error.code === "invalid-argument");
  await call(operations, "adminEditUserPoints", data);
  await call(operations, "adminEditUserPoints", data);
  const entries = await db.collection("pointHistory").where("userId", "==", data.uid).get();
  assert.equal(entries.size, 1);
  assert.equal(entries.docs[0].get("added"), -20);
  assert.equal(entries.docs[0].get("reason"), "調整理由");
  await assert.rejects(call(operations, "adminEditUserPoints", { ...data, requestId: "stale", points: 120 }), error => error.code === "aborted");
  await call(operations, "adminEditUserPoints", { ...data, requestId: "unrecorded", points: 120, expectedPoints: 80, recordHistory: false, reason: "" });
  assert.equal((await db.doc("users/point-editor").get()).get("points"), 120);
  assert.equal((await db.collection("pointHistory").where("userId", "==", data.uid).get()).size, 1);
});

test("point history merges both user fields, needs no code, and paginates sub-millisecond timestamps without omission", async () => {
  const uid = "history-fixture", batch = db.batch(), seconds = Math.floor(Date.now() / 1000);
  for (let index = 0; index < 120; index++) {
    const name = `history-${String(index).padStart(3, "0")}`;
    batch.set(db.doc(`pointHistory/${name}`), { ...(index % 2 ? { user: uid } : { userId: uid }), added: index - 60,
      createdAt: new admin.firestore.Timestamp(seconds, index * 1000), reason: "Fixture" });
  }
  batch.set(db.doc("pointHistory/history-both"), { user: uid, userId: uid, added: 10,
    createdAt: new admin.firestore.Timestamp(seconds, 120000) });
  await batch.commit();
  await assert.rejects(call(operations, "adminGetPointHistory", { uid }, "alice"), error => error.code === "permission-denied");
  const items = [];
  let cursor;
  do {
    const page = await call(operations, "adminGetPointHistory", { uid, ...(cursor ? { cursor } : {}) });
    assert.ok(page.items.length <= 50);
    items.push(...page.items); cursor = page.nextCursor;
  } while (cursor);
  assert.equal(items.length, 121);
  assert.equal(new Set(items.map(item => item.id)).size, 121);
  assert.equal(items[0].id, "history-both");
  assert.equal(items[120].id, "history-000");
});

test("rules preserve cancellation histories and hide internal receipts even from administrator clients", async () => {
  const now = Math.floor(Date.now() / 1000);
  const token = `${Buffer.from('{"alg":"none","typ":"JWT"}').toString("base64url")}.${Buffer.from(JSON.stringify({
    iss: `https://securetoken.google.com/${project}`, aud: project, sub: "admin", user_id: "admin",
    iat: now, auth_time: now, exp: now + 3600, firebase: { sign_in_provider: "custom", identities: {} },
  })).toString("base64url")}.`;
  const url = `http://${host}/v1/projects/${project}/databases/(default)/documents`;
  const headers = { Authorization: `Bearer ${token}`, "Content-Type": "application/json" };
  const patch = document => fetch(`${url}/${document}?updateMask.fieldPaths=shipped`, {
    method: "PATCH", headers, body: JSON.stringify({ fields: { shipped: { booleanValue: true } } }),
  });
  await db.doc("shippingHistory/rules-fixture").set({ uid: "alice", shipped: false });
  assert.equal((await patch("shippingHistory/rules-fixture")).status, 200, "The control must authenticate as an administrator");
  assert.equal((await patch("shippingHistory/zero-conversion")).status, 403);
  assert.equal((await fetch(`${url}/shippingHistory/zero-conversion`, { method: "DELETE", headers })).status, 403);
  assert.equal((await fetch(`${url}/shippingCancellations/zero-conversion`, { headers })).status, 403);
  const edit = (await db.collection("adminPointEdits").limit(1).get()).docs[0];
  assert.equal((await fetch(`${url}/adminPointEdits/${edit.id}`, { headers })).status, 403);
});
