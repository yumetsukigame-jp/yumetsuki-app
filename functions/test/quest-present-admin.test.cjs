/* eslint-disable @typescript-eslint/no-require-imports -- Runs compiled callables against an isolated transactional fixture. */
const { test } = require("node:test");
const assert = require("node:assert/strict");
const Module = require("node:module");
const { rules } = require("./quest-fixtures.cjs");
let rollValue = 1;
let data = new Map(), chain = Promise.resolve(), serial = 0, retry = false, committedWrites = 0;
class Timestamp {
  constructor(seconds, nanoseconds = 0) { Object.assign(this, { seconds, nanoseconds }); }
  static fromMillis(ms) { return new Timestamp(Math.floor(ms / 1000), (ms % 1000) * 1000000); }
  static now() { return new Timestamp(1800000000); }
  toMillis() { return this.seconds * 1000 + this.nanoseconds / 1000000; }
}
const copy = v => v instanceof Timestamp ? new Timestamp(v.seconds, v.nanoseconds) :
  Array.isArray(v) ? v.map(copy) : v && typeof v === "object" ? Object.fromEntries(Object.entries(v).map(([k, x]) => [k, copy(x)])) : v;
class Ref {
  constructor(path) { this.path = path; this.id = path.split("/").at(-1);
    this.parent = new Query(path.split("/").slice(0, -1).join("/")); }
  collection(name) { return new Query(`${this.path}/${name}`); }
  async get() { return new Snap(this); }
  async update(v) { data.set(this.path, { ...data.get(this.path), ...copy(v) }); }
}
class Snap {
  constructor(ref) { this.ref = ref; this.id = ref.id; this.value = copy(data.get(ref.path)); this.exists = this.value !== undefined; }
  get(key) { return this.value?.[key]; }
  data() { return copy(this.value); }
}
class Query {
  offset(count) { const copy = new Query(this.path, this.orders, this.maximum, this.after, this.filters); copy.skip = count; return copy; }
  constructor(path, orders = [], maximum = Infinity, after = [], filters = []) {
    Object.assign(this, { path, orders, maximum, after, filters }); this.id = path.split("/").at(-1);
    this.parent = path.includes("/") ? new Ref(path.split("/").slice(0, -1).join("/")) : null; }
  doc(id = `auto-${++serial}`) { return new Ref(`${this.path}/${id}`); }
  orderBy(key, direction = "asc") { return new Query(this.path, [...this.orders, [key, direction]], this.maximum, this.after, this.filters); }
  limit(n) { const copy = new Query(this.path, this.orders, n, this.after, this.filters); copy.skip = this.skip; return copy; }
  startAfter(...after) { return new Query(this.path, this.orders, this.maximum,
    after[0] instanceof Snap ? this.orders.map(([key]) => key === "__name__" ? after[0].id : after[0].get(key)) : after, this.filters); }
  where(key, op, value) { return new Query(this.path, this.orders, this.maximum, this.after, [...this.filters, [key, op, value]]); }
  count() { return { get: async () => this.getCount() }; }
  async getCount() { const page = await this.get(); return { data: () => ({ count: page.size }) }; }
  async get() {
    const scalar = v => v instanceof Timestamp ? v.toMillis() : v;
    const value = (s, key) => scalar(key === "__name__" ? s.id : s.get(key));
    const compare = (s, values) => {
      for (const [i, [key, direction]] of this.orders.entries()) {
        const a = value(s, key), b = scalar(values[i]);
        if (a !== b) return (a < b ? -1 : 1) * (direction === "desc" ? -1 : 1);
      }
      return 0;
    };
    const docs = [...data.keys()].filter(p => p.startsWith(this.path + "/") && !p.slice(this.path.length + 1).includes("/"))
      .map(p => new Snap(new Ref(p))).filter(s => this.filters.every(([key, op, v]) => {
        const a = scalar(s.get(key)), b = scalar(v);
        return op === "==" ? a === b : op === ">" ? a > b : op === ">=" ? a >= b :
          op === "<" ? a < b : op === "<=" ? a <= b : op === "in" ? v.includes(a) : op === "array-contains" ? a?.includes(b) : false;
      }))
      .sort((a, b) => compare(a, this.orders.map(([key]) => value(b, key))))
      .filter(s => !this.after.length || compare(s, this.after) > 0).slice(this.skip ?? 0, (this.skip ?? 0) + this.maximum);
    return { docs, size: docs.length, empty: !docs.length };
  }
}
class Tx {
  constructor() { this.writes = []; }
  async get(ref) { assert.equal(this.writes.length, 0, "All transaction reads must precede writes"); return ref.get(); }
  create(ref, v) { this.writes.push(["create", ref, v]); }
  update(ref, v) { this.writes.push(["update", ref, v]); }
  set(ref, v, options) { this.writes.push([options?.merge ? "update" : "set", ref, v]); }
  delete(ref) { this.writes.push(["delete", ref]); }
  commit() {
    assert.ok(this.writes.length <= 500);
    const next = new Map(data);
    for (const [op, ref, v] of this.writes) {
      if (op === "create") assert.ok(!next.has(ref.path), `Duplicate create: ${ref.path}`);
      if (op === "delete") { next.delete(ref.path); continue; }
      next.set(ref.path, { ...(op === "update" ? copy(next.get(ref.path) ?? {}) : {}), ...copy(v) });
    }
    committedWrites += this.writes.length;
    data = next;
  }
}
const db = {
  doc: p => new Ref(p), collection: p => new Query(p), getAll: (...refs) => Promise.all(refs.map(r => r.get())),
  runTransaction(fn) {
    const next = chain.then(async () => {
      if (retry) { retry = false; await fn(new Tx()); }
      const tx = new Tx(), result = await fn(tx); tx.commit(); return result;
    });
    chain = next.catch(() => {}); return next;
  },
  async recursiveDelete(ref) { for (const p of data.keys()) if (p === ref.path || p.startsWith(ref.path + "/")) data.delete(p); },
};
class HttpsError extends Error { constructor(code, message) { super(message); this.code = code; } }
const builder = { runWith() { return this; }, https: { onCall: run => ({ run }) },
  pubsub: { schedule: () => ({ timeZone: () => ({ onRun: run => ({ run }) }) }) } };
const original = Module._load;
Module._load = function(name, ...args) {
  if (name === "node:crypto") return { ...original.call(this, name, ...args), randomInt: () => rollValue };
  if (name === "firebase-admin") return { apps: [{}], firestore: Object.assign(() => db, { Timestamp }) };
  if (name === "firebase-admin/firestore") return { getFirestore: () => db, Timestamp, FieldPath: { documentId: () => "__name__" },
    FieldValue: { delete: () => null } };
  if (name === "firebase-functions/v1") return { https: { HttpsError }, region: () => builder };
  return original.call(this, name, ...args);
};
const quest = require("../lib/quest"), operations = require("../lib/adminOperations");
Module._load = original;
const { initialQuestState } = require("../lib/quest/engine");
const { validateQuestDraft } = require("../lib/quest/config");
const call = (api, name, request, uid = "admin") => api[name].run(request, { auth: { uid } });
const runRef = "questRuns/run";
function fixture(benefit, count, players) {
  data = new Map(); retry = false; committedWrites = 0;
  data.set("admins/admin", {});
  data.set(runRef, { title: "Fixture", rules: { ...rules, psaLimit: count, psaRanking: true,
    presentReward: { winnerCount: count, selection: "fragment_rank", ...(benefit ? { benefit } : {}) } },
    state: "published", endsAt: 1, startsAt: 0, publicFlags: ["public"], version: 1 });
  for (const [uid, fragments, stages = [1], issued = false] of players) {
    data.set(`users/${uid}`, { points: 100, displayName: uid, xAccount: `@${uid}` });
    data.set(`${runRef}/players/${uid}`, { ...initialQuestState(), publicId: uid, displayName: uid, psaFragments: fragments,
      reachedStages: stages, psaTicketIssued: issued, normalGranted: 14, result: null });
  }
}
async function finalize() {
  for (let i = 0; i < 80; i++) {
    if ((await call(quest, "adminFinalizeQuest", { runId: "run", confirmed: true })).complete) return;
  }
  throw Error("Settlement did not finish");
}
test("new reward branches validate, normalize once and reject conflicting or extraneous inputs", () => {
  const draft = { title: "Fixture", description: "", thumbnail: "/quest/image.jpg", startsAt: 1, endsAt: 1000,
    publicFlags: ["public"], xAccountList: [], accessCode: "", rules: { ...rules } };
  const presentReward = { winnerCount: 2, selection: "fragment_rank", benefit: { kind: "nanika_right", tier: "universe" } };
  assert.equal(validateQuestDraft({ ...draft, rules: { ...rules, presentReward } }).rules.psaLimit, 2);
  for (const bad of [
    { ...presentReward, winnerCount: -1 }, { ...presentReward, winnerCount: 1.1 },
    { ...presentReward, benefit: { kind: "nanika_right", tier: "bad" } },
    { ...presentReward, benefit: { kind: "nanika_right", tier: "star", name: "extraneous" } },
    { ...presentReward, benefit: { kind: "shipping", name: "" } },
    { ...presentReward, benefit: { kind: "shipping", name: "Valid", tier: "psa" } },
    { ...presentReward, benefit: { kind: "shipping", name: "Valid", image: "//unsafe.test/image" } },
  ]) assert.throws(() => validateQuestDraft({ ...draft, rules: { ...rules, presentReward: bad } }));
  assert.throws(() => validateQuestDraft({ ...draft, rules: { ...rules, psaLimit: 1, presentReward } }));
});
function openFixture(rows = ["@a", "@a", "@a"]) {
  fixture({ kind: "shipping", name: "Shared gift" }, 1, []);
  Object.assign(data.get(runRef), { startsAt: Date.now() - 10000, endsAt: Date.now() + 100000,
    xAccountList: rows, publicFlags: ["public", "x_account_match"], adminReleased: 14 });
  data.set("questConfig/current", { runId: "run" });
  data.set("users/a", { points: 100, displayName: "Alice", xAccount: "@A" });
}
const playPath = slot => `${runRef}/players/a/plays/${slot}`;
function seedPlay(slot, patch) { Object.assign(data.get(playPath(slot)), patch); }
async function act(slot, requestId, action = "roll") {
  const version = data.get(playPath(slot)).version;
  return call(quest, "actQuest", { runId: "run", slotId: slot, version, requestId, action }, "a");
}
const bonusGrant = (grantId, count = 1, slotId = 1) => ({ runId: "run", uid: "a", slotId, kind: "extra",
  count, reason: "Bonus fixture", grantId });
