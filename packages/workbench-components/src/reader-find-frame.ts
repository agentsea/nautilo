import { createDocumentFind, isDocumentFindKey } from "./document-find.js";

/** The reply port belongs to this srcdoc. It cannot follow the frame across a navigation. */
export function installReaderFindFrame() {
  const id = document.querySelector<HTMLMetaElement>('meta[name="nautilo-reader-find"]')?.content;
  if (!id || window === window.parent) return;
  let port: MessagePort | undefined;
  const finder = createDocumentFind(document.body, result => port?.postMessage(result));
  window.addEventListener("message", event => {
    if (event.source !== window.parent || event.data !== "nautilo.reader.find.connect") return;
    port?.close();
    const channel = new MessageChannel();
    port = channel.port1;
    port.onmessage = ({ data }: MessageEvent<unknown>) => {
      if (!data || typeof data !== "object") return;
      if ("query" in data && typeof data.query === "string") finder.update({ query: data.query });
      else if ("direction" in data && (data.direction === 1 || data.direction === -1)) finder.update({ direction: data.direction });
    };
    window.parent.postMessage({ type: "nautilo.reader.find.ready", id }, "*", [channel.port2]);
  });
  document.addEventListener("keydown", event => {
    if (!port || !isDocumentFindKey(event)) return;
    event.preventDefault();
    event.stopPropagation();
    port.postMessage("open");
  }, true);
  window.addEventListener("pagehide", () => { finder.dispose(); port?.close(); });
}
