import { afterEach, describe, expect, it } from "vitest";
import { createDocumentFind, type FindResult } from "../src/document-find.js";

afterEach(() => document.body.replaceChildren());

describe("rendered document Find", () => {
  it("counts phrases across inline formatting only in this reader and wraps in both directions", () => {
    document.body.innerHTML = '<header>tide report</header><article><p><b style="display:inline">Tide</b> report</p><p style="display:none">tide report</p><details><summary>Notes</summary>tide report</details><p>Tide report</p></article>';
    const root = document.querySelector("article")!;
    const results: FindResult[] = [];
    const finder = createDocumentFind(root, result => results.push(result));
    try {
      finder.update({ query: "tide report" });
      finder.update({ direction: -1 });
      finder.update({ direction: 1 });
      expect(results.map(({ current, total }) => [current, total])).toEqual([[0, 2], [1, 2], [0, 2]]);
      finder.update({ query: "reportTide" });
      expect(results.at(-1)?.total).toBe(0);
      finder.update({ query: ".*" });
      expect(results.at(-1)?.total).toBe(0);
    } finally {
      finder.dispose();
    }
  });

  it("refreshes matches after rendering changes and stops watching on close", async () => {
    const results: FindResult[] = [];
    const finder = createDocumentFind(document.body, result => results.push(result));
    try {
      finder.update({ query: "current" });
      document.body.append("Current");
      await new Promise(resolve => setTimeout(resolve, 0));
      expect(results.at(-1)?.total).toBe(1);
      finder.update({ query: "" });
      const count = results.length;
      document.body.append("current");
      await new Promise(resolve => setTimeout(resolve, 0));
      expect(results).toHaveLength(count);
      expect(results.at(-1)?.total).toBe(0);
    } finally {
      finder.dispose();
    }
  });
});
