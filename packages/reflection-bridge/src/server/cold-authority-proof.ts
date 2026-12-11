import { invocationAudienceIsEligible, type EffectiveAudienceAlternative } from "@nautilo/reflection/authority";
import type { DurableRecordEnvelope, DurableSleepClaim, SuccessorEdge } from "@nautilo/reflection/durable";

import type { CurrentAuthorityProjection, MaterializedAccessAudience } from "./authority-contracts";

// A checkpointed parent may need to wait behind other eligible work before a
// different worker can resume its lease. Only actual proof progress renews it.
export const SHARED_PROOF_QUEUE_GRACE_SECONDS = 180;

export type ColdSource = Pick<DurableRecordEnvelope["semantic"]["sourceDependencies"][number],
  "sourceKind" | "logicalSourceRef" | "terminalAuthorityLeafHandle" | "observedRevision" | "observedContentFingerprint">
  & { readonly originRoomId?: string };

type RecordExposure = Extract<NonNullable<DurableRecordEnvelope["semantic"]["modelExposureDependencies"]>[number], {kind: "record"}>;

export interface ColdRollupInputs {
  sources: readonly ColdSource[];
  exposures: readonly RecordExposure[];
}

/** The selected envelope is opened once. Only these authority coordinates survive the visit. */
export interface ColdProofObservation {
  recordRef: string;
  stamp: string;
  immutableStamp: string;
  rooms: readonly { handle: string; stamp: string }[];
  generation: number;
  lifecycle: DurableRecordEnvelope["lifecycle"];
  sources: readonly ColdSource[];
  children: readonly string[];
  exposures: readonly RecordExposure[];
  direct: readonly string[];
  declared: readonly string[];
  invocation: EffectiveAudienceAlternative;
  successor: SuccessorEdge | null;
  historical: {
    state: CurrentAuthorityProjection["processingState"];
    handles: readonly string[];
    alternatives: readonly EffectiveAudienceAlternative[];
  } | null;
}

// These routing coordinates are part of the immutable record stamp. Changes
// to historical authority projections never modify them during a refresh.
type ColdEdge = Pick<ColdProofObservation, "recordRef" | "lifecycle" | "generation" | "declared" | "successor">;
const edgeKey = (ref: string) => JSON.stringify(["edge-v1", ref]);

export type ColdCellKind = "state" | "frame" | "visit" | "observation" | "path" | "coordinate" | "leaf" | "source" | "chunk" | "readset";
export interface ColdProofCells {
  /** Read previously sealed cells into this transaction’s cache without observing new records. */
  prefetch?(coordinates: readonly (readonly [ColdCellKind, string])[]): Promise<void>;
  get<T>(kind: ColdCellKind, key: string): Promise<T | null>;
  set(kind: ColdCellKind, key: string, value: unknown): Promise<void>;
  /** All observations, including historical eligibility and leaf access, must still match. */
  install(input: { recordRef: string; handles: readonly string[]; observations: number; leaves: number; sources: number; audience: EffectiveAudienceAlternative; access: MaterializedAccessAudience }): Promise<"installed" | "busy" | "changed" | "unavailable">;
  accessVisible(access: MaterializedAccessAudience): Promise<boolean>;
  observe(recordRef: string): Promise<ColdProofObservation | null>;
  source(coordinate: ColdSource): Promise<string | { stamp: string; inputs: ColdRollupInputs } | null>;
  leaf(handle: string): Promise<{ handle: string; stamp: string; audience: EffectiveAudienceAlternative } | null>;
}
export interface ColdProofStore {
  run(
    claim: DurableSleepClaim,
    visit: (cells: ColdProofCells) => Promise<ColdProofResult>,
    /** Only replayable traversal may checkpoint before its serializable publication. */
    options?: Readonly<{ replayableTraversal: true }>,
  ): Promise<ColdProofResult>;
  /**
   * Resume a proof for an exact canonical replacement under another live
   * Reflection claim. The owner is the durable fence; the target is sealed
   * into the proof domain and never acquires or mutates its own work lease.
   */
  runExactReplacement?(
    owner: DurableSleepClaim,
    target: Readonly<{ recordRef: string; processingGeneration: number }>,
    visit: (cells: ColdProofCells) => Promise<ColdProofResult>,
    /** The native traversal may be replayed on a fresh snapshot before its first publication. */
    options?: Readonly<{ replayableTraversal: true }>,
  ): Promise<ColdProofResult>;
}
export type ColdProofResult = "installed" | "progress" | "waiting" | "unavailable" | "changed";

