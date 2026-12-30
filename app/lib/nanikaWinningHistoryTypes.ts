export type NanikaWinningStatus = "pending" | "shipping_requested" | "shipped" | "points" | "shipping_cancelled" | "shipping_cancelled_right";
export type NanikaWinningEntry = {
  id: string;
  name: string;
  image: string | null;
  nickname: string;
  acceptedAt: number;
  status: NanikaWinningStatus;
  points: number | null;
  automatic: boolean;
  expired: boolean;
};
export type NanikaWinningPage = {
  items: NanikaWinningEntry[];
  nextCursor: string | null;
  since: number;
  asOf: number;
};
export const NANIKA_WINNING_STATUS_LABELS: Record<NanikaWinningStatus, string> = {
  pending: "受取方法を保留中",
  shipping_requested: "発送待ち",
  shipped: "発送済み",
  points: "ポイント受取済み",
  shipping_cancelled: "発送キャンセル・ポイント受取済み",
  shipping_cancelled_right: "発送キャンセル・ガチャ権利付与済み",
};
