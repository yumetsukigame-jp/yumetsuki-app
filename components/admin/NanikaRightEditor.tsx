"use client";

import { onAuthStateChanged } from "firebase/auth";
import { useEffect, useRef, useState } from "react";
import { auth } from "@/firebase";
import { callNanika, NANIKA_TIERS, type NanikaTier } from "@/app/lib/nanikaGacha";
import styles from "./userAdmin.module.css";
import { isRejectedNanikaGrant, nanikaGrantReasonError } from "@/functions/src/adminNanikaRightValidation";

type Request = { uid: string; tier: NanikaTier; requestId: string; confirmed: true; reason: string };
type Rights = { tier: NanikaTier; remainingRights: number }[];

export default function NanikaRightEditor({ uid, nickname, xAccount }: {
  uid: string; nickname: string; xAccount?: string;
}) {
  const [rights, setRights] = useState<Rights | null>(null);
  const [tier, setTier] = useState<NanikaTier | "">("");
  const [reason, setReason] = useState("");
  const [request, setRequest] = useState<Request | null>(null);
  const [busy, setBusy] = useState(false), [open, setOpen] = useState(false);
  const [error, setError] = useState(""), [status, setStatus] = useState("");
  const dialog = useRef<HTMLDialogElement>(null), guard = useRef(false), generation = useRef(0);
  const trigger = useRef<HTMLButtonElement>(null);
  const key = (actor: string) => `admin-nanika-right:${actor}:${uid}`;
  useEffect(() => onAuthStateChanged(auth, actor => {
    const ticket = ++generation.current;
    setRights(null); setRequest(null); setTier(""); setReason(""); setOpen(false); setError(""); setStatus("");
    guard.current = false; setBusy(false);
    if (!actor) return;
    try {
      const saved = JSON.parse(sessionStorage.getItem(`admin-nanika-right:${actor.uid}:${uid}`) ?? "null");
      if (saved?.uid === uid && NANIKA_TIERS.some(t => t.id === saved.tier) &&
          typeof saved.requestId === "string" && /^[a-zA-Z0-9_-]{1,100}$/.test(saved.requestId) &&
          saved.confirmed === true && typeof saved.reason === "string" && saved.reason.length <= 200) {
        setRequest(saved); setTier(saved.tier); setReason(saved.reason);
      }
    } catch { /* The in-memory request also protects retries without browser storage. */ }
    callNanika("adminGetUserNanikaRights", { uid }).then(result => {
      if (ticket === generation.current) setRights(result.items);
    }).catch(error => {
      if (ticket === generation.current) setError(error instanceof Error ? error.message : "権利を取得できませんでした。");
    });
  }), [uid]);
  useEffect(() => {
    if (open && !dialog.current?.open) dialog.current?.showModal();
    if (!open && dialog.current?.open) dialog.current.close();
  }, [open]);
  const remaining = rights?.find(item => item.tier === tier)?.remainingRights ?? 0;
  const label = NANIKA_TIERS.find(item => item.id === tier)?.label;
  async function reload() {
    if (guard.current || !auth.currentUser) return;
    const ticket = generation.current;
    guard.current = true; setBusy(true); setError("");
    try {
      const result = await callNanika("adminGetUserNanikaRights", { uid });
      if (ticket === generation.current) setRights(result.items);
    } catch (error) { if (ticket === generation.current) setError(error instanceof Error ? error.message : "権利を取得できませんでした。"); }
    finally { if (ticket === generation.current) { guard.current = false; setBusy(false); } }
  }
  async function grant() {
    const actor = auth.currentUser?.uid;
    if (guard.current || !actor || !tier || !rights) return;
    const ticket = generation.current;
    const data: Request = request ?? { uid, tier, requestId: crypto.randomUUID(), confirmed: true, reason: reason.trim() };
    const reasonError = nanikaGrantReasonError(data.reason);
    if (reasonError) {
      setRequest(null); setOpen(false); setError(reasonError);
      try { sessionStorage.removeItem(key(actor)); } catch { /* Allow correction in memory. */ }
      return;
    }
    guard.current = true; setBusy(true); setError(""); setStatus(""); setRequest(data);
    try { sessionStorage.setItem(key(actor), JSON.stringify(data)); } catch { /* Keep the same request in memory. */ }
    try {
      await callNanika("adminGrantNanikaRight", data);
      if (ticket !== generation.current) return;
      setRequest(null); setOpen(false); setRights(null);
      try { sessionStorage.removeItem(key(actor)); } catch { /* The server keeps the receipt. */ }
      setStatus(`${label}の当選権利を1回付与しました。`);
      try {
        const result = await callNanika("adminGetUserNanikaRights", { uid });
        if (ticket === generation.current) setRights(result.items);
      } catch {
        if (ticket === generation.current) setError("付与は完了しています。現在の権利数を取得できませんでした。「権利を再取得」で確認してください。");
      }
    } catch (error) {
      if (ticket === generation.current) {
        if (isRejectedNanikaGrant(error)) {
          setRequest(null); setOpen(false);
          try { sessionStorage.removeItem(key(actor)); } catch { /* Allow correction in memory. */ }
        }
        setError(error instanceof Error ? error.message : "結果を確認できません。同じ内容で再試行してください。");
      }
    } finally { if (ticket === generation.current) { guard.current = false; setBusy(false); } }
  }
  return <section className={styles.card} aria-label="何かのガチャの当選権利">
    <h2>何かのガチャの当選権利</h2>
    <p><strong>対象：</strong>{nickname} ／ {xAccount || "Xアカウント未登録"}</p>
    <p className={styles.muted}>UID：{uid}</p>
    <p className={styles.muted}>1回分の当選権利（消費時0pt）です。挑戦枠・ポイント・景品在庫は変更しません。</p>
    <div className={styles.rights}>{NANIKA_TIERS.map(item => <p key={item.id}>{item.label}：{rights?.find(r => r.tier === item.id)?.remainingRights ?? "取得中"}回</p>)}</div>
    <div className={styles.form}>
      <label>付与するガチャ<select aria-label="付与するガチャ" value={tier} disabled={busy || !!request || !rights} onChange={e => setTier(e.target.value as NanikaTier | "")}>
        <option value="">ガチャを選択してください</option>
        {NANIKA_TIERS.map(item => <option key={item.id} value={item.id}>{item.label}</option>)}
      </select></label>
      <label>付与理由（任意）<input maxLength={200} value={reason} disabled={busy || !!request} onChange={e => setReason(e.target.value)} /></label>
    </div>
    {error && <p className={styles.error} role="alert">{error}</p>}
    <p role="status">{busy ? "処理中…" : status}</p>
    {request && <p>前回の結果を確認するまで、対象とガチャは変更できません。同じ受付IDで再試行します。</p>}
    <div className={styles.actions}>
      <button ref={trigger} type="button" className={styles.primary} disabled={busy || !rights || !tier} onClick={() => request ? void grant() : setOpen(true)}>
        {request ? "同じ内容で付与結果を確認" : "選択したガチャの権利を1回付与"}
      </button>
      <button type="button" className={styles.button} disabled={busy} onClick={() => void reload()}>権利を再取得</button>
    </div>
    <dialog ref={dialog} className={styles.dialog} aria-label="当選権利の付与を確認" onClose={() => {
      setOpen(false); trigger.current?.focus();
    }} onCancel={e => {
      if (busy) e.preventDefault(); else setOpen(false);
    }}>
      <h2>当選権利の付与を確認</h2>
      <p>対象：{nickname} ／ {xAccount || "Xアカウント未登録"}</p><p>UID：{uid}</p>
      <p>{label}の当選権利1回分</p><p>現在 {remaining}回 → 付与後 {remaining + 1}回</p>
      {error && <p className={styles.error} role="alert">{error}</p>}
      <div className={styles.actions}>
        <button type="button" className={styles.primary} disabled={busy} onClick={() => void grant()}>{busy ? "付与中…" : request ? "同じ内容で再試行" : "確認して1回付与"}</button>
        <button type="button" className={styles.button} disabled={busy} onClick={() => setOpen(false)}>閉じる</button>
      </div>
    </dialog>
  </section>;
}
