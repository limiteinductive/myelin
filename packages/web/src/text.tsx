// Message text to elements: paragraphs, headings, lists, blockquotes, GFM tables, fenced code,
// multi-line display math ($$...$$), inline math ($...$), inline code, bold and italic. No raw HTML parsed.
import { createSignal, For, onSettled, Show } from "solid-js";
import type { JSX } from "@solidjs/web";
import { mathHtml } from "./math.js";

export type TableAlign = "left" | "center" | "right" | null;

type Block =
  | { kind: "p"; text: string }
  | { kind: "code"; text: string }
  | { kind: "math"; tex: string }
  | { kind: "h"; text: string }
  | { kind: "quote"; text: string }
  | { kind: "ul"; items: string[] }
  | { kind: "ol"; items: string[] }
  | { kind: "table"; headers: string[]; align: TableAlign[]; rows: string[][] }
  | { kind: "hr" };

const INLINE_CODE_PAT = "`[^`\\n]+`";
const INLINE_MATH_PAT = String.raw`(?<!\\)\$(?=[^\s$])(?:\\\$|[^$\n])*?(?:\\\$|[^\s$\\])\$(?!\d)`;

// Spans a table cell delimiter can never cut through: exactly the code and math tokens inline() renders.
const CELL_PROTECTED = new RegExp(`${INLINE_CODE_PAT}|\\$\\$[^$\\n]+?\\$\\$|${INLINE_MATH_PAT}`, "y");

/**
 * Splits one GFM table row into trimmed cells. A `|` inside inline math (`$P(A|B)$`, `$\\|x\\|_2$`)
 * or inline code (`` `a | b` ``) is content, not a delimiter. `\\|` becomes a literal `|` in prose and
 * in code spans (GFM), and stays untouched inside math where it is the TeX norm bar.
 * `pipes` counts the structural delimiters found, outer pipes included.
 */
export function splitTableRow(line: string): { cells: string[]; pipes: number } {
  const src = line.trim();
  const cells: string[] = [];
  let cur = "";
  let pipes = 0;
  let endsWithPipe = false;
  let i = 0;
  while (i < src.length) {
    const ch = src[i]!;
    if (ch === "\\" && i + 1 < src.length) {
      const next = src[i + 1]!;
      cur += next === "|" ? "|" : ch + next;
      endsWithPipe = false;
      i += 2;
      continue;
    }
    if (ch === "`" || ch === "$") {
      CELL_PROTECTED.lastIndex = i;
      const m = CELL_PROTECTED.exec(src);
      if (m) {
        cur += ch === "`" ? m[0].replace(/\\\|/g, "|") : m[0];
        endsWithPipe = false;
        i += m[0].length;
        continue;
      }
    }
    if (ch === "|") {
      cells.push(cur.trim());
      cur = "";
      pipes += 1;
      endsWithPipe = true;
      i += 1;
      continue;
    }
    cur += ch;
    endsWithPipe = false;
    i += 1;
  }
  cells.push(cur.trim());
  if (src.startsWith("|")) cells.shift();
  if (endsWithPipe && cells.length > 0) cells.pop();
  return { cells, pipes };
}

/** `| :--- | :---: | ---: |` or `--- | ---`: the row that turns the line above it into a table header. */
function tableAlignRow(line: string): TableAlign[] | null {
  const trimmed = line.trim();
  if (!/^[|:\-\s]+$/.test(trimmed)) return null;
  const { cells, pipes } = splitTableRow(trimmed);
  if (pipes === 0 || cells.length === 0) return null;
  const align: TableAlign[] = [];
  for (const cell of cells) {
    if (!/^:?-+:?$/.test(cell)) return null;
    const left = cell.startsWith(":");
    const right = cell.endsWith(":");
    align.push(left && right ? "center" : right ? "right" : left ? "left" : null);
  }
  return align;
}

