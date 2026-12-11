DO $$
BEGIN
  IF EXISTS (
    SELECT 1 FROM pg_catalog.pg_stat_activity
    WHERE datname = current_database() AND pid <> pg_backend_pid()
      AND application_name = 'nautilo.direct'
  ) THEN
    RAISE EXCEPTION 'Drain Nautilo server connections before upgrading Reflection authority'
      USING ERRCODE = '55000';
  END IF;
END;
$$;
--> statement-breakpoint
ALTER TABLE "reflection_record_authority_projections" RENAME COLUMN "processing_state" TO "cutoff_processing_state";--> statement-breakpoint
ALTER TABLE "reflection_record_authority_projections" DROP CONSTRAINT "reflection_record_authority_projection_state_closed";--> statement-breakpoint
ALTER TABLE "reflection_record_authority_projections" DROP CONSTRAINT "reflection_record_authority_projection_unavailable_coherent";--> statement-breakpoint
ALTER TABLE "reflection_record_authority_projections" DROP CONSTRAINT "reflection_record_authority_projection_dirty_time_coherent";--> statement-breakpoint
DROP INDEX "idx_reflection_record_authority_projection_health";--> statement-breakpoint
CREATE INDEX "idx_reflection_record_authority_projection_health" ON "reflection_record_authority_projections" USING btree ("current","cutoff_processing_state","dirty_since","record_id");--> statement-breakpoint
ALTER TABLE "reflection_record_authority_projections" ADD CONSTRAINT "reflection_record_authority_projection_state_closed" CHECK ("reflection_record_authority_projections"."cutoff_processing_state" in ('current', 'dirty', 'reconciling', 'unavailable', 'purged'));--> statement-breakpoint
ALTER TABLE "reflection_record_authority_projections" ADD CONSTRAINT "reflection_record_authority_projection_unavailable_coherent" CHECK ((
        "reflection_record_authority_projections"."cutoff_processing_state" = 'unavailable'
        and "reflection_record_authority_projections"."unavailable_reason" is not null
      ) or (
        "reflection_record_authority_projections"."cutoff_processing_state" <> 'unavailable'
        and "reflection_record_authority_projections"."unavailable_reason" is null
      ));--> statement-breakpoint
ALTER TABLE "reflection_record_authority_projections" ADD CONSTRAINT "reflection_record_authority_projection_dirty_time_coherent" CHECK (("reflection_record_authority_projections"."cutoff_processing_state" in ('dirty', 'reconciling')) = ("reflection_record_authority_projections"."dirty_since" is not null));
--> statement-breakpoint
CREATE OR REPLACE FUNCTION public.expand_reflection_authority_page(leaf text, page_limit integer)
RETURNS integer LANGUAGE plpgsql SECURITY INVOKER SET search_path = pg_catalog AS $$
DECLARE
  job public.reflection_authority_cutoffs%ROWTYPE;
  access_id uuid;
  page text[];
  changed integer;