const bonusBulk = (grantId, count = 1, expectedTotal = 0) => ({ runId: "run", kind: "extra",
  count, reason: "Bonus fixture", grantId, expectedTotal });
test("admins can replace only the thumbnail of a live Quest", async () => {
  openFixture();
  const root = data.get(runRef);
  root.thumbnail = "/quest/menu-thumbnail-v2.jpg";
  await call(quest, "joinQuest", { runId: "run" }, "a");
  const previous = copy([...data]);
  const request = { runId: "run", expectedThumbnail: root.thumbnail, thumbnail: "/quest/updated.jpg" };
  await assert.rejects(call(quest, "adminUpdateQuestThumbnail", request, "a"), { code: "permission-denied" });
  await assert.rejects(call(quest, "adminUpdateQuestThumbnail", { ...request, thumbnail: "//example.com/image.jpg" }),
    { code: "invalid-argument" });
  await assert.rejects(call(quest, "adminUpdateQuestThumbnail", { ...request, expectedThumbnail: "/out-of-date.jpg" }),
    { code: "aborted" });
  assert.deepEqual(await call(quest, "adminUpdateQuestThumbnail", request), { thumbnail: request.thumbnail });
  assert.deepEqual(await call(quest, "adminUpdateQuestThumbnail", request), { thumbnail: request.thumbnail });
  assert.deepEqual([...data], previous.map(([path, row]) => [path, path === runRef ? { ...row, thumbnail: request.thumbnail } : row]));
  assert.equal((await call(quest, "getQuest", {}, "a")).run.thumbnail, request.thumbnail);
  data.get(runRef).endsAt = Date.now() - 1;
  await assert.rejects(call(quest, "adminUpdateQuestThumbnail", request), { code: "failed-precondition" });
});
test("live dice changes preserve received and unclaimed public grants across modes", async t => {
  let now = 1800000000000;
  t.mock.method(Date, "now", () => now);
  openFixture();
  const initial = data.get(runRef);
  Object.assign(initial, { adminReleased: 4, endsAt: now + 86400000 });
  await call(quest, "joinQuest", { runId: "run" }, "a");
  await act(1, "initial-four", "sync");
  await call(quest, "grantQuest", { runId: "run", uid: "a", slotId: 1, grantId: "personal",
    kind: "normal", count: 2, reason: "Individual test grant" });

  const change = (revision, mode, fields = {}) => call(quest, "adminUpdateQuestDistribution", {
    runId: "run", revision, distribution: { mode, releaseAt: [], dailyStartHourJst: 0, ...fields },
  });
  await assert.rejects(change(0, "schedule", { releaseAt: [now] }), { code: "invalid-argument" });
  assert.deepEqual(await change(0, "schedule", { releaseAt: [now + 1000, now + 1000, now + 9000] }), { carried: 4 });
  assert.equal((await call(quest, "getQuest", { slotId: 1 }, "a")).dueDice, 0);
  assert.equal((await call(quest, "getQuest", { slotId: 2 }, "a")).dueDice, 4);
  const { questNextNormalRelease } = require("../lib/quest/distribution");
  assert.deepEqual(questNextNormalRelease(data.get(runRef), now), { at: now + 1000, count: 2 });
  await assert.rejects(change(0, "admin"), { code: "aborted" });
  now += 2000;
  assert.deepEqual(await change(1, "admin"), { carried: 6 });
  assert.equal((await call(quest, "getQuest", { slotId: 1 }, "a")).dueDice, 2);
  await act(1, "carry-two", "sync");
  assert.equal(data.get(playPath(1)).normalGranted, 8);
  assert.equal(data.get(playPath(1)).bulkGranted, 6);
  await call(quest, "adminReleaseQuestDice", { runId: "run", grantId: "after-edit",
    expectedTotal: 6, count: 2, reason: "Manual test grant" });
  assert.equal((await call(quest, "getQuest", { slotId: 2 }, "a")).dueDice, 8);
  assert.deepEqual(await change(2, "interval", { intervalHours: 1, intervalCount: 3 }), { carried: 8 });
  assert.deepEqual(questNextNormalRelease(data.get(runRef), now), { at: now + 3600000, count: 3 });
  assert.equal((await call(quest, "getQuest", { slotId: 1 }, "a")).dueDice, 2);
  now += 3600000;
  await act(1, "interval-release", "sync");
  assert.equal(data.get(playPath(1)).normalGranted, 13);
  assert.deepEqual(await change(3, "admin"), { carried: 11 });
  assert.equal((await call(quest, "getQuest", { slotId: 2 }, "a")).dueDice, 11);
});
test("a first edit of a legacy automatic schedule counts past automatic claims exactly once", async t => {
  let now = 1800000000000;
  t.mock.method(Date, "now", () => now);
  openFixture();
  const run = data.get(runRef);
  run.rules.distribution = { mode: "schedule", dailyStartHourJst: 0, releaseAt: [now - 1000, now + 1000, now + 1000] };
  await call(quest, "joinQuest", { runId: "run" }, "a");
  await act(1, "legacy-one", "sync");
  assert.equal(data.get(playPath(1)).bulkGranted, undefined);
  now += 2000;
  const changed = await call(quest, "adminUpdateQuestDistribution", { runId: "run", revision: 0,
    distribution: { mode: "admin", releaseAt: [], dailyStartHourJst: 0 } });
  assert.equal(changed.carried, 3);
  assert.equal((await call(quest, "getQuest", { slotId: 1 }, "a")).dueDice, 2);
  assert.equal((await call(quest, "getQuest", { slotId: 2 }, "a")).dueDice, 3);
  await act(1, "legacy-carry", "sync");
  assert.equal(data.get(playPath(1)).normalGranted, 3);
  assert.equal(data.get(playPath(1)).bulkGranted, 3);
});
test("Hope previews only eligible full accounts, cuts boundary ties, and promotes once before archive", async t => {
  let now = 1800000000000;
  t.mock.method(Date, "now", () => now);
  t.after(() => { rollValue = 1; });
  openFixture();
  const root = data.get(runRef);
  Object.assign(root, { endsAt: now + 1000, publicFlags: ["public", "x_account_match"], xAccountList: ["@a", "@b", "@c", "@d", "@e", "@e"] });
  Object.assign(root.rules, { upperSeats: 0, lowerSeats: 5, rescue: { ...root.rules.rescue, enabled: false } });
  for (const [uid, score] of [["a", 1], ["b", 2], ["c", 2], ["d", 2], ["e", 0]]) {
    data.set(`users/${uid}`, { displayName: `Name ${uid}`, xAccount: `@${uid}` });
    await call(quest, "joinQuest", { runId: "run" }, uid);
    Object.assign(data.get(`${runRef}/players/${uid}/plays/1`), { score });
  }
  Object.assign(data.get(`${runRef}/players/e/plays/2`), { score: 70 });
  const endsAt = now + 60000;
  const schedule = { runId: "run", candidateLimit: 4, challengerLimit: 2, endsAt };
  await assert.rejects(call(quest, "adminScheduleQuestHope", schedule, "a"), { code: "permission-denied" });
  await call(quest, "adminScheduleQuestHope", schedule);
  assert.equal(data.get(runRef).state, "published");
  now += 1500;
  for (let i = 0; i < 20 && data.get(runRef).hope.state !== "ready"; i++) {
    await call(quest, "adminFinalizeQuest", { runId: "run", confirmed: true });
  }
  assert.equal(data.get(runRef).hope.state, "ready");
  assert.equal(data.get(runRef).state, "settling");
  const preview = await call(quest, "adminListQuestHope", { runId: "run" });
  assert.deepEqual(preview.items, [{ displayName: "Name a", slotId: 1, score: 1, die: null }]);
  await assert.rejects(call(quest, "playQuestHope", { runId: "run", slotId: 1, action: "prepare" }, "a"), { code: "failed-precondition" });
  await call(quest, "adminStartQuestHope", { runId: "run", endsAt });
  await assert.rejects(call(quest, "playQuestHope", { runId: "run", slotId: 1, action: "prepare" }, "b"), { code: "permission-denied" });
  assert.deepEqual((await call(quest, "getQuest", {}, "a")).hope, { slotId: 1, prepared: false, die: null });
  await call(quest, "playQuestHope", { runId: "run", slotId: 1, action: "prepare" }, "a");
  rollValue = 5;
  const request = { runId: "run", slotId: 1, action: "roll" };
  assert.equal((await call(quest, "playQuestHope", request, "a")).die, 5);
  rollValue = 1;
  assert.equal((await call(quest, "playQuestHope", request, "a")).die, 5);
  const play = data.get(playPath(1));
  assert.equal(play.result.group, "middle");
  assert.equal(play.result.hopePromoted, true);
  assert.equal(play.score, 1);
  assert.equal(play.used, 0);
  const rows = (await call(quest, "listQuestProgress", { runId: "run" }, "a")).items;
  assert.equal(rows.find(row => row.displayName === "Name a 1枠目").rank, 5);
  assert.equal(rows.find(row => row.displayName === "Name a 1枠目").hopePromoted, true);
  assert.deepEqual(data.get(runRef).summary.groups, { lower: 4, middle: 1, upper: 1, top: 0 });
  now = endsAt;
  await call(quest, "adminFinalizeQuest", { runId: "run", confirmed: true });
  assert.equal(data.get(runRef).state, "archived");
});
test("scheduled Hope waits before opening, permits edits before the start, and archives at the deadline", async t => {
  let now = 1800000000000;
  t.mock.method(Date, "now", () => now);
  openFixture();
  const root = data.get(runRef);
  const normalEnd = now + 1000, startsAt = now + 10000, endsAt = now + 20000;
  Object.assign(root, { endsAt: normalEnd });
  root.rules.rescue = { ...root.rules.rescue, enabled: false };
  const request = { runId: "run", candidateLimit: 3, challengerLimit: 3, startsAt, endsAt };
  await call(quest, "joinQuest", { runId: "run" }, "a");
  await assert.rejects(call(quest, "adminScheduleQuestHope", { ...request, startsAt: normalEnd - 1 }), { code: "failed-precondition" });
  await call(quest, "adminScheduleQuestHope", request);
  assert.equal(data.get(runRef).endsAt, normalEnd);
  assert.equal(data.get(runRef).state, "published");
  const collect = () => call(quest, "adminFinalizeQuest", { runId: "run", confirmed: true });
  now = normalEnd;
  for (let i = 0; i < 15 && data.get(runRef).hope.state !== "ready"; i++) await collect();
  assert.equal(data.get(runRef).hope.state, "ready");
  assert.equal(data.get(runRef).state, "settling");
  await call(quest, "adminScheduleQuestHope", { ...request, candidateLimit: 2, challengerLimit: 2 });
  assert.equal(data.get(runRef).hope.state, "selecting");
  await collect();
  assert.equal(data.get(runRef).hope.state, "ready");
  assert.equal((await call(quest, "adminListQuestHope", { runId: "run" })).items.length, 1);
  now = startsAt;
  await assert.rejects(call(quest, "adminScheduleQuestHope", { ...request, startsAt: startsAt + 1000 }), { code: "failed-precondition" });
  await collect();
  assert.equal(data.get(runRef).hope.state, "open");
  assert.equal(data.get(runRef).state, "settling");
  now = endsAt;
  await collect();
  assert.equal(data.get(runRef).state, "archived");
  assert.equal(data.get(runRef).hope.state, "closed");
});
test("Hope includes one middle and two lower results only for three played slots", async t => {
  let now = 1800000000000;
  t.mock.method(Date, "now", () => now);
  openFixture();
  Object.assign(data.get(runRef), { endsAt: now + 1000, xAccountList: ["@a", "@a", "@a", "@b", "@b", "@b", "@c", "@c", "@c"] });
  data.get(runRef).rules.rescue = { ...data.get(runRef).rules.rescue, enabled: false };
  for (const [uid, scores, used] of [["a", [53, 20, 40], [2, 1, 2]], ["b", [53, 54, 40], [2, 2, 2]], ["c", [53, 30, 40], [2, 0, 1]]]) {
    data.set(`users/${uid}`, { xAccount: `@${uid}`, displayName: uid });
    await call(quest, "joinQuest", { runId: "run" }, uid);
    for (let i = 0; i < 3; i++) Object.assign(data.get(`${runRef}/players/${uid}/plays/${i + 1}`), { score: scores[i], used: used[i] });
  }
  await call(quest, "adminScheduleQuestHope", { runId: "run", candidateLimit: 3, challengerLimit: 3, endsAt: now + 60000 });
  now += 1001;
  for (let i = 0; i < 20 && data.get(runRef).hope.state !== "ready"; i++) {
    await call(quest, "adminFinalizeQuest", { runId: "run", confirmed: true });
  }
  const { items } = await call(quest, "adminListQuestHope", { runId: "run" });
  assert.deepEqual(items, [{ displayName: "a", slotId: 2, score: 20, die: null }]);
});
test("category prizes are frozen at archive and claimed once per play, with exclusive shipping and conversion", async () => {
  openFixture(["@a", "@a", "@a", "@b"]);
  data.set("users/b", { xAccount: "@b", displayName: "B", points: 100 });
  await call(quest, "joinQuest", { runId: "run" }, "b");
  Object.assign(data.get(`${runRef}/players/b/plays/1`), { score: 53 });
  await call(quest, "joinQuest", { runId: "run" }, "a");
  seedPlay(1, { score: 10 }); seedPlay(2, { score: 53 }); seedPlay(3, { score: 71 });
  const prizes = { lower: { kind: "points", points: 20 },
    middle: { kind: "shipping", name: "Fixture box", conversionPoints: 30 },
    upper: { kind: "nanika_right", tier: "universe" } };
  const save = { runId: "run", revision: 0, prizes };
  await assert.rejects(call(quest, "adminSaveQuestCategoryPrizes", save, "a"), { code: "permission-denied" });
  await call(quest, "adminSaveQuestCategoryPrizes", save);
  await assert.rejects(call(quest, "adminSaveQuestCategoryPrizes", save), { code: "aborted" });
  const claim = (slotId, choice) => call(quest, "claimQuestCategoryPrize", { runId: "run", slotId, choice }, "a");
  await assert.rejects(claim(1, "points"), { code: "failed-precondition" });
  await finalize();
  await assert.rejects(call(quest, "adminSaveQuestCategoryPrizes", { ...save, revision: 1 }), { code: "failed-precondition" });
  await Promise.all([claim(1, "points"), claim(1, "points")]);
  await claim(2, "points");
  await assert.rejects(claim(2, "shipping"), { code: "already-exists" });
  await claim(3, "nanika_right");
  await claim(3, "nanika_right");
  assert.equal(data.get("users/a").points, 150);
  assert.equal((await call(quest, "getQuest", { archive: true, runId: "run", slotId: 2 }, "a")).categoryPrize.choice, "points");
  assert.equal([...data.keys()].filter(p => p.includes("/categoryPrizeClaims/")).length, 3);
  await call(quest, "claimQuestCategoryPrize", { runId: "run", slotId: 1, choice: "shipping" }, "b");
  await assert.rejects(call(quest, "claimQuestCategoryPrize", { runId: "run", slotId: 1, choice: "points" }, "b"),
    { code: "already-exists" });
  const shipments = [...data.entries()].filter(([path]) => path.startsWith("shippingPending/"));
  assert.equal(shipments.length, 1);
  assert.equal(shipments[0][1].name, "Fixture box");
  assert.equal(data.get("users/b").points, 100);
});
test("16/14 requires explicit bonus dice, preserves normal entitlement and accepts bonus turn rankings", async () => {
  openFixture(); data.get(runRef).rules.extraTurns = 2;
  await call(quest, "joinQuest", { runId: "run" }, "a");
  await act(1, "base-sync", "sync");
  seedPlay(1, { used: 14, tileId: "s1-00" });
  await assert.rejects(act(1, "no-bonus"), e => e.code === "failed-precondition");
  await call(quest, "grantQuest", bonusGrant("two-bonus", 2));
  await act(1, "fifteenth"); await act(1, "sixteenth");
  assert.equal(data.get(playPath(1)).used, 16);
  assert.equal(data.get(playPath(1)).normalGranted, 14);
  assert.equal(data.get(playPath(1)).extraGranted, 2);
  await assert.rejects(act(1, "seventeenth"), e => e.code === "failed-precondition");
  const ranking = await call(quest, "listQuestProgress", { runId: "run", turn: 16 }, "a");
  assert.equal(ranking.items[0].used, 16);
  await assert.rejects(call(quest, "listQuestProgress", { runId: "run", turn: 17 }, "a"),
    e => e.code === "invalid-argument");
  await finalize();
  assert.equal(data.get(runRef).summary.completed, 1);
  assert.equal(data.get(playPath(1)).result.used, 16);
});
test("completed Nibuichi hits grant all eligible Quest slots within both caps", async () => {
  openFixture();
  const now = Date.now();
  const root = data.get(runRef);
  Object.assign(root, { startsAt: now - 5000, endsAt: now + 5000, extraReleased: 1 });
  Object.assign(root.rules, { extraTurns: 4, nibuichiExtraLimit: 1 });
  const result = (date, completedAt, prediction, settlementStatus = "complete") => {
    data.set(`nibuichi_daily/${date}`, { completedAt: Timestamp.fromMillis(completedAt), settlementStatus });
    data.set(`nibuichi_daily/${date}/predictions/a`, { prediction, result: "A" });
  };
  result("before", now - 5001, "A");
  result("pending", now - 4000, "A", "ready");
  result("miss", now - 3000, "B");
  result("first-hit", now - 2000, "A");
  result("second-hit", now - 1000, "A");
  result("after", now + 5000, "A");
  await call(quest, "joinQuest", { runId: "run" }, "a");
  await call(quest, "grantQuest", bonusGrant("individual", 3, 3));

  retry = true;
  const views = await Promise.all([1, 2, 3].map(slotId => call(quest, "getQuest", { slotId }, "a")));
  assert.deepEqual(views.map(view => view.player.extraGranted), [1, 1, 3]);
  assert.deepEqual(views.map(view => view.player.nibuichiExtraDates), [["first-hit"], ["first-hit"], undefined]);
  assert.equal(views[2].dueExtraDice, 1);
  assert.equal([...data.values()].filter(row => row.source === "nibuichi" && row.kind === "extra").length, 2);
  assert.equal((await call(quest, "getQuest", {}, "a")).player.extraGranted, 1);

  data.get("nibuichi_daily/first-hit").completedAt = Timestamp.fromMillis(now - 5001);
  data.get("nibuichi_daily/second-hit").completedAt = Timestamp.fromMillis(now + 5000);
  assert.equal((await call(quest, "getQuest", { slotId: 3 }, "a")).player.extraGranted, 3);
});
test("bonus bulk and individual grants work in every mode with variable independent per-slot caps", async () => {
  for (const mode of ["admin", "schedule", "daily", "interval"]) {
    openFixture();
    const root = data.get(runRef);
    Object.assign(root.rules, { maxTurns: 7, extraTurns: 5, distribution: { mode, dailyStartHourJst: 6,
      releaseAt: mode === "schedule" ? Array(7).fill(root.startsAt) : [],
      ...(mode === "interval" ? { intervalHours: 1, intervalCount: 7 } : {}) } });
    root.startsAt = Date.now() - 10 * 86400000;
    root.adminReleased = 7;
    await call(quest, "joinQuest", { runId: "run" }, "a");
    await call(quest, "grantQuest", bonusGrant("personal", 2, 1));
    await call(quest, "adminReleaseQuestDice", bonusBulk("global", 3));
    await assert.rejects(call(quest, "grantQuest", bonusGrant("pending-over-cap", 1, 1)),
      e => e.code === "failed-precondition");
    for (const slotId of [1, 2, 3]) {
      const before = data.get(playPath(slotId)).version;
      const view = await call(quest, "getQuest", { slotId }, "a");
      assert.equal(view.dueDice, 10); assert.equal(view.dueExtraDice, 3);
      assert.equal(view.player.version, before);
      await act(slotId, `sync-${slotId}`, "sync");
      assert.equal(data.get(playPath(slotId)).normalGranted, 7);
      assert.equal(data.get(playPath(slotId)).extraBulkGranted, 3);
      assert.equal(data.get(playPath(slotId)).extraGranted, slotId === 1 ? 5 : 3);
    }
    await call(quest, "grantQuest", bonusGrant("slot-two-personal", 2, 2));
    await call(quest, "adminReleaseQuestDice", bonusBulk("more-global", 2, 3));
    assert.equal((await call(quest, "getQuest", { slotId: 1 }, "a")).dueExtraDice, 0);
    assert.equal((await call(quest, "getQuest", { slotId: 2 }, "a")).dueExtraDice, 0);
    assert.equal((await call(quest, "getQuest", { slotId: 3 }, "a")).dueExtraDice, 2);
    seedPlay(3, { used: 11, tileId: "s1-00" });
    await act(3, "receive-on-roll");
    assert.equal(data.get(playPath(3)).used, 12);
    assert.equal(data.get(playPath(3)).extraGranted, 5);
    assert.equal(data.get(playPath(3)).extraBulkGranted, 5);
    assert.equal(data.get(playPath(1)).used, 0); assert.equal(data.get(playPath(2)).used, 0);
    assert.equal(data.get(playPath(3)).rescueGranted, 0);
    await assert.rejects(call(quest, "grantQuest", bonusGrant("personal-over-cap", 1, 3)));
    await assert.rejects(call(quest, "adminReleaseQuestDice", bonusBulk("bulk-over-cap", 1, 5)));
    if (mode !== "admin") {
      await assert.rejects(call(quest, "grantQuest", { ...bonusGrant("normal"), kind: "normal" }));
      await assert.rejects(call(quest, "adminReleaseQuestDice", { ...bonusBulk("normal"), kind: "normal" }));
    }
    assert.equal(root.rules.maxTurns, 7);
  }
});
test("bonus receipts bind all inputs, serialize retries and cannot collide with legacy normal receipts", async () => {
  openFixture(); Object.assign(data.get(runRef), { adminReleased: 0, extraReleased: 0 });
  data.get(runRef).rules.extraTurns = 5;
  await call(quest, "joinQuest", { runId: "run" }, "a");
  const individual = bonusGrant("individual", 2, 2);
  retry = true;
  const personal = await Promise.all([call(quest, "grantQuest", individual), call(quest, "grantQuest", individual)]);
  assert.deepEqual(personal.map(r => r.granted), [true, false]);
  for (const change of [{ count: 1 }, { slotId: 3 }, { kind: "normal" }, { reason: "Different" }]) {
    await assert.rejects(call(quest, "grantQuest", { ...individual, ...change }), e => e.code === "already-exists");
  }
  const bulk = bonusBulk("bulk", 3);
  await assert.rejects(call(quest, "adminReleaseQuestDice", { ...bulk, kind: null }), e => e.code === "invalid-argument");
  retry = true;
  const global = await Promise.all([call(quest, "adminReleaseQuestDice", bulk), call(quest, "adminReleaseQuestDice", bulk)]);
  assert.deepEqual(global.map(r => r.granted), [true, false]);
  assert.ok(global.every(r => r.releasedTotal === 3 && r.count === 3 && r.kind === "extra"));
  for (const change of [{ count: 2 }, { expectedTotal: 1 }, { kind: "normal" }, { reason: "Different" }]) {
    await assert.rejects(call(quest, "adminReleaseQuestDice", { ...bulk, ...change }), e => e.code === "already-exists");
  }
  await assert.rejects(call(quest, "adminReleaseQuestDice", bonusBulk("stale", 1, 0)), e => e.code === "aborted");
  const old = { runId: "run", grantId: "legacy-bulk", count: 1, reason: "Legacy", expectedTotal: 0 };
  data.set(`${runRef}/grants/bulk_legacy-bulk`, { kind: "normal", count: 1, releasedTotal: 1,
    fingerprint: require("node:crypto").createHash("sha256").update(JSON.stringify([1, "Legacy", 0])).digest("hex") });
  assert.equal((await call(quest, "adminReleaseQuestDice", old)).granted, false);
  assert.equal((await call(quest, "adminReleaseQuestDice", { ...old, kind: "normal" })).granted, false);
  await assert.rejects(call(quest, "adminReleaseQuestDice", { ...old, kind: "extra" }), e => e.code === "already-exists");
  const version = data.get(playPath(2)).version;
  const syncRequest = { runId: "run", slotId: 2, version, requestId: "bonus-sync", action: "sync" };
  retry = true;
  await call(quest, "actQuest", syncRequest, "a"); await call(quest, "actQuest", syncRequest, "a");
  assert.equal(data.get(playPath(2)).extraGranted, 5);
  assert.equal(data.get(playPath(2)).extraBulkGranted, 3);
  assert.equal(data.get(playPath(1)).extraGranted, undefined);
  const received = [...data.entries()].filter(([path, grant]) =>
    path.startsWith(`${runRef}/grants/extra-bulk-`) && grant.slotId === 2);
  assert.equal(received.length, 3); assert.ok(received.every(([, grant]) => grant.kind === "extra"));
  const reads = copy([...data]); committedWrites = 0;
  const view = await call(quest, "getQuest", { slotId: 2 }, "a");
  assert.equal(view.dueDice, 0); assert.equal(view.dueExtraDice, 0);
  assert.equal(committedWrites, 0); assert.deepEqual([...data], reads);
});
test("forecast includes only actual granted or due bonuses, without consuming them on reads", async () => {
  openFixture(); data.get(runRef).rules.extraTurns = 5;
  await call(quest, "joinQuest", { runId: "run" }, "a");
  const { forecastQuest } = require("../lib/quest/simulation");
  const read = () => call(quest, "getQuest", {}, "a");
  let view = await read();
  assert.deepEqual(view.forecast, forecastQuest(view.player, data.get(runRef).rules, 14));
  await call(quest, "grantQuest", bonusGrant("personal", 1));
  await call(quest, "adminReleaseQuestDice", bonusBulk("global", 2));
  const before = copy([...data]); committedWrites = 0;
  view = await read();
  assert.equal(view.dueDice, 16); assert.equal(view.dueExtraDice, 2);
  assert.deepEqual(view.forecast, forecastQuest(view.player, data.get(runRef).rules, 17));
  assert.equal(committedWrites, 0); assert.deepEqual([...data], before);
  await act(1, "forecast-sync", "sync");
  view = await read();
  assert.equal(view.dueDice, 0); assert.equal(view.dueExtraDice, 0);
  assert.deepEqual(view.forecast, forecastQuest(view.player, data.get(runRef).rules, 17));
  data.get(runRef).endsAt = Date.now() - 1;
  view = await read();
  assert.equal(view.forecast, null); assert.equal(view.dueDice, 0); assert.equal(view.dueExtraDice, 0);
  await assert.rejects(call(quest, "adminReleaseQuestDice", bonusBulk("ended", 1, 2)));
  await assert.rejects(call(quest, "grantQuest", bonusGrant("ended")));
});
test("missing extra allowance keeps legacy published and archived runs unchanged", async () => {
  openFixture(); await call(quest, "joinQuest", { runId: "run" }, "a");
  await act(1, "legacy-sync", "sync"); seedPlay(1, { used: 14 });
  await assert.rejects(act(1, "over-base"));
  await assert.rejects(call(quest, "grantQuest", bonusGrant("unsupported")));
  await assert.rejects(call(quest, "adminReleaseQuestDice", bonusBulk("unsupported")));
  const before = copy([...data]); committedWrites = 0;
  const live = await call(quest, "getQuest", {}, "a");
  assert.equal(live.run.extraReleased, 0); assert.equal(live.run.rules.extraTurns, undefined);
  assert.equal(live.player.extraGranted, undefined); assert.equal(live.dueExtraDice, 0);
  assert.equal(committedWrites, 0); assert.deepEqual([...data], before);
  await finalize();
  const archived = copy([...data]); committedWrites = 0;
  const view = await call(quest, "getQuest", { runId: "run", archive: true }, "a");
  assert.equal(view.run.rules.extraTurns, undefined); assert.equal(view.player.used, 14);
  assert.equal(view.dueExtraDice, 0); assert.equal(committedWrites, 0);
  assert.deepEqual([...data], archived);
});
test("bonus stage-four arrival clears only that play's contribution and finished tiles cannot use bonuses", async () => {
  openFixture(); data.get(runRef).rules.extraTurns = 3;
  await call(quest, "joinQuest", { runId: "run" }, "a");
  for (const slotId of [1, 2, 3]) {
    seedPlay(slotId, { used: 14, normalGranted: 14, bulkGranted: 14, psaFragments: slotId });
    await call(quest, "grantQuest", bonusGrant(`personal-${slotId}`, 3, slotId));
  }
  seedPlay(2, { tileId: "s3-20", reachedStages: [1, 2, 3] });
  const arrived = await act(2, "bonus-stage-four");
  assert.equal(arrived.player.used, 15); assert.equal(arrived.player.psaFragments, 0);
  assert.equal(arrived.sharedFragments, 4); assert.deepEqual(arrived.slots.map(s => s.psaFragments), [1, 0, 3]);
  seedPlay(3, { tileId: "s4-08", reachedStages: [1, 2, 3, 4] });
  await assert.rejects(act(3, "bonus-at-finish"), e => e.code === "failed-precondition");
  assert.equal(data.get(playPath(3)).used, 14);
  await finalize();
  await assert.rejects(act(2, "bonus-after-result"), e => e.code === "failed-precondition");
});

