"use client";

import React from "react";
import { useEffect, useState } from "react";
import { auth, db, functions } from "@/firebase";
import {
  collection,
  query,
  orderBy,
  limit,
  getDocs,
} from "firebase/firestore";
import { httpsCallable } from "firebase/functions";
import { onAuthStateChanged } from "firebase/auth";
import { withRetry } from "@/app/lib/retry";
import { formatJstDateTime } from "@/app/lib/dateTime";
import Link from "next/link";

export default function AdminTopPage() {
  const [dailyGachaTime, setDailyGachaTime] = useState<string | null>(null);
  const [dailyNibuichiTime, setDailyNibuichiTime] = useState<string | null>(null);

  const [running, setRunning] = useState(false);
  const [pendingShipping, setPendingShipping] = useState<number>(0);
  const [pendingShippingStatus, setPendingShippingStatus] = useState<
    "loading" | "loaded" | "error"
  >("loading");

  const [openAuto, setOpenAuto] = useState(false);

  /* --------------------------------------------------
     ログ読み込み
  -------------------------------------------------- */
  const loadLogs = async () => {
    try {
      const q = query(
        collection(db, "systemLogs"),
        orderBy("executedAt", "desc"),
        limit(20)
      );
      const snap = await getDocs(q);

      let gacha: string | null = null;
      let nibuichi: string | null = null;

      snap.forEach((d) => {
        const data = d.data();
        const ts =
          data.executedAt?.toDate?.() instanceof Date
            ? data.executedAt.toDate()
            : null;

        if (!gacha && data.type === "dailyReset" && ts) {
          gacha = formatJstDateTime(ts);
        }
        if (!nibuichi && data.type === "nibuichiDailyReset" && ts) {
          nibuichi = formatJstDateTime(ts);
        }
      });

      setDailyGachaTime(gacha);
      setDailyNibuichiTime(nibuichi);
    } catch (e) {
      console.error("loadLogs error:", e);
    }
  };

  /* --------------------------------------------------
     未発送数読み込み（shippingPending を正本とし、旧データは後方互換）
  -------------------------------------------------- */
  const loadPendingShipping = async () => {
    setPendingShippingStatus("loading");
    try {
      const pendingSnap = await getDocs(collection(db, "shippingPending"));

      if (pendingSnap.size > 0) {
        setPendingShipping(pendingSnap.size);
        setPendingShippingStatus("loaded");
        return;
      }

      const legacySnap = await getDocs(collection(db, "selectedRewards"));
      const count = legacySnap.docs.filter((d) => {
        const rewardData = d.data();
        return rewardData.shipped === false || rewardData.status === "pending";
      }).length;

      setPendingShipping(count);
      setPendingShippingStatus("loaded");
    } catch (e) {
      console.error("loadPendingShipping error:", e);
      setPendingShippingStatus("error");
    }
  };

  /* --------------------------------------------------
     手動リセット
  -------------------------------------------------- */
  const runManual = async (type: "gacha" | "nibuichi") => {
    if (running) return;
    setRunning(true);

    try {
      if (type === "gacha") {
        const fn = httpsCallable(functions, "manualResetDailyGacha");
        await fn();
        alert("ガチャの手動リセットが完了しました");
      } else {
        const fn = httpsCallable(functions, "manualResetNibuichiDaily");
        await fn();
        alert("ニブイチの手動リセットが完了しました");
      }

      await loadLogs();
    } catch (e: unknown) {
      console.error("manual reset error:", e);
      const message = e instanceof Error ? e.message : "不明なエラー";
      alert("エラー: " + message);
    }

    setRunning(false);
  };

  /* --------------------------------------------------
     管理者チェック
  -------------------------------------------------- */
  useEffect(() => {
    const unsub = onAuthStateChanged(auth, (user) => {
      if (!user) return;

      void withRetry(() => loadLogs(), 2, 500, 10000).catch((error) => {
        console.error("管理者トップのログ読み込みに失敗しました", error);
      });
      void withRetry(() => loadPendingShipping(), 2, 500, 10000).catch((error) => {
        console.error("管理者トップの発送件数読み込みに失敗しました", error);
      });
    });

    return () => unsub();
  }, []);

  return (
    <div
      style={{
        padding: "20px",
        maxWidth: "700px",
        margin: "0 auto",
      }}
    >
      <h1 style={{ textAlign: "center" }}>管理者トップページ</h1>

      {/* 📦 発送状況（常に展開） */}
      <Section title="📦 発送状況" alwaysOpen>
        {pendingShippingStatus === "loading" ? (
          <div style={statusBox}>発送状況を取得中…</div>
        ) : pendingShippingStatus === "error" ? (
          <div style={statusBox}>発送状況を取得できませんでした</div>
        ) : pendingShipping > 0 ? (
          <div style={statusBox}>
            発送が必要なアイテムが <b>{pendingShipping}</b> 件あります
          </div>
        ) : (
          <div style={statusBoxGreen}>発送が必要なものはありません</div>
        )}
      </Section>

      {/* ⏱ 自動更新ステータス */}
      <div style={{ marginTop: "32px" }}>
        <h2
          onClick={() => setOpenAuto((v) => !v)}
          style={{
            marginBottom: "12px",
            borderLeft: "6px solid #2563eb",
            paddingLeft: "10px",
            cursor: "pointer",
            display: "flex",
            justifyContent: "space-between",
            alignItems: "center",
            userSelect: "none",
          }}
        >
          ⏱ 自動更新ステータス
          <span style={{ fontSize: 20 }}>{openAuto ? "▲" : "▼"}</span>
        </h2>

        {openAuto && (
          <div style={{ display: "flex", flexDirection: "column", gap: "12px" }}>
            <div style={statusBox}>
              <p>ガチャ最終更新：{dailyGachaTime ?? "記録なし"}</p>
              <button onClick={() => runManual("gacha")} disabled={running} style={buttonStyle}>
                ガチャを手動リセット
              </button>
            </div>

            <div style={statusBox}>
              <p>ニブイチ最終更新：{dailyNibuichiTime ?? "記録なし"}</p>
              <button onClick={() => runManual("nibuichi")} disabled={running} style={buttonStyle}>
                ニブイチを手動リセット
              </button>
            </div>
          </div>
        )}
      </div>

      {/* 🎯 ニブイチ管理 */}
      <Section title="🎯 ニブイチ管理" showFirstOnly>
        <MenuLink href="/admin/nibuichi">ニブイチ管理トップ</MenuLink>
        <MenuLink href="/admin/nibuichi/edit-stats">総合戦績の修正</MenuLink>
        <MenuLink href="/admin/nibuichi/history">日別履歴 & 予想一覧</MenuLink>
      </Section>

      {/* 👤 ユーザー管理 */}
      <Section title="👤 ユーザー管理" forceCollapseAll>
        <MenuLink href="/admin/users">ユーザー管理</MenuLink>
        <MenuLink href="/admin/history">ポイント履歴</MenuLink>
      </Section>

      {/* 🔑 コード管理 */}
      <Section title="🔑 コード管理" forceCollapseAll>
        <MenuLink href="/admin/codes">コード一覧</MenuLink>
        <MenuLink href="/admin/create-code">新しいコードを発行</MenuLink>
      </Section>

      {/* 🎰 ガチャ管理 */}
      <Section title="🎰 ガチャ管理" forceCollapseAll>
        <MenuLink href="/admin/gacha">ガチャコード発行</MenuLink>
        <MenuLink href="/admin/gacha/manage">ガチャ管理（一覧・編集）</MenuLink>
        <MenuLink href="/admin/gacha/list">ガチャアーカイブ</MenuLink>
        <MenuLink href="/admin/gacha/results">ガチャ結果一覧</MenuLink>
      </Section>

      {/* 📦 発送管理 */}
      <Section title="📦 発送管理" forceCollapseAll>
        <MenuLink href="/admin/rewards">発送物一覧</MenuLink>
        <MenuLink href="/admin/rewards/add">発送物を作成</MenuLink>
        <MenuLink href="/admin/shipping">発送管理・発送履歴</MenuLink>
        <MenuLink href="/admin/shipping/stats">発送数集計</MenuLink>
      </Section>

      {/* 🧠 クイズ管理 */}
      <Section title="🧠 クイズ管理" forceCollapseAll>
        <MenuLink href="/admin/quizzes">クイズ一覧</MenuLink>
        <MenuLink href="/admin/quizzes/add">クイズを作成</MenuLink>
        <MenuLink href="/quizzes/archive">完了済みクイズ一覧</MenuLink>
        <MenuLink href="/quizzes/ranking">クイズランキング</MenuLink>
      </Section>

      {/* 🖼 画像管理 */}
      <Section title="ゆめつきクエスト管理" forceCollapseAll>
        <MenuLink href="/admin/quest">開催設定・試算・公開・付与・集計</MenuLink>
      </Section>

      <Section title="🎯 狙い撃ち管理" forceCollapseAll>
        <MenuLink href="/admin/neraiuchi">狙い撃ちの企画・公開・参加結果</MenuLink>
      </Section>

      <Section title="何かの景品ガチャ管理" forceCollapseAll>
        <MenuLink href="/admin/nanika-gacha">各カテゴリーの設定・参加条件・抽選結果</MenuLink>
        <MenuLink href="/admin/nanika-gacha/archive">専用開催回アーカイブ</MenuLink>
      </Section>

      <Section title="🖼 画像管理" forceCollapseAll>
        <MenuLink href="/admin/images/upload">画像アップロード</MenuLink>
        <MenuLink href="/admin/images">画像一覧</MenuLink>
        <MenuLink href="/admin/nanika-gacha/images">何かの景品ガチャ（画像・一括アップロード・容量整理）</MenuLink>
      </Section>
    </div>
  );
}

