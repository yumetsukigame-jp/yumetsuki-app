import type { QuestDraft, QuestFlag, QuestRules } from "./types";
import { QUEST_LEVEL_LIMIT } from "./level";
import { NANIKA_TIERS } from "../nanikaGachaTypes";
import type { QuestCategoryPrizes, QuestPresentReward } from "./types";

export class QuestInputError extends Error {}

export function questObject(value: unknown, keys: string[]) {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new QuestInputError("入力形式が不正です");
  const data = value as Record<string, unknown>;
  if (Object.keys(data).some(key => !keys.includes(key))) throw new QuestInputError("指定できない入力項目があります");
  return data;
}
export function questInteger(value: unknown, label: string, min: number, max: number): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < min || value > max) {
    throw new QuestInputError(`${label}は${min}〜${max}の整数で指定してください`);
  }
  return value;
}
export function questText(value: unknown, label: string, max = 200, empty = false): string {
  if (typeof value !== "string" || (!empty && !value.trim()) || value.length > max || /[<>]/.test(value)) {
    throw new QuestInputError(`${label}を正しく入力してください`);
  }
  return value.trim();
}
export function validateQuestPresentReward(raw: unknown): QuestPresentReward {
  const data = questObject(raw, ["winnerCount", "selection", "benefit"]);
  const winnerCount = questInteger(data.winnerCount, "プレゼントの当選人数", 0, 100000);
  if (data.selection !== "fragment_rank") throw new QuestInputError("かけらの順位で配布してください");
  if (winnerCount === 0 && data.benefit === undefined) return { winnerCount, selection: "fragment_rank" };
  const benefit = questObject(data.benefit, ["kind", "tier", "name", "image"]);
  if (benefit.kind === "nanika_right") {
    questObject(benefit, ["kind", "tier"]);
    const tier = NANIKA_TIERS.find(tier => tier.id === benefit.tier);
    if (!tier) throw new QuestInputError("報酬のガチャを選択してください");
    return { winnerCount, selection: "fragment_rank", benefit: { kind: "nanika_right", tier: tier.id } };
  }
  if (benefit.kind !== "shipping") throw new QuestInputError("報酬方式を選択してください");
  questObject(benefit, ["kind", "name", "image"]);
  const name = questText(benefit.name, "プレゼント名", 200);
  const image = benefit.image === undefined ? undefined : questText(benefit.image, "プレゼント画像", 2000);
  if (image && !((image.startsWith("/") && !image.startsWith("//")) || /^https:\/\//.test(image))) {
    throw new QuestInputError("プレゼント画像URLが不正です");
  }
  return { winnerCount, selection: "fragment_rank", benefit: { kind: "shipping", name, ...(image ? { image } : {}) } };
}
export function validateQuestCategoryPrizes(raw: unknown): QuestCategoryPrizes {
  const groups = ["lower", "middle", "upper", "top"] as const;
  const choices = questObject(raw, [...groups]);
  const prizes: QuestCategoryPrizes = {};
  for (const group of groups) {
    if (choices[group] === undefined) continue;
    const choice = questObject(choices[group], ["kind", "tier", "name", "conversionPoints", "points"]);
    if (choice.kind === "nanika_right") {
      questObject(choice, ["kind", "tier"]);
      const tier = NANIKA_TIERS.find(tier => tier.id === choice.tier);
      if (!tier) throw new QuestInputError("賞品のガチャを指定してください");
      prizes[group] = { kind: "nanika_right", tier: tier.id };
    } else if (choice.kind === "shipping") {
      questObject(choice, ["kind", "name", "conversionPoints"]);
      prizes[group] = { kind: "shipping", name: questText(choice.name, "賞品名", 200),
        conversionPoints: questInteger(choice.conversionPoints, "発送しない場合の変換ポイント", 0, Number.MAX_SAFE_INTEGER) };
    } else if (choice.kind === "points") {
      questObject(choice, ["kind", "points"]);
      prizes[group] = { kind: "points", points: questInteger(choice.points, "賞品ポイント", 1, Number.MAX_SAFE_INTEGER) };
    } else throw new QuestInputError("賞品の種類を指定してください");
  }
  return prizes;
}
export function validateQuestThumbnail(raw: unknown) {
  const thumbnail = questText(raw, "画像URL", 2000);
  const relative = thumbnail.startsWith("/") && !thumbnail.startsWith("//");
  const secure = /^https:\/\//.test(thumbnail) && URL.canParse(thumbnail);
  if ((!relative && !secure) || /[\\\u0000-\u0020\u007f]/.test(thumbnail)) {
    throw new QuestInputError("画像URLが不正です");
  }
  return thumbnail;
}
export function validateQuestDistribution(raw: unknown, startsAt: number, endsAt: number, maxTurns: number): QuestRules["distribution"] {
  const distribution = questObject(raw, ["mode", "releaseAt", "dailyStartHourJst", "intervalHours", "intervalCount"]);
  if (!["schedule", "daily", "interval", "admin"].includes(distribution.mode as string)) throw new QuestInputError("配布方式を選んでください");
  if (!Array.isArray(distribution.releaseAt) || distribution.releaseAt.length > maxTurns) throw new QuestInputError("配布日時は使用上限以内で指定してください");
  const releaseAt = distribution.releaseAt.map(at => questInteger(at, "配布日時", startsAt, endsAt - 1)).sort((a, b) => a - b);
  if (distribution.mode === "schedule" && !releaseAt.length) throw new QuestInputError("配布日時と個数を１件以上指定してください");
  if (distribution.mode !== "schedule" && releaseAt.length) throw new QuestInputError("日時指定以外では配布日時を空にしてください");
  if (distribution.mode !== "interval" && (distribution.intervalHours !== undefined || distribution.intervalCount !== undefined)) {
    throw new QuestInputError("追加間隔と個数は時間間隔方式だけで指定してください");
  }
  const interval = distribution.mode === "interval" ? {
    intervalHours: questInteger(distribution.intervalHours, "追加間隔（時間）", 1, 8784),
    intervalCount: questInteger(distribution.intervalCount, "１回の追加個数", 1, 99),
  } : {};
  return { mode: distribution.mode as QuestRules["distribution"]["mode"], releaseAt,
    dailyStartHourJst: questInteger(distribution.dailyStartHourJst, "日次切替時刻（日本時間）", 0, 23), ...interval };
}
export function validateQuestDraft(raw: unknown): QuestDraft {
  const d = questObject(raw, ["title", "description", "thumbnail", "startsAt", "endsAt", "publicFlags", "xAccountList", "accessCode", "rules"]);
  const startsAt = questInteger(d.startsAt, "開始日時", 0, 253402300799999);
  const endsAt = questInteger(d.endsAt, "終了日時", startsAt + 1, startsAt + 366 * 86400000);
  const thumbnail = validateQuestThumbnail(d.thumbnail);
  const flags = ["public", "limited", "subscriber", "nibuichi_winner", "x_account_match"];
  if (!Array.isArray(d.publicFlags) || d.publicFlags.length < 1 ||
      d.publicFlags.some(flag => !flags.includes(flag)) || new Set(d.publicFlags).size !== d.publicFlags.length) throw new QuestInputError("公開条件を選んでください");
  if (!Array.isArray(d.xAccountList) || d.xAccountList.length > 5000) throw new QuestInputError("対象X一覧は5000行以内にしてください");
  const xAccountList = d.xAccountList.map(line => questText(line, "対象X", 200));
  if (d.publicFlags.includes("x_account_match") && (!xAccountList.length ||
      xAccountList.some(line => !/@[a-zA-Z0-9_]{1,15}(?![a-zA-Z0-9_])/.test(line.replace(/＠/g, "@"))))) throw new QuestInputError("対象X一覧の各行に@アカウントを指定してください");
  const accessCode = questText(d.accessCode, "限定コード", 100, true);
  if ((!d.publicFlags.includes("public") || d.publicFlags.includes("limited")) && accessCode.length < 8) throw new QuestInputError("非公開・限定公開には8文字以上の専用コードが必要です");
  const r = questObject(d.rules, ["boardVersion", "maxTurns", "extraTurns", "nibuichiExtraLimit", "stepStarPoints", "levelPoints", "levelScore", "percentMax",
    "percentDecimals", "middleMin", "upperMin", "topMinProgress", "topMinLevel", "distribution", "rescue", "psaLimit", "workCalendar", "psaRanking", "upperSeats", "lowerSeats", "presentReward"]);
  if (r.boardVersion !== "quest-board-v2" && r.boardVersion !== "quest-board-v3") throw new QuestInputError("盤面を指定してください");
  const maxTurns = questInteger(r.maxTurns, "サイコロの使用上限", 1, 99);
  const extraTurns = r.extraTurns === undefined ? undefined : questInteger(r.extraTurns, "追加サイコロの上限", 0, 99);
  const nibuichiExtraLimit = r.nibuichiExtraLimit === undefined ? undefined :
    questInteger(r.nibuichiExtraLimit, "ニブイチ的中での追加付与上限", 0, extraTurns ?? 0);
  if (r.workCalendar !== undefined && (typeof r.workCalendar !== "boolean" || (r.workCalendar && maxTurns !== 14))) {
    throw new QuestInputError("星務カレンダーは14回開催で設定できます");
  }
  if (r.psaRanking !== undefined && typeof r.psaRanking !== "boolean") throw new QuestInputError("かけらの配布方式を指定してください");
  const presentReward = r.presentReward === undefined ? undefined : validateQuestPresentReward(r.presentReward);
  if (presentReward && ((r.psaLimit !== undefined && r.psaLimit !== presentReward.winnerCount) ||
      (r.psaRanking !== undefined && r.psaRanking !== true))) throw new QuestInputError("新旧の報酬設定が一致しません");
  const distribution = validateQuestDistribution(r.distribution, startsAt, endsAt, maxTurns);
  const rescue = questObject(r.rescue, ["enabled", "adminEnabled", "eventSources", "fromTurn", "belowScore", "maxGrants", "simulationRate", "simulationTurn"]);
  if (typeof rescue.enabled !== "boolean" || typeof rescue.adminEnabled !== "boolean" ||
      !Array.isArray(rescue.eventSources) || rescue.eventSources.some(source => !["neraiuchi", "nibuichi"].includes(source)) ||
      new Set(rescue.eventSources).size !== rescue.eventSources.length) throw new QuestInputError("救済の付与元を設定してください");
  if (typeof rescue.simulationRate !== "number" || !Number.isFinite(rescue.simulationRate) ||
      rescue.simulationRate < 0 || rescue.simulationRate > 1) throw new QuestInputError("試算時の救済保有率は0〜1で指定してください");
  const rules: QuestRules = {
    boardVersion: r.boardVersion, maxTurns,
    ...(extraTurns === undefined ? {} : { extraTurns }),
    ...(nibuichiExtraLimit === undefined ? {} : { nibuichiExtraLimit }),
    workCalendar: r.workCalendar === true,
    psaRanking: presentReward ? true : r.psaRanking === true,
    ...(presentReward ? { presentReward } : {}),
    upperSeats: r.upperSeats === undefined ? 0 : questInteger(r.upperSeats, "アド以上の最低人数", 0, 100000),
    lowerSeats: r.lowerSeats === undefined ? 0 : questInteger(r.lowerSeats, "保証以下の最低人数", 0, 100000),
    psaLimit: presentReward?.winnerCount ?? (r.psaLimit === undefined ? 0 : questInteger(r.psaLimit, "プレゼント枠の上限", 0, 100000)),
    stepStarPoints: questInteger(r.stepStarPoints, "1歩の星ポイント", 0, 100),
    levelPoints: questInteger(r.levelPoints, "レベル間隔", 1, 10000),
    levelScore: questInteger(r.levelScore, "レベル加点", 0, 100),
    percentMax: questInteger(r.percentMax, "達成率の満点", 1, 10000),
    percentDecimals: questInteger(r.percentDecimals, "百分率の小数桁", 0, 2),
    middleMin: questInteger(r.middleMin, "中間の下限", 1, 10000),
    upperMin: questInteger(r.upperMin, "上位の下限", 2, 10000),
    topMinProgress: questInteger(r.topMinProgress, "最上位の塔到達点", 59, 66),
    topMinLevel: questInteger(r.topMinLevel, "最上位のレベル", 1, QUEST_LEVEL_LIMIT),
    distribution,
    rescue: {
      enabled: rescue.enabled, adminEnabled: rescue.adminEnabled,
      eventSources: rescue.eventSources as QuestRules["rescue"]["eventSources"],
      fromTurn: questInteger(rescue.fromTurn, "救済を使える回数", 1, maxTurns),
      belowScore: questInteger(rescue.belowScore, "救済対象の評価点上限（未満）", 1, 10000),
      maxGrants: questInteger(rescue.maxGrants, "救済付与上限", 1, maxTurns),
      simulationRate: rescue.simulationRate,
      simulationTurn: questInteger(rescue.simulationTurn, "救済試算の使用回", 1, maxTurns),
    },
  };
  if (rules.middleMin >= rules.upperMin || rules.rescue.belowScore > rules.middleMin) throw new QuestInputError("中間未満だけを救済対象とし、上位の境界は中間より大きくしてください");
  if (!rules.rescue.enabled && (rules.rescue.adminEnabled || rules.rescue.eventSources.length || rules.rescue.simulationRate !== 0)) throw new QuestInputError("救済なしの場合は付与元と試算保有率も無効にしてください");
  if (rules.rescue.enabled && !rules.rescue.adminEnabled && !rules.rescue.eventSources.length) throw new QuestInputError("救済を有効にする場合は付与元を選んでください");
  return { title: questText(d.title, "開催名", 120), description: questText(d.description, "説明", 2000, true),
    thumbnail, startsAt, endsAt, publicFlags: d.publicFlags as QuestFlag[], xAccountList, accessCode, rules };
}