test("slot authorization counts matching rows, retains duplicates, and validates numeric slots server-side", async () => {
  for (let count = 0; count <= 4; count++) {
    openFixture(Array(count).fill("＠a @A annotation"));
    const view = await call(quest, "getQuest", {}, "a");
    assert.equal(view.allowedSlots, Math.min(3, count));
    if (count) {
      const joined = await call(quest, "joinQuest", { runId: "run" }, "a");
      assert.equal(joined.slots.length, Math.min(3, count));
      assert.equal(joined.slotId, 1);
    } else await assert.rejects(call(quest, "joinQuest", { runId: "run" }, "a"));
  }
  openFixture(["@abc", "@a"]);
  assert.equal((await call(quest, "getQuest", {}, "a")).allowedSlots, 1);
  data.get(runRef).publicFlags = ["public"];
  assert.equal((await call(quest, "getQuest", {}, "a")).allowedSlots, 1);
  for (const slotId of ["1", 0, 4, 1.5, null]) {
    await assert.rejects(call(quest, "joinQuest", { runId: "run", slotId }, "a"), e => e.code === "invalid-argument");
  }
  openFixture(["@a", "@a"]);
  await call(quest, "joinQuest", { runId: "run" }, "a");
  await assert.rejects(call(quest, "actQuest", { runId: "run", slotId: 3, requestId: "bad", version: 0, action: "sync" }, "a"),
    e => e.code === "permission-denied");
});
test("same tile yields once per slot; parallel pickups serialize and receipt replay returns current shared total", async () => {
  openFixture(); await call(quest, "joinQuest", { runId: "run" }, "a");
  for (const slot of [1, 2, 3]) seedPlay(slot, { tileId: "s1-01" });
  retry = true;
  await Promise.all([act(1, "pickup"), act(2, "pickup"), act(3, "pickup")]);
  let view = await call(quest, "getQuest", { slotId: 2 }, "a");
  assert.equal(view.sharedFragments, 3);
  assert.deepEqual(view.slots.map(s => s.psaFragments), [1, 1, 1]);
  assert.equal(view.player.psaFragments, 1);
  assert.equal(new Set([1, 2, 3].map(slot => data.get(playPath(slot)).publicPlayId)).size, 3);
  const replay = await call(quest, "actQuest", { runId: "run", slotId: 1, version: 0, requestId: "pickup", action: "roll" }, "a");
  assert.equal(replay.replay, true); assert.equal(replay.sharedFragments, 3); assert.equal(replay.fragmentVersion, 3);
  seedPlay(1, { tileId: "s1-01" }); await act(1, "revisit");
  view = await call(quest, "getQuest", {}, "a"); assert.equal(view.sharedFragments, 3);
  await assert.rejects(call(quest, "actQuest", { runId: "run", slotId: 2, version: 0, requestId: "pickup", action: "bridge" }, "a"),
    e => e.code === "already-exists");
});
test("one-slot repeated pickup stays at one shared fragment and leaves other plays unchanged", async () => {
  openFixture(); await call(quest, "joinQuest", { runId: "run" }, "a");
  const others = [2, 3].map(slot => copy(data.get(playPath(slot))));
  seedPlay(1, { tileId: "s1-01" }); await act(1, "first");
  seedPlay(1, { tileId: "s1-01" }); const repeated = await act(1, "again");
  assert.equal(repeated.sharedFragments, 1); assert.equal(repeated.player.psaFragments, 1);
  assert.deepEqual([2, 3].map(slot => data.get(playPath(slot))), others);
});
test("stage four invalidates only arriving contribution, including concurrent pickup, retries and all-slot losses", async () => {
  openFixture(); await call(quest, "joinQuest", { runId: "run" }, "a");
  for (const [slot, count] of [[1, 2], [2, 3], [3, 1]]) seedPlay(slot, { psaFragments: count, tileId: "s1-01" });
  seedPlay(2, { tileId: "s3-20", reachedStages: [1, 2, 3] });
  await act(2, "only-loss");
  const partial = await call(quest, "getQuest", {}, "a");
  assert.deepEqual(partial.slots.map(s => s.psaFragments), [2, 0, 1]); assert.equal(partial.sharedFragments, 3);
  openFixture(); await call(quest, "joinQuest", { runId: "run" }, "a");
  for (const [slot, count] of [[1, 2], [2, 3], [3, 1]]) seedPlay(slot, { psaFragments: count, tileId: "s1-01" });
  seedPlay(2, { tileId: "s3-20", reachedStages: [1, 2, 3] });
  await Promise.all([act(2, "loss"), act(1, "gain")]);
  let view = await call(quest, "getQuest", {}, "a");
  assert.deepEqual(view.slots.map(s => s.psaFragments), [3, 0, 1]); assert.equal(view.sharedFragments, 4);
  const replay = await call(quest, "actQuest", { runId: "run", slotId: 2, version: 0, action: "roll", requestId: "loss" }, "a");
  assert.equal(replay.sharedFragments, 4);
  seedPlay(2, { tileId: "s1-01" }); await act(2, "return"); assert.equal(data.get(playPath(2)).psaFragments, 0);
  for (const slot of [1, 3]) seedPlay(slot, { tileId: "s3-20", reachedStages: [1, 2, 3] });
  await Promise.all([act(1, "loss1"), act(3, "loss3")]);
  view = await call(quest, "getQuest", {}, "a"); assert.equal(view.sharedFragments, 0);
});
test("stage four clears saved local contributions even when no new fragment rewards are enabled", async () => {
  openFixture(); await call(quest, "joinQuest", { runId: "run" }, "a");
  for (const [slot, count] of [[1, 2], [2, 3], [3, 1]]) seedPlay(slot, { psaFragments: count });
  seedPlay(2, { tileId: "s3-20", reachedStages: [1, 2, 3] });
  data.get(runRef).rules.psaLimit = 0;
  const loss = await act(2, "disabled-reward-loss");
  assert.equal(loss.sharedFragments, 3); assert.equal(loss.player.psaFragments, 0);
  assert.deepEqual(loss.slots.map(slot => slot.psaFragments), [2, 0, 1]);
});
test("legacy migration preserves progress, requests and account rewards and adds fresh slots idempotently", async () => {
  openFixture(["@a"]);
  const legacy = { ...initialQuestState(), tileId: "s2-05", version: 7, used: 4, psaFragments: 4,
    psaCollectedTiles: ["s1-02"], publicId: "opaque-old", displayName: "Alice", normalGranted: 5,
    rescueGranted: 1, result: null, presentReward: { benefit: { kind: "shipping", name: "Gift" }, status: "claimed" },
    eligibility: ["public"], eligibleAt: 1 };
  data.set(`${runRef}/players/a`, legacy);
  const fingerprint = require("node:crypto").createHash("sha256").update(JSON.stringify(["roll", 6])).digest("hex");
  data.set(`${runRef}/players/a/actions/old`, { fingerprint, player: legacy });
  Object.assign(data.get(runRef), { xAccountList: ["@a", "@a", "@a"], version: 8 });
  await call(quest, "joinQuest", { runId: "run" }, "a");
  await call(quest, "joinQuest", { runId: "run" }, "a");
  const replay = await call(quest, "actQuest", { runId: "run", requestId: "old", version: 6, action: "roll" }, "a");
  assert.equal(replay.replay, true); assert.equal(replay.sharedFragments, 4);
  assert.deepEqual(replay.slots.map(s => s.psaFragments), [4, 0, 0]);
  assert.equal(replay.player.version, 7); assert.equal(replay.player.publicId, "opaque-old");
  assert.equal(replay.player.presentReward.status, "claimed");
  assert.equal(data.get(playPath(2)).used, 0);
  assert.equal(data.get(`${runRef}/players/a`).eligibilityVersion, 8);
  data.get(runRef).version = 9; await call(quest, "getQuest", {}, "a");
  assert.equal(data.get(`${runRef}/players/a`).eligibilityVersion, 8);
});
test("qualification reduction preserves contributions and frozen authorization but rejects actions and all grants", async () => {
  openFixture(["@a"]); await call(quest, "joinQuest", { runId: "run" }, "a");
  data.get(runRef).xAccountList = ["@a", "@a", "@a"];
  await call(quest, "joinQuest", { runId: "run" }, "a");
  seedPlay(2, { psaFragments: 3 });
  data.get(runRef).xAccountList = ["@a"];
  let view = await call(quest, "getQuest", { slotId: 2 }, "a");
  assert.equal(view.allowedSlots, 1); assert.equal(view.slots.length, 3); assert.ok(view.reason);
  assert.equal(view.player.psaFragments, 3); assert.equal(view.sharedFragments, 3);
  assert.equal(data.get(`${runRef}/players/a`).initialAllowedSlots, 1);
  await assert.rejects(act(2, "blocked"), e => e.code === "permission-denied");
  await assert.rejects(call(quest, "grantQuest", { runId: "run", uid: "a", slotId: 2, kind: "rescue", count: 1,
    reason: "Fixture", grantId: "blocked" }), e => e.code === "permission-denied");
  await assert.rejects(call(quest, "claimQuestEventRescue", { runId: "run", slotId: 2, source: "neraiuchi", eventId: "event" }, "a"),
    e => e.code === "permission-denied");
  data.get("users/a").xAccount = "@other";
  view = await call(quest, "getQuest", { slotId: 2 }, "a");
  assert.equal(view.allowedSlots, 0); assert.equal(view.sharedFragments, 3); assert.ok(view.reason);
  await finalize();
  assert.equal(data.get(runRef).summary.total, 3);
  assert.equal(data.get(runRef).summary.accounts, 1);
  assert.equal(data.get(`${runRef}/players/a`).sharedFragments, 3);
  assert.ok([1, 2, 3].every(slot => data.get(playPath(slot)).result));
  assert.equal(data.get(`${runRef}/rewards/a`).status, "issued");
});
test("bulk schedules, normal/rescue grants and event receipts are independent per play with old slot-one compatibility", async () => {
  openFixture(); data.get(runRef).adminReleased = 2;
  await call(quest, "joinQuest", { runId: "run" }, "a");
  await Promise.all([act(1, "sync", "sync"), act(2, "sync", "sync"), act(3, "sync", "sync")]);
  assert.deepEqual([1, 2, 3].map(slot => data.get(playPath(slot)).normalGranted), [2, 2, 2]);
  seedPlay(1, { tileId: "s1-01" }); await act(1, "roll");
  assert.equal(data.get(playPath(2)).used, 0);
  seedPlay(1, { pending: { kind: "branch", steps: 2 }, tileId: "s1-15" });
  seedPlay(2, { tileId: "s1-01" }); await act(2, "roll");
  assert.deepEqual((await call(quest, "getQuest", {}, "a")).player.pending, { kind: "branch", steps: 2 });
  const grant = { runId: "run", uid: "a", kind: "normal", count: 1, reason: "Fixture", grantId: "normal", slotId: 2 };
  await call(quest, "grantQuest", grant); await call(quest, "grantQuest", grant);
  assert.equal(data.get(playPath(2)).normalGranted, 3); assert.equal(data.get(playPath(1)).normalGranted, 2);
  const now = Date.now();
  data.set("neraiuchiEvents/event", { state: "closed", closedAt: new Timestamp(Math.floor(now / 1000)),
    endsAt: new Timestamp(Math.floor(now / 1000)) });
  data.set("neraiuchiEvents/event/entries/a", { isWinner: true });
  const oldId = require("node:crypto").createHash("sha256").update("neraiuchi:event:a").digest("hex");
  data.set(`${runRef}/grants/${oldId}`, { uid: "a", kind: "rescue" });
  assert.equal((await call(quest, "claimQuestEventRescue", { runId: "run", source: "neraiuchi", eventId: "event" }, "a")).granted, false);
  for (const slotId of [2, 3]) {
    const request = { runId: "run", slotId, source: "neraiuchi", eventId: "event" };
    assert.equal((await call(quest, "claimQuestEventRescue", request, "a")).granted, true);
    assert.equal((await call(quest, "claimQuestEventRescue", request, "a")).granted, false);
  }
  assert.deepEqual([1, 2, 3].map(slot => data.get(playPath(slot)).rescueGranted), [0, 1, 1]);
  seedPlay(2, { used: 12, score: 0 });
  await act(2, "consume-rescue", "rescue");
  assert.equal(data.get(playPath(2)).rescueCredits, 0);
  assert.equal(data.get(playPath(2)).rescueUsed, true);
  assert.equal(data.get(playPath(3)).rescueCredits, 1);
  assert.equal(data.get(playPath(3)).rescueUsed, false);
  const oldGrant = { runId: "run", uid: "a", kind: "rescue", count: 1, reason: "Old", grantId: "old-admin" };
  data.set(`${runRef}/grants/admin_old-admin`, { fingerprint: require("node:crypto").createHash("sha256")
    .update(JSON.stringify(["a", "rescue", 1, "Old"])).digest("hex") });
  assert.equal((await call(quest, "grantQuest", oldGrant)).granted, false);
});
test("progress and minimum quotas are play-level, fragments/reward/shipping are once per account even if slot one reaches stage four", async () => {
  openFixture(); await call(quest, "joinQuest", { runId: "run" }, "a");
  seedPlay(1, { reachedStages: [1, 4], tileId: "s4-00", psaFragments: 0 });
  seedPlay(2, { psaFragments: 3 }); seedPlay(3, { psaFragments: 1 });
  await call(quest, "getQuest", {}, "a");
  const fragments = await call(quest, "listQuestProgress", { runId: "run", kind: "fragments" }, "a");
  assert.equal(fragments.items.length, 1); assert.equal(fragments.items[0].sharedFragments, 4);
  assert.equal(fragments.items[0].id, data.get(`${runRef}/players/a`).publicId);
  const progress = await call(quest, "listQuestProgress", { runId: "run", slotId: 3 }, "a");
  assert.equal(progress.items.length, 3); assert.equal(progress.own.slotId, 3);
  assert.ok(progress.items.every(row => !("uid" in row) && /[123]枠目/.test(row.displayName)));
  data.get(runRef).rules.upperSeats = 2;
  await finalize(); await finalize();
  const summary = data.get(runRef).summary;
  assert.equal(summary.total, 3); assert.equal(summary.accounts, 1); assert.equal(summary.plays, 3);
  assert.equal(summary.groups.upper, 2);
  assert.equal([...data.keys()].filter(p => p.startsWith(`${runRef}/rewards/`)).length, 1);
  assert.ok([1, 2, 3].every(slot => data.get(playPath(slot)).result));
  const claims = await Promise.all([1, 2].map(() => call(quest, "claimQuestPresentShipping", { runId: "run", confirmed: true }, "a")));
  assert.equal(claims[0].requestId, claims[1].requestId);
  for (const slotId of [1, 2, 3]) {
    const view = await call(quest, "getQuest", { runId: "run", archive: true, slotId }, "a");
    assert.equal(view.player.presentReward.status, "claimed"); assert.equal(view.reason, null);
    assert.equal(view.sharedFragments, 4);
  }
  assert.equal(data.get("users/a").points, 100);
});
test("over 100 mixed migrated accounts prepare before play selection and preserve result/reward pagination", async () => {
  fixture({ kind: "nanika_right", tier: "star" }, 101,
    Array.from({ length: 121 }, (_, i) => [`u${String(i).padStart(3, "0")}`, 2]));
  const root = data.get(runRef); root.rules.upperSeats = 10;
  for (let i = 0; i < 15; i++) {
    const uid = `u${String(i).padStart(3, "0")}`, account = data.get(`${runRef}/players/${uid}`);
    Object.assign(account, { schemaVersion: 2, allowedSlots: 3, sharedFragments: 2, fragmentVersion: 0 });
    for (const slotId of [1, 2, 3]) data.set(`${runRef}/players/${uid}/plays/${slotId}`, {
      ...account, schemaVersion: undefined, slotId, publicPlayId: slotId === 1 ? uid : `opaque-${uid}-${slotId}`,
      psaFragments: slotId === 1 ? 2 : 0 });
  }
  retry = true; await Promise.all([finalize(), finalize()]);
  assert.equal(data.get(runRef).summary.total, 151); assert.equal(data.get(runRef).summary.accounts, 121);
  assert.equal(data.get(runRef).summary.groups.upper, 10);
  assert.equal([...data.keys()].filter(p => p.startsWith(`${runRef}/settlementPlays/`)).length, 151);
  assert.equal([...data.keys()].filter(p => p.startsWith(`${runRef}/rewards/`)).length, 101);
  const receipts = [...data.entries()].filter(([p]) => p.startsWith(`${runRef}/rewards/`));
  assert.equal(new Set(receipts.map(([, receipt]) => receipt.uid)).size, 101);
  assert.ok(receipts.every(([path, receipt]) => path === `${runRef}/rewards/${receipt.uid}`));
  assert.ok([...data.values()].filter(v => v.result?.group === "upper").length >= 10);
  assert.ok([...data.entries()].filter(([p]) => p.startsWith("nanikaGachaRights/")).every(([, v]) => v.star === 1));
});
test("old settled/archived results are not re-finalized; old score selection and account result cursors survive migration and deletion is recursive", async () => {
  fixture({ kind: "shipping", name: "Gift" }, 1, [["a", 2], ["b", 2], ["c", 1]]);
  data.get(runRef).state = "settling";
  data.get(runRef).selection = { phase: "psa", count: 1, cursor: { value: 2, id: "c" } };
  data.get(`${runRef}/players/c`).psaRankWinner = true;
  // Saved results and private selection cursors retain their account-based ordering.
  data.get(runRef).selection = { phase: "results", count: 0 };
  data.get(runRef).cursor = "a";
  data.get(runRef).summary = { total: 1, groups: { top: 0, upper: 0, middle: 0, lower: 1 },
    completed: 1, completedGroups: { top: 0, upper: 0, middle: 0, lower: 1 }, stages: { "1": 1, "2": 0, "3": 0, "4": 0 } };
  data.get(`${runRef}/players/a`).result = { group: "lower" };
  await finalize();
  assert.equal(data.get(runRef).summary.total, 3);
  assert.equal(data.get(runRef).summary.accounts, 3);
  assert.equal(data.get(runRef).summary.plays, 3);
  assert.deepEqual(data.get(`${runRef}/players/a`).result, { group: "lower" });
  const before = JSON.stringify([...data]);
  await finalize(); assert.equal(JSON.stringify([...data]), before);
  const archive = await call(quest, "getQuest", { runId: "run", archive: true }, "a");
  assert.equal(archive.player.slotId, 1); assert.equal(archive.player.result.group, "lower");
  fixture(undefined, 0, [["a", 1]]);
  Object.assign(data.get(runRef), { state: "settling", rules: { ...data.get(runRef).rules, upperSeats: 1 },
    selection: { phase: "upper", count: 0, totals: { upper: 0, lower: 1 }, cursor: { value: 0, id: "a" } } });
  data.get(`${runRef}/players/a`).publicId = "opaque-a";
  await call(quest, "adminFinalizeQuest", { runId: "run", confirmed: true });
  assert.equal(data.get(runRef).selection.cursor.id, "a");
  await finalize();
  data.set("questConfig/current", { runId: "run" });
  await call(quest, "adminDeleteQuest", { runId: "run", version: 1, title: "Fixture", confirmed: true });
  assert.ok(![...data.keys()].some(p => p.startsWith(runRef)));
  assert.ok(!data.has("questConfig/current"));
  const deleted = await call(quest, "adminDeleteQuest", { runId: "run", version: 1, title: "Fixture", confirmed: true });
  assert.equal(deleted.replay, true);
});
test("initial non-X conditions stay frozen for existing participants; old archives read without any migration writes", async () => {
  openFixture(["@a"]);
  Object.assign(data.get(runRef), { publicFlags: ["public", "subscriber"] });
  data.get("users/a").subscriber = true;
  await call(quest, "joinQuest", { runId: "run" }, "a");
  data.get("users/a").subscriber = false;
  const view = await call(quest, "getQuest", {}, "a");
  assert.equal(view.reason, null); assert.equal(view.allowedSlots, 1);
  await act(1, "sync", "sync");
  fixture(undefined, 0, [["a", 4]]);
  data.get(runRef).state = "archived";
  data.get(`${runRef}/players/a`).result = { group: "middle" };
  const before = JSON.stringify([...data]);
  const archive = await call(quest, "getQuest", { runId: "run", archive: true }, "a");
  assert.equal(archive.player.psaFragments, 4); assert.equal(archive.slots.length, 1);
  assert.equal(archive.player.result.group, "middle"); assert.equal(JSON.stringify([...data]), before);
  await finalize(); assert.equal(JSON.stringify([...data]), before);
});
test("old >100 score-selection cursor retains legacy tie ordering even with opaque public IDs", async () => {
  fixture(undefined, 0, Array.from({ length: 121 }, (_, i) => [`u${String(i).padStart(3, "0")}`, 0]));
  const root = data.get(runRef);
  Object.assign(root, { state: "settling", rules: { ...root.rules, upperSeats: 101 },
    selection: { phase: "upper", count: 0, totals: { upper: 100, lower: 0 }, cursor: { value: 0, id: "u021" } } });
  for (let i = 0; i < 121; i++) {
    const account = data.get(`${runRef}/players/u${String(i).padStart(3, "0")}`);
    account.publicId = `opaque-${String(121 - i).padStart(3, "0")}`;
    if (i > 20) account.quotaGroup = "upper";
  }
  retry = true; await finalize();
  assert.equal(data.get(runRef).summary.groups.upper, 101);
  assert.equal(data.get(runRef).summary.total, 121);
  assert.equal(data.get(`${runRef}/players/u020/plays/1`).result.group, "upper");
  assert.notEqual(data.get(`${runRef}/players/u000/plays/1`).result.group, "upper");
});
test("legacy five-fragment reservations remain account-unique and another surviving slot can receive the old reward", async () => {
  openFixture(); delete data.get(runRef).rules.presentReward;
  Object.assign(data.get(runRef), { psaReservedCount: 1 });
  Object.assign(data.get(runRef).rules, { psaRanking: false, psaLimit: 2 });
  await call(quest, "joinQuest", { runId: "run" }, "a");
  seedPlay(1, { psaReserved: true, tileId: "s3-20", reachedStages: [1, 2, 3] });
  seedPlay(2, { psaFragments: 4, tileId: "s1-01" });
  await act(2, "cannot-reserve-twice"); assert.equal(data.get(playPath(2)).psaFragments, 4);
  assert.equal(data.get(runRef).psaReservedCount, 1);
  await act(1, "revoke"); assert.equal(data.get(`${runRef}/players/a`).psaReserved, false);
  seedPlay(2, { tileId: "s1-01" }); await act(2, "new-reservation");
  assert.equal(data.get(`${runRef}/players/a`).psaReserved, true); assert.equal(data.get(playPath(2)).psaFragments, 0);
  await finalize(); await finalize();
  assert.equal(data.get("nanikaGachaRights/a").psa, 1);
  assert.equal([...data.keys()].filter(p => p.startsWith(`${runRef}/rewards/`)).length, 1);
});
test("old pending action executes on migrated slot one without resetting a branch or disturbing another slot", async () => {
  openFixture();
  const legacy = { ...initialQuestState(), tileId: "s3-05", version: 7, used: 4, psaFragments: 2,
    pending: { kind: "branch", steps: 2 }, publicId: "old-pending", displayName: "Alice",
    normalGranted: 5, rescueGranted: 0, result: null, eligibleAt: 1, eligibility: ["public"] };
  data.set(`${runRef}/players/a`, legacy);
  await call(quest, "getQuest", { slotId: 2 }, "a");
  seedPlay(2, { tileId: "s1-01" }); await act(2, "other-slot");
  const waiting = await call(quest, "getQuest", {}, "a");
  assert.deepEqual(waiting.player.pending, { kind: "branch", steps: 2 });
  const other = [2, 3].map(slot => copy(data.get(playPath(slot))));
  const request = { runId: "run", requestId: "old-unconfirmed-choice", version: 7, action: "bridge" };
  const first = await call(quest, "actQuest", request, "a");
  assert.equal(first.player.version, 8); assert.equal(first.player.pending, null);
  assert.equal(first.player.branch, "bridge"); assert.equal(first.player.used, 4);
  assert.equal(first.sharedFragments, 3); assert.deepEqual([2, 3].map(slot => data.get(playPath(slot))), other);
  const replay = await call(quest, "actQuest", request, "a");
  assert.equal(replay.replay, true); assert.equal(replay.sharedFragments, 3);
  assert.equal(replay.player.version, 8);
});
test("old paginated fragment selection resumes its UID cursor without losing winners or issuing any account twice", async () => {
  fixture({ kind: "nanika_right", tier: "star" }, 101,
    Array.from({ length: 121 }, (_, i) => [`u${String(i).padStart(3, "0")}`, 2]));
  Object.assign(data.get(runRef), { state: "settling",
    selection: { phase: "psa", count: 100, cursor: { value: 2, id: "u021" } } });
  for (let i = 21; i < 121; i++) {
    data.get(`${runRef}/players/u${String(i).padStart(3, "0")}`).psaRankWinner = true;
  }
  retry = true; await Promise.all([finalize(), finalize()]);
  assert.equal(data.get(runRef).presentRewardSelected, 101);
  assert.equal([...data.keys()].filter(p => p.startsWith(`${runRef}/rewards/`)).length, 101);
  assert.equal(data.get("nanikaGachaRights/u020").star, 1);
  assert.equal(data.get("nanikaGachaRights/u000"), undefined);
  assert.ok([...data.entries()].filter(([p]) => p.startsWith("nanikaGachaRights/")).every(([, value]) => value.star === 1));
});
test("rank boundary, fixed ties, zero fragments and stage four exclusions issue only the selected tier once", async () => {
  fixture({ kind: "nanika_right", tier: "universe" }, 2,
    [["a", 4], ["b", 4], ["c", 4], ["zero", 0], ["tower", 10, [1, 4]]]);
  retry = true;
  await Promise.all([finalize(), finalize()]);
  assert.equal(data.get("nanikaGachaRights/b").universe, 1);
  assert.equal(data.get("nanikaGachaRights/a"), undefined);
  assert.equal(data.get("nanikaGachaRights/c").universe, 1);
  assert.equal(data.get("nanikaGachaRights/zero"), undefined);
  assert.equal(data.get("nanikaGachaRights/tower"), undefined);
  assert.equal(data.get("users/b").points, 100);
  assert.equal(data.get(runRef).rewardSnapshot.benefit.tier, "universe");
  assert.deepEqual(data.get(runRef).summary.presentRewards, { selected: 2, issued: 2, pending: 0, shortage: 0 });
});
test("new runs cannot inherit legacy PSA rewards and published reward settings cannot be edited", async () => {
  fixture(undefined, 0, []);
  const draft = { title: "Fixture", description: "", thumbnail: "/quest/image.jpg", startsAt: 1, endsAt: 1000,
    publicFlags: ["public"], xAccountList: [], accessCode: "", rules: { ...rules, psaLimit: 2, psaRanking: false } };
  const saved = await call(quest, "adminSaveQuest", { draft });
  const created = data.get(`questRuns/${saved.runId}`);
  assert.deepEqual(created.rules.presentReward, { winnerCount: 0, selection: "fragment_rank" });
  assert.equal(created.rules.psaLimit, 0);
  await assert.rejects(call(quest, "adminSaveQuest", { runId: "run", version: 1, draft }));
  data.get(runRef).state = "draft";
  await call(quest, "adminSaveQuest", { runId: "run", version: 1, draft });
  assert.equal(data.get(runRef).rules.presentReward, undefined);
  assert.equal(data.get(runRef).rules.psaLimit, 2);
  assert.equal(data.get(runRef).rules.psaRanking, false);
});
test("zero rewards, too few eligible players and deleted accounts do not substitute other winners", async () => {
  fixture(undefined, 0, [["a", 9]]);
  await finalize(); assert.ok(!data.has("nanikaGachaRights/a"));
  fixture({ kind: "nanika_right", tier: "present" }, 5, [["a", 1], ["b", 2]]);
  data.delete("users/b");
  await finalize();
  assert.deepEqual(data.get(runRef).summary.presentRewards, { selected: 2, issued: 1, pending: 1, shortage: 3 });
  assert.equal(data.get(`${runRef}/players/b`).presentReward.status, "pending");
  assert.equal(data.get("nanikaGachaRights/a").present, 1);
});
test("more than 100 ranked winners preserve cursors and immutable receipts through transaction retries", async () => {
  fixture({ kind: "nanika_right", tier: "star" }, 101,
    Array.from({ length: 103 }, (_, i) => [`u${String(i).padStart(3, "0")}`, 2]));
  retry = true; await finalize(); await finalize();
  assert.equal([...data.keys()].filter(p => p.startsWith(`${runRef}/rewards/`)).length, 101);
  assert.equal(data.get(runRef).summary.total, 103);
  assert.ok([...data.entries()].filter(([p]) => p.startsWith("nanikaGachaRights/")).every(([, v]) => v.star === 1));
});
test("legacy reservation and issued ticket flags preserve old rewards without reissuing", async () => {
  fixture({ kind: "nanika_right", tier: "psa" }, 2, [["a", 0], ["b", 0, [1], true]]);
  delete data.get(runRef).rules.presentReward;
  data.get(runRef).rules.psaRanking = false;
  for (const uid of ["a", "b"]) data.get(`${runRef}/players/${uid}`).psaReserved = true;
  await finalize(); await finalize();
  assert.equal(data.get("nanikaGachaRights/a").psa, 1);
  assert.ok(!data.has("nanikaGachaRights/b"));
  assert.equal(data.get(`${runRef}/players/b`).psaTicketIssued, true);
});
test("shipping qualification uses the configured name, never overwrites other claims and cancellation cannot mint points", async () => {
  fixture({ kind: "shipping", name: "特製セット", image: "/quest/gift.jpg" }, 1, [["a", 3], ["b", 0]]);
  data.set("selectedRewards/a", { name: "Existing prize" });
  await finalize();
  await assert.rejects(call(quest, "claimQuestPresentShipping", { runId: "run", confirmed: true }, "b"));
  await assert.rejects(call(quest, "claimQuestPresentShipping", { runId: "run", confirmed: true, name: "Tampered" }, "a"));
  const claims = await Promise.all([call(quest, "claimQuestPresentShipping", { runId: "run", confirmed: true }, "a"),
    call(quest, "claimQuestPresentShipping", { runId: "run", confirmed: true }, "a")]);
  assert.equal(claims[0].requestId, claims[1].requestId);
  const requestId = claims[0].requestId, record = data.get(`shippingPending/${requestId}`);
  assert.equal(record.name, "特製セット"); assert.equal(record.cost, 0); assert.equal(record.source, "quest");
  assert.equal(data.get("selectedRewards/a").name, "Existing prize");
  assert.equal(data.get("nanikaGachaRights/a"), undefined);
  await assert.rejects(call(operations, "adminCancelShipping",
    { id: requestId, source: "pending", requestId, uid: "a", refundPoints: 10, confirmed: true }));
  await call(operations, "adminCancelShipping", { id: requestId, source: "pending", requestId, uid: "a", refundPoints: 0, confirmed: true });
  await call(quest, "claimQuestPresentShipping", { runId: "run", confirmed: true }, "a");
  assert.ok(!data.has(`shippingPending/${requestId}`)); assert.equal(data.get("users/a").points, 100);
});
test("shipping cancellation grants the receipt's original tier once and restores the prize", async () => {
  fixture(undefined, 0, [["a", 0]]);
  const requestId = "winning-shipment", imageId = "winning-image";
  const record = { requestId, uid: "a", cost: 30, source: "nanika-gacha", nanikaImageId: imageId, status: "pending" };
  data.set(`shippingPending/${requestId}`, record);
  data.set(`selectedRewards/${requestId}`, record);
  data.set(`nanikaGachaReceipts/${requestId}`, { uid: "a", imageId, tier: "star", roundId: "round", choice: "shipping" });
  data.set(`nanikaGachaImages/${imageId}`, { state: "shipping", fulfillmentId: requestId, tier: "planet" });
  data.set("nanikaGachaRights/a", { star: 2, planet: 1 });
  const request = { id: requestId, requestId, uid: "a", source: "pending", confirmed: true };
  const cancel = (compensation, actor) => call(operations, "adminCancelShipping", { ...request, ...compensation }, actor);
  await assert.rejects(cancel({ refundRight: "original" }, "a"), { code: "permission-denied" });
  await assert.rejects(cancel({ refundRight: "original", refundPoints: 0 }), { code: "invalid-argument" });
  retry = true;
  const results = await Promise.all([cancel({ refundRight: "original" }), cancel({ refundRight: "original" })]);
  assert.deepEqual(results.map(r => [r.refundRightTier, r.stockRestored, r.replay]), [["star", true, false], ["star", true, true]]);
  assert.equal(data.get("nanikaGachaRights/a").star, 3);
  assert.equal(data.get("nanikaGachaRights/a").planet, 1);
  assert.equal(data.get("users/a").points, 100);
  assert.ok(!data.has(`pointHistory/shipping_cancel_${requestId}`));
  assert.ok(!data.has(`shippingPending/${requestId}`));
  assert.ok(!data.has(`selectedRewards/${requestId}`));
  assert.equal(data.get(`shippingHistory/${requestId}`).refundRightTier, "star");
  assert.equal(data.get(`nanikaGachaReceipts/${requestId}`).cancellationRightTier, "star");
  assert.equal(data.get(`nanikaGachaHistory/a/entries/${requestId}`).cancellationRightTier, "star");
  assert.deepEqual(data.get("nanikaGachaInventory/planet/pages/0").ids, [imageId]);
  await assert.rejects(cancel({ refundPoints: 0 }), { code: "already-exists" });
  await assert.rejects(cancel({ refundRight: "universe" }), { code: "already-exists" });
});
test("shipping cancellation permits an explicit right without an original draw and rejects shipped requests", async () => {
  fixture(undefined, 0, [["a", 0]]);
  const requestId = "item-shipment";
  const record = { requestId, uid: "a", rewardId: "reward", cost: 30, status: "pending" };
  data.set(`shippingPending/${requestId}`, record);
  data.set("rewards/reward", { stock: 3 });
  const cancel = refundRight => call(operations, "adminCancelShipping", {
    id: requestId, requestId, uid: "a", source: "pending", refundRight, confirmed: true,
  });
  await assert.rejects(cancel("original"), { code: "failed-precondition" });
  await assert.rejects(cancel("invalid"), { code: "invalid-argument" });
  data.set(`shippingDone/${requestId}`, { ...record, shipped: true });
  await assert.rejects(cancel("universe"), { code: "failed-precondition" });
  assert.ok(!data.has("nanikaGachaRights/a"));
  data.delete(`shippingDone/${requestId}`);
  assert.equal((await cancel("universe")).refundRightTier, "universe");
  assert.equal(data.get("nanikaGachaRights/a").universe, 1);
  assert.equal(data.get("rewards/reward").stock, 4);
  assert.equal(data.get("users/a").points, 100);
});
test("admin rights bind retries to administrator, user and tier and audit only one grant", async () => {
  fixture(undefined, 0, [["a", 1], ["b", 1]]);
  const request = { uid: "a", tier: "satellite", requestId: "once", confirmed: true, reason: "Fixture" };
  await assert.rejects(call(operations, "adminGrantNanikaRight", request, "a"), e => e.code === "permission-denied");
  await assert.rejects(operations.adminGrantNanikaRight.run(request, {}), e => e.code === "unauthenticated");
  retry = true;
  const results = await Promise.all([call(operations, "adminGrantNanikaRight", request), call(operations, "adminGrantNanikaRight", request)]);
  assert.equal(results.filter(r => r.replay).length, 1);
  assert.equal(data.get("nanikaGachaRights/a").satellite, 1);
  assert.equal(data.get("users/a").points, 100);
  assert.equal([...data.keys()].filter(p => p.startsWith("nanikaGachaAudit/")).length, 1);
  for (const patch of [{ uid: "b" }, { tier: "star" }, { reason: "Different" }, { count: 2 }, { confirmed: false }]) {
    await assert.rejects(call(operations, "adminGrantNanikaRight", { ...request, ...patch }));
  }
  const listing = await call(operations, "adminGetUserNanikaRights", { uid: "a" });
  assert.equal(listing.items.length, 6);
  data.get("nanikaGachaRights/a").star = Number.MAX_SAFE_INTEGER;
  await assert.rejects(call(operations, "adminGrantNanikaRight", { ...request, tier: "star", requestId: "overflow" }));
});
test("point history retains target dates and recorded allocation without guessing old metadata or duplicating dual-user records", async () => {
  fixture(undefined, 0, [["a", 1]]);
  for (let i = 0; i < 52; i++) data.set(`pointHistory/h${String(i).padStart(2, "0")}`, {
    user: "a", userId: "a", source: "nibuichi", date: "2026-12-01", added: 166,
    createdAt: new Timestamp(1800000000 - i), ...(i === 0 ? { totalRewardPoints: 500, winnerCount: 3,
      allocatedPoints: 166, processingKind: "normal" } : {}),
  });
  const first = await call(operations, "adminGetPointHistory", { uid: "a" });
  assert.equal(first.items.length, 50); assert.equal(first.items[0].date, "2026-12-01");
  assert.equal(first.items[0].winnerCount, 3); assert.equal(first.items[1].winnerCount, null);
  const second = await call(operations, "adminGetPointHistory", { uid: "a", cursor: first.nextCursor });
  assert.equal(second.items.length, 2);
  assert.equal(new Set([...first.items, ...second.items].map(i => i.id)).size, 52);
  data.set("pointHistory/nibuichi-backfill-2026-11-29-a", { user: "a", type: "nibuichi", date: "2026-11-29",
    added: 166, createdAt: new Timestamp(1800001000) });
  data.set("nibuichi_daily/2026-11-29/predictions/a", { rewardPoints: 500, perUserReward: 166 });
  const legacy = (await call(operations, "adminGetPointHistory", { uid: "a" })).items[0];
  assert.equal(legacy.source, "nibuichi"); assert.equal(legacy.totalRewardPoints, 500);
  assert.equal(legacy.allocatedPoints, 166); assert.equal(legacy.winnerCount, null);
});


