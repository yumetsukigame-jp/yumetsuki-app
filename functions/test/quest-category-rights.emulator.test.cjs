/* eslint-disable @typescript-eslint/no-require-imports -- Demo-only real Firestore transaction regressions. */
const assert = require("node:assert/strict");
const { test, after } = require("node:test");
const { randomUUID } = require("node:crypto");
if (process.env.GCLOUD_PROJECT !== "demo-yumetsuki" || !/^127\.0\.0\.1:\d+$/.test(process.env.FIRESTORE_EMULATOR_HOST ?? "")) {
  throw Error("Only demo-yumetsuki on a loopback Firestore emulator is allowed");
}
const admin = require("firebase-admin");
admin.initializeApp({ projectId: "demo-yumetsuki" });
const { getFirestore } = require("firebase-admin/firestore");
const api = require("../lib/quest");
const { initialQuestState, questResult } = require("../lib/quest/engine");
const { rules } = require("./quest-fixtures.cjs");
const db = getFirestore();
const prizes = { lower: { kind: "nanika_right", tier: "satellite" }, middle: { kind: "points", points: 30 },
  upper: { kind: "nanika_right", tier: "star" }, top: { kind: "shipping", name: "Fixture", conversionPoints: 20 } };
const automatic = () => api.finalizeEndedQuest.run({});
after(async () => { await Promise.all(admin.apps.map(app => app.delete())); });

async function fixture(accounts, overrides = {}) {
  const ref = db.collection("questRuns").doc(), batch = db.batch();
  batch.set(ref, { title: "Category rights fixture", description: "", thumbnail: "/quest/menu-thumbnail-v2.jpg",
    state: "archived", startsAt: Date.now() - 20000, endsAt: Date.now() - 10000,
    rules, publicFlags: ["public"], xAccountList: [], version: 1, categoryPrizes: { revision: 1, prizes },
    categoryRightsState: "pending", ...overrides });
  const ids = [];
  for (const [index, specification] of accounts.entries()) {
    const uid = `${ref.id}-${String(index).padStart(2, "0")}`; ids.push(uid);
    const account = ref.collection("players").doc(uid);
    batch.set(db.doc(`users/${uid}`), { displayName: "Fixture", points: 42 });
    if (specification.rights) batch.set(db.doc(`nanikaGachaRights/${uid}`), specification.rights);
    for (const [slotIndex, group] of specification.groups.entries()) {
      const slotId = slotIndex + 1;
      const play = { ...initialQuestState(), slotId, publicId: randomUUID(), publicPlayId: randomUUID(),
        displayName: "Fixture", normalGranted: 0, rescueGranted: 0, eligibleAt: 1, eligibility: ["public"] };
      play.result = { ...questResult(play, rules), group };
      batch.set(account.collection("plays").doc(String(slotId)), play);
      if (slotId === 1) batch.set(account, { ...play, schemaVersion: 2, allowedSlots: specification.groups.length });
      if (specification.claimed?.includes(slotId)) batch.set(ref.collection("categoryPrizeClaims").doc(`${uid}_${slotId}`),
        { uid, slotId, group, prize: prizes[group], choice: "nanika_right", claimedAt: 1 });
    }
  }
  await batch.commit(); return { ref, ids };
}

test("mixed categories grant each unclaimed slot once and preserve unrelated rights and points", async () => {
  const { ref, ids } = await fixture([{ groups: ["lower", "lower", "upper"], rights: { satellite: 2, star: 4, universe: 7 }, claimed: [1] },
    { groups: ["middle", "top"] }]);
  await automatic(); await automatic();
  const rights = (await db.doc(`nanikaGachaRights/${ids[0]}`).get()).data();
  assert.equal(rights.satellite, 3); assert.equal(rights.star, 5); assert.equal(rights.universe, 7);
  const claims = await ref.collection("categoryPrizeClaims").get();
  assert.equal(claims.size, 3); assert.equal(claims.docs.filter(doc => doc.get("automatic") === true).length, 2);
  assert.equal((await db.doc(`users/${ids[1]}`).get()).get("points"), 42);
  assert.equal((await db.doc(`nanikaGachaRights/${ids[1]}`).get()).exists, false);
  assert.equal((await ref.get()).get("categoryRightsState"), "complete");
});

test("concurrent manual receipts and scheduled retries share one claim and one credit", async () => {
  const { ref, ids: [uid] } = await fixture([{ groups: ["lower"], rights: { satellite: 5 } }]);
  const manual = () => api.claimQuestCategoryPrize.run({ runId: ref.id, slotId: 1, choice: "nanika_right" }, { auth: { uid } });
  await Promise.all([manual(), manual(), automatic(), automatic()]);
  await automatic(); await manual();
  assert.equal((await db.doc(`nanikaGachaRights/${uid}`).get()).get("satellite"), 6);
  assert.equal((await ref.collection("categoryPrizeClaims").get()).size, 1);
});

