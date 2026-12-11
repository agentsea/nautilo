ALTER TABLE "reflection_record_authority_projections" ADD COLUMN "missing_attachment_key" "bytea";--> statement-breakpoint
CREATE INDEX "idx_reflection_missing_attachment" ON "reflection_record_authority_projections" USING btree ("missing_attachment_key") WHERE "reflection_record_authority_projections"."current" and "reflection_record_authority_projections"."missing_attachment_key" is not null;--> statement-breakpoint
ALTER TABLE "reflection_record_authority_projections" ADD CONSTRAINT "reflection_missing_attachment_key_size" CHECK ("reflection_record_authority_projections"."missing_attachment_key" is null or octet_length("reflection_record_authority_projections"."missing_attachment_key") = 32);
--> statement-breakpoint
CREATE OR REPLACE FUNCTION public.track_reflection_attachment_change()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $$
BEGIN
  IF TG_OP = 'UPDATE' AND (OLD.namespace_id, OLD.memory_id) IS NOT DISTINCT FROM
      (NEW.namespace_id, NEW.memory_id) THEN RETURN NEW; END IF;
  IF TG_OP <> 'INSERT' THEN
    INSERT INTO public.reflection_authority_cutoffs (terminal_leaf_handle, requires_attachment_check)
      VALUES (OLD.namespace_id::text, true)
      ON CONFLICT (terminal_leaf_handle) DO UPDATE SET requires_attachment_check = true;
    PERFORM public.invalidate_reflection_authority(OLD.namespace_id::text, 256);
  END IF;
  IF TG_OP <> 'DELETE' THEN
    -- A concurrent denial inserts a closure and writes this same fence.
    -- Leave both the expansion cursor and the foreground budget untouched.
    UPDATE public.reflection_authority_cutoffs SET requires_attachment_check = requires_attachment_check
      WHERE terminal_leaf_handle = NEW.namespace_id::text;
    IF EXISTS (
      SELECT 1 FROM public.reflection_record_authority_projections p
      WHERE p.current AND p.missing_attachment_key = sha256(uuid_send(NEW.memory_id) || uuid_send(NEW.namespace_id))
    ) THEN
      PERFORM public.invalidate_reflection_authority(NEW.namespace_id::text, 256);
    END IF;
  END IF;
  RETURN coalesce(NEW, OLD);
END;
$$;