BEGIN
  IF page_limit IS NULL OR page_limit NOT BETWEEN 1 AND 256 THEN
    RAISE EXCEPTION 'Invalid authority expansion limit';
  END IF;
  SELECT * INTO STRICT job FROM public.reflection_authority_cutoffs
    WHERE terminal_leaf_handle = leaf FOR UPDATE;
  IF job.pending_since IS NULL THEN RETURN 0; END IF;
  IF leaf ~ '^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$' THEN access_id := leaf::uuid; END IF;
  -- Limit each ordered index walk before merging. The extra ID proves
  -- continuation and is not consumed until the next page.
  SELECT ARRAY(
    (SELECT DISTINCT record_id FROM public.reflection_record_authority_closure
      WHERE terminal_leaf_handle = leaf AND record_id > coalesce(job.expanded_through, '')
      ORDER BY record_id LIMIT page_limit + 1)
    UNION
    (SELECT DISTINCT record_id FROM public.reflection_record_authority_alternatives
      WHERE access_namespace_id = access_id AND record_id > coalesce(job.expanded_through, '')
      ORDER BY record_id LIMIT page_limit + 1)
    ORDER BY record_id LIMIT page_limit + 1
  ) INTO page;

  -- Publication may already hold a Record or projection while waiting for
  -- this leaf. Acquire the whole page without waiting, including the key
  -- share needed by the receipt FK. Never skip a row behind the cursor.
  BEGIN
    PERFORM 1 FROM public.reflection_records
      WHERE record_id = ANY(page[1:page_limit]) ORDER BY record_id FOR KEY SHARE NOWAIT;
    PERFORM 1 FROM public.reflection_record_authority_projections
      WHERE record_id = ANY(page[1:page_limit]) AND current ORDER BY record_id FOR UPDATE NOWAIT;
    PERFORM 1 FROM public.reflection_record_authority_reconciliations
      WHERE record_id = ANY(page[1:page_limit]) AND state IN ('pending', 'leased', 'crypto_complete', 'attached')
      ORDER BY record_id, source_change_generation FOR UPDATE NOWAIT;
  EXCEPTION WHEN lock_not_available THEN
    -- This subtransaction releases partial locks. Keep the entire suffix
    -- withheld and rotate it behind other work until the next worker turn.
    UPDATE public.reflection_authority_cutoffs SET pending_since = clock_timestamp()
      WHERE terminal_leaf_handle = leaf;
    RETURN 0;
  END;
  WITH marked AS (
    UPDATE public.reflection_record_authority_projections p
    SET cutoff_processing_state = 'dirty', dirty_since = coalesce(p.dirty_since, job.pending_since),
        unavailable_reason = NULL, updated_at = greatest(p.updated_at, clock_timestamp())
    WHERE p.record_id = ANY(page[1:page_limit]) AND p.current AND p.cutoff_processing_state <> 'purged'
      AND (EXISTS (SELECT 1 FROM public.reflection_record_authority_closure c
             WHERE c.record_id = p.record_id AND c.closure_generation = p.projection_generation
               AND c.terminal_leaf_handle = leaf)
        OR EXISTS (SELECT 1 FROM public.reflection_record_authority_alternatives a
             WHERE a.record_id = p.record_id AND a.projection_generation = p.projection_generation
               AND a.access_namespace_id = access_id))
    RETURNING p.record_id, p.projection_generation, p.source_change_generation
  ), ordered AS MATERIALIZED (
    SELECT m.record_id, m.projection_generation, greatest(job.requested_generation,
      1 + greatest(m.source_change_generation,
        (SELECT max(r.source_change_generation) FROM public.reflection_record_authority_reconciliations r
           WHERE r.record_id = m.record_id))) AS cause FROM marked m
  ), superseded AS (
    UPDATE public.reflection_record_authority_reconciliations r
       SET state = 'quarantined', failure_code = 'mapping_conflict',
           lease_token = NULL, lease_expires_at = NULL, next_attempt_at = NULL,
           updated_at = greatest(r.updated_at, clock_timestamp())
      FROM ordered o WHERE r.record_id = o.record_id AND r.source_change_generation < o.cause
        AND r.state IN ('pending', 'leased', 'crypto_complete', 'attached')
  )
  INSERT INTO public.reflection_record_authority_reconciliations
    (reconciliation_id, record_id, expected_projection_generation, source_change_generation, state)
    SELECT 'authority-work:' || md5(record_id || ':' || cause::text), record_id, projection_generation, cause, 'pending'
      FROM ordered;
  GET DIAGNOSTICS changed = ROW_COUNT;
  UPDATE public.reflection_authority_cutoffs
    SET expanded_through = CASE WHEN cardinality(page) > page_limit THEN page[page_limit] END,
        pending_since = CASE WHEN cardinality(page) > page_limit THEN clock_timestamp() END,
        requested_generation = CASE WHEN cardinality(page) > page_limit THEN requested_generation ELSE 1 END
    WHERE terminal_leaf_handle = leaf;
  RETURN changed;
