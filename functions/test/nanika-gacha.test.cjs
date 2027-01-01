const assert = require("node:assert/strict");
const { test } = require("node:test");
const Module = require("node:module");
const { randomBytes } = require("node:crypto");
const sharp = require("sharp");
const { nanikaDecision, nanikaXMatches } = require("../lib/nanikaGachaPolicy");
const { compressNanikaImage, NANIKA_IMAGE_LIMITS } = require("../lib/nanikaGachaImages");
const { frameAnimationLevel, randomGachaAnimationVideo } = require("../lib/gachaAnimation");

let now = 1000000;
const originalNow = Date.now;
Date.now = () => now;
class Timestamp {
  constructor(value) { this.value = value; }
  toMillis() { return this.value; }
  toDate() { return new Date(this.value); }
  static fromMillis(value) { return new Timestamp(value); }
  static fromDate(value) { return new Timestamp(value.getTime()); }
  static now() { return new Timestamp(now); }
}
const copy = value => {
  if (Buffer.isBuffer(value)) return Buffer.from(value);
  if (value instanceof Timestamp) return new Timestamp(value.value);
  if (Array.isArray(value)) return value.map(copy);
  if (value && typeof value === "object") return Object.fromEntries(Object.entries(value).map(([key, v]) => [key, copy(v)]));
  return value;
};
let data = new Map(), serial = 0, chain = Promise.resolve(), retryOnce = false, beforeNextTransaction = null;
class Ref {
  constructor(path) { this.path = path; this.id = path.split("/").at(-1); }
  collection(name) { return new Query(`${this.path}/${name}`); }
  async get() { return new Snapshot(this); }
  async set(value) { data.set(this.path, copy(value)); }
}
class Snapshot {
  constructor(ref) { this.ref = ref; this.id = ref.id; this.value = copy(data.get(ref.path)); this.exists = this.value !== undefined; }
  get(key) { return this.value?.[key]; }
  data() { return copy(this.value); }
}
const scalar = value => value instanceof Timestamp ? value.value : value;
class Query {
  constructor(path, filters = [], orders = [], limit = Infinity, after = null) {
    Object.assign(this, { path, filters, orders, maximum: limit, after });
  }
  doc(id = `auto${++serial}`) { return new Ref(`${this.path}/${id}`); }
  where(key, op, value) { return new Query(this.path, [...this.filters, [key, op, value]], this.orders, this.maximum, this.after); }
  orderBy(key, direction = "asc") { return new Query(this.path, this.filters, [...this.orders, [key, direction]], this.maximum, this.after); }
  limit(n) { return new Query(this.path, this.filters, this.orders, n, this.after); }
  startAfter(snapshot) { return new Query(this.path, this.filters, this.orders, this.maximum, snapshot); }
  select() { return this; }
  compare(a, b) {
    for (const [key, direction] of this.orders.length ? this.orders : [["__name__", "asc"]]) {
      const av = scalar(key === "__name__" ? a.id : a.get(key)), bv = scalar(key === "__name__" ? b.id : b.get(key));
      if (av !== bv) return (av < bv ? -1 : 1) * (direction === "desc" ? -1 : 1);
    }
    return 0;
  }
  async get() {
    const docs = [...data.keys()].filter(p => p.startsWith(this.path + "/") && !p.slice(this.path.length + 1).includes("/"))
      .map(p => new Snapshot(new Ref(p))).filter(s => this.filters.every(([key, op, value]) => {
        const v = scalar(s.get(key));
        if (op === "==") return v === scalar(value);
        if (op === "<=") return v <= scalar(value);
        if (op === ">") return v > scalar(value);
        if (op === "in") return value.includes(v);
        throw Error("Unsupported query");
      })).sort((a, b) => this.compare(a, b)).filter(s => !this.after || this.compare(s, this.after) > 0).slice(0, this.maximum);
    return { docs, size: docs.length, empty: docs.length === 0 };
  }
}
class Transaction {
  constructor() { this.writes = []; }
  async get(ref) {
    assert.equal(this.writes.length, 0, "Firestore transactions must read before writing");
    return ref.get();
  }
  set(ref, value, options) { this.writes.push(["set", ref, value, options]); }
  create(ref, value) { this.writes.push(["create", ref, value]); }
  update(ref, value) { this.writes.push(["update", ref, value]); }
  delete(ref) { this.writes.push(["delete", ref]); }
  commit() {
    const replacement = new Map(data);
    for (const [op, ref, value, options] of this.writes) {
      if (op === "delete") { replacement.delete(ref.path); continue; }
      if (op === "create") assert.equal(replacement.has(ref.path), false, `Duplicate create: ${ref.path}`);
      if (op === "update") assert.equal(replacement.has(ref.path), true, `Missing update: ${ref.path}`);
      const next = op === "update" || options?.merge ? copy(replacement.get(ref.path) ?? {}) : {};
      for (const [key, v] of Object.entries(value)) {
        if (v?.kind === "delete") delete next[key];
        else next[key] = v?.kind === "now" ? Timestamp.now() : copy(v);
      }
      replacement.set(ref.path, next);
    }
    data = replacement;
  }
}
const db = {
  collection: name => new Query(name),
  runTransaction(callback) {
    const operation = chain.then(async () => {
      if (beforeNextTransaction) { const change = beforeNextTransaction; beforeNextTransaction = null; change(); }
      if (retryOnce) { retryOnce = false; await callback(new Transaction()); now += 1; }
      const tx = new Transaction(); const result = await callback(tx); tx.commit(); return result;
    });
    chain = operation.catch(() => {});
    return operation;
  },
};
class HttpsError extends Error { constructor(code, message) { super(message); this.code = code; } }
const builder = {
  runWith() { return this; }, https: { onCall: handler => ({ run: handler }) },
  pubsub: { schedule: () => ({ timeZone: () => ({ onRun: handler => ({ run: handler }) }) }) },
};
const load = Module._load;
Module._load = function(name, ...rest) {
  if (name === "firebase-admin") return { apps: [{}], initializeApp() {}, firestore: () => db };
  if (name === "firebase-admin/firestore") return {
    getFirestore: () => db, Timestamp, FieldPath: { documentId: () => "__name__" },
    FieldValue: { delete: () => ({ kind: "delete" }), serverTimestamp: () => ({ kind: "now" }) },
  };
  if (name === "firebase-functions/v1") return { https: { HttpsError }, region: () => builder };
  return load.call(this, name, ...rest);
};
const api = require("../lib/nanikaGacha");
const fulfillment = require("../lib/fulfillment");
const profiles = require("../lib/userProfile");
const legacyGacha = require("../lib/gacha");
Module._load = load;
process.on("exit", () => { Date.now = originalNow; });
const ctx = uid => ({ auth: { uid, token: { email: `${uid}@example.invalid` } } });
const call = (name, payload, uid = "admin") => api[name].run(payload, ctx(uid));
const callFulfillment = (name, payload, uid = "alice") => fulfillment[name].run(payload, ctx(uid));
const callProfile = (name, payload, uid = "admin") => profiles[name].run(payload, ctx(uid));
async function fixture(count = 1) {
  await chain; data = new Map(); serial = 0; now = 1000000;
  data.set("admins/admin", {});
  for (const uid of ["alice", "bob"]) data.set(`users/${uid}`, { points: 100, xAccount: `@${uid}`, displayName: uid });
  const input = await sharp({ create: { width: 600, height: 900, channels: 3, background: "#1c638a" } }).png().toBuffer();
  for (let i = 0; i < count; i++) await call("adminUploadNanikaImage", { tier: "psa", id: `image${i}`, name: `景品${i}`, base64: input.toString("base64") });
  await call("adminSaveNanikaGacha", { tier: "psa", version: 0, fee: 10, exchangePoints: 30, visible: true, xAccounts: ["@alice", "@alice", "@bob"] });
  return data.get("nanikaGachaSlots/psa").roundId;
}
const draw = (roundId, requestId, uid = "alice", extra = {}) => call("drawNanikaGacha", {
  tier: "psa", roundId, requestId, fee: 10, exchangePoints: 30, consent72h: true, participantUid: uid, ...extra,
}, uid);

