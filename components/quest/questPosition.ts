import { questBoard } from "@/functions/src/quest/engine";
import type { QuestRules } from "@/functions/src/quest/types";

export function questPositionLabel(tileId: string, version: QuestRules["boardVersion"]) {
  const stage = questBoard(version).stages[Number(tileId[1]) - 1];
  const tile = stage?.tiles.find(item => item.id === tileId);
  if (!tile) return "位置確認中";
  if (tileId.startsWith("s3-loop-")) return `${stage.label}・巡る花壇 ${Number(tileId.split("-").at(-1)) + 1}番`;
  return `${stage.label}・${tile.kind === "start" ? "入口" : tile.kind === "finish" ? "ゴール" : `${Number(tileId.split("-").at(-1))}マス目`}`;
}
