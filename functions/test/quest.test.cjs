/* eslint-disable @typescript-eslint/no-require-imports -- Tests the compiled, pure Quest engine. */
const { test } = require("node:test");
const assert = require("node:assert/strict");
const { createHash } = require("node:crypto");
const { rules } = require("./quest-fixtures.cjs");
const { QUEST_BOARD, QUEST_TILES, initialQuestState, advanceQuest, questResult, updateQuestScore,
  releasedQuestDice, questReleaseKeys, questNextDiceRelease, questPercent, questGoalDistance } = require("../lib/quest/engine");
const { simulateQuest, forecastQuest } = require("../lib/quest/simulation");
const { validateQuestDraft } = require("../lib/quest/config");
const { QUEST_LEVEL_LIMIT, questLevelLimit } = require("../lib/quest/level");
const state = (overrides = {}) => ({ ...initialQuestState(), ...overrides });
const roll = (s, die) => advanceQuest(s, "roll", rules, die);

test("bonus allowance validates variable base and extra limits without changing legacy rules", () => {
  const { questTurnLimit } = require("../lib/quest/dice");
  const draft = { title: "Bonus", description: "", thumbnail: "/quest/image.jpg", startsAt: 1, endsAt: 1000,
    publicFlags: ["public"], xAccountList: [], accessCode: "", rules: { ...rules, maxTurns: 7,
      rescue: { ...rules.rescue, fromTurn: 1, simulationTurn: 1 } } };
  assert.equal(questTurnLimit(validateQuestDraft(draft).rules), 7);
  assert.equal(validateQuestDraft(draft).rules.extraTurns, undefined);
  for (const extraTurns of [0, 5, 99]) {
    const configured = validateQuestDraft({ ...draft, rules: { ...draft.rules, extraTurns } }).rules;
    assert.equal(questTurnLimit(configured), 7 + extraTurns);
  }
  for (const extraTurns of [-1, 100, 0.5, "5", null]) {
    assert.throws(() => validateQuestDraft({ ...draft, rules: { ...draft.rules, extraTurns } }));
  }
});
test("engine supports 16/14 and variable bonus caps but does not extend the finish tile or rescue uses", () => {
  for (const [maxTurns, extraTurns] of [[14, 2], [7, 5], [99, 99]]) {
    const configured = { ...rules, maxTurns, extraTurns };
    const last = advanceQuest(state({ used: maxTurns + extraTurns - 1 }), "roll", configured, 1);
    assert.equal(last.used, maxTurns + extraTurns);
    assert.throws(() => advanceQuest(last, "roll", configured, 1));
    assert.throws(() => advanceQuest(state({ tileId: "s4-08" }), "roll", configured, 1));
    const rescued = advanceQuest(state({ used: maxTurns + extraTurns, rescueCredits: 1, score: 0 }),
      "rescue", configured);
    assert.equal(rescued.used, maxTurns + extraTurns);
    assert.equal(rescued.rescueCredits, 0);
  }
  assert.throws(() => advanceQuest(state({ used: 14 }), "roll", rules, 1));
});
test("optional bonus allowance never increases normal automatic releases or baseline simulation", () => {
  for (const distribution of [
    { mode: "daily", releaseAt: [], dailyStartHourJst: 6 },
    { mode: "schedule", releaseAt: [1, 2, 3, 4, 5, 6, 7], dailyStartHourJst: 6 },
    { mode: "interval", releaseAt: [], dailyStartHourJst: 6, intervalHours: 1, intervalCount: 3 },
  ]) {
    const configured = { ...rules, maxTurns: 7, extraTurns: 5, distribution };
    assert.equal(releasedQuestDice(configured, 1, 100 * 86400000, 99 * 86400000), 7);
    assert.equal(questReleaseKeys(configured, 1, 100 * 86400000, 99 * 86400000).length, 7);
    assert.equal(questNextDiceRelease(configured, 1, 100 * 86400000, 99 * 86400000), null);
  }
  assert.deepEqual(simulateQuest({ ...rules, extraTurns: 5 }, 100), simulateQuest(rules, 100));
  assert.notDeepEqual(forecastQuest(state(), { ...rules, extraTurns: 5 }, 19), forecastQuest(state(), rules, 14));
  assert.deepEqual(forecastQuest(state(), { ...rules, extraTurns: 5 }, 200),
    forecastQuest(state(), { ...rules, extraTurns: 5 }, 19));
});

test("present ranking simulations count eligibility without claiming a fixed quota or legacy reservation", () => {
  const ranked = simulateQuest({ ...rules, psaLimit: 2, psaRanking: true,
    presentReward: { winnerCount: 2, selection: "fragment_rank", benefit: { kind: "shipping", name: "Fixture" } } }, 200);
  assert.ok(Object.values(ranked.presentEligible).reduce((a, b) => a + b, 0) > 2);
  assert.equal(ranked.presentEligible.top, 0);
  assert.equal(ranked.psaTickets, undefined);
});

