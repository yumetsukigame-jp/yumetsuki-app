import assert from "node:assert/strict";
import { test } from "node:test";
import { gachaCopyValues } from "./gachaCopy";

test("copies editable count settings, not codes, usage or results", () => {
  const source = {
    id: "original", code: "OLD", title: "景品ガチャ", description: "説明",
    mode: "count", resetType: "daily", totalCount: 100,
    point: { cost: 30, maxPerUser: 5 }, thumbnail: "/original.webp",
    publicFlags: ["limited", "featured"], xAccountList: ["@first", "@second"],
    expiresAt: { toDate: () => new Date("2026-12-31T15:30:00Z") },
    createdAt: new Date(), usedCount: 60, results: ["old result"],
    frames: [
      { label: "A", maxCount: 10, usedCount: 8, rewardMin: 100, rewardMax: 200, animationLevel: "atari", shippingEnabled: false, nanikaTier: "psa" },
      { label: "B", maxCount: 90, usedCount: 52, rewardMin: 1, rewardMax: 2, shippingEnabled: true },
    ],
  };
  const copy = gachaCopyValues(source);
  assert.deepEqual(copy, {
    title: source.title, description: source.description, mode: "count", resetType: "daily",
    totalCount: 100, cost: 30, maxPerUser: 5, thumbnail: source.thumbnail,
    publicFlags: ["limited", "featured"], xAccountText: "@first\n@second", expiresAt: "2027-01-01T00:30",
    frames: [
      { label: "A", maxCount: 10, probability: "", rewardMin: 100, rewardMax: 200, animationLevel: "atari", shippingEnabled: false, nanikaTier: "psa" },
      { label: "B", maxCount: 90, probability: "", rewardMin: 1, rewardMax: 2, animationLevel: undefined, shippingEnabled: true, nanikaTier: null },
    ],
  });
  copy.frames[0].maxCount = 2;
  copy.publicFlags.push("public");
  assert.equal(source.frames[0].maxCount, 10);
  assert.deepEqual(source.publicFlags, ["limited", "featured"]);
});

test("converts stored fractional probabilities to percentages without floating point artifacts", () => {
  const copy = gachaCopyValues({
    mode: "probability", resetType: "x_account", publicFlags: ["limited"],
    frames: [
      { label: "当たり", probability: 0.07, rewardMin: 0, rewardMax: 0, nanikaTier: "present" },
      { label: "その他", probability: 0.93 },
    ],
  });
  assert.equal(copy.mode, "prob");
  assert.deepEqual(copy.frames.map(frame => frame.probability), [7, 93]);
  assert.equal(copy.frames[0].nanikaTier, "present");
  assert.deepEqual(copy.publicFlags, ["limited", "x_account_match"]);
  assert.equal(copy.expiresAt, "");
});
