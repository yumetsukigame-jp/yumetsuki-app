"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import Link from "next/link";
import { httpsCallable } from "firebase/functions";
import { db, functions } from "../../../firebase";
import {
  collection,
  getDocs,
  doc,
  updateDoc,
  getDoc,
  query,
  orderBy,
} from "firebase/firestore";
import LoadingState from "@/app/components/LoadingState";
import { withRetry } from "@/app/lib/retry";
import { formatJstDateTime } from "@/app/lib/dateTime";
import ShippingPoints from "@/components/nanika-gacha/ShippingPoints";
import { NANIKA_TIERS, type NanikaTier } from "@/app/lib/nanikaGacha";
import { nanikaPsaDetails } from "@/app/lib/nanikaWinningPrize";

type UserData = {
  name?: string;
  email?: string;
  xAccount?: string;
  displayName?: string;
  xAccountConfirmed?: boolean;
};

type PendingItem = {
  id: string;
  uid: string;
  source: "pending" | "done" | "legacy" | "history";
  requestId?: string;
  rewardId?: string;
  name?: string;
  cost?: number;
  nanikaImageId?: string;
  image?: string | null;
  requestedAt?: { toDate: () => Date } | Date | number | string | null;
  timestamp?: { toDate: () => Date } | Date | number | string | null;
  shipped?: boolean;
  shippedAt?: { toDate: () => Date } | Date | number | string | null;
  status?: "pending" | "done" | "cancelled";
  refundPoints?: number;
  refundRightTier?: NanikaTier;
  fulfillmentSource?: string;
  userName?: string;
  userEmail?: string;
  userX?: string;
  userNickname?: string;
  xAccountConfirmed?: boolean;
};

function compensationLabel(refundPoints = 0, rightTier?: NanikaTier) {
  const tier = NANIKA_TIERS.find(tier => tier.id === rightTier);
  return tier ? `${tier.label}の当選権利1回分を付与` : `${refundPoints}ポイント返還`;
}

