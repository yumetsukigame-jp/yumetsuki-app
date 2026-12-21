import { NANIKA_TIERS } from "../nanikaGachaTypes";
import type { QuestPresentBenefit, QuestPresentReward, QuestRules } from "./types";

export function questPresentReward(rules: QuestRules): QuestPresentReward {
  return rules.presentReward ?? { winnerCount: rules.psaLimit ?? 0, selection: "fragment_rank",
    benefit: { kind: "nanika_right", tier: "psa" } };
}
export function questRewardLabel(benefit?: QuestPresentBenefit) {
  if (!benefit) return "報酬未設定";
  return benefit.kind === "shipping" ? `${benefit.name}の発送申請権` :
    `${NANIKA_TIERS.find(tier => tier.id === benefit.tier)?.label ?? "何かのガチャ"}の当選権利1回分`;
}
export function questRewardRanked(rules: QuestRules) {
  return rules.presentReward !== undefined || rules.psaRanking === true;
}
