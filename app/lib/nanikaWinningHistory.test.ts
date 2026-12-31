import assert from "node:assert/strict";
import { test } from "node:test";
import { Timestamp, type Firestore } from "firebase-admin/firestore";
import { listNanikaWinningHistory, nanikaWinningSince, NanikaWinningRequestError, parseNanikaWinningQuery } from "./nanikaWinningHistory";
import { nanikaPsaDetails } from "./nanikaWinningPrize";

type Row = Record<string, unknown>;
const NOW = Date.parse("2026-12-27T12:00:00+09:00");
const scalar = (value: unknown) => value instanceof Timestamp ? value.toMillis() : value;
const receipt = (patch: Row = {}): Row => ({ tier: "psa", uid: "alice", name: "景品", choice: "pending",
  acceptedAt: Timestamp.fromMillis(NOW - 1000), deadline: Timestamp.fromMillis(NOW + 1000),
  exchangePoints: 30, email: "private@example.invalid", consent: { private: true }, ...patch });

function fixture(rows: [string, Row][], extra: [string, Row][] = []) {
  const records = new Map(rows.map(([id, row]) => [`nanikaGachaReceipts/${id}`, row]));
  for (const [path, row] of extra) records.set(path, row);
  const reads: { filters: [string, string, unknown][]; maximum: number; orders: [string, string][]; fields: string[] }[] = [];
  const joins: string[][] = [];
  const snapshot = (path: string, fields?: string[]) => ({
    id: path.split("/").at(-1)!, exists: records.has(path),
    get: (key: string) => !fields || fields.includes(key) ? records.get(path)?.[key] : undefined,
  });
  class Query {
    constructor(readonly filters: [string, string, unknown][] = [], readonly orders: [string, string][] = [],
      readonly maximum = 0, readonly after?: [Timestamp, string], readonly fields: string[] = []) {}
    where(field: string, op: string, value: unknown) { return new Query([...this.filters, [field, op, value]], this.orders, this.maximum, this.after, this.fields); }
    orderBy(field: unknown, direction: string) { return new Query(this.filters, [...this.orders, [typeof field === "string" ? field : "__name__", direction]], this.maximum, this.after, this.fields); }
    startAfter(time: Timestamp, id: string) { return new Query(this.filters, this.orders, this.maximum, [time, id], this.fields); }
    select(...fields: string[]) { return new Query(this.filters, this.orders, this.maximum, this.after, fields); }
    limit(maximum: number) { return new Query(this.filters, this.orders, maximum, this.after, this.fields); }
    async get() {
      reads.push({ filters: this.filters, maximum: this.maximum, orders: this.orders, fields: this.fields });
      const selected = [...records.entries()].filter(([path, row]) => path.startsWith("nanikaGachaReceipts/") && this.filters.every(([key, op, val]) => {
        const a = scalar(row[key]) as number, b = scalar(val) as number;
        return op === "==" ? a === b : op === ">=" ? a >= b : op === "<=" ? a <= b : false;
      })).sort(([a, rowA], [b, rowB]) => (scalar(rowB.acceptedAt) as number) - (scalar(rowA.acceptedAt) as number) || b.localeCompare(a))
        .filter(([path, row]) => !this.after || (scalar(row.acceptedAt) as number) < this.after[0].toMillis() ||
          (scalar(row.acceptedAt) === this.after[0].toMillis() && path.split("/").at(-1)! < this.after[1]))
        .slice(0, this.maximum);
      return { docs: selected.map(([path]) => snapshot(path, this.fields)), size: selected.length };
    }
  }
  const db = {
    collection(name: string) { assert.equal(name, "nanikaGachaReceipts"); return new Query(); },
    doc(path: string) { return { path }; },
    async getAll(...args: ({ path: string } | { fieldMask: string[] })[]) {
      const refs = args.slice(0, -1) as { path: string }[];
      const options = args.at(-1) as { fieldMask: string[] };
      assert.ok(refs.length <= 20); assert.ok(options.fieldMask.length);
      joins.push(refs.map(ref => ref.path));
      return refs.map(ref => snapshot(ref.path, options.fieldMask));
    },
  } as unknown as Firestore;
  return { db, reads, joins, records };
}

test("one month uses Japan time and clamps month-end dates, including leap years", () => {
  for (const [now, expected] of [
    ["2026-12-27T12:00:00+09:00", "2026-11-27T12:00:00+09:00"],
    ["2026-03-31T00:15:00+09:00", "2026-02-28T00:15:00+09:00"],
    ["2024-03-31T23:59:00+09:00", "2024-02-29T23:59:00+09:00"],
    ["2026-01-31T00:00:00+09:00", "2025-12-31T00:00:00+09:00"],
  ]) assert.equal(nanikaWinningSince(Date.parse(now)), Date.parse(expected));
});

