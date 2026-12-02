import { describe, expect, it } from "vitest";
import { blocks, INLINE, LEARNER_INLINE, inlineCodeClass, splitTableRow } from "../src/text.js";

describe("inline math regex", () => {
  const splitPieces = (s: string) => s.split(INLINE).filter(Boolean);

  it("handles escaped currency dollars inside inline math like $\\$10$ and $\\$0$", () => {
    const pieces = splitPieces("You win $\\$10$ with probability $0.2$ and $\\$0$ otherwise.");
    expect(pieces).toEqual([
      "You win ",
      "$\\$10$",
      " with probability ",
      "$0.2$",
      " and ",
      "$\\$0$",
      " otherwise.",
    ]);
  });

  it("handles single-character inline math like $x$ and standalone escaped \\$", () => {
    expect(splitPieces("Let $x$ cost \\$5.")).toEqual(["Let ", "$x$", " cost ", "\\$", "5."]);
  });

  it("does not swallow plain currency pairs like $10 and $20", () => {
    expect(splitPieces("Costs $10 and $20 today.")).toEqual(["Costs $10 and $20 today."]);
  });

  it("keeps inline math and code intact inside bold and italic spans for recursive rendering", () => {
    const line = "**Quotient rule for $\\frac{\\partial \\hat{x}_j}{\\partial x_i}$:** and **The $1/d$ factor in $\\text{rms}'$:**";
    const outer = splitPieces(line);
    expect(outer).toEqual([
      "**Quotient rule for $\\frac{\\partial \\hat{x}_j}{\\partial x_i}$:**",
      " and ",
      "**The $1/d$ factor in $\\text{rms}'$:**",
    ]);
    // Recursively splitting the inner bold content extracts the math spans cleanly
    expect(splitPieces(outer[0]!.slice(2, -2))).toEqual([
      "Quotient rule for ",
      "$\\frac{\\partial \\hat{x}_j}{\\partial x_i}$",
      ":",
    ]);
    expect(splitPieces(outer[2]!.slice(2, -2))).toEqual([
      "The ",
      "$1/d$",
      " factor in ",
      "$\\text{rms}'$",
      ":",
    ]);
    // Also handles * inside math inside bold, and _ inside math inside _italic_
    expect(splitPieces("**Optimal $x^*$ in `a*b`:**")).toEqual(["**Optimal $x^*$ in `a*b`:**"]);
    expect(splitPieces("_look at $x_i$ here_")).toEqual(["_look at $x_i$ here_"]);
  });
});

describe("inlineCodeClass", () => {
  it("renders short symbols bare, medium identifiers nowrap, and long expressions wrappable", () => {
    expect(inlineCodeClass("Q")).toBe("app-code is-bare");
    expect(inlineCodeClass("T=1")).toBe("app-code is-bare");
    expect(inlineCodeClass("(B, H, T, D)")).toBe("app-code is-nowrap");
    expect(inlineCodeClass("torch.einsum")).toBe("app-code is-nowrap");
    expect(inlineCodeClass("dx = (dx_hat - dx_hat.mean(-1, keepdim=True)) / std")).toBe("app-code");
  });
});

describe("LEARNER_INLINE", () => {
  it("extracts inline code and math while leaving asterisks and underscores literal", () => {
    const line = "Does `np.einsum` match x_1 * y_2 for $(4, 5)$?";
    expect(line.split(LEARNER_INLINE).filter(Boolean)).toEqual([
      "Does ",
      "`np.einsum`",
      " match x_1 * y_2 for ",
      "$(4, 5)$",
      "?",
    ]);
  });
});