export interface ColdProofServices {
  materialize(humans: readonly string[]): Promise<MaterializedAccessAudience | null>;
  repairSunset?(parent: ColdProofObservation, child: ColdProofObservation): Promise<void>;
}

interface Scope {
  root: string;
  depth: number;
  /** Retired structural nodes must have an exact exposure somewhere in this historical scope. */
  missingCoordinates: number;
  reusedExposureClosure?: boolean;
  verifyAllCoordinates?: boolean;
}
interface State {
  main: Scope;
  history: Scope | null;
  refresh: string | null;
  observations: number;
  leaves: number;
  sources: number;
}
interface Frame {
  ref: string;
  rollupKey?: string;
  index: number;
  handles: string[];
  following: string | null;
  sourceIndex: number;
  exposureOnly?: boolean;
  leafIndex: number;
  audience?: EffectiveAudienceAlternative;
  access?: MaterializedAccessAudience;
}
const key = (...parts: (string | number)[]) => JSON.stringify(parts);
// These keys share the proof's sealed claim/generation domain. They never
// authorize a second parent, lease or installation.
const exposureClosureKey = (ref: string) => key(1, "exposure-only", ref);
const visitKey = (scope: Scope, ref: string) =>
  scope.verifyAllCoordinates ? key(1, "all-coordinates", scope.root, ref) : key(scope.root, ref);
const frameKey = (scope: Scope) => key(scope.root, scope.depth);
const rollupVisit = (scope: Scope, owner: string, source: string) =>
  key("rollup", visitKey(scope, owner), source);
function same(a: readonly string[], b: readonly string[]): boolean {
  const right = [...b].sort();
  return a.length === b.length && [...a].sort().every((v, i) => v === right[i]);
}
function coordinateMatches(node: ColdEdge, exposure: RecordExposure): boolean {
  return same(node.declared, exposure.terminalAuthorityLeafHandles)
    && (node.lifecycle === "current" ? node.generation === exposure.observedProcessingGeneration
      : (node.lifecycle === "superseded" || node.lifecycle === "resolved")
        && node.generation === exposure.observedProcessingGeneration + 1);
}
function exactSuccessor(node: ColdEdge): boolean {
  return node.successor !== null && node.successor.predecessorRecordRef === node.recordRef
    && ((node.lifecycle === "superseded" && node.successor.relation === "supersedes")
      || (node.lifecycle === "resolved" && node.successor.relation === "resolves"));
}
function initialScope(root: string): Scope {
  return { root, depth: 0, missingCoordinates: 0 };
}
function initialFrame(ref: string): Frame {
  return { ref, index: -1, handles: [], following: null, sourceIndex: 0, leafIndex: 0 };
}

/**
 * A DFS frame is bounded by a single authenticated Record. Completed subgraphs
 * are memoized by scope and Record. A successor hop or dependency edge consumes
 * a step even on a cache hit. The final union uses only proved child closures.
 */
