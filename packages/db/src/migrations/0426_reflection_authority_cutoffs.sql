CREATE TABLE "reflection_authority_cutoffs" (
	"terminal_leaf_handle" text PRIMARY KEY NOT NULL,
	"pending_since" timestamp with time zone,
	"expanded_through" text,
	"requested_generation" integer DEFAULT 1 NOT NULL,
	"next_boundary_at" timestamp with time zone,
	"change_transaction" text,
	CONSTRAINT "reflection_authority_cutoff_leaf_portable" CHECK (octet_length("reflection_authority_cutoffs"."terminal_leaf_handle") between 1 and 128
      and "reflection_authority_cutoffs"."terminal_leaf_handle" ~ '^[A-Za-z0-9][A-Za-z0-9._:@/-]*$'),
	CONSTRAINT "reflection_authority_cutoff_cursor_coherent" CHECK ("reflection_authority_cutoffs"."pending_since" is not null or "reflection_authority_cutoffs"."expanded_through" is null),
	CONSTRAINT "reflection_authority_cutoff_generation_positive" CHECK ("reflection_authority_cutoffs"."requested_generation" > 0)
);
--> statement-breakpoint
ALTER TABLE "reflection_authority_cutoffs" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE INDEX "idx_reflection_authority_cutoffs_pending" ON "reflection_authority_cutoffs" USING btree ("pending_since","terminal_leaf_handle") WHERE "reflection_authority_cutoffs"."pending_since" is not null;--> statement-breakpoint
CREATE INDEX "idx_reflection_authority_cutoffs_boundary" ON "reflection_authority_cutoffs" USING btree ("next_boundary_at","terminal_leaf_handle") WHERE "reflection_authority_cutoffs"."next_boundary_at" is not null;--> statement-breakpoint
CREATE INDEX "idx_rooms_namespace_id" ON "rooms" USING btree ("namespace_id");--> statement-breakpoint
CREATE INDEX "idx_reflection_authority_alternative_reverse" ON "reflection_record_authority_alternatives" USING btree ("access_namespace_id","record_id","projection_generation");--> statement-breakpoint
CREATE POLICY "reflection_authority_cutoffs_product_all" ON "reflection_authority_cutoffs" AS PERMISSIVE FOR ALL TO "nautilo" USING (true) WITH CHECK (true);
--> statement-breakpoint
-- Reflection authority cutoffs
ALTER TABLE public.reflection_authority_cutoffs FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
REVOKE ALL ON TABLE public.reflection_authority_cutoffs FROM PUBLIC, nautilo_agent, nautilo_crypto, nautilo_feed_reader;
--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE ON TABLE public.reflection_authority_cutoffs TO nautilo;
--> statement-breakpoint
CREATE FUNCTION public.reflection_authority_is_fresh(target text, generation integer)
RETURNS boolean LANGUAGE sql STABLE SECURITY INVOKER SET search_path = pg_catalog AS $$
  SELECT EXISTS (
    SELECT 1 FROM public.reflection_record_authority_closure
      WHERE record_id = target AND closure_generation = generation
  ) AND NOT EXISTS (
    SELECT 1 FROM (
      SELECT terminal_leaf_handle AS leaf FROM public.reflection_record_authority_closure
        WHERE record_id = target AND closure_generation = generation
      UNION ALL
      SELECT access_namespace_id::text FROM public.reflection_record_authority_alternatives
        WHERE record_id = target AND projection_generation = generation
    ) sources LEFT JOIN public.reflection_authority_cutoffs cutoff ON cutoff.terminal_leaf_handle = sources.leaf
    WHERE cutoff.terminal_leaf_handle IS NULL OR (cutoff.pending_since IS NOT NULL AND
      (cutoff.expanded_through IS NULL OR target > cutoff.expanded_through))
      OR cutoff.next_boundary_at <= statement_timestamp()
  );
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION public.reflection_authority_is_fresh(text, integer) FROM PUBLIC, nautilo_agent, nautilo_crypto, nautilo_feed_reader;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION public.reflection_authority_is_fresh(text, integer) TO nautilo;
--> statement-breakpoint
CREATE FUNCTION public.reflection_authority_next_boundary(leaf text)
RETURNS timestamptz LANGUAGE sql STABLE SECURITY INVOKER SET search_path = pg_catalog AS $$
  SELECT min(boundary.at) FROM public.rooms room
    JOIN public.actors actor ON actor.id = ANY(room.human_actor_ids) AND actor.kind = 'user'
    JOIN public.moderation_subjects subject ON subject.user_id = actor.owner_id
    JOIN public.moderation_restrictions restriction ON restriction.subject_id = subject.id
    CROSS JOIN LATERAL (VALUES (restriction.starts_at), (restriction.expires_at)) AS boundary(at)
    WHERE room.namespace_id = CASE WHEN leaf ~ '^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$' THEN leaf::uuid END
      AND restriction.kind = 'access' AND restriction.lifted_at IS NULL
      AND (restriction.room_id IS NULL OR restriction.room_id IN (room.id, room.parent_room_id))
      AND boundary.at > statement_timestamp();
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION public.reflection_authority_next_boundary(text) FROM PUBLIC, nautilo_agent, nautilo_crypto, nautilo_feed_reader;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION public.reflection_authority_next_boundary(text) TO nautilo;
--> statement-breakpoint
CREATE FUNCTION public.expand_reflection_authority_page(leaf text, page_limit integer)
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
    SET processing_state = 'dirty', dirty_since = coalesce(p.dirty_since, job.pending_since),
        unavailable_reason = NULL, updated_at = greatest(p.updated_at, clock_timestamp())
    WHERE p.record_id = ANY(page[1:page_limit]) AND p.current AND p.processing_state <> 'purged'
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
REVOKE ALL ON FUNCTION public.expand_reflection_authority_page(text, integer) FROM PUBLIC, nautilo_agent, nautilo_crypto, nautilo_feed_reader;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION public.expand_reflection_authority_page(text, integer) TO nautilo;
--> statement-breakpoint
CREATE FUNCTION public.invalidate_reflection_authority(leaf text, page_limit integer, requested integer DEFAULT 1)
RETURNS integer LANGUAGE plpgsql SECURITY INVOKER SET search_path = pg_catalog AS $$
DECLARE
  same_change boolean;
