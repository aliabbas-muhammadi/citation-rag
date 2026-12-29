import { retrieve } from "@/lib/rag/retrieve";
import { streamAnswer } from "@/lib/rag/generate";
import { getCachedEvents, setCachedEvents } from "@/lib/rag/cache";
import { suggestFollowups } from "@/lib/rag/suggest";
import { clientIp, createLimiter } from "@/lib/rag/rateLimit";

// Node runtime: the corpus + Anthropic SDK aren't edge-compatible.
export const runtime = "nodejs";

const MAX_QUESTION_LEN = 600;
const RATE_MAX = 10; // requests per IP per minute

const STREAM_HEADERS = {
  "Content-Type": "application/x-ndjson; charset=utf-8",
  "Cache-Control": "no-store",
};

// This is a public demo calling paid APIs, so cap casual abuse and cost.
const allow = createLimiter(RATE_MAX);

const json = (body: unknown, status: number) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });

/**
 * Streams an answer as newline-delimited JSON (NDJSON). First a `sources` event
 * (so the panel + chip links render immediately), then `block_start` / `text` /
 * `citation` events as the model produces them, then a final `done` event.
 */
export async function POST(req: Request) {
  if (!allow(clientIp(req))) {
    return json({ error: "Rate limit exceeded — try again in a moment." }, 429);
  }

  let question = "";
  try {
    const body = (await req.json()) as { question?: unknown };
    if (typeof body.question === "string") question = body.question.trim();
  } catch {
    // fall through to the empty-question check
  }
  if (!question) return json({ error: "question is required" }, 400);
  if (question.length > MAX_QUESTION_LEN) {
    return json({ error: `question too long (max ${MAX_QUESTION_LEN} characters)` }, 400);
  }

  const encoder = new TextEncoder();

  // Cache hit: replay the stored NDJSON events as a fresh stream — no re-spend,
  // and the [n] markers + sources survive because we cached the whole exchange.
  const cached = getCachedEvents(question);
  if (cached) {
    const replay = new ReadableStream({
      start(controller) {
        for (const ev of cached) {
          controller.enqueue(encoder.encode(JSON.stringify(ev) + "\n"));
        }
        controller.close();
      },
    });
    return new Response(replay, { headers: STREAM_HEADERS });
  }

  const chunks = await retrieve(question, 5);
  const sources = chunks.map((c) => c.passage);

  const stream = new ReadableStream({
    async start(controller) {
      // Mirror every event into `collected` so a completed exchange can be cached.
      const collected: unknown[] = [];
      const send = (obj: unknown) => {
        collected.push(obj);
        controller.enqueue(encoder.encode(JSON.stringify(obj) + "\n"));
      };
      try {
        send({ type: "sources", sources });
        // req.signal aborts generation if the client disconnects (saves cost).
        let abstained = false;
        let incomplete = false;
        for await (const ev of streamAnswer(question, sources, req.signal)) {
          if (ev.type === "done") {
            abstained = ev.abstained;
            incomplete = ev.incomplete !== undefined;
          }
          send(ev);
        }
        // Off the critical path (after the answer is fully streamed): fail-soft
        // follow-up suggestions on a grounded answer.
        if (!abstained && !incomplete) {
          const suggestions = await suggestFollowups(question, sources);
          if (suggestions.length) send({ type: "suggestions", suggestions });
        }
        // Only a finished answer is worth replaying to the next person who asks.
        if (!incomplete) setCachedEvents(question, collected);
      } catch (err) {
        // The SDK's own abort error is not named "AbortError", so ask the signal.
        if (!req.signal.aborted) {
          // Provider errors can name the account's billing state; keep them in the logs.
          console.error("ask failed", err);
          send({
            type: "error",
            message:
              "Live answers are unavailable right now. The source and evaluation results are on GitHub.",
          });
        }
        // Aborted / errored exchanges are not cached.
      } finally {
        controller.close();
      }
    },
  });

  return new Response(stream, { headers: STREAM_HEADERS });
}