export default function ShippingAdminPage() {
  const [list, setList] = useState<PendingItem[]>([]);
  const [statusFilter, setStatusFilter] = useState<"pending" | "done" | "cancelled" | "all">(
    "pending"
  );
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState(false);
  const [retryKey, setRetryKey] = useState(0);
  const [busy, setBusy] = useState(false);
  const [operationMessage, setOperationMessage] = useState("");
  const [operationError, setOperationError] = useState("");
  const operationGuard = useRef(false);

  const [openMap, setOpenMap] = useState<{ [id: string]: boolean }>({});
  const [page, setPage] = useState(1);
  const perPage = 10;

  const toggleOpen = (id: string, defaultOpen: boolean) => {
    setOpenMap((prev) => ({ ...prev, [id]: !(prev[id] ?? defaultOpen) }));
  };

  /* --------------------------------------------------
     データ取得（未発送・発送済み・過去履歴を統合）
  -------------------------------------------------- */
  const fetchData = useCallback(async () => {
    try {
    const [pendingSnap, doneSnap, legacySnap, historySnap] = await Promise.all([
      withRetry(
        () =>
          getDocs(
            query(collection(db, "shippingPending"), orderBy("requestedAt", "desc"))
          ),
        2,
        500,
        10_000
      ),
      withRetry(() => getDocs(collection(db, "shippingDone")), 2, 500, 10_000),
      withRetry(() => getDocs(collection(db, "selectedRewards")), 2, 500, 10_000),
      withRetry(() => getDocs(collection(db, "shippingHistory")), 2, 500, 10_000),
    ]);

    const loadShippingItem = async (
      d: (typeof pendingSnap.docs)[number],
      source: PendingItem["source"]
    ): Promise<PendingItem | null> => {
      const sourceDocumentId = d.id;
      const rewardData = d.data();
      const uid =
        typeof rewardData.uid === "string"
          ? rewardData.uid
          : source === "legacy"
            ? sourceDocumentId
            : null;

      if (!uid) {
        console.warn("発送データに uid がありません:", sourceDocumentId);
        return null;
      }

      const userSnap = await withRetry(
        () => getDoc(doc(db, "users", uid)),
        2,
        500,
        10_000
      );
      const userData = userSnap.exists() ? (userSnap.data() as UserData) : null;

      return {
        id: sourceDocumentId,
        uid,
        ...rewardData,
        name: rewardData.name ?? rewardData.rewardName ?? "名称不明",
        requestedAt: rewardData.requestedAt ?? rewardData.timestamp ?? null,
        source,
        fulfillmentSource: typeof rewardData.source === "string" ? rewardData.source : undefined,
        userName: userData?.name ?? "不明",
        userEmail: userData?.email ?? "不明",
        userX: userData?.xAccount ?? "不明",
        userNickname: userData?.displayName ?? "名無し",
        xAccountConfirmed: userData?.xAccountConfirmed ?? false,
      };
    };

    const loadItems = async (
      docs: (typeof pendingSnap.docs),
      source: PendingItem["source"]
    ) =>
      (await Promise.all(docs.map((item) => loadShippingItem(item, source)))).filter(
        (item): item is PendingItem => item !== null
      );

    const [pendingItems, doneItems, legacyItems, historyItems] = await Promise.all([
      loadItems(pendingSnap.docs, "pending"),
      loadItems(doneSnap.docs, "done"),
      loadItems(legacySnap.docs, "legacy"),
      loadItems(historySnap.docs, "history"),
    ]);

    const toComparableTime = (
      value?:
        | PendingItem["requestedAt"]
        | PendingItem["timestamp"]
        | PendingItem["shippedAt"]
    ) => {
      if (!value) return 0;
      if (value instanceof Date) return value.getTime();
      if (typeof value === "object" && "toDate" in value) {
        return value.toDate().getTime();
      }
      return new Date(value).getTime();
    };

    const requestKey = (item: PendingItem) => {
      if (item.requestId) return `request:${item.requestId}`;

      const eventTime =
        item.status === "done" || item.shipped || item.source === "history"
          ? item.shippedAt
          : item.requestedAt ?? item.timestamp;

      return [
        item.uid,
        item.rewardId ?? item.name ?? "unknown",
        toComparableTime(eventTime),
      ].join(":");
    };

    const currentItems = [...pendingItems, ...doneItems];
    const currentRequestKeys = new Set(currentItems.map(requestKey));

    for (const item of legacyItems) {
      if (!currentRequestKeys.has(requestKey(item))) {
        currentItems.push(item);
        currentRequestKeys.add(requestKey(item));
      }
    }

    const data = [...currentItems];
    for (const item of historyItems) {
      const key = requestKey(item);
      if (!currentRequestKeys.has(key)) {
        data.push(item);
        currentRequestKeys.add(key);
      }
    }

    data.sort((a, b) => {
      const tA = toComparableTime(a.shippedAt ?? a.requestedAt ?? a.timestamp);
      const tB = toComparableTime(b.shippedAt ?? b.requestedAt ?? b.timestamp);
      return tB - tA;
    });

    setList(data);
    setLoadError(false);
    setLoading(false);
    } catch (error) {
      console.error("発送管理データの読み込みに失敗しました", error);
      setLoadError(true);
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    const timer = window.setTimeout(() => {
      void fetchData();
    }, 0);

    return () => window.clearTimeout(timer);
  }, [fetchData, retryKey]);

  /* --------------------------------------------------
     発送済みフラグ切り替え ＋ 履歴保存
  -------------------------------------------------- */
  const toggleShipped = async (shipped: boolean, item: PendingItem) => {
    if (operationGuard.current) return;
    operationGuard.current = true; setBusy(true); setOperationError(""); setOperationMessage("");
    try {
      await httpsCallable(functions, "adminSetShippingStatus")({
        id: item.id, source: item.source, requestId: item.requestId ?? item.id, uid: item.uid, shipped: !shipped,
      });
      await fetchData();
    } catch (error) { setOperationError(error instanceof Error ? error.message : "発送状態を変更できませんでした。"); }
    finally { operationGuard.current = false; setBusy(false); }
  };

  const cancelShipping = async (item: PendingItem, method: FormDataEntryValue | null) => {
    if (operationGuard.current) return;
    const requestId = item.requestId ?? item.id;
    let compensation: { refundPoints: number } | { refundRight: "original" | NanikaTier };
    let label: string;
    if (method === "points") {
      const adjustable = !!item.nanikaImageId || item.image?.startsWith("/api/nanika-gacha/images/") ||
        item.fulfillmentSource === "nanika-gacha" || item.fulfillmentSource === "neraiuchi" ||
        requestId.startsWith("gacha_") || item.name?.includes("（ガチャ）");
      const input = adjustable ? window.prompt("キャンセル時にポイントへ変換する金額を入力してください（0以上の整数）", String(item.cost ?? 0)) : String(item.cost ?? "");
      if (input === null) return;
      const refundPoints = Number(input);
      if (!input.trim() || !Number.isSafeInteger(refundPoints) || refundPoints < 0) {
        setOperationError("返還ポイントは0以上の整数で指定してください。"); return;
      }
      compensation = { refundPoints };
      label = compensationLabel(refundPoints);
    } else {
      const tier = method === "original" ? "original" : NANIKA_TIERS.find(tier => tier.id === method)?.id;
      if (!tier) return;
      compensation = { refundRight: tier };
      label = tier === "original" ? "元のガチャの当選権利1回分を付与" : compensationLabel(0, tier);
    }
    if (!window.confirm(`${item.userNickname}さんの「${item.name}」の発送申請を本当にキャンセルしますか？\n補償：${label}\n発送は行われず、この操作は取り消せません。`)) return;
    operationGuard.current = true; setBusy(true); setOperationError(""); setOperationMessage("");
    try {
      const response = await httpsCallable<unknown, { refundPoints: number; refundRightTier?: NanikaTier; stockRestored: boolean }>(functions, "adminCancelShipping")({
        id: item.id, source: item.source, requestId, uid: item.uid, ...compensation, confirmed: true,
      });
      setOperationMessage(`申請をキャンセルしました（${compensationLabel(response.data.refundPoints, response.data.refundRightTier)}）。${response.data.stockRestored ? "在庫・抽選候補を戻しました。" : "自動で戻せる在庫がないため、景品の管理状況をご確認ください。"}`);
      await fetchData();
    } catch (error) { setOperationError(error instanceof Error ? error.message : "キャンセル結果を確認できませんでした。同じ内容で再試行してください。"); }
    finally { operationGuard.current = false; setBusy(false); }
  };

  /* --------------------------------------------------
     Xアカウント確定
  -------------------------------------------------- */
  const confirmXAccount = async (uid: string) => {
    const userRef = doc(db, "users", uid);
    await updateDoc(userRef, {
      xAccountConfirmed: true,
    });
    fetchData();
  };

  if (loading) return <LoadingState message="発送管理データを読み込み中…" />;

  if (loadError) {
    return (
      <div style={{ padding: 20, textAlign: "center" }}>
        <p>発送管理データを取得できませんでした。</p>
        <button
          type="button"
          onClick={() => {
            setLoading(true);
            setLoadError(false);
            setRetryKey((key) => key + 1);
          }}
          style={{
            padding: "8px 16px",
            border: "none",
            borderRadius: 6,
            background: "#2563eb",
            color: "white",
            cursor: "pointer",
          }}
        >
          再取得
        </button>
      </div>
    );
  }

  const isDone = (item: PendingItem) =>
    item.status !== "cancelled" && (item.source === "done" ||
    item.source === "history" ||
    item.status === "done" ||
    Boolean(item.shipped));
  const filteredList = list.filter((item) => {
    if (statusFilter === "all") return true;
    if (statusFilter === "cancelled") return item.status === "cancelled";
    if (item.status === "cancelled") return false;
    return statusFilter === "done" ? isDone(item) : !isDone(item);
  });
  const paginatedList = filteredList.slice((page - 1) * perPage, page * perPage);

  const formatDate = (value: PendingItem["requestedAt"] | PendingItem["timestamp"] | PendingItem["shippedAt"] | null | undefined) => {
    if (!value) return "日時不明";
    if (value instanceof Date) return formatJstDateTime(value);
    if (typeof value === "object" && "toDate" in value) return formatJstDateTime(value.toDate());
    return formatJstDateTime(new Date(value));
  };

  return (
    <div style={{ padding: "20px", maxWidth: "900px", margin: "0 auto" }}>
      <h1 style={{ fontSize: "24px", marginBottom: "20px" }}>
        発送管理
      </h1>
      <p style={{ color: "#555", marginTop: -12 }}>
        未発送の依頼確認と発送済み履歴を、この画面でまとめて管理できます。
      </p>
      {operationError && <p role="alert">{operationError}</p>}
      {operationMessage && <p role="status">{operationMessage}</p>}

      <div style={{ display: "flex", gap: 8, marginBottom: 20, flexWrap: "wrap" }}>
        {([
          ["pending", "未発送"],
          ["done", "発送済み"],
          ["cancelled", "キャンセル済み"],
          ["all", "すべて"],
        ] as const).map(([value, label]) => (
          <button
            key={value}
            type="button"
            onClick={() => {
              setStatusFilter(value);
              setPage(1);
            }}
            style={{
              padding: "8px 12px",
              border: "1px solid #2563eb",
              borderRadius: 6,
              background: statusFilter === value ? "#2563eb" : "white",
              color: statusFilter === value ? "white" : "#2563eb",
              cursor: "pointer",
              fontWeight: "bold",
            }}
          >
            {label}（
            {value === "all"
              ? list.length
              : list.filter((item) => value === "cancelled" ? item.status === "cancelled" : item.status !== "cancelled" && (value === "done" ? isDone(item) : !isDone(item)))
                .length}
            ）
          </button>
        ))}
      </div>

      <div style={{ display: "flex", flexDirection: "column", gap: "20px" }}>
        {paginatedList.map((item) => {
          const itemIsDone = isDone(item);
          const isOpen = openMap[item.id] ?? !itemIsDone;
          const psa = isOpen ? nanikaPsaDetails(item.nanikaImageId, item.image) : null;

          return (
            <div
              key={item.id}
              style={{
                border: "1px solid #ddd",
                borderRadius: "8px",
                padding: "16px",
                background: itemIsDone ? "#f5f5f5" : "#fffbe6",
              }}
            >
              {/* ▼ ヘッダー */}
              <div
                onClick={() => toggleOpen(item.id, !itemIsDone)}
                style={{
                  display: "flex",
                  alignItems: "center",
                  justifyContent: "space-between",
                  cursor: "pointer",
                }}
              >
                <div style={{ display: "flex", alignItems: "center", gap: "12px" }}>
                  {item.image && (
                    <img
                      src={item.image}
                      alt={item.name}
                      style={{
                        width: "40px",
                        height: "40px",
                        objectFit: "contain",
                        borderRadius: "6px",
                      }}
                    />
                  )}

                  <div>
                    <strong>{item.name}</strong>
                    <br />
                    <span style={{ fontSize: "13px", color: "#444" }}>
                      {item.userNickname}（{item.userX}）
                    </span>
                    <br />
                    <span style={{ fontSize: "12px", color: "#666" }}>
                      {item.status === "cancelled" ? `キャンセル済み：${compensationLabel(item.refundPoints, item.refundRightTier)}` : itemIsDone
                        ? `発送済み：${formatDate(item.shippedAt)}`
                        : "未発送"}
                    </span>
                  </div>
                </div>

                <div style={{ fontSize: "20px" }}>{isOpen ? "▲" : "▼"}</div>
              </div>

              {/* ▼ 詳細 */}
              {isOpen && (
                <div style={{ marginTop: "12px" }}>
                  {psa && <>
                    <p><strong>鑑定番号：</strong> {psa.cert}</p>
                    <p><strong>PSAグレード：</strong> {psa.grade ? `PSA ${psa.grade}` : "未確認"}</p>
                  </>}
                  <p><strong>ニックネーム：</strong> {item.userNickname}</p>
                  <p><strong>X：</strong> {item.userX}</p>

                  <p>
                    <strong>Xアカウント確定：</strong>{" "}
                    {item.xAccountConfirmed ? (
                      <span style={{ color: "green" }}>✔ 確定済み</span>
                    ) : (
                      <button
                        onClick={() => confirmXAccount(item.uid)}
                        style={{
                          padding: "6px 12px",
                          background: "#3b82f6",
                          color: "white",
                          borderRadius: "6px",
                          border: "none",
                          cursor: "pointer",
                        }}
                      >
                        Xアカウントを確定
                      </button>
                    )}
                  </p>

                  <p><strong>ユーザーID：</strong> {item.uid}</p>
                  <Link href={`/admin/users/${encodeURIComponent(item.uid)}`} style={{ display: "inline-block", padding: "8px 12px", background: "#2563eb", color: "white", borderRadius: 8 }}>ユーザー管理を開く</Link>
                  <ShippingPoints record={item} label="ポイント" admin />
                  <p><strong>選択日時：</strong> {formatDate(item.timestamp)}</p>

                  {item.source !== "history" && item.status !== "cancelled" && (
                    <div style={{ display: "flex", flexWrap: "wrap", gap: 8 }}>
                    <button
                      disabled={busy}
                      onClick={() => toggleShipped(itemIsDone, item)}
                      style={{
                        marginTop: "12px",
                        padding: "10px 16px",
                        background: itemIsDone ? "#aaa" : "#10b981",
                        color: "white",
                        borderRadius: "8px",
                        border: "none",
                        cursor: "pointer",
                        minWidth: "140px",
                      }}
                    >
                      {itemIsDone ? "未発送に戻す" : "発送済みにする"}
                    </button>
                    {!itemIsDone && <details style={{ width: "100%", marginTop: 12 }}>
                      <summary style={{ padding: "12px 16px", border: "1px solid #b91c1c", borderRadius: 8,
                        color: "#991b1b", background: "#fff", fontWeight: 700, cursor: "pointer" }}>
                        キャンセル方法を選ぶ
                      </summary>
                      <div style={{ display: "grid", gap: 12, padding: 12 }}>
                        <button type="button" disabled={busy} onClick={() => void cancelShipping(item, "points")}
                          style={{ padding: "12px 16px", border: "1px solid #991b1b", borderRadius: 8, color: "#991b1b",
                            background: "#fff", fontWeight: 700 }}>
                          ポイントを返還してキャンセル
                        </button>
                        <form onSubmit={event => {
                          event.preventDefault();
                          void cancelShipping(item, new FormData(event.currentTarget).get("refundRight"));
                        }} style={{ display: "grid", gap: 8, padding: 12, border: "1px solid #cbd5e1", borderRadius: 8 }}>
                          <label style={{ display: "grid", gap: 4, minWidth: 0, fontWeight: 700 }}>
                            付与するガチャ権利（1回分）
                            <select name="refundRight" defaultValue="" required disabled={busy}
                              style={{ width: "100%", minHeight: 44, padding: 8, border: "1px solid #64748b", borderRadius: 6 }}>
                              <option value="" disabled>ガチャの種類を選択</option>
                              {(item.fulfillmentSource === "nanika-gacha" || item.nanikaImageId || item.image?.startsWith("/api/nanika-gacha/images/")) &&
                                <option value="original">元のガチャの当選権利</option>}
                              {NANIKA_TIERS.map(tier => <option key={tier.id} value={tier.id}>{tier.label}</option>)}
                            </select>
                          </label>
                          <button type="submit" disabled={busy}
                            style={{ padding: "12px 16px", borderRadius: 8, background: "#991b1b", color: "white", fontWeight: 700 }}>
                            ガチャ権利を付与してキャンセル
                          </button>
                        </form>
                      </div>
                    </details>}
                    </div>
                  )}
                </div>
              )}
            </div>
          );
        })}
      </div>

      {filteredList.length === 0 && (
        <p style={{ textAlign: "center", color: "#666", marginTop: 32 }}>
          {statusFilter === "pending"
            ? "未発送の依頼はありません。"
            : statusFilter === "done"
              ? "発送済みの履歴はありません。"
              : "発送依頼はありません。"}
        </p>
      )}

      {/* ページネーション */}
      <div style={{ display: "flex", gap: "10px", marginTop: "20px" }}>
        <button disabled={page === 1} onClick={() => setPage(page - 1)}>
          前へ
        </button>

        <span>ページ {page}</span>

        <button
          disabled={page * perPage >= filteredList.length}
          onClick={() => setPage(page + 1)}
        >
          次へ
        </button>
      </div>
    </div>
  );
}
