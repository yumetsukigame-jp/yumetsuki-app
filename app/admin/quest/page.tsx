"use client";

import Image from "next/image";
import Link from "next/link";
import { useEffect, useRef, useState } from "react";
import { onAuthStateChanged } from "firebase/auth";
import { collection, getDocs, query, where } from "firebase/firestore";
import { getDownloadURL, ref } from "firebase/storage";
import { auth, db, storage } from "@/firebase";
import { formatJstDateTime, parseJstDateTime } from "@/app/lib/dateTime";
import { questCall, questError, questFlags, questGroups } from "@/app/lib/quest";
import { GACHA_EVENT_FOLDER, GACHA_REGULAR_FOLDER, LEGACY_GACHA_FOLDER } from "@/app/lib/imageFolders";
import type { QuestCategoryPrizes, QuestDraft, QuestFlag, QuestGroup, QuestPublicRun, QuestRules, QuestSimulation } from "@/functions/src/quest/types";
import { QUEST_MENU_LABELS, type QuestMenuAccess, type QuestMenuMode } from "@/functions/src/quest/menu";
import { questDiceBatches, questNormalReleased } from "@/functions/src/quest/distribution";
import { validateQuestThumbnail } from "@/functions/src/quest/config";
import { QUEST_LEVEL_LIMIT } from "@/functions/src/quest/level";
import { NANIKA_TIERS, type NanikaTier } from "@/functions/src/nanikaGachaTypes";
import { questRewardLabel, questPresentReward } from "@/functions/src/quest/rewards";
import styles from "@/components/quest/quest.module.css";

const numericFields = {
  stepStarPoints: "１歩あたりの星ポイント", levelPoints: "１レベル上がる星ポイント",
  levelScore: "レベル上昇ごとの評価加点", percentMax: "達成率100%に相当する評価点",
  percentDecimals: "達成率の小数桁（０〜２）", middleMin: "中間の下限評価点",
  upperMin: "上位の下限評価点", topMinProgress: "最上位の塔進捗点（59〜66）", topMinLevel: "最上位の必要レベル",
} as const;
type Numeric = keyof typeof numericFields;
const recommendedNumbers: Record<Numeric, number> = {
  stepStarPoints: 1, levelPoints: 12, levelScore: 2, percentMax: 80, percentDecimals: 1,
  middleMin: 52, upperMin: 68, topMinProgress: 66, topMinLevel: 6,
};
type CategorySettings = { revision: number; prizes: QuestCategoryPrizes };
type AdminRun = QuestPublicRun & { categoryPrizes?: CategorySettings | null; xAccountList: string[]; simulation: QuestSimulation[] | null; simulatedVersion: number | null };
type HopeList = { items: { displayName: string; slotId: number; score: number; playScore?: number; die: number | null }[]; nextCursor: string | null };
type Listing = { items: AdminRun[]; nextCursor: string | null };
type BulkRequest = { runId: string; grantId: string; count: number; reason: string; expectedTotal: number; kind?: "normal" | "extra" };
type DeleteRequest = { runId: string; version: number; title: string; confirmed: true };
const runStates = { draft: "下書き", published: "公開中", settling: "集計中", archived: "アーカイブ", deleting: "削除中" };
const deleteKey = () => `quest-delete-request:${auth.currentUser?.uid}`;
function savedDeleteRequest(): DeleteRequest | null {
  try {
    if (!auth.currentUser) return null;
    const value = JSON.parse(localStorage.getItem(deleteKey()) ?? "null");
    return value && /^[a-zA-Z0-9_-]{1,128}$/.test(value.runId) && Number.isSafeInteger(value.version) && value.version >= 1 &&
      typeof value.title === "string" && value.title.length > 0 && value.title.length <= 120 && value.confirmed === true ? value : null;
  } catch { return null; }
}
const bulkKey = (runId: string) => `quest-bulk-request:${auth.currentUser?.uid}:${runId}`;
function savedBulkRequest(runId: string): BulkRequest | null {
  try {
    const value = JSON.parse(sessionStorage.getItem(bulkKey(runId)) ?? "null");
    return value?.runId === runId && (value.kind === undefined || value.kind === "normal" || value.kind === "extra") &&
      typeof value.grantId === "string" && /^[a-zA-Z0-9_-]{1,128}$/.test(value.grantId) &&
      Number.isInteger(value.count) && value.count >= 1 && value.count <= 99 &&
      Number.isInteger(value.expectedTotal) && value.expectedTotal >= 0 && value.expectedTotal <= 99 &&
      typeof value.reason === "string" && value.reason.trim().length > 0 && value.reason.length <= 500 ? value : null;
  } catch { return null; }
}
const localJst = (ms: number) => new Date(ms + 9 * 3600000).toISOString().slice(0, 16);
function numberValue(value: string, label: string) {
  if (!value.trim() || !Number.isFinite(Number(value))) throw new Error(`${label}を入力してください`);
  return Number(value);
}
function newForm() {
  return { maxTurns: "14", extraTurns: "0", nibuichiExtraLimit: "0", workCalendar: true, psaRanking: true, rewardKind: "" as "" | "legacy" | "nanika_right" | "shipping", rewardTier: "" as "" | NanikaTier, rewardName: "", rewardImage: "", upperSeats: "0", lowerSeats: "0", psaLimit: "0", title: "", description: "", thumbnail: "/quest/menu-thumbnail-v2.jpg", startsAt: "", endsAt: "",
    flags: ["public"] as QuestFlag[], xText: "", accessCode: "",
    numbers: Object.fromEntries(Object.entries(recommendedNumbers).map(([key, value]) => [key, String(value)])) as Record<Numeric, string>,
    distribution: "" as "" | QuestRules["distribution"]["mode"], releaseBatches: [] as { at: string; count: string }[], dailyHour: "", intervalHours: "24", intervalCount: "1",
    rescue: "" as "" | "yes" | "no", adminRescue: false, eventSources: [] as QuestRules["rescue"]["eventSources"],
    rescueFrom: "", rescueBelow: "", rescueMax: "", rescueRate: "", rescueTurn: "" };
}
type Form = ReturnType<typeof newForm>;
function fromRun(run: AdminRun): Form {
  const r = run.rules;
  const benefit = r.presentReward?.benefit;
  return { rewardKind: r.presentReward ? benefit?.kind ?? "" : "legacy",
    rewardTier: benefit?.kind === "nanika_right" ? benefit.tier : "",
    rewardName: benefit?.kind === "shipping" ? benefit.name : "",
    rewardImage: benefit?.kind === "shipping" ? benefit.image ?? "" : "",
    maxTurns: String(r.maxTurns), extraTurns: String(r.extraTurns ?? 0), nibuichiExtraLimit: String(r.nibuichiExtraLimit ?? 0), workCalendar: r.workCalendar ?? false,
    psaRanking: r.psaRanking ?? false, upperSeats: String(r.upperSeats ?? 0), lowerSeats: String(r.lowerSeats ?? 0), psaLimit: String(r.presentReward?.winnerCount ?? r.psaLimit ?? 0), title: run.title, description: run.description, thumbnail: run.thumbnail,
    startsAt: localJst(run.startsAt), endsAt: localJst(run.endsAt), flags: run.publicFlags,
    xText: run.xAccountList.join("\n"), accessCode: "",
    numbers: Object.fromEntries(Object.keys(numericFields).map(key => [key, String(r[key as Numeric])])) as Record<Numeric, string>,
    distribution: r.distribution.mode, releaseBatches: questDiceBatches(r.distribution.releaseAt)
      .filter(({ at }) => run.state !== "published" || at > Date.now())
      .map(({ at, count }) => ({ at: localJst(at), count: String(count) })),
    dailyHour: String(r.distribution.dailyStartHourJst), intervalHours: String(r.distribution.intervalHours ?? 24),
    intervalCount: String(r.distribution.intervalCount ?? 1), rescue: r.rescue.enabled ? "yes" : "no",
    adminRescue: r.rescue.adminEnabled, eventSources: r.rescue.eventSources, rescueFrom: String(r.rescue.fromTurn),
    rescueBelow: String(r.rescue.belowScore), rescueMax: String(r.rescue.maxGrants),
    rescueRate: String(r.rescue.simulationRate * 100), rescueTurn: String(r.rescue.simulationTurn) };
}
function toDistribution(form: Form): QuestRules["distribution"] {
  if (!form.distribution) throw new Error("配布方式を選んでください");
  return {
    mode: form.distribution, releaseAt: form.distribution === "schedule" ? form.releaseBatches.flatMap(({ at, count }) => {
      const dice = numberValue(count, "配布個数");
      if (!Number.isInteger(dice) || dice < 1 || dice > 99) throw new Error("配布個数は１〜99個です");
      return Array<number>(dice).fill(parseJstDateTime(at).getTime());
    }) : [],
    dailyStartHourJst: form.distribution === "daily" ? numberValue(form.dailyHour, "日次切替時刻") : 0,
    ...(form.distribution === "interval" ? { intervalHours: numberValue(form.intervalHours, "追加間隔（時間）"),
      intervalCount: numberValue(form.intervalCount, "１回の追加個数") } : {}),
  };
}

