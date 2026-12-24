import type { QuestRules } from "./types";
import { questWeekdays, questWorkMessages } from "./workday";

const cutIns = [
  { title: "次で良い目を出す！", cutIn: "/quest/dice-cutin.jpg" },
  { title: "１だけはダメだ……！", cutIn: "/quest/dice-cutin-prayer.jpg" },
  { title: "星よ、力を貸して！", cutIn: "/quest/dice-cutin-starlight.jpg" },
];
const overtime = [
  "定時を越えました。追加の星務、承りました。",
  "残業申請は通りました。手当は星でお願いします。",
  "もうひと仕事。帰り道の星まで拾って帰ります。",
];

export function questDiceDialogue(rules: QuestRules, turn: number) {
  const index = Math.max(0, turn - 1), day = index % 7;
  const extra = turn - rules.maxTurns;
  return { ...cutIns[index % cutIns.length],
    speech: extra > 0 ? overtime[(extra - 1) % overtime.length]
      : turn === 9 ? "今週の火曜は、いつもどおり歩けそうです。" : questWorkMessages[day],
    detail: extra > 0 ? `追加${extra}回目・残業星務` : `第${Math.floor(index / 7) + 1}週・${questWeekdays[day]}曜`,
    festive: extra <= 0 && (day === 4 || day === 6) };
}
