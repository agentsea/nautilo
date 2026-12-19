import { describe, expect, test } from "bun:test";
import { htmlClipboardRuns } from "../../src/editors/html-clipboard";
import { pasteHtmlRuns } from "../../src/editors/html-text-formatting";
import { buildHtmlTextModel } from "../../src/editors/html-text-model";

function paste(source: string, anchor: number, focus: number, html: string, plain = "") {
  const model = buildHtmlTextModel(source);
  const runs = htmlClipboardRuns(html, plain, true);
  if (!runs) throw new Error("Missing clipboard links");
  return pasteHtmlRuns(model, model.regions[0], anchor, focus, runs);
}

describe("HTML editor clipboard links", () => {
  const citation = '<sup><a href="#note">[1]</a></sup>';

  test("imports both citation orders, ordinary links, and styled superscripts without foreign markup", () => {
    const html = '<p>See <a class="source" href="https://example.org/?x=1&amp;y=2"><b>this</b> study</a>' +
      '<a href="#note"><sup>[1]</sup></a></p><p>More<span style="vertical-align: super"><a href="../notes">[2]</a></span></p>';
    const result = paste('<!--keep--><p></p>', 0, 0, html, 'See this study[1]\nMore[2]');
    expect(result.source).toBe('<!--keep--><p>See <a href="https://example.org/?x=1&amp;y=2">this study</a>' +
      citation + ' More<sup><a href="../notes">[2]</a></sup></p>');
    expect(result.focus).toBe('See this study[1] More[2]'.length);
  });

  test("keeps adjacent citations separate and replaces a backwards selection across formatting", () => {
    const html = 'A &amp; B' + citation;
    expect(paste('<p>Before' + citation + ' after</p>', 9, 9, html).source)
      .toBe('<p>Before' + citation + 'A &amp; B' + citation + ' after</p>');
    expect(paste('<p>X<b>old</b> text</p>', 5, 1, html).source)
      .toBe('<p>XA &amp; B' + citation + '<b></b>text</p>');
  });

  test("splits a destination link without copying the target ID or nesting anchors", () => {
    const result = paste('<p><a id="origin" href="old">abcd</a></p>', 1, 3, citation);
    expect(result.source).toBe('<p><a id="origin" href="old">a</a>' + citation + '<a  href="old">d</a></p>');
    expect(buildHtmlTextModel(result.source).regions[0].runs.map(run => run.href)).toEqual(["old", "#note", "old"]);
  });

  test("drops active content and unsafe URLs, escapes visible text, and keeps safe siblings", () => {
    const html = '<script>ignored</script><img src="bad"><a href="javascript:alert(1)">Unsafe</a>' +
      '<a href="https://example.org/?q=&quot;quoted&quot;" onclick="bad()" id="x">&lt;ok&gt;</a>';
    expect(paste('<p>Start </p>', 6, 6, html).source)
      .toBe('<p>Start Unsafe<a href="https://example.org/?q=&quot;quoted&quot;">&lt;ok&gt;</a></p>');
    expect(htmlClipboardRuns('<a href="data:text/html,test">Unsafe</a>', 'Unsafe', true)).toBeNull();
  });

  test("preserves plain-text spacing and declines unrelated clipboard HTML", () => {
    expect(htmlClipboardRuns('<p>See <a href="#note">source</a></p>', "See\n  source", false))
      .toEqual([{ text: "See\n  ", href: null, superscript: false }, { text: "source", href: "#note", superscript: false }]);
    expect(htmlClipboardRuns(citation, "unrelated", true)).toBeNull();
    expect(htmlClipboardRuns("<b>plain</b>", "plain", true)).toBeNull();
  });
});
