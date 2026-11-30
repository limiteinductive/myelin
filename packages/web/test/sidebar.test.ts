import { describe, expect, it } from "vitest";
import { rollOffsetAt, ROLL_HOLD_MS, ROLL_SPEED_PX_S } from "../src/sidebarRoll.js";
import { formatSidebarDrillLabel, plainSidebarText, sidebarLayout } from "../src/sidebar.js";

describe("sidebar helpers", () => {
  it("converts TeX math and markdown into crisp single-line plain text", () => {
    expect(
      plainSidebarText(
        "At decoding step $t$, attention outputs $\\sum_{i=1}^t (\\phi(q_t)^T \\phi(k_i)) v_i$ in `PyTorch`.",
      ),
    ).toBe("At decoding step t, attention outputs ∑ (φ(q_t)^T φ(k_i)) v_i in PyTorch.");

    expect(
      plainSidebarText("An unbounded vector $x \\in \\mathbb{R}^d$ via $c \\tanh(z/c)$ and $\\frac{1}{n}$"),
    ).toBe("An unbounded vector x ∈ ℝ^d via c tanh(z/c) and 1/n");
  });

  it("trims empty meta lead-ins while keeping spoiler-free context", () => {
    expect(
      formatSidebarDrillLabel("You want to train a model to predict raw genomic read-counts.", "Genomics"),
    ).toBe("Train a model to predict raw genomic read-counts.");
    expect(formatSidebarDrillLabel(null, "Borzoi · recall")).toBe("Borzoi · recall");
    expect(formatSidebarDrillLabel("You're debugging a layer with exploding logits.", "x")).toBe(
      "Debugging a layer with exploding logits.",
    );
    expect(formatSidebarDrillLabel("You need to contract two tensors.", "x")).toBe("Contract two tensors.");
    // Openers that carry meaning stay.
    expect(formatSidebarDrillLabel("You need one einsum string to do it.", "x")).toBe(
      "You need one einsum string to do it.",
    );
    expect(formatSidebarDrillLabel("You're right that it diverges here.", "x")).toBe(
      "You're right that it diverges here.",
    );
  });

  it("keeps Done with Practice and Archived with Explorations", () => {
    const none = { due: 0, backlog: 0, done: 0, archived: 0, briefings: 0 };
    expect(sidebarLayout(none)).toEqual({ practice: false, done: false, archived: false, briefings: false });
    // Live work shows Practice without a Done fold.
    expect(sidebarLayout({ ...none, due: 3 })).toMatchObject({ practice: true, done: false });
    expect(sidebarLayout({ ...none, backlog: 5 })).toMatchObject({ practice: true, done: false });
    // Finished cards alone keep Practice visible so Done stays reachable.
    expect(sidebarLayout({ ...none, done: 51 })).toMatchObject({ practice: true, done: true });
    // Archived shows on its own count, with or without active explorations.
    expect(sidebarLayout({ ...none, archived: 7 })).toMatchObject({ practice: false, archived: true });
    expect(sidebarLayout({ ...none, briefings: 1 }).briefings).toBe(true);
  });

  it("rolls clipped titles at a constant reading speed, holds on the tail, then returns", () => {
    // Titles that fit never move.
    expect(rollOffsetAt(2, 5000)).toBe(0);
    for (const overflow of [40, 200]) {
      const out = (overflow / ROLL_SPEED_PX_S) * 1000;
      expect(rollOffsetAt(overflow, 0)).toBe(0);
      expect(rollOffsetAt(overflow, 500)).toBeCloseTo(ROLL_SPEED_PX_S / 2);
      expect(rollOffsetAt(overflow, out + ROLL_HOLD_MS / 2)).toBe(overflow);
      // Home again before the next pass.
      expect(rollOffsetAt(overflow, out + ROLL_HOLD_MS + 950)).toBe(0);
    }
  });
});
