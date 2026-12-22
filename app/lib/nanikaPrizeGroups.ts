import type { NanikaPrize } from "../../functions/src/nanikaGachaTypes";

export type NanikaPrizeGroup = { prize: NanikaPrize; count: number };

export function groupNanikaPrizes(items: NanikaPrize[]): NanikaPrizeGroup[] {
  const groups = new Map<string, NanikaPrizeGroup>();
  const seen = new Set<string>();
  for (const prize of items) {
    const id = JSON.stringify([prize.tier, prize.id]);
    if (seen.has(id)) continue;
    seen.add(id);
    const name = (prize.name ?? "").trim();
    const key = JSON.stringify([prize.tier, name ? "name" : "id", name || prize.id]);
    const group = groups.get(key);
    if (group) group.count++;
    else groups.set(key, { prize, count: 1 });
  }
  return [...groups.values()];
}
