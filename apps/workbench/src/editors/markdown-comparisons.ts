import * as editor from "@mdxeditor/editor";
import type { Construct } from "micromark-util-types";

// Probe without consuming input. CommonMark treats "<1" and "<=" as text,
// including at the beginning of a paragraph or table cell.
const comparisonPrefix: Construct = {
  partial: true,
  tokenize(effects, ok, nok) {
    return (lessThan) => {
      effects.enter("data");
      effects.consume(lessThan);
      effects.exit("data");
      return (next) => next !== null && /[0-9=]/.test(String.fromCharCode(next))
        ? ok(next)
        : nok(next);
    };
  },
};

function allowComparison(tag: Construct): Construct {
  return {
    ...tag,
    tokenize(effects, ok, nok) {
      return effects.check(comparisonPrefix, nok, tag.tokenize.call(this, effects, ok, nok));
    },
  };
}

// Keep MDXEditor's HTML visitors and formatting. Only its JSX tokenizers
// need to yield numeric comparisons to Markdown's normal text handling.
export const markdownComparisons: editor.RealmPlugin = {
  init(realm) {
    const { syntaxExtensions$ } = editor;
    const lessThan = "<".charCodeAt(0);
    realm.pub(syntaxExtensions$, realm.getValue(syntaxExtensions$).map(extension => {
      const flow = extension.flow?.[lessThan];
      const text = extension.text?.[lessThan];
      if (!flow || Array.isArray(flow) || flow.name !== "mdxJsxFlowTag" ||
          !text || Array.isArray(text) || text.name !== "mdxJsxTextTag") return extension;
      return {
        ...extension,
        flow: { ...extension.flow, [lessThan]: allowComparison(flow) },
        text: { ...extension.text, [lessThan]: allowComparison(text) },
      };
    }));
  },
};
