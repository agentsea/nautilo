import type { RefObject } from "react";

export function DocumentFindBar({ inputRef, label, query, current, total, onQuery, onMove, onClose }: {
  inputRef: RefObject<HTMLInputElement | null>;
  label: string;
  query: string;
  current: number;
  total: number | null;
  onQuery: (value: string) => void;
  onMove: (direction: 1 | -1) => void;
  onClose: () => void;
}) {
  return <div role="search" aria-label={label} className="flex flex-wrap items-center gap-3 border-b border-border px-3 py-2 text-xs"
    onKeyDown={event => { if (event.key === "Escape") { event.preventDefault(); event.stopPropagation(); onClose(); } }}>
    <input type="text" ref={inputRef} aria-label="Find in document" placeholder="Find in document" value={query}
      className="rounded border border-border bg-background px-2 py-1 text-foreground"
      onChange={event => onQuery(event.target.value)}
      onKeyDown={event => {
        if (event.key === "Enter") { event.preventDefault(); onMove(event.shiftKey ? -1 : 1); }
      }} />
    <span role="status">{query.trim() ? total === null ? "Searching…" : total ? `${current + 1} of ${total}` : "No matches" : ""}</span>
    <button type="button" disabled={!total} onClick={() => onMove(-1)}>Previous</button>
    <button type="button" disabled={!total} onClick={() => onMove(1)}>Next</button>
    <button type="button" onClick={onClose}>Close find</button>
  </div>;
}