// A line that opens another block always ends a table, even if it happens to contain a pipe.
const TABLE_BREAK = /^(?:#{1,6}\s|>|[-*+]\s|\d+[.)]\s|(?:---+|\*\*\*+|___+)$)/;

/**
 * Reads a GFM table whose header sits at `lines[start]`. Returns the block and the index of the first
 * line after it, or null when the next line is not a matching alignment row. Body rows run until a
 * blank line, another block opener, or a line with no cell delimiter, so prose directly under a
 * table (no blank line) stays a paragraph.
 */
function readTable(lines: string[], start: number): { block: Block; next: number } | null {
  if (start + 1 >= lines.length) return null;
  const head = splitTableRow(lines[start]!);
  if (head.pipes === 0 || head.cells.length === 0) return null;
  const align = tableAlignRow(lines[start + 1]!);
  if (!align || align.length !== head.cells.length) return null;
  const width = head.cells.length;
  const rows: string[][] = [];
  let i = start + 2;
  for (; i < lines.length; i++) {
    const trimmed = lines[i]!.trim();
    if (!trimmed || (!trimmed.startsWith("|") && TABLE_BREAK.test(trimmed))) break;
    const row = splitTableRow(trimmed);
    if (row.pipes === 0) break;
    const cells = row.cells.slice(0, width);
    while (cells.length < width) cells.push("");
    rows.push(cells);
  }
  return { block: { kind: "table", headers: head.cells, align, rows }, next: i };
}

function parseTextSegment(seg: string, out: Block[]): void {
  const lines = seg.split("\n");
  let pBuf: string[] = [];
  let qBuf: string[] = [];
  let listKind: "ul" | "ol" | null = null;
  let listItems: string[] = [];

  const flushP = () => {
    if (pBuf.length > 0) {
      out.push({ kind: "p", text: pBuf.join("\n") });
      pBuf = [];
    }
  };
  const flushQ = () => {
    if (qBuf.length > 0) {
      out.push({ kind: "quote", text: qBuf.join("\n") });
      qBuf = [];
    }
  };
  const flushList = () => {
    if (listKind && listItems.length > 0) {
      out.push({ kind: listKind, items: listItems });
    }
    listKind = null;
    listItems = [];
  };
  const flushAll = () => {
    flushP();
    flushQ();
    flushList();
  };

  const takeTable = (at: number): number | null => {
    const table = readTable(lines, at);
    if (!table) return null;
    flushAll();
    out.push(table.block);
    return table.next - 1;
  };

  for (let li = 0; li < lines.length; li++) {
    const rawLine = lines[li]!;
    const trimmed = rawLine.trim();
    if (!trimmed) {
      flushAll();
      continue;
    }
    if (trimmed.startsWith("|")) {
      const end = takeTable(li);
      if (end !== null) {
        li = end;
        continue;
      }
    }
    const hMatch = /^#{1,6}\s+(.+?)\s*#*$/.exec(trimmed);
    if (hMatch) {
      flushAll();
      out.push({ kind: "h", text: hMatch[1]!.trim() });
      continue;
    }
    if (/^(?:---+|\*\*\*+|___+)$/.test(trimmed)) {
      flushAll();
      out.push({ kind: "hr" });
      continue;
    }
    const qMatch = /^>\s?(.*)$/.exec(trimmed);
    if (qMatch) {
      flushP();
      flushList();
      qBuf.push(qMatch[1]!);
      continue;
    }
    const ulMatch = /^[-*+]\s+(.+)$/.exec(trimmed);
    if (ulMatch) {
      flushP();
      flushQ();
      if (listKind && listKind !== "ul") flushList();
      listKind = "ul";
      listItems.push(ulMatch[1]!);
      continue;
    }
    const olMatch = /^\d+[.)]\s+(.+)$/.exec(trimmed);
    if (olMatch) {
      flushP();
      flushQ();
      if (listKind && listKind !== "ol") flushList();
      listKind = "ol";
      listItems.push(olMatch[1]!);
      continue;
    }
    // Indented continuation line directly under an active list item
    if (listKind && listItems.length > 0 && /^\s{2,}\S/.test(rawLine)) {
      listItems[listItems.length - 1] = `${listItems[listItems.length - 1]}\n${trimmed}`;
      continue;
    }
    // Header row written without a leading pipe (`a | b` over `--- | ---`)
    if (trimmed.includes("|")) {
      const end = takeTable(li);
      if (end !== null) {
        li = end;
        continue;
      }
    }
    flushQ();
    flushList();
    pBuf.push(trimmed);
  }
  flushAll();
}

