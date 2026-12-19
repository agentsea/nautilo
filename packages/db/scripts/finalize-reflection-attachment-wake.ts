import { readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { REFLECTION_RECORD_COLLECTION_LIMITS } from "../src/schema/reflection-records";

// A detach revokes access at once. An insert can only restore access. Serialize
// with the permission worker, then wake only on an exact unresolved attachment.
// The digest is a scheduling hint. Neither a hit nor a collision grants access.
const wake = `CREATE OR REPLACE FUNCTION public.track_reflection_attachment_change()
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
  IF TG_OP <> 'DELETE' THEN
    -- A concurrent denial inserts a closure and writes this same fence.
    -- Leave both the expansion cursor and the foreground budget untouched.
    UPDATE public.reflection_authority_cutoffs SET requires_attachment_check = requires_attachment_check
      WHERE terminal_leaf_handle = NEW.namespace_id::text;
    IF EXISTS (
      SELECT 1 FROM public.reflection_record_authority_projections p
      WHERE p.current AND p.missing_attachment_key = sha256(uuid_send(NEW.memory_id) || uuid_send(NEW.namespace_id))
    ) THEN
      PERFORM public.invalidate_reflection_authority(NEW.namespace_id::text, ${REFLECTION_RECORD_COLLECTION_LIMITS.repairPageMaximum});
    END IF;
  END IF;
  RETURN coalesce(NEW, OLD);
END;
$$;`;

export function finalizeReflectionAttachmentWake(source: string) {
  const schema = source.split("\n--> statement-breakpoint\nCREATE OR REPLACE FUNCTION")[0]!;
  if (!schema.startsWith('ALTER TABLE "reflection_record_authority_projections" ADD COLUMN "missing_attachment_key"')
    || !schema.includes('CREATE INDEX "idx_reflection_missing_attachment"')
    || !schema.includes('ADD CONSTRAINT "reflection_missing_attachment_key_size"')) throw new Error("Unexpected attachment schema");
  return schema.trimEnd() + "\n--> statement-breakpoint\n" + wake + "\n";
}

if (import.meta.main) {
  const file = resolve(import.meta.dir, "../src/migrations/0430_reflection_attachment_wake.sql");
  writeFileSync(file, finalizeReflectionAttachmentWake(readFileSync(file, "utf8")));
}