test("public prize gallery lists only drawable tier images, paginates and exposes no binary or administrative data", async () => {
  await fixture(0);
  for (let i = 0; i < 51; i++) data.set(`nanikaGachaImages/prize${String(i).padStart(2, "0")}`, {
    tier: "psa", name: `景品${i}`, state: "ready", createdAt: Timestamp.now(),
    thumbnail: Buffer.from("thumbnail"), sourceHash: "private-hash", poolIndex: i,
  });
  for (const state of ["reserved", "shipping", "removed"]) data.set(`nanikaGachaImages/${state}`, {
    tier: "psa", name: state, state, createdAt: Timestamp.now(),
  });
  data.set("nanikaGachaImages/other-tier", { tier: "planet", name: "別のガチャ", state: "ready", createdAt: Timestamp.now() });
  const first = await api.listNanikaGachaPrizes.run({ tier: "psa" }, {});
  assert.equal(first.items.length, 50);
  assert.ok(first.nextCursor);
  assert.ok(first.items.every(item => item.tier === "psa" && item.id.startsWith("prize")));
  assert.deepEqual(Object.keys(first.items[0]).sort(), ["id", "image", "name", "tier"]);
  assert.ok(first.items.every(item => !item.image.includes("size=full")));
  const second = await call("listNanikaGachaPrizes", { tier: "psa", cursor: first.nextCursor }, "alice");
  assert.equal(second.items.length, 1);
  assert.equal(second.nextCursor, null);
  assert.equal(new Set([...first.items, ...second.items].map(item => item.id)).size, 51);
  await assert.rejects(call("listNanikaGachaPrizes", { tier: "psa", cursor: "other-tier" }));
  await assert.rejects(call("listNanikaGachaPrizes", { tier: "planet" }), error => error.code === "not-found");
  await assert.rejects(call("listNanikaGachaPrizes", { tier: "invalid" }), error => error.code === "invalid-argument");
  await assert.rejects(call("listNanikaGachaPrizes", { tier: "psa", past: true }));
});
test("reward redemption is atomic, idempotent and survives fulfillment migration", async () => {
  await fixture(0);
  data.set("rewards/item", { name: "商品", cost: 30, stock: 2, image: "/rewards/test.webp" });
  const request = { rewardId: "item", requestId: "once", cost: 30, participantUid: "alice", confirmed: true };
  retryOnce = true;
  const first = await callFulfillment("redeemReward", request);
  data.delete(`shippingPending/${first.requestId}`);
  await callFulfillment("redeemReward", request);
  assert.equal(data.get("users/alice").points, 70);
  assert.equal(data.get("rewards/item").stock, 1);
  assert.equal(data.get(`selectedRewards/${first.requestId}`).cost, 30);
  assert.equal([...data.keys()].filter(key => key.startsWith("rewardRedemptions/")).length, 1);
});
test("reward redemption rejects tampered prices, account switches and insufficient balance", async () => {
  await fixture(0);
  data.set("rewards/item", { name: "商品", cost: 30, stock: 2 });
  const request = { rewardId: "item", requestId: "bad", cost: 0, participantUid: "alice", confirmed: true };
  await assert.rejects(callFulfillment("redeemReward", request));
  await assert.rejects(callFulfillment("redeemReward", { ...request, cost: 30, participantUid: "bob" }));
  await assert.rejects(callFulfillment("redeemReward", { ...request, cost: 30, name: "偽装" }));
  data.set("rewards/item", { name: "商品", cost: 300, stock: 2 });
  await assert.rejects(callFulfillment("redeemReward", { ...request, cost: 300 }));
  assert.equal(data.get("users/alice").points, 100);
  assert.equal(data.get("rewards/item").stock, 2);
  await assert.rejects(fulfillment.redeemReward.run({}, {}), error => error.code === "unauthenticated");
});
test("two reward redemptions cannot consume the same sole stock item", async () => {
  await fixture(0);
  data.set("rewards/item", { name: "商品", cost: 30, stock: 1 });
  const results = await Promise.allSettled(["alice", "bob"].map(uid => callFulfillment("redeemReward", {
    rewardId: "item", requestId: uid, cost: 30, participantUid: uid, confirmed: true,
  }, uid)));
  assert.equal(results.filter(result => result.status === "fulfilled").length, 1);
  assert.equal(data.get("rewards/item").stock, 0);
  assert.equal(data.get("users/alice").points + data.get("users/bob").points, 170);
});
async function legacyDraw(shippingEnabled = true) {
  await fixture(0);
  data.set("gachaCodes/code", {
    title: "通常ガチャ", mode: "count", resetType: "none", publicFlags: [], thumbnail: "original.png",
    point: { cost: 10, maxPerUser: 10 },
    frames: [
      { label: "WIN", rewardMin: 20, rewardMax: 20, maxCount: 2, usedCount: 0, shippingEnabled },
      { label: "LOSE", rewardMin: 0, rewardMax: 0, maxCount: 0, usedCount: 0 },
    ],
  });
  return legacyGacha.useGachaCode.run({ code: "code" }, ctx("alice"));
}
test("animation selection stays within its level and includes both supplied videos", () => {
  const originalRandom = Math.random;
  try {
    for (const level of ["top", "atari", "hazure"]) {
      Math.random = () => 0;
      assert.equal(randomGachaAnimationVideo(level), `/gacha/animations/${level}/dore.mp4`);
      Math.random = () => 0.999999;
      assert.equal(randomGachaAnimationVideo(level), `/gacha/animations/${level}/sumon.mp4`);
      assert.equal(frameAnimationLevel(level, 1, 2), level);
    }
    assert.equal(frameAnimationLevel(undefined, 0, 3), "atari");
    assert.equal(frameAnimationLevel(undefined, 1, 3), "atari");
    assert.equal(frameAnimationLevel(undefined, 2, 3), "hazure");
    assert.equal(frameAnimationLevel(undefined, 0, 1), "hazure");
  } finally { Math.random = originalRandom; }
});
test("ordinary creation persists explicit animation levels and legacy defaults, rejecting invalid levels", async () => {
  await fixture(0);
  const input = {
    title: "演出設定", mode: "count", resetType: "none", publicFlags: [],
    point: { cost: 0, maxPerUser: 10 },
    frames: [
      { label: "A", rewardMin: 0, rewardMax: 0, animationLevel: "top" },
      { label: "B", rewardMin: 0, rewardMax: 0 },
      { label: "C", rewardMin: 0, rewardMax: 0 },
    ],
  };
  const result = await legacyGacha.createGachaCode.run(input, ctx("admin"));
  assert.deepEqual(data.get(`gachaCodes/${result.code}`).frames.map(frame => frame.animationLevel), ["top", "atari", "hazure"]);
  await assert.rejects(legacyGacha.createGachaCode.run({
    ...input, frames: [{ ...input.frames[0], animationLevel: "invalid" }],
  }, ctx("admin")), error => error.code === "invalid-argument");
});
test("ordinary draws use server-side animation settings, falling back only when unset", async () => {
  const first = await legacyDraw();
  assert.equal(first.animationLevel, "atari");
  const config = data.get("gachaCodes/code");
  config.frames[0].maxCount = 0;
  config.frames[1].maxCount = 10;
  for (const level of [undefined, "top", "atari"]) {
    if (level) config.frames[1].animationLevel = level;
    data.set("gachaCodes/code", copy(config));
    const result = await legacyGacha.useGachaCode.run({ code: "code" }, ctx("alice"));
    assert.equal(result.animationLevel, level ?? "hazure");
    assert.equal(data.get(`gachaResults/code/results/${result.resultId}`).animationLevel, result.animationLevel);
  }
  config.frames[0].maxCount = 10;
  config.frames[0].animationLevel = "hazure";
  config.frames[1].maxCount = 0;
  data.set("gachaCodes/code", config);
  assert.equal((await legacyGacha.useGachaCode.run({ code: "code" }, ctx("alice"))).animationLevel, "hazure");
});
test("Nanika images default to atari and draw receipts snapshot the selected image animation", async () => {
  for (const level of ["atari", "top", "hazure"]) {
    const round = await fixture();
    assert.equal(data.get("nanikaGachaImages/image0").animationLevel, "atari");
    if (level !== "atari") await call("adminSetNanikaImageAnimation", { id: "image0", animationLevel: level });
    const result = await draw(round, "animation");
    assert.equal(result.receipt.animationLevel, level);
    const id = result.receipt.id;
    for (const path of [`nanikaGachaReceipts/${id}`, `nanikaGachaRounds/${round}/entries/${id}`, `nanikaGachaHistory/alice/entries/${id}`]) {
      assert.equal(data.get(path).animationLevel, level);
    }
    await call("claimNanikaGacha", { id, choice: "points", confirmed: true }, "alice");
    await call("adminSetNanikaImageAnimation", { id: "image0", animationLevel: level === "top" ? "hazure" : "top" });
    assert.equal((await draw(round, "animation")).receipt.animationLevel, level, "Retries must preserve the original draw's animation");
    assert.equal((await call("getNanikaGachaHistory", {}, "alice")).items[0].animationLevel, level);
  }
});
test("legacy Nanika images and receipts without an animation level remain atari", async () => {
  const round = await fixture();
  delete data.get("nanikaGachaImages/image0").animationLevel;
  assert.equal((await call("adminListNanikaImages", { tier: "psa", past: false })).items[0].animationLevel, "atari");
  const result = await draw(round, "legacy-animation");
  assert.equal(result.receipt.animationLevel, "atari");
  delete data.get(`nanikaGachaReceipts/${result.receipt.id}`).animationLevel;
  assert.equal((await call("getNanikaGachaReceipt", { id: result.receipt.id }, "alice")).receipt.animationLevel, "atari");
});
test("Nanika animation changes require an administrator, valid level and drawable image", async () => {
  const round = await fixture();
  const request = { id: "image0", animationLevel: "top" };
  await assert.rejects(call("adminSetNanikaImageAnimation", request, "alice"), error => error.code === "permission-denied");
  await assert.rejects(api.adminSetNanikaImageAnimation.run(request, {}), error => error.code === "unauthenticated");
  await assert.rejects(call("adminSetNanikaImageAnimation", { ...request, animationLevel: "invalid" }), error => error.code === "invalid-argument");
  await assert.rejects(call("adminSetNanikaImageAnimation", { ...request, state: "ready" }), error => error.code === "invalid-argument");
  await assert.rejects(call("adminSetNanikaImageAnimation", { ...request, id: "missing" }), error => error.code === "not-found");
  await draw(round, "reserved");
  await assert.rejects(call("adminSetNanikaImageAnimation", request), error => error.code === "failed-precondition");
  assert.equal(data.get("nanikaGachaImages/image0").animationLevel, "atari");
});
test("ordinary draw issues an immutable shipping entitlement; shipping spends its reward exactly once", async () => {
  const result = await legacyDraw();
  assert.equal(result.reward, 20);
  assert.equal(data.get("users/alice").points, 110);
  assert.equal(result.shippingEnabled, true);
  data.delete("gachaCodes/code");
  const request = { resultId: result.resultId, choice: "shipping", participantUid: "alice", confirmed: true };
  await assert.rejects(callFulfillment("claimGachaShipping", { ...request, participantUid: "bob" }, "bob"), error => error.code === "permission-denied");
  await assert.rejects(callFulfillment("claimGachaShipping", { ...request, reward: 0 }));
  const first = await callFulfillment("claimGachaShipping", request);
  await callFulfillment("claimGachaShipping", request);
  assert.equal(data.get("users/alice").points, 90);
  assert.equal(data.get(`shippingPending/${first.requestId}`).image, "/gacha/original.png");
  assert.equal(data.get(`shippingPending/${first.requestId}`).cost, 20);
});
test("ordinary point choice keeps the existing awarded points and permanently excludes shipping", async () => {
  const result = await legacyDraw();
  const request = { resultId: result.resultId, choice: "points", participantUid: "alice", confirmed: true };
  await callFulfillment("claimGachaShipping", request);
  await callFulfillment("claimGachaShipping", request);
  await assert.rejects(callFulfillment("claimGachaShipping", { ...request, choice: "shipping" }), error => error.code === "already-exists");
  assert.equal(data.get("users/alice").points, 110);
  assert.equal([...data.keys()].filter(key => key.startsWith("shippingPending/")).length, 0);
});
test("ordinary shipping requires a real eligible draw and sufficient reward points", async () => {
  let result = await legacyDraw(false);
  const request = { resultId: result.resultId, choice: "shipping", participantUid: "alice", confirmed: true };
  await assert.rejects(callFulfillment("claimGachaShipping", request));
  await assert.rejects(callFulfillment("claimGachaShipping", { ...request, resultId: "forged" }), error => error.code === "not-found");
  result = await legacyDraw(true);
  data.get("users/alice").points = 0;
  await assert.rejects(callFulfillment("claimGachaShipping", { ...request, resultId: result.resultId }));
  assert.equal(data.get(`gachaShippingClaims/${result.resultId}`).choice, "pending");
});
test("reward exchanges grant one personal right atomically without shipping and replays preserve the original tier", async () => {
  await fixture(0);
  data.set("rewards/right", { name: "権利", cost: 30, stock: 2, nanikaTier: "planet" });
  const request = { rewardId: "right", requestId: "right-once", cost: 30, participantUid: "alice", confirmed: true, nanikaTier: "planet" };
  retryOnce = true;
  const first = await callFulfillment("redeemReward", request);
  assert.equal(first.nanikaTier, "planet");
  assert.equal(data.get("nanikaGachaRights/alice").planet, 1);
  assert.equal(data.get("users/alice").points, 70);
  assert.equal(data.get("rewards/right").stock, 1);
  data.get("rewards/right").nanikaTier = "star";
  assert.equal((await callFulfillment("redeemReward", request)).nanikaTier, "planet");
  assert.equal(data.get("nanikaGachaRights/alice").planet, 1);
  assert.equal(data.get("nanikaGachaRights/alice").star, undefined);
  assert.equal([...data.keys()].some(key => key.startsWith("shippingPending/") || key.startsWith("selectedRewards/")), false);
  await assert.rejects(callFulfillment("redeemReward", { ...request, requestId: "stale-tier" }));
  assert.equal(data.get("nanikaGachaRights/alice").star, undefined);
  data.get("rewards/right").nanikaTier = "forged";
  await assert.rejects(callFulfillment("redeemReward", { ...request, requestId: "invalid-tier" }));
  assert.equal(data.get("users/alice").points, 70);
  assert.equal(data.get("rewards/right").stock, 1);
});
test("ordinary right prizes snapshot their tier and only shipping choice converts awarded points into a right", async () => {
  await fixture(0);
  const { code } = await legacyGacha.createGachaCode.run({
    title: "権利ガチャ", mode: "count", resetType: "none", publicFlags: [],
    point: { cost: 10, maxPerUser: 10 }, totalCount: 2,
    frames: [
      { label: "WIN", rewardMin: 20, rewardMax: 20, maxCount: 2, shippingEnabled: false, nanikaTier: "satellite" },
      { label: "LOSE", rewardMin: 0, rewardMax: 0, maxCount: 0 },
    ],
  }, ctx("admin"));
  const result = await legacyGacha.useGachaCode.run({ code }, ctx("alice"));
  assert.equal(result.shippingEnabled, true);
  assert.equal(result.nanikaTier, "satellite");
  data.get(`gachaCodes/${code}`).frames[0].nanikaTier = "star";
  const request = { resultId: result.resultId, participantUid: "alice", choice: "shipping", confirmed: true };
  await assert.rejects(callFulfillment("claimGachaShipping", { ...request, participantUid: "bob" }, "bob"));
  retryOnce = true;
  assert.equal((await callFulfillment("claimGachaShipping", request)).nanikaTier, "satellite");
  await callFulfillment("claimGachaShipping", request);
  assert.equal(data.get("nanikaGachaRights/alice").satellite, 1);
  assert.equal(data.get("nanikaGachaRights/alice").star, undefined);
  assert.equal(data.get("users/alice").points, 90);
  assert.equal([...data.keys()].some(key => key.startsWith("shippingPending/") || key.startsWith("selectedRewards/")), false);
  await assert.rejects(callFulfillment("claimGachaShipping", { ...request, choice: "points" }));
  const second = await legacyGacha.useGachaCode.run({ code }, ctx("alice"));
  await callFulfillment("claimGachaShipping", { ...request, resultId: second.resultId, choice: "points" });
  await assert.rejects(callFulfillment("claimGachaShipping", { ...request, resultId: second.resultId }));
  assert.equal(data.get("nanikaGachaRights/alice").satellite, 1);
  assert.equal(data.get("users/alice").points, 100);
});
async function grantPsaRight(cost = 0) {
  data.set("rewards/right", { name: "PSA権利", cost, stock: 1, nanikaTier: "psa" });
  return callFulfillment("redeemReward", { rewardId: "right", requestId: "grant", cost, participantUid: "alice", confirmed: true, nanikaTier: "psa" });
}
test("right draws are free, require the correct personal right, and cannot consume a sole right twice", async () => {
  const round = await fixture(2);
  await grantPsaRight();
  data.get("users/alice").points = 0;
  data.get("users/alice").xAccount = "";
  data.get("nanikaGachaSlots/psa").xAccounts = ["@bob"];
  data.get(`nanikaGachaRounds/${round}`).xAccounts = ["@bob"];
  await assert.rejects(draw(round, "bad-fee", "alice", { useRight: true }), error => error.code === "failed-precondition");
  await assert.rejects(draw(round, "bob-forged", "bob", { useRight: true, fee: 0 }), error => error.code === "permission-denied");
  await assert.rejects(draw(round, "bad-mode", "alice", { useRight: "true", fee: 0 }), error => error.code === "invalid-argument");
  const outcomes = await Promise.allSettled(["first", "second"].map(requestId => draw(round, requestId, "alice", { useRight: true, fee: 0 })));
  assert.equal(outcomes.filter(outcome => outcome.status === "fulfilled").length, 1);
  const index = outcomes.findIndex(outcome => outcome.status === "fulfilled");
  const receipt = outcomes[index].value.receipt;
  const replay = await draw(round, ["first", "second"][index], "alice", { useRight: true, fee: 0 });
  assert.equal(replay.receipt.id, receipt.id);
  assert.equal(receipt.fee, 0);
  assert.equal(receipt.usedRight, true);
  assert.equal(receipt.deadline - receipt.acceptedAt, 72 * 3600000);
  assert.equal(data.get("users/alice").points, 0);
  assert.equal(data.get("users/alice").xAccountConfirmed, undefined);
  assert.equal(data.get("nanikaGachaRights/alice").psa, 0);
  await callFulfillment("redeemReward", { rewardId: "right", requestId: "grant", cost: 0, participantUid: "alice", confirmed: true, nanikaTier: "psa" });
  assert.equal(data.get("nanikaGachaRights/alice").psa, 0, "Replaying a grant must not restore a consumed right");
  assert.equal(data.get("nanikaGachaInventory/psa").available, 1);
  assert.deepEqual(data.get("nanikaGachaSlots/psa").xAccounts, ["@bob"]);
  await assert.rejects(draw(round, ["first", "second"][index]), error => error.code === "already-exists");
  now = receipt.deadline;
  const claimed = await call("claimNanikaGacha", { id: receipt.id, choice: "shipping", confirmed: true }, "alice");
  assert.equal(claimed.receipt.choice, "points");
  assert.equal(claimed.receipt.automatic, true);
  assert.equal(data.get("users/alice").points, 30);
  assert.equal(data.get("nanikaGachaRights/alice").psa, 0);
});
test("rights survive stopped rounds and failed out-of-stock draws and remain visible when unpublished", async () => {
  let round = await fixture(0);
  await grantPsaRight();
  await assert.rejects(draw(round, "no-stock", "alice", { useRight: true, fee: 0 }));
  let slot = data.get("nanikaGachaSlots/psa");
  await call("adminEndNanikaGacha", { tier: "psa", roundId: round, version: slot.version, confirmed: true });
  const view = (await call("listNanikaGacha", {}, "alice")).items.find(item => item.tier === "psa");
  assert.equal(view.visible, false);
  assert.equal(view.remainingUses, 0);
  assert.equal(view.remainingRights, 1);
  await assert.rejects(draw(round, "stopped", "alice", { useRight: true, fee: 0 }));
  assert.equal(data.get("nanikaGachaRights/alice").psa, 1);
  slot = data.get("nanikaGachaSlots/psa");
  const input = await sharp({ create: { width: 600, height: 900, channels: 3, background: "#1c638a" } }).png().toBuffer();
  await call("adminUploadNanikaImage", { tier: "psa", id: "new-prize", name: "景品", base64: input.toString("base64") });
  await call("adminSaveNanikaGacha", { tier: "psa", version: slot.version, fee: 50, exchangePoints: 40, visible: true, xAccounts: [] });
  round = data.get("nanikaGachaSlots/psa").roundId;
  const result = await draw(round, "next-round", "alice", { useRight: true, fee: 0, exchangePoints: 40 });
  assert.equal(result.receipt.roundId, round);
  assert.equal(result.receipt.fee, 0);
  await call("claimNanikaGacha", { id: result.receipt.id, choice: "shipping", confirmed: true }, "alice");
  assert.equal(data.get("nanikaGachaRights/alice").psa, 0);
  assert.equal([...data.keys()].filter(key => key.startsWith("shippingPending/")).length, 1);
});
test("challenge draws charge only the configured fee, preserve winning rights, and reject insufficient points without consuming either", async () => {
  for (const fee of [0, 35]) {
    const round = await fixture(2);
    await grantPsaRight();
    data.get("nanikaGachaSlots/psa").fee = fee;
    data.get(`nanikaGachaRounds/${round}`).fee = fee;
    data.get("users/alice").points = fee;
    const view = await call("listNanikaGacha", {}, "alice");
    assert.equal(view.points, fee);
    assert.equal((await api.listNanikaGacha.run({}, {})).points, null);
    if (fee > 0) {
      data.get("users/alice").points = fee - 1;
      await assert.rejects(draw(round, "insufficient", "alice", { fee }));
      assert.equal(data.get("nanikaGachaSlots/psa").xAccounts.length, 3);
      assert.equal(data.get("nanikaGachaRights/alice").psa, 1);
      assert.equal(data.get("nanikaGachaInventory/psa").available, 2);
      data.get("users/alice").points = fee;
    }
    const result = await draw(round, "challenge", "alice", { fee });
    assert.equal(result.receipt.fee, fee);
    assert.equal(result.receipt.exchangePoints, 30);
    assert.equal(result.receipt.usedRight, false);
    assert.equal(data.get("users/alice").points, 0);
    assert.equal(data.get("nanikaGachaSlots/psa").xAccounts.length, 2);
    assert.equal(data.get("nanikaGachaRights/alice").psa, 1);
  }
});
test("administrators can page current right holders by tier, while ordinary users only see their own counts", async () => {
  await fixture(0);
  for (let i = 0; i < 51; i++) {
    const uid = `holder${String(i).padStart(2, "0")}`;
    data.set(`nanikaGachaRights/${uid}`, { uid, psa: 1 });
    data.set(`users/${uid}`, { displayName: uid, xAccount: `@${uid}`, points: 0 });
  }
  data.set("nanikaGachaRights/alice", { uid: "alice", planet: 2, psa: 0 });
  await assert.rejects(call("adminListNanikaRights", { tier: "psa" }, "alice"), error => error.code === "permission-denied");
  const first = await call("adminListNanikaRights", { tier: "psa" });
  assert.equal(first.items.length, 50);
  assert.ok(first.nextCursor);
  const second = await call("adminListNanikaRights", { tier: "psa", cursor: first.nextCursor });
  assert.equal(second.items.length, 1);
  assert.equal(new Set([...first.items, ...second.items].map(item => item.uid)).size, 51);
  assert.equal(first.items[0].xAccount, "@holder00");
  assert.equal(first.items[0].remainingRights, 1);
  assert.equal(second.nextCursor, null);
  assert.deepEqual((await call("adminListNanikaRights", { tier: "planet" })).items, [
    { uid: "alice", name: "alice", xAccount: "@alice", remainingRights: 2 },
  ]);
  const view = (await call("listNanikaGacha", {}, "alice")).items;
  assert.equal(view.find(item => item.tier === "psa").remainingRights, 0);
  assert.equal(view.find(item => item.tier === "planet").remainingRights, 2);
  assert.ok((await api.listNanikaGacha.run({}, {})).items.every(item => item.remainingRights === 0));
});
test("ordinary X eligibility cannot be borrowed from a longer handle", async () => {
  await legacyDraw();
  const config = data.get("gachaCodes/code");
  config.publicFlags = ["x_account_match"];
  config.xAccountList = ["条件達成者 @alice2"];
  await assert.rejects(legacyGacha.useGachaCode.run({ code: "code" }, ctx("alice")), error => error.code === "permission-denied");
  data.get("users/bob").xAccount = "@ALICE2";
  const result = await legacyGacha.useGachaCode.run({ code: "code" }, ctx("bob"));
  assert.equal(result.reward, 20);
});
test("administrator X editing preserves uniqueness and releases old claims, including when clearing", async () => {
  await fixture(0);
  const hash = value => require("node:crypto").createHash("sha256").update(value).digest("hex");
  data.set(`xAccountClaims/${hash("alice")}`, { uid: "alice" });
  await assert.rejects(callProfile("adminUpdateUserXAccount", { uid: "alice", xAccount: "@bob" }));
  await assert.rejects(callProfile("adminUpdateUserXAccount", { uid: "alice", xAccount: "@carol" }, "alice"), error => error.code === "permission-denied");
  await callProfile("adminUpdateUserXAccount", { uid: "alice", xAccount: "@carol" });
  assert.equal(data.has(`xAccountClaims/${hash("alice")}`), false);
  assert.equal(data.get(`xAccountClaims/${hash("carol")}`).uid, "alice");
  assert.equal(data.get("users/alice").points, 100);
  await callProfile("adminUpdateUserXAccount", { uid: "alice", xAccount: "" });
  assert.equal(data.has(`xAccountClaims/${hash("carol")}`), false);
  assert.equal(data.get("users/alice").xAccount, "");
});
test("administrator profile deletion releases X ownership but preserves nested history", async () => {
  await fixture(0);
  const hash = require("node:crypto").createHash("sha256").update("alice").digest("hex");
  data.set(`xAccountClaims/${hash}`, { uid: "alice" });
  data.set("users/alice/orica/item", { owned: true });
  await assert.rejects(callProfile("adminDeleteUserProfile", { uid: "alice" }, "bob"), error => error.code === "permission-denied");
  await callProfile("adminDeleteUserProfile", { uid: "alice" });
  assert.equal(data.has("users/alice"), false);
  assert.equal(data.has(`xAccountClaims/${hash}`), false);
  assert.equal(data.get("users/alice/orica/item").owned, true);
});
test("profile deletion cannot orphan a reserved Nanika prize or block automatic settlement", async () => {
  const roundId = await fixture();
  await draw(roundId, "before-delete");
  await assert.rejects(callProfile("adminDeleteUserProfile", { uid: "alice" }), error => error.code === "failed-precondition");
  assert.equal(data.has("users/alice"), true);
  assert.equal(data.get("users/alice").points, 90);
});
test("concurrent confirmation cannot be bypassed by a stale profile edit", async () => {
  await fixture(0);
  beforeNextTransaction = () => { data.get("users/alice").xAccountConfirmed = true; };
  await assert.rejects(callProfile("updateUserProfile", { name: "Alice", displayName: "Alice", xAccount: "@carol" }, "alice"), error => error.code === "permission-denied");
  assert.equal(data.get("users/alice").xAccount, "@alice");
  assert.equal(data.get("users/alice").xAccountConfirmed, true);
});