test("rejects invalid, cross-category, future and obsolete cursors before querying", () => {
  assert.deepEqual(parseNanikaWinningQuery(new URLSearchParams("tier=universe"), NOW), { tier: "universe" });
  const token = (patch: Row = {}) => Buffer.from(JSON.stringify({ version: 1, tier: "psa", asOf: NOW, lastAt: NOW - 1, lastId: "receipt", ...patch })).toString("base64url");
  for (const query of ["", "tier=bad", "tier=psa&cursor=", "tier=psa&cursor=../bad", "tier=psa&limit=1000",
    `tier=star&cursor=${token()}`, `tier=psa&cursor=${token({ asOf: NOW + 1 })}`,
    `tier=psa&cursor=${token({ lastAt: NOW + 1 })}`, `tier=psa&cursor=${token({ lastId: "../private" })}`,
    `tier=psa&cursor=${token({ asOf: NOW - 90 * 86400000 })}`]) {
    assert.throws(() => parseNanikaWinningQuery(new URLSearchParams(query), NOW), error => error instanceof NanikaWinningRequestError);
  }
});

test("filters on the server by tier and month, with a 21-record bounded query and projected fields", async () => {
  const since = nanikaWinningSince(NOW);
  const rows: [string, Row][] = Array.from({ length: 47 }, (_, i) => [`r${String(i).padStart(2, "0")}`, receipt({ acceptedAt: Timestamp.fromMillis(NOW - i) })]);
  rows.push(["old", receipt({ acceptedAt: Timestamp.fromMillis(since - 1) })], ["future", receipt({ acceptedAt: Timestamp.fromMillis(NOW + 1) })], ["other", receipt({ tier: "star" })]);
  const f = fixture(rows, [["users/alice", { displayName: "アリス", name: "非公開氏名", email: "private" }]]);
  const page = await listNanikaWinningHistory(f.db, { tier: "psa" }, NOW);
  assert.equal(page.items.length, 20); assert.ok(page.nextCursor);
  assert.equal(page.since, since); assert.equal(page.asOf, NOW);
  assert.equal(f.reads.length, 1); assert.equal(f.reads[0].maximum, 21);
  assert.deepEqual(f.reads[0].filters.map(([key, op, val]) => [key, op, scalar(val)]), [["tier", "==", "psa"], ["acceptedAt", ">=", since], ["acceptedAt", "<=", NOW]]);
  assert.deepEqual(f.reads[0].orders, [["acceptedAt", "desc"], ["__name__", "desc"]]);
  assert.equal(f.reads[0].fields.includes("consent"), false);
  assert.deepEqual(f.joins, [["users/alice"]]);
  assert.equal(page.items[0].nickname, "アリス");
  assert.equal(JSON.stringify(page).includes("private"), false);
});

test("paginates tied timestamps without loss or duplication, even when the cursor receipt is deleted", async () => {
  const f = fixture(Array.from({ length: 47 }, (_, i) => [`r${String(i).padStart(2, "0")}`, receipt()]));
  const all: string[] = []; let cursor: string | null = null; let pages = 0;
  do {
    const query = parseNanikaWinningQuery(new URLSearchParams({ tier: "psa", ...(cursor ? { cursor } : {}) }), NOW);
    const page = await listNanikaWinningHistory(f.db, query, NOW);
    all.push(...page.items.map(item => item.id)); cursor = page.nextCursor; pages++;
    f.records.delete(`nanikaGachaReceipts/${page.items.at(-1)?.id}`);
    f.records.set("nanikaGachaReceipts/new-arrival", receipt({ acceptedAt: Timestamp.fromMillis(NOW + 1) }));
  } while (cursor);
  assert.equal(pages, 3); assert.equal(all.length, 47); assert.equal(new Set(all).size, 47);
  assert.equal(all.includes("new-arrival"), false);
});