BEGIN
  -- The durable row doubles as the publication lock, including the first
  -- admission on an empty leaf. Do not use transaction timestamps as IDs.
  INSERT INTO public.reflection_authority_cutoffs(terminal_leaf_handle) VALUES (leaf)
    ON CONFLICT DO NOTHING;
  SELECT change_transaction = pg_current_xact_id()::text AND requested = 1
    AND (next_boundary_at IS NULL OR next_boundary_at > statement_timestamp()) INTO same_change
    FROM public.reflection_authority_cutoffs WHERE terminal_leaf_handle = leaf FOR UPDATE;
  UPDATE public.reflection_authority_cutoffs SET next_boundary_at = public.reflection_authority_next_boundary(leaf)
    WHERE terminal_leaf_handle = leaf;
  IF same_change THEN RETURN 0; END IF;
  UPDATE public.reflection_authority_cutoffs SET pending_since = clock_timestamp(), expanded_through = NULL,
    change_transaction = pg_current_xact_id()::text, requested_generation = greatest(requested_generation, requested)
    WHERE terminal_leaf_handle = leaf;
  -- One identity can cover many rooms. Once the shared foreground budget
  -- is spent, the durable cutoff alone denies the rest until expansion.
  IF page_limit = 0 THEN RETURN 0; END IF;
  RETURN public.expand_reflection_authority_page(leaf, page_limit);
END;
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION public.invalidate_reflection_authority(text, integer, integer) FROM PUBLIC, nautilo_agent, nautilo_crypto, nautilo_feed_reader;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION public.invalidate_reflection_authority(text, integer, integer) TO nautilo;
--> statement-breakpoint
CREATE FUNCTION public.expand_reflection_authority_changes(page_limit integer)
RETURNS integer LANGUAGE plpgsql SECURITY INVOKER SET search_path = pg_catalog AS $$
DECLARE
  leaf text;
