ALTER TABLE "reflection_authority_cutoffs" ADD COLUMN "requires_attachment_check" boolean DEFAULT false NOT NULL;
--> statement-breakpoint
CREATE FUNCTION public.track_reflection_attachment_change()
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
  IF TG_OP <> 'DELETE' AND EXISTS (
    SELECT 1 FROM public.reflection_authority_cutoffs cutoff
      WHERE cutoff.terminal_leaf_handle = NEW.namespace_id::text AND cutoff.requires_attachment_check
  ) THEN
    -- Reattachment can make held work eligible without a semantic job.
    PERFORM public.invalidate_reflection_authority(NEW.namespace_id::text, 256);
  END IF;
  RETURN coalesce(NEW, OLD);
END;
$$;
--> statement-breakpoint
ALTER FUNCTION public.track_reflection_attachment_change() OWNER TO nautilo;
--> statement-breakpoint
REVOKE ALL ON FUNCTION public.track_reflection_attachment_change() FROM PUBLIC, nautilo_agent, nautilo_crypto, nautilo_feed_reader;
--> statement-breakpoint
DROP TRIGGER authority_cutoff_memory_namespaces_after ON public.memory_namespaces;
--> statement-breakpoint
CREATE TRIGGER authority_cutoff_memory_namespaces_after
AFTER INSERT OR DELETE OR UPDATE OF namespace_id, memory_id ON public.memory_namespaces
FOR EACH ROW EXECUTE FUNCTION public.track_reflection_attachment_change();
