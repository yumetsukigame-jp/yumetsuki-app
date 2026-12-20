"use client";

import { useEffect, useState } from "react";
import { db, functions } from "../../../firebase";
import { httpsCallable } from "firebase/functions";
import { formatJstDateTime } from "@/app/lib/dateTime";
import {
  collection,
  getDocs,
  query,
  orderBy,
} from "firebase/firestore";

type AdminHistoryItem = {
  id: string;
  requestId?: string;
  status?: "pending" | "done" | "cancelled";
  image?: string | null;
  name?: string;
  cost?: number;
  uid?: string;
  userName?: string;
  userX?: string;
  requestedAt?: { toDate: () => Date } | Date | string | null;
  shipped?: boolean;
  shippedAt?: { toDate: () => Date } | Date | string | null;
};

export default function ShippingHistoryPage() {
  const [history, setHistory] = useState<AdminHistoryItem[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    let cancelled = false;

    const load = async () => {
      const q = query(
        collection(db, "shippingHistory"),
        orderBy("shippedAt", "desc")
      );

      const snap = await getDocs(q);
      const list = snap.docs.map((d) => ({
        id: d.id,
        ...d.data(),
      }));

      if (cancelled) return;
      setHistory(list);
      setLoading(false);
    };

    void load();

    return () => {
      cancelled = true;
    };
  }, []);

  // 発送済みにする
  const markAsShipped = async (item: AdminHistoryItem) => {
    setBusy(true); setError("");
    try {
      await httpsCallable(functions, "adminSetShippingStatus")({
        id: item.id, source: "history", requestId: item.requestId ?? item.id, uid: item.uid, shipped: true,
      });
      setHistory(prev => prev.map(value => value.id === item.id ? { ...value, status: "done", shipped: true, shippedAt: new Date() } : value));
    } catch (error) { setError(error instanceof Error ? error.message : "発送状態を変更できませんでした。"); }
    finally { setBusy(false); }
  };

  // Timestamp / Date 両対応
  const formatDate = (value: AdminHistoryItem["requestedAt"] | AdminHistoryItem["shippedAt"]) => {
    if (!value) return "不明";
    if (typeof value === "string") return formatJstDateTime(new Date(value));
    if (value instanceof Date) return formatJstDateTime(value);
    if ("toDate" in value) return formatJstDateTime(value.toDate());
    return "不明";
  };

  if (loading) return <p style={{ padding: 20 }}>読み込み中…</p>;

  return (
    <div style={{ padding: "20px", maxWidth: "800px", margin: "0 auto" }}>
      <h1 style={{ fontSize: "24px", marginBottom: "20px" }}>
        発送履歴（管理者）
      </h1>
      {error && <p role="alert">{error}</p>}

      <div style={{ display: "flex", flexDirection: "column", gap: "20px" }}>
        {history.map((item) => (
          <div
            key={item.id}
            style={{
              border: "1px solid #ddd",
              borderRadius: "8px",
              padding: "16px",
              display: "flex",
              gap: "16px",
              alignItems: "center",
            }}
          >
            {item.image && (
              <img
                src={item.image}
                alt={item.name}
                style={{
                  width: "80px",
                  height: "80px",
                  objectFit: "contain",
                }}
              />
            )}

            <div style={{ flex: 1 }}>
              {/* ★ ユーザー名と X アカウントを表示 */}
              <p><strong>ユーザー名：</strong> {item.userName || "未登録"}</p>

              <p>
                <strong>X：</strong>{" "}
                {item.userX ? (
                  <a
                    href={`https://x.com/${item.userX.replace("@", "")}`}
                    target="_blank"
                    style={{ color: "blue" }}
                  >
                    {item.userX}
                  </a>
                ) : (
                  "未登録"
                )}
              </p>

              <p><strong>ユーザーID：</strong> {item.uid}</p>
              <p><strong>発送物：</strong> {item.name}</p>
              <p><strong>ポイント：</strong> {item.cost} pt</p>

              <p>
                <strong>依頼日時：</strong>{" "}
                {formatDate(item.requestedAt)}
              </p>

              <p>
                <strong>発送状態：</strong>{" "}
                <span style={{ color: item.shipped ? "green" : "orange" }}>
                  {item.status === "cancelled" ? "申請キャンセル済み" : item.shipped ? "発送済み" : "準備中"}
                </span>
              </p>

              {item.shippedAt && (
                <p>
                  <strong>発送日時：</strong>{" "}
                  {formatDate(item.shippedAt)}
                </p>
              )}
            </div>

            {!item.shipped && item.status !== "cancelled" && (
              <button
                disabled={busy || !item.uid}
                onClick={() => void markAsShipped(item)}
                style={{
                  padding: "10px 16px",
                  background: "#4f46e5",
                  color: "white",
                  borderRadius: "8px",
                  border: "none",
                  cursor: "pointer",
                  height: "40px",
                }}
              >
                発送済みにする
              </button>
            )}
          </div>
        ))}
      </div>
    </div>
  );
}
