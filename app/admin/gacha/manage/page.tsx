"use client";

import { useEffect, useState } from "react";
import Link from "next/link";
import { db, functions } from "@/firebase";
import {
  collection,
  getDocs,
  deleteDoc,
  doc,
  query,
  orderBy,
  updateDoc,
  where,
  getDoc,
  setDoc,
  writeBatch,
  runTransaction,
} from "firebase/firestore";
import { httpsCallable } from "firebase/functions";
import { finalizeArchiveWithAnnouncement } from "@/app/lib/archiveAnnouncements";
import { formatJstDateTime, parseJstDateTime } from "@/app/lib/dateTime";
import { GACHA_ANIMATION_LEVELS, frameAnimationLevel, type GachaAnimationLevel } from "@/functions/src/gachaAnimation";

type GachaFrame = {
  animationLevel?: GachaAnimationLevel;
  label?: string;
  name?: string;
  usedCount?: number;
  maxCount?: number;
  probability?: number;
  rewardMin?: number;
  rewardMax?: number;
  shippingEnabled?: boolean;
};

type GachaCodeData = {
  id: string;
  code?: string;
  title?: string;
  description?: string;
  point?: { cost?: number; maxPerUser?: number };
  totalCount?: number;
  mode?: "count" | "probability";
  resetType?: string;
  publicFlags?: string[];
  xAccountList?: string[];
  frames?: GachaFrame[];
  createdAt?: { toDate: () => Date } | Date | null;
  expiresAt?: { toDate: () => Date } | Date | null;
  [key: string]: unknown;
};

type UserInfo = { label: string };

type GachaResult = {
  id: string;
  uid: string;
  frame?: string;
  frameName?: string;
  reward?: number;
  createdAt?: { toMillis: () => number };
};

