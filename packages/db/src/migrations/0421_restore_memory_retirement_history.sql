-- Full-instance restore can replay audits for generations whose live turn has
-- already advanced. Only the designated backup importer can preserve such an
-- existing receipt; ordinary writers must bind the current turn coordinates.
CREATE OR REPLACE FUNCTION public.capture_retired_memory_source_ids() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog AS $$
DECLARE
  source_ids jsonb;
BEGIN
  IF session_user = 'postgres'
    AND current_setting('nautilo.restore_memory_owner_retirements', true) = 'v1' THEN
    RETURN NEW;
  END IF;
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
$$;
