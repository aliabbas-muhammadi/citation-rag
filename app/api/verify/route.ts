import { defaultEntailer } from "@/lib/rag/entail";
import { clientIp, createLimiter } from "@/lib/rag/rateLimit";
import type { EntailmentResult } from "@/lib/rag/verify";

// Node runtime: the Anthropic SDK isn't edge-compatible.
export const runtime = "nodejs";
// Bound wall-clock: this fans out to sequential LLM calls; cap the function so a
// pathological answer can't run unbounded.
export const maxDuration = 60;

// Bound untrusted input: this endpoint fans out to one paid LLM call per *cited*
// statement, so cap the count and the text size per field to cap cost/abuse.
const MAX_STATEMENTS = 200;
const MAX_CITED = 25; // cited statements checked per request
const MAX_EVIDENCES = 8;
const MAX_TEXT_LEN = 2000;
const MAX_EVIDENCE_LEN = 3000;
// Rate limit is charged per LLM call (cited statement), not per request, since one
// request can trigger many — so the true cost, not the request count, is bounded.
const RATE_MAX_CALLS = 30; // verifier calls per IP per minute

const allow = createLimiter(RATE_MAX_CALLS);

const json = (body: unknown, status: number) =>
  new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });

type Statement = { text: string; evidences: string[] };

/**
 * Verify citations for one already-generated answer. Each statement is its answer
 * text plus the exact spans cited to support it; we return a per-statement
 * supported/partial/unsupported label (null when the statement had no citation or
 * was not checked), plus how many of the cited statements were checked.
 * Runs off the answer's critical path — the UI calls this on demand.
 */
export async function POST(req: Request) {
  let statements: Statement[] = [];
  try {
    const body = (await req.json()) as { statements?: unknown };
    if (Array.isArray(body.statements)) {
      statements = body.statements
        .slice(0, MAX_STATEMENTS)
        .map((s) => s as Statement)
        .map((s) => ({
          text: (typeof s?.text === "string" ? s.text : "").slice(0, MAX_TEXT_LEN),
          evidences: Array.isArray(s?.evidences)
            ? s.evidences
                .filter((e): e is string => typeof e === "string" && e.trim().length > 0)
                .slice(0, MAX_EVIDENCES)
                .map((e) => e.slice(0, MAX_EVIDENCE_LEN))
            : [],
        }));
    }
  } catch {
    return json({ error: "invalid JSON body" }, 400);
  }
  if (statements.length === 0) return json({ error: "statements are required" }, 400);

  // Charge the rate limiter by the number of LLM calls this request will make.
  const cited = statements.filter((s) => s.evidences.length > 0).length;
  const calls = Math.min(cited, MAX_CITED);
  if (!allow(clientIp(req), Math.max(1, calls))) {
    return json({ error: "Rate limit exceeded — try again in a moment." }, 429);
  }

  const { entail, backend } = defaultEntailer(req.signal);
  const labels: (EntailmentResult | null)[] = [];
  let attempted = 0;
  let checked = 0;
  for (const s of statements) {
    // Stop spending on paid calls if the client has already disconnected.
    if (req.signal.aborted) break;
    if (s.evidences.length === 0 || attempted === MAX_CITED) {
      labels.push(null);
      continue;
    }
    attempted += 1;
    try {
      labels.push(await entail(s.text.trim(), s.evidences.join("\n\n")));
      checked += 1;
    } catch {
      labels.push(null);
    }
  }

  if (attempted > 0 && checked === 0) {
    return json({ error: "The verifier is unavailable. Try again shortly." }, 502);
  }
  return json({ labels, backend, cited, checked }, 200);
}
