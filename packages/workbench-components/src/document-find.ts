export function visibleMatches(root: Element, query: string): Range[] {
  const doc = root.ownerDocument;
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
      while ((nodes[index + 1]?.start ?? Infinity) <= start) index++;
      const first = nodes[index]!;
      while ((nodes[index + 1]?.start ?? Infinity) < end) index++;
      const last = nodes[index]!;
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
    if (element.localName === "details" && !element.hasAttribute("open")) {
      const summary = element.querySelector(":scope > summary");
      if (summary) walk(summary);
    } else {
      element.childNodes.forEach(walk);
    }
    if (boundary) flush();
  };
  walk(root); flush();
  return matches;
}

export type FindCommand = { query: string } | { direction: 1 | -1 };
export type FindResult = { query: string; current: number; total: number };

export function isDocumentFindKey(event: KeyboardEvent): boolean {
  return (event.metaKey || event.ctrlKey) && !event.altKey && !event.shiftKey && event.key.toLowerCase() === "f";
}

export function createDocumentFind(root: HTMLElement, report: (result: FindResult) => void) {
  const doc = root.ownerDocument;
  const view = doc.defaultView!;
  let query = "";
  let ranges: Range[] = [];
  let current = 0;
  let selected: Range | undefined;
  const observer = new MutationObserver(refresh);

  function clear() {
    if (!selected) return;
    view.CSS?.highlights?.delete("nautilo-reader-find");
    const selection = view.getSelection();
    if (selection?.rangeCount && selection.getRangeAt(0) === selected) selection.removeAllRanges();
    selected = undefined;
  }
  function show() {
    clear();
    selected = ranges[current];
    if (selected) {
      if (view.CSS?.highlights && view.Highlight) {
        view.CSS.highlights.set("nautilo-reader-find", new view.Highlight(selected));
      } else {
        const selection = view.getSelection();
        selection?.removeAllRanges();
        selection?.addRange(selected);
      }
      // Scroll the actual line into view, even inside a long paragraph or a nested scroll pane.
      const rect = selected.getBoundingClientRect();
      const element = selected.startContainer.parentElement;
      element?.scrollIntoView({ block: "nearest", inline: "nearest" });
      if (element && rect.height) {
        for (let scroller: HTMLElement | null = element; scroller; scroller = scroller.parentElement) {
          if (scroller.scrollHeight <= scroller.clientHeight) continue;
          const page = scroller === doc.scrollingElement;
          if (!page && !["auto", "scroll", "overlay"].includes(view.getComputedStyle(scroller).overflowY)) continue;
          const top = page ? 0 : scroller.getBoundingClientRect().top + scroller.clientTop;
          const line = selected.getBoundingClientRect();
          if (line.top < top || line.bottom > top + scroller.clientHeight) {
            scroller.scrollTop += line.top - top - (scroller.clientHeight - line.height) / 2;
          }
        }
      }
    }
    report({ query, current, total: ranges.length });
  }
  function refresh() {
    ranges = visibleMatches(root, query);
    current = Math.max(0, Math.min(current, ranges.length - 1));
    show();
  }
  return {
    update(command: FindCommand) {
      if ("query" in command) {
        observer.disconnect();
        query = command.query;
        current = 0;
        if (query.trim()) observer.observe(root, {
          subtree: true, childList: true, characterData: true,
          attributeFilter: ["class", "style", "hidden", "open"],
        });
        refresh();
      } else if (ranges.length) {
        current = (current + command.direction + ranges.length) % ranges.length;
        show();
      }
    },
    dispose() { observer.disconnect(); clear(); },
  };
}