test("the complete authoritative 76-tile board is preserved, connected and versioned", () => {
  const original = require("node:fs").readFileSync(require.resolve("../src/quest/board-v2.json"));
  assert.equal(createHash("sha256").update(original).digest("hex"), "38a97ea2234df489a407637f358db616cd7222a9e6bc87a6327c7d26a4182c13");
  assert.equal(QUEST_BOARD.version, "quest-board-v2");
  assert.equal(QUEST_TILES.size, 76);
  const visited = new Set(), todo = ["s1-00"];
  while (todo.length) {
    const id = todo.pop();
    if (visited.has(id)) continue;
    visited.add(id);
    const tile = QUEST_TILES.get(id);
    assert.ok(tile, id);
    todo.push(...tile.next, ...(tile.exitTo ? [tile.exitTo] : []));
  }
  assert.equal(visited.size, 76);
});
test("level growth caps without losing star points, existing levels or published goals", () => {
  const target = (QUEST_LEVEL_LIMIT - 1) * rules.levelPoints;
  for (const [points, level] of [[target - 1, QUEST_LEVEL_LIMIT - 1], [target, QUEST_LEVEL_LIMIT], [target + 100, QUEST_LEVEL_LIMIT]]) {
    const player = state({ starPoints: points });
    updateQuestScore(player, rules);
    assert.equal(player.level, level);
    assert.equal(player.starPoints, points);
    assert.equal(player.score, (level - 1) * rules.levelScore);
  }
  const capped = state({ starPoints: target + 100, level: QUEST_LEVEL_LIMIT });
  const next = roll(capped, 6);
  assert.equal(next.level, QUEST_LEVEL_LIMIT);
  assert.equal(next.starPoints, capped.starPoints + 6);
  assert.equal(forecastQuest(capped, rules, 1).high, 6 + (QUEST_LEVEL_LIMIT - 1) * rules.levelScore);
  const legacy = state({ starPoints: 300, level: 20 });
  updateQuestScore(legacy, rules);
  assert.equal(legacy.level, 20);
  assert.equal(questLevelLimit(rules, legacy.level), 20);
  const oldRules = { ...rules, topMinLevel: 20 };
  const oldGoal = state({ starPoints: 228, tileId: "s4-03" });
  updateQuestScore(oldGoal, oldRules);
  assert.equal(questResult(oldGoal, oldRules).group, "top");
});
test("gates stop unused movement, including turn 14, without free movement XP", () => {
  for (const [from, to, stage] of [["s1-15", "s2-00", 2], ["s2-20", "s3-00", 3], ["s3-20", "s4-00", 4]]) {
    const next = roll(state({ tileId: from, used: 13 }), 6);
    assert.equal(next.tileId, to);
    assert.equal(next.used, 14);
    assert.equal(next.starPoints, 1);
    assert.ok(next.reachedStages.includes(stage));
    assert.throws(() => roll(next, 1));
  }
});
test("forks persist remaining steps, including zero, and resume the original turn once", () => {
  const fork = roll(state({ tileId: "s3-03", used: 7 }), 5);
  assert.deepEqual(fork.pending, { kind: "branch", steps: 3 });
  assert.equal(fork.used, 8);
  assert.equal(fork.starPoints, 2);
  const restored = JSON.parse(JSON.stringify(fork));
  const bridge = advanceQuest(restored, "bridge", rules);
  assert.equal(bridge.tileId, "s3-08");
  assert.equal(bridge.used, 8);
  assert.equal(bridge.starPoints, 5);
  const flower = advanceQuest(restored, "flower", rules);
  assert.equal(flower.tileId, "s3-loop-03");
  assert.equal(flower.starPoints, 33);
  const exact = roll(state({ tileId: "s3-04" }), 1);
  const chosen = advanceQuest(exact, "bridge", rules);
  assert.equal(chosen.tileId, "s3-05");
  assert.equal(chosen.used, 1);
  assert.equal(chosen.pending, null);
  assert.equal(roll(chosen, 1).tileId, "s3-06");
  assert.throws(() => advanceQuest(chosen, "flower", rules));
});
test("ring exit exact landing, forced/late rescue and starflower are once-only", () => {
  let s = roll(state({ tileId: "s3-loop-01", used: 8, loopSteps: 1 }), 2);
  assert.equal(s.starPoints, 30);
  s = roll(s, 6);
  assert.equal(s.tileId, "s3-loop-03");
  assert.equal(s.starPoints, 36);
  const exit = roll(state({ tileId: "s3-loop-05", loopSteps: 5 }), 1);
  assert.equal(exit.tileId, "s3-07");
  assert.equal(exit.starPoints, 13);
  const forced = roll(state({ tileId: "s3-loop-05", loopSteps: 11 }), 6);
  assert.equal(forced.tileId, "s3-07");
  assert.equal(forced.starPoints, 13);
  const late = roll(state({ tileId: "s3-loop-05", used: 11, loopSteps: 5 }), 2);
  assert.equal(late.tileId, "s3-07");
  assert.equal(late.starPoints, 14);
});
test("return magic changes current progress, preserves XP, and fires once", () => {
  const returned = roll(state({ tileId: "s3-11", starPoints: 50 }), 1);
  assert.equal(returned.tileId, "s3-09");
  assert.equal(returned.starPoints, 51);
  assert.equal(returned.score, 54);
  const again = roll(returned, 3);
  assert.equal(again.tileId, "s3-12");
  assert.equal(again.starPoints, 54);
});
test("five original low dice offer an optional persistent shortcut, never a sixth roll", () => {
  let s = state();
  for (const face of [1, 2, 1, 2, 1]) s = roll(s, face);
  assert.equal(s.shortcut, "offered");
  assert.deepEqual(s.pending, { kind: "shortcut", steps: 0 });
  assert.throws(() => roll(s, 1));
  const used = advanceQuest(JSON.parse(JSON.stringify(s)), "shortcut-use", rules);
  assert.equal(used.tileId, "s3-00");
  assert.equal(used.used, 5);
  assert.equal(used.starPoints, s.starPoints);
  assert.ok(!used.souvenirs.includes("stage-2"));
  const skipped = advanceQuest(s, "shortcut-skip", rules);
  assert.equal(skipped.tileId, s.tileId);
  assert.equal(skipped.shortcut, "declined");
  let missed = state();
  for (const face of [1, 2, 3, 1, 1]) missed = roll(missed, face);
  assert.equal(missed.pending, null);
  assert.equal(missed.shortcut, "missed");
});
test("unrounded boundaries decide groups; rescue never increases score or yields upper", () => {
  const lower = state({ tileId: "s3-09", used: 14, rescueCredits: 1, starPoints: 24 });
  updateQuestScore(lower, rules);
  assert.equal(lower.score, 50);
  const rescued = advanceQuest(lower, "rescue", rules);
  assert.equal(questResult(rescued, rules).group, "middle");
  assert.equal(questResult(rescued, rules).naturalGroup, "lower");
  assert.equal(rescued.score, 50);
  assert.equal(rescued.tileId, lower.tileId);
  assert.throws(() => advanceQuest(rescued, "rescue", rules));
  assert.equal(questResult(state({ score: 52 }), rules).group, "middle");
  assert.equal(questResult(state({ score: 64 }), rules).group, "upper");
  assert.equal(questResult(state({ tileId: "s4-03", level: 6 }), rules).group, "top");
  assert.equal(questPercent(51, { ...rules, percentMax: 52, percentDecimals: 0 }), 98);
});
test("JST daily releases carry over with unique date keys, schedule dates are end-exclusive", () => {
  const startsAt = Date.parse("2026-11-23T12:00:00+09:00"), endsAt = startsAt + 30 * 86400000;
  const daily = { ...rules, distribution: { ...rules.distribution, mode: "daily" } };
  assert.equal(releasedQuestDice(daily, startsAt, endsAt, startsAt - 1), 0);
  assert.equal(releasedQuestDice(daily, startsAt, endsAt, Date.parse("2026-11-24T05:59:59+09:00")), 1);
  assert.equal(releasedQuestDice(daily, startsAt, endsAt, Date.parse("2026-11-24T06:00:00+09:00")), 2);
  assert.equal(new Set(questReleaseKeys(daily, startsAt, endsAt, endsAt)).size, 14);
  const schedule = { ...rules, distribution: { ...rules.distribution, mode: "schedule", releaseAt: [startsAt, startsAt, endsAt] } };
  assert.equal(releasedQuestDice(schedule, startsAt, endsAt, endsAt), 2);
});
test("interval releases start with a batch, carry over, stop at the cap and exclude the end", () => {
  const startsAt = Date.parse("2026-11-28T12:00:00+09:00"), hour = 3600000;
  const interval = { ...rules, distribution: { ...rules.distribution, mode: "interval", intervalHours: 2, intervalCount: 3 } };
  const endsAt = startsAt + 10 * hour;
  for (const [offset, count] of [[-1, 0], [0, 3], [2 * hour - 1, 3], [2 * hour, 6], [8 * hour, 14], [20 * hour, 14]]) {
    assert.equal(releasedQuestDice(interval, startsAt, endsAt, startsAt + offset), count);
  }
  const keys = questReleaseKeys(interval, startsAt, endsAt, endsAt);
  assert.equal(new Set(keys).size, 14);
  assert.deepEqual(keys.slice(0, 4), ["interval-0-0", "interval-0-1", "interval-0-2", "interval-1-0"]);
  assert.equal(keys.at(-1), "interval-4-1");
  assert.equal(releasedQuestDice(interval, startsAt, startsAt + 2 * hour, startsAt + 3 * hour), 3);
  assert.equal(releasedQuestDice({ ...interval, maxTurns: 1 }, startsAt, endsAt, endsAt), 1);
  assert.equal(releasedQuestDice({ ...interval, maxTurns: 99 }, startsAt, startsAt + 100 * hour, startsAt + 100 * hour), 99);
});
test("next release dates match daily, scheduled and interval allocation with no dates after completion", () => {
  const start = Date.parse("2026-11-28T12:00:00+09:00"), hour = 3600000, end = start + 30 * 24 * hour;
  const interval = { ...rules, maxTurns: 5, distribution: { ...rules.distribution, mode: "interval", intervalHours: 2, intervalCount: 3 } };
  assert.deepEqual(questNextDiceRelease(interval, start, end, start - 1), { at: start, count: 3 });
  assert.deepEqual(questNextDiceRelease(interval, start, end, start), { at: start + 2 * hour, count: 2 });
  assert.equal(questNextDiceRelease(interval, start, end, start + 2 * hour), null);
  assert.equal(questNextDiceRelease(interval, start, start + 2 * hour, start), null);
  const daily = { ...rules, distribution: { ...rules.distribution, mode: "daily", dailyStartHourJst: 6 } };
  assert.deepEqual(questNextDiceRelease(daily, start, end, start - 1), { at: start, count: 1 });
  const nextDay = Date.parse("2026-11-29T06:00:00+09:00");
  assert.deepEqual(questNextDiceRelease(daily, start, end, start), { at: nextDay, count: 1 });
  assert.deepEqual(questNextDiceRelease(daily, start, end, nextDay), { at: nextDay + 24 * hour, count: 1 });
  const scheduled = { ...rules, distribution: { ...rules.distribution, mode: "schedule", releaseAt: [start, start + hour, start + hour, end] } };
  assert.deepEqual(questNextDiceRelease(scheduled, start, end, start), { at: start + hour, count: 2 });
  assert.equal(questNextDiceRelease(scheduled, start, end, start + hour), null);
  assert.equal(questNextDiceRelease(daily, start, end, end), null);
  assert.equal(questNextDiceRelease(rules, start, end, start), null);
});
test("invalid draft configuration and sample omissions cannot become a live run", () => {
  assert.throws(() => validateQuestDraft({}));
  const draft = { title: "Test", description: "", thumbnail: "/quest/menu-thumbnail-v2.jpg",
    startsAt: 1000, endsAt: 2000, publicFlags: ["public"], xAccountList: [], accessCode: "", rules };
  assert.equal(validateQuestDraft(draft).rules.maxTurns, 14);
  assert.equal(validateQuestDraft({ ...draft, rules: { ...rules, topMinLevel: QUEST_LEVEL_LIMIT } }).rules.topMinLevel, QUEST_LEVEL_LIMIT);
  assert.throws(() => validateQuestDraft({ ...draft, rules: { ...rules, topMinLevel: QUEST_LEVEL_LIMIT + 1 } }));
  assert.equal(validateQuestDraft(draft).rules.psaLimit, 0);
  assert.equal(validateQuestDraft({ ...draft, rules: { ...rules, psaLimit: 2 } }).rules.psaLimit, 2);
  assert.equal(validateQuestDraft(draft).rules.psaRanking, false);
  assert.equal(validateQuestDraft(draft).rules.upperSeats, 0);
  assert.equal(validateQuestDraft(draft).rules.lowerSeats, 0);
  const ranked = validateQuestDraft({ ...draft, rules: { ...rules, psaRanking: true, upperSeats: 3, lowerSeats: 4 } });
  assert.equal(ranked.rules.psaRanking, true);
  assert.equal(ranked.rules.upperSeats, 3);
  assert.equal(ranked.rules.lowerSeats, 4);
  for (const changes of [{ psaRanking: "true" }, { upperSeats: -1 }, { lowerSeats: 0.5 }, { upperSeats: 100001 }]) {
    assert.throws(() => validateQuestDraft({ ...draft, rules: { ...rules, ...changes } }));
  }
  const interval = { ...rules.distribution, mode: "interval", intervalHours: 3, intervalCount: 4 };
  assert.deepEqual(validateQuestDraft({ ...draft, rules: { ...rules, distribution: interval } }).rules.distribution, interval);
  for (const changes of [{ intervalHours: 0 }, { intervalHours: 0.5 }, { intervalHours: 8785 },
    { intervalCount: 0 }, { intervalCount: 100 }, { intervalCount: undefined }, { intervalHours: undefined }]) {
    assert.throws(() => validateQuestDraft({ ...draft, rules: { ...rules, distribution: { ...interval, ...changes } } }));
  }
  assert.throws(() => validateQuestDraft({ ...draft, rules: { ...rules, distribution: { ...interval, mode: "admin" } } }));
  assert.throws(() => validateQuestDraft({ ...draft, rules: { ...rules, distribution: { ...interval, releaseAt: [1000] } } }));
  for (const psaLimit of [-1, 0.5, 100001]) {
    assert.throws(() => validateQuestDraft({ ...draft, rules: { ...rules, psaLimit } }));
  }
  assert.equal(validateQuestDraft({ ...draft, rules: { ...rules, maxTurns: 99 } }).rules.maxTurns, 99);
  assert.throws(() => validateQuestDraft({ ...draft, rules: { ...rules, maxTurns: 100 } }));
  assert.throws(() => validateQuestDraft({ ...draft, publicFlags: ["limited"], accessCode: "short" }));
  assert.throws(() => validateQuestDraft({ ...draft, rules: { ...rules, middleMin: 64 } }));
});
test("14-turn simulation and forecasts are deterministic, complete and bounded", () => {
  const report = simulateQuest(rules, 2000);
  assert.deepEqual(report, simulateQuest(rules, 2000));
  assert.equal(Object.values(report.groups).reduce((a, b) => a + b), 2000);
  assert.ok(report.rescued > 0);
  assert.ok(report.stage3 > report.stage4);
  const forecast = forecastQuest(state(), rules, 0);
  assert.deepEqual([forecast.low, forecast.median, forecast.high], [0, 0, 0]);
});

