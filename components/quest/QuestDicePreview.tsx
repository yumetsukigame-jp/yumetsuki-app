import type { previewQuestRoll } from "@/functions/src/quest/psa";
import styles from "./quest.module.css";

type Preview = ReturnType<typeof previewQuestRoll>;
const faces = ["①", "②", "③", "④", "⑤", "⑥"];

function label(event: string) {
  if (event.includes("PSAチケット枠を確保")) return "PSA枠を確保";
  if (event.includes("PSAのかけら ＋")) return "PSAのかけら";
  if (event.includes("PSAチケット枠が失効")) return "PSA枠失効";
  if (event.includes("消滅")) return "かけら消滅";
  if (event.includes("次の舞台")) return "次の舞台";
  if (event.includes("手当")) return "星手当";
  if (event.includes("アップ")) return event.replace("にアップ", "へ");
  if (event.includes("戻り")) return "戻りの魔法陣";
  return event.split(" ＋")[0];
}
function priority(events: string[]) {
  if (events.some(event => /枠を確保|かけら ＋/.test(event))) return 0;
  if (events.some(event => /ゴール|次の舞台|失効|消滅|戻り/.test(event))) return 1;
  if (events.some(event => /アップ/.test(event))) return 2;
  return 3;
}
export default function QuestDicePreview({ previews, psaEnabled }: { previews: Preview[]; psaEnabled: boolean }) {
  const highlights = previews.map((preview, index) => ({ ...preview, index }))
    .filter(preview => preview.events.length > 0)
    .sort((a, b) => priority(a.events) - priority(b.events) || a.index - b.index).slice(0, 3);
  return <div className={styles.previewArea}>
    {!!highlights.length && <ul className={styles.previewHighlights} aria-label="狙い目">
      {highlights.map(({ index, events, steps }) => <li key={index}>
        <b>{faces[index]}</b><span>{steps !== index + 1 && `${steps}歩 · `}{[...new Set(events.map(label))].join("・")}</span>
      </li>)}
    </ul>}
    <details className={styles.dicePreview}>
      <summary>全６面を見る</summary>
      <ol>{previews.map(({ events, starPoints, steps }, index) => <li key={index} data-special={events.length > 0}>
        <b>{index + 1}</b><span>{steps !== index + 1 && <strong>{steps}歩 · </strong>}{events.length ? events.join(" ／ ") : "道を進む"}
          <small>{starPoints > 0 ? `星ポイント 合計＋${starPoints}` : "星ポイントなし"}</small>
        </span>
      </li>)}</ol>
      <small>予告は分岐選択前までの目安です。{psaEnabled && "PSA枠は先着で、残り枠は変動します。"}</small>
    </details>
  </div>;
}
