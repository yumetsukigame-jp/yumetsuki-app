import type { QuestRules } from "./types";

export const questWeekdays = ["月", "火", "水", "木", "金", "土", "日"];
export const questWorkMessages = [
  "今週の星務を始めます。",
  "まだ火曜ですか。足取りが重いですね。",
  "折り返しです。星でも拾って帰りましょう。",
  "週報に書くことが、そろそろ欲しいですね。",
  "金曜です！ ……締切は今日です。",
  "休日出勤です。手当は星で支給します。",
  "今日は祝日です。もちろん、休日出勤です。",
];

export function questWorkday(rules: QuestRules, turn: number) {
  if (!rules.workCalendar || rules.maxTurns !== 14 || turn < 1 || turn > 14) return null;
  const day = (turn - 1) % 7;
  const halve = turn === 2;
  const landingBonus = day === 3 ? 1 : 0;
  const stepBonus = day === 5 ? 1 : 0;
  const effect = halve ? "出目の半分だけ進む（切り上げ）" : landingBonus ? "星マスの着地報酬 ＋１" :
    stepBonus ? "１歩ごとに星 ＋１" : "";
  return { weekday: questWeekdays[day], title: `第${turn <= 7 ? "１" : "２"}週・${questWeekdays[day]}曜`,
    message: turn === 9 ? "今週の火曜は、いつもどおり歩けそうです。" : questWorkMessages[day],
    halve, landingBonus, stepBonus, effect, festive: day === 4 || day === 6 };
}
export function questDieSteps(rules: QuestRules, turn: number, die: number) {
  return questWorkday(rules, turn)?.halve ? Math.ceil(die / 2) : die;
}