BEGIN
  SELECT terminal_leaf_handle INTO leaf FROM public.reflection_authority_cutoffs
    WHERE next_boundary_at <= statement_timestamp()
    ORDER BY next_boundary_at, terminal_leaf_handle LIMIT 1 FOR UPDATE SKIP LOCKED;
  IF FOUND THEN RETURN public.invalidate_reflection_authority(leaf, page_limit); END IF;
  SELECT terminal_leaf_handle INTO leaf FROM public.reflection_authority_cutoffs
    WHERE pending_since IS NOT NULL ORDER BY pending_since, terminal_leaf_handle LIMIT 1 FOR UPDATE SKIP LOCKED;
  IF NOT FOUND THEN RETURN 0; END IF;
  RETURN public.expand_reflection_authority_page(leaf, page_limit);
END;
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION public.expand_reflection_authority_changes(integer) FROM PUBLIC, nautilo_agent, nautilo_crypto, nautilo_feed_reader;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION public.expand_reflection_authority_changes(integer) TO nautilo;
--> statement-breakpoint
CREATE FUNCTION public.fence_reflection_authority_publication()
RETURNS trigger LANGUAGE plpgsql SECURITY INVOKER SET search_path = pg_catalog AS $$
DECLARE
  leaf text;
BEGIN
  IF TG_TABLE_NAME = 'reflection_record_authority_closure' THEN leaf := NEW.terminal_leaf_handle;
  ELSE leaf := NEW.access_namespace_id::text; END IF;
  -- An actual write forces a conflicting repeatable-read/serializable
  -- transaction to retry, even if an earlier snapshot saw an idle cursor.
  INSERT INTO public.reflection_authority_cutoffs (terminal_leaf_handle, next_boundary_at)
    VALUES (leaf, public.reflection_authority_next_boundary(leaf))
    ON CONFLICT (terminal_leaf_handle) DO UPDATE SET change_transaction = NULL;
  RETURN NEW;
END;
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION public.fence_reflection_authority_publication() FROM PUBLIC, nautilo_agent, nautilo_crypto, nautilo_feed_reader;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION public.fence_reflection_authority_publication() TO nautilo;
--> statement-breakpoint
CREATE FUNCTION public.cutoff_reflection_authority_source()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $$
DECLARE
  leaves text[];
  leaf text;
  humans uuid[];
  actor_ids uuid[];
  scoped_rooms uuid[];
  remaining integer := 256;
