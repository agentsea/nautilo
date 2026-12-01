import { useEffect, useRef, useState } from "react";

function visibleMatches(doc: Document, query: string): Range[] {
  const view = doc.defaultView;
  if (!view || !doc.body || !query.trim()) return [];
  const expression = new RegExp(query.trim().split(/\s+/).map(word => word.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("\\s+"), "giu");
  const matches: Range[] = [];
  let nodes: { text: Text; start: number }[] = [];
  let content = "";
  const flush = () => {
    let index = 0;
    for (const match of content.matchAll(expression)) {
      const start = match.index;
      const end = start + match[0].length;
      while (nodes[index + 1]?.start <= start) index++;
      const first = nodes[index];
      while (nodes[index + 1]?.start < end) index++;
      const last = nodes[index];
      const range = doc.createRange();
      range.setStart(first.text, start - first.start);
      range.setEnd(last.text, end - last.start);
      matches.push(range);
    }
    nodes = []; content = "";
  };
  const walk = (node: Node) => {
    if (node.nodeType === Node.TEXT_NODE) {
      const text = node as Text;
      if (text.length) { nodes.push({ text, start: content.length }); content += text.data; }
      return;
    }
    if (node.nodeType !== Node.ELEMENT_NODE) return;
    const element = node as Element;
    if (["style", "script", "template", "title", "desc", "defs"].includes(element.localName)) return;
    const style = view.getComputedStyle(element);
    if (style.display === "none" || style.visibility === "hidden" || style.visibility === "collapse") return;
    const boundary = element.localName === "text" || element.localName === "br" ||
      !["inline", "contents"].includes(style.display);
    if (boundary) flush();
    element.childNodes.forEach(walk);
    if (boundary) flush();
  };
  walk(doc.body); flush();
  return matches;
}

export function HtmlDocumentFind({ doc, onClose }: { doc: Document | null; onClose: () => void }) {
  const input = useRef<HTMLInputElement>(null);
  const [query, setQuery] = useState("");
  const [index, setIndex] = useState(0);
  const [matches, setMatches] = useState<Range[]>([]);
  useEffect(() => {
    if (!doc?.body || !query.trim()) { setMatches([]); return; }
    const update = () => setMatches(visibleMatches(doc, query));
    update();
    // Lexical can replace text nodes when a region receives focus, even
    // when the saved HTML stays identical.
    const observer = new MutationObserver(update);
    observer.observe(doc, { childList: true, characterData: true, subtree: true });
    return () => observer.disconnect();
  }, [doc, query]);
  const current = Math.min(index, matches.length - 1);
  useEffect(() => { input.current?.focus(); }, []);
  useEffect(() => {
    const view = doc?.defaultView as (Window & typeof globalThis) | null;
    const range = matches[current];
    if (!view || !range) return;
    const highlights = view.CSS?.highlights;
    if (highlights && view.Highlight) highlights.set("nautilo-find", new view.Highlight(range));
    else {
      const selection = view.getSelection();
      selection?.removeAllRanges(); selection?.addRange(range);
    }
    const rect = range.getBoundingClientRect();
    const searching = input.current?.closest('[role="search"]')?.contains(document.activeElement);
    if (searching && (rect.top < 0 || rect.bottom > view.innerHeight || rect.left < 0 || rect.right > view.innerWidth)) {
      range.startContainer.parentElement?.scrollIntoView({ block: "center", inline: "nearest" });
      const target = range.getBoundingClientRect();
      if (target.top < 0 || target.bottom > view.innerHeight) view.scrollBy(0, target.top - view.innerHeight / 2);
    }
    return () => {
      if (highlights) highlights.delete("nautilo-find");
      else if (view.getSelection()?.rangeCount && view.getSelection()!.getRangeAt(0) === range) view.getSelection()?.removeAllRanges();
    };
  }, [doc, matches, current]);
  const move = (step: number) => { if (matches.length) setIndex((current + step + matches.length) % matches.length); };
  return <div role="search" aria-label="Find in HTML document" className="flex flex-wrap items-center gap-3 border-b border-border px-3 py-2 text-xs">
    <input ref={input} aria-label="Find in document" placeholder="Find in document" value={query}
      className="rounded border border-border bg-background px-2 py-1 text-foreground"
      onChange={event => { setIndex(0); setQuery(event.target.value); }}
      onKeyDown={event => {
        if (event.key === "Escape") { event.preventDefault(); event.stopPropagation(); onClose(); }
        if (event.key === "Enter") { event.preventDefault(); move(event.shiftKey ? -1 : 1); }
      }} />
    <span role="status">{query.trim() ? matches.length ? `${current + 1} of ${matches.length}` : "No matches" : ""}</span>
    <button type="button" disabled={!matches.length} onClick={() => move(-1)}>Previous</button>
    <button type="button" disabled={!matches.length} onClick={() => move(1)}>Next</button>
    <button type="button" onClick={onClose}>Close find</button>
  </div>;
}