export default function GachaManagePage() {
  const [codes, setCodes] = useState<GachaCodeData[]>([]);
  const [search, setSearch] = useState("");

  const loadCodes = async () => {
    const q = query(
      collection(db, "gachaCodes"),
      orderBy("createdAt", "desc")
    );
    const snap = await getDocs(q);
    const list = snap.docs.map((d) => ({ id: d.id, ...d.data() }));
    setCodes(list);
  };

  const searchCode = async () => {
    if (!search.trim()) return loadCodes();

    const q = query(
      collection(db, "gachaCodes"),
      where("title", "==", search.trim())
    );

    const snap = await getDocs(q);
    const list = snap.docs.map((d) => ({ id: d.id, ...d.data() }));
    setCodes(list);
  };

  /* --------------------------------------------------
     ★ ガチャ削除（サブコレクションの結果も削除）
  -------------------------------------------------- */
  const deleteCode = async (id: string) => {
    if (!confirm("本当に削除しますか？")) return;

    await deleteDoc(doc(db, "gachaCodes", id));

    const resultsRef = collection(db, "gachaResults", id, "results");
    const snap = await getDocs(resultsRef);

    const batch = writeBatch(db);
    snap.forEach((d) => batch.delete(d.ref));
    await batch.commit();

    alert("ガチャと結果を削除しました");
    await loadCodes();
  };

  /* --------------------------------------------------
     ★ アーカイブへ移動
  -------------------------------------------------- */
  const archiveCode = async (id: string) => {
    if (!confirm("このガチャをアーカイブへ移動しますか？")) return;

    const ref = doc(db, "gachaCodes", id);
    const snap = await getDoc(ref);

    if (!snap.exists()) {
      alert("データが見つかりません");
      return;
    }

    const data = snap.data();
    const archivedAt = new Date();

    await setDoc(doc(db, "gachaCodesArchive", id), {
      ...data,
      archivedAt,
    });

    const srcRef = collection(db, "gachaResults", id, "results");
    const srcSnap = await getDocs(srcRef);

    const batch = writeBatch(db);

    srcSnap.forEach((docSnap) => {
      const resultData = docSnap.data();
      const resultId = docSnap.id;

      const dstRef = doc(
        db,
        "gachaResultsArchive",
        id,
        "results",
        resultId
      );

      batch.set(dstRef, {
        ...resultData,
        archivedAt: new Date(),
      });

      batch.delete(docSnap.ref);
    });

    await batch.commit();

    await finalizeArchiveWithAnnouncement(ref, {
      type: "gacha",
      sourceId: id,
      title:
        typeof data.title === "string" ? data.title : "名称未設定",
      archivedAt,
    });

    alert("ガチャと結果をアーカイブへ移動しました");
    await loadCodes();
  };

  /* -----------------------------------------
     ★ 再発行＝内容変更
  ----------------------------------------- */
  const updateGacha = async (codeData: GachaCodeData) => {
    if (
      codeData.resetType === "x_account" &&
      !codeData.publicFlags?.includes("x_account_match")
    ) {
      alert("Xアカウント使用型では「Xアカウント一致」が必須です");
      return;
    }

    if (!confirm("このガチャの内容を更新しますか？")) return;

    await updateDoc(doc(db, "gachaCodes", codeData.id), {
      title: codeData.title ?? "",
      frames: codeData.frames ?? [],
      totalCount: codeData.totalCount ?? 0,
      mode: codeData.mode ?? "count",
      resetType: codeData.resetType ?? "",
      publicFlags: codeData.publicFlags ?? [],
      point: codeData.point ?? { cost: 0, maxPerUser: 0 },
      thumbnail: codeData.thumbnail ?? "",
      expiresAt: codeData.expiresAt ?? null,
      xAccountList: codeData.xAccountList ?? [],
    });

    alert("ガチャ内容を更新しました");
    await loadCodes();
  };

  const updateTitle = async (id: string, newTitle: string) => {
    await updateDoc(doc(db, "gachaCodes", id), { title: newTitle });
    await loadCodes();
  };

  const updateAnimation = async (id: string, index: number, label: string | undefined, animationLevel: GachaAnimationLevel) => {
    await runTransaction(db, async tx => {
      const ref = doc(db, "gachaCodes", id), snapshot = await tx.get(ref);
      const frames = snapshot.data()?.frames as GachaFrame[] | undefined;
      if (!frames?.[index] || frames[index].label !== label) {
        throw new Error("枠設定が変更されました。画面を再読み込みしてください");
      }
      tx.update(ref, { frames: frames.map((frame, i) => i === index ? { ...frame, animationLevel } : frame) });
    });
    await loadCodes();
  };

  const updateDescription = async (id: string, description: string) => {
    await updateDoc(doc(db, "gachaCodes", id), {
      description: description.trim(),
    });
    await loadCodes();
  };

  const updateExpire = async (id: string, newDate: string) => {
    const expiresAt = parseJstDateTime(newDate);
    if (Number.isNaN(expiresAt.getTime())) {
      alert("有効な締切日時を入力してください");
      return;
    }
    await updateDoc(doc(db, "gachaCodes", id), { expiresAt });
    await loadCodes();
  };

  const updatePublicFlags = async (id: string, newFlags: string[]) => {
    await updateDoc(doc(db, "gachaCodes", id), {
      publicFlags: newFlags,
      public: null,
    });
    await loadCodes();
  };

  const updateResetType = async (
    id: string,
    resetType: string,
    currentFlags: string[],
    xAccountList: string[]
  ) => {
    if (
      resetType === "x_account" &&
      !xAccountList.some((account) => account.includes("@"))
    ) {
      alert("Xアカウント使用型では対象アカウントを1件以上登録してください");
      return;
    }

    const publicFlags =
      resetType === "x_account"
        ? Array.from(new Set([...currentFlags, "x_account_match"]))
        : currentFlags;

    await updateDoc(doc(db, "gachaCodes", id), {
      resetType,
      publicFlags,
    });
    await loadCodes();
  };

  const getUserInfo = async (uid: string): Promise<UserInfo> => {
    const snap = await getDoc(doc(db, "users", uid));
    if (!snap.exists()) return { label: uid };

    const data = snap.data() as Record<string, unknown>;
    const displayName = typeof data.displayName === "string" ? data.displayName : "";
    const x = typeof data.xAccount === "string" ? data.xAccount : "";

    let label = "";
    if (displayName && x) label = `${displayName}（${x}）`;
    else if (displayName) label = displayName;
    else if (x) label = x;
    else label = uid;

    return { label };
  };

  const getResultsByCode = async (code: string): Promise<GachaResult[]> => {
    const snap = await getDocs(
      collection(db, "gachaResults", code, "results")
    );

    return snap.docs
      .map((d) => ({ id: d.id, ...(d.data() as Record<string, unknown>) } as GachaResult))
      .sort((a, b) => (b.createdAt?.toMillis?.() ?? 0) - (a.createdAt?.toMillis?.() ?? 0));
  };

  useEffect(() => {
    void Promise.resolve().then(loadCodes);
  }, []);

  return (
    <div style={{ padding: 24 }}>
      <h1>🎛 ガチャ管理（ガチャ別）</h1>

      <div style={{ marginBottom: 20 }}>
        <input
          type="text"
          placeholder="タイトル検索"
          value={search}
          onChange={(e) => setSearch(e.target.value)}
          style={{
            padding: 10,
            border: "1px solid #ccc",
            borderRadius: 6,
            marginRight: 10,
          }}
        />
        <button
          onClick={searchCode}
          style={{
            padding: "10px 16px",
            background: "#2563eb",
            color: "white",
            borderRadius: 6,
            border: "none",
          }}
        >
          検索
        </button>
      </div>

      {codes
        .filter((c) => c.point)
        .map((c) => (
          <GachaItem
            key={c.id}
            codeData={c}
            getUserInfo={getUserInfo}
            getResultsByCode={getResultsByCode}
            updateTitle={updateTitle}
            updateAnimation={updateAnimation}
            updateDescription={updateDescription}
            updateExpire={updateExpire}
            updatePublicFlags={updatePublicFlags}
            updateResetType={updateResetType}
            updateGacha={updateGacha}
            deleteCode={deleteCode}
            archiveCode={archiveCode}
          />
        ))}
    </div>
  );
}
/* ------------------------------
   ガチャ1件分の表示
------------------------------ */
type GachaItemProps = {
  codeData: GachaCodeData;
  getUserInfo: (uid: string) => Promise<UserInfo>;
  getResultsByCode: (code: string) => Promise<GachaResult[]>;
  updateTitle: (id: string, newTitle: string) => Promise<void>;
  updateAnimation: (id: string, index: number, label: string | undefined, animationLevel: GachaAnimationLevel) => Promise<void>;
  updateDescription: (id: string, description: string) => Promise<void>;
  updateExpire: (id: string, newDate: string) => Promise<void>;
  updatePublicFlags: (id: string, newFlags: string[]) => Promise<void>;
  updateResetType: (
    id: string,
    resetType: string,
    currentFlags: string[],
    xAccountList: string[]
  ) => Promise<void>;
  updateGacha: (codeData: GachaCodeData) => Promise<void>;
  deleteCode: (id: string) => Promise<void>;
  archiveCode: (id: string) => Promise<void>;
};