describe("blocks markdown parser", () => {
  it("parses headings, paragraphs, and lists separated by single newlines without blank lines", () => {
    const md = [
      "### Why it isn't always $\\pm 1$ after step 1",
      "Once you accumulate multiple steps, the ratio measures **SNR**:",
      "- **Consistent sign (high SNR):** If $g_t$ keeps pointing the same way, full step $\\eta$.",
      "- **Flipping sign (low SNR):** Positive and negative gradients cancel.",
    ].join("\n");
    expect(blocks(md)).toEqual([
      { kind: "h", text: "Why it isn't always $\\pm 1$ after step 1" },
      { kind: "p", text: "Once you accumulate multiple steps, the ratio measures **SNR**:" },
      {
        kind: "ul",
        items: [
          "**Consistent sign (high SNR):** If $g_t$ keeps pointing the same way, full step $\\eta$.",
          "**Flipping sign (low SNR):** Positive and negative gradients cancel.",
        ],
      },
    ]);
  });

  it("parses ordered lists, quotes, rules, fenced code, and display math together", () => {
    const md = [
      "#### Derivation",
      "1. Expand the sum.",
      "2) Group terms.",
      "  with indented continuation.",
      "> Key intuition",
      "---",
      "$$x + y = z$$",
      "```py",
      "x = 1",
      "```",
    ].join("\n");
    expect(blocks(md)).toEqual([
      { kind: "h", text: "Derivation" },
      { kind: "ol", items: ["Expand the sum.", "Group terms.\nwith indented continuation."] },
      { kind: "quote", text: "Key intuition" },
      { kind: "hr" },
      { kind: "math", tex: "x + y = z" },
      { kind: "code", text: "x = 1" },
    ]);
  });
});