export function blocks(text: string): Block[] {
  const out: Block[] = [];
  // First split fenced code blocks.
  const fenceParts = text.split(/^```[^\n]*\n?/m);
  fenceParts.forEach((part, i) => {
    if (i % 2 === 1) {
      const code = part.replace(/\n$/, "");
      if (code) out.push({ kind: "code", text: code });
      return;
    }
    // Next split standalone display math blocks ($$ ... $$ on their own lines, allowing indentation inside lists).
    const mathParts = part.split(/(?:^|\n)[ \t]*\$\$\n?([\s\S]*?)\n?[ \t]*\$\$(?=[ \t]*(?:\n|$))/);
    mathParts.forEach((seg, j) => {
      if (j % 2 === 1) {
        const tex = seg.trim();
        if (tex) out.push({ kind: "math", tex });
        return;
      }
      parseTextSegment(seg, out);
    });
  });
  return out;
}

const BOLD_PAT = String.raw`\*\*(?:${INLINE_MATH_PAT}|${INLINE_CODE_PAT}|[^*\n])+?\*\*`;
const EMPH_STAR_PAT = String.raw`(?<![\w*])\*(?:${INLINE_MATH_PAT}|${INLINE_CODE_PAT}|[^*\s\n])(?:${INLINE_MATH_PAT}|${INLINE_CODE_PAT}|[^*\n])*?\*(?![\w*])`;
const EMPH_UNDER_PAT = String.raw`(?<![\w_])_(?:${INLINE_MATH_PAT}|${INLINE_CODE_PAT}|[^_\s\n])(?:${INLINE_MATH_PAT}|${INLINE_CODE_PAT}|[^_\n])*?_(?![\w_])`;

export const INLINE = new RegExp(
  `(${INLINE_CODE_PAT}|\\$\\$[^$\\n]+?\\$\\$|\\\\\\$|${INLINE_MATH_PAT}|${BOLD_PAT}|${EMPH_STAR_PAT}|${EMPH_UNDER_PAT})`,
  "g",
);

const MATH_ONLY = /(\$\$[^$\n]+?\$\$|(?<!\\)\$(?=[^\s$])(?:\\\$|[^$\n])*?(?:\\\$|[^\s$\\])\$(?!\d))/g;

export const LEARNER_INLINE = new RegExp(
  `(${INLINE_CODE_PAT}|\\$\\$[^$\\n]+?\\$\\$|\\\\\\$|${INLINE_MATH_PAT})`,
  "g",
);

/**
 * Renders only $...$ and $$...$$ math inside learner-written beats while leaving underscores
 * (like `x_1`, `1_i`) and asterisks (like `sigma**2`) completely untouched as literal text.
 */
export function mathOnly(text: string): JSX.Element[] {
  const out: JSX.Element[] = [];
  for (const [i, piece] of text.split(MATH_ONLY).entries()) {
    if (!piece) continue;
    if (i % 2 === 0) out.push(piece);
    else if (piece.startsWith("$$")) {
      const tex = piece.slice(2, -2).trim();
      out.push(<span class="myl-math app-math-display" data-tex={tex} innerHTML={mathHtml(tex, true)} />);
    } else {
      const tex = piece.slice(1, -1);
      out.push(<span class="myl-math" data-tex={tex} innerHTML={mathHtml(tex, false)} />);
    }
  }
  return out;
}

/**
 * Renders inline code spans (`...`) and math ($...$, $$...$$) inside learner prose cells
 * while keeping underscores and asterisks literal (so `x_1` or `a * b` never turn into italics).
 */
export function learnerInline(text: string): JSX.Element[] {
  const out: JSX.Element[] = [];
  for (const [i, piece] of text.split(LEARNER_INLINE).entries()) {
    if (!piece) continue;
    if (i % 2 === 0) out.push(piece);
    else if (piece === "\\$") out.push("$");
    else if (piece.startsWith("`")) {
      const code = piece.slice(1, -1);
      out.push(<code class={inlineCodeClass(code)}>{code}</code>);
    } else if (piece.startsWith("$$")) {
      const tex = piece.slice(2, -2).trim();
      out.push(<span class="myl-math app-math-display" data-tex={tex} innerHTML={mathHtml(tex, true)} />);
    } else {
      const tex = piece.slice(1, -1);
      out.push(<span class="myl-math" data-tex={tex} innerHTML={mathHtml(tex, false)} />);
    }
  }
  return out;
}

