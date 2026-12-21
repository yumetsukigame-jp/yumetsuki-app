"use client";

import { useEffect, useRef, useState } from "react";
import { httpsCallable } from "firebase/functions";
import { functions } from "@/firebase";
import styles from "./userAdmin.module.css";

type Edit = { uid: string; requestId: string; points: number; expectedPoints: number; recordHistory: boolean; reason: string };

export default function PointEditor({ uid, currentPoints, onSaved }: {
  uid: string; currentPoints: number; onSaved: (points: number) => void | Promise<void>;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const guard = useRef(false);
  const [open, setOpen] = useState(false);
  const [value, setValue] = useState(String(currentPoints));
  const [record, setRecord] = useState(true);
  const [reason, setReason] = useState("");
  const [request, setRequest] = useState<Edit | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  useEffect(() => {
    if (open && !dialog.current?.open) dialog.current?.showModal();
    if (!open && dialog.current?.open) dialog.current.close();
  }, [open]);
  async function save() {
    if (guard.current) return;
    const next = Number(value);
    if (!Number.isSafeInteger(next) || next < 0) { setError("0以上の整数を入力してください。"); return; }
    const data = request ?? { uid, requestId: crypto.randomUUID(), points: next, expectedPoints: currentPoints,
      recordHistory: record, reason: record ? reason.trim() : "" };
    guard.current = true; setBusy(true); setError(""); setRequest(data);
    try {
      const result = await httpsCallable<Edit, { points: number }>(functions, "adminEditUserPoints")(data);
      await onSaved(result.data.points);
      setOpen(false); setRequest(null);
    } catch (error) { setError(error instanceof Error ? error.message : "ポイントを更新できませんでした。同じ内容で再試行してください。"); }
    finally { guard.current = false; setBusy(false); }
  }
  return <>
    <button type="button" className={styles.button} style={{
      minHeight: 44,
      padding: "8px 12px",
      border: "1px solid #2563eb",
      borderRadius: 6,
      background: "#eff6ff",
      color: "#1d4ed8",
      fontWeight: "bold",
      cursor: "pointer",
    }} onClick={() => {
      if (!request) { setValue(String(currentPoints)); setRecord(true); setReason(""); setError(""); }
      setOpen(true);
    }}>ポイント編集</button>
    <dialog ref={dialog} className={styles.dialog} aria-label="ポイント編集" onCancel={event => {
      if (busy) event.preventDefault(); else setOpen(false);
    }} style={{ width: "min(92vw, 480px)", maxHeight: "85svh", overflow: "auto", padding: 20, borderRadius: 12 }}>
      <form onSubmit={event => { event.preventDefault(); void save(); }} className={styles.form}>
        <h2>ポイント編集</h2>
        <p>現在の残高：{currentPoints} pt</p>
        <label>新しいポイント数<input type="number" min={0} step={1} required value={value}
          disabled={busy || !!request} onChange={event => setValue(event.target.value)} /></label>
        <label className={styles.check}><input type="checkbox" checked={record} disabled={busy || !!request}
          onChange={event => setRecord(event.target.checked)} />変更履歴を記録する</label>
        {record && <label>増減理由<textarea required maxLength={200} value={reason} disabled={busy || !!request}
          onChange={event => setReason(event.target.value)} /></label>}
        {!record && <p>ポイント履歴には表示されません。二重処理防止用の受付記録は保持します。</p>}
        {error && <p role="alert" className={styles.error}>{error}</p>}
        {busy && <p role="status">保存中…</p>}
        <div className={styles.actions}>
          <button type="submit" className={styles.primary} disabled={busy}>{busy ? "保存中…" : request ? "同じ内容で再試行" : "ポイントを保存"}</button>
          <button type="button" className={styles.button} disabled={busy} onClick={() => setOpen(false)}>閉じる</button>
        </div>
      </form>
    </dialog>
  </>;
}