function toDraft(form: Form, boardVersion: QuestRules["boardVersion"]): QuestDraft {
  const maxTurns = numberValue(form.maxTurns, "使用上限");
  if (!Number.isInteger(maxTurns) || maxTurns < 1 || maxTurns > 99) throw new Error("使用上限は１〜99回です");
  const extraTurns = numberValue(form.extraTurns, "追加サイコロの上限");
  if (!Number.isInteger(extraTurns) || extraTurns < 0 || extraTurns > 99) throw new Error("追加上限は０〜99回です");
  const nibuichiExtraLimit = numberValue(form.nibuichiExtraLimit, "ニブイチ的中での追加付与上限");
  if (!Number.isInteger(nibuichiExtraLimit) || nibuichiExtraLimit < 0 || nibuichiExtraLimit > extraTurns) {
    throw new Error("ニブイチ的中での付与上限は０から追加サイコロの上限までです");
  }
  if (!form.distribution || !form.rescue) throw new Error("配布方式と救済の有無を明示的に選んでください");
  const numbers = Object.fromEntries(Object.entries(form.numbers).map(([key, value]) => [key, numberValue(value, numericFields[key as Numeric])])) as Record<Numeric, number>;
  const distribution = toDistribution(form);
  const rescue: QuestRules["rescue"] = form.rescue === "no"
    ? { enabled: false, adminEnabled: false, eventSources: [], fromTurn: maxTurns, belowScore: numbers.middleMin,
      maxGrants: 1, simulationRate: 0, simulationTurn: maxTurns }
    : { enabled: true, adminEnabled: form.adminRescue, eventSources: form.eventSources,
      fromTurn: numberValue(form.rescueFrom, "救済を使える使用回数"), belowScore: numberValue(form.rescueBelow, "救済対象の評価点上限"),
      maxGrants: numberValue(form.rescueMax, "救済付与上限"), simulationRate: form.rescueRate.trim() ? numberValue(form.rescueRate, "試算時の救済保有率") / 100 : 0,
      simulationTurn: Math.min(maxTurns, form.rescueTurn.trim() ? numberValue(form.rescueTurn, "試算時の救済使用回") : maxTurns) };
  const winnerCount = numberValue(form.psaLimit, "プレゼントの当選人数");
  const legacy = form.rewardKind === "legacy";
  if (!legacy && winnerCount > 0 && (!form.rewardKind || (form.rewardKind === "nanika_right" && !form.rewardTier) ||
      (form.rewardKind === "shipping" && !form.rewardName.trim()))) throw new Error("報酬方式と対象ガチャ・プレゼント名を設定してください");
  const presentReward: QuestRules["presentReward"] = { winnerCount, selection: "fragment_rank",
    ...(form.rewardKind === "nanika_right" && form.rewardTier ? { benefit: { kind: "nanika_right", tier: form.rewardTier } } :
      form.rewardKind === "shipping" ? { benefit: { kind: "shipping", name: form.rewardName.trim(),
        ...(form.rewardImage.trim() ? { image: form.rewardImage.trim() } : {}) } } : {}) };
  return { title: form.title, description: form.description, thumbnail: form.thumbnail,
    startsAt: parseJstDateTime(form.startsAt).getTime(), endsAt: parseJstDateTime(form.endsAt).getTime(),
    publicFlags: form.flags, xAccountList: form.xText.split(/\r?\n/).map(line => line.trim()).filter(Boolean), accessCode: form.accessCode,
    rules: { boardVersion, maxTurns, extraTurns, nibuichiExtraLimit, workCalendar: maxTurns === 14 && form.workCalendar, psaLimit: winnerCount,
      psaRanking: legacy ? form.psaRanking : true, ...(!legacy ? { presentReward } : {}),
      upperSeats: numberValue(form.upperSeats, "アド以上の最低人数"), lowerSeats: numberValue(form.lowerSeats, "保証以下の最低人数"), ...numbers, distribution, rescue } };
}
const prizeGroups = ["lower", "middle", "upper", "top"] as const;
function QuestCategoryPrizeForm({ run, busy, onSave }: {
  run: AdminRun; busy: boolean; onSave: (prizes: QuestCategoryPrizes) => void;
}) {
  const saved = run.categoryPrizes?.prizes ?? {};
  const [kinds, setKinds] = useState(() => Object.fromEntries(prizeGroups.map(group => [group, saved[group]?.kind ?? ""])) as
    Record<QuestGroup, "" | NonNullable<QuestCategoryPrizes[QuestGroup]>["kind"]>);
  const editable = !run.categoryPrizesLocked && ["draft", "published", "settling"].includes(run.state);
  function submit(fields: FormData) {
    const prizes: QuestCategoryPrizes = {};
    for (const group of prizeGroups) {
      if (kinds[group] === "nanika_right") {
        const tier = NANIKA_TIERS.find(item => item.id === fields.get(`${group}-tier`));
        if (tier) prizes[group] = { kind: "nanika_right", tier: tier.id };
      } else if (kinds[group] === "shipping") {
        prizes[group] = { kind: "shipping", name: String(fields.get(`${group}-name`)),
          conversionPoints: Number(fields.get(`${group}-conversion`)) };
      } else if (kinds[group] === "points") {
        prizes[group] = { kind: "points", points: Number(fields.get(`${group}-points`)) };
      }
    }
    onSave(prizes);
  }
  return <details className={styles.panel}>
    <summary>結果カテゴリ別の賞品</summary>
    <form className={styles.form} onSubmit={event => { event.preventDefault(); submit(new FormData(event.currentTarget)); }}>
      <p className={styles.small}>{run.categoryPrizesLocked
        ? "希望の受付開始時に賞品設定を確定しました。"
        : "希望の受付開始時に賞品設定を確定します。賞品は結果確定後、各プレイ枠で1回受け取れます。"}</p>
      {prizeGroups.map(group => {
        const prize = saved[group];
        return <fieldset key={group} className={styles.settingsGroup} disabled={busy || !editable}>
          <legend>{questGroups[group]}</legend>
          <label>賞品の種類<select value={kinds[group]} onChange={event =>
            setKinds(previous => ({ ...previous, [group]: event.target.value as typeof kinds[QuestGroup] }))}>
            <option value="">設定なし</option><option value="nanika_right">何かの景品ガチャ</option>
            <option value="shipping">指定した賞品の発送</option><option value="points">ポイントのみ</option>
          </select></label>
          {kinds[group] === "nanika_right" && <label>ガチャ<select name={`${group}-tier`} required defaultValue={prize?.kind === "nanika_right" ? prize.tier : ""}>
            <option value="">ガチャを選択</option>{NANIKA_TIERS.map(tier => <option key={tier.id} value={tier.id}>{tier.label}</option>)}
          </select></label>}
          {kinds[group] === "shipping" && <>
            <label>賞品名<input name={`${group}-name`} required maxLength={200} defaultValue={prize?.kind === "shipping" ? prize.name : ""} /></label>
            <label>発送しない場合の変換ポイント<input name={`${group}-conversion`} type="number" required min={0} max={Number.MAX_SAFE_INTEGER}
              defaultValue={prize?.kind === "shipping" ? prize.conversionPoints : ""} /></label>
          </>}
          {kinds[group] === "points" && <label>賞品ポイント<input name={`${group}-points`} type="number" required min={1} max={Number.MAX_SAFE_INTEGER}
            defaultValue={prize?.kind === "points" ? prize.points : ""} /></label>}
        </fieldset>;
      })}
      {editable && <button className={styles.primary} disabled={busy}>カテゴリ賞品を保存</button>}
    </form>
  </details>;
}