export function inlineCodeClass(code: string): string {
  if (code.length <= 3) return "app-code is-bare";
  if (code.length <= 24) return "app-code is-nowrap";
  return "app-code";
}

export function inline(text: string, depth = 0): JSX.Element[] {
  const out: JSX.Element[] = [];
  text.split("\n").forEach((line, li) => {
    if (li > 0) out.push(<br />);
    for (const [i, piece] of line.split(INLINE).entries()) {
      if (!piece) continue;
      if (i % 2 === 0) out.push(piece);
      else if (piece === "\\$") out.push("$");
      else if (piece.startsWith("`")) {
        const code = piece.slice(1, -1);
        out.push(<code class={inlineCodeClass(code)}>{code}</code>);
      } else if (piece.startsWith("$$")) {
        const tex = piece.slice(2, -2).trim();
        out.push(<MathBlock tex={tex} />);
      } else if (piece.startsWith("$")) {
        const tex = piece.slice(1, -1);
        out.push(<span class="myl-math" data-tex={tex} innerHTML={mathHtml(tex, false)} />);
      } else if (piece.startsWith("**")) {
        const inner = piece.slice(2, -2);
        out.push(<strong>{depth < 3 ? inline(inner, depth + 1) : inner}</strong>);
      } else {
        const inner = piece.slice(1, -1);
        out.push(<em>{depth < 3 ? inline(inner, depth + 1) : inner}</em>);
      }
    }
  });
  return out;
}