test("shows all users and archived rounds with pending, shipped, cancelled and automatic-point states", async () => {
  const rows: [string, Row][] = [
    ["pending", receipt({ uid: "missing" })], ["expired", receipt({ deadline: Timestamp.fromMillis(NOW - 1) })],
    ["shipping", receipt({ choice: "shipping", archived: true, roundId: "old-round" })],
    ["shipped", receipt({ choice: "shipping", uid: "bob" })],
    ["points", receipt({ choice: "points", automatic: true })],
    ["cancelled", receipt({ choice: "shipping", shippingCancelled: true, cancellationPoints: 71 })],
    ["cancelled-right", receipt({ choice: "shipping", shippingCancelled: true, cancellationPoints: 0, cancellationRightTier: "star" })],
  ];
  const f = fixture(rows, [["users/alice", { displayName: "アリス" }], ["users/bob", { displayName: "ボブ", email: "private" }],
    ["shippingDone/shipped", { shipped: true, status: "done", userEmail: "private", address: "private" }]]);
  const page = await listNanikaWinningHistory(f.db, { tier: "psa" }, NOW);
  const byId = new Map(page.items.map(item => [item.id, item]));
  assert.equal(byId.get("pending")?.status, "pending"); assert.equal(byId.get("pending")?.nickname, "ニックネーム未登録");
  assert.equal(byId.get("expired")?.expired, true);
  assert.equal(byId.get("shipping")?.status, "shipping_requested");
  assert.equal(byId.get("shipped")?.status, "shipped"); assert.equal(byId.get("shipped")?.nickname, "ボブ");
  assert.equal(byId.get("points")?.points, 30); assert.equal(byId.get("points")?.automatic, true);
  assert.equal(byId.get("cancelled")?.status, "shipping_cancelled"); assert.equal(byId.get("cancelled")?.points, 71);
  assert.equal(byId.get("cancelled-right")?.status, "shipping_cancelled_right");
  assert.equal(byId.get("cancelled-right")?.points, null);
  assert.deepEqual(f.joins[1].sort(), ["shippingDone/shipped", "shippingDone/shipping"]);
  for (const item of page.items) assert.deepEqual(Object.keys(item).sort(), ["acceptedAt", "automatic", "expired", "id", "image", "name", "nickname", "points", "status"]);
  assert.equal(JSON.stringify(page).includes("private"), false);
});

test("includes the exact month boundary, excludes older records and does no joins for an empty page", async () => {
  const since = nanikaWinningSince(NOW);
  const f = fixture([["boundary", receipt({ acceptedAt: Timestamp.fromMillis(since) })], ["old", receipt({ acceptedAt: Timestamp.fromMillis(since - 1) })]]);
  assert.deepEqual((await listNanikaWinningHistory(f.db, { tier: "psa" }, NOW)).items.map(item => item.id), ["boundary"]);
  const empty = fixture([]);
  const page = await listNanikaWinningHistory(empty.db, { tier: "present" }, NOW);
  assert.deepEqual(page.items, []); assert.equal(page.nextCursor, null); assert.deepEqual(empty.joins, []);
});


test("uses the exact winning image and certificate grade without scanning or adding joins", async () => {
  const f = fixture([["graded", receipt({ imageId: "psa-cert-157435306", name: "ルカリオ" })],
    ["missing-image", receipt({ imageId: "../private", name: "旧景品" })]]);
  const page = await listNanikaWinningHistory(f.db, { tier: "psa" }, NOW);
  const graded = page.items.find(item => item.id === "graded");
  assert.equal(graded?.image, "/api/nanika-gacha/images/psa-cert-157435306");
  assert.equal(graded?.name, "ルカリオ（PSA6）");
  assert.equal(page.items.find(item => item.id === "missing-image")?.image, null);
  assert.deepEqual(f.joins, [["users/alice"]]);
  assert.equal(f.reads[0].fields.includes("imageId"), true);
});
test("resolves PSA shipping details by the certificate ID or legacy image path without guessing grades", () => {
  assert.deepEqual(nanikaPsaDetails("psa-cert-157435306"), { cert: "157435306", grade: "6" });
  assert.deepEqual(nanikaPsaDetails(undefined, "/api/nanika-gacha/images/psa-cert-154679093"),
    { cert: "154679093", grade: "9" });
  assert.deepEqual(nanikaPsaDetails("psa-cert-000000000"), { cert: "000000000", grade: null });
  assert.equal(nanikaPsaDetails("present-fixture"), null);
  assert.equal(nanikaPsaDetails(undefined, "/unrelated/psa-cert-157435306"), null);
});

test("does not duplicate grades or assign grades to ungraded presents", async () => {
  const { nanikaWinningPrize } = await import("./nanikaWinningPrize");
  assert.equal(nanikaWinningPrize("PSA9 カード", "psa-cert-154679093", "psa").name, "PSA9 カード");
  assert.equal(nanikaWinningPrize("カード（ＰＳＡ９）", "psa-cert-154679093", "psa").name, "カード（ＰＳＡ９）");
  assert.equal(nanikaWinningPrize("カード", "psa-cert-154679093", "psa").name, "カード（PSA9）");
  assert.equal(nanikaWinningPrize("ぬいぐるみ", "plush", "present").name, "ぬいぐるみ");
  assert.equal(nanikaWinningPrize("未照合", "psa-cert-000000000", "satellite").name, "未照合（PSAグレード未確認）");
  assert.equal(nanikaWinningPrize("PSA MAGAZINE CARD", "psa-cert-157435306", "psa").name, "PSA MAGAZINE CARD（PSA6）");
});
