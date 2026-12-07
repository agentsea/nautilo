import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { createDocumentFind, isDocumentFindKey, type FindCommand, type FindResult } from "@nautilo/workbench-components/document-find";
import { DocumentFindBar } from "../document-find-bar";

function isFindResult(data: unknown): data is FindResult {
  if (!data || typeof data !== "object" || !("query" in data) || typeof data.query !== "string") return false;
  if (!("total" in data) || typeof data.total !== "number" || !Number.isSafeInteger(data.total) || data.total < 0) return false;
  return "current" in data && typeof data.current === "number" && Number.isSafeInteger(data.current) &&
    data.current >= 0 && data.current < Math.max(1, data.total);
}

export function useReaderFind(kind: "html" | "markdown" | null, identity: string, frameId?: string) {
  const surface = useRef<HTMLElement>(null);
  const content = useRef<HTMLDivElement>(null);
  const button = useRef<HTMLButtonElement>(null);
  const input = useRef<HTMLInputElement>(null);
  const send = useRef<((command: FindCommand) => void) | null>(null);
  const [ready, setReady] = useState(false);
  const [query, setQuery] = useState<string | null>(null);
  const open = query !== null;
  const [result, setResult] = useState<FindResult | null>(null);

  const openFind = useCallback(() => {
    setQuery(current => current ?? "");
    input.current?.focus();
    input.current?.select();
  }, []);
  useLayoutEffect(() => { if (open) input.current?.focus(); }, [open]);

  useLayoutEffect(() => {
    setReady(false);
    setQuery(null);
    setResult(null);
    const root = content.current;
    if (!root || !kind) return;
    if (kind === "markdown") {
      const finder = createDocumentFind(root, setResult);
      send.current = command => finder.update(command);
      setReady(true);
      return () => { send.current = null; finder.dispose(); };
    }

    const frame = root.querySelector("iframe");
    if (!frame || !frameId) return;
    let port: MessagePort | undefined;
    function connect() {
      port?.close();
      send.current = null;
      setReady(false);
      setQuery(null);
      setResult(null);
      frame?.contentWindow?.postMessage("nautilo.reader.find.connect", "*");
    }
    function accept(event: MessageEvent<unknown>) {
      const reply = event.data;
      if (event.source !== frame?.contentWindow || event.origin !== "null" ||
          !reply || typeof reply !== "object" || !("type" in reply) || reply.type !== "nautilo.reader.find.ready" ||
          !("id" in reply) || reply.id !== frameId || !event.ports[0]) return;
      port?.close();
      port = event.ports[0];
      port.onmessage = ({ data }: MessageEvent<unknown>) => {
        if (data === "open") {
          if (document.activeElement === frame) openFind();
        } else if (isFindResult(data)) {
          setResult(data);
        }
      };
      send.current = command => port?.postMessage(command);
      setReady(true);
    }
    window.addEventListener("message", accept);
    frame.addEventListener("load", connect);
    connect();
    return () => {
      window.removeEventListener("message", accept);
      frame.removeEventListener("load", connect);
      port?.close();
      send.current = null;
    };
  }, [kind, identity, frameId, openFind]);

  useEffect(() => {
    if (!ready) return;
    function shortcut(event: KeyboardEvent) {
      if (event.defaultPrevented || !isDocumentFindKey(event)) return;
      const target = event.target;
      if (!(target instanceof Element)) return;
      const fromFileTree = target.closest("[data-reader-file-tree]") &&
        !target.closest('input, textarea, [contenteditable="true"]');
      if (target !== document.body && !surface.current?.contains(target) && !fromFileTree) return;
      event.preventDefault();
      openFind();
    }
    window.addEventListener("keydown", shortcut);
    return () => window.removeEventListener("keydown", shortcut);
  }, [openFind, ready]);

  const bar = open && ready ? <DocumentFindBar label="Find in document" inputRef={input} query={query}
    current={result?.current ?? 0} total={result?.query === query ? result.total : null}
    onQuery={value => { setQuery(value); send.current?.({ query: value }); }}
    onMove={direction => send.current?.({ direction })}
    onClose={() => {
      send.current?.({ query: "" });
      setQuery(null);
      button.current?.focus();
    }} /> : null;
  return { surface, content, button, open, openFind, ready, bar };
}
