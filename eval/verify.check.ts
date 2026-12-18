/**
 * Deterministic self-check for the citation-verification math (no API key).
 *
 *   npx tsx eval/verify.check.ts
 *
 * Uses a mock entailer (evidence entails the claim iff it contains "GOOD") so the
 * ALCE recall/precision and kappa arithmetic is checked without any model calls.
 */
import { recallAt, rerankedIds } from "./ranking";
import assert from "node:assert/strict";
import type { RagAnswer, Passage } from "@/lib/rag/types";
import { scoreCitations, summarizeCitations, cohenKappa, type Entailer } from "@/lib/rag/verify";

const mock: Entailer = async (_claim, evidence) =>
  evidence.includes("GOOD") ? { label: "supported", score: 1 } : { label: "unsupported", score: 0 };

const seg = (text: string, ...citedTexts: string[]) => ({
  text,
  citations: citedTexts.map((t, i) => ({ sourceIndex: i + 1, citedText: t, passageId: `p${i}` })),
});

const answer = (segments: RagAnswer["segments"]): RagAnswer => ({
  segments,
  sources: [] as Passage[],
  abstained: false,
  model: "mock",
});

async function main() {
  const candidates = ["a", "b", "c"];
  const repeated = rerankedIds("[1,1,1,1,1]", candidates);
  assert.deepEqual(repeated, ["b", "a", "c"]);
  assert.equal(recallAt(repeated, new Set(["b"]), 5), 1);
  assert.equal(recallAt(["b", "b", "a", "c"], new Set(["b", "c"]), 3), 0.5);
  assert.deepEqual(rerankedIds('[-1, 2, "0", 9, 1.5, 2]', candidates), ["c", "a", "b"]);
  assert.deepEqual(rerankedIds("no ranking", candidates), candidates);
  assert.deepEqual(rerankedIds("[2,0,1]", candidates), ["c", "a", "b"]);

  const ans = answer([
    seg("Statement A is supported by one good span.", "GOOD span for A"), // recall 1, 1 relevant cite
    seg("Statement B has a padding citation.", "GOOD span for B", "irrelevant bad span"), // recall 1, 1 of 2 relevant
    seg("Statement C cites a span that does not support it.", "bad span"), // recall 0, no precision credit
    seg("This is a long uncited statement that should be flagged for transparency only."), // uncited (>=40 chars)
    seg(" and also"), // short connective — ignored entirely
  ]);

  const s = await scoreCitations(ans, mock);
  const near = (a: number, b: number) => Math.abs(a - b) < 1e-9;

  assert.equal(s.nStatements, 3, "3 cited statements");
  assert.equal(s.nCitations, 4, "4 citations total");
  assert.equal(s.nUncited, 1, "1 substantive uncited statement");
  assert.ok(near(s.recall, 2 / 3), `recall 2/3, got ${s.recall}`);
  assert.ok(near(s.precision, 2 / 4), `precision 2/4, got ${s.precision}`); // padding in B and unsupported citation in C

  const missing = await scoreCitations(
    answer([seg("An entire substantive answer without usable evidence.", "  ")]),
    async () => assert.fail("no evidence to verify"),
  );
  assert.deepEqual(summarizeCitations([s, missing]), {
    answered: 2, withCitations: 1, citations: 4, uncited: 2, precision: 0.5, recall: 2 / 3,
  });
  assert.deepEqual(summarizeCitations([missing]), {
    answered: 1, withCitations: 0, citations: 0, uncited: 1, precision: null, recall: null,
  });
  assert.deepEqual(summarizeCitations([]), {
    answered: 0, withCitations: 0, citations: 0, uncited: 0, precision: null, recall: null,
  });

  for (const spans of [["bad"], ["bad", "also bad"]]) {
    let calls = 0;
    const bad = await scoreCitations(answer([seg("Unsupported", ...spans)]), async (claim, evidence) => {
      calls += 1;
      return mock(claim, evidence);
    });
    assert.equal(bad.precision, 0);
    assert.equal(bad.recall, 0);
    assert.equal(bad.nCitations, spans.length);
    assert.equal(calls, 1, "unsupported evidence needs only a joint check");
  }

  // Neither span suffices alone, but both are necessary.
  const joint = await scoreCitations(answer([seg("Both facts", "A", "B")]), async (_, evidence) =>
    evidence === "A\n\nB" ? { label: "supported", score: 1 } : { label: "partial", score: 0.5 },
  );
  assert.equal(joint.precision, 1);
  assert.equal(joint.recall, 1);

  // Cohen's kappa: perfect agreement = 1; chance-level agreement = 0.
  assert.equal(cohenKappa([true, false, true], [true, false, true]), 1);
  assert.equal(cohenKappa([true, false, true, false], [true, false, false, true]), 0);
  assert.equal(cohenKappa([true, false], [false, true]), -1);
  assert.equal(cohenKappa([true, true], [true, false]), 0);
  assert.equal(cohenKappa([], []), null);
  assert.equal(cohenKappa([true], [true]), null);
  assert.equal(cohenKappa([false, false], [false, false]), null);
  assert.throws(() => cohenKappa([true], []), RangeError);
  assert.throws(() => cohenKappa([], [true]), RangeError);

  console.log("verify.check: OK");
  const mixed = summarizeCitations([s, missing]);
  console.log(`  Answers with citations = ${mixed.withCitations}/${mixed.answered}   uncited substantive statements = ${mixed.uncited}`);
  console.log(`  recall=${s.recall.toFixed(3)} precision=${s.precision.toFixed(3)} ` +
    `nStatements=${s.nStatements} nCitations=${s.nCitations} nUncited=${s.nUncited}`);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
