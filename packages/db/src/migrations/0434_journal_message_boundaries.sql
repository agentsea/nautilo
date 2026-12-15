-- A session's tool-context revision sees later rows of the SAME multi-row
-- INSERT. A Journal prefix, in contrast, spans sessions and must survive an
-- appended batch. Compare the inserted set to the pre-existing prefix, ignoring conflicts.
DROP TRIGGER invalidate_journal_transcript ON public.sessions;
--> statement-breakpoint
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
    -- Editing the unprocessed tail of an empty, idle Journal has no prepared
    -- summary or job to retire. A canonical edit can still request replay.
    IF TG_TABLE_NAME = 'session_messages' AND TG_OP = 'UPDATE' THEN
      IF OLD.session_id = NEW.session_id AND OLD.created_at = NEW.created_at AND EXISTS (
        SELECT 1 FROM public.room_journal_state s
        WHERE s.room_id = target AND s.last_processed_message_id < OLD.id
          AND s.rebuild_requested_at IS NULL AND s.lease_token IS NULL
          AND NOT EXISTS (SELECT 1 FROM public.room_events WHERE room_id = target)
          AND NOT EXISTS (SELECT 1 FROM public.room_event_rollups WHERE room_id = target)
          AND NOT EXISTS (SELECT 1 FROM public.room_journal_batches WHERE room_id = target)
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
--> statement-breakpoint
CREATE TRIGGER invalidate_journal_transcript AFTER UPDATE OF room_id, owner_id
  ON public.sessions FOR EACH ROW WHEN (
    OLD.room_id IS DISTINCT FROM NEW.room_id OR OLD.owner_id IS DISTINCT FROM NEW.owner_id)
  EXECUTE FUNCTION public.invalidate_journal_transcript();
CREATE TRIGGER invalidate_historical_journal_insert AFTER INSERT ON public.session_messages
  REFERENCING NEW TABLE AS added_messages FOR EACH STATEMENT EXECUTE FUNCTION public.invalidate_journal_transcript();
CREATE TRIGGER invalidate_deleted_journal_message AFTER DELETE ON public.session_messages
  FOR EACH ROW EXECUTE FUNCTION public.invalidate_journal_transcript();
CREATE TRIGGER invalidate_changed_journal_message AFTER UPDATE ON public.session_messages
  FOR EACH ROW WHEN (
    ROW(OLD.id, OLD.session_id, OLD.role, OLD.content, OLD.tool_calls, OLD.tool_name, OLD.created_at, OLD.edit_revision,
        OLD.external_authorship, OLD.transcript_origin, OLD.subthread_room_id, OLD.human_turn_id)
    IS DISTINCT FROM
    ROW(NEW.id, NEW.session_id, NEW.role, NEW.content, NEW.tool_calls, NEW.tool_name, NEW.created_at, NEW.edit_revision,
        NEW.external_authorship, NEW.transcript_origin, NEW.subthread_room_id, NEW.human_turn_id))
  EXECUTE FUNCTION public.invalidate_journal_transcript();
