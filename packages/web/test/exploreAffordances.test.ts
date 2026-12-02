import { describe, expect, it } from "vitest";
import {
  beatCheckResultFor,
  buildAskWhyPrompt,
  collectUnsentCheckResults,
  markCapturedCheckResultsSent,
  neutralWhy,
  normalizeBeatChecks,
  normalizeExploreBranch,
  parseAskWhy,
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
});
