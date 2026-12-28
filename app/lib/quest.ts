"use client";

import { httpsCallable } from "firebase/functions";
import { functions } from "@/firebase";
import type { QuestCategoryPrize, QuestPlayer, QuestProgress, QuestPublicRun, QuestSlotSummary } from "@/functions/src/quest/types";

export const questSlots = [
  { id: 1, color: "青", file: "pawn-slot-1-blue.webp" },
  { id: 2, color: "緑", file: "pawn-slot-2-green.webp" },
  { id: 3, color: "赤", file: "pawn-slot-3-ruby.webp" },
] as const;

export type QuestView = {
  run: QuestPublicRun | null;
  player: QuestPlayer | null;
  reason?: string | null;
  hope?: { slotId: number; prepared: boolean; die: number | null } | null;
  resultFinal?: boolean;
  categoryPrize?: { prize: QuestCategoryPrize; choice: QuestCategoryPrize["kind"] | null } | null;
  dueDice?: number;
  dueExtraDice?: number;
  serverNow: number;
  forecast?: { low: number; median: number; high: number; policy: string; samples: number; groups?: Record<keyof typeof questGroups, number> } | null;
  allowedSlots?: number;
  slotId?: number;
  slots?: QuestSlotSummary[];
  sharedFragments?: number;
  fragmentVersion?: number;
};
export type QuestRankingData = {
  items: QuestProgress[]; own: QuestProgress | null; nextCursor: string | null;
  stages: { stage: number; count: number }[];
};
export const questGroups = { top: "爆アド", upper: "アド", middle: "耐え", lower: "保証" };
export const questFlags = {
  public: "全体公開", limited: "限定公開", subscriber: "サブスク限定",
  nibuichi_winner: "前日のニブイチ的中者限定", x_account_match: "Xアカウント一致",
} as const;
export async function questCall<T>(name: string, data: object, timeout?: number): Promise<T> {
  return (await httpsCallable<object, T>(functions, name, timeout === undefined ? undefined : { timeout })(data)).data;
}
export function questError(error: unknown) {
  return error instanceof Error ? error.message : "通信状況を確認し、もう一度お試しください。";
}
