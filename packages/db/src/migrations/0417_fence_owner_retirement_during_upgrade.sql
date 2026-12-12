-- Journal retirement advances the live cursor without deleting prior messages.
-- A worker that does not filter those messages cannot acquire an extraction
-- lease or skip inputs without claiming in that generation. Roll back the
-- whole update so an older worker cannot overwrite fresh extraction progress.
CREATE FUNCTION public.guard_retired_journal_extraction() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog AS $$
BEGIN
  IF current_setting('nautilo.journal_retirement_aware', true) IS DISTINCT FROM 'v1'
    AND EXISTS (
      SELECT 1 FROM public.room_journal_owner_retirements retirement
      WHERE retirement.room_id = NEW.room_id
        AND retirement.rebuild_generation = NEW.rebuild_generation
    ) THEN
    RAISE EXCEPTION 'Journal extraction requires retirement-aware source selection'
      USING ERRCODE = '55P03';
  END IF;
  RETURN NEW;
END;
$$;
--> statement-breakpoint
CREATE TRIGGER guard_retired_journal_extraction
BEFORE UPDATE OF lease_token, extraction_scan_progress, extraction_authorization_waiting_since, last_extraction_error_at,
  last_processed_message_id, historical_backfill_cursor_message_id
ON public.room_journal_state
FOR EACH ROW WHEN (
  (NEW.lease_token IS NOT NULL AND NEW.lease_token IS DISTINCT FROM OLD.lease_token)
  OR (NEW.extraction_scan_progress IS NOT NULL AND NEW.extraction_scan_progress IS DISTINCT FROM OLD.extraction_scan_progress)
  OR (NEW.extraction_authorization_waiting_since IS NOT NULL
    AND NEW.extraction_authorization_waiting_since IS DISTINCT FROM OLD.extraction_authorization_waiting_since)
  OR (NEW.last_extraction_error_code IS NOT NULL
    AND NEW.last_extraction_error_at IS DISTINCT FROM OLD.last_extraction_error_at)
  OR (OLD.lease_token IS NULL AND NEW.suspended_at IS NOT DISTINCT FROM OLD.suspended_at AND (
    NEW.last_processed_message_id > OLD.last_processed_message_id
    OR NEW.historical_backfill_cursor_message_id > OLD.historical_backfill_cursor_message_id
  ))
)
EXECUTE FUNCTION public.guard_retired_journal_extraction();
--> statement-breakpoint
-- The restricted processor role cannot read Journal's source tables. Expose
-- only the compatibility decision used by its authorization-request policy.
CREATE FUNCTION public.journal_request_needs_aware_worker(work_id text) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog AS $$
  SELECT EXISTS (
    SELECT 1
    FROM public.room_journal_batches batch
    JOIN public.room_journal_state state ON state.room_id = batch.room_id
    JOIN public.room_journal_owner_retirements retirement
      ON retirement.room_id = state.room_id AND retirement.rebuild_generation = state.rebuild_generation
    WHERE batch.id = CASE
      WHEN work_id ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
      THEN work_id::uuid
    END
  );
$$;
--> statement-breakpoint
REVOKE EXECUTE ON FUNCTION public.journal_request_needs_aware_worker(text) FROM PUBLIC;
--> statement-breakpoint
GRANT EXECUTE ON FUNCTION public.journal_request_needs_aware_worker(text) TO nautilo_crypto;
--> statement-breakpoint
-- Older Memory writers append to the existing source list for a turn with no
-- presentation receipt. A retired generation has no such receipt. Preserve the
-- new input as a fresh generation and keep the retired coordinates out of it.
CREATE FUNCTION public.guard_retired_memory_turn() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog AS $$
DECLARE
  new_source_ids jsonb;
  first_new_source integer;
BEGIN
  IF NEW.generation_id IS DISTINCT FROM OLD.generation_id THEN
    RETURN NEW;
  END IF;
  IF NEW.state = 'pending'
    AND NEW.source_ids @> OLD.source_ids
    AND NOT OLD.source_ids @> NEW.source_ids THEN
    SELECT jsonb_agg(incoming.id ORDER BY incoming.id), min(incoming.id)
      INTO new_source_ids, first_new_source
      FROM jsonb_array_elements_text(NEW.source_ids) AS source(value)
      CROSS JOIN LATERAL (SELECT source.value::integer AS id) AS incoming
      WHERE NOT OLD.source_ids @> jsonb_build_array(incoming.id);
    IF first_new_source IS NOT NULL THEN
      NEW.generation_id := gen_random_uuid();
      NEW.source_ids := new_source_ids;
      NEW.first_message_id := first_new_source;
      NEW.has_human := greatest(0, NEW.has_human - OLD.has_human);
      NEW.hold_fingerprint := NULL;
      NEW.accepted_model_binding := NULL;
      NEW.attempt_id := NULL;
      NEW.lease_until := NULL;
      NEW.retry_at := NULL;
      NEW.receipt_id := NULL;
      NEW.failure_phase := NULL;
      NEW.failure_code := NULL;
      NEW.failure_count := 0;
      NEW.last_attempt_at := NULL;
      NEW.completed_at := NULL;
      RETURN NEW;
    END IF;
  END IF;
  -- Ignore stale claims and checkpoint writes to the retired generation.
  RETURN NULL;
END;
$$;
--> statement-breakpoint
CREATE TRIGGER guard_retired_memory_turn
BEFORE UPDATE ON public.memory_review_turns
FOR EACH ROW WHEN (OLD.hold_fingerprint = 'retired:disabled-owner:v1')
EXECUTE FUNCTION public.guard_retired_memory_turn();
