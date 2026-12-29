export type QuestFlag = "public" | "limited" | "subscriber" | "nibuichi_winner" | "x_account_match";
export type QuestGroup = "top" | "upper" | "middle" | "lower";
export type QuestRules = {
  boardVersion: "quest-board-v2" | "quest-board-v3";
  maxTurns: number;
  extraTurns?: number;
  nibuichiExtraLimit?: number;
  workCalendar?: boolean;
  psaLimit?: number;
  psaRanking?: boolean;
  psaForfeitOnAd?: boolean;
  presentReward?: QuestPresentReward;
  upperSeats?: number;
  lowerSeats?: number;
  stepStarPoints: number;
  levelPoints: number;
  levelScore: number;
  percentMax: number;
  percentDecimals: number;
  middleMin: number;
  upperMin: number;
  topMinProgress: number;
  topMinLevel: number;
  distribution: {
    mode: "schedule" | "daily" | "interval" | "admin";
    releaseAt: number[];
    dailyStartHourJst: number;
    intervalHours?: number;
    intervalCount?: number;
  };
  rescue: {
    enabled: boolean;
    adminEnabled: boolean;
    eventSources: ("neraiuchi" | "nibuichi")[];
    fromTurn: number;
    belowScore: number;
    maxGrants: number;
    simulationRate: number;
    simulationTurn: number;
  };
};
export type QuestPending = { kind: "branch"; steps: number } | { kind: "shortcut"; steps: 0 };
export type QuestStep = { from: string; to: string; kind: "walk" | "return" | "warp" | "stage" };
export type QuestTrace = { steps: QuestStep[]; rewards: { label: string; points: number; tileId: string; stepIndex?: number }[] };
export type QuestState = {
  psaFragments?: number;
  psaForfeited?: boolean;
  psaCollectedTiles?: string[];
  psaReserved?: boolean;
  psaTicketIssued?: boolean;
  presentReward?: QuestIssuedReward;
  visitedPaths?: QuestStep[];
  lastTrace?: QuestTrace;
  tileId: string;
  starPoints: number;
  level: number;
  score: number;
  used: number;
  version: number;
  originalRolls: number[];
  pending: QuestPending | null;
  branch: "bridge" | "flower" | null;
  loopSteps: number;
  effects: string[];
  reachedStages: number[];
  rescueCredits: number;
  rescueUsed: boolean;
  shortcut: "tracking" | "missed" | "offered" | "used" | "declined";
  souvenirs: string[];
  lastDie: number | null;
};
export type QuestResult = {
  tileId: string; level: number; score: number; naturalGroup: QuestGroup; group: QuestGroup;
  used: number; souvenirs: string[]; rescueUsed: boolean; hopePromoted?: boolean;
};
export type QuestDraft = {
  title: string; description: string; thumbnail: string; startsAt: number; endsAt: number;
  publicFlags: QuestFlag[]; xAccountList: string[]; accessCode: string;
  rules: QuestRules;
};
export type QuestPublicRun = Omit<QuestDraft, "xAccountList" | "accessCode"> & {
  id: string; version: number; state: "draft" | "published" | "settling" | "archived" | "deleting";
  categoryPrizesLocked?: boolean;
  hope?: { state: "queued" | "selecting" | "ready" | "open" | "closed"; candidateLimit: number; challengerLimit: number; startsAt?: number; endsAt: number; cutoff?: number | null; cutoffProgress?: number; order?: "guarantee" };
  adminReleased?: number;
  distributionTransition?: {
    revision: number;
    startsAt: number;
    carried: number;
    firstMode: QuestRules["distribution"]["mode"];
  };
  extraReleased?: number;
  psaRemaining?: number;
  summary?: QuestSummary;
  rewardSnapshot?: QuestPresentReward;
};
export type QuestPlayer = QuestState & {
  slotId?: QuestSlotId; publicPlayId?: string;
  publicId: string; displayName: string; normalGranted: number; rescueGranted: number;
  bulkGranted?: number;
  extraGranted?: number;
  nibuichiExtraDates?: string[];
  extraBulkGranted?: number;
  result: QuestResult | null; eligibleAt: number; eligibility: QuestFlag[];
};
export type QuestHopeEntry = {
  slotId: QuestSlotId; score: number; playScore?: number; progress?: number; playId: string; displayName: string; prepared?: boolean; die?: number;
};
export type QuestProgress = {
  hopePromoted?: boolean;
  slotId?: QuestSlotId; sharedFragments?: number;
  id: string; displayName: string; tileId: string; level: number; used: number; score: number; rank?: number;
};
export type QuestSummary = {
  accounts?: number; plays?: number;
  total: number; groups: Record<QuestGroup, number>;
  completed: number; completedGroups: Record<QuestGroup, number>; stages: Record<string, number>;
  presentRewards?: { selected: number; issued: number; pending: number; shortage: number };
};
export type QuestSlotId = 1 | 2 | 3;
export type QuestSlotSummary = {
  slotId: QuestSlotId; tileId: string; used: number; normalGranted: number;
  psaFragments: number; result: QuestResult | null;
};
export type QuestAction = "roll" | "bridge" | "flower" | "shortcut-use" | "shortcut-skip" | "rescue";
export type QuestSimulation = {
  trials: number; policy: "bridge" | "flower" | "mixed"; shortcutUse: boolean;
  groups: Record<QuestGroup, number>; stage3: number; stage4: number; shortcutOffered: number;
  rescued: number;
  psaTickets?: Record<QuestGroup, number>;
  presentEligible?: Record<QuestGroup, number>;
};
import type { NanikaTier } from "../nanikaGachaTypes";

export type QuestPresentBenefit = { kind: "nanika_right"; tier: NanikaTier } |
  { kind: "shipping"; name: string; image?: string };
export type QuestPresentReward = { winnerCount: number; selection: "fragment_rank"; benefit?: QuestPresentBenefit };
export type QuestCategoryPrize =
  | { kind: "nanika_right"; tier: NanikaTier }
  | { kind: "shipping"; name: string; conversionPoints: number }
  | { kind: "points"; points: number };
export type QuestCategoryPrizes = Partial<Record<QuestGroup, QuestCategoryPrize>>;
export type QuestIssuedReward = { benefit: QuestPresentBenefit; status: "issued" | "claimed" | "pending";
  requestId?: string };
