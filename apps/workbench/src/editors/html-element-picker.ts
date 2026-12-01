import type { HtmlElementTarget, HtmlTextModel } from "./html-text-model";

export function installHtmlElementPicker(doc: Document, model: HtmlTextModel, select: (choices: HtmlElementTarget[], target?: HtmlElementTarget) => void) {
  doc.body.setAttribute("data-nautilo-html-picking", "");
  const choicesAt = (element: Element) => {
    const choices: HtmlElementTarget[] = [];
    for (let owner: Element | null = element; owner && owner !== doc.body; owner = owner.parentElement) {
      const offset = owner.getAttribute("data-nautilo-html-source");
      const target = offset === null ? undefined : model.elements.get(Number(offset));
      if (target) choices.push(target);
    }
    return choices;
  };
  const pick = (event: Event) => {
    const target = event.target as Element | null;
    if (!target?.closest) return;
    event.preventDefault();
    const choices = choicesAt(target);
    // A figure owns the plot and caption. Both are also available separately.
    const preferred = (choices[0]?.label === "Graphic" || choices[0]?.label === "Caption")
      ? choices.find(choice => choice.label === "Figure") : undefined;
    select(choices, preferred ?? choices[0]);
  };
  for (const node of doc.body.querySelectorAll("[data-nautilo-html-source]")) {
    if (model.elements.has(Number(node.getAttribute("data-nautilo-html-source")))) node.setAttribute("tabindex", "0");
  }
  doc.addEventListener("click", pick, true);
  doc.addEventListener("focusin", pick);
  return () => {
    doc.removeEventListener("click", pick, true);
    doc.removeEventListener("focusin", pick);
  };
}
