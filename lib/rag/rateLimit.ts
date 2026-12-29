type Entry = { at: number; cost: number };

/**
 * Best-effort sliding window per client, in memory. Each serverless instance has
 * its own; production would use a shared store. Only accepted requests are
 * recorded, so retrying while limited does not extend the wait.
 */
export function createLimiter(maxCost: number, windowMs = 60_000) {
  const clients = new Map<string, Entry[]>();

  return function allow(client: string, cost = 1, now = Date.now()): boolean {
    const recent = (clients.get(client) ?? []).filter((e) => now - e.at < windowMs);
    const used = recent.reduce((sum, e) => sum + e.cost, 0);
    if (used + cost > maxCost) {
      clients.set(client, recent);
      return false;
    }
    clients.set(client, [...recent, { at: now, cost }]);
    if (clients.size > 5000) {
      for (const [key, entries] of clients) {
        if (entries.every((e) => now - e.at >= windowMs)) clients.delete(key);
      }
    }
    return true;
  };
}

export function clientIp(req: Request): string {
  return req.headers.get("x-forwarded-for")?.split(",")[0]!.trim() || "unknown";
}