END;
$$;
--> statement-breakpoint
CREATE OR REPLACE FUNCTION public.seed_reflection_authority_cutoffs()
RETURNS void LANGUAGE sql SECURITY INVOKER SET search_path = pg_catalog AS $$
WITH leaves AS (
  SELECT terminal_leaf_handle AS leaf FROM public.reflection_record_authority_closure
  UNION SELECT access_namespace_id::text FROM public.reflection_record_authority_alternatives
), audiences AS MATERIALIZED (
  SELECT r.namespace_id::text AS leaf, r.kind, r.external_context, r.archived_at, r.human_actor_ids,
    public.moderation_effective_humans(r.human_actor_ids, r.id) AS effective,
    ARRAY(SELECT a.id FROM public.room_members m JOIN public.actors a ON a.id = m.actor_id
      JOIN public.users u ON u.id = a.owner_id
      WHERE m.room_id = r.id AND a.kind = 'user' AND u.disabled_at IS NULL ORDER BY a.id)
      IS DISTINCT FROM ARRAY(SELECT id FROM unnest(r.human_actor_ids) ids(id) ORDER BY id) AS inconsistent,
    EXISTS (SELECT 1 FROM public.rooms sibling WHERE sibling.namespace_id = r.namespace_id
      AND sibling.id <> r.id AND (sibling.parent_room_id IS DISTINCT FROM r.id OR sibling.external_context)) AS ambiguous
  FROM public.rooms r JOIN leaves ON leaves.leaf = r.namespace_id::text WHERE r.kind <> 'subthread'
), suspect AS (
  SELECT DISTINCT c.terminal_leaf_handle AS leaf
    FROM public.reflection_record_authority_projections p
    JOIN public.reflection_record_authority_closure c
      ON c.record_id = p.record_id AND c.closure_generation = p.projection_generation
    LEFT JOIN public.reflection_record_authority_alternatives a
      ON a.record_id = p.record_id AND a.projection_generation = p.projection_generation
    LEFT JOIN audiences source ON source.leaf = c.terminal_leaf_handle
    LEFT JOIN audiences audience ON audience.leaf = a.access_namespace_id::text
    WHERE p.current AND p.cutoff_processing_state = 'current'
      AND (source.leaf IS NULL OR source.external_context OR source.archived_at IS NOT NULL
        OR source.inconsistent OR source.ambiguous OR audience.leaf IS NULL OR audience.kind <> 'access'
        OR audience.inconsistent OR audience.ambiguous OR audience.external_context OR audience.archived_at IS NOT NULL
        OR NOT (source.effective @> audience.human_actor_ids)
        OR (a.includes_public_boundary AND source.kind <> 'open'))
)
INSERT INTO public.reflection_authority_cutoffs AS live (terminal_leaf_handle, pending_since, next_boundary_at)
  SELECT leaves.leaf, CASE WHEN suspect.leaf IS NOT NULL THEN statement_timestamp() END,
    public.reflection_authority_next_boundary(leaves.leaf)
  FROM leaves LEFT JOIN suspect USING (leaf)
  ON CONFLICT (terminal_leaf_handle) DO UPDATE SET
    pending_since = least(live.pending_since, excluded.pending_since),
    expanded_through = CASE WHEN excluded.pending_since IS NULL THEN live.expanded_through END,
    next_boundary_at = least(live.next_boundary_at, excluded.next_boundary_at),
    change_transaction = NULL;
$$;
--> statement-breakpoint
CREATE OR REPLACE FUNCTION public.seed_reflection_source_checks()
RETURNS void LANGUAGE sql SECURITY INVOKER SET search_path = pg_catalog AS $$
  WITH candidates AS MATERIALIZED (
    SELECT p.record_id, p.projection_generation,
           NOT public.reflection_is_native_journal(p.record_id, p.projection_generation) AS check_memory
    FROM public.reflection_record_authority_projections p
    WHERE p.current AND p.cutoff_processing_state <> 'purged'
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
    SET cutoff_processing_state = 'dirty', dirty_since = coalesce(p.dirty_since, statement_timestamp()),
        unavailable_reason = NULL, updated_at = greatest(p.updated_at, statement_timestamp())
    FROM candidates old WHERE p.record_id = old.record_id AND p.projection_generation = old.projection_generation
      AND p.current AND p.cutoff_processing_state IN ('current', 'dirty', 'reconciling')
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
$$;