test("v3 flower has one immediate warp among seven landings and records its reward", () => {
  const v3 = { ...rules, boardVersion: "quest-board-v3" };
  const fork = state({ tileId: "s3-05", used: 8, pending: { kind: "branch", steps: 3 } });
  for (let face = 1; face <= 7; face++) {
    const next = advanceQuest(fork, "flower", v3, undefined, face);
    assert.equal(next.used, 8);
    assert.equal(next.tileId, face === 7 ? "s3-20" : `s3-loop-0${face - 1}`);
    assert.ok(next.visitedPaths.length >= 1);
    if (face === 7) {
      assert.deepEqual(next.lastTrace.steps.at(-1), { from: "s3-loop-06", to: "s3-20", kind: "warp" });
      assert.equal(next.lastTrace.rewards[0].label, "花壇出口");
    }
  }
});

test("movement records each walked tile, the stage boundary, and earned points", () => {
  const result = roll(state({ tileId: "s1-14" }), 6);
  assert.deepEqual(result.lastTrace.steps.map(step => [step.to, step.kind]),
    [["s1-15", "walk"], ["s1-16", "walk"], ["s2-00", "stage"]]);
  assert.equal(result.lastTrace.rewards.reduce((sum, reward) => sum + reward.points, 0), result.starPoints);
  assert.equal(result.visitedPaths.length, 3);
});

