import { expect, test } from "bun:test";
import { Realm, markdownProcessingError$, rootEditor$, tablePlugin, type RealmPlugin } from "@mdxeditor/editor";
import { markdownComparisons } from "../../src/editors/markdown-comparisons";

// Mount the same core plugin as MDXEditor without the browser toolbar. Its
// runtime export is available to tests but omitted from the React declarations.
const { corePlugin }: {
  corePlugin: (options: { initialMarkdown: string; onChange: () => void }) => RealmPlugin;
} = await import(import.meta.resolve("@mdxeditor/editor"));

test("rich-text imports numeric comparisons alongside a table, inline HTML and code", async () => {
  const source = "<1%\n\nValues <=2 and <u>underlined</u>.\n\n| Range |\n| --- |\n| <10 |\n\n`<123>`";
  const realm = new Realm();
  const plugins = [corePlugin({ initialMarkdown: source, onChange: () => {} }), tablePlugin(), markdownComparisons];
  for (const plugin of plugins) plugin.init?.(realm);
  for (const plugin of plugins) plugin.postInit?.(realm);
  await Promise.resolve();

  expect(realm.getValue(markdownProcessingError$)).toBeNull();
  expect(realm.getValue(rootEditor$)?.getEditorState().toJSON().root.children).toMatchObject([
    { children: [{ text: "<1%" }] },
    { children: [{ text: "Values <=2 and " }, { text: "underlined", format: 8 }, { text: "." }] },
    { type: "table", mdastNode: { children: [
      { type: "tableRow" },
      { children: [{ children: [{ type: "text", value: "<10" }] }] },
    ] } },
    { children: [{ text: "<123>", format: 16 }] },
  ]);
});
