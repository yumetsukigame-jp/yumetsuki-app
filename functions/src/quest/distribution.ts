import { questNextDiceRelease, releasedQuestDice } from "./engine";
import type { QuestPlayer, QuestPublicRun } from "./types";

type DiceRun = Pick<QuestPublicRun, "rules" | "startsAt" | "endsAt" | "adminReleased" | "distributionTransition">;

export function questDiceBatches(releaseAt: number[]) {
  const batches = new Map<number, number>();
  for (const at of releaseAt) batches.set(at, (batches.get(at) ?? 0) + 1);
  return Array.from(batches, ([at, count]) => ({ at, count }));
}

function currentSchedule(run: DiceRun) {
  const transition = run.distributionTransition;
  return {
    startsAt: transition?.startsAt ?? run.startsAt,
    rules: transition ? { ...run.rules, maxTurns: run.rules.maxTurns - transition.carried } : run.rules,
  };
}

export function questNormalReleased(run: DiceRun, now: number) {
  if (now < run.startsAt) return 0;
  if (run.rules.distribution.mode === "admin") return run.adminReleased ?? 0;
  const schedule = currentSchedule(run);
  return (run.distributionTransition?.carried ?? 0) +
    releasedQuestDice(schedule.rules, schedule.startsAt, run.endsAt, now);
}

export function questPublicDiceReceived(run: DiceRun, player: Pick<QuestPlayer, "bulkGranted" | "normalGranted">) {
  if (player.bulkGranted !== undefined) return player.bulkGranted;
  // Before live editing existed, automatic grants incremented normalGranted only.
  const firstMode = run.distributionTransition?.firstMode ?? run.rules.distribution.mode;
  return firstMode === "admin" ? 0 : player.normalGranted;
}

export function questNextNormalRelease(run: DiceRun, now: number) {
  const schedule = currentSchedule(run);
  if (schedule.rules.maxTurns <= 0) return null;
  return questNextDiceRelease(schedule.rules, schedule.startsAt, run.endsAt, now);
}
