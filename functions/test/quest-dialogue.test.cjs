const assert = require("node:assert/strict");
const { test } = require("node:test");
const { questDiceDialogue } = require("../lib/quest/dialogue");
const { questWorkday } = require("../lib/quest/workday");
const rules = { maxTurns: 14, workCalendar: true };

test("all runs retain weekday workplace dialogue and the three existing cut-ins", () => {
  const settings = { ...rules, maxTurns: 20, workCalendar: false };
  const lines = Array.from({ length: 7 }, (_, index) => questDiceDialogue(settings, index + 1));
  assert.equal(new Set(lines.map(line => line.cutIn)).size, 3);
  assert.equal(new Set(lines.map(line => line.speech)).size, 7);
  assert.match(lines[5].speech, /休日出勤/);
  assert.match(lines[3].speech, /週報/);
  assert.match(questDiceDialogue(settings, 9).speech, /今週の火曜/);
  assert.equal(questWorkday(settings, 2), null);
});
test("extra dialogue starts after the configured base and does not change calendar effects", () => {
  for (const maxTurns of [8, 14, 20]) {
    const settings = { ...rules, maxTurns, extraTurns: 5, workCalendar: maxTurns === 14 };
    assert.match(questDiceDialogue(settings, maxTurns + 1).detail, /追加1回目/);
    assert.match(questDiceDialogue(settings, maxTurns + 2).speech, /残業/);
    assert.equal(questWorkday(settings, maxTurns + 1), null);
  }
  assert.equal(questWorkday({ ...rules, maxTurns: 14, workCalendar: true }, 2).halve, true);
  assert.equal(questWorkday({ ...rules, maxTurns: 14, workCalendar: true }, 4).landingBonus, 1);
});