test("ordinary Quest reads and slot switches perform zero writes after initialization", async () => {
  openFixture(); await call(quest, "joinQuest", { runId: "run" }, "a");
  const before = copy([...data.entries()]); committedWrites = 0;
  for (const slotId of [1, 2, 3, 1]) await call(quest, "getQuest", { slotId }, "a");
  assert.equal(committedWrites, 0);
  assert.deepEqual([...data.entries()], before);
});
test("display migrates legacy progress once and preserves fragments, requests and rewards", async () => {
  openFixture();
  const legacy = { ...initialQuestState(), tileId: "s2-05", version: 7, used: 4,
    psaFragments: 4, publicId: "old", displayName: "Alice", normalGranted: 5, result: null,
    presentReward: { benefit: { kind: "shipping", name: "Gift" }, status: "claimed" } };
  data.set(`${runRef}/players/a`, legacy);
  data.set(`${runRef}/players/a/actions/old`, { fingerprint: "preserve" });
  committedWrites = 0;
  const first = await call(quest, "getQuest", {}, "a");
  assert.ok(committedWrites > 0); assert.equal(first.sharedFragments, 4);
  assert.equal(first.player.version, 7); assert.equal(first.player.presentReward.status, "claimed");
  assert.deepEqual(first.slots.map(s => s.psaFragments), [4, 0, 0]);
  assert.equal(data.get(`${runRef}/players/a/actions/old`).fingerprint, "preserve");
  committedWrites = 0; await call(quest, "getQuest", { slotId: 3 }, "a");
  assert.equal(committedWrites, 0);
});
test("display saves changed slot eligibility once without resetting unavailable plays", async () => {
  openFixture(["@a"]); await call(quest, "joinQuest", { runId: "run" }, "a");
  data.get(runRef).xAccountList = ["@a", "@a", "@a"]; committedWrites = 0;
  assert.equal((await call(quest, "getQuest", { slotId: 3 }, "a")).allowedSlots, 3);
  assert.ok(committedWrites > 0);
  seedPlay(3, { psaFragments: 2 });
  await call(quest, "getQuest", {}, "a");
  data.get(runRef).xAccountList = ["@a"]; committedWrites = 0;
  const reduced = await call(quest, "getQuest", { slotId: 3 }, "a");
  assert.ok(committedWrites > 0); assert.ok(reduced.reason);
  assert.equal(reduced.sharedFragments, 2); assert.equal(reduced.slots.length, 3);
  committedWrites = 0; await call(quest, "getQuest", {}, "a");
  assert.equal(committedWrites, 0);
});
test("reason validation and retry decisions allow correction only for confirmed rejection", async () => {
  const { nanikaGrantReasonError, isRejectedNanikaGrant } = require("../lib/adminNanikaRightValidation");
  assert.equal(nanikaGrantReasonError("任意の理由"), null);
  assert.equal(nanikaGrantReasonError(undefined), null);
  assert.match(nanikaGrantReasonError("<修正>"), /< と >/);
  assert.ok(nanikaGrantReasonError("あ".repeat(201)));
  for (const code of ["invalid-argument", "functions/invalid-argument"]) assert.equal(isRejectedNanikaGrant({ code }), true);
  for (const code of ["functions/internal", "functions/unavailable", "functions/deadline-exceeded", "functions/already-exists"]) {
    assert.equal(isRejectedNanikaGrant({ code }), false);
  }
  assert.equal(isRejectedNanikaGrant(null), false);
  fixture({ kind: "shipping", name: "Gift" }, 1, [["a", 1]]);
  const request = { uid: "a", tier: "satellite", requestId: "rejected", confirmed: true, reason: "<test>" };
  await assert.rejects(call(operations, "adminGrantNanikaRight", request), e => e.code === "invalid-argument" && /< と >/.test(e.message));
  assert.equal([...data.keys()].filter(p => p.startsWith("adminNanikaRightGrants/")).length, 0);
  await call(operations, "adminGrantNanikaRight", { ...request, reason: "訂正済み" });
  assert.equal([...data.keys()].filter(p => p.startsWith("adminNanikaRightGrants/")).length, 1);
});