function GachaItem({
  codeData,
  getUserInfo,
  getResultsByCode,
  updateTitle,
  updateAnimation,
  updateDescription,
  updateExpire,
  updatePublicFlags,
  updateResetType,
  updateGacha,
  deleteCode,
  archiveCode,
}: GachaItemProps) {
  const [open, setOpen] = useState(false);
  const [results, setResults] = useState<GachaResult[]>([]);
  const [loading, setLoading] = useState(false);
  const [savingAnimation, setSavingAnimation] = useState(false);

  const [showX, setShowX] = useState(false);

  const toggle = async () => {
    setOpen(!open);
    if (!open) {
      setLoading(true);
      const r = await getResultsByCode(codeData.code ?? "");
      setResults(r);
      setLoading(false);
    }
  };

  /* -----------------------------------------
     ★ Xアカウント対象編集
  ----------------------------------------- */
  const [editXList, setEditXList] = useState(false);
  const [xListText, setXListText] = useState("");

  const openXEditor = () => {
    const list = Array.isArray(codeData.xAccountList) ? codeData.xAccountList : [];
    setXListText(list.join("\n"));
    setEditXList(true);
  };

  const saveXList = async () => {
    const newList = xListText
      .split("\n")
      .map((s) => s.trim())
      .filter((s) => s.length > 0);

    await updateDoc(doc(db, "gachaCodes", codeData.id), {
      xAccountList: newList,
    });

    alert("Xアカウント対象リストを更新しました");
    setEditXList(false);
  };

  const remaining =
    codeData.mode === "count"
      ? (codeData.totalCount ?? 0) - results.length
      : "∞";

  const resetUsage = async () => {
    if (!confirm("このガチャの全ユーザーの使用回数をリセットしますか？")) return;

    const fn = httpsCallable(functions, "resetGachaUsage");
    const res = await fn({ code: codeData.code ?? "" }) as { data: { count?: number } };

    alert(`リセット完了：${res.data.count ?? 0} 件の履歴を更新しました`);
  };

  const renderFlags = (flags: string[] = []) => {
    const map: Record<string, string> = {
      public: "🌐 公開",
      limited: "🔒 限定",
      subscriber: "⭐ サブスク限定",
      nibuichi_winner: "🎯 的中者限定",
      x_account_match: "📝 Xアカウント一致",
      featured: "📌 注目",
    };
    if (flags.length === 0) return "（未設定）";
    return flags.map((f) => map[f] ?? f).join(" / ");
  };

  return (
    <div>
      <div
        style={{
          border: "1px solid #ccc",
          padding: 16,
          borderRadius: 8,
          marginBottom: 24,
        }}
      >
        {/* タイトル + 削除 + アーカイブ */}
        <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center" }}>
          <h2
            onClick={toggle}
            style={{ cursor: "pointer", color: "#2563eb", margin: 0 }}
          >
            {codeData.title}
          </h2>

          <div>
            <button
              onClick={() => archiveCode(codeData.id)}
              style={btnGraySmall}
            >
              アーカイブ
            </button>

            <button
              onClick={() => deleteCode(codeData.id)}
              style={btnRedSmall}
            >
              削除
            </button>
          </div>
        </div>

        <p>コード：{codeData.code}</p>
        <p>方式：{codeData.mode === "count" ? "枠数方式" : "確率方式"}</p>
        <label>
          リセット：
          <select
            value={codeData.resetType ?? "none"}
            onChange={(event) =>
              void updateResetType(
                codeData.id,
                event.target.value,
                codeData.publicFlags ?? [],
                codeData.xAccountList ?? []
              )
            }
            style={{
              marginLeft: 8,
              padding: "6px 8px",
              border: "1px solid #ccc",
              borderRadius: 6,
            }}
          >
            <option value="none">なし</option>
            <option value="daily">デイリー（毎日6時）</option>
            <option value="x_account">Xアカウント使用型</option>
          </select>
        </label>
        <p>
          1回 {codeData.point?.cost ?? 0} pt
          {codeData.resetType === "x_account"
            ? "（Xアカウントの登録行を1回ごとに消費）"
            : `（上限 ${codeData.point?.maxPerUser ?? 0} 回）`}
        </p>

        <p>残数：{remaining}</p>
        <fieldset disabled={savingAnimation}>
          <legend>枠ごとの演出（変更すると保存されます）</legend>
          {(codeData.frames ?? []).map((frame, index, frames) => <label key={index} style={{ display: "block", marginBottom: 8 }}>
            {frame.label ?? frame.name ?? `枠${index + 1}`}：
            <select value={frameAnimationLevel(frame.animationLevel, index, frames.length)}
              onChange={async event => {
                const level = event.target.value as GachaAnimationLevel;
                setSavingAnimation(true);
                try { await updateAnimation(codeData.id, index, frame.label, level); }
                catch (error) { alert(error instanceof Error ? error.message : "演出を保存できませんでした"); }
                finally { setSavingAnimation(false); }
              }}>
              {GACHA_ANIMATION_LEVELS.map(level => <option key={level.id} value={level.id}>{level.label}</option>)}
            </select>
          </label>)}
        </fieldset>

        <p>公開設定：{renderFlags(codeData.publicFlags)}</p>

        {/* ★ Xアカウント折りたたみ */}
        {Array.isArray(codeData.publicFlags) && codeData.publicFlags.includes("x_account_match") && (
          <div
            style={{
              marginTop: 8,
              padding: 8,
              background: "#f9fafb",
              border: "1px solid #eee",
              borderRadius: 6,
            }}
          >
            <strong>対象Xアカウント</strong>

            <button
              onClick={() => setShowX((prev) => !prev)}
              style={{
                marginTop: 6,
                padding: "4px 8px",
                background: "#2563eb",
                color: "white",
                borderRadius: 4,
                border: "none",
                cursor: "pointer",
                fontSize: 13,
              }}
            >
              {showX ? "▲ 閉じる" : "▼ 表示する"}
            </button>

            {showX && (
              <pre
                style={{
                  whiteSpace: "pre-wrap",
                  marginTop: 6,
                  fontSize: 13,
                  background: "#fff",
                  padding: 8,
                  borderRadius: 4,
                  border: "1px solid #ddd",
                }}
              >
                {(codeData.xAccountList ?? []).join("\n")}
              </pre>
            )}

            <button
              onClick={openXEditor}
              style={{
                marginTop: 8,
                padding: "6px 10px",
                background: "#4f46e5",
                color: "white",
                borderRadius: 6,
                border: "none",
                cursor: "pointer",
                fontSize: 13,
              }}
            >
              Xアカウント対象を編集
            </button>

            {editXList && (
              <div
                style={{
                  marginTop: 10,
                  padding: 12,
                  background: "#fff",
                  borderRadius: 6,
                  border: "1px solid #ddd",
                }}
              >
                <textarea
                  value={xListText}
                  onChange={(e) => setXListText(e.target.value)}
                  style={{
                    width: "100%",
                    height: "120px",
                    padding: 10,
                    borderRadius: 6,
                    border: "1px solid #ccc",
                    fontSize: 14,
                    whiteSpace: "pre",
                  }}
                />

                <div style={{ marginTop: 10, display: "flex", gap: 10 }}>
                  <button
                    onClick={saveXList}
                    style={{
                      padding: "6px 12px",
                      background: "#2563eb",
                      color: "white",
                      borderRadius: 6,
                      border: "none",
                      cursor: "pointer",
                    }}
                  >
                    保存
                  </button>

                  <button
                    onClick={() => setEditXList(false)}
                    style={{
                      padding: "6px 12px",
                      background: "#6b7280",
                      color: "white",
                      borderRadius: 6,
                      border: "none",
                      cursor: "pointer",
                    }}
                  >
                    キャンセル
                  </button>
                </div>
              </div>
            )}
          </div>
        )}

        {/* 公開設定の編集 */}
        <div style={{ marginBottom: 12 }}>
          {["public", "limited", "subscriber", "nibuichi_winner", "x_account_match", "featured"].map((flag) => (
            <label key={flag} style={{ marginRight: 12 }}>
              <input
                type="checkbox"
                checked={codeData.publicFlags?.includes(flag)}
                disabled={
                  flag === "x_account_match" &&
                  codeData.resetType === "x_account"
                }
                onChange={(e) => {
                  const flags = new Set(codeData.publicFlags ?? []);
                  e.target.checked ? flags.add(flag) : flags.delete(flag);
                  updatePublicFlags(codeData.id, Array.from(flags));
                }}
              />
              {renderFlags([flag])}
            </label>
          ))}
        </div>

        <button
          onClick={resetUsage}
          style={{
            padding: "6px 12px",
            background: "#dc2626",
            color: "white",
            borderRadius: 6,
            border: "none",
            marginBottom: 12,
            cursor: "pointer",
          }}
        >
          使用回数をリセット
        </button>

        {open && (
          <div style={{ marginTop: 16 }}>
            <p>作成日：{codeData.createdAt ? formatJstDateTime(codeData.createdAt instanceof Date ? codeData.createdAt : codeData.createdAt.toDate()) : "なし"}</p>
            <p>締切日：{codeData.expiresAt ? formatJstDateTime(codeData.expiresAt instanceof Date ? codeData.expiresAt : codeData.expiresAt.toDate()) : "なし"}</p>

            <label>期限を変更（日本時間・JST）：</label>
            <input
              type="datetime-local"
              onChange={(e) => updateExpire(codeData.id, e.target.value)}
              style={{
                padding: 6,
                border: "1px solid #ccc",
                borderRadius: 6,
                marginBottom: 12,
                display: "block",
              }}
            />

            <label>タイトル編集：</label>
            <input
              type="text"
              defaultValue={codeData.title}
              onBlur={(e) => updateTitle(codeData.id, e.target.value)}
              style={{
                padding: 6,
                border: "1px solid #ccc",
                borderRadius: 6,
                marginBottom: 12,
                display: "block",
              }}
            />

            <label>説明文編集：</label>
            <textarea
              defaultValue={codeData.description ?? ""}
              onBlur={(e) =>
                void updateDescription(codeData.id, e.target.value)
              }
              placeholder="説明文は未設定です"
              style={{
                width: "100%",
                minHeight: 100,
                padding: 8,
                border: "1px solid #ccc",
                borderRadius: 6,
                marginBottom: 12,
                display: "block",
                resize: "vertical",
              }}
            />

            <hr />

            {loading ? (
              <p>読み込み中…</p>
            ) : (
              <FrameList
                frames={codeData.frames ?? []}
                results={results}
                getUserInfo={getUserInfo}
                mode={codeData.mode}
              />
            )}

            <hr style={{ margin: "16px 0" }} />

            <Link
              href={`/admin/gacha?copyFrom=${encodeURIComponent(codeData.id)}`}
              style={btnBlue}
            >
              コピー
            </Link>

            <button
              onClick={() => updateGacha(codeData)}
              style={btnGreen}
            >
              内容を更新
            </button>

            <button
              onClick={() => archiveCode(codeData.id)}
              style={btnGray}
            >
              アーカイブへ移動
            </button>

            <button
              onClick={() => deleteCode(codeData.id)}
              style={btnRed}
            >
              削除
            </button>
          </div>
        )}
      </div>
    </div>
  );
}