test("existing signup and same-X profile edits remain available without client wallet writes", async () => {
  await fixture(0);
  await callProfile("createUserProfile", {
    name: "Carol", displayName: "Carol", xAccount: "@carol", points: 9999, subscriber: true, uid: "bob",
  }, "carol");
  assert.equal(data.get("users/carol").points, 0);
  assert.equal(data.get("users/carol").subscriber, undefined);
  data.get("users/carol").xAccountConfirmed = true;
  await callProfile("updateUserProfile", { name: "Carol", displayName: "New name", xAccount: "@CAROL" }, "carol");
  assert.equal(data.get("users/carol").displayName, "New name");
  assert.equal(data.get("users/carol").xAccountConfirmed, true);
  assert.equal(data.get("users/bob").points, 100);
});

test("X matching uses full handles, not partial substrings", () => {
  assert.equal(nanikaXMatches("条件達成者 @Alice", "@alice"), true);
  assert.equal(nanikaXMatches("@alice2", "@alice"), false);
  assert.equal(nanikaXMatches("@alice", ""), false);
});
test("72-hour deadline is inclusive and always resolves to points", () => {
  assert.deepEqual(nanikaDecision(100, 99, "shipping"), { choice: "shipping", automatic: false });
  assert.deepEqual(nanikaDecision(100, 100, "shipping"), { choice: "points", automatic: true });
});
test("actual image encoding meets byte limits and strips metadata", async () => {
  const input = await sharp(randomBytes(2000 * 1500 * 3), { raw: { width: 2000, height: 1500, channels: 3 } })
    .withMetadata({ exif: { IFD0: { Artist: "fixture" } } }).jpeg().toBuffer();
  const result = await compressNanikaImage(input);
  assert.ok(result.large.length <= NANIKA_IMAGE_LIMITS.large);
  assert.ok(result.thumbnail.length <= NANIKA_IMAGE_LIMITS.thumbnail);
  assert.equal((await sharp(result.thumbnail).metadata()).format, "webp");
  assert.equal((await sharp(result.thumbnail).metadata()).exif, undefined);
  assert.ok((await sharp(result.large).metadata()).width <= 1200);
  await assert.rejects(compressNanikaImage(Buffer.from("<svg/>")));
});
test("authentication and administrator boundaries reject writes", async () => {
  await fixture();
  await assert.rejects(api.drawNanikaGacha.run({}, {}), e => e.code === "unauthenticated");
  await assert.rejects(call("adminGetNanikaGacha", {}, "alice"), e => e.code === "permission-denied");
});
test("publication dates change only on publishing or republishing and reset for the next round", async () => {
  const roundId = await fixture(0);
  const initial = data.get("nanikaGachaSlots/psa").publishedAt.toMillis();
  const save = async visible => {
    const slot = data.get("nanikaGachaSlots/psa");
    return call("adminSaveNanikaGacha", { tier: "psa", version: slot.version, fee: 20, exchangePoints: 40, visible, xAccounts: slot.xAccounts });
  };
  now += 1000;
  await save(true);
  assert.equal(data.get("nanikaGachaSlots/psa").publishedAt.toMillis(), initial);
  await save(false);
  assert.equal(data.get("nanikaGachaSlots/psa").publishedAt.toMillis(), initial);
  now += 1000;
  const published = await save(true);
  assert.equal(published.items.find(item => item.tier === "psa").publishedAt, now);
  assert.equal(data.get(`nanikaGachaRounds/${roundId}`).publishedAt.toMillis(), now);
  const latest = now;
  await call("adminEndNanikaGacha", { tier: "psa", roundId, version: data.get("nanikaGachaSlots/psa").version, confirmed: true });
  assert.equal(data.get("nanikaGachaSlots/psa").publishedAt, null);
  assert.equal(data.get(`nanikaGachaArchives/${roundId}`).publishedAt.toMillis(), latest);
  await save(false);
  assert.equal(data.get("nanikaGachaSlots/psa").publishedAt, null);
  now += 1000;
  await save(true);
  assert.equal(data.get("nanikaGachaSlots/psa").publishedAt.toMillis(), now);
  assert.notEqual(data.get("nanikaGachaSlots/psa").roundId, roundId);
});
test("category moves atomically swap source pages, append destination pages and preserve physical identity on retry", async () => {
  await fixture(102);
  const original = copy(data.get("nanikaGachaImages/image0"));
  const large = copy(data.get("nanikaGachaImageData/image0"));
  const targetIds = Array.from({ length: 100 }, (_, index) => `destination${index}`);
  data.set("nanikaGachaInventory/satellite", { available: 100 });
  data.set("nanikaGachaInventory/satellite/pages/0", { ids: targetIds });
  targetIds.forEach((id, poolIndex) => data.set(`nanikaGachaImages/${id}`, { ...copy(original), tier: "satellite", poolIndex }));
  const request = { id: "image0", fromTier: "psa", tier: "satellite", confirmed: true };
  retryOnce = true;
  await call("adminMoveNanikaImage", request);
  assert.equal(data.get("nanikaGachaInventory/psa").available, 101);
  assert.equal(data.get("nanikaGachaInventory/satellite").available, 101);
  assert.equal(data.get("nanikaGachaImages/image101").poolIndex, 0);
  assert.deepEqual(data.get("nanikaGachaInventory/psa/pages/1").ids, ["image100"]);
  assert.deepEqual(data.get("nanikaGachaInventory/satellite/pages/1").ids, ["image0"]);
  assert.deepEqual(data.get("nanikaGachaImages/image0"), { ...original, tier: "satellite", poolIndex: 100 });
  assert.deepEqual(data.get("nanikaGachaImageData/image0"), large);
  const after = copy([...data]);
  await call("adminMoveNanikaImage", request);
  assert.deepEqual([...data], after);
});
test("category moves reject non-admins, stale categories, missing confirmation and non-drawable images", async () => {
  await fixture();
  const request = { id: "image0", fromTier: "psa", tier: "planet", confirmed: true };
  await assert.rejects(api.adminMoveNanikaImage.run(request, {}), error => error.code === "unauthenticated");
  await assert.rejects(call("adminMoveNanikaImage", request, "alice"), error => error.code === "permission-denied");
  await assert.rejects(call("adminMoveNanikaImage", { ...request, confirmed: false }));
  await assert.rejects(call("adminMoveNanikaImage", { ...request, tier: "psa" }));
  await assert.rejects(call("adminMoveNanikaImage", { ...request, tier: "invalid" }));
  await assert.rejects(call("adminMoveNanikaImage", { ...request, fromTier: "satellite" }), error => error.code === "aborted");
  for (const state of ["reserved", "shipping", "removed"]) {
    data.get("nanikaGachaImages/image0").state = state;
    await assert.rejects(call("adminMoveNanikaImage", request), error => error.code === "failed-precondition");
    assert.equal(data.get("nanikaGachaImages/image0").state, state);
  }
  assert.equal(data.get("nanikaGachaInventory/psa").available, 1);
  assert.equal(data.has("nanikaGachaInventory/planet"), false);
});
test("simultaneous category changes cannot duplicate a physical prize", async () => {
  await fixture();
  const results = await Promise.allSettled(["satellite", "planet"].map(tier =>
    call("adminMoveNanikaImage", { id: "image0", fromTier: "psa", tier, confirmed: true })));
  assert.equal(results.filter(result => result.status === "fulfilled").length, 1);
  assert.equal(data.get("nanikaGachaInventory/psa").available, 0);
  assert.equal((data.get("nanikaGachaInventory/satellite")?.available ?? 0) + (data.get("nanikaGachaInventory/planet")?.available ?? 0), 1);
});
test("moving a returned prize preserves earlier receipt history and permits drawing it only from the new category", async () => {
  const roundId = await fixture();
  const { receipt } = await draw(roundId, "before-move");
  await call("claimNanikaGacha", { id: receipt.id, choice: "points", confirmed: true }, "alice");
  const history = copy(data.get(`nanikaGachaHistory/alice/entries/${receipt.id}`));
  await call("adminMoveNanikaImage", { id: receipt.imageId, fromTier: "psa", tier: "satellite", confirmed: true });
  assert.deepEqual(data.get(`nanikaGachaHistory/alice/entries/${receipt.id}`), history);
  assert.equal(data.get(`nanikaGachaReceipts/${receipt.id}`).tier, "psa");
  await call("adminSaveNanikaGacha", { tier: "satellite", version: 0, fee: 10, exchangePoints: 30, visible: true, xAccounts: ["@alice"] });
  const destinationRound = data.get("nanikaGachaSlots/satellite").roundId;
  const next = await call("drawNanikaGacha", {
    tier: "satellite", roundId: destinationRound, requestId: "after-move", fee: 10, exchangePoints: 30, consent72h: true, participantUid: "alice",
  }, "alice");
  assert.equal(next.receipt.imageId, receipt.imageId);
  assert.equal(next.receipt.tier, "satellite");
  assert.equal(data.get("nanikaGachaInventory/psa").available, 0);
});
test("draw, retry and transaction retry deduct once and preserve server-side consent", async () => {
  const round = await fixture(2); retryOnce = true;
  const first = await draw(round, "retry"), repeated = await draw(round, "retry");
  assert.equal(first.receipt.id, repeated.receipt.id);
  assert.equal(data.get("users/alice").points, 90);
  assert.equal(data.get("nanikaGachaSlots/psa").xAccounts.length, 2);
  assert.equal(data.get("nanikaGachaInventory/psa").available, 1);
  assert.equal(first.receipt.deadline - first.receipt.acceptedAt, 72 * 3600000);
  assert.equal(data.get(`nanikaGachaReceipts/${first.receipt.id}`).consent.holdHours, 72);
});
test("changed prices and missing consent cannot charge the participant", async () => {
  const round = await fixture();
  await assert.rejects(draw(round, "bad", "alice", { fee: 0 }));
  await assert.rejects(draw(round, "bad", "alice", { consent72h: false }));
  await assert.rejects(draw(round, "bad", "alice", { participantUid: "bob" }));
  assert.equal(data.get("users/alice").points, 100);
});
test("two users cannot reserve the same sole prize", async () => {
  const round = await fixture();
  const results = await Promise.allSettled([draw(round, "a"), draw(round, "b", "bob")]);
  assert.equal(results.filter(r => r.status === "fulfilled").length, 1);
  assert.equal(data.get("nanikaGachaInventory/psa").available, 0);
  assert.equal([...data.values()].filter(v => v.choice === "pending").length, 3);
});
test("manual point conversion needs confirmation, pays once and returns the prize", async () => {
  const round = await fixture(); const { receipt } = await draw(round, "points");
  await assert.rejects(call("claimNanikaGacha", { id: receipt.id, choice: "points", confirmed: false }, "alice"));
  await call("claimNanikaGacha", { id: receipt.id, choice: "points", confirmed: true }, "alice");
  await call("claimNanikaGacha", { id: receipt.id, choice: "points", confirmed: true }, "alice");
  assert.equal(data.get("users/alice").points, 120);
  assert.equal(data.get("nanikaGachaInventory/psa").available, 1);
  assert.equal(data.get(`nanikaGachaImages/${receipt.imageId}`).state, "ready");
  await assert.rejects(call("claimNanikaGacha", { id: receipt.id, choice: "shipping", confirmed: true }, "alice"));
});
test("shipping creates stable fulfillment images without additional points", async () => {
  const round = await fixture(); const { receipt } = await draw(round, "ship");
  await call("claimNanikaGacha", { id: receipt.id, choice: "shipping", confirmed: true }, "alice");
  await call("claimNanikaGacha", { id: receipt.id, choice: "shipping", confirmed: true }, "alice");
  assert.equal(data.get("users/alice").points, 90);
  assert.equal(data.get("nanikaGachaInventory/psa").available, 0);
  assert.equal(data.get(`shippingPending/${receipt.id}`).image, receipt.image);
  assert.equal(data.get(`selectedRewards/${receipt.id}`).image, receipt.image);
});
test("deadline beats a shipping race and scheduler retry credits once", async () => {
  const round = await fixture(); const { receipt } = await draw(round, "expire");
  now = receipt.deadline;
  const response = await call("claimNanikaGacha", { id: receipt.id, choice: "shipping", confirmed: true }, "alice");
  assert.equal(response.receipt.choice, "points"); assert.equal(response.receipt.automatic, true);
  await api.settleExpiredNanikaGacha.run({});
  assert.equal(data.get("users/alice").points, 120);
  assert.equal(data.has(`shippingPending/${receipt.id}`), false);
});
test("updated pricing never changes an existing pending prize", async () => {
  const round = await fixture(); const { receipt } = await draw(round, "snapshot");
  const slot = data.get("nanikaGachaSlots/psa");
  await call("adminSaveNanikaGacha", { tier: "psa", version: slot.version, fee: 50, exchangePoints: 80, visible: true, xAccounts: slot.xAccounts });
  await call("claimNanikaGacha", { id: receipt.id, choice: "points", confirmed: true }, "alice");
  assert.equal(data.get("users/alice").points, 120);
});
test("stopping is not archiving; ending moves nested entries and preserves pending claims", async () => {
  const round = await fixture(); const { receipt } = await draw(round, "archive");
  let slot = data.get("nanikaGachaSlots/psa");
  await call("adminSaveNanikaGacha", { tier: "psa", version: slot.version, fee: 10, exchangePoints: 30, visible: false, xAccounts: slot.xAccounts });
  assert.equal(data.has(`nanikaGachaRounds/${round}`), true);
  slot = data.get("nanikaGachaSlots/psa");
  await call("adminEndNanikaGacha", { tier: "psa", roundId: round, version: slot.version, confirmed: true });
  assert.equal(data.has(`nanikaGachaRounds/${round}`), false);
  assert.equal(data.has(`nanikaGachaArchives/${round}/entries/${receipt.id}`), true);
  await call("claimNanikaGacha", { id: receipt.id, choice: "points", confirmed: true }, "alice");
  assert.equal(data.get(`nanikaGachaArchives/${round}/entries/${receipt.id}`).choice, "points");
  const result = await call("getNanikaGachaHistory", {}, "alice");
  assert.equal(result.items[0].choice, "points");
});
test("purging excludes pending shipments and keeps thumbnail bytes and history", async () => {
  const round = await fixture(); const { receipt } = await draw(round, "purge");
  await assert.rejects(call("adminPurgeNanikaImages", { ids: [receipt.imageId], confirmed: true }));
  await call("claimNanikaGacha", { id: receipt.id, choice: "shipping", confirmed: true }, "alice");
  await assert.rejects(call("adminPurgeNanikaImages", { ids: [receipt.imageId], confirmed: true }));
  data.set(`shippingDone/${receipt.id}`, { status: "done", shipped: true });
  await assert.rejects(call("adminPurgeNanikaImages", { ids: [receipt.imageId], confirmed: true }));
  data.delete(`shippingPending/${receipt.id}`);
  const thumbnail = data.get(`nanikaGachaImages/${receipt.imageId}`).thumbnail;
  await call("adminPurgeNanikaImages", { ids: [receipt.imageId], confirmed: true });
  assert.equal(data.has(`nanikaGachaImageData/${receipt.imageId}`), false);
  assert.deepEqual(data.get(`nanikaGachaImages/${receipt.imageId}`).thumbnail, thumbnail);
  assert.equal(data.has(`nanikaGachaHistory/alice/entries/${receipt.id}`), true);
});
test("pool swap works across page boundaries without scanning the image collection", async () => {
  const round = await fixture(102);
  await call("adminRemoveNanikaImage", { id: "image0" });
  assert.equal(data.get("nanikaGachaImages/image101").poolIndex, 0);
  assert.equal(data.get("nanikaGachaInventory/psa").available, 101);
  const { receipt } = await draw(round, "pool");
  await call("claimNanikaGacha", { id: receipt.id, choice: "points", confirmed: true }, "alice");
  assert.equal(data.get("nanikaGachaInventory/psa").available, 101);
});
test("own receipt lookup is private and settles an overdue prize on read", async () => {
  const round = await fixture(); const { receipt } = await draw(round, "lookup");
  await assert.rejects(call("getNanikaGachaReceipt", { id: receipt.id }, "bob"), e => e.code === "permission-denied");
  now = receipt.deadline;
  const response = await call("getNanikaGachaReceipt", { id: receipt.id }, "alice");
  assert.equal(response.receipt.automatic, true);
  assert.equal(data.get("users/alice").points, 120);
});

