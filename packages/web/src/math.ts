import katex from "katex";

const cache = new Map<string, string>();

/** KaTeX's HTML for a formula. Bad TeX renders as the source in KaTeX's error colour; it never throws. */
export function mathHtml(tex: string, display: boolean): string {
  const key = `${display ? "D" : "I"}${tex}`;
  let html = cache.get(key);
  if (html === undefined) {
    html = katex.renderToString(tex, { displayMode: display, throwOnError: false, output: "htmlAndMathml", trust: false, strict: "ignore" });
    if (cache.size > 500) cache.clear();
    cache.set(key, html);
  }
  return html;
}