/* ------------------------------
   枠ごとの当選者一覧（★重複バグ完全修正版）
------------------------------ */
type FrameListProps = {
  frames: GachaFrame[];
  results: GachaResult[];
  getUserInfo: (uid: string) => Promise<UserInfo>;
  mode?: "count" | "probability";
};

function FrameList({ frames, results, getUserInfo, mode }: FrameListProps) {
  return (
    <div>
      {(frames ?? []).map((f: GachaFrame, i: number) => {
        // ★ ユーザー側と同じロジックに統一
        const frameName = f.label || f.name;

        // ★ 新形式（frame）を優先、古い形式（frameName）も fallback
        const list = results.filter(
          (r: GachaResult) =>
            r.frame === frameName ||
            r.frameName === frameName
        );

        // ★ 重複排除
        const frameResults = Array.from(
          new Map(list.map((r: GachaResult) => [r.id, r])).values()
        ).sort((a, b) => (a.reward ?? 0) - (b.reward ?? 0));

        return (
          <div key={i} style={{ marginBottom: 20 }}>
            <h3>
              {frameName}（
              {mode === "count"
                ? `${frameResults.length}/${f.maxCount ?? 0}`
                : `${Math.round((f.probability ?? 0) * 100)}%`}
              ）
            </h3>

            {frameResults.length === 0 ? (
              <p style={{ marginLeft: 20 }}>当選者なし</p>
            ) : (
              <ul style={{ paddingLeft: 20 }}>
                {frameResults.map((r: GachaResult) => (
                  <UserResultItem
                    key={r.id}
                    result={r}
                    getUserInfo={getUserInfo}
                  />
                ))}
              </ul>
            )}
          </div>
        );
      })}
    </div>
  );
}


