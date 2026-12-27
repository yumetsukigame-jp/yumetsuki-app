"use client";

import { useEffect, useId, useRef, useState } from "react";
import Image from "next/image";
import type { NanikaTier } from "@/app/lib/nanikaGacha";
import { NANIKA_WINNING_STATUS_LABELS, type NanikaWinningPage } from "@/app/lib/nanikaWinningHistoryTypes";
import { formatJstDateTime } from "@/app/lib/dateTime";
import styles from "./nanika.module.css";

function WinningThumbnail({ image, name }: { image: string | null; name: string }) {
  const [failed, setFailed] = useState(false);
  return image && !failed ? <Image src={image} alt={`${name}の縮小画像`} width={64} height={88}
    unoptimized loading="lazy" className={styles.winningThumbnail} onError={() => setFailed(true)} /> :
    <span className={styles.winningImageMissing}>画像なし</span>;
}

export default function NanikaWinningHistory({ tier }: { tier: NanikaTier }) {
  const [open, setOpen] = useState(false);
  const [page, setPage] = useState<NanikaWinningPage | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const panelId = useId();
  const controller = useRef<AbortController | null>(null), generation = useRef(0), guard = useRef(false);
  useEffect(() => () => { generation.current++; controller.current?.abort(); }, []);

  async function load(cursor?: string) {
    if (guard.current) return;
    const ticket = ++generation.current;
    guard.current = true; setBusy(true); setError("");
    const request = new AbortController(); controller.current = request;
    try {
      const params = new URLSearchParams({ tier, ...(cursor ? { cursor } : {}) });
      const response = await fetch(`/api/nanika-gacha/history?${params}`, { cache: "no-store", signal: request.signal });
      if (!response.ok) throw Error(response.status === 400 ? "履歴の表示期間が変わりました。「最新の履歴に更新」を押してください。" : "当選履歴を取得できませんでした。もう一度お試しください。");
      const result = await response.json() as NanikaWinningPage;
      if (generation.current !== ticket) return;
      setPage(previous => cursor && previous ? { ...result,
        items: [...new Map([...previous.items, ...result.items].map(item => [item.id, item])).values()] } : result);
    } catch (error) {
      if (generation.current === ticket && !request.signal.aborted) setError(error instanceof Error ? error.message : "当選履歴を取得できませんでした。");
    } finally {
      if (generation.current === ticket) { guard.current = false; setBusy(false); }
    }
  }
  function toggle() {
    if (open) {
      generation.current++; controller.current?.abort(); guard.current = false; setBusy(false); setOpen(false);
    } else {
      setOpen(true);
      if (!page) void load();
    }
  }
  return <div className={styles.winningHistory}>
    <button type="button" aria-expanded={open} aria-controls={panelId} onClick={toggle}>{open ? "当選履歴を閉じる" : "当選履歴"}</button>
    {open && <section id={panelId} aria-label="このガチャの当選履歴" className={styles.historyPanel}>
      <h3>直近1か月の当選履歴</h3>
      <p className={styles.note}>この種類のガチャを引いた全ユーザーの履歴です。20件ずつ、新しい順に表示します。開催回をまたいだ履歴も含みます。</p>
      {page && <p className={styles.note}>対象期間：{formatJstDateTime(new Date(page.since))} ～ {formatJstDateTime(new Date(page.asOf))}（日本時間）</p>}
      <div className={styles.actions}><button type="button" disabled={busy} onClick={() => void load()}>最新の履歴に更新</button></div>
      {error && <p role="alert" className={styles.error}>{error}</p>}
      {busy && <p role="status">当選履歴を読み込んでいます…</p>}
      {!busy && !error && page?.items.length === 0 && <p>直近1か月の当選履歴はありません。</p>}
      <ol className={styles.winningList}>
        {page?.items.map(item => <li key={item.id} className={styles.winningEntry}>
          <div className={styles.winningPrize}>
            <WinningThumbnail key={item.image} image={item.image} name={item.name} />
            <div className={styles.winningPrizeInfo}><strong>{item.name}</strong>
              <span className={styles.winningStatus} data-status={item.status}>{NANIKA_WINNING_STATUS_LABELS[item.status]}</span></div>
          </div>
          <p>ニックネーム：{item.nickname}</p>
          <p className={styles.note}>当選日時：<time dateTime={new Date(item.acceptedAt).toISOString()}>{formatJstDateTime(new Date(item.acceptedAt))}</time></p>
          {item.points !== null && <p>受取ポイント：{item.points.toLocaleString("ja-JP")} pt{item.automatic ? "（期限切れによる自動受取）" : ""}</p>}
          {item.expired && <p className={styles.note}>受取期限を過ぎており、自動ポイント化の処理待ちです。</p>}
        </li>)}
      </ol>
      {page?.nextCursor && <button type="button" disabled={busy} onClick={() => void load(page.nextCursor!)}>次の20件を表示</button>}
    </section>}
  </div>;
}