test("an invalid account rolls back the whole page before any right or receipt is written", async () => {
  const { ref, ids } = await fixture([{ groups: ["lower"], rights: { satellite: 2 } }, { groups: ["lower"], rights: { satellite: "invalid" } }]);
  await automatic();
  assert.equal((await ref.collection("categoryPrizeClaims").get()).size, 0);
  assert.equal((await db.doc(`nanikaGachaRights/${ids[0]}`).get()).get("satellite"), 2);
  assert.equal((await ref.get()).get("categoryRightsState"), "pending");
  await db.doc(`nanikaGachaRights/${ids[1]}`).set({ satellite: 0 });
  await automatic();
  assert.equal((await ref.collection("categoryPrizeClaims").get()).size, 2);
  assert.equal((await db.doc(`nanikaGachaRights/${ids[0]}`).get()).get("satellite"), 3);
});

test("a failure after the first page resumes from the cursor without repeating its ten accounts", async () => {
  const { ref, ids } = await fixture(Array.from({ length: 12 }, (_, index) => ({ groups: ["lower"], rights: { satellite: index === 10 ? Number.MAX_SAFE_INTEGER : 0 } })));
  await automatic();
  assert.equal((await ref.collection("categoryPrizeClaims").get()).size, 10);
  assert.equal((await ref.get()).get("categoryRightsCursor"), ids[9]);
  assert.equal((await ref.get()).get("categoryRightsState"), "pending");
  await db.doc(`nanikaGachaRights/${ids[10]}`).set({ satellite: 0 });
  await automatic(); await automatic();
  assert.equal((await ref.collection("categoryPrizeClaims").get()).size, 12);
  const granted = await db.getAll(...ids.map(uid => db.doc(`nanikaGachaRights/${uid}`)));
  assert.ok(granted.every(doc => doc.get("satellite") === 1));
  assert.equal((await ref.get()).get("categoryRightsState"), "complete");
  assert.equal((await ref.get()).get("categoryRightsCursor"), undefined);
});

test("historical archives without an opt-in marker are unchanged and points or shipments stay manual", async () => {
  const { ref, ids: [uid] } = await fixture([{ groups: ["lower", "middle", "top"] }]);
  await ref.update({ categoryRightsState: admin.firestore.FieldValue.delete() });
  await automatic();
  assert.equal((await ref.collection("categoryPrizeClaims").get()).size, 0);
  assert.equal((await db.doc(`nanikaGachaRights/${uid}`).get()).exists, false);
  assert.equal((await db.doc(`users/${uid}`).get()).get("points"), 42);
  assert.equal((await db.collection("shippingPending").get()).size, 0);
});

test("normal, manual Hope close and timed Hope close all enqueue category rights on archive", async () => {
  const adminUid = randomUUID(); await db.doc(`admins/${adminUid}`).set({ fixture: true });
  for (const mode of ["normal", "manual-hope", "timed-hope"]) {
    const { ref, ids: [uid] } = await fixture([{ groups: ["lower"] }], { state: mode === "normal" ? "published" : "settling" });
    await ref.update({ categoryRightsState: admin.firestore.FieldValue.delete(),
      ...(mode === "normal" ? {} : { hope: { state: "open", endsAt: Date.now() + (mode === "timed-hope" ? -1 : 60000) } }) });
    if (mode === "normal") {
      let result;
      for (let i = 0; i < 20 && !result?.complete; i++) result = await api.adminFinalizeQuest.run({ runId: ref.id, confirmed: true }, { auth: { uid: adminUid } });
      assert.equal(result.complete, true);
    } else if (mode === "manual-hope") await api.adminCloseQuestHope.run({ runId: ref.id }, { auth: { uid: adminUid } });
    else await automatic();
    await automatic();
    assert.equal((await ref.get()).get("state"), "archived");
    assert.equal((await ref.get()).get("categoryRightsState"), "complete");
    assert.equal((await db.doc(`nanikaGachaRights/${uid}`).get()).get("satellite"), 1);
  }
});

test("scheduled finalization resumes an administrator-started settlement before its original end", async () => {
  const adminUid = randomUUID(); await db.doc(`admins/${adminUid}`).set({ fixture: true });
  const { ref, ids: [uid] } = await fixture([{ groups: ["lower"] }], { state: "published", endsAt: Date.now() + 600000 });
  await ref.update({ categoryRightsState: admin.firestore.FieldValue.delete() });
  const first = await api.adminFinalizeQuest.run({ runId: ref.id, confirmed: true }, { auth: { uid: adminUid } });
  assert.equal(first.complete, false); assert.equal((await ref.get()).get("state"), "settling");
  await automatic();
  assert.equal((await ref.get()).get("state"), "archived");
  assert.equal((await ref.get()).get("categoryRightsState"), "complete");
  assert.equal((await db.doc(`nanikaGachaRights/${uid}`).get()).get("satellite"), 1);
});

test("one broken settlement cannot block another archive's unclaimed rights", async () => {
  const broken = db.collection("questRuns").doc();
  await broken.set({ title: "Broken fixture", state: "published", endsAt: Date.now() - 1, rules: null, version: 1 });
  const { ref, ids: [uid] } = await fixture([{ groups: ["lower"] }]);
  await automatic();
  assert.equal((await ref.get()).get("categoryRightsState"), "complete");
  assert.equal((await db.doc(`nanikaGachaRights/${uid}`).get()).get("satellite"), 1);
  assert.equal((await broken.get()).get("state"), "settling");
  await broken.delete();
});
