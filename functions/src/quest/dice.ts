import type { QuestRules } from "./types";

export function questTurnLimit(rules: QuestRules): number {
  return rules.maxTurns + (rules.extraTurns ?? 0);
}
