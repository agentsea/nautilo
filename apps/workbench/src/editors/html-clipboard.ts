import { parseFragment, type DefaultTreeAdapterMap } from "parse5";
import { normalizeHtmlLinkUrl } from "./html-text-formatting";

export type HtmlClipboardRun = { text: string; href: string | null; superscript: boolean };
const blocks = new Set(["p", "div", "li", "blockquote", "pre", "h1", "h2", "h3", "h4", "h5", "h6", "tr"]);
const omitted = new Set(["script", "style", "template", "noscript", "iframe", "object", "svg", "math", "title"]);

/** Read inert clipboard markup. Never import source nodes, attributes or styles. */
export function htmlClipboardRuns(html: string, plain: string, flatten: boolean): HtmlClipboardRun[] | null {
  const runs: HtmlClipboardRun[] = [];
  let paragraphBreak = false;
  function append(text: string, href: string | null, superscript: boolean) {
    if (paragraphBreak && runs.length && !/\s$/.test(runs.at(-1)!.text) && !/^\s/.test(text)) {
      runs.push({ text: "\n", href: null, superscript: false });
    }
    paragraphBreak = false;
    const previous = runs.at(-1);
    if (previous && previous.href === href && previous.superscript === superscript) previous.text += text;
    else runs.push({ text, href, superscript });
  }
  function visit(node: DefaultTreeAdapterMap["node"], href: string | null, superscript: boolean) {
    if (node.nodeName === "#text" && "value" in node) append(node.value, href, superscript);
    if (!("tagName" in node) || omitted.has(node.tagName)) return;
    const attr = (name: string) => node.attrs.find(a => a.name === name)?.value;
    if (attr("hidden") !== undefined || /(?:^|;)\s*display\s*:\s*none\b/i.test(attr("style") ?? "")) return;
    if (node.tagName === "br") return append("\n", null, false);
    if (node.tagName === "a") href = normalizeHtmlLinkUrl(attr("href") ?? "");
    if (node.tagName === "sup" || /(?:^|;)\s*vertical-align\s*:\s*super\b/i.test(attr("style") ?? "")) superscript = true;
    if (blocks.has(node.tagName)) paragraphBreak = true;
    for (const child of node.childNodes) visit(child, href, superscript);
    if (blocks.has(node.tagName)) paragraphBreak = true;
  }
  for (const node of parseFragment(html).childNodes) visit(node, null, false);
  if (!runs.some(run => run.href || run.superscript)) return null;

  // Browsers collapse spaces and add paragraph separators in text/plain. Keep
  // its exact text and only attach links when the visible characters agree.
  if (plain) {
    let cursor = 0;
    for (const run of runs) {
      const start = cursor;
      for (const char of run.text) {
        if (/\s/.test(char)) continue;
        while (cursor < plain.length && /\s/.test(plain[cursor])) cursor++;
        if (!plain.startsWith(char, cursor)) return null;
        cursor += char.length;
      }
      if (/\s$/.test(run.text)) while (cursor < plain.length && /\s/.test(plain[cursor])) cursor++;
      run.text = plain.slice(start, cursor);
    }
    if (plain.slice(cursor).trim()) return null;
    runs.at(-1)!.text += plain.slice(cursor);
  }
  if (flatten) for (const run of runs) run.text = run.text.replace(/\r\n?|\n/g, " ");
  return runs.filter(run => run.text);
}
