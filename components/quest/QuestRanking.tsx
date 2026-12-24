"use client";

import { useEffect, useRef, useState } from "react";
import Link from "next/link";
import { QUEST_BOARD, questPercent } from "@/functions/src/quest/engine";
import { questTurnLimit } from "@/functions/src/quest/dice";
import type { QuestProgress, QuestPublicRun } from "@/functions/src/quest/types";
import { questCall, questError, type QuestRankingData } from "@/app/lib/quest";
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
  function row(player: QuestProgress, own = false) {
    return <li key={player.id} className={own ? styles.ownRow : ""}>
      <strong>{player.rank}位　{player.displayName}{own ? "（あなた）" : ""}</strong>
      {kind === "fragments" ? <span>共通のかけら {player.sharedFragments ?? player.score}個</span> : <>
        <span>{questPercent(player.score, run.rules)}% ／ Lv.{player.level} ／ 使用{player.used}回</span>
        <small>{questPositionLabel(player.tileId, run.rules.boardVersion)}</small>
      </>}
    </li>;
  }
  if (compact) return <section className={styles.panel}>
    <h2>あなたの順位</h2>
    {error && <p role="alert">{error}</p>}
    {busy && <p role="status">順位を読み込んでいます…</p>}
    {data?.own ? <ol className={styles.ranking}>{row(data.own, true)}</ol>
      : data && <p>あなたの記録はまだありません。</p>}
    <p className={styles.small}>進捗順位は現在の{slotId}枠目。かけら順位はアカウント共通です。</p>
    <Link href={`/quest/ranking?slot=${slotId}`} prefetch={false}>ランキングを見る</Link>
  </section>;
  return <section className={styles.panel}>
    <h2>みんなの航路</h2>
    <p className={styles.small}>進捗・評価はプレイ枠ごと、プレゼントのかけらは1アカウント1行で集計します。</p>
    <label>ランキングの種類 <select aria-label="ランキングの種類" value={kind} disabled={busy} onChange={event => {
      setBusy(true); setData(null); setError(""); setKind(event.target.value as "progress" | "fragments");
    }}><option value="progress">星務進捗（プレイ枠別）</option><option value="fragments">プレゼントのかけら（アカウント別）</option></select></label>
    {kind === "progress" && <label>比べる時点 <select value={turn} onChange={event => {
      setBusy(true); setData(null); setError(""); setTurn(event.target.value);
    }} disabled={busy}>
      <option value="">現在の進捗</option>
      {Array.from({ length: questTurnLimit(run.rules) }, (_, index) => <option key={index} value={index + 1}>
        {index + 1}回使用した時点{index >= run.rules.maxTurns ? `（追加${index + 1 - run.rules.maxTurns}回）` : ""}
      </option>)}
    </select></label>}
    {kind === "progress" && <div className={styles.routes} aria-label="舞台別のプレイ枠数">
      {data?.stages.map(({ stage, count }) => <div key={stage} style={{
        backgroundImage: `linear-gradient(#151d40a8, #151d40d9), url(/quest/${QUEST_BOARD.stages[stage - 1].background})`,
        backgroundSize: "cover", color: "white",
      }}><span>{stage} {["書斎", "回廊", "庭", "塔"][stage - 1]}</span><strong>{count}枠</strong></div>)}
    </div>}
    <h2>{kind === "progress" ? "星務進捗ランキング" : "プレゼントのかけらランキング"}</h2>
    <p className={styles.small}>{kind === "progress" ? "評価点順・同点は同順位" : "全枠の有効な寄与を合算。第4ステージに到達した枠の分だけ失効し、当選資格は1アカウント1回です。"}</p>
    <details><summary>集計の詳しいルール</summary><p>{kind === "progress" ? "丸める前の評価点で枠ごとに比較します。救済による最終評価の補填は達成率には加算しません。" : "共通のかけらの多いアカウント順で比較します。当選枠の同数は固定順です。"}</p></details>
    {error && <p role="alert">{error}</p>}
    {data?.own && !data.items.some(player => player.id === data.own?.id)
      ? <ol className={styles.ranking}>{row(data.own, true)}</ol> : data && !data.own && <p>この比較時点のあなたの記録はまだありません。</p>}
    <ol className={styles.ranking}>{data?.items.map(player => row(player, player.id === data.own?.id))}</ol>
    {busy && <p role="status">航路を読み込んでいます…</p>}
    {data?.items.length === 0 && <p>この時点の記録はまだありません。</p>}
    {data?.nextCursor && <button type="button" disabled={busy} onClick={() => void more()}>次の25人を見る</button>}
    <button type="button" disabled={busy} onClick={() => { setBusy(true); setError(""); setReload(value => value + 1); }}>ランキングを更新</button>
  </section>;
}