export default function QuestAdminPage() {
  const [form, setForm] = useState(newForm);
  const [selected, setSelected] = useState<AdminRun | null>(null);
  const [listing, setListing] = useState<Listing | null>(null);
  const [images, setImages] = useState<string[]>(["/quest/menu-thumbnail-v2.jpg"]);
  const [busy, setBusy] = useState(false), lock = useRef(false);
  const [error, setError] = useState(""), [status, setStatus] = useState("");
  const [confirmed, setConfirmed] = useState(false);
  const [dirty, setDirty] = useState(false);
  const [grant, setGrant] = useState({ uid: "", slotId: "1", grantId: "", kind: "normal", count: "", reason: "" });
  const [bulk, setBulk] = useState({ kind: "normal" as "normal" | "extra", count: "1", reason: "通常サイコロの全体配布" });
  const [pendingBulk, setPendingBulk] = useState<BulkRequest | null>(null);
  const [pendingDelete, setPendingDelete] = useState<DeleteRequest | null>(null);
  const [hopeList, setHopeList] = useState<{ runId: string; data: HopeList } | null>(null);
  const [deleteTitle, setDeleteTitle] = useState("");
  const [menuAccess, setMenuAccess] = useState<QuestMenuAccess | null>(null);
  const [menuMode, setMenuMode] = useState<QuestMenuMode>("admin");
  const editable = !selected || selected.state === "draft";
  const currentBulk = pendingBulk?.runId === selected?.id ? pendingBulk : null;
  const bulkKind = currentBulk?.kind ?? bulk.kind;
  const bulkLimit = selected ? bulkKind === "extra" ? selected.rules.extraTurns ?? 0 : selected.rules.maxTurns : 0;
  const bulkReleased = selected ? bulkKind === "extra" ? selected.extraReleased ?? 0 : selected.adminReleased ?? 0 : 0;
  const publishBlockers = [
    dirty ? "変更した開催設定を下書き保存してください。" : null,
    !confirmed ? "下の設定確認にチェックしてください。" : null,
  ].filter((message): message is string => message !== null);
  function change<K extends keyof Form>(key: K, value: Form[K]) {
    setForm(previous => ({ ...previous, [key]: value })); setDirty(true); setConfirmed(false);
  }
  async function load(cursor?: string) {
    const value = await questCall<Listing>("adminListQuest", cursor ? { cursor } : {});
    setListing(previous => ({ ...value, items: cursor && previous ? [...previous.items, ...value.items] : value.items }));
    return value;
  }
  useEffect(() => {
    let active = true;
    const unsubscribe = onAuthStateChanged(auth, () => { if (active) setPendingDelete(savedDeleteRequest()); });
    questCall<Listing>("adminListQuest", {}).then(value => { if (active) setListing(value); })
      .catch(error => { if (active) setError(questError(error)); });
    questCall<QuestMenuAccess>("getQuestMenuAccess", {}).then(value => {
      if (active) { setMenuAccess(value); setMenuMode(value.mode); }
    }).catch(error => { if (active) setError(questError(error)); });
    return () => { active = false; unsubscribe(); };
  }, []);
  async function work(action: () => Promise<void>) {
    if (lock.current) return;
    lock.current = true; setBusy(true); setError(""); setStatus("");
    try { await action(); } catch (error) { setError(questError(error)); }
    finally { lock.current = false; setBusy(false); }
  }
  function pick(run: AdminRun) {
    setSelected(run); setForm(fromRun(run)); setConfirmed(false); setDirty(false); setError(""); setStatus("");
    setDeleteTitle(""); setHopeList(null);
    const pending = savedBulkRequest(run.id);
    setPendingBulk(pending);
    const kind = pending ? pending.kind ?? "normal" : run.rules.distribution.mode === "admin" ? "normal" : "extra";
    setBulk({ kind, count: String(pending?.count ?? 1), reason: pending?.reason ??
      (kind === "extra" ? "追加サイコロの全体配布" : "通常サイコロの全体配布") });
  }
  async function refreshSelected(id: string) {
    const [, value] = await Promise.all([load(), questCall<Listing>("adminListQuest", { runId: id })]);
    const item = value.items[0];
    if (item) { setSelected(item); setForm(fromRun(item)); setDirty(false); }
    else { setSelected(null); setForm(newForm()); setDirty(false); }
  }
  function clearDeleteRequest(runId: string) {
    setPendingDelete(previous => previous?.runId === runId ? null : previous);
    try {
      if (savedDeleteRequest()?.runId === runId) localStorage.removeItem(deleteKey());
    } catch { /* Server cleanup can resume without browser storage. */ }
  }
  async function deleteRun(retry?: DeleteRequest) {
    const run = selected, actor = auth.currentUser?.uid;
    if (!actor) return;
    if (!retry && (!run || deleteTitle.trim() !== run.title)) return;
    await work(async () => {
      if (!retry && !window.confirm(`「${run!.title}」と参加者・進行・結果を完全削除します。元に戻せません。実行しますか？`)) return;
      const request: DeleteRequest = retry ?? { runId: run!.id, version: run!.version, title: run!.title, confirmed: true };
      setPendingDelete(request);
      try { localStorage.setItem(deleteKey(), JSON.stringify(request)); } catch { /* The server retains a resumable deletion record. */ }
      try {
        await questCall("adminDeleteQuest", request, 600000);
      } catch (error) {
        if (auth.currentUser?.uid !== actor) return;
        if (["functions/aborted", "functions/invalid-argument", "functions/failed-precondition", "functions/not-found"].includes((error as { code?: string }).code ?? "")) clearDeleteRequest(request.runId);
        await (selected?.id === request.runId ? refreshSelected(request.runId) : load()).catch(() => undefined);
        throw error;
      }
      if (auth.currentUser?.uid !== actor) return;
      clearDeleteRequest(request.runId); clearBulkRequest(request.runId);
      if (selected?.id === request.runId) { setSelected(null); setForm(newForm()); setDirty(false); setConfirmed(false); }
      setDeleteTitle("");
      await load();
      setStatus(`「${request.title}」を完全削除しました。`);
    });
  }
  function clearBulkRequest(runId: string) {
    setPendingBulk(previous => previous?.runId === runId ? null : previous);
    try { sessionStorage.removeItem(bulkKey(runId)); } catch { /* The server also guards the cumulative total. */ }
  }
  async function releaseBulkDice() {
    const run = selected;
    if (!run) return;
    await work(async () => {
      if (!currentBulk && !window.confirm(bulkKind === "extra"
        ? `追加サイコロ${bulk.count}個分を公開します。各枠は個別付与を含む受取済み分と合計して、追加上限${bulkLimit}個までの残り分だけ受け取れます。実行しますか？`
        : `通常サイコロを全体へ配布します。個別分との合計は各枠${bulkLimit}個までです。実行しますか？`)) return;
      const request: BulkRequest = currentBulk ?? { runId: run.id, grantId: crypto.randomUUID(),
        ...(bulkKind === "extra" ? { kind: "extra" as const } : {}),
        count: numberValue(bulk.count, "全体への配布数"), reason: bulk.reason.trim(), expectedTotal: bulkReleased };
      setPendingBulk(request);
      try { sessionStorage.setItem(bulkKey(run.id), JSON.stringify(request)); } catch { /* Keep the same request in memory if storage is unavailable. */ }
      let result: { granted: boolean; releasedTotal: number; count: number };
      try {
        result = await questCall("adminReleaseQuestDice", request);
      } catch (error) {
        if (["functions/aborted", "functions/failed-precondition", "functions/invalid-argument", "functions/already-exists", "functions/not-found"].includes((error as { code?: string }).code ?? "")) {
          clearBulkRequest(run.id);
          await refreshSelected(run.id).catch(() => undefined);
        }
        throw error;
      }
      clearBulkRequest(run.id);
      await refreshSelected(run.id);
      setStatus(request.kind === "extra"
        ? result.granted
          ? `追加サイコロ${result.count}個分を公開しました。各枠は残り上限まで受け取れます。（全体公開累計${result.releasedTotal}／${bulkLimit}個分）`
          : `この配布IDは反映済みです。再公開はしていません。このIDの公開数${result.count}個分・公開時累計${result.releasedTotal}／${bulkLimit}個分。各枠は残り上限まで受け取れます。`
        : result.granted
          ? `全体へ${result.count}個配布しました（通常累計${result.releasedTotal}／${bulkLimit}個）。`
          : "この配布IDは反映済みです。追加の付与はしていません。");
    });
  }
  async function loadImages(event: boolean) {
    await work(async () => {
      const folders = event ? [GACHA_EVENT_FOLDER] : [LEGACY_GACHA_FOLDER, GACHA_REGULAR_FOLDER];
      const snapshot = await getDocs(query(collection(db, "imageMeta"), where("folder", "in", folders)));
      const urls = await Promise.all(snapshot.docs.map(async doc => {
        const data = doc.data();
        try { return await getDownloadURL(ref(storage, data.path)); }
        catch { return typeof data.url === "string" ? data.url : null; }
      }));
      setImages(previous => [...new Set([...previous, ...urls.filter((url): url is string => !!url)])]);
    });
  }
  function updateThumbnail(url: string) {
    if (editable) change("thumbnail", url);
    else setForm(previous => ({ ...previous, thumbnail: url }));
  }
  let thumbnailPreview: string | undefined;
  try { thumbnailPreview = validateQuestThumbnail(form.thumbnail); } catch { /* Wait for a valid URL before previewing. */ }
  const thumbnailPicker = <div className={styles.form}>
    <div className={styles.imageChoices}>{[...new Set([thumbnailPreview, selected?.thumbnail, ...images])].filter((url): url is string => !!url)
      .map(url => <button key={url} type="button" aria-label={`画像を選択 ${url.split("/").pop()?.split("?")[0]}`}
        aria-pressed={thumbnailPreview === url} onClick={() => updateThumbnail(url)}>
        <Image src={url} width={132} height={88} unoptimized alt="" />
      </button>)}</div>
    <div><button type="button" onClick={() => void loadImages(false)}>ガチャと同じレギュラー画像を読み込む</button>
      <button type="button" onClick={() => void loadImages(true)}>イベント画像を読み込む</button></div>
    <label>画像URL（選択画像から変更する場合）<input value={form.thumbnail} required maxLength={2000}
      onChange={event => updateThumbnail(event.target.value)} /></label>
  </div>;
  function changeDistribution<K extends "distribution" | "releaseBatches" | "dailyHour" | "intervalHours" | "intervalCount">(key: K, value: Form[K]) {
    if (editable) change(key, value);
    else setForm(previous => ({ ...previous, [key]: value }));
  }
  const distributionFields = <div className={styles.form}>
    <label>{editable ? "配布方式" : "変更後の配布方式"}<select required value={form.distribution}
      onChange={event => changeDistribution("distribution", event.target.value as Form["distribution"])}>
      <option value="">選択してください</option><option value="admin">管理者が全体・個別に付与</option>
      <option value="daily">日次で１個</option><option value="interval">指定した時間ごとに指定個数を追加</option>
      <option value="schedule">日時と個数を指定</option>
    </select></label>
    {form.distribution === "daily" && <label>日次切替時刻（日本時間の時、０〜23）<input type="number" min={0} max={23} required value={form.dailyHour}
      onChange={event => changeDistribution("dailyHour", event.target.value)} /></label>}
    {form.distribution === "interval" && <div className={styles.fields}>
      <label>追加間隔（時間）<input type="number" min={1} max={8784} step={1} required value={form.intervalHours}
        onChange={event => changeDistribution("intervalHours", event.target.value)} /></label>
      <label>１回の追加個数<input type="number" min={1} max={99} step={1} required value={form.intervalCount}
        onChange={event => changeDistribution("intervalCount", event.target.value)} /></label>
    </div>}
    {form.distribution === "schedule" && <>
      <p className={styles.small}>必要な配布分だけ日時と個数を追加してください。</p>
      {form.releaseBatches.map((batch, index) => <div key={index} className={styles.fields}>
        <label>配布日時（日本時間）<input type="datetime-local" required value={batch.at}
          onChange={event => changeDistribution("releaseBatches", form.releaseBatches.map((value, i) => i === index ? { ...value, at: event.target.value } : value))} /></label>
        <label>配布個数<input type="number" required min={1} max={99} value={batch.count}
          onChange={event => changeDistribution("releaseBatches", form.releaseBatches.map((value, i) => i === index ? { ...value, count: event.target.value } : value))} /></label>
        <button type="button" onClick={() => changeDistribution("releaseBatches", form.releaseBatches.filter((_, i) => i !== index))}>この日時を削除</button>
      </div>)}
      <button type="button" disabled={form.releaseBatches.length >= 99}
        onClick={() => changeDistribution("releaseBatches", [...form.releaseBatches, { at: "", count: "1" }])}>配布日時を追加</button>
    </>}
  </div>;
  const distributionNames: Record<QuestRules["distribution"]["mode"], string> = {
    admin: "管理者配布", daily: "日次配布", interval: "時間間隔で配布", schedule: "日時と個数を指定",
  };
  const pastRuns = listing?.items.filter(run => run.state === "archived" ||
    (run.endsAt <= Date.now() && !["draft", "settling", "deleting"].includes(run.state))) ?? [];
  function runRow(run: AdminRun) {
    return <li key={run.id} className={selected?.id === run.id ? styles.ownRow : undefined}>
      <strong>{run.title} ／ {runStates[run.state]}</strong>
      <small>終了 {formatJstDateTime(new Date(run.endsAt))}</small>
      <button disabled={busy} onClick={() => pick(run)}>この開催を選択</button>
    </li>;
  }
  return <main className={`${styles.page} ${styles.adminPage}`}>
    <nav className={styles.nav}><Link href="/admin">管理者トップ</Link><Link href="/quest">利用者画面</Link><Link href="/quest/guide">遊び方</Link></nav>
    <h1>ゆめつきクエスト 開催管理</h1>
    <nav className={styles.nav}><a href="#quest-runs">開催一覧</a><a href="#quest-settings">開催設定</a><a href="#quest-menu">メニュー公開範囲</a></nav>
    <p className={styles.small}>下書き保存 → 設定確認 → 公開。試算は任意です。公開後は開催一覧からサムネイルと配布方式を変更できます。</p>
    {error && <p className={styles.error} role="alert">{error}</p>}
    <p role="status">{status}</p>
    {pendingDelete && <div className={styles.notice}><p>「{pendingDelete.title}」の削除結果を確認できていません。</p>
      <button disabled={busy} onClick={() => void deleteRun(pendingDelete)}>削除を再開・確認</button></div>}
    <section id="quest-runs" className={styles.panel}><h2>開催一覧</h2>
      <button disabled={busy} onClick={() => { setSelected(null); setForm(newForm()); setDirty(false); setConfirmed(false); }}>新しい開催を作る</button>
      <ul className={styles.ranking}>{listing?.items.filter(run => !pastRuns.includes(run)).map(runRow)}</ul>
      <details className={styles.settingsGroup}><summary>過去の開催（{pastRuns.length}件）</summary>
        <ul className={styles.ranking}>{pastRuns.map(runRow)}</ul>
      </details>
      {listing?.nextCursor && <button disabled={busy} onClick={() => void work(async () => { await load(listing.nextCursor!); })}>さらに20件</button>}
      <button disabled={busy} onClick={() => void work(async () => { await load(); })}>一覧を更新</button>
    </section>
    {selected && <section className={styles.panel}>
      <h2>{selected.title} ／ {runStates[selected.state]}</h2>
      <p className={styles.small}>開催ID：{selected.id}</p>
      {selected.state === "published" && selected.endsAt > Date.now() && <details className={styles.settingsGroup}>
        <summary>サムネイル画像を変更</summary>
        <form className={styles.form} onSubmit={event => {
          event.preventDefault();
          void work(async () => {
            await questCall("adminUpdateQuestThumbnail", {
              runId: selected.id, expectedThumbnail: selected.thumbnail, thumbnail: validateQuestThumbnail(form.thumbnail),
            });
            await refreshSelected(selected.id);
            setStatus("サムネイル画像を変更しました。");
          });
        }}>
          <fieldset className={styles.form} disabled={busy}>
            {thumbnailPicker}
            <button className={styles.primary} disabled={!thumbnailPreview || thumbnailPreview === selected.thumbnail}>画像を保存</button>
          </fieldset>
        </form>
      </details>}
      {selected.state === "published" && selected.startsAt <= Date.now() && selected.endsAt > Date.now() && <details className={styles.settingsGroup}>
        <summary>現在の配布方式を変更</summary>
        <p>現在の配布方式：{distributionNames[selected.rules.distribution.mode]}</p>
        <p className={styles.small}>通常分の全体配布済み {questNormalReleased(selected, Date.now())}／{selected.rules.maxTurns}個。受け取り待ちを含む配布済み分は引き継ぎます。</p>
        <form className={styles.form} onSubmit={event => {
          event.preventDefault();
          void work(async () => {
            const result = await questCall<{ carried: number }>("adminUpdateQuestDistribution", {
              runId: selected.id, revision: selected.distributionTransition?.revision ?? 0, distribution: toDistribution(form),
            });
            setBulk(previous => ({ ...previous, kind: form.distribution === "admin" ? "normal" : "extra",
              reason: form.distribution === "admin" ? "通常サイコロの全体配布" : "追加サイコロの全体配布" }));
            await refreshSelected(selected.id);
            setStatus(`配布方式を変更しました。通常サイコロ${result.carried}個分を引き継ぎました。`);
          });
        }}>
          <fieldset className={styles.form} disabled={busy || !!currentBulk}>
            {distributionFields}
            <p className={styles.small}>変更後は新しい予定で配布します。日次は次の切替時刻、時間間隔は保存から設定時間が経過したときに次の分を配布します。</p>
            <button className={styles.primary}>配布方式を保存</button>
          </fieldset>
        </form>
      </details>}
      <details className={styles.deleteDetails} open={selected.state === "deleting"}>
        <summary>開催を完全削除</summary>
        <p>参加者・進行・結果も削除します。公開中の開催は停止され、元に戻せません。</p>
        <label className={styles.deleteLabel}>削除する開催名を入力<input maxLength={120} value={deleteTitle} onChange={event => setDeleteTitle(event.target.value)} autoComplete="off" /></label>
        <button type="button" className={styles.danger} disabled={busy || !!pendingDelete || deleteTitle.trim() !== selected.title} onClick={() => void deleteRun()}>この開催を完全削除する</button>
      </details>
    </section>}
    <details id="quest-settings" className={styles.panel} open={editable}>
    <summary>開催設定</summary>
    <form className={styles.form} onInvalid={event => {
      let details = (event.target as HTMLElement).closest("details");
      while (details) { details.open = true; details = details.parentElement?.closest("details") ?? null; }
    }} onSubmit={event => {
      event.preventDefault();
      void work(async () => {
        const result = await questCall<{ runId: string; version: number }>("adminSaveQuest", {
          ...(selected ? { runId: selected.id, version: selected.version } : {}), draft: toDraft(form, selected?.rules.boardVersion ?? "quest-board-v3"),
        });
        await refreshSelected(result.runId); setConfirmed(false); setStatus("下書きを保存しました。設定を確認して公開できます。");
      });
    }}>
      <h2>{selected ? `${selected.title} の設定` : "新規開催の設定"}</h2>
      {selected && <p className={styles.small}>版 {selected.version}。{editable ? "限定コードは保存しません。再保存時に入力してください。" : "公開後のサムネイルと配布方式は開催一覧から変更できます。"}</p>}
      <fieldset disabled={busy || !editable} className={styles.form}>
        <h3>基本情報</h3>
        <label>開催名<input required maxLength={120} value={form.title} onChange={event => change("title", event.target.value)} /></label>
        <label>開催の説明<textarea maxLength={2000} value={form.description} onChange={event => change("description", event.target.value)} /></label>
        <div className={styles.fields}><label>開始日時（日本時間）<input type="datetime-local" required value={form.startsAt} onChange={event => change("startsAt", event.target.value)} /></label>
          <label>終了日時（日本時間）<input type="datetime-local" required value={form.endsAt} onChange={event => change("endsAt", event.target.value)} /></label></div>
        {editable && <details className={styles.settingsGroup}><summary>サムネイル画像（変更する場合）</summary>
        {thumbnailPicker}
        </details>}
        <details className={styles.settingsGroup} open><summary>公開条件・参加対象</summary>
        {Object.entries(questFlags).map(([value, label]) => <label key={value} className={styles.check}><input type="checkbox" checked={form.flags.includes(value as QuestFlag)}
          onChange={event => change("flags", event.target.checked ? [...form.flags, value as QuestFlag] : form.flags.filter(flag => flag !== value))} />{label}</label>)}
        <p className={styles.small}>全体公開は一覧表示。その他の参加条件は、選択したものをすべて適用します。</p>
        {(!form.flags.includes("public") || form.flags.includes("limited")) && <label>この回の専用コード（８文字以上）<input type="password" autoComplete="new-password" required minLength={8} maxLength={100}
          value={form.accessCode} onChange={event => change("accessCode", event.target.value)} /></label>}
        {form.flags.includes("x_account_match") && <label>対象Xアカウント一覧（１行１アカウント、@を含む）<textarea required value={form.xText} onChange={event => change("xText", event.target.value)} /></label>}
        {form.flags.includes("x_account_match") && <p className={styles.small}>一致する行数がプレイ権です。1行＝1枠、2行＝2枠、3行以上＝3枠。同じ行の複数ハンドルは1枠分。重複する行を削除しないでください。</p>}
        </details>
        <details className={styles.settingsGroup}><summary>プレゼントのかけらの追加報酬（任意）</summary>
        <label>プレゼントの当選人数（０で無効）
          <input type="number" min={0} max={100000} required value={form.psaLimit}
            onChange={event => change("psaLimit", event.target.value)} />
        </label>
        <label>プレゼントの報酬方式<select aria-label="プレゼントの報酬方式" value={form.rewardKind} onChange={event => change("rewardKind", event.target.value as Form["rewardKind"])}>
          <option value="">報酬未設定（人数０で無効）</option>
          {selected && !selected.rules.presentReward && <option value="legacy">既存開催の配布方式を保持</option>}
          <option value="nanika_right">何かのガチャの当選権利</option><option value="shipping">発送プレゼント</option>
        </select></label>
        {form.rewardKind === "nanika_right" && <label>対象ガチャ<select required={Number(form.psaLimit) > 0} value={form.rewardTier} onChange={event => change("rewardTier", event.target.value as Form["rewardTier"])}>
          <option value="">ガチャを選択してください</option>
          {NANIKA_TIERS.map(tier => <option key={tier.id} value={tier.id}>{tier.label}</option>)}
        </select></label>}
        {form.rewardKind === "shipping" && <>
          <label>プレゼント名<input required maxLength={200} value={form.rewardName} onChange={event => change("rewardName", event.target.value)} /></label>
          <label>プレゼント画像URL（任意）<input maxLength={2000} value={form.rewardImage} onChange={event => change("rewardImage", event.target.value)} /></label>
        </>}
        {form.rewardKind === "legacy" ? <>
          <label className={styles.check}><input type="checkbox" checked={form.psaRanking}
            onChange={event => change("psaRanking", event.target.checked)} />プレゼントのかけらの順位で配布</label>
          {!form.psaRanking && <p className={styles.small}>旧開催の先着制を保持します。かけら５個で１人１枠、第４ステージで失効。有効な枠に何かのガチャ（なにか）の当選権利を付与します。</p>}
        </> : <p className={styles.small}>プレゼントのかけら１個以上、第４ステージ未到達の適格者から上位{form.psaLimit || "0"}人。同数は固定順。人数不足時は全適格者に1人1回／1点を付与します。評価の最低人数とは別です。</p>}
        </details>
        <details className={styles.settingsGroup}><summary>評価の最低人数（詳細）</summary>
        <div className={styles.fields}>
          <label>アド以上の最低人数<input type="number" min={0} max={100000} required value={form.upperSeats}
            onChange={event => change("upperSeats", event.target.value)} /></label>
          <label>保証以下の最低人数<input type="number" min={0} max={100000} required value={form.lowerSeats}
            onChange={event => change("lowerSeats", event.target.value)} /></label>
        </div>
        <p className={styles.small}>プレイ枠ごとの点数による評価を基準に、不足分だけ補います。設定人数の単位はプレイ枠数で、アカウント共通のかけら順位とは別です。アド以上には爆アドも含み、設定人数は上限ではありません。保証が不足した場合は低い点数から保証へ変更しますが、爆アドとアド以上の最低人数は守ります。人数不足時はアド以上を優先し、保証の最低人数は小径より優先します。両方０なら従来どおりです。</p>
        </details>
        <details className={styles.settingsGroup} open><summary>サイコロの基本回数・追加上限・通常配布</summary>
        <label>サイコロの使用上限<input type="number" min={1} max={99} required value={form.maxTurns}
          onChange={event => change("maxTurns",event.target.value)} /></label>
        <label>追加サイコロの上限（０で無効）<input type="number" min={0} max={99} required value={form.extraTurns}
          onChange={event => change("extraTurns", event.target.value)} /></label>
        <label>ニブイチ的中での追加付与上限（０で無効）<input type="number" min={0} max={Number(form.extraTurns) || 0}
          required value={form.nibuichiExtraLimit} onChange={event => change("nibuichiExtraLimit", event.target.value)} /></label>
        <p className={styles.small}>開催中に確定した的中１件につき各枠に１個。管理者の配布分と合わせて、各枠の追加上限まで受け取れます。</p>
        {editable && distributionFields}
        {Number(form.maxTurns) === 14 && <label className={styles.check}>
          <input type="checkbox" checked={form.workCalendar} onChange={event => change("workCalendar", event.target.checked)} />
          星務カレンダーを使う（火曜の歩数減・木曜と土曜の星手当）
        </label>}
        <p className={styles.small}>曜日別の台詞は全開催で表示します。曜日効果は従来どおり、星務カレンダーを有効にした14回開催の基本分だけに適用します。</p>
        </details>
        <details className={styles.settingsGroup}><summary>星ポイント・評価境界（詳細）</summary>
        <p className={styles.small}>評価点＝到達点＋レベル加点×（Lv.−１）。最上位には塔の到達点とレベルの両方が必要です。</p>
        <p className={styles.small}>レベル上限はLv.{QUEST_LEVEL_LIMIT}です。旧仕様で到達済みのレベルと公開済みの必要レベルは保持します。</p>
        {!selected && <p className={styles.small}>初期値は変更できます。公開前に開催の設定を確認してください。</p>}
        <div className={styles.fields}>{Object.entries(numericFields).map(([key, label]) => <label key={key}>{label}<input type="number" required min={key === "stepStarPoints" || key === "levelScore" || key === "percentDecimals" ? 0 : 1}
          max={key === "topMinLevel" ? QUEST_LEVEL_LIMIT : undefined} step={1} value={form.numbers[key as Numeric]} onChange={event => change("numbers", { ...form.numbers, [key]: event.target.value })} /></label>)}</div>
        </details>
        <details className={styles.settingsGroup} open={form.rescue !== "no"}><summary>イベント勝利・管理者付与による救済</summary>
        <label>この開催での救済<select required value={form.rescue} onChange={event => change("rescue", event.target.value as Form["rescue"])}>
          <option value="">明示的に選択してください</option><option value="no">付与による救済を使わない</option><option value="yes">条件を設定して使う</option>
        </select></label>
        <p className={styles.small}>救済は最終評価を中間まで補填します。参加資格・盤面の抜け道とは別の設定です。</p>
        {form.rescue === "yes" && <>
          <label className={styles.check}><input type="checkbox" checked={form.adminRescue} onChange={event => change("adminRescue", event.target.checked)} />管理者による救済付与を許可</label>
          {(["nibuichi", "neraiuchi"] as const).map(source => <label key={source} className={styles.check}><input type="checkbox" checked={form.eventSources.includes(source)}
            onChange={event => change("eventSources", event.target.checked ? [...form.eventSources, source] : form.eventSources.filter(value => value !== source))} />{source === "nibuichi" ? "ニブイチの的中" : "狙い撃ちの勝利"}を対象にする</label>)}
          <details><summary>対象結果の条件</summary><p className={styles.small}>開催期間内に確定した本人の勝利が対象です。ニブイチは的中記録の集計時刻、狙い撃ちは結果公開時刻で判定します。</p></details>
          <div className={styles.fields}>{([
            ["rescueFrom", "小径を使える使用回数（開催の使用上限まで）"], ["rescueBelow", "対象評価点の上限（この値未満、中間下限以下）"],
            ["rescueMax", "１人の救済付与上限（開催の使用上限まで）"],
          ] as const).map(([key, label]) => <label key={key}>{label}<input type="number" required min={1} step={1}
            value={form[key]} onChange={event => change(key, event.target.value)} /></label>)}</div>
          <details><summary>分布試算の設定（任意）</summary>
            <p className={styles.small}>未入力の場合は救済保有率０%、使用回は開催の使用上限です。使用回が上限を超える場合は上限までに調整します。</p>
            <label>試算時の救済保有率（０〜100%）<input type="number" min={0} max={100} step="any"
              value={form.rescueRate} onChange={event => change("rescueRate", event.target.value)} /></label>
            <label>試算時に小径を使い始める使用回（１〜99）<input type="number" min={1} max={99} step={1}
              value={form.rescueTurn} onChange={event => change("rescueTurn", event.target.value)} /></label>
          </details>
        </>}
        </details>
        {editable && <button className={styles.primary} disabled={busy}>下書きを保存</button>}
      </fieldset>
    </form>
    </details>
    {selected?.state === "draft" && <section className={`${styles.panel} ${styles.form}`}>
      <h2>開催の公開</h2>
      {dirty && <p className={styles.notice}>未保存の変更があります。公開前に保存してください。</p>}
      <details><summary>分布試算（任意）</summary>
      <p className={styles.small}>試算を実行しなくても公開できます。</p>
      <button disabled={busy || dirty} onClick={() => void work(async () => {
        await questCall("adminSimulateQuest", { runId: selected.id, version: selected.version }); await refreshSelected(selected.id);
        setConfirmed(false); setStatus("各２万件、６条件の試算を保存しました。");
      })}>保存した設定で分布を試算する</button>
      <p className={styles.small}>目標：最上位２%以下／上位約８%／中間約50%／下位約40%。</p>
      {!!selected.rules.psaLimit && !selected.rules.psaRanking && <p className={styles.small}>かけら５個達成率は、下位・中間の参加者のうち塔へ到達せず枠を確保して終える割合です。全員が14回使用する標準設定で約20%が目安です。開催全体の上限による先着締切は含みません。</p>}
      {!!(selected.rules.upperSeats || selected.rules.lowerSeats) && <p>試算の４分類は評価点の目安です。最低人数の不足分は、実際の参加者の評価と順位で補います。</p>}
      {selected.simulation && <div className={styles.report}><table><thead><tr><th>分岐／抜け道</th>{Object.values(questGroups).map(label => <th key={label}>{label}</th>)}<th>庭到達</th><th>塔到達</th><th>救済使用</th>{!!selected.rules.psaLimit && !selected.rules.psaRanking && <th>かけら５個達成（下位・中間）</th>}</tr></thead><tbody>
        {selected.simulation.map(result => <tr key={`${result.policy}-${result.shortcutUse}`}><th>{{ bridge: "橋", flower: "花壇", mixed: "各50%" }[result.policy]}／{result.shortcutUse ? "使用" : "見送り"}</th>
          {(["top", "upper", "middle", "lower"] as const).map(group => <td key={group}>{(result.groups[group] / result.trials * 100).toFixed(2)}%</td>)}
          <td>{(result.stage3 / result.trials * 100).toFixed(2)}%</td><td>{(result.stage4 / result.trials * 100).toFixed(2)}%</td><td>{(result.rescued / result.trials * 100).toFixed(2)}%</td>
          {!!selected.rules.psaLimit && !selected.rules.psaRanking && <td>{result.psaTickets && result.groups.lower + result.groups.middle > 0
            ? ((result.psaTickets.lower + result.psaTickets.middle) / (result.groups.lower + result.groups.middle) * 100).toFixed(2) + "%" : "—"}</td>}
        </tr>)}</tbody></table></div>}
      {selected.simulation?.some(result => result.groups.top / result.trials > .02) && <p className={styles.notice}>最上位２%を超える方針があります。境界と救済条件を再確認してください。</p>}
      {selected.simulation?.some(result => result.presentEligible) && <p className={styles.small}>
        かけらの適格者の試算：{selected.simulation.filter(result => result.presentEligible).map(result =>
          `${{ bridge: "橋", flower: "花壇", mixed: "各50%" }[result.policy]}／抜け道${result.shortcutUse ? "使用" : "見送り"} ${((Object.values(result.presentEligible!).reduce((a, b) => a + b, 0)) / result.trials * 100).toFixed(2)}%`).join("、")}。
        実際の当選人数は実参加者のかけら順位で決まります。
      </p>}
      </details>
      <p>追加報酬：上位{questPresentReward(selected.rules).winnerCount}人 ／ {questRewardLabel(questPresentReward(selected.rules).benefit)}。かけら1個以上・第4ステージ未到達、同数は固定順。</p>
      <label className={styles.check}><input type="checkbox" checked={confirmed} onChange={event => setConfirmed(event.target.checked)} />参加対象・配布・報酬人数と方式・救済・評価境界を確認しました</label>
      {publishBlockers.length > 0 && <div className={styles.notice} aria-live="polite">
        <strong>公開ボタンが無効になっている理由</strong>
        <ul>{publishBlockers.map(message => <li key={message}>{message}</li>)}</ul>
      </div>}
      <button className={styles.primary} disabled={busy || publishBlockers.length > 0}
        onClick={() => void work(async () => {
          await questCall("adminPublishQuest", { runId: selected.id, version: selected.version, confirmed });
          await refreshSelected(selected.id); setConfirmed(false); setStatus("開催を公開しました。参加対象・配布・評価設定は固定されています。");
        })}>確定した設定で開催を公開する</button>
      <p className={styles.small}>同時開催は１回です。前の開催を終了・集計してから公開してください。</p>
    </section>}
    {selected && (selected.state === "published" || currentBulk) && <section className={`${styles.panel} ${styles.form}`}>
      <h2>サイコロの全体配布</h2>
      {(selected.rules.distribution.mode === "admin" || (selected.rules.extraTurns ?? 0) > 0 || currentBulk) ? <>
        <p>基本{selected.rules.maxTurns}回・追加上限{selected.rules.extraTurns ?? 0}回</p>
        {bulkKind === "extra" ? <p>追加サイコロの全体公開累計：{bulkReleased}／{bulkLimit}個分</p>
          : <p>全体への配布済み累計：{bulkReleased}／{bulkLimit}個（通常）</p>}
        <p className={styles.small}>{bulkKind === "extra"
          ? "追加分はどの通常配布方式でも公開できます。各枠は、個別付与を含む受取済み分と合計して、追加上限までの残り分だけ受け取れます。すでに上限まで受け取った枠の今回の受取は０個です。"
          : "全アカウントの各許可枠へ独立して配布します。途中参加・追加枠も受け取れます。個別分との合計は各枠の基本上限までです。"}</p>
        <form className={styles.form} onSubmit={event => { event.preventDefault(); void releaseBulkDice(); }}>
          <label>全体配布の種別<select aria-label="全体配布の種別" value={bulkKind} disabled={!!currentBulk}
            onChange={event => { const kind = event.target.value as "normal" | "extra"; setBulk({ ...bulk, kind,
              reason: ["通常サイコロの全体配布", "追加サイコロの全体配布"].includes(bulk.reason) ?
                `${kind === "extra" ? "追加" : "通常"}サイコロの全体配布` : bulk.reason }); }}>
            <option value="normal" disabled={selected.rules.distribution.mode !== "admin"}>通常サイコロ</option>
            <option value="extra" disabled={!(selected.rules.extraTurns ?? 0)}>追加サイコロ</option>
          </select></label>
          <label>今回全体へ配る個数<input type="number" required min={1} max={currentBulk ? bulkLimit : Math.max(1, bulkLimit - bulkReleased)}
            readOnly={!!currentBulk} value={bulk.count} onChange={event => setBulk({ ...bulk, count: event.target.value })} /></label>
          <label>全体配布の理由<input required maxLength={500} readOnly={!!currentBulk} value={bulk.reason} onChange={event => setBulk({ ...bulk, reason: event.target.value })} /></label>
          {currentBulk && <p className={styles.notice}>配布ID：{currentBulk.grantId}。応答が不明な場合は同じIDで再送してください。新しく配り直す操作ではありません。</p>}
          <button className={styles.primary} disabled={busy || (!currentBulk && (selected.state !== "published" || bulkReleased >= bulkLimit))}>
            {currentBulk ? "同じ配布IDで再送して確認" : "全体へサイコロを配布する"}
          </button>
          <button type="button" disabled={busy} onClick={() => void work(async () => { await refreshSelected(selected.id); })}>全体の配布数を再取得</button>
        </form>
      </> : <p>日次・時間間隔・日時指定の開催は、設定された日時の配布分を利用者が受け取る方式です。全体への手動配布は管理者配布方式で利用できます。</p>}
      {selected.state === "published" && <details>
      <summary>個別付与</summary>
      <h2>通常・追加サイコロ・救済の個別付与</h2>
      <p className={styles.small}>参加済みの利用者の指定枠だけが対象です。未指定の旧操作は1枠目。再送時は同じ対象枠・付与IDを使ってください。</p>
      <form className={styles.form} onSubmit={event => { event.preventDefault(); void work(async () => {
        const result = await questCall<{ granted: boolean }>("grantQuest", { runId: selected.id, ...grant,
          slotId: numberValue(grant.slotId, "付与先の枠"), count: numberValue(grant.count, "付与数") });
        setStatus(result.granted ? "付与を保存しました。" : "この付与IDは反映済みです。");
      }); }}>
        <label>利用者UID<input required value={grant.uid} onChange={event => setGrant({ ...grant, uid: event.target.value })} /></label>
        <label>付与先の枠<select aria-label="付与先の枠" value={grant.slotId} onChange={event => setGrant({ ...grant, slotId: event.target.value })}>
          <option value="1">1枠目（青）</option><option value="2">2枠目（緑）</option><option value="3">3枠目（赤）</option>
        </select></label>
        <label>種別<select value={grant.kind} onChange={event => setGrant({ ...grant, kind: event.target.value })}><option value="normal">通常サイコロ</option>
          <option value="extra" disabled={!(selected.rules.extraTurns ?? 0)}>追加サイコロ</option><option value="rescue">救済権利</option></select></label>
        <label>付与数<input type="number" required min={1} max={grant.kind === "rescue" ? selected.rules.rescue.maxGrants : grant.kind === "extra" ? selected.rules.extraTurns ?? 0 : selected.rules.maxTurns} value={grant.count} onChange={event => setGrant({ ...grant, count: event.target.value })} /></label>
        <label>付与理由<input required maxLength={500} value={grant.reason} onChange={event => setGrant({ ...grant, reason: event.target.value })} /></label>
        <label>付与ID<input required pattern="[a-zA-Z0-9_-]{1,128}" value={grant.grantId} onChange={event => setGrant({ ...grant, grantId: event.target.value })} /></label>
        <button type="button" disabled={busy} onClick={() => setGrant({ ...grant, grantId: crypto.randomUUID() })}>新しい付与IDを発行</button>
        <button disabled={busy || selected.state !== "published"}>この付与IDで付与・再送する</button>
      </form>
      </details>}
    </section>}
    {selected && selected.state !== "deleting" && <QuestCategoryPrizeForm
      key={`${selected.id}:${selected.categoryPrizes?.revision ?? 0}`} run={selected} busy={busy}
      onSave={prizes => void work(async () => {
        const categoryPrizes = await questCall<CategorySettings>("adminSaveQuestCategoryPrizes", {
          runId: selected.id, revision: selected.categoryPrizes?.revision ?? 0, prizes,
        });
        setSelected(previous => previous?.id === selected.id ? { ...previous, categoryPrizes } : previous);
        setListing(previous => previous ? { ...previous, items: previous.items.map(item =>
          item.id === selected.id ? { ...item, categoryPrizes } : item) } : previous);
        setStatus("カテゴリ賞品を保存しました。");
      })} />}
    {selected && (selected.state === "published" || selected.hope) && <section className={`${styles.panel} ${styles.form}`}>
      <h2>ニブイチの希望</h2>
      {((!selected.hope && selected.state === "published") || (selected.hope &&
        ["queued", "selecting", "ready"].includes(selected.hope.state) && Date.now() < (selected.hope.startsAt ?? selected.hope.endsAt))) &&
        <form key={`${selected.id}:${selected.hope?.startsAt ?? ""}:${selected.hope?.endsAt ?? ""}:${selected.hope?.candidateLimit ?? ""}:${selected.hope?.challengerLimit ?? ""}`}
          className={styles.form} onSubmit={event => {
        event.preventDefault();
        const fields = new FormData(event.currentTarget);
        const start = String(fields.get("startsAt") ?? "");
        void work(async () => {
          await questCall("adminScheduleQuestHope", {
            runId: selected.id, candidateLimit: numberValue(String(fields.get("candidateLimit") ?? ""), "下位候補者人数"),
            challengerLimit: numberValue(String(fields.get("challengerLimit") ?? ""), "挑戦できる人数"),
            ...(start ? { startsAt: parseJstDateTime(start).getTime() } : {}),
            endsAt: parseJstDateTime(String(fields.get("endsAt") ?? "")).getTime(),
          });
          setHopeList(null);
          await refreshSelected(selected.id); setStatus("実施予定を保存しました。通常集計後に対象者を確認できます。");
        });
      }}>
        <p className={styles.small}>開始日時を指定すると、通常集計が終わり次第、予約時刻以降に自動で始まります。予約開始までは人数を変更できます。</p>
        <label>対象候補者人数（順位下位から）<input name="candidateLimit" required type="number" min={1} max={100000} defaultValue={selected.hope?.candidateLimit} /></label>
        <label>挑戦できる人数<input name="challengerLimit" required type="number" min={1} max={100000} defaultValue={selected.hope?.challengerLimit} /></label>
        <label>予定の開始日時（日本時間・空欄なら手動で開始）
          <input name="startsAt" type="datetime-local" defaultValue={selected.hope?.startsAt ? localJst(selected.hope.startsAt) : ""} /></label>
        <label>予定の終了日時（日本時間）<input name="endsAt" required type="datetime-local"
          defaultValue={selected.hope ? localJst(selected.hope.endsAt) : ""} /></label>
        <button className={styles.primary} disabled={busy}>実施予定を保存</button>
      </form>}
      {selected.hope && <>
        {selected.hope.startsAt !== undefined && <p>開始予定 {formatJstDateTime(new Date(selected.hope.startsAt))}</p>}
        <p>候補 上限{selected.hope.candidateLimit}人 ／ 挑戦 上限{selected.hope.challengerLimit}人 ／ 締切 {formatJstDateTime(new Date(selected.hope.endsAt))}</p>
        {["queued", "selecting"].includes(selected.hope.state) && <p>通常集計の完了を待っています。</p>}
        {["ready", "open", "closed"].includes(selected.hope.state) && <>
          <button type="button" disabled={busy} onClick={() => void work(async () => {
            const data = await questCall<HopeList>("adminListQuestHope", { runId: selected.id });
            setHopeList({ runId: selected.id, data });
          })}>対象者を確認</button>
          {hopeList?.runId === selected.id && <>
            {hopeList.data.items.length ? <ul className={styles.ranking}>
              {hopeList.data.items.map((entry, index) => <li key={index}>
                <strong>{entry.displayName}</strong>
                <span>{entry.slotId}枠目 · {entry.playScore ?? entry.score}点{entry.playScore !== undefined && `（選考 ${entry.score}点）`}{entry.die ? ` · 出目${entry.die}（${entry.die >= 4 ? "耐えに昇格" : "保証"}）` : ""}</span>
              </li>)}
            </ul> : <p>挑戦対象者はいません。</p>}
            {hopeList.data.nextCursor && <button type="button" disabled={busy} onClick={() => void work(async () => {
              const next = await questCall<HopeList>("adminListQuestHope", { runId: selected.id, cursor: hopeList.data.nextCursor });
              setHopeList({ runId: selected.id, data: { ...next, items: [...hopeList.data.items, ...next.items] } });
            })}>対象者の続きを見る</button>}
          </>}
        </>}
        {selected.hope.state === "ready" && selected.hope.startsAt === undefined && <form className={styles.form} onSubmit={event => {
          event.preventDefault();
          const value = String(new FormData(event.currentTarget).get("endsAt") ?? "");
          void work(async () => {
            await questCall("adminStartQuestHope", { runId: selected.id, endsAt: parseJstDateTime(value).getTime() });
            await refreshSelected(selected.id); setStatus("ニブイチの希望の挑戦受付を開始しました。");
          });
        }}>
          <label>挑戦の終了日時（日本時間）<input name="endsAt" type="datetime-local" defaultValue={localJst(selected.hope.endsAt)} required /></label>
          <button className={styles.primary} disabled={busy || hopeList?.runId !== selected.id || !hopeList.data.items.length}>ニブイチの希望を開始</button>
        </form>}
        {(selected.hope.state === "open" || selected.hope.state === "ready") && <button type="button" disabled={busy} onClick={() => {
          if (!window.confirm("挑戦受付を終了し、アーカイブへ移しますか？")) return;
          void work(async () => {
            await questCall("adminCloseQuestHope", { runId: selected.id });
            await refreshSelected(selected.id); setStatus("挑戦受付を終了し、アーカイブへ移しました。");
          });
        }}>{selected.hope.state === "open" ? "挑戦受付を終了" : "実施せずアーカイブ"}</button>}
      </>}
    </section>}
    {selected && ["published", "settling", "archived"].includes(selected.state) && <section className={styles.panel}>
      <h2>終了・集計・アーカイブ</h2>
      {selected.state !== "archived" && !["ready", "open"].includes(selected.hope?.state ?? "") && <><p className={styles.small}>進行・配布を停止して結果を集計します。終了後は再開できません。</p>
      <button disabled={busy} onClick={() => {
        if (selected.state === "published" && !window.confirm("この開催の進行・付与を停止して結果の集計を始めます。開催期間中でも再開できません。よろしいですか？")) return;
        void work(async () => {
          const result = await questCall<{ complete: boolean; waitingForHope?: boolean }>("adminFinalizeQuest", { runId: selected.id, confirmed: true });
          await refreshSelected(selected.id); setStatus(result.complete ? "全員の結果を確定し、アーカイブへ移しました。" : result.waitingForHope ? "ニブイチの希望の対象者を確認できます。" : "集計を進めました。");
        });
      }}>{selected.state === "settling" ? "集計を続きから再開" : "進行を停止して結果を集計"}</button></>}
      {selected.summary && <p>参加アカウント {selected.summary.accounts ?? selected.summary.total}人 ／ 全プレイ {selected.summary.plays ?? selected.summary.total}枠 ／ {selected.rules.maxTurns}回{(selected.rules.extraTurns ?? 0) > 0 ? "以上" : ""}使用 {selected.summary.completed}枠。結果は枠ごとに利用者アーカイブで確認できます。</p>}
      {selected.summary?.presentRewards && <p>プレゼント：選抜 {selected.summary.presentRewards.selected}人 ／ 発行済み {selected.summary.presentRewards.issued}人 ／ 対応待ち {selected.summary.presentRewards.pending}人 ／ 適格者不足 {selected.summary.presentRewards.shortage}人。対応待ちの当選者を別順位へ差し替えません。</p>}
    </section>}
    <details id="quest-menu" className={styles.panel}>
      <summary>トップメニューの公開範囲</summary>
      <form className={styles.form} onSubmit={event => {
        event.preventDefault();
        if (!menuAccess) return;
        void work(async () => {
          const value = await questCall<QuestMenuAccess>("adminSetQuestMenuAccess", { mode: menuMode, version: menuAccess.version });
          setMenuAccess(value); setMenuMode(value.mode); setStatus("トップメニューの表示設定を保存しました。");
        });
      }}>
        <label>メニューのリンクを利用できる対象<select aria-label="メニューのリンクを利用できる対象" value={menuMode}
          disabled={busy || !menuAccess} onChange={event => setMenuMode(event.target.value as QuestMenuMode)}>
          {Object.entries(QUEST_MENU_LABELS).map(([value, label]) => <option key={value} value={value}>{label}</option>)}
        </select></label>
        <p className={styles.small}>項目は全員に表示。対象外はグレーアウトします。参加条件は開催設定で指定してください。</p>
        <p className={styles.small}>保存済み：{menuAccess ? QUEST_MENU_LABELS[menuAccess.mode] : "確認中"}</p>
        <div><button disabled={busy || !menuAccess || menuMode === menuAccess.mode}>メニューの表示設定を保存</button>
          <button type="button" disabled={busy} onClick={() => void work(async () => {
            const value = await questCall<QuestMenuAccess>("getQuestMenuAccess", {});
            setMenuAccess(value); setMenuMode(value.mode);
          })}>表示設定を再取得</button></div>
      </form>
    </details>
  </main>;
}