test("v3 ring uses the seventh exit and its own forced limit without changing v2", () => {
  const v3 = { ...rules, boardVersion: "quest-board-v3" };
  const from = state({ tileId: "s3-loop-05", used: 8, loopSteps: 3 });
  assert.equal(advanceQuest(from, "roll", v3, 1).tileId, "s3-20");
  assert.equal(roll(from, 1).tileId, "s3-07");
  const forced = advanceQuest(state({ tileId: "s3-loop-00", used: 8, loopSteps: 13 }), "roll", v3, 6);
  assert.equal(forced.tileId, "s3-07");
  assert.equal(forced.starPoints, 13);
});

test("99-turn schedules release all slots and complete simulation", () => {
  const releaseAt = Array.from({ length: 99 }, (_, index) => index + 1);
  const extended = { ...rules, maxTurns: 99, distribution: { ...rules.distribution, mode: "schedule", releaseAt } };
  assert.equal(releasedQuestDice(extended, 1, 120, 100), 99);
  const report = simulateQuest(extended, 100);
  assert.equal(Object.values(report.groups).reduce((sum, count) => sum + count, 0), 100);
});

test("forecast counts all groups and includes an already activated rescue", () => {
  const forecast = forecastQuest(state({ rescueUsed: true }), rules, 0);
  assert.deepEqual(forecast.groups, { lower: 0, middle: forecast.samples, upper: 0, top: 0 });
  const full = forecastQuest(state(), rules, 14);
  assert.equal(Object.values(full.groups).reduce((sum, value) => sum + value, 0), full.samples);
});

