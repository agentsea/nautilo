CREATE TABLE "room_journal_revisions" (
	"room_id" uuid PRIMARY KEY NOT NULL,
	"revision" uuid DEFAULT gen_random_uuid() NOT NULL,
	"source_transaction" text
);
--> statement-breakpoint
ALTER TABLE "room_journal_revisions" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "room_journal_verified_payloads" (
	"record_id" text PRIMARY KEY NOT NULL,
	"representation_generation" integer NOT NULL,
	"publication_processing_generation" integer NOT NULL,
	CONSTRAINT "room_journal_verified_generation_positive" CHECK ("room_journal_verified_payloads"."representation_generation" > 0),
	CONSTRAINT "room_journal_verified_processing_positive" CHECK ("room_journal_verified_payloads"."publication_processing_generation" > 0)
);
--> statement-breakpoint
ALTER TABLE "room_journal_verified_payloads" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "room_journal_revisions" ADD CONSTRAINT "room_journal_revisions_room_id_rooms_id_fk" FOREIGN KEY ("room_id") REFERENCES "public"."rooms"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "room_journal_verified_payloads" ADD CONSTRAINT "room_journal_verified_payloads_record_id_reflection_records_record_id_fk" FOREIGN KEY ("record_id") REFERENCES "public"."reflection_records"("record_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE POLICY "room_journal_revisions_product_all" ON "room_journal_revisions" AS PERMISSIVE FOR ALL TO "nautilo" USING (true) WITH CHECK (true);--> statement-breakpoint
CREATE POLICY "room_journal_verified_payloads_product_all" ON "room_journal_verified_payloads" AS PERMISSIVE FOR ALL TO "nautilo" USING (true) WITH CHECK (true);
--> statement-breakpoint
-- Drizzle emits the tables and policies. Triggers fence all writers, including
-- imports and maintenance operations outside the foreground server.
ALTER TABLE public.room_journal_revisions FORCE ROW LEVEL SECURITY;
ALTER TABLE public.room_journal_verified_payloads FORCE ROW LEVEL SECURITY;
REVOKE ALL ON public.room_journal_revisions, public.room_journal_verified_payloads
  FROM PUBLIC, nautilo_agent, nautilo_crypto, nautilo_feed_reader;
GRANT SELECT, INSERT, UPDATE ON public.room_journal_revisions TO nautilo;
GRANT SELECT, INSERT, DELETE ON public.room_journal_verified_payloads TO nautilo;
--> statement-breakpoint
-- The existing Message revision trigger excludes ordinary appends and includes
-- backdated inserts, deletes, edits and both sides of a Message move. One
-- generation per transaction covers all physical copies of a logical edit.
CREATE FUNCTION public.invalidate_journal_transcript()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $$
DECLARE
  target uuid;
  changed boolean;
BEGIN
  FOR target IN SELECT DISTINCT id FROM public.rooms
    WHERE id IN (OLD.room_id, NEW.room_id) ORDER BY id
  LOOP
    -- Use the same state-before-revision order as worker publication.
    PERFORM 1 FROM public.room_journal_state WHERE room_id = target FOR UPDATE;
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
  RETURN NULL;
END;
$$;
ALTER FUNCTION public.invalidate_journal_transcript() OWNER TO nautilo;
REVOKE ALL ON FUNCTION public.invalidate_journal_transcript() FROM PUBLIC;
CREATE TRIGGER invalidate_journal_transcript AFTER UPDATE OF message_source_revision, room_id, owner_id
  ON public.sessions FOR EACH ROW WHEN (
    OLD.message_source_revision IS DISTINCT FROM NEW.message_source_revision
    OR OLD.room_id IS DISTINCT FROM NEW.room_id OR OLD.owner_id IS DISTINCT FROM NEW.owner_id)
  EXECUTE FUNCTION public.invalidate_journal_transcript();
--> statement-breakpoint
-- Evict a verified payload in the same statement that changes its coordinates.
-- A later reuse of the same generation cannot resurrect the old proof.
CREATE FUNCTION public.forget_journal_payload()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $$
BEGIN
  DELETE FROM public.room_journal_verified_payloads WHERE record_id = OLD.record_id;
  RETURN NULL;
END;
$$;
ALTER FUNCTION public.forget_journal_payload() OWNER TO nautilo;
REVOKE ALL ON FUNCTION public.forget_journal_payload() FROM PUBLIC;
CREATE TRIGGER forget_journal_payload AFTER UPDATE OR DELETE
  ON public.reflection_record_payload_representations FOR EACH ROW EXECUTE FUNCTION public.forget_journal_payload();
CREATE TRIGGER forget_journal_head AFTER UPDATE OR DELETE
  ON public.reflection_record_payload_representation_heads FOR EACH ROW EXECUTE FUNCTION public.forget_journal_payload();
CREATE TRIGGER forget_journal_publication AFTER UPDATE OR DELETE
  ON public.reflection_record_publications FOR EACH ROW EXECUTE FUNCTION public.forget_journal_payload();
CREATE TRIGGER forget_journal_event AFTER DELETE OR UPDATE OF id, room_id, record_id, source_batch_id,
  batch_local_ordinal, kind, source_message_ids, extractor_version, supersedes_event_id, resolves_event_id,
  native_attached_at, projection_kind, sequence ON public.room_events
  FOR EACH ROW EXECUTE FUNCTION public.forget_journal_payload();
--> statement-breakpoint
-- At commit, advance a separate revision without acquiring worker lease locks.
-- Native Record identity equals the event UUID, so even a block or a successor
-- edge can locate its owner by primary key. Never scan a Room's history.
CREATE FUNCTION public.advance_journal_revision()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $$
DECLARE
  targets uuid[];
  refs text[];
  leaves text[];
BEGIN
  IF TG_ARGV[0] = 'room' THEN
    targets := ARRAY[OLD.room_id, NEW.room_id];
  ELSIF TG_ARGV[0] = 'successor' THEN
    refs := ARRAY[OLD.predecessor_record_id, NEW.predecessor_record_id];
  ELSIF TG_ARGV[0] = 'dependency' THEN
    refs := ARRAY[OLD.parent_record_id, NEW.parent_record_id];
  ELSIF TG_ARGV[0] = 'leaf' THEN
    leaves := ARRAY[OLD.terminal_leaf_handle, NEW.terminal_leaf_handle];
    IF TG_TABLE_NAME = 'reflection_record_authority_blocks' THEN
      refs := ARRAY[OLD.record_id, NEW.record_id];
    END IF;
  ELSE
    refs := ARRAY[OLD.record_id, NEW.record_id];
  END IF;
  IF refs IS NOT NULL THEN
    SELECT array_agg(e.room_id) INTO targets FROM public.room_events e
      WHERE e.id = ANY(ARRAY(SELECT value::uuid FROM unnest(refs) AS ids(value)
        WHERE value ~ '^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$')) AND e.record_id = ANY(refs);
  END IF;
  IF leaves IS NOT NULL THEN
    targets := targets || ARRAY(SELECT r.id FROM public.rooms r
      WHERE r.namespace_id = ANY(ARRAY(SELECT value::uuid FROM unnest(leaves) AS ids(value)
        WHERE value ~ '^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$')));
  END IF;
  INSERT INTO public.room_journal_revisions AS live (room_id, revision)
    SELECT id, md5(id::text || ':' || pg_current_xact_id()::text)::uuid
    FROM public.rooms WHERE id = ANY(targets) ORDER BY id
    ON CONFLICT (room_id) DO UPDATE SET revision = excluded.revision
    WHERE live.revision <> excluded.revision;
  RETURN NULL;
END;
$$;
ALTER FUNCTION public.advance_journal_revision() OWNER TO nautilo;
REVOKE ALL ON FUNCTION public.advance_journal_revision() FROM PUBLIC;
--> statement-breakpoint
CREATE CONSTRAINT TRIGGER advance_journal_revision AFTER INSERT OR UPDATE OR DELETE
  ON public.room_events DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW EXECUTE FUNCTION public.advance_journal_revision('room');
--> statement-breakpoint
CREATE CONSTRAINT TRIGGER advance_journal_revision AFTER INSERT OR UPDATE OR DELETE
  ON public.room_event_rollups DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW EXECUTE FUNCTION public.advance_journal_revision('room');
--> statement-breakpoint
CREATE CONSTRAINT TRIGGER advance_journal_revision AFTER INSERT OR UPDATE OR DELETE
  ON public.room_journal_batches DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW EXECUTE FUNCTION public.advance_journal_revision('room');
--> statement-breakpoint
CREATE CONSTRAINT TRIGGER advance_journal_revision AFTER INSERT OR UPDATE OR DELETE
  ON public.room_members DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW EXECUTE FUNCTION public.advance_journal_revision('room');
--> statement-breakpoint
CREATE CONSTRAINT TRIGGER advance_journal_revision AFTER INSERT OR UPDATE OR DELETE
  ON public.reflection_record_authority_blocks DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW EXECUTE FUNCTION public.advance_journal_revision('leaf');
--> statement-breakpoint
CREATE CONSTRAINT TRIGGER advance_journal_revision AFTER INSERT OR UPDATE OR DELETE
  ON public.reflection_authority_cutoffs DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW EXECUTE FUNCTION public.advance_journal_revision('leaf');
--> statement-breakpoint
CREATE CONSTRAINT TRIGGER advance_journal_revision AFTER INSERT OR UPDATE OR DELETE
  ON public.reflection_record_successors DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW EXECUTE FUNCTION public.advance_journal_revision('successor');
--> statement-breakpoint
CREATE CONSTRAINT TRIGGER advance_journal_revision AFTER INSERT OR UPDATE OR DELETE
  ON public.reflection_record_dependencies DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW EXECUTE FUNCTION public.advance_journal_revision('dependency');
--> statement-breakpoint
CREATE CONSTRAINT TRIGGER advance_journal_revision AFTER INSERT OR UPDATE OR DELETE
  ON public.reflection_records DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW EXECUTE FUNCTION public.advance_journal_revision('record');
--> statement-breakpoint
CREATE CONSTRAINT TRIGGER advance_journal_revision AFTER INSERT OR UPDATE OR DELETE
  ON public.reflection_record_payload_representations DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW EXECUTE FUNCTION public.advance_journal_revision('record');
--> statement-breakpoint
CREATE CONSTRAINT TRIGGER advance_journal_revision AFTER INSERT OR UPDATE OR DELETE
  ON public.reflection_record_payload_representation_heads DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW EXECUTE FUNCTION public.advance_journal_revision('record');
--> statement-breakpoint
CREATE CONSTRAINT TRIGGER advance_journal_revision AFTER INSERT OR UPDATE OR DELETE
  ON public.reflection_record_publications DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW EXECUTE FUNCTION public.advance_journal_revision('record');
--> statement-breakpoint
CREATE CONSTRAINT TRIGGER advance_journal_revision AFTER INSERT OR UPDATE OR DELETE
  ON public.reflection_record_authority_closure DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW EXECUTE FUNCTION public.advance_journal_revision('record');
--> statement-breakpoint
CREATE CONSTRAINT TRIGGER advance_journal_revision AFTER INSERT OR UPDATE OR DELETE
  ON public.reflection_record_authority_projections DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW EXECUTE FUNCTION public.advance_journal_revision('record');
--> statement-breakpoint
CREATE CONSTRAINT TRIGGER advance_journal_revision AFTER INSERT OR UPDATE OR DELETE
  ON public.reflection_record_authority_alternatives DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW EXECUTE FUNCTION public.advance_journal_revision('record');
--> statement-breakpoint
CREATE CONSTRAINT TRIGGER advance_journal_revision AFTER INSERT OR UPDATE OR DELETE
  ON public.reflection_record_authority_reconciliations DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW EXECUTE FUNCTION public.advance_journal_revision('record');
