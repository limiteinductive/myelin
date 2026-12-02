// Message text to elements: paragraphs, headings, lists, blockquotes, fenced code, multi-line
// display math ($$...$$), inline math ($...$), inline code, bold and italic. No raw HTML parsed.
import { createSignal, For, onSettled, Show } from "solid-js";
import type { JSX } from "@solidjs/web";
import { mathHtml } from "./math.js";

type Block =
  | { kind: "p"; text: string }
  | { kind: "code"; text: string }
  | { kind: "math"; tex: string }
  | { kind: "h"; text: string }
  | { kind: "quote"; text: string }
  | { kind: "ul"; items: string[] }
  | { kind: "ol"; items: string[] }
  | { kind: "hr" };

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

  for (const rawLine of lines) {
    const trimmed = rawLine.trim();
    if (!trimmed) {
      flushAll();
      continue;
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

const INLINE_CODE_PAT = "`[^`\\n]+`";
const INLINE_MATH_PAT = String.raw`(?<!\\)\$(?=[^\s$])(?:\\\$|[^$\n])*?(?:\\\$|[^\s$\\])\$(?!\d)`;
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

function renderBlock(b: Block): JSX.Element {
  switch (b.kind) {
    case "code":
      return <CodeBlock text={b.text} />;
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
