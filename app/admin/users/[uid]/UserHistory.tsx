"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { doc, getDoc } from "firebase/firestore";
import { httpsCallable } from "firebase/functions";
import Link from "next/link";
import { db, functions } from "@/firebase";
import { formatJstDateTime } from "@/app/lib/dateTime";
import PointEditor from "@/components/admin/PointEditor";

type User = { points?: number; email?: string; name?: string; displayName?: string; totalLoginDays?: number };
type Entry = { id: string; added: number; createdAt: number; source: string | null; code: string | null;
  type: string | null; reason: string | null; pointsAfter: number | null };
type Cursor = { seconds: number; nanoseconds: number; id: string };
type Page = { items: Entry[]; nextCursor: Cursor | null };
const sourceLabels: Record<string, string> = {
  "admin-edit": "管理者による編集", "shipping-cancel": "発送申請キャンセル", "nanika-gacha": "何かの景品ガチャ",
  neraiuchi: "狙い撃ち", "reward-redemption": "商品交換", "gacha-shipping": "ガチャの発送申請",
};

export default function UserHistory({ uid }: { uid: string }) {
  const [user, setUser] = useState<User | null>(null);
  const [history, setHistory] = useState<Entry[]>([]);
  const [cursor, setCursor] = useState<Cursor | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");
  const guard = useRef(false);
  const load = useCallback(async (position?: Cursor) => {
    if (guard.current) return;
    guard.current = true; setLoading(true); setError("");
    try {
      const [snapshot, result] = await Promise.all([
        getDoc(doc(db, "users", uid)),
        httpsCallable<{ uid: string; cursor?: Cursor }, Page>(functions, "adminGetPointHistory")({ uid, ...(position ? { cursor: position } : {}) }),
      ]);
      if (!snapshot.exists()) throw new Error("ユーザーが見つかりません。");
      setUser(snapshot.data() as User);
      setHistory(previous => position ? [...new Map([...previous, ...result.data.items].map(item => [item.id, item])).values()] : result.data.items);
      setCursor(result.data.nextCursor);
    } catch (error) { setError(error instanceof Error ? error.message : "履歴を取得できませんでした。"); }
    finally { guard.current = false; setLoading(false); }
  }, [uid]);
  useEffect(() => { void Promise.resolve().then(() => load()); }, [load]);
  return <div style={{ padding: 20, maxWidth: 700, margin: "0 auto" }}>
    <nav><Link href="/admin/users">ユーザー一覧</Link></nav>
    <h1>ユーザー管理・ポイント履歴</h1>
    <button type="button" disabled={loading} onClick={() => void load()}>再取得</button>
    {error && <p role="alert">{error}</p>}
    {loading && <p role="status">読み込み中…</p>}
    {user && <>
      <section style={{ padding: 12, border: "1px solid #ccc", borderRadius: 8, marginTop: 12 }}>
        <p><strong>ユーザー：</strong>{user.displayName || user.name || "不明"}</p>
        <p><strong>UID：</strong>{uid}</p>
        <p><strong>メール：</strong>{user.email || "不明"}</p>
        <p><strong>現在の残高：</strong>{user.points ?? 0} pt</p>
        <p><strong>累計ログイン日数：</strong>{user.totalLoginDays ?? 0} 日</p>
        <PointEditor uid={uid} currentPoints={user.points ?? 0} onSaved={async points => {
          setUser(previous => previous ? { ...previous, points } : previous); await load();
        }} />
      </section>
      <h2>ポイント履歴</h2>
      <p>50件ずつ読み込みます。履歴なしの編集や過去の未記録処理があるため、履歴の合計は現在の残高とは限りません。</p>
      {!loading && !error && history.length === 0 && <p>履歴がありません。</p>}
      {history.map(item => <section key={item.id} style={{ padding: 12, marginTop: 12, border: "1px solid #ccc", borderRadius: 8 }}>
        <p><strong>増減：</strong>{item.added > 0 ? "+" : ""}{item.added} pt</p>
        <p><strong>理由：</strong>{item.reason || sourceLabels[item.source ?? ""] || item.type || (item.code ? "ポイントコード" : "ポイント処理")}</p>
        {item.code && <p><strong>コード：</strong>{item.code}</p>}
        {item.pointsAfter !== null && <p><strong>変更後の残高：</strong>{item.pointsAfter} pt</p>}
        <p><strong>日時：</strong>{item.createdAt ? formatJstDateTime(new Date(item.createdAt)) : "不明"}</p>
      </section>)}
      {cursor && <button type="button" disabled={loading} onClick={() => void load(cursor)}>次の50件を見る</button>}
    </>}
  </div>;
}
