import { useEffect, useRef, useState } from "react";

import { visibleMatches } from "@nautilo/workbench-components/document-find";
import { DocumentFindBar } from "../components/document-find-bar";

export function HtmlDocumentFind({ doc, onClose }: { doc: Document | null; onClose: () => void }) {
  const input = useRef<HTMLInputElement>(null);
  const [query, setQuery] = useState("");
  const [index, setIndex] = useState(0);
  const [matches, setMatches] = useState<Range[]>([]);
  useEffect(() => {
    if (!doc?.body || !query.trim()) { setMatches([]); return; }
    const update = () => setMatches(visibleMatches(doc.body, query));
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
  return <DocumentFindBar inputRef={input} label="Find in HTML document" query={query} current={current}
    total={matches.length} onQuery={value => { setIndex(0); setQuery(value); }} onMove={move} onClose={onClose} />;
}
