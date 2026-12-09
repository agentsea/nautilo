import { readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";

const generated = 'ALTER TABLE "reflection_record_semantic_work" ADD COLUMN "narrowed_organizer_question" jsonb;';

// The claim guard parks an older worker once, leaving it free to serve the rest
// of the queue. Updated workers recognize the sentinel and authenticate the receipt.
const guard = `
CREATE FUNCTION public.guard_reflection_narrowed_question() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, public AS $guard$
BEGIN
  IF NEW.generation <> OLD.generation THEN
    NEW.narrowed_organizer_question := NULL;
    RETURN NEW;
  END IF;
  IF OLD.narrowed_organizer_question IS DISTINCT FROM NEW.narrowed_organizer_question AND
    (OLD.narrowed_organizer_question IS NOT NULL OR OLD.state <> 'claimed'
      OR OLD.stage <> 'organization' OR OLD.accepted_model_binding IS NOT NULL
      OR OLD.manual_recovery_id IS NOT NULL OR OLD.organizer_proposal_checkpoint IS NOT NULL) THEN
    RAISE EXCEPTION 'Invalid narrowed Organizer question transition' USING ERRCODE='23514';
  END IF;
  IF OLD.narrowed_organizer_question IS NOT NULL AND NEW.state='claimed'
    AND (OLD.state <> 'claimed' OR OLD.lease_token IS DISTINCT FROM NEW.lease_token)
    AND current_setting('nautilo.reflection_narrowed_questions',true) IS DISTINCT FROM 'v1' THEN
    IF OLD.state='quarantined' THEN
      UPDATE public.reflection_record_semantic_work SET recover_after='9999-12-31T00:00:00Z',
        recovery_policy_version=greatest(OLD.recovery_policy_version,NEW.recovery_policy_version)
        WHERE record_id=OLD.record_id AND generation=OLD.generation;
    ELSIF OLD.state='claimed' THEN
      IF OLD.lease_expires_at > NEW.updated_at THEN RETURN NULL; END IF;
      UPDATE public.reflection_record_semantic_work SET state='checkpointed', claim_generation=NULL,
        lease_token=NULL,lease_expires_at=NULL, next_attempt_at='9999-12-31T00:00:00Z'
        WHERE record_id=OLD.record_id AND generation=OLD.generation;
    ELSE
      UPDATE public.reflection_record_semantic_work SET next_attempt_at='9999-12-31T00:00:00Z'
        WHERE record_id=OLD.record_id AND generation=OLD.generation;
    END IF;
    RETURN NULL;
  END IF;
  RETURN NEW;
END;
$guard$;
--> statement-breakpoint
CREATE TRIGGER reflection_narrowed_question_guard BEFORE UPDATE ON public.reflection_record_semantic_work
FOR EACH ROW WHEN (OLD.narrowed_organizer_question IS NOT NULL OR NEW.narrowed_organizer_question IS NOT NULL)
EXECUTE FUNCTION public.guard_reflection_narrowed_question();
`;

if (import.meta.main) {
  const dir = resolve(import.meta.dir, "../src/migrations");
  const journal = JSON.parse(readFileSync(resolve(dir, "meta/_journal.json"), "utf8")) as { entries: { tag: string }[] };
  const tag = journal.entries.find(entry => /^\d+_narrowed_organizer_question$/u.test(entry.tag))?.tag;
  if (!tag) throw new Error("Generate the narrowed_organizer_question migration first");
  const path = resolve(dir, tag + ".sql");
  const source = readFileSync(path, "utf8").trim();
  const finalized = generated + "\n--> statement-breakpoint" + guard;
  if (source !== finalized.trim()) {
    if (source !== generated) throw new Error("Unexpected narrowed Organizer migration");
    writeFileSync(path, finalized);
  }
}