describe("GFM tables", () => {
  it("parses a standard table with math in headers and bold in cells", () => {
    const md = [
      "| Property | Eigenvalues $\\lambda_i$ of $M$ | Singular values $\\sigma_i$ of $M$ |",
      "| :--- | :--- | :--- |",
      "| Shape of $M$ | Must be **square** ($n \\times n$) | **Any** $n \\times m$ matrix |",
      "| Values | Can be negative or complex | Always **real and** $\\ge 0$ |",
      "| Basis | Eigenvectors need not be orthogonal (may not even exist) | $U$ and $V$ are always **orthonormal** |",
    ].join("\n");
    expect(blocks(md)).toEqual([
      {
        kind: "table",
        headers: ["Property", "Eigenvalues $\\lambda_i$ of $M$", "Singular values $\\sigma_i$ of $M$"],
        align: ["left", "left", "left"],
        rows: [
          ["Shape of $M$", "Must be **square** ($n \\times n$)", "**Any** $n \\times m$ matrix"],
          ["Values", "Can be negative or complex", "Always **real and** $\\ge 0$"],
          [
            "Basis",
            "Eigenvectors need not be orthogonal (may not even exist)",
            "$U$ and $V$ are always **orthonormal**",
          ],
        ],
      },
    ]);
  });

  it("reads column alignment from the separator row, with or without outer pipes", () => {
    expect(blocks("| a | b | c | d |\n| :--- | :---: | ---: | --- |\n| 1 | 2 | 3 | 4 |")).toEqual([
      {
        kind: "table",
        headers: ["a", "b", "c", "d"],
        align: ["left", "center", "right", null],
        rows: [["1", "2", "3", "4"]],
      },
    ]);
    expect(blocks("Optimizer | Step\n--- | ---:\nSGD | $\\eta g_t$\nAdam | $\\eta \\hat m_t / \\sqrt{\\hat v_t}$")).toEqual([
      {
        kind: "table",
        headers: ["Optimizer", "Step"],
        align: [null, "right"],
        rows: [
          ["SGD", "$\\eta g_t$"],
          ["Adam", "$\\eta \\hat m_t / \\sqrt{\\hat v_t}$"],
        ],
      },
    ]);
  });

  it("does not split cells on pipes inside inline math", () => {
    expect(splitTableRow("| $|x|$ | $\\|x\\|_2$ | $P(A|B)$ |").cells).toEqual(["$|x|$", "$\\|x\\|_2$", "$P(A|B)$"]);
    const md = [
      "| Norm | Definition |",
      "| --- | --- |",
      "| Absolute value | $|x|$ |",
      "| Euclidean | $\\|x\\|_2 = \\sqrt{\\sum_i |x_i|^2}$ |",
      "| Conditional | $P(A|B) = P(A \\cap B) / P(B)$ |",
    ].join("\n");
    expect(blocks(md)).toEqual([
      {
        kind: "table",
        headers: ["Norm", "Definition"],
        align: [null, null],
        rows: [
          ["Absolute value", "$|x|$"],
          ["Euclidean", "$\\|x\\|_2 = \\sqrt{\\sum_i |x_i|^2}$"],
          ["Conditional", "$P(A|B) = P(A \\cap B) / P(B)$"],
        ],
      },
    ]);
  });

  it("does not split on pipes inside inline code and unescapes \\| outside math", () => {
    expect(splitTableRow("| `a | b` | x \\| y | `p \\| q` | $a \\| b$ |").cells).toEqual([
      "`a | b`",
      "x | y",
      "`p | q`",
      "$a \\| b$",
    ]);
    expect(blocks("| Op | Meaning |\n| --- | --- |\n| `a | b` | bitwise or |\n| a \\| b | literal pipe |")).toEqual([
      {
        kind: "table",
        headers: ["Op", "Meaning"],
        align: [null, null],
        rows: [
          ["`a | b`", "bitwise or"],
          ["a | b", "literal pipe"],
        ],
      },
    ]);
  });

  it("still splits currency cells where the dollars are not math", () => {
    expect(splitTableRow("| Basic | $10 | $20 |").cells).toEqual(["Basic", "$10", "$20"]);
    expect(splitTableRow("| Fee | \\$5 | $x$ |").cells).toEqual(["Fee", "\\$5", "$x$"]);
  });

  it("reports structural pipes and keeps empty cells", () => {
    expect(splitTableRow("a | b")).toEqual({ cells: ["a", "b"], pipes: 1 });
    expect(splitTableRow("| a |  | c |")).toEqual({ cells: ["a", "", "c"], pipes: 4 });
    expect(splitTableRow("the value $P(A|B)$ here")).toEqual({ cells: ["the value $P(A|B)$ here"], pipes: 0 });
  });

  it("starts a table directly under a heading or paragraph and ends it at the next prose line", () => {
    const md = [
      "### Eigen vs singular",
      "Here is the comparison:",
      "| Property | Value |",
      "|---|---|",
      "| Shape | square |",
      "| Sign | any |",
      "The exact link: $\\sigma_i = \\sqrt{\\lambda_i(M^T M)}$, so $P(A|B)$ style pipes in prose are fine.",
      "- a list item after",
    ].join("\n");
    expect(blocks(md)).toEqual([
      { kind: "h", text: "Eigen vs singular" },
      { kind: "p", text: "Here is the comparison:" },
      {
        kind: "table",
        headers: ["Property", "Value"],
        align: [null, null],
        rows: [
          ["Shape", "square"],
          ["Sign", "any"],
        ],
      },
      {
        kind: "p",
        text: "The exact link: $\\sigma_i = \\sqrt{\\lambda_i(M^T M)}$, so $P(A|B)$ style pipes in prose are fine.",
      },
      { kind: "ul", items: ["a list item after"] },
    ]);
  });

  it("ends a table at a heading, list, or rule and pads or trims ragged rows", () => {
    const md = ["| a | b |", "| - | - |", "| 1 |", "| 1 | 2 | 3 |", "## Next", "| x | y |", "|:-:|:-:|", "---"].join("\n");
    expect(blocks(md)).toEqual([
      {
        kind: "table",
        headers: ["a", "b"],
        align: [null, null],
        rows: [
          ["1", ""],
          ["1", "2"],
        ],
      },
      { kind: "h", text: "Next" },
      { kind: "table", headers: ["x", "y"], align: ["center", "center"], rows: [] },
      { kind: "hr" },
    ]);
  });

  it("leaves pipe text without a matching separator row as a normal paragraph", () => {
    expect(blocks("Use a | b for alternation.\nThen $|x| \\ge 0$ always.")).toEqual([
      { kind: "p", text: "Use a | b for alternation.\nThen $|x| \\ge 0$ always." },
    ]);
    // Column count mismatch between header and separator is not a table.
    expect(blocks("| a | b | c |\n| --- | --- |\n| 1 | 2 | 3 |")).toEqual([
      { kind: "p", text: "| a | b | c |\n| --- | --- |\n| 1 | 2 | 3 |" },
    ]);
    // A lone rule under a line with no pipes stays a paragraph and a rule.
    expect(blocks("Total\n---")).toEqual([{ kind: "p", text: "Total" }, { kind: "hr" }]);
  });
});