/* ------------------------------
   当選者の表示
------------------------------ */
type UserResultItemProps = {
  result: GachaResult;
  getUserInfo: (uid: string) => Promise<UserInfo>;
};

function UserResultItem({ result, getUserInfo }: UserResultItemProps) {
  const [user, setUser] = useState<UserInfo | null>(null);

  useEffect(() => {
    const load = async () => {
      const data = await getUserInfo(result.uid);
      setUser(data);
    };
    load();
  }, []);

  if (!user) return <li>読み込み中…</li>;

  return (
    <li style={{ marginBottom: 4 }}>
      {user.label}　報酬Pt {result.reward}
    </li>
  );
}

/* ------------------------------
   ボタンスタイル
------------------------------ */
const btnBlue = {
  marginRight: 10,
  padding: "6px 12px",
  background: "#2563eb",
  color: "white",
  borderRadius: 6,
  border: "none",
};

const btnGreen = {
  marginRight: 10,
  padding: "6px 12px",
  background: "#10b981",
  color: "white",
  borderRadius: 6,
  border: "none",
};

const btnRed = {
  padding: "6px 12px",
  background: "#dc2626",
  color: "white",
  borderRadius: 6,
  border: "none",
};

const btnRedSmall = {
  padding: "4px 10px",
  background: "#dc2626",
  color: "white",
  borderRadius: 6,
  border: "none",
  fontSize: 14,
  cursor: "pointer",
};

const btnGray = {
  padding: "6px 12px",
  background: "#6b7280",
  color: "white",
  borderRadius: 6,
  border: "none",
};

const btnGraySmall = {
  padding: "4px 10px",
  background: "#6b7280",
  color: "white",
  borderRadius: 6,
  border: "none",
  fontSize: 14,
  cursor: "pointer",
};