test("present is an independent slot using the existing prize inventory and tier-specific rights", async () => {
  await fixture(1);
  const initial = await call("listNanikaGacha", {}, "alice");
  assert.deepEqual(initial.items.map(item => item.tier), ["psa", "satellite", "planet", "star", "universe", "present"]);
  assert.deepEqual(initial.items.find(item => item.tier === "present"), {
    tier: "present", fee: null, exchangePoints: null, visible: false, version: 0, roundId: null,
    publishedAt: null, available: 0, remainingUses: 0, remainingRights: 0,
  });
  assert.equal(data.has("nanikaGachaSlots/present"), false, "Listing must not initialize or publish the category");
  await assert.rejects(call("listNanikaGachaPrizes", { tier: "present" }), error => error.code === "not-found");

  const input = await sharp({ create: { width: 600, height: 900, channels: 3, background: "#1c638a" } }).png().toBuffer();
  await call("adminUploadNanikaImage", { tier: "present", id: "plush", name: "ぬいぐるみ", base64: input.toString("base64") });
  assert.deepEqual((await call("adminListNanikaImages", { tier: "present", past: false })).items.map(item => item.id), ["plush"]);
  await call("adminSaveNanikaGacha", { tier: "present", version: 0, fee: 10, exchangePoints: 30, visible: true, xAccounts: [] });
  data.set("nanikaGachaRights/alice", { uid: "alice", psa: 1 });
  const roundId = data.get("nanikaGachaSlots/present").roundId;
  await assert.rejects(draw(roundId, "wrong-right", "alice", { tier: "present", useRight: true, fee: 0 }),
    error => error.code === "permission-denied");
  data.set("rewards/present-right", { name: "プレゼント権利", cost: 30, stock: 1, nanikaTier: "present" });
  const grant = { rewardId: "present-right", requestId: "present-grant", cost: 30, participantUid: "alice", confirmed: true, nanikaTier: "present" };
  await callFulfillment("redeemReward", grant);
  await callFulfillment("redeemReward", grant);
  assert.equal(data.get("users/alice").points, 70);
  assert.equal(data.get("nanikaGachaRights/alice").present, 1);
  assert.deepEqual((await call("adminListNanikaRights", { tier: "present" })).items.map(item => item.uid), ["alice"]);
  assert.deepEqual((await call("listNanikaGachaPrizes", { tier: "present" })).items.map(item => item.id), ["plush"]);
  const { receipt } = await draw(roundId, "draw-present", "alice", { tier: "present", useRight: true, fee: 0 });
  assert.equal(receipt.tier, "present");
  assert.equal(receipt.name, "ぬいぐるみ");
  assert.equal(data.get("nanikaGachaRights/alice").present, 0);
  assert.equal(data.get("nanikaGachaRights/alice").psa, 1);
  assert.equal(data.get("nanikaGachaInventory/psa").available, 1);
  assert.equal(data.get("nanikaGachaInventory/present").available, 0);
  assert.equal(data.get("users/alice").points, 70);
  assert.equal((await call("getNanikaGachaReceipt", { id: receipt.id }, "alice")).receipt.tier, "present");
  assert.equal((await call("getNanikaGachaHistory", {}, "alice")).items[0].tier, "present");
  await assert.rejects(call("claimNanikaGacha", { id: receipt.id, choice: "points", confirmed: true }, "bob"),
    error => error.code === "permission-denied");
  await call("claimNanikaGacha", { id: receipt.id, choice: "points", confirmed: true }, "alice");
  await call("claimNanikaGacha", { id: receipt.id, choice: "points", confirmed: true }, "alice");
  assert.equal(data.get("users/alice").points, 100);
  assert.equal(data.get("nanikaGachaInventory/present").available, 1);
  assert.equal(data.get("nanikaGachaInventory/psa").available, 1);
  assert.equal(data.get("nanikaGachaRights/alice").present, 0, "Point settlement must not restore a consumed right");
});

