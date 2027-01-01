// Firestore timestamps already represent instants; compare without shifting the clock to JST.
export function gachaHasExpired(expiresAt: { toDate: () => Date } | null | undefined, now = Date.now()): boolean {
  return expiresAt != null && expiresAt.toDate().getTime() < now;
}
