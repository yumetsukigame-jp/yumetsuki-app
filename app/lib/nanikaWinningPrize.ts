import grades from "../../config/nanikaPsaGrades.json";
import type { NanikaTier } from "../../functions/src/nanikaGachaTypes";

const psaGrades: Readonly<Record<string, string>> = grades;
export function nanikaWinningPrize(name: unknown, imageId: unknown, tier: NanikaTier) {
  const title = typeof name === "string" && name.trim() ? name.trim() : "景品名未登録";
  const id = typeof imageId === "string" && /^[a-zA-Z0-9_-]{1,100}$/.test(imageId) ? imageId : null;
  const image = id ? `/api/nanika-gacha/images/${id}` : null;
  const normalized = title.normalize("NFKC");
  // Keep a grade already recorded in the prize name; do not append it twice.
  if (/\bPSA\s*(?:10|[1-9](?:\.5)?)(?![\d.])/i.test(normalized)) return { name: title, image };
  const cert = id?.match(/^psa-cert-(\d+)$/)?.[1];
  const grade = cert ? psaGrades[cert] : undefined;
  return { name: grade ? `${title}（PSA${grade}）` : tier !== "present" || cert ? `${title}（PSAグレード未確認）` : title, image };
}
