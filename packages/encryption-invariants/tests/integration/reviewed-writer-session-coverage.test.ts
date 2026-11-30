import { describe, expect, test } from "bun:test";

import { parseCapturedWriterSelection } from "@nautilo/types";
import { DTO_BASELINE_DECLARATIONS } from "../../baseline/dto-declarations";
import { BASELINE_REGISTRY } from "../../baseline/existing-debt";
import { REVIEWED_WRITER_SESSION_COVERAGE } from "../../baseline/reviewed-writer-session-coverage";
import {
  TRUSTED_WRITER_SESSION_LOCATOR,
  WRITER_LINK_LOCATOR,
} from "../../baseline/reviewed-writer-session-dto";
import { validateCoverageEntry } from "../../src/model";

describe("Writer navigation and trusted live session inventory", () => {
  test("binds the new wire DTOs to exact, separate coverage entries", () => {
    expect(REVIEWED_WRITER_SESSION_COVERAGE.map(({ locator, classification }) =>
      [locator, classification])).toEqual([
      [WRITER_LINK_LOCATOR, "device_local"],
      [TRUSTED_WRITER_SESSION_LOCATOR, "operator_secret"],
      [`${TRUSTED_WRITER_SESSION_LOCATOR}#writerSelection`, "bounded_metadata"],
    ]);
    for (const entry of REVIEWED_WRITER_SESSION_COVERAGE) {
      expect(validateCoverageEntry(entry)).toEqual({ ok: true });
      expect(BASELINE_REGISTRY.entries).toContainEqual(entry);
    }
    expect(DTO_BASELINE_DECLARATIONS.find(({ locator }) =>
      locator === TRUSTED_WRITER_SESSION_LOCATOR)?.arbitraryPayloads).toEqual([
      { path: "writerSelection", schema: "CapturedWriterSelection" },
    ]);
  });

  test("projects editor coordinates without copying document text", () => {
    const anchor = { blockId: "start", offset: 1 };
    const focus = { blockId: "end", offset: 4 };
    expect(parseCapturedWriterSelection({
      anchor: { ...anchor, text: "selected contents" },
      focus,
      metadata: { name: "not a coordinate" },
    })).toEqual({ anchor, focus });
    expect(parseCapturedWriterSelection({ anchor, focus: { ...focus, offset: -1 } }))
      .toBeNull();
  });
});