test("present challenge uses only its own event allowance and shipping keeps other inventories and rights unchanged", async () => {
  await fixture(1);
  const psaBefore = copy(data.get("nanikaGachaSlots/psa"));
  await call("adminMoveNanikaImage", { id: "image0", fromTier: "psa", tier: "present", confirmed: true });
  assert.equal(data.get("nanikaGachaInventory/psa").available, 0);
  assert.equal(data.get("nanikaGachaInventory/present").available, 1);
  await call("adminSaveNanikaGacha", { tier: "present", version: 0, fee: 10, exchangePoints: 30, visible: false, xAccounts: [] });
  const roundId = data.get("nanikaGachaSlots/present").roundId;
  await assert.rejects(draw(roundId, "unpublished-present", "alice", { tier: "present" }));
  await call("adminSaveNanikaGacha", { tier: "present", version: 1, fee: 10, exchangePoints: 30, visible: true, xAccounts: [] });
  await assert.rejects(draw(roundId, "psa-challenge-only", "alice", { tier: "present" }),
    error => error.code === "permission-denied");
  await call("adminSaveNanikaGacha", { tier: "present", version: 2, fee: 10, exchangePoints: 30, visible: true, xAccounts: ["@alice"] });
  data.set("nanikaGachaRights/alice", { uid: "alice", psa: 2, present: 1 });
  const { receipt } = await draw(roundId, "present-challenge", "alice", { tier: "present" });
  assert.equal(receipt.usedRight, false);
  assert.equal(receipt.fee, 10);
  assert.equal(data.get("users/alice").points, 90);
  assert.deepEqual(data.get("nanikaGachaRights/alice"), { uid: "alice", psa: 2, present: 1 });
  assert.deepEqual(data.get("nanikaGachaSlots/psa"), psaBefore);
  assert.deepEqual(data.get("nanikaGachaSlots/present").xAccounts, []);
  await call("claimNanikaGacha", { id: receipt.id, choice: "shipping", confirmed: true }, "alice");
  await call("claimNanikaGacha", { id: receipt.id, choice: "shipping", confirmed: true }, "alice");
  assert.equal(data.get(`shippingPending/${receipt.id}`).name, "景品0");
  assert.equal(data.get(`shippingPending/${receipt.id}`).nanikaImageId, "image0");
  assert.equal(data.get("nanikaGachaImages/image0").tier, "present");
  assert.equal(data.get("nanikaGachaImages/image0").state, "shipping");
  assert.equal(data.get("users/alice").points, 90);
  assert.equal(data.get("nanikaGachaInventory/present").available, 0);
  assert.equal((await call("getNanikaGachaHistory", {}, "alice")).items[0].choice, "shipping");
});