test("forecast uses only granted rescue when eligible, without changing actual points or state", () => {
  const initial = state({ used: 14, rescueCredits: 1 });
  const original = structuredClone(initial);
  const forecast = forecastQuest(initial, rules, 14);
  assert.equal(forecast.groups.middle, forecast.samples);
  assert.equal(forecast.median, 0);
  assert.deepEqual(initial, original);
  assert.equal(forecastQuest(state({ used: 14 }), rules, 14).groups.lower, forecast.samples);
  assert.equal(forecastQuest(state({ used: 11, rescueCredits: 1 }), rules, 11).groups.lower, forecast.samples);
  const later = forecastQuest(state({ used: 11, rescueCredits: 1 }), rules, 12);
  assert.equal(later.groups.middle, later.samples);
  const disabled = forecastQuest(initial, { ...rules, rescue: { ...rules.rescue, enabled: false } }, 14);
  assert.equal(disabled.groups.lower, disabled.samples);
});

test("goal distance respects gates, board versions, chosen branches and offered shortcuts", () => {
  const v2 = rules.boardVersion, v3 = "quest-board-v3";
  assert.equal(questGoalDistance(state({ tileId: "s4-08" }), v3), 0);
  assert.equal(questGoalDistance(state({ tileId: "s4-00" }), v3), 8);
  assert.equal(questGoalDistance(state({ tileId: "s3-20" }), v3), 9);
  const fork = state({ tileId: "s3-05", pending: { kind: "branch", steps: 0 } });
  assert.equal(questGoalDistance(fork, v3), 9);
  assert.equal(questGoalDistance(fork, v2), 24);
  assert.equal(questGoalDistance({ ...fork, branch: "bridge", pending: null }, v3), 24);
  assert.equal(questGoalDistance(state({ tileId: "s3-loop-05", branch: "flower" }), v3), 10);
  assert.equal(questGoalDistance(state({ tileId: "s3-loop-05", branch: "flower" }), v2), 23);
  const shortcut = state({ tileId: "s1-07", pending: { kind: "shortcut", steps: 0 } });
  assert.equal(questGoalDistance(shortcut, v3), 14);
  assert.ok(questGoalDistance({ ...shortcut, pending: null }, v3) > 14);
});