BEGIN
  IF TG_TABLE_NAME = 'rooms' THEN
    IF TG_OP = 'UPDATE' AND
      ROW(OLD.namespace_id, OLD.namespace_access_revision, OLD.human_actor_ids, OLD.kind,
          OLD.parent_room_id, OLD.archived_at, OLD.external_context) IS NOT DISTINCT FROM
      ROW(NEW.namespace_id, NEW.namespace_access_revision, NEW.human_actor_ids, NEW.kind,
          NEW.parent_room_id, NEW.archived_at, NEW.external_context) THEN RETURN NEW; END IF;
    leaves := ARRAY[OLD.namespace_id::text, NEW.namespace_id::text];
  ELSIF TG_TABLE_NAME = 'namespace_crypto_heads' THEN
    IF TG_OP = 'UPDATE' AND OLD IS NOT DISTINCT FROM NEW THEN RETURN NEW; END IF;
    leaves := ARRAY[OLD.namespace_id, NEW.namespace_id];
  ELSIF TG_TABLE_NAME = 'memory_namespaces' THEN
    -- A new attachment cannot authorize an existing observation. Removing
    -- or moving its exact edge revokes the old terminal immediately.
    IF TG_OP = 'UPDATE' AND (OLD.memory_id, OLD.namespace_id) IS NOT DISTINCT FROM
      (NEW.memory_id, NEW.namespace_id) THEN RETURN NEW; END IF;
    leaves := ARRAY[OLD.namespace_id::text];
  ELSIF TG_TABLE_NAME = 'users' THEN
    IF TG_OP = 'UPDATE' AND OLD.disabled_at IS NOT DISTINCT FROM NEW.disabled_at THEN RETURN NEW; END IF;
    humans := ARRAY[OLD.id];
  ELSIF TG_TABLE_NAME = 'actors' THEN
    IF TG_OP = 'UPDATE' AND (OLD.owner_id, OLD.kind, OLD.trust_state) IS NOT DISTINCT FROM
        (NEW.owner_id, NEW.kind, NEW.trust_state) THEN RETURN NEW; END IF;
    actor_ids := ARRAY[OLD.id];
  ELSIF TG_TABLE_NAME = 'moderation_restrictions' THEN
    IF OLD.kind IS DISTINCT FROM 'access' AND NEW.kind IS DISTINCT FROM 'access' THEN RETURN coalesce(NEW, OLD); END IF;
    SELECT array_agg(user_id) INTO humans FROM public.moderation_subjects
      WHERE id IN (OLD.subject_id, NEW.subject_id);
    IF (TG_OP = 'INSERT' OR OLD.room_id IS NOT NULL) AND (TG_OP = 'DELETE' OR NEW.room_id IS NOT NULL) THEN
      scoped_rooms := ARRAY[OLD.room_id, NEW.room_id];
    END IF;
  ELSIF TG_TABLE_NAME = 'moderation_subjects' THEN
    IF OLD.user_id IS NOT DISTINCT FROM NEW.user_id THEN RETURN NEW; END IF;
    humans := ARRAY[OLD.user_id, NEW.user_id];
  ELSIF TG_TABLE_NAME = 'human_crypto_devices' THEN
    IF TG_OP = 'UPDATE' AND
      ROW(OLD.user_id, OLD.state, OLD.membership_state, OLD.device_generation,
          OLD.membership_security_revision, OLD.membership_epoch) IS NOT DISTINCT FROM
      ROW(NEW.user_id, NEW.state, NEW.membership_state, NEW.device_generation,
          NEW.membership_security_revision, NEW.membership_epoch) THEN RETURN NEW; END IF;
    humans := ARRAY[OLD.user_id, NEW.user_id];
  ELSIF TG_TABLE_NAME = 'server_admission' THEN
    IF TG_OP = 'UPDATE' AND (OLD.user_id, OLD.admitted) IS NOT DISTINCT FROM
        (NEW.user_id, NEW.admitted) THEN RETURN NEW; END IF;
    humans := ARRAY[OLD.user_id, NEW.user_id];
  ELSE
    RAISE EXCEPTION 'Unknown Reflection authority source';
  END IF;
  IF humans IS NOT NULL THEN
    SELECT array_agg(id) INTO actor_ids FROM public.actors WHERE owner_id = ANY(humans);
  END IF;
  IF leaves IS NULL THEN
    SELECT array_agg(DISTINCT r.namespace_id::text) INTO leaves FROM public.rooms r
      WHERE (scoped_rooms IS NULL OR r.id = ANY(scoped_rooms) OR r.parent_room_id = ANY(scoped_rooms))
        AND (r.human_actor_ids && actor_ids
          OR r.id IN (SELECT room_id FROM public.room_members WHERE actor_id = ANY(actor_ids))
          OR r.id IN (SELECT room_id FROM public.sessions WHERE owner_id = ANY(humans)));
  END IF;
  FOR leaf IN SELECT DISTINCT id FROM unnest(leaves) AS ids(id) WHERE id IS NOT NULL ORDER BY id LOOP
    remaining := remaining - public.invalidate_reflection_authority(leaf, remaining);
  END LOOP;
  RETURN coalesce(NEW, OLD);
