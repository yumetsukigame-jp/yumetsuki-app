"use client";

import { useEffect } from "react";
import { NANIKA_TIERS } from "@/app/lib/nanikaGacha";
import styles from "@/app/nanika-gacha/prizes/catalog.module.css";

function openCategory(id: string) {
  const category = document.getElementById(id);
  if (category instanceof HTMLDetailsElement) category.open = true;
}

export default function NanikaPrizeCategoryNav() {
  useEffect(() => {
    const openHash = () => openCategory(window.location.hash.slice(1));
    openHash();
    window.addEventListener("hashchange", openHash);
    return () => window.removeEventListener("hashchange", openHash);
  }, []);

  return <nav className={styles.categories} aria-label="景品のカテゴリー">
    {NANIKA_TIERS.map(tier => <a key={tier.id} href={`#prizes-${tier.id}`}
      onClick={() => openCategory(`prizes-${tier.id}`)}>{tier.label}</a>)}
  </nav>;
}