test("PSA fragments reserve the fifth item only if a slot remains and never repeat the same tile", () => {
  const { applyQuestPsa, previewQuestRoll } = require("../lib/quest/psa");
  const psaRules = { ...rules, psaLimit: 1 };
  const p = { ...initialQuestState(), psaFragments: 4 };
  const next = advanceQuest(p, "roll", rules, 2);
  assert.equal(applyQuestPsa(p, next, 1).newlyReserved, true);
  assert.equal(applyQuestPsa(p, next, 0).fragments, 4);
  assert.equal(applyQuestPsa({ ...p, psaCollectedTiles: [next.tileId] }, next, 1).collected, false);
  assert.ok(previewQuestRoll(p, psaRules, 2, 1).events.includes("プレゼント枠を確保"));
  assert.ok(!previewQuestRoll(p, psaRules, 2, 0).events.some(line => line.includes("PSA")));
  assert.ok(!previewQuestRoll(p, rules, 2, 1).events.some(line => line.includes("PSA")));
});

test("the tower clears incomplete PSA fragments and revokes reserved tickets", () => {
  const { applyQuestPsa } = require("../lib/quest/psa");
  const p = { ...initialQuestState(), tileId: "s3-20", psaFragments: 3 };
  const next = advanceQuest(p, "roll", rules, 1);
  assert.equal(next.tileId, "s4-00");
  assert.equal(applyQuestPsa(p, next, 1).lost, 3);
  const reserved = applyQuestPsa({ ...p, psaFragments: 0, psaReserved: true }, next, 0);
  assert.equal(reserved.reserved, false);
  assert.equal(reserved.lost, 5);
});

test("PSA roll previews match one-time rewards and tower loss without modifying saved progress", () => {
  const { previewQuestRoll, applyQuestPsa } = require("../lib/quest/psa");
  const psaRules = { ...rules, psaLimit: 2 };
  const p = state({ tileId: "s3-11", effects: [] });
  const before = structuredClone(p);
  const preview = previewQuestRoll(p, psaRules, 1, 2);
  assert.ok(preview.events.includes("戻りの魔法陣"));
  assert.equal(preview.starPoints, advanceQuest(p, "roll", psaRules, 1).starPoints - p.starPoints);
  assert.deepEqual(p, before);
  const tower = state({ tileId: "s3-20", psaReserved: true });
  assert.ok(previewQuestRoll(tower, psaRules, 1, 0).events.includes("プレゼント枠が失効"));
  const returned = state({ reachedStages: [1, 2, 3, 4], psaFragments: 4 });
  const next = advanceQuest(returned, "roll", psaRules, 2);
  assert.equal(applyQuestPsa(returned, next, 2).collected, false);
});

