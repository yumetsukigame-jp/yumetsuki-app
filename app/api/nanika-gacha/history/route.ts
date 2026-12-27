import { getNanikaImageDb } from "@/app/lib/nanikaGachaServer";
import { listNanikaWinningHistory, NanikaWinningRequestError, parseNanikaWinningQuery } from "@/app/lib/nanikaWinningHistory";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET(request: Request) {
  const headers = { "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff" };
  try {
    const now = Date.now();
    const query = parseNanikaWinningQuery(new URL(request.url).searchParams, now);
    return Response.json(await listNanikaWinningHistory(getNanikaImageDb(), query, now), { headers });
  } catch (error) {
    if (error instanceof NanikaWinningRequestError) return Response.json({ error: error.message }, { status: error.status, headers });
    console.error("何かの景品ガチャの当選履歴取得に失敗しました", error);
    return Response.json({ error: "当選履歴を取得できませんでした。もう一度お試しください。" }, { status: 500, headers });
  }
}