END;
$$;
--> statement-breakpoint
ALTER FUNCTION public.cutoff_reflection_authority_source() OWNER TO nautilo;
--> statement-breakpoint
REVOKE ALL ON FUNCTION public.cutoff_reflection_authority_source() FROM PUBLIC, nautilo_agent, nautilo_crypto, nautilo_feed_reader;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION public.cutoff_reflection_authority_source() TO nautilo;
--> statement-breakpoint
CREATE FUNCTION public.seed_reflection_authority_cutoffs()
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
    WHERE p.current AND p.processing_state = 'current'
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
REVOKE ALL ON FUNCTION public.seed_reflection_authority_cutoffs() FROM PUBLIC, nautilo_agent, nautilo_crypto, nautilo_feed_reader;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION public.seed_reflection_authority_cutoffs() TO nautilo;
--> statement-breakpoint
GRANT TRIGGER ON TABLE public.server_admission, public.moderation_subjects, public.moderation_restrictions TO nautilo;
--> statement-breakpoint
CREATE TRIGGER authority_cutoff_closure_before
BEFORE INSERT ON public.reflection_record_authority_closure FOR EACH ROW
EXECUTE FUNCTION public.fence_reflection_authority_publication();
--> statement-breakpoint
CREATE TRIGGER authority_cutoff_alternatives_before
BEFORE INSERT ON public.reflection_record_authority_alternatives FOR EACH ROW
EXECUTE FUNCTION public.fence_reflection_authority_publication();
--> statement-breakpoint
CREATE TRIGGER authority_cutoff_rooms_after
AFTER INSERT OR DELETE OR UPDATE OF namespace_id, namespace_access_revision, human_actor_ids, kind, parent_room_id, archived_at, external_context ON public.rooms FOR EACH ROW
EXECUTE FUNCTION public.cutoff_reflection_authority_source();
--> statement-breakpoint
CREATE TRIGGER authority_cutoff_namespace_crypto_heads_after
AFTER INSERT OR DELETE OR UPDATE OF namespace_id, access_revision, binding_hash, domain_id, domain_epoch, writes_paused ON public.namespace_crypto_heads FOR EACH ROW
EXECUTE FUNCTION public.cutoff_reflection_authority_source();
--> statement-breakpoint
CREATE TRIGGER authority_cutoff_memory_namespaces_after
AFTER DELETE OR UPDATE OF namespace_id, memory_id ON public.memory_namespaces FOR EACH ROW
EXECUTE FUNCTION public.cutoff_reflection_authority_source();
--> statement-breakpoint
CREATE TRIGGER authority_cutoff_users_after
AFTER UPDATE OF disabled_at ON public.users FOR EACH ROW
EXECUTE FUNCTION public.cutoff_reflection_authority_source();
--> statement-breakpoint
CREATE TRIGGER authority_cutoff_users_before
BEFORE DELETE ON public.users FOR EACH ROW
EXECUTE FUNCTION public.cutoff_reflection_authority_source();
--> statement-breakpoint
CREATE TRIGGER authority_cutoff_actors_before
BEFORE DELETE OR UPDATE OF owner_id, kind, trust_state ON public.actors FOR EACH ROW
EXECUTE FUNCTION public.cutoff_reflection_authority_source();
--> statement-breakpoint
CREATE TRIGGER authority_cutoff_server_admission_after
AFTER INSERT OR DELETE OR UPDATE OF user_id, admitted ON public.server_admission FOR EACH ROW
EXECUTE FUNCTION public.cutoff_reflection_authority_source();
--> statement-breakpoint
CREATE TRIGGER authority_cutoff_moderation_subjects_after
AFTER UPDATE OF user_id ON public.moderation_subjects FOR EACH ROW
EXECUTE FUNCTION public.cutoff_reflection_authority_source();
--> statement-breakpoint
CREATE TRIGGER authority_cutoff_moderation_restrictions_after
AFTER INSERT OR DELETE OR UPDATE OF subject_id, room_id, kind, starts_at, expires_at, lifted_at ON public.moderation_restrictions FOR EACH ROW
EXECUTE FUNCTION public.cutoff_reflection_authority_source();
--> statement-breakpoint
CREATE TRIGGER authority_cutoff_human_crypto_devices_after
AFTER INSERT OR DELETE OR UPDATE OF user_id, state, membership_state, device_generation, membership_security_revision, membership_epoch ON public.human_crypto_devices FOR EACH ROW
EXECUTE FUNCTION public.cutoff_reflection_authority_source();
--> statement-breakpoint
REVOKE TRIGGER ON TABLE public.server_admission, public.moderation_subjects, public.moderation_restrictions FROM nautilo;
--> statement-breakpoint
SELECT public.seed_reflection_authority_cutoffs();