test("the reduced PSA layout keeps existing fragments and reservations from removed tiles", () => {
  const { applyQuestPsa } = require("../lib/quest/psa");
  const existing = state({ psaFragments: 2, psaCollectedTiles: ["s1-03", "s1-06"] });
  const next = advanceQuest(existing, "roll", rules, 3);
  const prize = applyQuestPsa(existing, next, 2);
  assert.equal(prize.collected, false);
  assert.equal(prize.fragments, 2);
  assert.deepEqual(existing.psaCollectedTiles, ["s1-03", "s1-06"]);
  assert.equal(applyQuestPsa({ ...existing, psaReserved: true }, next, 0).reserved, true);
});

test("14-turn PSA collection targets one fifth of lower/middle players without changing grading", () => {
  const liveRules = { ...rules, boardVersion: "quest-board-v3", psaLimit: 2, upperMin: 68, topMinProgress: 66,
    rescue: { ...rules.rescue, enabled: false, simulationRate: 0 } };
  for (const seed of [20261123, 20261128]) {
    const report = simulateQuest(liveRules, 20000, "mixed", true, seed);
    const rate = (report.psaTickets.lower + report.psaTickets.middle) / (report.groups.lower + report.groups.middle);
    assert.ok(rate > 0.18 && rate < 0.22, `PSA rate ${rate} for seed ${seed}`);
    assert.equal(report.psaTickets.top, 0);
    for (const group of ["top", "upper", "middle", "lower"]) assert.ok(report.psaTickets[group] <= report.groups[group]);
  }
  const tracked = simulateQuest(liveRules, 2000);
  const plain = simulateQuest({ ...liveRules, psaLimit: 0 }, 2000);
  delete tracked.psaTickets;
  assert.deepEqual(tracked, plain);
});

test("work calendar shows and uses the same Tuesday steps, leaving the raw die intact", () => {
  const { previewQuestRoll } = require("../lib/quest/psa");
  const calendar = { ...rules, workCalendar: true };
  const start = state({ used: 1, tileId: "s1-01" });
  const next = advanceQuest(start, "roll", calendar, 5);
  assert.equal(next.tileId, "s1-04");
  assert.equal(next.lastDie, 5);
  assert.equal(previewQuestRoll(start, calendar, 5, 0).steps, 3);
  assert.equal(previewQuestRoll(start, calendar, 1, 0).steps, 1);
  assert.equal(previewQuestRoll({ ...start, used: 8 }, calendar, 5, 0).steps, 5);
  assert.equal(previewQuestRoll(start, rules, 5, 0).steps, 5);
});

test("Thursday and Saturday rewards carry their exact playback step", () => {
  const calendar = { ...rules, workCalendar: true };
  const start = state({ used: 3, tileId: "s1-06" });
  const thursday = advanceQuest(start, "roll", calendar, 1);
  assert.ok(thursday.lastTrace.rewards.some(r => r.label === "木曜の週報手当" && r.stepIndex === 0));
  const saturday = advanceQuest(state({ used: 5, tileId: "s1-01" }), "roll", calendar, 2);
  assert.deepEqual(saturday.lastTrace.rewards.filter(r => r.label === "休日出勤手当").map(r => r.stepIndex), [0, 1]);
  const sunday = advanceQuest(state({ used: 6, tileId: "s1-01" }), "roll", calendar, 2);
  assert.equal(saturday.starPoints - sunday.starPoints, 2);
});

test("calendar settings require fourteen turns and leave saved legacy rules disabled", () => {
  const draft = { title: "Test", description: "", thumbnail: "/quest/menu-thumbnail-v2.jpg",
    startsAt: 1000, endsAt: 2000, publicFlags: ["public"], xAccountList: [], accessCode: "", rules };
  assert.equal(validateQuestDraft(draft).rules.workCalendar, false);
  assert.equal(validateQuestDraft({ ...draft, rules: { ...rules, workCalendar: true } }).rules.workCalendar, true);
  for (const workCalendar of ["true", 1, null]) {
    assert.throws(() => validateQuestDraft({ ...draft, rules: { ...rules, workCalendar } }));
  }
  assert.throws(() => validateQuestDraft({ ...draft, rules: { ...rules, workCalendar: true, maxTurns: 15 } }));
  const legacy = state({ used: 1 });
  assert.deepEqual(advanceQuest(legacy, "roll", { ...rules, workCalendar: false }, 6), roll(legacy, 6));
  assert.deepEqual(advanceQuest(legacy, "roll", { ...rules, workCalendar: true, maxTurns: 15 }, 6),
    advanceQuest(legacy, "roll", { ...rules, maxTurns: 15 }, 6));
});

