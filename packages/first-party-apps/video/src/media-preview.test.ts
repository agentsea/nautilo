import { expect, test } from "bun:test";
import type { NautiloVideoPreviewReady, NautiloVideoPreviewRequest } from "./bridge";
import type { MediaAsset } from "./edl";
import { retainPreview } from "./media-preview";

const asset = {
  id: "a", kind: "video", ref: "clip.mp4", lifecycle: "durable",
  source: { kind: "workspace-artifact", artifactId: "first", path: "clip.mp4" },
} satisfies MediaAsset;
const ready = (token: string): NautiloVideoPreviewReady => ({
  kind: "ready", revokeToken: token, mimeType: "video/mp4", sizeBytes: 10, url: "blob:preview",
});

function fixture() {
  const requests: NautiloVideoPreviewRequest[] = [];
  const closed: string[] = [];
  const host = {
    openPreview: async (request: NautiloVideoPreviewRequest) => ready(String(requests.push(request))),
    closePreview: (token: string) => { closed.push(token); },
  };
  return { host, requests, closed };
}

test("pending and ready consumers share a preview through a split and release it once", async () => {
  const { host, requests, closed } = fixture();
  const player = retainPreview(host, asset);
  const bin = retainPreview(host, { ...asset, label: "Renamed" });
  expect(bin.ready).toBe(player.ready);
  await player.ready;
  player.release();
  bin.release();
  const left = retainPreview(host, structuredClone(asset));
  const right = retainPreview(host, asset);
  expect(left.ready).toBe(player.ready);
  expect(requests).toEqual([{ mediaId: "a" }]);
  left.release();
  left.release();
  await Promise.resolve();
  expect(closed).toEqual([]);
  right.release();
  await Promise.resolve();
  await Promise.resolve();
  expect(closed).toEqual(["1"]);
});

test("only the last release cancels pending work and a late success is closed", async () => {
  let resolve!: (value: NautiloVideoPreviewReady) => void;
  let signal: AbortSignal | undefined;
  const { host, closed } = fixture();
  const delayed = {
    ...host,
    openPreview: (_request: NautiloVideoPreviewRequest, options?: { signal?: AbortSignal }) => {
      signal = options?.signal;
      return new Promise<NautiloVideoPreviewReady>((done) => { resolve = done; });
    },
  };
  const first = retainPreview(delayed, asset);
  const other = retainPreview(delayed, asset);
  first.release();
  await Promise.resolve();
  expect(signal?.aborted).toBe(false);
  other.release();
  await Promise.resolve();
  expect(signal?.aborted).toBe(true);
  resolve(ready("late"));
  await first.ready;
  expect(closed).toEqual(["late"]);
});

test("replacement sources, reference requests and separate hosts have independent leases", async () => {
  const { host, requests } = fixture();
  const other = fixture();
  const leases = [
    retainPreview(host, asset),
    retainPreview(host, { ...asset, source: { ...asset.source, artifactId: "second" } }),
    retainPreview(host, { id: asset.id, ref: asset.ref, kind: asset.kind }),
    retainPreview(host, { id: asset.id, name: "Reference", mediaKind: "video" }),
    retainPreview(other.host, asset),
  ];
  await Promise.all(leases.map((lease) => lease.ready));
  expect(requests).toEqual([{ mediaId: "a" }, { mediaId: "a" }, { ref: "clip.mp4" }, { referenceId: "a" }]);
  expect(other.requests).toEqual([{ mediaId: "a" }]);
  for (const lease of leases) lease.release();
});

test("retry replaces a failed decoder without revoking other readers or evicting the replacement", async () => {
  const { host, closed } = fixture();
  const old = retainPreview(host, asset);
  await old.ready;
  old.invalidate();
  const retry = retainPreview(host, asset);
  expect(await retry.ready).toEqual(ready("2"));
  expect(closed).toEqual([]);
  old.release();
  await Promise.resolve();
  await Promise.resolve();
  expect(closed).toEqual(["1"]);
  const next = retainPreview(host, asset);
  expect(next.ready).toBe(retry.ready);
  next.release();
  retry.release();
});
