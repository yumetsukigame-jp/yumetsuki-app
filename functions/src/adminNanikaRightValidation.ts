// Shared by the admin form and callable so a rejected reason remains editable.
export function nanikaGrantReasonError(reason: unknown): string | null {
  if (reason === undefined) return null;
  if (typeof reason !== "string" || reason.trim().length > 200) return "付与理由は200文字以内にしてください";
  if (/[<>]/.test(reason)) return "付与理由には < と > を使用できません。理由を訂正してください。";
  return null;
}
export function isRejectedNanikaGrant(error: unknown): boolean {
  if (!error || typeof error !== "object" || !("code" in error)) return false;
  // Only validation errors prove that this callable rejected the request before writing.
  return error.code === "functions/invalid-argument" || error.code === "invalid-argument";
}
