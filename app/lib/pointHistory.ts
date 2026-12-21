export type PointHistoryEntry = {
  id: string; added: number; createdAt: number; source: string | null; code: string | null;
  type: string | null; reason: string | null; pointsAfter: number | null;
  date?: string | null; totalRewardPoints?: number | null; winnerCount?: number | null;
  allocatedPoints?: number | null; processingKind?: string | null;
};
export function pointHistoryReason(item: PointHistoryEntry) {
  const labels: Record<string, string> = {
    "admin-edit": "管理者による編集", "shipping-cancel": "発送申請キャンセル", "nanika-gacha": "何かの景品ガチャ",
    neraiuchi: "狙い撃ち", nibuichi: "ニブイチ的中", "reward-redemption": "商品交換", "gacha-shipping": "ガチャの発送申請",
  };
  return item.reason || labels[item.source ?? ""] || item.type || (item.code ? "ポイントコード" : "ポイント処理");
}
export function nibuichiProcessingLabel(item: PointHistoryEntry) {
  if (item.processingKind === "correction") return "訂正";
  if (item.processingKind === "backfill") return "補填";
  if (item.id.startsWith("nibuichi-backfill-")) return "過去対象日の付与（補填とみられる・実行理由不明）";
  if (item.processingKind === "normal") return "通常";
  return "不明（旧記録）";
}
