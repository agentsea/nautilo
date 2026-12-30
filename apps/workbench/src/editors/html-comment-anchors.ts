import type { HtmlCommentAnchor } from "@nautilo/types";
import { applyHtmlTextEdits, buildHtmlTextModel } from "./html-text-model";

const selector = "[data-nautilo-html-region]";

/** Region IDs are source offsets. Only the text and its surrounding words survive a reparse. */
export function locateQuote(regions: readonly string[], anchor: HtmlCommentAnchor) {
  const { quote, before, after } = anchor;
  if (!quote.trim()) return null;
  let best = 0;
  let match: { index: number; start: number } | null = null;
  for (const [index, text] of regions.entries()) {
    for (let start = text.indexOf(quote); start >= 0; start = text.indexOf(quote, start + 1)) {
      const end = start + quote.length;
      const left = before ? text.startsWith(before, start - before.length) && start >= before.length : start === 0;
      const right = after ? text.startsWith(after, end) : end === text.length;
      const score = Number(left) + Number(right);
      if (score > best) {
        best = score;
        match = { index, start };
      } else if (score === best) match = null;
    }
  }
  return match;
}

export function captureComment(doc: Document): HtmlCommentAnchor | null {
  const selection = doc.getSelection();
  if (!selection?.rangeCount || selection.isCollapsed) return null;
  const range = selection.getRangeAt(0);
  const node = range.startContainer;
  const root = (node.nodeType === 1 ? node as Element : node.parentElement)?.closest(selector);
  if (!root?.contains(range.endContainer)) return null;
  const quote = range.toString();
  if (!quote.trim() || range.cloneContents().querySelector("br")) return null;
  const prefix = doc.createRange();
  prefix.selectNodeContents(root);
  prefix.setEnd(node, range.startOffset);
  const left = prefix.toString();
  const right = (root.textContent ?? "").slice(left.length + quote.length);
  // Keep just adjacent words, never an entire unselected paragraph.
  const anchor = { quote, before: left.match(/\S+\s*$/u)?.[0] ?? left, after: right.match(/^\s*\S+/u)?.[0] ?? right };
  const regions = Array.from(doc.querySelectorAll(selector));
  const hit = locateQuote(regions.map(el => el.textContent ?? ""), anchor);
  return hit && hit.start === left.length && regions[hit.index] === root ? anchor : null;
}

export function rangeResolver(doc: Document) {
  const roots = Array.from(doc.querySelectorAll(selector));
  const texts = roots.map(root => root.textContent ?? "");
  return (anchor: HtmlCommentAnchor) => {
    const hit = locateQuote(texts, anchor);
    if (!hit) return null;
    const cursor = doc.createTreeWalker(roots[hit.index], NodeFilter.SHOW_TEXT);
    const range = doc.createRange();
    const end = hit.start + anchor.quote.length;
    let pos = 0;
    for (let node = cursor.nextNode(); node; node = cursor.nextNode()) {
      const next = pos + (node.textContent ?? "").length;
      if (pos <= hit.start && hit.start < next) range.setStart(node, hit.start - pos);
      if (end <= next) {
        range.setEnd(node, end - pos);
        return range.toString() === anchor.quote && !range.cloneContents().querySelector("br") ? range : null;
      }
      pos = next;
    }
    return null;
  };
}

/** No HTML from a model is ever parsed. Preserve unrelated text and all original tag bytes. */
export function replaceCommentQuote(source: string, anchor: HtmlCommentAnchor, replacement: string) {
  const model = buildHtmlTextModel(source);
  const hit = locateQuote(model.regions.map(region => region.text), anchor);
  if (!hit || !replacement.trim()) return null;
  const end = hit.start + anchor.quote.length;
  let pos = 0;
  for (const run of model.regions[hit.index].runs) {
    if (hit.start >= pos && end <= pos + run.text.length) {
      const text = run.text.slice(0, hit.start - pos) + replacement + run.text.slice(end - pos);
      const result = applyHtmlTextEdits(model, source, [{ runId: run.id, text }]);
      return result.ok ? result.source : null;
    }
    pos += run.text.length;
  }
  return null;
}
