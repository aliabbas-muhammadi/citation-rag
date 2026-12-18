/** Accept each valid passage index once, then fill gaps in the original order. */
export function rerankedIds(raw: string, candidates: string[]): string[] {
  const ranked = new Set<string>();
  try {
    const order: unknown = JSON.parse(raw.slice(raw.indexOf("["), raw.lastIndexOf("]") + 1));
    if (Array.isArray(order)) {
      for (const index of order) {
        if (typeof index === "number" && Number.isInteger(index) && index >= 0 && index < candidates.length) {
          ranked.add(candidates[index]);
        }
      }
    }
  } catch {
    // An unreadable ranking falls back to the original candidate order.
  }
  for (const id of candidates) ranked.add(id);
  return [...ranked];
}

/** Recall counts distinct relevant passages within the original top k positions. */
export function recallAt(ids: string[], relevant: Set<string>, k: number): number {
  const hits = new Set(ids.slice(0, k).filter((id) => relevant.has(id)));
  return hits.size / relevant.size;
}
