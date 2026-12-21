import QuestExperience from "@/components/quest/QuestExperience";

export default async function QuestRankingPage({ searchParams }: { searchParams: Promise<{ slot?: string }> }) {
  const query = await searchParams;
  return <QuestExperience rankingOnly selectedSlotId={/^[123]$/.test(query.slot ?? "") ? Number(query.slot) : 1} />;
}
