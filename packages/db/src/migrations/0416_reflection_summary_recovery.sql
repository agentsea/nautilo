CREATE TABLE "reflection_summary_recoveries" (
	"recovery_id" uuid PRIMARY KEY NOT NULL,
	"record_id" text NOT NULL,
	"source_generation" integer NOT NULL,
	"sibling_id" text NOT NULL,
	"sibling_generation" integer NOT NULL,
	"usage_event_id" uuid NOT NULL,
	"original_binding" jsonb NOT NULL,
	"charge_fingerprint" text NOT NULL,
	"source_fingerprint" text NOT NULL,
	"service_model_id" text NOT NULL,
	"authorized_by" uuid NOT NULL,
	"observed_through" timestamp with time zone NOT NULL,
	"authorized_at" timestamp with time zone NOT NULL,
	CONSTRAINT "reflection_summary_recoveries_usage_event_id_unique" UNIQUE("usage_event_id"),
	CONSTRAINT "reflection_summary_recovery_target" UNIQUE("record_id","source_generation"),
	CONSTRAINT "reflection_summary_recovery_shape" CHECK (("reflection_summary_recoveries"."record_id" <> "reflection_summary_recoveries"."sibling_id"
    AND "reflection_summary_recoveries"."source_generation" > 0 AND "reflection_summary_recoveries"."sibling_generation" > 0
    AND "reflection_summary_recoveries"."observed_through" <= "reflection_summary_recoveries"."authorized_at"
    AND "reflection_summary_recoveries"."source_fingerprint" ~ '^[0-9a-f]{64}$' AND "reflection_summary_recoveries"."charge_fingerprint" ~ '^[0-9a-f]{64}$'
    AND length(trim("reflection_summary_recoveries"."service_model_id")) > 0 AND "reflection_summary_recoveries"."original_binding"->>'kind' = 'service'
    AND "reflection_summary_recoveries"."original_binding"->>'role' = 'memoryReflection'
    AND "reflection_summary_recoveries"."original_binding"->>'inputCommitment' ~ '^hmac-sha256:[A-Za-z0-9_-]{43}$') IS TRUE)
);
--> statement-breakpoint
ALTER TABLE "reflection_summary_recoveries" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE POLICY "reflection_summary_recovery_read" ON "reflection_summary_recoveries" AS PERMISSIVE FOR SELECT TO "nautilo" USING (true);--> statement-breakpoint
CREATE POLICY "reflection_summary_recovery_insert" ON "reflection_summary_recoveries" AS PERMISSIVE FOR INSERT TO "nautilo" WITH CHECK (true);
--> statement-breakpoint
CREATE FUNCTION public.guard_reflection_summary_spend() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog AS $$
DECLARE grant_id uuid;
BEGIN
  SELECT recovery_id INTO grant_id FROM public.reflection_summary_recoveries
    WHERE record_id=NEW.record_id AND source_generation=NEW.generation-1;
  IF FOUND AND (NEW.manual_recovery_id IS DISTINCT FROM grant_id
    OR current_setting('nautilo.verified_summary_recovery',true) IS DISTINCT FROM grant_id::text) THEN
    RAISE EXCEPTION 'Reflection summary recovery requires verified singleton evidence' USING ERRCODE='23514';
  END IF;
  RETURN NEW;
END;
$$;
--> statement-breakpoint
CREATE TRIGGER reflection_summary_recovery_spend BEFORE UPDATE OF manual_recovery_spent_at ON public.reflection_record_semantic_work
FOR EACH ROW WHEN (NEW.manual_recovery_spent_at IS NOT NULL AND OLD.manual_recovery_spent_at IS DISTINCT FROM NEW.manual_recovery_spent_at)
EXECUTE FUNCTION public.guard_reflection_summary_spend();
--> statement-breakpoint
CREATE FUNCTION public.reject_reflection_summary_recovery_mutation() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog AS $$
BEGIN
  RAISE EXCEPTION 'Reflection summary recovery evidence is immutable' USING ERRCODE='23514';
END;
$$;
--> statement-breakpoint
CREATE TRIGGER reflection_summary_recovery_immutable BEFORE UPDATE OR DELETE OR TRUNCATE ON public.reflection_summary_recoveries
FOR EACH STATEMENT EXECUTE FUNCTION public.reject_reflection_summary_recovery_mutation();
--> statement-breakpoint
REVOKE ALL ON TABLE public.reflection_summary_recoveries FROM PUBLIC, nautilo, nautilo_agent, nautilo_crypto;
--> statement-breakpoint
GRANT SELECT, INSERT ON TABLE public.reflection_summary_recoveries TO nautilo;
