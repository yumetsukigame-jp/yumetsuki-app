import type { GachaAnimationLevel } from "./gachaAnimation";
import tierDefinitions from "./nanikaGachaTiers.json";

export type NanikaTier = keyof typeof tierDefinitions;
export const NANIKA_TIERS: ReadonlyArray<{
  readonly id: NanikaTier;
  readonly label: string;
  readonly thumbnail: string;
}> = Object.entries(tierDefinitions).map(([id, { label, thumbnail }]) => ({
  id: id as NanikaTier, label, thumbnail,
}));
export const NANIKA_HOLD_MS = 72 * 60 * 60 * 1000;
export type NanikaChoice = "pending" | "points" | "shipping";
export type NanikaSlot = {
  tier: NanikaTier;
  fee: number | null;
  exchangePoints: number | null;
  visible: boolean;
  publishedAt: number | null;
  version: number;
  roundId: string | null;
  available: number;
  remainingUses: number;
  remainingRights: number;
  xAccounts?: string[];
};
export type NanikaReceipt = {
  id: string;
  tier: NanikaTier;
  roundId: string;
  imageId: string;
  name: string;
  image: string;
  fee: number;
  exchangePoints: number;
  acceptedAt: number;
  deadline: number;
  choice: NanikaChoice;
  automatic: boolean;
  shippingCancelled?: boolean;
  cancellationPoints?: number;
  cancellationRightTier?: NanikaTier;
  usedRight?: boolean;
  animationLevel: GachaAnimationLevel;
};
export type NanikaImage = {
  id: string;
  tier: NanikaTier;
  name: string;
  image: string;
  state: "ready" | "reserved" | "shipping" | "removed";
  largeBytes: number;
  thumbnailBytes: number;
  canPurge: boolean;
  animationLevel: GachaAnimationLevel;
};
export type NanikaPrize = Pick<NanikaImage, "id" | "tier" | "name" | "image">;
export type NanikaRound = { id: string; tier: NanikaTier; closedAt: number; archiveComplete: boolean };
export type NanikaPage<T> = { items: T[]; nextCursor: string | null };
export type NanikaRightHolder = {
  uid: string;
  name: string;
  xAccount: string;
  remainingRights: number;
};
