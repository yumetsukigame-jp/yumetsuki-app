"use client";

import Link from "next/link";
import Image from "next/image";
import { useRouter } from "next/navigation";
import { onAuthStateChanged } from "firebase/auth";
import { useCallback, useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import { auth } from "@/firebase";
import { formatJstDateTime } from "@/app/lib/dateTime";
import { questCall, questError, questFlags, questGroups, questSlots, type QuestView } from "@/app/lib/quest";
import { questBoard, questGoalDistance, questPercent, questResult, questTile } from "@/functions/src/quest/engine";
import { questDiceBatches, questNextNormalRelease, questNormalReleased, questPublicDiceReceived } from "@/functions/src/quest/distribution";
import { questDieSteps, questWorkday } from "@/functions/src/quest/workday";
import { questDiceDialogue } from "@/functions/src/quest/dialogue";
import { questTurnLimit } from "@/functions/src/quest/dice";
import { previewQuestRoll, PSA_FRAGMENT_TARGET, questFragmentsForfeited } from "@/functions/src/quest/psa";
import { QUEST_LEVEL_LIMIT, questLevelLimit } from "@/functions/src/quest/level";
import { questPresentReward, questRewardLabel, questRewardRanked } from "@/functions/src/quest/rewards";
import { NANIKA_TIERS } from "@/functions/src/nanikaGachaTypes";
import type { QuestAction, QuestPlayer, QuestStep } from "@/functions/src/quest/types";
import QuestBoard from "./QuestBoard";
import QuestRanking from "./QuestRanking";
import QuestDicePreview from "./QuestDicePreview";
import { questPositionLabel } from "./questPosition";
import styles from "./quest.module.css";

type Request = { runId: string; slotId: number; version: number; requestId: string; action: QuestAction | "sync" };
const rankOrder = ["lower", "middle", "upper", "top"] as const;
const wait = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms));
const requestKey = (uid: string, runId: string, slotId: number) => `quest-request:${uid}:${runId}:${slotId}`;
function savedRequest(uid: string, runId: string, slotId: number): Request | null {
  try {
    const value = JSON.parse(localStorage.getItem(requestKey(uid, runId, slotId)) ??
      (slotId === 1 ? localStorage.getItem(`quest-request:${uid}:${runId}`) : null) ?? "null");
    return value?.runId === runId && typeof value.requestId === "string" && Number.isInteger(value.version) &&
      (value.slotId === slotId || (slotId === 1 && value.slotId === undefined)) &&
      ["roll", "bridge", "flower", "shortcut-use", "shortcut-skip", "rescue", "sync"].includes(value.action)
      ? { ...value, slotId } : null;
  } catch { return null; }
}
export default function QuestExperience({ archiveId, rankingOnly = false, selectedRunId, selectedSlotId: routeSlotId = 1 }: {
  archiveId?: string; rankingOnly?: boolean; selectedRunId?: string; selectedSlotId?: number;
}) {
  const router = useRouter();
  const [archiveSlotId, setArchiveSlotId] = useState(1);
  const selectedSlotId = archiveId ? archiveSlotId : routeSlotId;
  const gameMode = !!selectedRunId && !archiveId && !rankingOnly;
  const selecting = !selectedRunId && !archiveId && !rankingOnly;
  const [uid, setUid] = useState<string | null | undefined>(undefined);
  const [view, setView] = useState<QuestView | null>(null);
  const [error, setError] = useState("");
  const [status, setStatus] = useState("");
  const [busy, setBusy] = useState(false);
  const [loading, setLoading] = useState(true);
  const [code, setCode] = useState("");
  const [pending, setPending] = useState<Request | null>(null);
  const [checking, setChecking] = useState(false);
  const [confirmedDie, setConfirmedDie] = useState<number | null>(null);
  const [eventSource, setEventSource] = useState("nibuichi");
  const [eventId, setEventId] = useState("");
  const [clock, setClock] = useState(0);
  const [frames, setFrames] = useState<QuestStep[]>([]);
  const [tileReward, setTileReward] = useState<{ tileId: string; index: number; points: number; label?: string } | null>(null);
  const [overlay, setOverlay] = useState<{ title: string; kind: "dice" | "stage" | "reward"; detail?: string; speech?: string; festive?: boolean; cutIn?: string; hopePhase?: "rolling" | "suspense" | "result" } | null>(null);
  const [scoreChange, setScoreChange] = useState("");
  const [boardFocus, setBoardFocus] = useState(0);
  const playArea = useRef<HTMLDivElement>(null);
  const tabs = useRef<(HTMLButtonElement | null)[]>([]), focusSlot = useRef<number | null>(null);
  const panelId = useId();
  const requests = useRef(new Map<string, Request>());
  const shared = useRef(new Map<string, { sharedFragments: number; fragmentVersion: number }>());
  const scope = useRef("");
  useLayoutEffect(() => {
    scope.current = `${archiveId ?? selectedRunId ?? ""}:${selectedSlotId}`;
    return () => { scope.current = ""; };
  }, [archiveId, selectedRunId, selectedSlotId]);
  const offset = useRef(0), locked = useRef(false), generation = useRef(0);
  const rememberShared = useCallback((value: QuestView, actor?: string) => {
    if (!value.run || !actor) return value;
    const key = `${actor}:${value.run.id}`;
    const latest = shared.current.get(key);
    const next = { sharedFragments: value.sharedFragments ?? value.player?.psaFragments ?? 0, fragmentVersion: value.fragmentVersion ?? 0 };
    if (latest && latest.fragmentVersion > next.fragmentVersion) return { ...value, ...latest };
    shared.current.set(key, next);
    return { ...value, ...next };
  }, []);
  const reload = useCallback(async () => {
    const ticket = generation.current;
    const expectedScope = `${archiveId ?? selectedRunId ?? ""}:${selectedSlotId}`;
    const actor = auth.currentUser?.uid;
    const result = await questCall<QuestView>("getQuest", { slotId: selectedSlotId,
      ...(archiveId ? { runId: archiveId, archive: true } : selectedRunId ? { runId: selectedRunId } : {}) });
    if (ticket !== generation.current || scope.current !== expectedScope || auth.currentUser?.uid !== actor) return;
    if (result.slotId !== undefined && result.slotId !== selectedSlotId) throw new Error("表示するプレイ枠を確認して再読み込みしてください。");
    const value = rememberShared(result, actor);
    offset.current = value.serverNow - Date.now(); setClock(value.serverNow); setView(value);
    if (actor && value.run && !archiveId) {
      const request = requests.current.get(requestKey(actor, value.run.id, selectedSlotId)) ?? savedRequest(actor, value.run.id, selectedSlotId);
      if (request) requests.current.set(requestKey(actor, value.run.id, selectedSlotId), request);
      setPending(request);
    }
  }, [archiveId, selectedRunId, selectedSlotId, rememberShared]);
  useEffect(() => {
    let ticket = generation.current;
    const unsubscribe = onAuthStateChanged(auth, user => {
      ticket++; generation.current = ticket;
      const current = ticket;
      setUid(user?.uid ?? null); setView(null); setPending(null); setChecking(false); setConfirmedDie(null); setError(""); setStatus(""); setLoading(true); setFrames([]); setOverlay(null); setTileReward(null); setScoreChange("");
      locked.current = false; setBusy(false);
      reload().catch(error => { if (current === generation.current) setError(questError(error)); })
        .finally(() => { if (current === generation.current) setLoading(false); });
    });
    return () => { unsubscribe(); generation.current = ticket + 1; };
  }, [reload]);
  useEffect(() => {
    if (!loading && view?.player && focusSlot.current === selectedSlotId) {
      tabs.current[selectedSlotId - 1]?.focus(); focusSlot.current = null;
    }
  }, [loading, view, selectedSlotId]);
  useEffect(() => {
    const timer = setInterval(() => setClock(Date.now() + offset.current), 1000);
    return () => clearInterval(timer);
  }, []);
  async function operation(work: (current: () => boolean) => Promise<void>) {
    if (locked.current) return;
    const ticket = generation.current;
    const expectedScope = scope.current, actor = auth.currentUser?.uid;
    const current = () => ticket === generation.current && scope.current === expectedScope && auth.currentUser?.uid === actor;
    locked.current = true; setBusy(true); setError(""); setStatus("");
    try { await work(current); }
    catch (error) { if (current()) setError(questError(error)); }
    finally { if (current()) { locked.current = false; setBusy(false); } }
  }
  function clearRequest(request: Request, actor: string) {
    requests.current.delete(requestKey(actor, request.runId, request.slotId));
    try {
      localStorage.removeItem(requestKey(actor, request.runId, request.slotId));
      if (request.slotId === 1) localStorage.removeItem(`quest-request:${actor}:${request.runId}`);
    } catch { /* The in-memory request remains usable without storage. */ }
    setPending(null);
  }
  async function act(action: Request["action"], retry?: Request) {
    const actor = auth.currentUser?.uid, run = view?.run, player = view?.player;
    if (!actor || actor !== uid || !run || !player || archiveId || view?.reason || (pending && !retry) ||
        (retry && retry.slotId !== selectedSlotId)) return;
    await operation(async () => {
      const ticket = generation.current;
      const expectedScope = scope.current;
      const current = () => ticket === generation.current && auth.currentUser?.uid === actor && scope.current === expectedScope;
      const reduced = matchMedia("(prefers-reduced-motion: reduce)").matches;
      const focusMap = () => new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => {
        const map = playArea.current?.querySelector("[data-quest-map]");
        if (current() && map) window.scrollBy({ top: map.getBoundingClientRect().bottom - innerHeight + 12, behavior: "instant" });
        resolve();
      })));
      setScoreChange(""); setTileReward(null); setChecking(!!retry); setConfirmedDie(null);
      const request: Request = retry ?? { runId: run.id, slotId: selectedSlotId, version: player.version, action, requestId: crypto.randomUUID() };
      setPending(request);
      requests.current.set(requestKey(actor, run.id, selectedSlotId), request);
      try { localStorage.setItem(requestKey(actor, run.id, selectedSlotId), JSON.stringify(request)); } catch { /* Progress is always persisted by the server, not browser storage. */ }
      try {
        if (["roll", "bridge", "flower", "shortcut-use"].includes(action)) {
          setBoardFocus(value => value + 1);
          await focusMap();
        }
        if (!current()) return;
        if (action === "roll" && !retry) {
          setOverlay({ ...questDiceDialogue(run.rules, player.used + 1), kind: "dice" });
        }
        const [result] = await Promise.all([
          questCall<{ player: QuestPlayer; replay: boolean; sharedFragments?: number; fragmentVersion?: number }>("actQuest", request),
          action === "roll" && !retry && !reduced ? wait(1080) : Promise.resolve(),
        ]);
        if (!current()) return;
        if (action === "roll") setConfirmedDie(result.player.lastDie);
        if (result.replay && result.player.version <= player.version) {
          setOverlay(null); setFrames([]);
          clearRequest(request, actor);
          setStatus(`保存済みの結果（出目 ${result.player.lastDie ?? "—"}）を確認しました。追加の進行はありません。`);
          await reload();
          return;
        }
        const trace = result.player.lastTrace;
        if (action === "roll" && result.player.lastDie) {
          const steps = questDieSteps(run.rules, result.player.used, result.player.lastDie);
          setOverlay({ title: `出目 ${result.player.lastDie}${steps !== result.player.lastDie ? ` → ${steps}歩` : ""}`, kind: "dice", detail: ["⚀","⚁","⚂","⚃","⚄","⚅"][result.player.lastDie-1] });
          await wait(reduced ? 100 : 420);
        }
        if (!current()) return;
        setOverlay(null);
        const sums = new Map<string, number>();
        for (const [index, step] of (trace?.steps ?? []).entries()) {
          const rewards = (trace?.rewards ?? []).filter(reward => reward.stepIndex === index);
          const points = rewards.reduce((total, reward) => total + reward.points, 0);
          if (!current()) return;
          setTileReward(!reduced && points ? { tileId: rewards[0].tileId, index, points,
            label: rewards.filter(reward => reward.label !== "移動").map(reward => reward.label).join("・") } : null);
          if (Number(step.from[1]) !== Number(step.to[1])) {
            setOverlay({ title: "星の扉が開く", kind: "stage" });
            await wait(reduced ? 0 : 390);
            if (!current()) return;
            setFrames(previous => [...previous, step]);
            setOverlay({ title: questBoard(run.rules.boardVersion).stages[Number(step.to[1])-1].label, detail: "新しい舞台へ", kind: "stage" });
            await wait(reduced ? 250 : 950);
            if (!current()) return;
            setOverlay(null);
          } else {
            setFrames(previous => [...previous, step]);
            if (step.kind !== "walk") {
              setOverlay({ title: step.kind === "return" ? "戻りの魔法陣" : "星のワープ", kind: "stage" });
              await wait(reduced ? 0 : 500);
              if (!current()) return;
              setOverlay(null);
            } else await wait(reduced ? 0 : points ? 300 : 210);
          }
        }
        if (!current()) return;
        setTileReward(null);
        for (const reward of trace?.rewards ?? []) sums.set(reward.label, (sums.get(reward.label) ?? 0) + reward.points);
        const earned = result.player.starPoints - player.starPoints;
        const moveScore = questTile(result.player.tileId).progress - questTile(player.tileId).progress;
        const levelScore = (result.player.level - player.level) * run.rules.levelScore;
        const signed = (value: number) => value > 0 ? "+" + value : String(value);
        setScoreChange([moveScore && `到達 ${signed(moveScore)}点`, levelScore && `レベル ${signed(levelScore)}点`].filter(Boolean).join(" ／ "));
        const fragmentDelta = (result.player.psaFragments ?? 0) - (player.psaFragments ?? 0);
        const psaMessage = result.player.psaReserved && !player.psaReserved ? "プレゼント枠を確保！" :
          player.psaReserved && !result.player.psaReserved ? `${run.rules.psaForfeitOnAd ? "アド以上の評価" : "第4ステージ到達"} · プレゼント枠が失効` :
          fragmentDelta > 0 ? `${selectedSlotId}枠目のプレゼントのかけら ＋${fragmentDelta}` :
          fragmentDelta < 0 ? `${selectedSlotId}枠目の${-fragmentDelta}個が消滅しました。共通のかけらは${result.sharedFragments ?? result.player.psaFragments ?? 0}個です` : "";
        const rewardText = [...sums].map(([label, points]) => `${label} ＋${points}`).join(" ／ ");
        if (earned > 0 || psaMessage) setOverlay({
          title: psaMessage || `星ポイント ＋${earned}`, kind: "reward",
          detail: psaMessage && earned > 0 ? `星ポイント ＋${earned} · ${rewardText}` : rewardText,
        });
        const beforeGroup = questResult(player, run.rules).group;
        const afterGroup = questResult(result.player, run.rules).group;
        const promoted = rankOrder.indexOf(afterGroup) > rankOrder.indexOf(beforeGroup) &&
          (!(run.rules.upperSeats || run.rules.lowerSeats) || afterGroup === "top");
        setFrames([]);
        setView(previous => previous?.run?.id === run.id && (previous.slotId ?? selectedSlotId) === selectedSlotId
          ? rememberShared({ ...previous, player: result.player, dueDice: 0, forecast: null,
            sharedFragments: result.sharedFragments ?? previous.sharedFragments, fragmentVersion: result.fragmentVersion ?? previous.fragmentVersion }, actor) : previous);
        clearRequest(request, actor);
        setStatus([`出目 ${result.player.lastDie ?? "—"}`, earned > 0 && `星ポイント ＋${earned} ${rewardText}`, psaMessage, result.player.level > player.level && `Lv.${player.level} → ${result.player.level}`].filter(Boolean).join(" · "));
        if (["roll", "bridge", "flower", "shortcut-use"].includes(action)) await focusMap();
        await reload();
        if (current() && (earned > 0 || psaMessage || promoted)) {
          if (earned > 0 || psaMessage) await wait(reduced ? 400 : 1100);
          if (current() && promoted) {
            setOverlay({ kind: "stage", title: `${questGroups[afterGroup]}にランクアップ！`, detail: "現在の星務評価" });
            await wait(reduced ? 400 : 1150);
          }
          if (current()) setOverlay(null);
        }
      } catch (error) {
        if (!current()) return;
        setOverlay(null); setTileReward(null); setFrames([]);
        const code = (error as { code?: string }).code;
        if (["functions/aborted", "functions/failed-precondition", "functions/invalid-argument", "functions/permission-denied", "functions/already-exists", "functions/not-found"].includes(code ?? "")) {
          clearRequest(request, actor);
          await reload().catch(() => undefined);
        }
        throw error;
      }
    });
  }
  const run = view?.run, player = view?.player;
  const identity = questSlots.find(slot => slot.id === selectedSlotId) ?? questSlots[0];
  const allowedSlots = view?.allowedSlots ?? 1;
  const slotCount = Math.max(allowedSlots, view?.slots?.length ?? 1);
  function switchSlot(slotId: number) {
    if (!Number.isInteger(slotId) || slotId < 1 || locked.current || busy || overlay || frames.length ||
        slotId === selectedSlotId || slotId > allowedSlots || !run) return;
    generation.current++; focusSlot.current = slotId;
    setView(null); setLoading(true); setPending(null); setError(""); setStatus(""); setEventId("");
    if (archiveId) setArchiveSlotId(slotId);
    else router.push(`/quest/play/${encodeURIComponent(run.id)}?slot=${slotId}`, { scroll: false });
  }
  const open = !!run && !archiveId && run.state === "published" && clock >= run.startsAt && clock < run.endsAt;
  const extraDue = run && player && open ? Math.max(0, Math.min(
    (run.extraReleased ?? 0) - (player.extraBulkGranted ?? 0),
    (run.rules.extraTurns ?? 0) - (player.extraGranted ?? 0))) : 0;
  const normalDue = run && player && open && (run.distributionTransition || run.rules.distribution.mode !== "admin")
    ? Math.max(0, Math.min(run.rules.maxTurns - player.normalGranted,
      questNormalReleased(run, clock) - questPublicDiceReceived(run, player)))
    : Math.max(0, (view?.dueDice ?? 0) - (view?.dueExtraDice ?? 0));
  const dueDice = normalDue + extraDue;
  const availableDice = player && run ? Math.max(0, Math.min(questTurnLimit(run.rules),
    player.normalGranted + (player.extraGranted ?? 0) + dueDice) - player.used) : 0;
  const nextRelease = run ? questNextNormalRelease(run, clock) : null;
  const atFinish = !!player && questTile(player.tileId).kind === "finish";
  const normalRemaining = player && run ? Math.max(0, run.rules.maxTurns - player.normalGranted - normalDue) : 0;
  const waitingNormal = normalRemaining > 0 && (run?.rules.distribution.mode === "admin" || !!nextRelease);
  const extraRemaining = player && run ? Math.max(0, (run.rules.extraTurns ?? 0) - (player.extraGranted ?? 0) - extraDue) : 0;
  const canRoll = open && !view?.reason && !!player && !player.result && !player.pending &&
    player.used < questTurnLimit(run.rules) && questTile(player.tileId).kind !== "finish" && availableDice > 0;
  const evaluation = player && run ? player.result ?? questResult(player, run.rules) : null;
  const grade = evaluation?.group ?? null;
  const gradeIndex = grade ? rankOrder.indexOf(grade) : -1;
  const nextGrade = gradeIndex >= 0 && gradeIndex < rankOrder.length - 1 ? rankOrder[gradeIndex + 1] : null;
  const nextScore = run && nextGrade && nextGrade !== "top" ? (nextGrade === "middle" ? run.rules.middleMin : run.rules.upperMin) - (player?.score ?? 0) : null;
  const goalDistance = player && run && !player.result ? questGoalDistance(player, run.rules.boardVersion) : null;
  const remaining = player && run ? Math.max(0, run.rules.maxTurns - player.used, availableDice) : 0;
  const levelLimit = run && player ? questLevelLimit(run.rules, player.level) : QUEST_LEVEL_LIMIT;
  const routePending = player?.pending?.kind === "branch" && (player.pending.steps > 0 || run?.rules.boardVersion === "quest-board-v3") || player?.pending?.kind === "shortcut";
  const journeyOpen = open && !!player && (remaining > 0 || routePending || waitingNormal) && !atFinish;
  const forecast = journeyOpen && !busy && !pending ? view?.forecast : null;
  const counts = forecast?.groups;
  const likely = counts ? rankOrder.reduce((best, group) => counts[group] > counts[best] ? group : best) : null;
  const workday = open && run && player && !view?.reason && !player.result && !player.pending && !pending && !busy && !atFinish
    ? questWorkday(run.rules, player.used + 1) : null;
  const quotaMode = !!(run?.rules.upperSeats || run?.rules.lowerSeats);
  const rankedPsa = !!run && questRewardRanked(run.rules);
  const fragmentLoss = run?.rules.psaForfeitOnAd ? "アド以上の評価" : "第4ステージ到達";
  const fragmentsForfeited = Boolean(player && questFragmentsForfeited(player, run?.rules));
  const reward = run ? run.rewardSnapshot ?? questPresentReward(run.rules) : null;
  const benefit = player?.presentReward?.benefit ?? reward?.benefit;
  const rewardLabel = questRewardLabel(benefit);
  const rewardIssued = player?.presentReward?.status === "issued" || player?.presentReward?.status === "claimed" || player?.psaTicketIssued === true;
  const dicePreview = canRoll && !busy && !pending && player && run
    ? Array.from({ length: 6 }, (_, index) => previewQuestRoll(player, run.rules, index + 1, run.psaRemaining ?? 0))
    : null;
  const canRescue = open && !view?.reason && player && run.rules.rescue.enabled && !player.rescueUsed && player.rescueCredits > 0 &&
    player.used >= run.rules.rescue.fromTurn && player.score < run.rules.rescue.belowScore;
  const completed = !!player && !player.pending && (atFinish ||
    (player.used >= (run?.rules.maxTurns ?? 0) && availableDice === 0 && !normalDue && !waitingNormal && !extraRemaining));
  const canCheckDistribution = open && !!player && !player.result && !player.pending && !pending && !view?.reason &&
    !atFinish && availableDice === 0 && !dueDice &&
    (extraRemaining > 0 || (run?.rules.distribution.mode === "admin" && normalRemaining > 0));
  const hope = view?.hope;
  const hopePending = !!run?.hope && run.state === "settling" && !view?.resultFinal;
  const hopeOpen = run?.hope?.state === "open" && clock < run.hope.endsAt;
  const hopeOnSlot = hope?.slotId === selectedSlotId;
  function playHope(action: "prepare" | "roll") {
    if (!run || !hopeOnSlot) return;
    void operation(async current => {
      const animate = action === "roll" && !matchMedia("(prefers-reduced-motion: reduce)").matches;
      if (animate) {
        const map = playArea.current?.querySelector("[data-quest-map]");
        if (map) window.scrollBy({ top: map.getBoundingClientRect().bottom - innerHeight + 12, behavior: "instant" });
        setOverlay({ kind: "dice", title: "最後の一振り…", hopePhase: "rolling" });
      }
      try {
        const [result] = await Promise.all([
          questCall<{ prepared: boolean; die: number | null }>("playQuestHope", { runId: run.id, slotId: selectedSlotId, action }),
          animate ? wait(1250) : Promise.resolve(),
        ]);
        if (!current()) return;
        if (animate && result.die !== null) {
          setOverlay({ kind: "dice", title: "運命の出目は…", detail: "✧", hopePhase: "suspense" });
          await wait(700);
          if (!current()) return;
          setOverlay({ kind: "dice", title: `出目 ${result.die}`, detail: ["⚀", "⚁", "⚂", "⚃", "⚄", "⚅"][result.die - 1],
            speech: result.die >= 4 ? "耐えに昇格！" : "今回は保証", festive: result.die >= 4, hopePhase: "result" });
          await wait(1000);
          if (!current()) return;
        }
        await reload();
      } finally {
        if (animate && current()) setOverlay(null);
      }
    });
  }
  const categoryPrize = view?.categoryPrize;
  const prizeBenefit = categoryPrize?.prize;
  function receiveCategoryPrize(choice: "nanika_right" | "shipping" | "points") {
    if (!run || !categoryPrize || categoryPrize.choice) return;
    const prize = categoryPrize.prize;
    if (prize.kind === "shipping" && !window.confirm(choice === "shipping" ? `「${prize.name}」の発送を申し込みますか？`
      : `発送の代わりに${prize.conversionPoints}ptを受け取りますか？`)) return;
    void operation(async current => {
      await questCall("claimQuestCategoryPrize", { runId: run.id, slotId: selectedSlotId, choice });
      if (current()) await reload();
    });
  }
  const settling = !!run && !player?.result && (run.state !== "published" || clock >= run.endsAt);
  const progressGauge = run && player && <div className={styles.gradeProgress}>
    <div className={styles.meter} role="meter" aria-label="実績の星務達成率" aria-valuenow={questPercent(player.score, run.rules)} aria-valuemin={0} aria-valuemax={100}>
      <span className={styles.progressFill} style={{ width: `${questPercent(questTile(player.tileId).progress, run.rules)}%` }} />
      <span className={styles.levelFill} style={{ width: `${questPercent(player.score, run.rules) - questPercent(questTile(player.tileId).progress, run.rules)}%` }} />
    </div>
  </div>;
  const psaStatus = run && player && !!reward?.winnerCount && <div className={styles.psaPanel}>
    <Image src="/quest/psa-fragment.png" alt="" width={42} height={42} />
    <strong>{rewardIssued ? `${rewardLabel}を獲得` : player.presentReward?.status === "pending" ? "報酬の発行は管理者の確認待ちです" : player.psaReserved
      ? `プレゼント枠を確保済み${settling ? " · 結果確定後に付与" : ""}` : rankedPsa ? `プレゼントのかけら ${player.psaFragments ?? 0}個` : `プレゼントのかけら ${player.psaFragments ?? 0}／${PSA_FRAGMENT_TARGET}`}</strong>
    {!rankedPsa && !rewardIssued && <div className={styles.fragmentCollection} aria-hidden="true">
      {Array.from({ length: PSA_FRAGMENT_TARGET }, (_, index) =>
        <Image key={index} src="/quest/psa-fragment.png" alt="" width={24} height={24}
          data-filled={player.psaReserved || index < (player.psaFragments ?? 0)} />)}
    </div>}
    {rewardIssued && benefit?.kind === "shipping" ? <div>
      {player.presentReward?.status === "claimed" ? <><p>発送申請を受け付けました。</p><Link href="/my-reward">受取画面へ</Link></> :
        <button type="button" disabled={busy} onClick={() => void operation(async current => {
          if (!window.confirm(`「${benefit.name}」の発送を申し込みます。費用は0ptです。`)) return;
          await questCall("claimQuestPresentShipping", { runId: run.id, confirmed: true });
          if (!current()) return;
          await reload(); if (current()) setStatus("発送申請を受け付けました。");
        })}>発送を申し込む</button>}
    </div> : rewardIssued ? <Link href="/nanika-gacha">{rewardLabel}を使う</Link>
      : rankedPsa ? <small>{fragmentsForfeited ? `${fragmentLoss}で、この枠のかけらは失効しました。`
        : player.presentReward?.status === "pending" ? "管理者へ報酬の発行状況を確認してください。"
        : player.result ? "今回は報酬の対象外でした。"
        : `終了時に共通かけらの多い方から${reward.winnerCount}人に${rewardLabel}。${fragmentLoss}でこの枠の分だけ失効します。`}</small>
      : player.psaReserved ? !settling && <small>{fragmentLoss}で失効しなかった場合は、開催終了後に付与されます。</small>
      : <small>{fragmentsForfeited ? `${fragmentLoss}で、かけらとプレゼント枠が失効しました。`
        : player.result || completed || settling ? "プレゼント枠は未確保です。"
        : !(run.psaRemaining ?? 0) ? "プレゼント枠が埋まり、かけらの出現は終了しました。"
        : `プレゼント残り ${run.psaRemaining}枠 · ${fragmentLoss}で失効`}</small>}
  </div>;
  const distributionNotice = run && <p className={styles.notice} aria-live="polite">
    {run.state !== "published" || clock >= run.endsAt ? "この開催のサイコロ配布は終了しました。"
      : run.rules.distribution.mode === "admin" ? (run.adminReleased ?? 0) >= run.rules.maxTurns
        ? "この開催のサイコロはすべて配布済みです。" : "次のサイコロは開催者の指定で配布されます。"
      : nextRelease ? `次のサイコロ付与：${formatJstDateTime(new Date(nextRelease.at))}（${nextRelease.count}個・日本時間）`
      : "予定されていたサイコロの配布はすべて完了しました。"}
  </p>;
  const runActions = run && <>
    {!uid && <Link href="/login">ログインして参加条件を確認する</Link>}
    {uid && !player && archiveId && <p>この開催回へのあなたの参加記録はありません。</p>}
    {selecting && player && <Link href={`/quest/play/${encodeURIComponent(run.id)}`} prefetch={false} className={styles.playLink}>この開催でゲームを開く</Link>}
    {selecting && !player && <Link href={`/quest/play/${encodeURIComponent(run.id)}`} prefetch={false} className={styles.playLink}>ゲーム画面を見学する</Link>}
    {uid && !player && !archiveId && <>{view?.reason && <p className={styles.small}>{view.reason}</p>}
      <button type="button" className={styles.primary} disabled={busy || !open || !!view?.reason} onClick={() => void operation(async current => {
        await questCall("joinQuest", { runId: run.id });
        if (!current()) return;
        if (selecting) router.push(`/quest/play/${encodeURIComponent(run.id)}`);
        else { await reload(); if (current()) setStatus("参加を保存しました。この開催回の続きから遊べます。"); }
      })}>参加条件を確認して、この回に参加する</button></>}
  </>;
  const runInformation = run && <section className={`${styles.panel} ${selecting ? styles.runCard : ""}`}>
    {selecting ? <div className={styles.runIntro}>
      <Image className={styles.runThumbnail} src={run.thumbnail} alt="" width={900} height={600} unoptimized />
      <div>
        <h2>{run.title}</h2>
        <p className={styles.small}>{formatJstDateTime(new Date(run.startsAt))} 〜 {formatJstDateTime(new Date(run.endsAt))}</p>
        <div className={styles.runActions}>
          {runActions}
        </div>
      </div>
    </div> : <>
      {!gameMode && <h2>{run.title}</h2>}
      {runActions}
    </>}
    {!open && !archiveId && (!gameMode || !player) && <p className={styles.small}>{clock < run.startsAt ? "開催開始前です。" : run.state === "settling" ? "結果を集計しています。" : "開催は終了しました。"}</p>}
    <details className={styles.runDetails}>
      <summary>開催情報・参加条件</summary>
      {run.description && <p className={styles.runDescription}>{run.description}</p>}
      {!selecting && <p className={styles.small}>{formatJstDateTime(new Date(run.startsAt))} 〜 {formatJstDateTime(new Date(run.endsAt))}</p>}
      <p>公開範囲：{run.publicFlags.includes("public") ? "全体公開" : run.publicFlags.includes("limited") ? "限定公開" : "対象者限定"}</p>
      <p>参加条件：{run.publicFlags.filter(flag => flag !== "public").map(flag => questFlags[flag]).join(" ／ ") || "どなたでも参加できます"}</p>
      <p>追加報酬：{reward?.winnerCount ? `${rewardLabel}を${rankedPsa ? "アカウント共通のかけら順位の上位" : "有効な予約の"}${reward.winnerCount}人へ` : "この開催は追加報酬なし"}。</p>
      {!!reward?.winnerCount && <p className={styles.small}>{rankedPsa ? `${fragmentLoss}で、該当する枠のかけらだけが失効します。` : "旧開催の先着制と既存の予約・発行を保持します。"}</p>}
      {run.publicFlags.includes("x_account_match") && <p className={styles.small}>登録済みXアカウントと一致する行数で最大3枠（3行以上は3枠）。同じ行の複数ハンドルは1枠分です。</p>}
      {archiveId && (run.publicFlags.includes("limited") || !run.publicFlags.includes("public")) && <p className={styles.small}>限定開催のアーカイブ用ID：{run.id}</p>}
      {selecting && <button type="button" disabled={busy} onClick={() => void operation(reload)}>進捗を更新</button>}
      <details><summary>サイコロの配布と評価</summary>
        {!archiveId && distributionNotice}
        <p>通常サイコロ：各プレイ枠で独立して受け取り・消費します。{run.rules.distribution.mode === "admin" ? `開催者が配布します。１枠最大${run.rules.maxTurns}個。` : run.rules.distribution.mode === "daily"
          ? `日本時間${run.rules.distribution.dailyStartHourJst}時の切り替えごとに１個。通算${run.rules.maxTurns}個までです。` : run.rules.distribution.mode === "interval"
          ? `${run.rules.distribution.intervalHours ?? 24}時間ごとに${run.rules.distribution.intervalCount ?? 1}個追加します。通算${run.rules.maxTurns}個までです。` : `以下の日時に指定した個数を配布します。`}</p>
        {run.rules.distribution.mode === "schedule" && <ol>{questDiceBatches(run.rules.distribution.releaseAt).map(({ at, count }) => <li key={at}>{formatJstDateTime(new Date(at))} · {count}個</li>)}</ol>}
        <p>星ポイント{run.rules.levelPoints}ごとにレベルアップ。評価は、進んだマスとレベルで決まります。</p>
        <p>{quotaMode ? `プレイ枠ごとの評価点を基準に、アド以上が最低${run.rules.upperSeats ?? 0}枠、保証以下が最低${run.rules.lowerSeats ?? 0}枠となるよう不足分だけ補います。爆アドはアド以上に含みます。保証が不足した場合は低い点数から変更しますが、爆アドとアド以上の最低数は守ります。枠数不足時はアド以上を優先し、保証の最低数は小径より優先します。同点は固定順です。`
          : `「耐え」は${run.rules.middleMin}点、「アド」は${run.rules.upperMin}点から。`}「爆アド」には、星見の塔の{run.rules.topMinProgress - questTile("s4-00").progress}マス目とLv.{run.rules.topMinLevel}への到達が必要です。</p>
      </details>
    </details>
    {!selecting && <button type="button" disabled={busy} onClick={() => void operation(reload)}>進捗を更新</button>}
  </section>;
  return <main className={`${styles.page} ${gameMode ? styles.gamePage : ""}`}>
    <nav className={styles.nav}>
      {rankingOnly && run && <Link href={`/quest/play/${encodeURIComponent(run.id)}?slot=${selectedSlotId}`} prefetch={false}>開催回トップ</Link>}
      {!gameMode && !rankingOnly && <Link href="/" prefetch={false}>トップ</Link>}
      <Link href="/quest" prefetch={false}>開催回を選ぶ</Link>
      <Link href="/quest/guide" prefetch={false}>遊び方</Link>
      {!rankingOnly && <Link href={`/quest/ranking?slot=${selectedSlotId}`} prefetch={false}>ランキング</Link>}
      {!gameMode && !rankingOnly && <Link href="/quest/archive" prefetch={false}>アーカイブ</Link>}
    </nav>
    {(!rankingOnly || !uid || !run) && <h1>{archiveId ? "過去の星務報告書" : rankingOnly ? "星務進捗ランキング" : gameMode ? run?.title ?? "ゆめつきクエスト" : "開催回を選ぶ"}</h1>}
    {(!player || rankingOnly || selecting) && <>
      {error && <p role="alert" className={styles.error}>{error}</p>}
      <p role="status" aria-live="polite">{status}</p>
    </>}
    {loading && <p role="status">開催と保存済みの進行を読み込んでいます…</p>}
    {!loading && !run && <p className={styles.notice}>現在表示できる開催はありません。{gameMode ? "開催回を確認して選び直してください。" : "限定公開の専用コードを受け取った方は、下の欄で解放してください。"}</p>}
    {selecting && !loading && uid && (!run || (!player && run.publicFlags.includes("limited"))) &&
      <form className={`${styles.panel} ${styles.form}`} onSubmit={event => {
        event.preventDefault();
        void operation(async () => { await questCall("unlockQuest", { code }); setCode(""); await reload(); });
      }}>
        <label>開催回の専用コード<input value={code} onChange={event => setCode(event.target.value)} maxLength={100} autoComplete="off" required /></label>
        <button disabled={busy || !code.trim()}>専用コードで解放する</button>
        <p className={styles.small}>コードを入力しても、サブスク・的中・Xアカウントなどの参加条件は別途確認されます。</p>
      </form>}
    {run && <>
      {!gameMode && !rankingOnly && runInformation}
      {rankingOnly && !uid && <Link href="/login">ログインしてランキングを見る</Link>}
      {player && !rankingOnly && !selecting && <>
        {categoryPrize && <section className={styles.panel}>
          <h2>{selectedSlotId}枠目のカテゴリ賞品</h2>
          {error && <p role="alert" className={styles.error}>{error}</p>}
          <p>{categoryPrize.prize.kind === "nanika_right"
            ? NANIKA_TIERS.find(tier => tier.id === (prizeBenefit?.kind === "nanika_right" ? prizeBenefit.tier : undefined))?.label
            : categoryPrize.prize.kind === "shipping" ? categoryPrize.prize.name : `${categoryPrize.prize.points}pt`}</p>
          {categoryPrize.choice ? <p role="status">{categoryPrize.choice === "shipping" ? "発送を申し込みました。" :
            categoryPrize.choice === "points" ? "ポイント受取済み" : "ガチャの当選権利を受取済み"}</p>
            : categoryPrize.prize.kind === "shipping" ? <>
              <button type="button" className={styles.primary} disabled={busy} onClick={() => receiveCategoryPrize("shipping")}>発送を申し込む</button>
              <button type="button" disabled={busy} onClick={() => receiveCategoryPrize("points")}>{categoryPrize.prize.conversionPoints}ptに変換</button>
            </> : <button type="button" className={styles.primary} disabled={busy} onClick={() => receiveCategoryPrize(categoryPrize.prize.kind)}>賞品を受け取る</button>}
        </section>}
        <section className={`${slotCount > 1 ? styles.panel : styles.singleSlotSummary} ${styles.slotSummary}`} aria-label="プレイ枠と共通かけら">
          <h2>プレゼントのかけら 合計{view?.sharedFragments ?? player.psaFragments ?? 0}個</h2>
          {slotCount > 1 && <div className={styles.slotTabs} role="tablist" aria-label="プレイ枠を選ぶ" onKeyDown={event => {
            if (allowedSlots < 1 || !["ArrowRight", "ArrowLeft", "Home", "End"].includes(event.key)) return;
            event.preventDefault();
            const target = event.key === "Home" ? 1 : event.key === "End" ? allowedSlots :
              (selectedSlotId - 1 + (event.key === "ArrowRight" ? 1 : -1) + allowedSlots) % allowedSlots + 1;
            switchSlot(target);
          }}>
            {questSlots.slice(0, slotCount).map(slot => <button key={slot.id}
              ref={element => { tabs.current[slot.id - 1] = element; }} id={`${panelId}-slot-${slot.id}`} role="tab" type="button"
              data-slot={slot.id} aria-selected={selectedSlotId === slot.id} aria-controls={`${panelId}-play`}
              tabIndex={selectedSlotId === slot.id ? 0 : -1} disabled={busy || !!overlay || !!frames.length || slot.id > allowedSlots}
              onClick={() => switchSlot(slot.id)}>{slot.id}/{slotCount} {slot.color}の旅</button>)}
          </div>}
          <p className={styles.slotCurrent}><strong>現在：{selectedSlotId}枠目（{identity.color}）</strong><span>この枠のかけら{player.psaFragments ?? 0}個</span></p>
          {view?.reason && <p className={styles.error} role="alert">{view.reason} 進行は保持されています。</p>}
          {slotCount > 1 && <details className={styles.small}><summary>かけらの内訳・枠のルール</summary>
            <p>{view?.slots?.map(slot =>
              `${slot.slotId}枠目（${questSlots.find(item => item.id === slot.slotId)?.color ?? ""}）：${slot.psaFragments}個`).join(" ／ ")}</p>
            <p>位置・サイコロ・分岐・救済・結果は枠ごと。{fragmentLoss}で、該当する枠のかけらだけが失効します。</p>
          </details>}
        </section>
        <div className={gameMode ? styles.gameLayout : undefined} id={`${panelId}-play`} role={slotCount > 1 ? "tabpanel" : undefined} aria-labelledby={slotCount > 1 ? `${panelId}-slot-${selectedSlotId}` : undefined}>
          <details className={styles.gradeCard} aria-label="星務評価" open={!gameMode}>
            <summary>星務の詳細</summary>
            <p>{player.result ? hopePending ? "通常プレイ結果" : "最終グループ" : "現在の星務評価"}</p>
            <strong className={styles.gradeTitle}>{grade && questGroups[grade]}</strong>
            {!player.result && <small>最終評価は開催終了後に確定します。</small>}
            {evaluation?.naturalGroup === "lower" && grade === "middle" && player.rescueUsed && <p>月明かりの小径で「耐え」に昇格しました。</p>}
            <ol className={styles.gradeTrack} aria-label="星務評価の４グループ">
              {rankOrder.map((group, index) => <li key={group} data-grade={group} data-cleared={index < gradeIndex}
                aria-current={group === grade ? "step" : undefined}>{questGroups[group]}</li>)}
            </ol>
            {!gameMode && <>
              <p className={styles.gradeLevel}>レベル <strong>Lv.{player.level}／上限Lv.{levelLimit}</strong>（星ポイント {player.starPoints}／{(levelLimit - 1) * run.rules.levelPoints}）{player.level >= levelLimit && " 上限到達"}</p>
              <p>星務達成率（{player.result ? "確定実績" : "実績"}） <strong>{questPercent(player.score, run.rules)}%</strong>
                <span>使用 <strong>{player.used}／{run.rules.maxTurns}回</strong></span></p>
              {progressGauge}
            </>}
            {journeyOpen && nextGrade && nextGrade !== "top" && <p className={styles.gradeGoal}>
              次は <strong>{questGroups[nextGrade]}</strong> まであと <strong>{nextScore}点</strong>
              <small>到達点を伸ばそう。{player.level < levelLimit && run.rules.levelScore > 0 && nextScore !== null && <>レベルでも１つ上がるごとに＋{run.rules.levelScore}点。</>}</small>
            </p>}
            {journeyOpen && nextGrade === "top" && <div className={styles.gradeGoal}>
              <p>次は <strong>{questGroups.top}</strong></p>
              <ul>
                <li>{Number(player.tileId[1]) === 4 && questTile(player.tileId).progress >= run.rules.topMinProgress ? "✓" : "○"} 星見の塔・{run.rules.topMinProgress - questTile("s4-00").progress}マス目に到達</li>
                <li>{player.level >= run.rules.topMinLevel ? "✓" : "○"} Lv.{run.rules.topMinLevel}
                  {player.level < run.rules.topMinLevel && `まで星ポイントあと ${(run.rules.topMinLevel - 1) * run.rules.levelPoints - player.starPoints}`}</li>
              </ul>
            </div>}
            {journeyOpen && grade === "top" && <p>「爆アド」に到達しました。</p>}
            {!player.result && !journeyOpen && <p>最終グループは開催終了後に確定します。</p>}
            {goalDistance !== null && <p className={styles.gradeForecast}>
              {goalDistance === 0 ? <strong>星見の塔のゴールに到着</strong> : <>
                ゴールまで <strong>最短あと{goalDistance}マス</strong>
                <small>ワープが決まった場合を含む盤面上の距離</small>
              </>}
            </p>}
            {!quotaMode && likely && counts && forecast && <div className={styles.gradeForecast}>
              <p>終了見込み <strong>{questGroups[likely]}</strong>
                <small>配布予定のサイコロで遊んだ場合の目安です。</small></p>
              <details><summary>見込みの試算条件</summary>
                <p>受け取り済み・配布予定のサイコロで遊んだ場合の目安です。今後の管理者による追加配布は含みません。</p>
              </details>
            </div>}
            {!gameMode && scoreChange && <p className={styles.scoreChange}>{scoreChange}</p>}
            <details>
              <summary>評価点の内訳</summary>
              <p>実績の評価点：{player.score}点</p>
              <p className={styles.meterKey}><span>到達 {questTile(player.tileId).progress}点</span><span>レベル {(player.level-1)*run.rules.levelScore}点</span></p>
              <p>{player.level >= levelLimit ? "レベル上限に到達しました。星ポイントは引き続き記録されます。"
                : `次のレベルまで星ポイント ${run.rules.levelPoints - player.starPoints % run.rules.levelPoints}`}</p>
              {forecast && <p>終了時の達成率の目安：{questPercent(forecast.low, run.rules)}〜{questPercent(forecast.high, run.rules)}%</p>}
              <p>受け取り済み 通常{player.normalGranted}個{(run.rules.extraTurns ?? 0) > 0 && `・追加${player.extraGranted ?? 0}個`} ／ 配布待ちの受け取り分 {dueDice}個 ／ 今振れる分 {canRoll ? availableDice : 0}個</p>
              {player.result && <div className={styles.notice}>
                <p>到達マス {questPositionLabel(player.result.tileId, run.rules.boardVersion)} ／ Lv.{player.result.level} ／ 使用{player.result.used}回</p>
                {player.result.rescueUsed && <p>月明かりの小径を利用しました。</p>}
                {player.result.hopePromoted && <p>ニブイチの希望で「保証」から「耐え」に昇格しました。</p>}
                <p>旅の記念：{player.souvenirs.map(value => value === "starflower" ? "星咲きの花" : `第${value.slice(-1)}舞台への到達`).join("、") || "書斎で受けた星務"}</p>
              </div>}
              <p>星渡りの抜け道：{player.shortcut === "tracking" ? `１・２が５回続くと開放（${player.originalRolls.length}／５回）`
                : player.shortcut === "missed" ? "今回は条件に届きませんでした" : player.shortcut === "used" ? "使用済み" : player.shortcut === "declined" ? "今回は見送りました" : "扉が開いています"}</p>
            </details>
          </details>
          {gameMode && run.hope && run.hope.state !== "closed" && <details className={styles.gradeCard}>
            <summary>ニブイチの希望について</summary>
            {run.hope.startsAt !== undefined && <p>開始予定 {formatJstDateTime(new Date(run.hope.startsAt))} · 通常集計後に開始</p>}
            <p>締切 {formatJstDateTime(new Date(run.hope.endsAt))}</p>
            <p>全枠が「保証」の人、または3枠すべてで遊んで「耐え」1枠・「保証」2枠だった人から、下位の{run.hope.challengerLimit}人までが対象です。同点が境目をまたぐ場合、その同点の人は対象外です。</p>
            <p>対象者は盤面から1回だけ挑戦できます。1〜3は「保証」のまま、4〜6は「耐え」に昇格します。</p>
          </details>}
        <div ref={playArea} className={styles.playArea}>
          {gameMode && <section className={`${styles.questOperation} ${styles.progressSummary}`} aria-label="現在の星務">
            <div className={styles.progressHeading}>
              <p className={styles.operationGrade}>{player.result ? `${hopePending ? "通常プレイ結果" : "最終グループ"}：${questGroups[grade!]}` : `${quotaMode ? "評価点の目安" : "現在"}：${questGroups[grade!]}`}</p>
              <strong>実績 {questPercent(player.score, run.rules)}%</strong>
            </div>
            {progressGauge}
            <div className={styles.progressNumbers}>
              <span>Lv.{player.level}／{levelLimit}{player.level >= levelLimit && " MAX"}</span>
              <span>星ポイント {player.starPoints}／{(levelLimit - 1) * run.rules.levelPoints}</span>
            </div>
          </section>}
          <QuestBoard key={`${run.id}:${selectedSlotId}:${boardFocus}`} slotId={selectedSlotId} player={player} version={run.rules.boardVersion} frames={frames} overlay={overlay} tileReward={tileReward} workday={workday} legacyRescue={run.rules.rescue.enabled} hopeFlowers={hopeOpen && hopeOnSlot && !!hope?.prepared && !hope.die} psaAvailable={open && !view?.reason && (rankedPsa ? !!run.rules.psaLimit : (run.psaRemaining ?? 0) > 0) && !player.psaReserved && !fragmentsForfeited}>
            {error && !categoryPrize && <p role="alert" className={styles.error}>{error}</p>}
            <div role="status" aria-live="polite" className={styles.playFeedback}>
              {status && <><strong>{run.rules.workCalendar ? "今日の勤務結果" : "今回の結果"}</strong><p>{status}</p></>}
            </div>
            {gameMode && scoreChange && <p className={styles.scoreChange}>{scoreChange}</p>}
            {hope && !archiveId && (hopeOpen || hope.die) && <section className={styles.hopeCard} aria-label="ニブイチの希望">
              <h3>ニブイチの希望</h3>
              {hopeOnSlot ? hope.die ? <p role="status">
                出目 {hope.die} · {hope.die >= 4 ? "おめでとう！「保証」から「耐え」に昇格しました！" : "今回は「保証」で終了です。"}
              </p> : <>
                <p>締切 {formatJstDateTime(new Date(run.hope!.endsAt))} · 4〜6で「耐え」に昇格</p>
                <button type="button" className={styles.primary} disabled={busy}
                  onClick={() => playHope(hope.prepared ? "roll" : "prepare")}>
                  {hope.prepared ? "最後のサイコロを振る" : "ニブイチの希望に挑む"}
                </button>
              </> : <p>{hope.slotId}枠目で{hope.die ? "挑戦結果を確認" : "挑戦"}できます。</p>}
            </section>}
            <div className={styles.questOperation} aria-label="星務の操作">
              {pending && !busy && !archiveId && <div className={styles.notice}>
                <p>前の操作の結果を確認できませんでした。</p>
                <button type="button" disabled={busy || !!view?.reason} onClick={() => void act(pending.action, pending)}>前回の結果を確認</button>
              </div>}
              {!gameMode && <p className={styles.operationGrade}>{player.result ? `${hopePending ? "通常プレイ結果" : "最終グループ"}：${questGroups[grade!]}` : `現在：${questGroups[grade!]}`}</p>}
              {!player.result && !settling && open && !completed && nextGrade && <div className={styles.operationGoal}>
                {nextGrade !== "top" ? <strong>{questGroups[nextGrade]}まであと{nextScore}点</strong> : <>
                  <strong>{questGroups.top}へ：</strong>
                  <span>{Number(player.tileId[1]) === 4 && questTile(player.tileId).progress >= run.rules.topMinProgress ? "✓" : "○"} 塔{run.rules.topMinProgress - questTile("s4-00").progress}マス目</span>
                  <span>{player.level >= run.rules.topMinLevel ? "✓" : "○"} Lv.{run.rules.topMinLevel}</span>
                </>}
              </div>}
              {quotaMode && !player.result && <p className={styles.small}>最低人数の不足分は開催終了時に補います。</p>}
              <p className={styles.operationCounts}>使用<strong>{player.used}／{run.rules.maxTurns}回</strong> · 振れる<strong>{canRoll ? availableDice : 0}個</strong></p>
              {(run.rules.extraTurns ?? 0) > 0 && <p className={styles.small}>
                基本{run.rules.maxTurns}回・追加上限{run.rules.extraTurns}回 ／ 追加受取{player.extraGranted ?? 0}個
                {!!player.nibuichiExtraDates?.length && `（ニブイチ的中分 ${player.nibuichiExtraDates.length}個）`}
                {player.used > run.rules.maxTurns && ` ／ 追加${player.used - run.rules.maxTurns}回を使用`}
              </p>}
              {!pending && (player.result ? <p className={styles.completion}>{hopePending ? "通常プレイは終了しました。" : "結果が確定しました。"}</p>
                : settling ? <p className={styles.completion}>結果を集計中</p>
                : clock < run.startsAt ? <p>開催開始前です。</p>
                : !player.pending && completed ? <p className={styles.completion}>{questTile(player.tileId).kind === "finish"
                  ? `星見の塔に到着 · 現在は${questGroups[grade!]}`
                  : (run.rules.extraTurns ?? 0) > 0
                    ? `${run.rules.maxTurns}回の基本分を完了${player.used < questTurnLimit(run.rules) ? " · 追加配布があれば開催終了まで続けられます" : ""} · 現在は${questGroups[grade!]}`
                    : `${run.rules.maxTurns}回の旅を完了 · 現在は${questGroups[grade!]}`}</p> : null)}
              {psaStatus}
            </div>
              {!archiveId && (canRoll || pending?.action === "roll") && <div className={styles.diceControls}>
                <div className={styles.diceResult} aria-live="polite">
                  <span className={`${styles.dice} ${busy && pending?.action === "roll" && confirmedDie === null ? styles.rolling : ""}`} aria-hidden="true">
                    {pending?.action === "roll" ? confirmedDie ?? (busy ? "★" : "?") : player.lastDie ?? "✧"}
                  </span>
                  <span>{pending?.action === "roll" ? confirmedDie !== null ? `出目 ${confirmedDie}` : busy ? checking ? "確認中" : "抽選中" : "出目は未確認" : player.lastDie ? `出目 ${player.lastDie}` : "星のサイコロ"}</span>
                </div>
                {(!pending || busy) && <button className={styles.primary} disabled={busy || !!pending || !canRoll} onClick={() => void act("roll")}>星のサイコロを振る</button>}
              </div>}
            <div className={styles.questOperation}>
              {dicePreview && <QuestDicePreview previews={dicePreview} slotId={selectedSlotId} psaEnabled={!!run.rules.psaLimit && !rankedPsa} />}
              {!archiveId && !pending && !completed && !settling && !!dueDice && <button disabled={busy || !open || !!view?.reason} onClick={() => void act("sync")}>サイコロ{dueDice}個を受け取る</button>}
              {!archiveId && !pending && open && player.pending?.kind === "branch" && <div className={styles.notice}><h3>進む道を選ぶ</h3><p>出目{player.lastDie}の残り{player.pending.steps}歩。同じターンを再開します。</p>
                <button disabled={busy || !!view?.reason} onClick={() => void act("bridge")}>星の橋へ（塔を目指す）</button>
                <button disabled={busy || !!view?.reason} onClick={() => void act("flower")}>巡る花壇へ（{run.rules.boardVersion === "quest-board-v3" ? "７つの花から星門を引く" : "星を集める"}）</button>
              </div>}
              {!archiveId && !pending && open && player.pending?.kind === "shortcut" && <div className={styles.notice}><h3>抜け道を使う／見送る</h3>
                <button disabled={busy || !!view?.reason} onClick={() => void act("shortcut-use")}>抜け道を使って庭へ進む</button>
                <button disabled={busy || !!view?.reason} onClick={() => void act("shortcut-skip")}>今回は見送る</button>
              </div>}
              {!pending && !completed && !settling && open && !player.result && !player.pending && !canRoll && !dueDice &&
                <div className={styles.diceWaiting}>
                  <span>{waitingNormal && nextRelease ? `次の通常サイコロは${formatJstDateTime(new Date(nextRelease.at))}（${nextRelease.count}個・日本時間）`
                    : waitingNormal ? "次の通常配布をお待ちください。"
                    : extraRemaining > 0 ? "追加サイコロの配布をお待ちください。"
                    : "予定されていたサイコロの配布はすべて完了しました。"}</span>
                  {canCheckDistribution && <button type="button" disabled={busy || !!overlay || !!frames.length}
                    onClick={() => void operation(reload)}>配布を確認</button>}
                </div>}
            </div>
          </QuestBoard>
        </div>
        </div>
          {run.rules.rescue.enabled && <details className={styles.panel} open={!gameMode}><summary>月明かりの小径</summary>
            <p>最終評価が「保証」の場合、「耐え」に引き上げます。{quotaMode && "保証の最低人数を補う場合は、そちらが優先されます。"}</p>
            {run.rules.rescue.enabled ? <>
              <p>この回の利用条件：{run.rules.rescue.fromTurn}回使用後、評価点{run.rules.rescue.belowScore}未満。救済権利を持つ枠が１開催に１回使えます。</p>
              <p>救済権利：残り{player.rescueCredits} ／ {player.rescueUsed ? "小径は開通済みです" : "未使用"}</p>
              <p>付与元：{[...(run.rules.rescue.adminEnabled ? ["管理者付与"] : []),
                ...run.rules.rescue.eventSources.map(source => source === "nibuichi" ? "ニブイチの的中" : "狙い撃ちの勝利")].join("、") || "設定なし"}</p>
              <button disabled={busy || !!pending || !canRescue} onClick={() => void act("rescue")}>救済権利で小径を開く</button>
              {open && run.rules.rescue.eventSources.length > 0 && !player.rescueUsed && <form className={styles.form} onSubmit={event => {
                event.preventDefault();
                void operation(async current => {
                  await questCall("claimQuestEventRescue", { runId: run.id, slotId: selectedSlotId,
                    source: run.rules.rescue.eventSources.includes(eventSource as "nibuichi" | "neraiuchi") ? eventSource : run.rules.rescue.eventSources[0], eventId });
                  if (!current()) return;
                  await reload(); if (current()) setStatus("勝利結果と救済の付与状況を確認しました。");
                });
              }}>
                <label>救済対象の企画<select value={run.rules.rescue.eventSources.includes(eventSource as "nibuichi" | "neraiuchi") ? eventSource : run.rules.rescue.eventSources[0]}
                  onChange={event => setEventSource(event.target.value)}>{run.rules.rescue.eventSources.map(source => <option key={source} value={source}>{source === "nibuichi" ? "ニブイチ" : "狙い撃ち"}</option>)}</select></label>
                <label>ニブイチの対象日（YYYY-MM-DD）／狙い撃ちの企画ID<input required value={eventId} onChange={event => setEventId(event.target.value)} maxLength={128} /></label>
                <button disabled={busy || !!pending || !!view?.reason}>勝利結果を確認して救済を受け取る</button>
                <p className={styles.small}>開催期間中に結果が確定した企画が対象です。</p>
              </form>}
            </> : <p>この開催ではイベント勝利・管理者付与の救済はありません。花壇の救済出口と星渡りの抜け道は盤面のルールとして利用できます。</p>}
          </details>}
      </>}
      {gameMode && !player && <>
        <QuestBoard key={run.id} player={null} version={run.rules.boardVersion}>
          <p className={styles.small}>見学中 · 舞台を切り替えて盤面を見られます。</p>
        </QuestBoard>
        <Link href={`/quest/ranking?slot=${selectedSlotId}`} prefetch={false} className={styles.playLink}>星務進捗ランキングを見る</Link>
      </>}
      {gameMode && runInformation}
      {!player && !rankingOnly && !selecting && !gameMode && <QuestBoard player={null} version={run?.rules.boardVersion ?? "quest-board-v3"} />}
      {uid && !selecting && (!gameMode || player) && <QuestRanking key={`${run.id}:${selectedSlotId}:${player?.version ?? 0}`} slotId={selectedSlotId} run={run} archive={!!archiveId} compact={gameMode} />}
      {run.summary && <section className={styles.panel}><h2>開催全体の星務報告</h2>
        <p>参加アカウント {run.summary.accounts ?? run.summary.total}人 ／ 全プレイ {run.summary.plays ?? run.summary.total}枠 ／ {run.rules.maxTurns}回{(run.rules.extraTurns ?? 0) > 0 ? "以上" : ""}使用 {run.summary.completed}枠</p>
        <div className={styles.report}><table><thead><tr><th>グループ</th><th>全プレイ枠</th><th>{run.rules.maxTurns}回{(run.rules.extraTurns ?? 0) > 0 ? "以上" : ""}使用枠のみ</th></tr></thead><tbody>
          {rankOrder.map(group => <tr key={group}><th>{questGroups[group]}</th>
            <td>{run.summary!.groups[group]}枠</td><td>{run.summary!.completedGroups[group]}枠</td></tr>)}
        </tbody></table></div>
        <p>第３舞台到達 {run.summary.stages["3"]}枠 ／ 第４舞台到達 {run.summary.stages["4"]}枠（途中で戻った枠も含む到達実績）</p>
      </section>}
    </>}
    {!loading && error && <button disabled={busy} onClick={() => void operation(reload)}>再読み込み</button>}
  </main>;
}
