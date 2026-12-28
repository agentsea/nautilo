import type { NautiloAppBridge, NautiloVideoPreviewRequest } from "./bridge";
import type { MediaAsset } from "./edl";
import type { GenerationReference } from "./generation-brief";

type Source = MediaAsset | GenerationReference;
type Host = Pick<NonNullable<NautiloAppBridge["media"]>, "openPreview" | "closePreview">;
type Entry = {
  users: number;
  controller: AbortController;
  ready: ReturnType<Host["openPreview"]>;
};

const previews = new WeakMap<Host, Map<string, Entry>>();

// Autosave replaces parsed objects. Labels, clip boundaries and frame rates
// can change without changing the underlying source or how it is authorized.
export function previewIdentity(source: Source): string {
  return JSON.stringify("ref" in source
    ? ["asset", source.id, source.kind, source.ref, source.lifecycle, source.source]
    : ["reference", source.id, source.mediaKind, source.source]);
}

function previewRequest(source: Source): NautiloVideoPreviewRequest {
  if (!("ref" in source)) return { referenceId: source.id };
  return source.lifecycle === "durable" && source.source?.kind === "workspace-artifact"
    ? { mediaId: source.id } : { ref: source.ref };
}

/** One host lease per visible source, with independent playback elements. */
export function retainPreview(host: Host, source: Source) {
  const entries = previews.get(host) ?? new Map<string, Entry>();
  previews.set(host, entries);
  const key = previewIdentity(source);
  let entry = entries.get(key);
  if (!entry) {
    const controller = new AbortController();
    const ready = host.openPreview(previewRequest(source), { signal: controller.signal });
    entry = { users: 0, controller, ready };
    entries.set(key, entry);
  }
  const retained = entry;
  const invalidate = () => {
    // A failed preview may already have been replaced by a retry.
    if (entries.get(key) === retained) entries.delete(key);
  };
  if (retained.users === 0) {
    void retained.ready.then((result) => { if (result.kind !== "ready") invalidate(); }, invalidate);
  }
  retained.users += 1;
  let released = false;
  const release = () => {
    if (released) return;
    released = true;
    // React replaces both halves of a split in the same effect flush.
    // Let the new consumers attach before retiring the outgoing handle.
    queueMicrotask(() => {
      retained.users -= 1;
      if (retained.users !== 0) return;
      invalidate();
      retained.controller.abort();
      void retained.ready.then((result) => {
        if (result.kind === "ready") return host.closePreview(result.revokeToken);
      }).catch(() => undefined);
    });
  };
  return { ready: retained.ready, invalidate, release };
}