export async function advanceColdAuthorityProof(
  root: string,
  cells: ColdProofCells,
  services: ColdProofServices,
  maxSteps: number,
  signal?: AbortSignal,
): Promise<ColdProofResult> {
  let state = await cells.get<State>("state", "cursor");
  if (state === null) {
    state = { main: initialScope(root), history: null, refresh: null, observations: 0, leaves: 0, sources: 0 };
    await cells.set("frame", frameKey(state.main), initialFrame(root));
  }
  const save = async (result: "progress" | "waiting"): Promise<ColdProofResult> => {
    await cells.set("state", "cursor", state);
    return result;
  };
  const read = async (ref: string) => {
    const existing = await cells.get<ColdProofObservation>("observation", ref);
    if (existing !== null) return existing;
    const node = await cells.observe(ref);
    if (node === null || node.recordRef !== ref) return null;
    await cells.set("observation", ref, node);
    state.observations++;
    return node;
  };
  const readEdge = async (ref: string): Promise<ColdEdge | null> => {
    if (!cells.prefetch) return read(ref);
    const id = edgeKey(ref);
    const cached = await cells.get<ColdEdge>("state", id);
    if (cached) return cached;
    const node = await read(ref);
    if (!node) return null;
    // Dense journals revisit the same edge thousands of times. Avoid
    // decoding the target's full list of exposures just to check its identity.
    const {recordRef, lifecycle, generation, declared, successor} = node;
    const edge = {recordRef, lifecycle, generation, declared, successor};
    await cells.set("state", id, edge);
    return edge;
  };
  const readLeaf = async (handle: string) => {
    type Leaf = NonNullable<Awaited<ReturnType<ColdProofCells["leaf"]>>>;
    const existing = await cells.get<Leaf>("leaf", handle);
    if (existing) return existing;
    const leaf = await cells.leaf(handle);
    if (!leaf) return null;
    await cells.set("leaf", handle, leaf);
    state.leaves++;
    return leaf;
  };
  for (let remaining = maxSteps; remaining > 0; remaining--) {
    signal?.throwIfAborted();
    if (state.refresh !== null) {
      const ref = state.refresh;
      // Installing the retired Record's own complete projection legitimately
      // changes its access binding. It cannot change the payload or successor.
      const previous = await cells.get<ColdProofObservation>("observation", ref);
      const fresh = await cells.observe(ref);
      if (!fresh || !previous || fresh.historical?.state !== "current" || previous.immutableStamp !== fresh.immutableStamp) return "changed";
      await cells.set("observation", ref, fresh);
      state.refresh = null;
      continue;
    }
    const scope = state.history ?? state.main;
    const id = frameKey(scope);
    const frame = await cells.get<Frame>("frame", id);
    if (frame === null) return "unavailable";
    let node = await read(frame.ref);
    if (!node) return "unavailable";
    if (frame.rollupKey) {
      // The inputs inherit the referring Record's invocation and historical
      // scope. A rollup has no publication, successor or projection of its own.
      const inputs = await cells.get<ColdRollupInputs>("state", frame.rollupKey);
      if (!inputs) return "changed";
      node = { ...node, ...inputs, children: [] };
    }
    if (frame.index === -1) {
      if (state.history === null && node.lifecycle !== "current") return "unavailable";
      frame.handles = [...new Set(node.direct)];
      if (frame.handles.some(h => !node.declared.includes(h))) return "unavailable";
      frame.exposureOnly = state.history !== null && node.children.length === 0;
      await cells.set("visit", visitKey(scope, node.recordRef), "active");
      frame.index = 0;
      if (frame.exposureOnly && scope.depth === 0
        && await cells.get("visit", exposureClosureKey(node.recordRef)) === true) {
        // This Record was an exact nested exposure in a previous historical
        // scope. Its own projection still needs its audience and installation.
        frame.handles = [...node.declared];
        frame.index = node.exposures.length;
        frame.sourceIndex = node.sources.length;
      }
      await cells.set("frame", id, frame);
      continue;
    }
    if (frame.sourceIndex < node.sources.length) {
      const source = node.sources[frame.sourceIndex++]!;
      const rollup = source.sourceKind === "journal_rollup";
      // Pre-expansion checkpoints lack the scope needed to open a rollup.
      if (rollup && !source.originRoomId) return "changed";
      const sourceKey = JSON.stringify([source.sourceKind, source.logicalSourceRef, source.terminalAuthorityLeafHandle,
        source.observedRevision, source.observedContentFingerprint, ...(source.originRoomId ? [source.originRoomId] : [])]);
      if (!await cells.get("source", sourceKey)) {
        const observed = await cells.source(source);
        if (observed === null || rollup !== (typeof observed === "object")) return "unavailable";
        const stamp = typeof observed === "string" ? observed : observed.stamp;
        if (typeof observed === "object") await cells.set("state", sourceKey, observed.inputs);
        await cells.set("source", sourceKey, { source, stamp });
        state.sources++;
      }
      if (rollup) {
        const visit = rollupVisit(scope, frame.ref, sourceKey);
        const seen = await cells.get("visit", visit);
        if (seen === "active") return "unavailable";
        frame.exposureOnly = false;
        if (seen !== "complete") {
          await cells.set("visit", visit, "active");
          scope.depth++;
          await cells.set("frame", frameKey(scope), { ...initialFrame(frame.ref), index: 0, rollupKey: sourceKey });
        }
      }
      await cells.set("frame", id, frame);
      continue;
    }
    const accepted = (handles: readonly string[]) => {
      const combined = new Set([...frame.handles, ...handles]);
      if ([...combined].some(h => !node.declared.includes(h))) return false;
      frame.handles = [...combined];
      frame.index++;
      frame.following = null;
      frame.leafIndex = 0;
      return true;
    };
    const structural = frame.index < node.children.length;
    const exposure = structural ? undefined : node.exposures[frame.index - node.children.length];
    const target = frame.following ?? (structural ? node.children[frame.index] : exposure?.recordRef);
    if (target === undefined) {
      if (frame.rollupKey) {
        await cells.set("visit", rollupVisit(scope, frame.ref, frame.rollupKey), "complete");
        scope.depth--;
        continue;
      }
      if (scope.depth === 0 && frame.leafIndex < node.declared.length) {
        const leaf = await readLeaf(node.declared[frame.leafIndex++]!);
        if (!leaf) return "unavailable";
        const members = new Set(leaf.audience.humanRefs);
        frame.audience = frame.audience === undefined ? leaf.audience : {
          humanRefs: frame.audience.humanRefs.filter(ref => members.has(ref)),
          includesPublicBoundary: frame.audience.includesPublicBoundary && leaf.audience.includesPublicBoundary,
        };
        await cells.set("frame", id, frame);
        continue;
      }
      if (!same(frame.handles, node.declared)) return "unavailable";
      if (frame.exposureOnly) await cells.set("visit", exposureClosureKey(node.recordRef), true);
      await cells.set("visit", visitKey(scope, node.recordRef), "complete");
      if (scope.depth > 0) {
        scope.depth--;
        continue;
      }
      if (scope.missingCoordinates !== 0 && scope.reusedExposureClosure && !scope.verifyAllCoordinates) {
        // A structural edge elsewhere in this scope might take its exact
        // retired-generation witness from an edge inside a reused closure.
        // Revisit edges once with fresh visit keys. Keep the original coordinate
        // cells and count. Only an actual exact exposure can discharge a need.
        state.history = { ...initialScope(scope.root), missingCoordinates: scope.missingCoordinates, verifyAllCoordinates: true };
        await cells.set("frame", frameKey(state.history), initialFrame(scope.root));
        continue;
      }
      if (scope.missingCoordinates !== 0 || node.declared.length === 0) return "unavailable";
      if (scope.verifyAllCoordinates) await cells.set("visit", key(scope.root, node.recordRef), "complete");
      if (!frame.audience || frame.audience.humanRefs.length === 0) return "unavailable";
      if (state.history !== null && node.historical?.state === "current") {
        if (!same(node.declared, node.historical.handles)) return "unavailable";
        state.history = null;
        continue;
      }
      if (!frame.access) {
        const access = await services.materialize(frame.audience.humanRefs);
        if (!access) return save("waiting");
        frame.access = access;
        await cells.set("frame", id, frame);
        // A newly materialized exact-access Room must be visible to the
        // following serializable installation transaction.
        if (!await cells.accessVisible(frame.access)) return save("waiting");
      }
      const install = await cells.install({ recordRef: scope.root, handles: node.declared,
        observations: state.observations, leaves: state.leaves, sources: state.sources, audience: frame.audience, access: frame.access });
      if (install === "busy") return save("waiting");
      if (install !== "installed") return install;
      if (state.history === null) return "installed";
      state.history = null;
      state.refresh = scope.root;
      return save("progress");
    }
    const exposureIndex = frame.index - node.children.length;
    if (cells.prefetch && exposure && !frame.following && exposureIndex % 16 === 0
      && node.exposures.length - exposureIndex >= 8) {
      const keys: [ColdCellKind, string][] = [];
      for (const next of node.exposures.slice(exposureIndex, exposureIndex + 16)) {
        const ref = next.recordRef;
        keys.push(["state", edgeKey(ref)], ["visit", visitKey(scope, ref)]);
        if (state.history) keys.push(["coordinate", key(scope.root, ref)], ["visit", exposureClosureKey(ref)]);
        else keys.push(["visit", key(ref, ref)]);
      }
      await cells.prefetch(keys);
    }
    const child = await readEdge(target);
    if (child === null) return "unavailable";
    if (exposure && !coordinateMatches(child, exposure)) return "unavailable";
    if (child.lifecycle !== "current") {
      if (!exactSuccessor(child)) {
        if (structural && target === node.children[frame.index] && child.lifecycle === "sunset" && child.successor === null) {
          const observation = await read(target);
          if (observation) await services.repairSunset?.(node, observation);
        }
        return "unavailable";
      }
      if (state.history === null && structural) {
        const pathKey = key(scope.root, node.recordRef, frame.index, target);
        if (await cells.get("path", pathKey) !== null) return "unavailable";
        await cells.set("path", pathKey, true);
        frame.following = child.successor!.successorRecordRef;
        await cells.set("frame", id, frame);
        continue;
      }
      if (state.history === null) {
        if (frame.leafIndex < child.declared.length) {
          const leaf = await readLeaf(child.declared[frame.leafIndex++]!);
          if (!leaf || !invocationAudienceIsEligible(node.invocation, [leaf.audience])) return "unavailable";
          await cells.set("frame", id, frame);
          continue;
        }
        const observation = await read(target);
        if (!observation) return "unavailable";
        const current = observation.historical;
        if (current && !["current", "dirty", "reconciling"].includes(current.state)) return "unavailable";
        if (await cells.get("visit", key(target, target)) !== "complete") {
          // A previously materialized projection still requires the inherited
          // source coordinates to be present and exact at root installation.
          await cells.set("frame", id, frame);
          state.history = initialScope(target);
          await cells.set("frame", frameKey(state.history), initialFrame(target));
          continue;
        }
        if (current?.state !== "current" || !same(current.handles, child.declared)
          || !invocationAudienceIsEligible(node.invocation, current.alternatives)) return "unavailable";
        if (!accepted(child.declared)) return "unavailable";
        await cells.set("frame", id, frame);
        continue;
      }
      const k = key(scope.root, target);
      const coordinate = await cells.get<"needed" | "proved">("coordinate", k);
      if (exposure && coordinate !== "proved") {
        if (coordinate === "needed") scope.missingCoordinates--;
        await cells.set("coordinate", k, "proved");
      } else if (!exposure && coordinate === null && target !== scope.root) {
        scope.missingCoordinates++;
        await cells.set("coordinate", k, "needed");
      }
    }
    const visited = await cells.get<"active" | "complete">("visit", visitKey(scope, target));
    if (visited === "active") return "unavailable";
    const historyClosure = state.history !== null
      && await cells.get("visit", exposureClosureKey(target)) === true;
    const reuse = historyClosure && !scope.verifyAllCoordinates && visited !== "complete";
    if (visited === "complete" || reuse) {
      if (!historyClosure) frame.exposureOnly = false;
      if (reuse) scope.reusedExposureClosure = true;
      if (!accepted(child.declared)) return "unavailable";
      await cells.set("frame", id, frame);
    } else {
      await cells.set("frame", id, frame);
      scope.depth++;
      await cells.set("frame", frameKey(scope), initialFrame(target));
    }
  }
  return save(maxSteps > 0 ? "progress" : "waiting");
}