/* ------------------------------
   セクション（折りたたみ対応）
------------------------------ */
type SectionProps = {
  title: string;
  children: React.ReactNode;
  alwaysOpen?: boolean;
  showFirstOnly?: boolean;
  forceCollapseAll?: boolean;
};

function Section({
  title,
  children,
  alwaysOpen = false,
  showFirstOnly = false,
  forceCollapseAll = false,
}: SectionProps) {
  const [open, setOpen] = useState(false);

  const items = React.Children.toArray(children);
  const firstItem = items[0];
  const restItems = items.slice(1);

  if (alwaysOpen) {
    return (
      <div style={{ marginTop: "32px" }}>
        <h2
          style={{
            marginBottom: "12px",
            borderLeft: "6px solid #2563eb",
            paddingLeft: "10px",
          }}
        >
          {title}
        </h2>
        <div style={{ display: "flex", flexDirection: "column", gap: "12px" }}>
          {items}
        </div>
      </div>
    );
  }

  return (
    <div style={{ marginTop: "32px" }}>
      <div
        onClick={() => setOpen(!open)}
        style={{
          marginBottom: "12px",
          borderLeft: "6px solid #2563eb",
          paddingLeft: "10px",
          cursor: "pointer",
          display: "flex",
          justifyContent: "space-between",
          alignItems: "center",
          userSelect: "none",
        }}
      >
        <h2 style={{ margin: 0 }}>{title}</h2>
        <span style={{ fontSize: 20 }}>{open ? "▲" : "▼"}</span>
      </div>

      {showFirstOnly && (
        <div style={{ display: "flex", flexDirection: "column", gap: "12px" }}>
          {firstItem}
          {open && restItems}
        </div>
      )}

      {forceCollapseAll && open && (
        <div style={{ display: "flex", flexDirection: "column", gap: "12px" }}>
          {items}
        </div>
      )}
    </div>
  );
}

/* ------------------------------
   メニューリンク
------------------------------ */
type MenuLinkProps = {
  href: string;
  children: React.ReactNode;
};

function MenuLink({ href, children }: MenuLinkProps) {
  return (
    <Link
      href={href}
      style={{
        padding: "12px",
        background: "#2563eb",
        color: "white",
        borderRadius: "8px",
        textDecoration: "none",
        fontSize: "18px",
        textAlign: "center",
      }}
    >
      {children}
    </Link>
  );
}

/* ------------------------------
   スタイル
------------------------------ */
const statusBox = {
  padding: "12px",
  background: "#f3f4f6",
  borderRadius: "8px",
  border: "1px solid #ddd",
};

const statusBoxGreen = {
  padding: "12px",
  background: "#e0f7e9",
  borderRadius: "8px",
  border: "1px solid #8cd39b",
};

const buttonStyle = {
  marginTop: "8px",
  padding: "8px 12px",
  background: "#2563eb",
  color: "white",
  borderRadius: "6px",
  border: "none",
  cursor: "pointer",
};
