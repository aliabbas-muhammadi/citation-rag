import assert from "node:assert/strict";
import { beforeEach, test } from "node:test";
import { firstSentence } from "@/lib/rag/generate";
import { createLimiter } from "@/lib/rag/rateLimit";

process.env.ANTHROPIC_API_KEY = "test-key";
process.env.GENERATION_MODEL = "test-model";

type Mode = { stopReason: string } | "verifier-ok" | "verifier-down";
let mode: Mode = "verifier-ok";
let generations = 0;
let client = 0;

const message = (content: unknown[], stopReason: string | null) => ({
  id: "m", type: "message", role: "assistant", model: "test-model", content,
  stop_reason: stopReason, stop_sequence: null, usage: { input_tokens: 1, output_tokens: 1 },
});

const sse = (events: { type: string }[]) =>
  new Response(events.map((e) => `event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`).join(""), {
    headers: { "content-type": "text/event-stream" },
  });

globalThis.fetch = async (_url, init) => {
  const body = JSON.parse(String(init?.body));
  if (mode === "verifier-down") {
    return Response.json({ type: "error", error: { type: "authentication_error", message: "no" } }, { status: 401 });
  }
  if (!body.stream) {
    const text = mode === "verifier-ok" ? '{"label":"supported","score":1}' : "[]";
    return Response.json(message([{ type: "text", text }], "end_turn"));
  }
  generations += 1;
  const stopReason = typeof mode === "object" ? mode.stopReason : "end_turn";
  return sse([
    { type: "message_start", message: message([], null) },
    { type: "content_block_start", index: 0, content_block: { type: "text", text: "", citations: [] } },
    { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "Congress has the power to tax and to borrow" } },
    { type: "content_block_stop", index: 0 },
    { type: "message_delta", delta: { stop_reason: stopReason, stop_sequence: null }, usage: { output_tokens: 9 } },
    { type: "message_stop" },
  ] as { type: string }[]);
};

const post = (body: unknown) =>
  new Request("http://localhost/", {
    method: "POST",
    headers: { "x-forwarded-for": `10.0.0.${client++}` },
    body: JSON.stringify(body),
  });

async function ask(question: string) {
  const { POST } = await import("@/app/api/ask/route");
  const lines = (await (await POST(post({ question }))).text()).trim().split("\n");
  return lines.map((line) => JSON.parse(line)).find((e) => e.type === "done");
}

async function verify(statements: { text: string; evidences: string[] }[]) {
  const { POST } = await import("@/app/api/verify/route");
  const res = await POST(post({ statements }));
  return { status: res.status, body: await res.json() };
}

beforeEach(() => {
  generations = 0;
});

for (const [stopReason, incomplete, callsForTwoAsks] of [
  ["end_turn", undefined, 1],
  ["max_tokens", "truncated", 2],
  ["refusal", "refused", 2],
] as const) {
  test(`an answer that stops with ${stopReason} is ${incomplete ?? "complete"} and only complete ones are cached`, async () => {
    mode = { stopReason };
    const question = `What powers does Congress have? ${stopReason}`;
    assert.equal((await ask(question)).incomplete, incomplete);
    assert.equal((await ask(question)).incomplete, incomplete);
    assert.equal(generations, callsForTwoAsks);
  });
}

test("a provider failure never shows the provider's own message to a visitor", async () => {
  mode = "verifier-down";
  const { POST } = await import("@/app/api/ask/route");
  const text = await (await POST(post({ question: "What does the provider say when it is down?" }))).text();
  const error = text.trim().split("\n").map((l) => JSON.parse(l)).find((e) => e.type === "error");
  assert.match(error.message, /unavailable right now/);
  assert.doesNotMatch(text, /authentication_error/);
});

test("uncited statements do not use up the citation check limit", async () => {
  mode = "verifier-ok";
  const statements = Array.from({ length: 30 }, (_, i) => ({ text: `claim ${i}`, evidences: i % 2 ? ["span"] : [] }));
  const { body } = await verify(statements);
  assert.equal(body.labels.filter(Boolean).length, 15);
  assert.deepEqual([body.checked, body.cited], [15, 15]);
});

test("a long answer reports how many citations were left unchecked", async () => {
  mode = "verifier-ok";
  const { body } = await verify(Array.from({ length: 28 }, () => ({ text: "claim", evidences: ["span"] })));
  assert.deepEqual([body.checked, body.cited, body.labels.length], [25, 28, 28]);
});

test("a verifier that fails on every citation is an error, not a finished check", async () => {
  mode = "verifier-down";
  assert.equal((await verify([{ text: "claim", evidences: ["span"] }])).status, 502);
});

test("retrying while limited does not extend the wait", () => {
  const allow = createLimiter(30, 60_000);
  assert.equal(allow("a", 20, 0), true);
  assert.equal(allow("a", 20, 40_000), false);
  assert.equal(allow("b", 20, 40_000), true);
  assert.equal(allow("a", 20, 60_000), true);
});

test("the first sentence does not end at an abbreviation", () => {
  assert.equal(
    firstSentence("The First Amendment (Amendment I) to the U.S. Constitution. Congress shall make no law."),
    "The First Amendment (Amendment I) to the U.S. Constitution.",
  );
  assert.equal(firstSentence("One. Two."), "One.");
  assert.equal(firstSentence("No ending"), "No ending");
});
