import QuestExperience from "@/components/quest/QuestExperience";

export default async function QuestPlayPage({ params, searchParams }: {
  params: Promise<{ runId: string }>; searchParams: Promise<{ slot?: string }>;
}) {
  const [{ runId }, query] = await Promise.all([params, searchParams]);
  const selectedSlotId = /^[123]$/.test(query.slot ?? "") ? Number(query.slot) : 1;
  return <QuestExperience key={runId} selectedRunId={runId} selectedSlotId={selectedSlotId} />;
}
