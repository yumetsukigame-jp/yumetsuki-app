"use client";

import { Fragment, useEffect, useRef, useState } from "react";
import Image from "next/image";
import Link from "next/link";
import { questBoard, questNaturalGroup, questStage } from "@/functions/src/quest/engine";
import { questTurnLimit } from "@/functions/src/quest/dice";
import type { QuestProgress, QuestPublicRun } from "@/functions/src/quest/types";
import { questCall, questError, questGroups, type QuestRankingData } from "@/app/lib/quest";
import styles from "./quest.module.css";
import { questPositionLabel } from "./questPosition";

export default function QuestRanking({ run, archive = false, compact = false, slotId = 1 }: {
  run: QuestPublicRun; archive?: boolean; compact?: boolean; slotId?: number;
}) {
  const [turn, setTurn] = useState("");
  const [kind, setKind] = useState<"progress" | "fragments">("progress");
  const [data, setData] = useState<QuestRankingData | null>(null);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(true);
  const [reload, setReload] = useState(0);
  const generation = useRef(0);
  useEffect(() => {
    const ticket = ++generation.current;
    questCall<QuestRankingData>("listQuestProgress", { runId: run.id, archive, slotId, kind,
      ...(kind === "progress" && turn ? { turn: Number(turn) } : {}) })
      .then(value => { if (ticket === generation.current) setData(value); })
      .catch(error => { if (ticket === generation.current) setError(questError(error)); })
      .finally(() => { if (ticket === generation.current) setBusy(false); });
    return () => { generation.current = ticket + 1; };
  }, [run.id, archive, slotId, kind, turn, reload]);
  async function more() {
    if (!data?.nextCursor || busy) return;
    const ticket = generation.current;
    setBusy(true); setError("");
    try {
      const next = await questCall<QuestRankingData>("listQuestProgress", { runId: run.id, archive, slotId, kind,
        ...(kind === "progress" && turn ? { turn: Number(turn) } : {}), cursor: data.nextCursor });
      if (ticket === generation.current) setData({ ...next, items: [...new Map([...data.items, ...next.items].map(item => [item.id, item])).values()] });
    } catch (error) { if (ticket === generation.current) setError(questError(error)); }
    finally { if (ticket === generation.current) setBusy(false); }
  }
  const board = questBoard(run.rules.boardVersion);
  const shortStage = ["書斎", "回廊", "庭", "塔"];
  function row(player: QuestProgress, own = false) {
    const stage = kind === "progress" ? questStage(player.tileId) : undefined;
    const position = stage ? questPositionLabel(player.tileId, run.rules.boardVersion) : undefined;
    const group = stage ? player.hopePromoted ? "middle" : questNaturalGroup(player, run.rules) : undefined;
    return <li key={player.id} data-stage={stage} data-own={own} className={styles.rankEntry}>
      <strong className={styles.rankNumber} data-podium={(player.rank ?? 4) <= 3}>{player.rank}<small>位</small></strong>
      <div className={styles.rankIdentity}>
        <strong>{player.displayName}{own && <small className={styles.rankYou}>あなた</small>}</strong>
        {position && <span className={styles.rankPosition}>
          <span className={styles.stagePill} aria-label={`マップ${stage} ${shortStage[(stage ?? 0) - 1]}`}>{stage} {shortStage[(stage ?? 0) - 1]}</span>
          <small>{position.split("・").slice(1).join("・") || position}</small>
        </span>}
      </div>
      <div className={styles.rankOutcome}>
        {kind === "fragments" ? <strong>{player.sharedFragments ?? player.score}<small>個</small></strong> : <>
          {group && <strong className={styles.rankGrade} data-grade={group}>{player.hopePromoted ? "保証 → 耐えに昇格" : questGroups[group]}</strong>}
          <span>{player.score}点 · Lv.{player.level}</span>
          <small>使用{player.used}回</small>
        </>}
      </div>
    </li>;
  }
  if (compact) return <section className={styles.panel}>
    <h2>あなたの順位</h2>
    {error && <p role="alert">{error}</p>}
    {busy && <p role="status">順位を読み込んでいます…</p>}
    {data?.own ? <ol className={styles.rankList}>{row(data.own, true)}</ol>
      : data && <p>あなたの記録はまだありません。</p>}
    <Link href={`/quest/ranking?slot=${slotId}`} prefetch={false}>ランキングを見る</Link>
  </section>;
  const upperSeats = run.rules.upperSeats ?? 0;
  const lowerSeats = run.rules.lowerSeats ?? 0;
  const showMinimums = kind === "progress" && !turn && !archive && !!(upperSeats || lowerSeats);
  const playCount = data?.stages.reduce((total, stage) => total + stage.count, 0) ?? 0;
  const rows = data?.items ?? [];
  const upperRank = rows[upperSeats - 1]?.rank;
  const upperBoundary = rows.findIndex((player, index) => index >= upperSeats && player.rank !== upperRank);
  const lowerStart = playCount - lowerSeats;
  const lowerBoundary = (rows[lowerStart]?.rank ?? lowerStart + 1) - 1;
  const minimumLines = showMinimums && upperSeats + lowerSeats <= playCount ? [
    ...(upperSeats > 0 ? [{ index: upperBoundary, label: `アド以上・上位${upperSeats}枠の目安` }] : []),
    ...(lowerSeats > 0 ? [{ index: lowerBoundary, label: `保証・下位${lowerSeats}枠の目安` }] : []),
  ] : [];
  const Title = archive ? "h2" : "h1";
  return <section className={styles.rankPanel}>
    <header className={styles.rankHero}>
      <Image src="/quest/04-tower.jpg" alt="" fill sizes="(max-width: 1000px) 100vw, 980px" />
      <Title>{kind === "progress" ? "星務進捗ランキング" : "プレゼントのかけらランキング"}</Title>
      <p>{run.title}</p>
    </header>
    <div className={styles.rankControls}>
      <div className={styles.rankModes} role="group" aria-label="ランキングの種類">
        {(["progress", "fragments"] as const).map(value => <button key={value} type="button" aria-pressed={kind === value}
          disabled={busy} onClick={() => {
            if (kind === value) return;
            setBusy(true); setData(null); setError(""); setKind(value);
          }}>{value === "progress" ? "星務進捗" : "かけら"}</button>)}
      </div>
      {kind === "progress" && <label>
        <select aria-label="比べる時点" value={turn} onChange={event => {
          setBusy(true); setData(null); setError(""); setTurn(event.target.value);
        }} disabled={busy}>
          <option value="">現在の進捗</option>
          {Array.from({ length: questTurnLimit(run.rules) }, (_, index) => <option key={index} value={index + 1}>
            {index + 1}回使用した時点{index >= run.rules.maxTurns ? `（追加${index + 1 - run.rules.maxTurns}回）` : ""}
          </option>)}
        </select>
      </label>}
    </div>
    {kind === "progress" && data && <>
      <ul className={styles.stageStrip} aria-label="現在地ごとのプレイ枠数">
        {data.stages.map(({ stage, count }) => <li key={stage} data-stage={stage}>
          <Image src={`/quest/${board.stages[stage - 1].background}`} alt="" fill sizes="(max-width: 1000px) 25vw, 245px" />
          <span>{stage} {shortStage[stage - 1]}</span><strong>{count}<small>枠</small></strong>
        </li>)}
      </ul>
      <p className={styles.rankCaption}>評価の目安 · 評価点順
        {showMinimums && <span className={styles.rankMinimums}>
          設定枠 {upperSeats > 0 && `アド以上 ${upperSeats}枠`}{upperSeats > 0 && lowerSeats > 0 && " ／ "}
          {lowerSeats > 0 && `保証 ${lowerSeats}枠`}
        </span>}
      </p>
    </>}
    {error && <p role="alert">{error}</p>}
    {data?.own && !data.items.some(player => player.id === data.own?.id) &&
      <ol className={styles.rankList} aria-label="あなたの順位">{row(data.own, true)}</ol>}
    <ol className={styles.rankList}>{rows.map((player, index) => {
      const labels = index > 0
        ? minimumLines.filter(line => line.index === index).map(line => line.label) : [];
      return <Fragment key={player.id}>
        {labels.length > 0 && <li className={styles.rankMinimumLine}>{labels.join(" ／ ")}</li>}
        {row(player, player.id === data?.own?.id)}
      </Fragment>;
    })}</ol>
    {busy && <p role="status">順位を読み込んでいます…</p>}
    {data?.items.length === 0 && <p>この時点の記録はまだありません。</p>}
    <div className={styles.rankFooter}>
      {data?.nextCursor && <button type="button" disabled={busy} onClick={() => void more()}>続きを見る</button>}
      <button type="button" disabled={busy} onClick={() => { setBusy(true); setError(""); setReload(value => value + 1); }}>ランキングを更新</button>
    </div>
    <details className={styles.runDetails}><summary>集計のルール</summary>
      {kind === "progress" ? <p>プレイ枠ごとの評価点で比較します。同点は同順位です。色付きの評価は盤面と得点による目安で、救済や最低人数の調整は開催終了時の結果に反映されます。マップは各枠の現在地です。{showMinimums && " 設定枠のラインは現在の順位表での目安です。同点の途中には線を引きません。最終集計では各評価の不足分を調整します。"}</p>
        : <p>アカウントごとに全枠のかけらを合算します。塔に到達した枠のかけらは失効します。当選資格は1アカウント1回で、同数の場合は固定順です。</p>}
    </details>
  </section>;
}