test("ordinary present prizes grant present rights without changing PSA rights or creating shipment requests", async () => {
  await fixture(0);
  const { code } = await legacyGacha.createGachaCode.run({
    title: "プレゼント権利", mode: "count", resetType: "none", publicFlags: [],
    point: { cost: 0, maxPerUser: 10 },
    frames: [{ label: "WIN", rewardMin: 20, rewardMax: 20, maxCount: 2, nanikaTier: "present" }],
  }, ctx("admin"));
  assert.equal(data.get(`gachaCodes/${code}`).frames[0].nanikaTier, "present");
  data.set("nanikaGachaRights/alice", { uid: "alice", psa: 1 });
  const result = await legacyGacha.useGachaCode.run({ code }, ctx("alice"));
  assert.equal(result.nanikaTier, "present");
  const claim = { resultId: result.resultId, choice: "shipping", participantUid: "alice", confirmed: true };
  const response = await callFulfillment("claimGachaShipping", claim);
  await callFulfillment("claimGachaShipping", claim);
  assert.equal(response.nanikaTier, "present");
  assert.equal(data.get("nanikaGachaRights/alice").present, 1);
  assert.equal(data.get("nanikaGachaRights/alice").psa, 1);
  assert.equal([...data.keys()].some(key => key.startsWith("shippingPending/") || key.startsWith("selectedRewards/")), false);
});

