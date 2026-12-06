import type { GachaAnimationLevel } from "../../functions/src/gachaAnimation";
import { isNanikaTier } from "../../functions/src/nanikaGachaPolicy";
import type { NanikaTier } from "../../functions/src/nanikaGachaTypes";

export type Mode = "count" | "prob";
export type ResetType = "none" | "daily" | "x_account";
export type PublicFlag = "public" | "limited" | "subscriber" | "nibuichi_winner" | "x_account_match" | "featured";
export type FrameInput = {
  label: string;
  animationLevel?: GachaAnimationLevel;
  maxCount: number | "";
  probability: number | "";
  rewardMin: number | "";
  rewardMax: number | "";
  shippingEnabled: boolean;
  nanikaTier?: NanikaTier | null;
};

const numeric = (value: unknown, fallback: number | "" = "") =>
  typeof value === "number" && Number.isFinite(value) ? value : fallback;
const text = (value: unknown) => typeof value === "string" ? value : "";
const publicFlagValues: PublicFlag[] = ["public", "limited", "subscriber", "nibuichi_winner", "x_account_match", "featured"];

export function gachaCopyValues(source: Record<string, unknown>) {
  const point = source.point as { cost?: unknown; maxPerUser?: unknown } | undefined;
  const mode: Mode = source.mode === "probability" ? "prob" : "count";
  const resetType: ResetType = source.resetType === "daily" || source.resetType === "x_account" ? source.resetType : "none";
  const sourceFlags = source.publicFlags;
  const publicFlags = Array.isArray(sourceFlags)
    ? publicFlagValues.filter(flag => sourceFlags.includes(flag))
    : ["public"] as PublicFlag[];
  if (resetType === "x_account" && !publicFlags.includes("x_account_match")) publicFlags.push("x_account_match");
  const frames: FrameInput[] = Array.isArray(source.frames) && source.frames.length
    ? source.frames.map((frame: Record<string, unknown>) => ({
        label: text(frame.label),
        animationLevel: frame.animationLevel as GachaAnimationLevel | undefined,
        maxCount: numeric(frame.maxCount),
        probability: typeof frame.probability === "number" && Number.isFinite(frame.probability)
          ? Number((frame.probability * 100).toFixed(10)) : "",
        rewardMin: numeric(frame.rewardMin),
        rewardMax: numeric(frame.rewardMax),
        shippingEnabled: frame.shippingEnabled === true,
        nanikaTier: isNanikaTier(frame.nanikaTier) ? frame.nanikaTier : null,
      }))
    : ["A", "B"].map(label => ({ label, maxCount: "", probability: "", rewardMin: "", rewardMax: "", shippingEnabled: false }));
  const expiry = source.expiresAt as Date | { toDate: () => Date } | null | undefined;
  const date = expiry instanceof Date ? expiry : expiry?.toDate();
  const expiresAt = date && Number.isFinite(date.getTime())
    ? new Date(date.getTime() + 9 * 60 * 60 * 1000).toISOString().slice(0, 16) : "";
  return {
    title: text(source.title),
    description: text(source.description),
    mode,
    resetType,
    totalCount: numeric(source.totalCount),
    frames,
    cost: numeric(point?.cost, 0),
    maxPerUser: numeric(point?.maxPerUser, 1),
    expiresAt,
    publicFlags,
    xAccountText: Array.isArray(source.xAccountList) ? source.xAccountList.filter(value => typeof value === "string").join("\n") : "",
    thumbnail: text(source.thumbnail),
  };
}
