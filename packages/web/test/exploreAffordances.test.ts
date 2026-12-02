import { describe, expect, it } from "vitest";
import {
  beatCheckResultFor,
  buildAskWhyPrompt,
  checkPreviewText,
  collectUnsentCheckResults,
  deckDoneLabel,
  learnerOwnWords,
  markCapturedCheckResultsSent,
  neutralWhy,
  nextUnansweredCheck,
  normalizeBeatChecks,
  normalizeExploreBranch,
  openingSentence,
  parseAskWhy,
  splitLearnerQuotes,
} from "../src/ExploreAffordances.js";
import type { Beat } from "../src/practiceStore.js";

describe("ExploreAffordances helpers", () => {
  it("normalizes checks with unique IDs even when explicit IDs collide with fallback numbers", () => {
    const checks = normalizeBeatChecks([
      { id: "c2", prompt: "First" },
      { prompt: "Second" },
      { prompt: "Third" },
    ]);
    expect(checks.map((c) => c.id)).toEqual(["c2", "c1", "c3"]);

    // Regression: pre-fix persisted decks with duplicate explicit IDs also deduplicate cleanly.
    const dupes = normalizeBeatChecks([
      { id: "c2", prompt: "First" },
      { id: "c2", prompt: "Second" },
    ]);
    expect(dupes.map((c) => c.id)).toEqual(["c2", "c1"]);

    const legacy = normalizeBeatChecks(undefined, { prompt: "Legacy single" });
    expect(legacy).toEqual([{ id: "c1", prompt: "Legacy single" }]);
  });

  it("collects at most 8 unsent check results and marks only captured keys as sent", () => {
    const beats: Beat[] = [
      {
        user: "u1",
        coach: "c1",
        checkResults: Object.fromEntries(
          Array.from({ length: 10 }, (_, i) => [
            `c${i + 1}`,
            {
              check_id: `c${i + 1}`,
              prompt: `Q${i + 1}`,
              picked_id: "a",
              picked_text: "A",
              correct: true,
            },
          ]),
        ),
      },
    ];
    const captured = collectUnsentCheckResults(beats);
    expect(captured).toHaveLength(8);
    expect(captured.map((c) => c.checkId)).toEqual(["c3", "c4", "c5", "c6", "c7", "c8", "c9", "c10"]);

    markCapturedCheckResultsSent(beats, captured);
    expect(beats[0]!.checkResults!["c1"]!.sent).toBeUndefined();
    expect(beats[0]!.checkResults!["c2"]!.sent).toBeUndefined();
    expect(beats[0]!.checkResults!["c3"]!.sent).toBe(true);
    expect(beats[0]!.checkResults!["c10"]!.sent).toBe(true);

    // Next collection picks up the remaining 2 that weren't sent yet.
    const next = collectUnsentCheckResults(beats);
    expect(next.map((c) => c.checkId)).toEqual(["c1", "c2"]);
  });

  it("round-trips Ask-why prompts for wrong picks, I-don't-know, and single-choice cases", () => {
    const pairPrompt = buildAskWhyPrompt(
      { id: "b", text: "$g^2$", why: "No" },
      { id: "a", text: "$\\operatorname{sign}(g)$", why: "Right" },
    );
    expect(pairPrompt).toBe('Why is "$\\operatorname{sign}(g)$" right rather than "$g^2$"?');
    expect(parseAskWhy(pairPrompt!)).toEqual({ right: "$\\operatorname{sign}(g)$", picked: "$g^2$" });

    const idkPrompt = buildAskWhyPrompt(null, { id: "a", text: "Only the sign", why: "Right" });
    expect(idkPrompt).toBe('Why is "Only the sign" right?');
    expect(parseAskWhy(idkPrompt!)).toEqual({ right: "Only the sign" });

    expect(parseAskWhy("Normal learner question")).toBeNull();
  });

  it("strips verdict praise prefixes in neutralWhy and handles branch/result normalization", () => {
    expect(neutralWhy("Correct — both factors share the same sign.")).toBe("Both factors share the same sign.");
    expect(neutralWhy("Right!")).toBe("This is the right answer.");
    expect(normalizeExploreBranch("Limit case")).toEqual({ title: "Limit case" });
    expect(
      beatCheckResultFor(undefined, { prompt: "Q", picked_text: "A" }, "c1", 0)?.picked_text,
    ).toBe("A");
    expect(beatCheckResultFor(undefined, { prompt: "Q", picked_text: "A" }, "c2", 1)).toBeUndefined();
  });

  it("finds the next unanswered check after the current one, wrapping around", () => {
    expect(nextUnansweredCheck([true, false, false], 0)).toBe(1);
    expect(nextUnansweredCheck([false, true, true], 1)).toBe(0);
    expect(nextUnansweredCheck([false, true, false], 2)).toBe(0);
    expect(nextUnansweredCheck([true, true, true], 0)).toBeNull();
    expect(nextUnansweredCheck([true], 0)).toBeNull();
    expect(nextUnansweredCheck([false], 0)).toBeNull();
  });

  it("flattens a check prompt to one line for the next-question preview", () => {
    expect(checkPreviewText("Solve\n$$x^2 = 4$$\nfor x.")).toBe("Solve $x^2 = 4$ for x.");
    expect(checkPreviewText("  Plain prompt  ")).toBe("Plain prompt");
  });

  it("labels a finished deck only when there is more than one check", () => {
    expect(deckDoneLabel(1, 1)).toBeNull();
    expect(deckDoneLabel(3, 2)).toBe("All 3 answered · 2 right");
  });
});

describe("beat fold helpers", () => {
  const cited =
    "> The SVD writes **any** matrix as $U\\Sigma V^T$.\n> Each factor is a rotation or a scale.\n\nso why is $\\Sigma$ diagonal?";

  it("splits leading quote lines from the learner's own words", () => {
    expect(splitLearnerQuotes(cited)).toEqual([
      {
        kind: "quote",
        text: "The SVD writes **any** matrix as $U\\Sigma V^T$.\nEach factor is a rotation or a scale.",
      },
      { kind: "text", text: "so why is $\\Sigma$ diagonal?" },
    ]);
    expect(splitLearnerQuotes("plain question")).toEqual([
      { kind: "text", text: "plain question" },
    ]);
    expect(splitLearnerQuotes("a > b is fine")).toEqual([
      { kind: "text", text: "a > b is fine" },
    ]);
  });

  it("uses the learner's own words for the fold row, falling back to the quote", () => {
    expect(learnerOwnWords(cited)).toBe("so why is $\\Sigma$ diagonal?");
    expect(learnerOwnWords("> only a quote\n> two lines")).toBe(
      "only a quote two lines",
    );
    expect(learnerOwnWords("  spaced\n  out  ")).toBe("spaced out");
  });

  it("takes the first sentence of an opening without splitting bold or math", () => {
    expect(
      openingSentence(
        "## Start\n\nLet's look at the SVD. It factors any matrix.",
      ),
    ).toBe("Let's look at the SVD.");
    expect(openingSentence("**Take $x = 1.5$. Then** we go on. More.")).toBe(
      "**Take $x = 1.5$. Then** we go on.",
    );
    expect(
      openingSentence("```py\nx = 1\n```\n\nShort. Then a longer sentence."),
    ).toBe("Short. Then a longer sentence.");
  });
});