async function universeFixture() {
  await fixture(0);
  const input = await sharp({ create: { width: 320, height: 480, channels: 3, background: "#6350a1" } }).png().toBuffer();
  for (const [tier, id] of [["star", "star-card"], ["universe", "universe-a"], ["universe", "universe-b"]]) {
    await call("adminUploadNanikaImage", { tier, id, name: id, base64: input.toString("base64") });
  }
  await call("adminSaveNanikaGacha", { tier: "star", version: 0, fee: 23, exchangePoints: 67, visible: true, xAccounts: ["@alice"] });
  await call("adminSaveNanikaGacha", { tier: "universe", version: 0, fee: 17, exchangePoints: 45, visible: true, xAccounts: ["@alice", "@bob"] });
  return { input, starRound: data.get("nanikaGachaSlots/star").roundId, universeRound: data.get("nanikaGachaSlots/universe").roundId };
}

test("universe starts unconfigured and unpublished without creating documents or reusing present", async () => {
  await fixture(0);
  const before = copy([...data]);
  const result = await call("listNanikaGacha", {}, "alice");
  assert.deepEqual(result.items.map(item => item.tier), ["psa", "satellite", "planet", "star", "universe", "present"]);
  assert.deepEqual(result.items.find(item => item.tier === "universe"), {
    tier: "universe", fee: null, exchangePoints: null, visible: false, publishedAt: null, version: 0,
    roundId: null, available: 0, remainingUses: 0, remainingRights: 0,
  });
  assert.deepEqual([...data], before, "Listing must not create universe stock, rights or settings");
  await assert.rejects(draw("missing-round", "unprepared", "alice", { tier: "universe", fee: 0, exchangePoints: 0 }));
  await assert.rejects(call("listNanikaGachaPrizes", { tier: "universe" }), error => error.code === "not-found");
  assert.equal(data.has("nanikaGachaSlots/universe"), false);
});

