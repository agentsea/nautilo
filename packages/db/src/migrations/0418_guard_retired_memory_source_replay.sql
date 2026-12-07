ALTER TABLE "memory_review_owner_retirements" ADD COLUMN "retired_source_ids" jsonb;--> statement-breakpoint
CREATE INDEX "memory_review_retirement_turn" ON "memory_review_owner_retirements" USING btree ("turn_id");--> statement-breakpoint
-- The audit is write-once outside this migration. Recover exact coordinates
-- only when the original retired generation still exists.
ALTER TABLE public.memory_review_owner_retirements DISABLE TRIGGER memory_review_owner_retirement_immutable;--> statement-breakpoint
UPDATE public.memory_review_owner_retirements AS audit
SET retired_source_ids = turn.source_ids
FROM public.memory_review_turns AS turn
WHERE turn.id = audit.turn_id AND turn.generation_id = audit.generation_id
  AND turn.attempt_id = audit.attempt_id AND turn.owner_id = audit.owner_id
  AND turn.hold_fingerprint = 'retired:disabled-owner:v1';--> statement-breakpoint
ALTER TABLE public.memory_review_owner_retirements ENABLE TRIGGER memory_review_owner_retirement_immutable;--> statement-breakpoint
-- During rolling upgrades a server may use the previous audit INSERT. Pin
-- the exact source IDs at the database boundary before the turn can roll.
CREATE FUNCTION public.capture_retired_memory_source_ids() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog AS $$
DECLARE
  source_ids jsonb;
BEGIN
  SELECT turn.source_ids INTO source_ids
  FROM public.memory_review_turns AS turn
  WHERE turn.id = NEW.turn_id AND turn.generation_id = NEW.generation_id
    AND turn.attempt_id = NEW.attempt_id AND turn.owner_id = NEW.owner_id
  FOR SHARE;
  IF source_ids IS NULL OR jsonb_array_length(source_ids) = 0
    OR (NEW.retired_source_ids IS NOT NULL AND NEW.retired_source_ids <> source_ids) THEN
    RAISE EXCEPTION 'Memory retirement requires exact source coordinates'
      USING ERRCODE = '23514';
  END IF;
  NEW.retired_source_ids := source_ids;
  RETURN NEW;
END;
$$;--> statement-breakpoint
CREATE TRIGGER capture_retired_memory_source_ids
BEFORE INSERT ON public.memory_review_owner_retirements
FOR EACH ROW EXECUTE FUNCTION public.capture_retired_memory_source_ids();--> statement-breakpoint
-- The trigger is the only reader on the agent write path. Its fixed search
-- path and current turn key prevent cross-identity reads of the private audit.
CREATE FUNCTION public.guard_retired_memory_source_replay() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $$
DECLARE
  allowed_sources jsonb;
  rejected_sources jsonb;
  rejected_humans integer;
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM public.memory_review_owner_retirements AS audit WHERE audit.turn_id = OLD.id
  ) THEN
    RETURN NEW;
  END IF;
  IF OLD.hold_fingerprint = 'retired:disabled-owner:v1'
    AND NEW.generation_id IS DISTINCT FROM OLD.generation_id
    AND NEW.source_ids = OLD.source_ids
    AND NEW.generation_id::text = current_setting('nautilo.memory_owner_reopen_generation', true)
    AND pg_has_role(coalesce(nullif(current_setting('role', true), 'none'), session_user::text), 'nautilo', 'USAGE')
    AND EXISTS (
      SELECT 1 FROM public.memory_review_owner_retirements AS audit
      WHERE audit.turn_id = OLD.id AND audit.generation_id = OLD.generation_id
        AND audit.retired_source_ids = OLD.source_ids
    ) THEN
    RETURN NEW;
  END IF;
  SELECT jsonb_agg(candidate.id ORDER BY candidate.id) FILTER (WHERE candidate.allowed),
    jsonb_agg(candidate.id) FILTER (WHERE NOT candidate.allowed)
    INTO allowed_sources, rejected_sources
  FROM (
    SELECT source.value AS id,
      (NEW.generation_id = OLD.generation_id AND OLD.source_ids @> jsonb_build_array(source.value))
      OR NOT EXISTS (
        SELECT 1 FROM public.memory_review_owner_retirements AS audit
        WHERE audit.turn_id = OLD.id AND (audit.retired_source_ids IS NULL
          OR audit.retired_source_ids @> jsonb_build_array(source.value))
      ) AS allowed
    FROM jsonb_array_elements(NEW.source_ids) AS source(value)
  ) AS candidate;
  IF rejected_sources IS NULL THEN
    RETURN NEW;
  END IF;
  -- Pure replay must preserve the current lease, state and completion data.
  IF allowed_sources IS NULL OR (NEW.generation_id = OLD.generation_id AND OLD.source_ids @> allowed_sources) THEN
    RETURN NULL;
  END IF;
  -- Older callers may have counted rejected Humans before the trigger ran.
  -- Subtract that possible credit conservatively without reducing the
  -- retained generation's existing cadence, even if a source was deleted.
  SELECT count(DISTINCT coalesce(message.human_turn_id, message.fingerprint, 'message:' || rejected.id))::integer
    INTO rejected_humans
  FROM jsonb_array_elements_text(rejected_sources) AS rejected(id)
  LEFT JOIN public.session_messages AS message ON message.id = rejected.id::integer
  WHERE message.role = 'user' OR message.id IS NULL;
  NEW.source_ids := allowed_sources;
  NEW.first_message_id := (allowed_sources->>0)::integer;
  NEW.has_human := greatest(
    CASE WHEN NEW.generation_id = OLD.generation_id THEN OLD.has_human ELSE 0 END,
    NEW.has_human - rejected_humans
  );
  RETURN NEW;
END;
$$;--> statement-breakpoint
ALTER FUNCTION public.guard_retired_memory_source_replay() OWNER TO nautilo;--> statement-breakpoint
REVOKE ALL ON FUNCTION public.guard_retired_memory_source_replay() FROM PUBLIC, nautilo_agent;--> statement-breakpoint
CREATE TRIGGER guard_retired_memory_source_replay
BEFORE UPDATE OF source_ids, generation_id ON public.memory_review_turns
FOR EACH ROW WHEN (NEW.source_ids IS DISTINCT FROM OLD.source_ids OR NEW.generation_id IS DISTINCT FROM OLD.generation_id)
EXECUTE FUNCTION public.guard_retired_memory_source_replay();
