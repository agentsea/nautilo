-- Preserve the recovery protocol for unprocessed inputs and payer changes.
CREATE OR REPLACE FUNCTION public.invalidate_journal_transcript()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $$
DECLARE
  targets uuid[];
  target uuid;
  changed boolean;
BEGIN
  IF TG_TABLE_NAME = 'sessions' THEN
    targets := ARRAY[OLD.room_id, NEW.room_id];
  ELSIF TG_OP = 'INSERT' THEN
    -- The Message revision trigger already serialized these inserts with
    -- their Sessions. A second Session can contribute to the same Journal.
    WITH first_added AS (
      SELECT DISTINCT ON (s.room_id) s.room_id, a.created_at, a.id
      FROM added_messages a JOIN public.sessions s ON s.id = a.session_id
      WHERE s.room_id IS NOT NULL ORDER BY s.room_id, a.created_at, a.id
    )
    SELECT array_agg(f.room_id) INTO targets FROM first_added f
    WHERE EXISTS (
      SELECT 1 FROM public.sessions s WHERE s.room_id = f.room_id AND EXISTS (
        SELECT 1 FROM public.session_messages m WHERE m.session_id = s.id
          AND (m.created_at, m.id) > (f.created_at, f.id)
          AND m.id NOT IN (SELECT id FROM added_messages)
      )
    );
    IF targets IS NULL THEN RETURN NULL; END IF;
  ELSE
    SELECT array_agg(room_id) INTO targets FROM public.sessions WHERE id IN (OLD.session_id, NEW.session_id);
  END IF;
  FOR target IN SELECT id FROM public.rooms WHERE id = ANY(targets) ORDER BY id
  LOOP
    PERFORM 1 FROM public.room_journal_state WHERE room_id = target FOR UPDATE;
    IF TG_TABLE_NAME = 'session_messages' AND TG_OP <> 'INSERT' THEN
      -- A funding-only correction requires a new admission decision but does
      -- not change the observed text, revision, or the extraction cursor.
      IF TG_OP = 'UPDATE' AND OLD.external_authorship IS DISTINCT FROM NEW.external_authorship
         AND ROW(OLD.id, OLD.session_id, OLD.role, OLD.content, OLD.tool_calls, OLD.tool_name,
                 OLD.created_at, OLD.edit_revision, OLD.transcript_origin, OLD.subthread_room_id, OLD.human_turn_id)
         IS NOT DISTINCT FROM
             ROW(NEW.id, NEW.session_id, NEW.role, NEW.content, NEW.tool_calls, NEW.tool_name,
                 NEW.created_at, NEW.edit_revision, NEW.transcript_origin, NEW.subthread_room_id, NEW.human_turn_id)
      THEN
        INSERT INTO public.room_journal_revisions (room_id) VALUES (target)
          ON CONFLICT (room_id) DO UPDATE SET revision = gen_random_uuid();
        CONTINUE;
      END IF;
      -- A first extraction may still be awaiting a manual decision. Do not
      -- erase its lease before the recovery owner records why it cannot be
      -- spent. There is no published history to rebuild. The canonical edit
      -- path can still explicitly request replay in the same transaction.
      IF (TG_OP = 'DELETE' OR (OLD.session_id = NEW.session_id AND OLD.created_at = NEW.created_at))
        AND EXISTS (
          SELECT 1 FROM public.room_journal_state s
          WHERE s.room_id = target AND s.last_processed_message_id < OLD.id
            AND s.rebuild_requested_at IS NULL
            AND NOT EXISTS (SELECT 1 FROM public.room_events WHERE room_id = target)
            AND NOT EXISTS (SELECT 1 FROM public.room_event_rollups WHERE room_id = target)
            AND NOT EXISTS (SELECT 1 FROM public.room_journal_batches WHERE room_id = target AND status = 'completed')
        ) THEN CONTINUE; END IF;
    END IF;
    INSERT INTO public.room_journal_revisions AS live (room_id, source_transaction)
      VALUES (target, pg_current_xact_id()::text)
      ON CONFLICT (room_id) DO UPDATE SET revision = gen_random_uuid(),
        source_transaction = excluded.source_transaction
      WHERE live.source_transaction IS DISTINCT FROM excluded.source_transaction
      RETURNING true INTO changed;
    IF changed THEN
      UPDATE public.room_journal_state SET
        rebuild_generation = rebuild_generation + 1,
        rebuild_requested_at = statement_timestamp(), rebuild_target_message_id = NULL,
        lease_token = NULL, lease_expires_at = NULL,
        compaction_lease_token = NULL, compaction_lease_expires_at = NULL,
        record_conversion_lease_token = NULL, record_conversion_lease_expires_at = NULL,
        updated_at = statement_timestamp()
      WHERE room_id = target;
    END IF;
  END LOOP;
  RETURN NEW;
END;
$$;
