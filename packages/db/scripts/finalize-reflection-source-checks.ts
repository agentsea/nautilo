import { readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";

const separator = "\n--> statement-breakpoint\n";

// A user can leave a Room while their messages remain in its history. The
// existing user cutoff trigger includes sessions independently of membership.
const disabledOwner = `CREATE FUNCTION public.reflection_has_disabled_session_owner(leaf text)
RETURNS boolean LANGUAGE sql STABLE SECURITY INVOKER SET search_path = pg_catalog AS $$
  SELECT EXISTS (
    SELECT 1 FROM public.rooms r
    JOIN public.sessions s ON s.room_id = r.id
    JOIN public.users u ON u.id = s.owner_id
    WHERE r.namespace_id = CASE WHEN leaf ~ '^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$' THEN leaf::uuid END
      AND u.disabled_at IS NOT NULL
  );
$$;`;

// Native Stenographer publications only admit messages and same-Room Journal
// history. Never infer that an arbitrary height-zero Record is Memory-free.
const nativeJournal = `CREATE FUNCTION public.reflection_is_native_journal(target text, generation integer)
RETURNS boolean LANGUAGE sql STABLE SECURITY INVOKER SET search_path = pg_catalog AS $$
  SELECT EXISTS (
    SELECT 1 FROM public.room_events e
    JOIN public.room_journal_batches batch ON batch.id = e.source_batch_id AND batch.room_id = e.room_id
    JOIN public.rooms room ON room.id = e.room_id
    JOIN public.reflection_records r ON r.record_id = e.record_id
    JOIN public.reflection_record_publications pub ON pub.record_id = r.record_id
      AND pub.state = 'complete' AND pub.representation_generation = 1
      AND pub.publication_id = 'journal:' || e.source_batch_id::text || ':' || e.batch_local_ordinal::text
      AND pub.publication_binding_ref = 'journal:namespace:' || room.namespace_id::text || ':' || pub.representation || ':v1'
    WHERE e.id = CASE WHEN target ~ '^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$' THEN target::uuid END
      AND e.record_id = target AND e.projection_kind = 'native' AND e.native_attached_at IS NOT NULL
      AND e.statement IS NULL AND e.crypto_object_id IS NULL AND r.structural_height = 0
      AND r.producer_policy_version = e.extractor_version AND batch.extractor_version = e.extractor_version
      AND NOT EXISTS (SELECT 1 FROM public.reflection_record_dependencies d WHERE d.parent_record_id = target)
      AND ARRAY(SELECT c.terminal_leaf_handle FROM public.reflection_record_authority_closure c
        WHERE c.record_id = target AND c.closure_generation = generation) = ARRAY[room.namespace_id::text]
  );
$$;`;

// Older databases have no negative evidence about historical detaches. Only
// the native producer can establish a Memory-free origin without opening a
// payload. Dirty individual Records so sharing a leaf with an Organizer does
// not invalidate an entire Journal. A new cause fences pre-upgrade leases.
const seed = `CREATE FUNCTION public.seed_reflection_source_checks()
RETURNS void LANGUAGE sql SECURITY INVOKER SET search_path = pg_catalog AS $$
  WITH candidates AS MATERIALIZED (
    SELECT p.record_id, p.projection_generation,
           NOT public.reflection_is_native_journal(p.record_id, p.projection_generation) AS check_memory
    FROM public.reflection_record_authority_projections p
    WHERE p.current AND p.processing_state <> 'purged'
  ), legacy_leaves AS (
    SELECT DISTINCT c.terminal_leaf_handle FROM candidates old
    JOIN public.reflection_record_authority_closure c ON c.record_id = old.record_id
      AND c.closure_generation = old.projection_generation
    WHERE old.check_memory
  ), obligations AS (
    UPDATE public.reflection_authority_cutoffs cutoff SET requires_attachment_check = true
    FROM legacy_leaves leaf WHERE cutoff.terminal_leaf_handle = leaf.terminal_leaf_handle
  ), disabled AS MATERIALIZED (
    SELECT DISTINCT r.namespace_id::text AS leaf FROM public.users u
    JOIN public.sessions s ON s.owner_id = u.id JOIN public.rooms r ON r.id = s.room_id
    WHERE u.disabled_at IS NOT NULL
  ), marked AS (
    UPDATE public.reflection_record_authority_projections p
    SET processing_state = 'dirty', dirty_since = coalesce(p.dirty_since, statement_timestamp()),
        unavailable_reason = NULL, updated_at = greatest(p.updated_at, statement_timestamp())
    FROM candidates old WHERE p.record_id = old.record_id AND p.projection_generation = old.projection_generation
      AND p.current AND p.processing_state IN ('current', 'dirty', 'reconciling')
      AND (old.check_memory OR EXISTS (
        SELECT 1 FROM public.reflection_record_authority_closure c JOIN disabled ON disabled.leaf = c.terminal_leaf_handle
        WHERE c.record_id = p.record_id AND c.closure_generation = p.projection_generation
      ))
    RETURNING p.record_id, p.projection_generation, p.source_change_generation
  ), ordered AS MATERIALIZED (
    SELECT m.record_id, m.projection_generation, 1 + greatest(m.source_change_generation,
      (SELECT max(r.source_change_generation) FROM public.reflection_record_authority_reconciliations r
        WHERE r.record_id = m.record_id)) AS cause FROM marked m
  ), superseded AS (
    UPDATE public.reflection_record_authority_reconciliations r
    SET state = 'quarantined', failure_code = 'mapping_conflict', lease_token = NULL,
        lease_expires_at = NULL, next_attempt_at = NULL, updated_at = greatest(r.updated_at, statement_timestamp())
    FROM ordered o WHERE r.record_id = o.record_id AND r.source_change_generation < o.cause
      AND r.state IN ('pending', 'leased', 'crypto_complete', 'attached')
  )
  INSERT INTO public.reflection_record_authority_reconciliations
    (reconciliation_id, record_id, expected_projection_generation, source_change_generation, state)
    SELECT 'authority-work:' || md5(record_id || ':' || cause::text), record_id, projection_generation, cause, 'pending'
    FROM ordered;
$$;`;

export function finalizeReflectionSourceChecks(source: string): string {
  const statements = [
    ["reflection_has_disabled_session_owner(text)", disabledOwner],
    ["reflection_is_native_journal(text, integer)", nativeJournal],
    ["seed_reflection_source_checks()", seed],
  ] as const;
  const sql = [...statements.flatMap(([signature, body]) => [
    body,
    `REVOKE ALL ON FUNCTION public.${signature} FROM PUBLIC, nautilo_agent, nautilo_crypto, nautilo_feed_reader;`,
    `GRANT EXECUTE ON FUNCTION public.${signature} TO nautilo;`,
  ]), "SELECT public.seed_reflection_source_checks();"].join(separator) + "\n";
  if (source === sql) return source;
  if (source.trim() !== "-- Custom SQL migration file, put your code below! --") {
    throw new Error("Expected the generated Reflection source-check migration");
  }
  return sql;
}

if (import.meta.main) {
  const root = resolve(import.meta.dir, "../src/migrations");
  const journal = JSON.parse(readFileSync(resolve(root, "meta/_journal.json"), "utf8")) as { entries: { tag: string }[] };
  const tag = journal.entries.find(entry => /^\d+_reflection_source_checks$/u.test(entry.tag))?.tag;
  if (!tag) throw new Error("Generate the Reflection source-check migration first");
  const path = resolve(root, tag + ".sql");
  const source = readFileSync(path, "utf8");
  const finalized = finalizeReflectionSourceChecks(source);
  if (source !== finalized) writeFileSync(path, finalized);
}
