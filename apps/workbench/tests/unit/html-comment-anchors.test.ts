import { expect, test } from "bun:test";
import { locateQuote, replaceCommentQuote } from "../../src/editors/html-comment-anchors";

const anchor = { before: "the ", quote: "city", after: " in" };

test("comments survive preceding edits and reject removed or equally plausible targets", () => {
  expect(locateQuote(["One city in orbit", "At the city in orbit"], anchor)).toEqual({ index: 1, start: 7 });
  expect(locateQuote(["New section", "Above the city in orbit"], anchor)).toEqual({ index: 1, start: 10 });
  expect(locateQuote(["the city in orbit", "the city in space"], anchor)).toBeNull();
  expect(locateQuote(["the town in orbit", "some city elsewhere"], anchor)).toBeNull();
  expect(locateQuote(["the town in orbit"], anchor)).toBeNull();
  expect(locateQuote(["city", "city"], { quote: "city", before: "", after: "" })).toBeNull();
});

test("reviewed replacements stay plain text and preserve unrelated HTML", () => {
  const original = "<!--keep--><p>the <b>city</b> in orbit</p><style>p{color:red}</style>";
  expect(replaceCommentQuote(original, anchor, "<i>A&B</i>")).toBe(original.replace("city", "&lt;i&gt;A&amp;B&lt;/i&gt;"));
  expect(replaceCommentQuote(original + original, anchor, "town")).toBeNull();
  expect(replaceCommentQuote("<p>the c<i>ity</i> in orbit</p>", anchor, "town")).toBeNull();
  expect(replaceCommentQuote(original, anchor, "")).toBeNull();
});