test("calendar keeps raw shortcut eligibility and pays only actual walked steps across forks and gates", () => {
  const calendar = { ...rules, workCalendar: true };
  const tuesday = advanceQuest(state({ used: 1, originalRolls: [1] }), "roll", calendar, 3);
  assert.equal(tuesday.lastDie, 3);
  assert.deepEqual(tuesday.originalRolls, [1, 3]);
  assert.equal(tuesday.shortcut, "missed");
  const fork = advanceQuest(state({ tileId: "s3-03", used: 5 }), "roll", calendar, 5);
  assert.equal(fork.starPoints, 4);
  const bridge = advanceQuest(fork, "bridge", calendar);
  assert.equal(bridge.used, 6);
  assert.equal(bridge.starPoints, 10);
  const gate = advanceQuest(state({ tileId: "s1-15", used: 12 }), "roll", calendar, 6);
  assert.equal(gate.tileId, "s2-00");
  assert.equal(gate.starPoints, 2, "Stage transition and discarded dice steps must not earn Saturday bonuses");
  const flower = advanceQuest({ ...fork, used: 6 }, "flower", { ...calendar, boardVersion: "quest-board-v3" }, undefined, 7);
  assert.equal(flower.lastTrace.rewards.some(reward => reward.label === "休日出勤手当"), false, "Warp is not walking");
});

test("Thursday pays only fresh star landings and Saturday previews aggregate step allowances", () => {
  const { previewQuestRoll } = require("../lib/quest/psa");
  const calendar = { ...rules, workCalendar: true };
  for (const used of [3, 10]) {
    const star = advanceQuest(state({ used, tileId: "s1-06" }), "roll", calendar, 1);
    assert.equal(star.starPoints, 7);
    const passed = advanceQuest(state({ used, tileId: "s1-06" }), "roll", calendar, 2);
    assert.equal(passed.starPoints, 2);
    const repeat = advanceQuest(state({ used, tileId: "s3-loop-02", loopSteps: 2, effects: ["s3-loop-03"] }), "roll", calendar, 1);
    assert.equal(repeat.starPoints, 1);
    assert.equal(repeat.lastTrace.rewards.some(reward => reward.label === "木曜の週報手当"), false);
  }
  for (const used of [5, 12]) {
    const preview = previewQuestRoll(state({ used }), calendar, 6, 0);
    assert.equal(preview.starPoints, 12);
    assert.deepEqual(preview.events, ["休日出勤手当 ＋6", "Lv.2にアップ"]);
  }
  const calendarRun = { ...calendar, boardVersion: "quest-board-v3", psaLimit: 2 };
  const simulated = simulateQuest(calendarRun, 100);
  assert.deepEqual(simulated, simulateQuest(calendarRun, 100));
  const tracked = { ...simulated };
  delete tracked.psaTickets;
  assert.deepEqual(tracked, simulateQuest({ ...calendarRun, psaLimit: 0 }, 100));
});

test("ranked PSA keeps collecting past five and ignores the first-come slot counter", () => {
  const { applyQuestPsa } = require("../lib/quest/psa");
  const start = state({ psaFragments: 5 });
  const next = advanceQuest(start, "roll", rules, 2);
  const result = applyQuestPsa(start, next, 0, true);
  assert.equal(result.fragments, 6);
  assert.equal(result.newlyReserved, false);
  assert.equal(applyQuestPsa(start, next, 0).collected, false);
  assert.equal(applyQuestPsa({ ...start, psaCollectedTiles: [next.tileId] }, next, 0, true).collected, false);
  assert.equal(applyQuestPsa(start, { ...next, reachedStages: [1, 2, 3, 4] }, 0, true).fragments, 0);
  const ranked = simulateQuest({ ...rules, psaRanking: true, psaLimit: 1 }, 100);
  assert.equal(ranked.psaTickets, undefined, "A single-player simulation cannot estimate rank winners");
  assert.deepEqual(ranked.groups, simulateQuest({ ...rules, psaLimit: 0 }, 100).groups);
});

test("new fragment rule forfeits at Ad, keeps a sub-Ad tower, and honors an earlier loss after retreat", () => {
  const { applyQuestPsa } = require("../lib/quest/psa");
  const { initialQuestState } = require("../lib/quest/engine");
  const { rules } = require("./quest-fixtures.cjs");
  const revised = { ...rules, psaForfeitOnAd: true };
  const carrying = { ...initialQuestState(), psaFragments: 4 };
  const reachedAd = { ...carrying, score: revised.upperMin };
  const tower = { ...carrying, tileId: "s4-00", reachedStages: [1, 2, 3, 4], score: revised.middleMin };
  assert.equal(applyQuestPsa(carrying, reachedAd, 1, true, revised).lost, 4);
  assert.equal(applyQuestPsa(carrying, tower, 1, true, revised).fragments, 4);
  assert.equal(applyQuestPsa(carrying, tower, 1, true, rules).fragments, 0);
  assert.equal(applyQuestPsa(carrying, { ...carrying, psaForfeited: true }, 1, true, revised).fragments, 0);
});