test("universe rights, challenges, shipping and archives remain independent of star and present", async () => {
  const { starRound, universeRound } = await universeFixture();
  const pastStar = (await draw(starRound, "past-star", "alice", { tier: "star", fee: 23, exchangePoints: 67 })).receipt;
  await call("claimNanikaGacha", { id: pastStar.id, choice: "points", confirmed: true }, "alice");
  const starBefore = copy(data.get("nanikaGachaSlots/star"));
  data.set("nanikaGachaRights/alice", { uid: "alice", star: 1 });
  await assert.rejects(draw(universeRound, "star-right-in-universe", "alice",
    { tier: "universe", fee: 0, exchangePoints: 45, useRight: true }), error => error.code === "permission-denied");
  data.set("nanikaGachaRights/alice", { uid: "alice", universe: 1 });
  await assert.rejects(draw(starRound, "universe-right-in-star", "alice",
    { tier: "star", fee: 0, exchangePoints: 67, useRight: true }), error => error.code === "permission-denied");
  data.set("nanikaGachaRights/alice", { uid: "alice", star: 1 });
  data.set("rewards/universe-right", { name: "宇宙級の権利", nanikaTier: "universe", cost: 30, stock: 1 });
  const grant = { rewardId: "universe-right", requestId: "universe-grant", participantUid: "alice", cost: 30, nanikaTier: "universe", confirmed: true };
  await callFulfillment("redeemReward", grant); await callFulfillment("redeemReward", grant);
  assert.equal(data.get("nanikaGachaRights/alice").universe, 1);
  assert.equal(data.get("nanikaGachaRights/alice").star, 1);
  assert.deepEqual((await call("listNanikaGachaPrizes", { tier: "universe" })).items.map(item => item.tier), ["universe", "universe"]);
  const first = (await draw(universeRound, "universe-right", "alice",
    { tier: "universe", fee: 0, exchangePoints: 45, useRight: true })).receipt;
  assert.equal(first.tier, "universe"); assert.equal(first.usedRight, true);
  assert.equal(data.get("users/alice").points, 114);
  assert.equal(data.get("nanikaGachaRights/alice").universe, 0);
  assert.equal(data.get("nanikaGachaRights/alice").star, 1);
  await call("claimNanikaGacha", { id: first.id, choice: "points", confirmed: true }, "alice");
  await call("claimNanikaGacha", { id: first.id, choice: "points", confirmed: true }, "alice");
  assert.equal(data.get("users/alice").points, 159);
  assert.equal(data.get("nanikaGachaInventory/universe").available, 2);
  const second = (await draw(universeRound, "universe-challenge", "alice",
    { tier: "universe", fee: 17, exchangePoints: 45 })).receipt;
  assert.equal(second.usedRight, false); assert.equal(data.get("users/alice").points, 142);
  await call("claimNanikaGacha", { id: second.id, choice: "shipping", confirmed: true }, "alice");
  assert.equal(data.get(`shippingPending/${second.id}`).nanikaImageId, second.imageId);
  assert.equal(data.get(`shippingPending/${second.id}`).image, `/api/nanika-gacha/images/${second.imageId}`);
  assert.equal(data.get(`nanikaGachaImages/${second.imageId}`).tier, "universe");
  assert.equal(data.get("nanikaGachaInventory/universe").available, 1);
  assert.equal(data.get("nanikaGachaInventory/star").available, 1);
  assert.deepEqual(data.get("nanikaGachaSlots/star"), starBefore);
  const history = (await call("getNanikaGachaHistory", {}, "alice")).items;
  assert.equal(history.filter(item => item.tier === "universe").length, 2);
  assert.equal(history.find(item => item.id === pastStar.id).tier, "star");
  await call("adminEndNanikaGacha", { tier: "universe", roundId: universeRound, version: data.get("nanikaGachaSlots/universe").version, confirmed: true });
  await api.finishNanikaGachaArchives.run();
  assert.ok((await call("adminListNanikaArchives", {})).items.some(item => item.id === universeRound && item.tier === "universe"));
  assert.equal((await call("adminListNanikaEntries", { roundId: universeRound })).items.every(item => item.tier === "universe"), true);
  assert.deepEqual(data.get("nanikaGachaSlots/star"), starBefore);
  assert.equal(data.has("nanikaGachaSlots/present"), false);
});

test("ordinary gacha universe prizes grant only universe rights and expired receipts use existing point settlement", async () => {
  const { universeRound } = await universeFixture();
  const { code } = await legacyGacha.createGachaCode.run({
    title: "宇宙級の権利", mode: "count", resetType: "none", publicFlags: [], point: { cost: 0, maxPerUser: 2 },
    frames: [{ label: "WIN", rewardMin: 20, rewardMax: 20, maxCount: 2, nanikaTier: "universe" }],
  }, ctx("admin"));
  assert.equal(data.get(`gachaCodes/${code}`).frames[0].nanikaTier, "universe");
  data.set("nanikaGachaRights/alice", { uid: "alice", psa: 1, star: 2 });
  const result = await legacyGacha.useGachaCode.run({ code }, ctx("alice"));
  const claim = { resultId: result.resultId, choice: "shipping", participantUid: "alice", confirmed: true };
  await callFulfillment("claimGachaShipping", claim); await callFulfillment("claimGachaShipping", claim);
  assert.equal(data.get("nanikaGachaRights/alice").universe, 1);
  assert.equal(data.get("nanikaGachaRights/alice").star, 2);
  assert.equal(data.get("nanikaGachaRights/alice").psa, 1);
  assert.equal([...data.keys()].some(key => key.startsWith("shippingPending/")), false);
  const receipt = (await draw(universeRound, "expires-universe", "alice",
    { tier: "universe", fee: 0, exchangePoints: 45, useRight: true })).receipt;
  const before = data.get("users/alice").points;
  now = receipt.deadline;
  assert.equal((await call("getNanikaGachaReceipt", { id: receipt.id }, "alice")).receipt.automatic, true);
  assert.equal(data.get("users/alice").points, before + 45);
  assert.equal(data.get("nanikaGachaInventory/universe").available, 2);
  assert.equal(data.get("nanikaGachaRights/alice").star, 2);
});

test("star/universe movement is replay-safe, preserves fixed identity and rejects consumed images", async () => {
  await fixture(0);
  const input = await sharp({ create: { width: 100, height: 150, channels: 3, background: "#3a0e70" } }).png().toBuffer();
  const upload = { tier: "star", id: "psa-cert-900000001", name: "宇宙級移動候補", base64: input.toString("base64") };
  await call("adminUploadNanikaImage", upload);
  const move = { id: upload.id, fromTier: "star", tier: "universe", confirmed: true };
  await Promise.all([call("adminMoveNanikaImage", move), call("adminMoveNanikaImage", move)]);
  assert.equal(data.get("nanikaGachaInventory/star").available, 0);
  assert.equal(data.get("nanikaGachaInventory/universe").available, 1);
  assert.equal([...data.values()].filter(record => record.operation === "move-image").length, 1);
  await assert.rejects(call("adminUploadNanikaImage", upload), error => error.code === "already-exists");
  for (const state of ["reserved", "shipping", "removed"]) {
    data.get(`nanikaGachaImages/${upload.id}`).state = state;
    await assert.rejects(call("adminMoveNanikaImage", { ...move, fromTier: "universe", tier: "star" }));
  }
  data.get(`nanikaGachaImages/${upload.id}`).state = "ready";
  await call("adminMoveNanikaImage", { ...move, fromTier: "universe", tier: "star" });
  await call("adminMoveNanikaImage", move);
  await call("adminRemoveNanikaImage", { id: upload.id });
  await call("adminUploadNanikaImage", { ...upload, tier: "universe" });
  assert.equal(data.get(`nanikaGachaImages/${upload.id}`).state, "removed");
  assert.equal(data.get("nanikaGachaInventory/universe").available, 0);
  assert.equal(data.has(`nanikaGachaImageData/${upload.id}`), true);
  const ids = Array.from({ length: 51 }, (_, index) => `universe-page-${String(index).padStart(2, "0")}`);
  for (const [index, id] of ids.entries()) data.set(`nanikaGachaImages/${id}`, {
    tier: "universe", name: id, state: "ready", poolIndex: index, createdAt: Timestamp.now(),
  });
  data.set("nanikaGachaInventory/universe", { available: 51 });
  data.set("nanikaGachaInventory/universe/pages/0", { ids });
  const first = await call("adminListNanikaImages", { tier: "universe", past: false });
  const second = await call("adminListNanikaImages", { tier: "universe", past: false, cursor: first.nextCursor });
  assert.equal(first.items.length, 50); assert.equal(second.items.length, 1);
  assert.equal(new Set([...first.items, ...second.items].map(item => item.id)).size, 51);
  await call("adminRemoveNanikaImage", { id: ids[0] });
  assert.equal(data.get("nanikaGachaInventory/universe").available, 50);
  assert.equal(data.get("nanikaGachaInventory/universe/pages/0").ids.length, 50);
  assert.equal(data.has("nanikaGachaSlots/universe"), false, "Image operations must not initialize or publish a slot");
});


test("daily release remains playable during the final Japan evening and rejects draws after month-end", async () => {
  await fixture(0);
  now = Date.parse("2027-02-28T18:00:00+09:00");
  const {code}=await legacyGacha.createGachaCode.run({title:"Month-end fixture",mode:"count",resetType:"daily",publicFlags:["public"],
    point:{cost:0,maxPerUser:1},totalCount:10,expiresAt:"2027-02-28T23:59:59.999+09:00",
    frames:[{label:"Thanks",maxCount:10,rewardMin:1,rewardMax:1,shippingEnabled:false}]},ctx("admin"));
  await legacyGacha.unlockGachaCode.run({code},ctx("alice"));
  await legacyGacha.useGachaCode.run({code},ctx("alice"));
  assert.equal(data.get("users/alice").points,101);
  now=Date.parse("2027-03-01T00:00:00+09:00");
  await assert.rejects(legacyGacha.unlockGachaCode.run({code},ctx("bob")),e=>e.code==="failed-precondition");
  await assert.rejects(legacyGacha.useGachaCode.run({code},ctx("bob")),e=>e.code==="failed-precondition");
  assert.equal(data.get("users/bob").points,100);assert.equal(data.get(`gachaCodes/${code}`).frames[0].usedCount,1);
  now=Date.parse("2027-02-28T23:59:59.998+09:00");
  beforeNextTransaction=()=>{now=Date.parse("2027-03-01T00:00:00+09:00");};
  await assert.rejects(legacyGacha.useGachaCode.run({code},ctx("bob")),e=>e.code==="failed-precondition");
  assert.equal(data.get("users/bob").points,100);assert.equal(data.get(`gachaCodes/${code}`).frames[0].usedCount,1);
});