function CodeBlock(props: { text: string }) {
  let preEl: HTMLPreElement | undefined;
  const [overflowLeft, setOverflowLeft] = createSignal(false);
  const [overflowRight, setOverflowRight] = createSignal(false);

  const syncOverflow = () => {
    if (!preEl) return;
    const maxScroll = preEl.scrollWidth - preEl.clientWidth;
    if (maxScroll <= 2) {
      setOverflowLeft(false);
      setOverflowRight(false);
      return;
    }
    setOverflowLeft(preEl.scrollLeft > 2);
    setOverflowRight(preEl.scrollLeft < maxScroll - 2);
  };

  onSettled(() => {
    syncOverflow();
    if (!preEl || typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver(syncOverflow);
    ro.observe(preEl);
    return () => ro.disconnect();
  });

  return (
    <div
      class="myl-code"
      data-overflow-left={overflowLeft() ? "true" : undefined}
      data-overflow-right={overflowRight() ? "true" : undefined}
    >
      <pre ref={preEl} onScroll={syncOverflow}>
        {props.text}
      </pre>
    </div>
  );
}

const MIN_MATH_FIT = 0.82;

function MathBlock(props: { tex: string }) {
  let el: HTMLDivElement | undefined;
  let lastW = -1;
  const [overflowLeft, setOverflowLeft] = createSignal(false);
  const [overflowRight, setOverflowRight] = createSignal(false);

  const syncEdges = () => {
    if (!el) return;
    const maxScroll = el.scrollWidth - el.clientWidth;
    if (maxScroll <= 2) {
      setOverflowLeft(false);
      setOverflowRight(false);
      return;
    }
    setOverflowLeft(el.scrollLeft > 2);
    setOverflowRight(el.scrollLeft < maxScroll - 2);
  };

  const fit = () => {
    if (!el || el.clientWidth <= 0 || el.clientWidth === lastW) return;
    lastW = el.clientWidth;
    el.style.setProperty("--math-fit", "1");
    const scale = Math.max(MIN_MATH_FIT, Math.min(1, (el.clientWidth / Math.max(1, el.scrollWidth)) * 0.995));
    el.style.setProperty("--math-fit", scale.toFixed(3));
    syncEdges();
  };

  onSettled(() => {
    fit();
    let cancelled = false;
    if (typeof document !== "undefined" && document.fonts?.ready) {
      void document.fonts.ready.then(() => {
        if (cancelled) return;
        lastW = -1;
        fit();
      });
    }
    if (!el || typeof ResizeObserver === "undefined") {
      return () => {
        cancelled = true;
      };
    }
    const ro = new ResizeObserver(fit);
    ro.observe(el);
    return () => {
      cancelled = true;
      ro.disconnect();
    };
  });

  return (
    <div
      ref={el}
      class="myl-math app-math-display"
      data-tex={props.tex}
      data-overflow-left={overflowLeft() ? "true" : undefined}
      data-overflow-right={overflowRight() ? "true" : undefined}
      onScroll={syncEdges}
      innerHTML={mathHtml(props.tex, true)}
    />
  );
}

const LABEL_CELL_MAX = 28;

function TableBlock(props: { headers: string[]; align: TableAlign[]; rows: string[][] }) {
  let scrollEl: HTMLDivElement | undefined;
  let tableEl: HTMLTableElement | undefined;
  const [overflowLeft, setOverflowLeft] = createSignal(false);
  const [overflowRight, setOverflowRight] = createSignal(false);

  const syncOverflow = () => {
    if (!scrollEl) return;
    const maxScroll = scrollEl.scrollWidth - scrollEl.clientWidth;
    if (maxScroll <= 2) {
      setOverflowLeft(false);
      setOverflowRight(false);
      return;
    }
    setOverflowLeft(scrollEl.scrollLeft > 2);
    setOverflowRight(scrollEl.scrollLeft < maxScroll - 2);
  };

  onSettled(() => {
    syncOverflow();
    let cancelled = false;
    if (typeof document !== "undefined" && document.fonts?.ready) {
      void document.fonts.ready.then(() => {
        if (!cancelled) syncOverflow();
      });
    }
    if (!scrollEl || typeof ResizeObserver === "undefined") {
      return () => {
        cancelled = true;
      };
    }
    // The scroller tracks the column width, the table tracks its own content (late KaTeX fonts).
    const ro = new ResizeObserver(syncOverflow);
    ro.observe(scrollEl);
    if (tableEl) ro.observe(tableEl);
    return () => {
      cancelled = true;
      ro.disconnect();
    };
  });

  const scrollable = () => overflowLeft() || overflowRight();
  const hasHead = () => props.headers.some((h) => h !== "");
  // A first column of short row labels ("Shape of $M$", "Values") is kept on one line.
  const labelCol = () =>
    props.headers.length > 1 && props.rows.length > 0 && props.rows.every((r) => (r[0] ?? "").length <= LABEL_CELL_MAX);

  return (
    <div
      class={{ "v2-msg-table": true, "has-label-col": labelCol() }}
      data-overflow-left={overflowLeft() ? "true" : undefined}
      data-overflow-right={overflowRight() ? "true" : undefined}
    >
      <div
        ref={scrollEl}
        class="v2-msg-table-scroll"
        tabindex={scrollable() ? 0 : undefined}
        onScroll={syncOverflow}
      >
        <table ref={tableEl} style={{ "--v2-table-cols": String(props.headers.length) }}>
          <Show when={hasHead()}>
            <thead>
              <tr>
                {props.headers.map((h, c) => (
                  <th scope="col" data-align={props.align[c] ?? undefined}>
                    {inline(h)}
                  </th>
                ))}
              </tr>
            </thead>
          </Show>
          <tbody>
            {props.rows.map((row) => (
              <tr>
                {row.map((cell, c) => (
                  <td data-align={props.align[c] ?? undefined}>{inline(cell)}</td>
                ))}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  );
}

function renderBlock(b: Block): JSX.Element {
  switch (b.kind) {
    case "code":
      return <CodeBlock text={b.text} />;
    case "table":
      return <TableBlock headers={b.headers} align={b.align} rows={b.rows} />;
    case "math":
      return <MathBlock tex={b.tex} />;
    case "h":
      return <h3 class="v2-msg-heading">{inline(b.text)}</h3>;
    case "quote":
      return <blockquote class="v2-msg-quote">{inline(b.text)}</blockquote>;
    case "ul":
      return (
        <ul class="v2-msg-list">
          {b.items.map((it) => (
            <li>{inline(it)}</li>
          ))}
        </ul>
      );
    case "ol":
      return (
        <ol class="v2-msg-list">
          {b.items.map((it) => (
            <li>{inline(it)}</li>
          ))}
        </ol>
      );
    case "hr":
      return <hr class="v2-msg-hr" />;
    default:
      return <p>{inline(b.text)}</p>;
  }
}

function CollapsibleHeadingSection(props: { heading: string; body: Block[] }) {
  const [collapsed, setCollapsed] = createSignal(false);
  return (
    <div class={{ "v2-msg-sec": true, "is-collapsed": collapsed() }}>
      <button
        type="button"
        class="v2-msg-sec-head"
        aria-expanded={collapsed() ? "false" : "true"}
        onClick={() => setCollapsed((v) => !v)}
      >
        <svg
          class="v2-msg-sec-chev"
          width="11"
          height="11"
          viewBox="0 0 12 12"
          fill="none"
          stroke="currentColor"
          stroke-width="1.6"
          stroke-linecap="round"
          stroke-linejoin="round"
          aria-hidden="true"
        >
          <path d="M4.5 2.75 7.75 6 4.5 9.25" />
        </svg>
        <span class="v2-msg-sec-title">{inline(props.heading)}</span>
      </button>
      <Show when={!collapsed()}>
        <div class="v2-msg-sec-body">
          <For each={props.body}>{(b) => renderBlock(b)}</For>
        </div>
      </Show>
    </div>
  );
}

export function Body(props: { text: string; collapsibleHeadings?: boolean }) {
  const parsed = () => blocks(props.text);
  const grouped = () => {
    const list = parsed();
    if (!props.collapsibleHeadings || !list.some((b) => b.kind === "h")) {
      return null;
    }
    const intro: Block[] = [];
    const sections: { heading: string; body: Block[] }[] = [];
    let current: { heading: string; body: Block[] } | null = null;
    for (const b of list) {
      if (b.kind === "h") {
        current = { heading: b.text, body: [] };
        sections.push(current);
      } else if (current) {
        current.body.push(b);
      } else {
        intro.push(b);
      }
    }
    return { intro, sections };
  };

  return (
    <Show
      when={grouped()}
      fallback={<For each={parsed()}>{(b) => renderBlock(b)}</For>}
    >
      {(g) => (
        <>
          <For each={g().intro}>{(b) => renderBlock(b)}</For>
          <For each={g().sections}>
            {(sec) =>
              sec.body.length > 0 ? (
                <CollapsibleHeadingSection heading={sec.heading} body={sec.body} />
              ) : (
                <h3 class="v2-msg-heading">{inline(sec.heading)}</h3>
              )
            }
          </For>
        </>
      )}
    </Show>
  );
}
