import { readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { REFLECTION_RECORD_COLLECTION_LIMITS } from "../src/schema/reflection-records";

const generated = 'ALTER TABLE "reflection_authority_cutoffs" ADD COLUMN "requires_attachment_check" boolean DEFAULT false NOT NULL;';
const separator = "\n--> statement-breakpoint\n";

// The trigger records no Memory ID. The worker verifies the exact edges from
// authenticated evidence. Retain this obligation across newer membership
// changes and failed device attempts, even after the fan-out cursor drains.
const statements = [
  `CREATE FUNCTION public.track_reflection_attachment_change()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $$
BEGIN
  IF TG_OP = 'UPDATE' AND (OLD.namespace_id, OLD.memory_id) IS NOT DISTINCT FROM
      (NEW.namespace_id, NEW.memory_id) THEN RETURN NEW; END IF;
  IF TG_OP <> 'INSERT' THEN
    INSERT INTO public.reflection_authority_cutoffs (terminal_leaf_handle, requires_attachment_check)
      VALUES (OLD.namespace_id::text, true)
      ON CONFLICT (terminal_leaf_handle) DO UPDATE SET requires_attachment_check = true;
    PERFORM public.invalidate_reflection_authority(OLD.namespace_id::text, ${REFLECTION_RECORD_COLLECTION_LIMITS.repairPageMaximum});
  END IF;
  IF TG_OP <> 'DELETE' AND EXISTS (
    SELECT 1 FROM public.reflection_authority_cutoffs cutoff
      WHERE cutoff.terminal_leaf_handle = NEW.namespace_id::text AND cutoff.requires_attachment_check
  ) THEN
    -- Reattachment can make held work eligible without a semantic job.
    PERFORM public.invalidate_reflection_authority(NEW.namespace_id::text, ${REFLECTION_RECORD_COLLECTION_LIMITS.repairPageMaximum});
  END IF;
  RETURN coalesce(NEW, OLD);
END;
$$;`,
  "ALTER FUNCTION public.track_reflection_attachment_change() OWNER TO nautilo;",
  "REVOKE ALL ON FUNCTION public.track_reflection_attachment_change() FROM PUBLIC, nautilo_agent, nautilo_crypto, nautilo_feed_reader;",
  "DROP TRIGGER authority_cutoff_memory_namespaces_after ON public.memory_namespaces;",
  `CREATE TRIGGER authority_cutoff_memory_namespaces_after
AFTER INSERT OR DELETE OR UPDATE OF namespace_id, memory_id ON public.memory_namespaces
FOR EACH ROW EXECUTE FUNCTION public.track_reflection_attachment_change();`,
];

export function finalizeReflectionAttachmentCheck(source: string): string {
  const finalized = [generated, ...statements].join(separator) + "\n";
  if (source.trim() !== generated && source.trim() !== finalized.trim()) {
    throw new Error("Expected the generated Reflection attachment-check migration");
  }
  return finalized;
}

if (import.meta.main) {
  const root = resolve(import.meta.dir, "../src/migrations");
  const journal = JSON.parse(readFileSync(resolve(root, "meta/_journal.json"), "utf8")) as { entries: { tag: string }[] };
  const tag = journal.entries.find(entry => /^\d+_reflection_attachment_check$/u.test(entry.tag))?.tag;
  if (!tag) throw new Error("Generate the Reflection attachment check migration first");
  const path = resolve(root, tag + ".sql");
  const source = readFileSync(path, "utf8");
  const finalized = finalizeReflectionAttachmentCheck(source);
  if (source !== finalized) writeFileSync(path, finalized);
}
