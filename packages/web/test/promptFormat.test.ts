import { describe, expect, it } from "vitest";
import { formatStructuredPrompt, groupSetupParagraphs, splitSentencesSafe } from "../src/promptFormat.js";

describe("promptFormat — deterministic setup/question hierarchy & math-safe sentence splitting", () => {
  const MUP_SETUP =
    "Consider a linear layer $h = xW$ with input $x \\in \\mathbb{R}^d$ (where $d = \\text{fan\\_in} \\to \\infty$), weight matrix $W \\in \\mathbb{R}^{d \\times m}$, and pre-activation $h \\in \\mathbb{R}^m$. Suppose the input entries satisfy $x_i = \\Theta(1)$. For a scalar loss $L$, take one Adam update $\\Delta W$ with learning rate $\\eta$, where Adam's per-coordinate normalization gives each entry $\\Delta W_{ij}$ magnitude $\\Theta(\\eta)$ and sign opposite to the gradient $\\partial L / \\partial W_{ij}$. In Maximal Update Parametrization ($\\mu$P), we require the resulting change in pre-activations $\\Delta h = x\\Delta W$ to have $\\Theta(1)$ entries as $d \\to \\infty$. By contrast with initialization—where i.i.d. zero-mean weights of scale $\\Theta(d^{-1/2})$ produce $h_j = \\Theta(1)$—$\\mu$P scales the Adam learning rate as $\\eta = \\Theta(d^{-1})$ rather than $\\Theta(d^{-1/2})$.";
  const MUP_REQ =
    "Explain why keeping $\\Delta h = x\\Delta W = \\Theta(1)$ under Adam requires $\\eta = \\Theta(d^{-1})$ rather than $\\Theta(d^{-1/2})$.";

  it("never splits inside math, parentheses, decimals, or abbreviations like i.i.d.", () => {
    const sentences = splitSentencesSafe(MUP_SETUP);
    expect(sentences).toHaveLength(5);
    expect(sentences[0]).toContain("fan\\_in");
    expect(sentences[4]).toContain("i.i.d. zero-mean weights");

    const withDecimals = splitSentencesSafe("Take $p = 0.85$ (e.g. for LayerNorm). Then compute $y$.");
    expect(withDecimals).toEqual([
      "Take $p = 0.85$ (e.g. for LayerNorm).",
      "Then compute $y$.",
    ]);
  });

  it("separates ExerciseV2 setup into breathable paragraphs above the crisp question", () => {
    const res = formatStructuredPrompt(`${MUP_SETUP} ${MUP_REQ}`, MUP_SETUP, [MUP_REQ]);
    expect(res.question).toBe(MUP_REQ);
    expect(res.setupParagraphs.length).toBeGreaterThanOrEqual(3);
    expect(res.setupParagraphs.join(" ")).toBe(MUP_SETUP);
    for (const p of res.setupParagraphs) {
      expect(splitSentencesSafe(p).length).toBeLessThanOrEqual(2);
    }
  });

  it("also formats long flat prompts (without ExerciseV2 fields) by peeling the trailing question", () => {
    const res = formatStructuredPrompt(`${MUP_SETUP} ${MUP_REQ}`);
    expect(res.question).toBe(MUP_REQ);
    expect(res.setupParagraphs.length).toBeGreaterThanOrEqual(3);
  });

  it("keeps short prompts untouched as a single question with no setup block", () => {
    const short = "Why does LayerNorm subtract the mean across features?";
    const res = formatStructuredPrompt(short);
    expect(res.setupParagraphs).toEqual([]);
    expect(res.question).toBe(short);

    expect(groupSetupParagraphs("Let $x \\in \\mathbb{R}^d$ have unit variance.")).toEqual([
      "Let $x \\in \\mathbb{R}^d$ have unit variance.",
    ]);
  });
});
