-- Keep the assessment DDL and canonical migration ledger INSERT atomic.
BEGIN;
--> statement-breakpoint
CREATE TABLE "reflection_record_fresh_assessments" (
	"recovery_id" uuid PRIMARY KEY NOT NULL,
	"record_id" text NOT NULL,
	"source_generation" integer NOT NULL,
	"fresh_generation" integer NOT NULL,
	"original_binding" jsonb NOT NULL,
	"original_state" text NOT NULL,
	"original_reason" text NOT NULL,
	"observed_family" jsonb NOT NULL,
	"usage_event_id" uuid NOT NULL,
	"original_charge" jsonb NOT NULL,
	"source_fingerprint" text NOT NULL,
	"authorized_by" uuid NOT NULL,
	"observed_through" timestamp with time zone NOT NULL,
	"authorized_at" timestamp with time zone NOT NULL,
	CONSTRAINT "reflection_fresh_assessment_target" UNIQUE("record_id","source_generation"),
	CONSTRAINT "reflection_fresh_assessment_generations" CHECK ("reflection_record_fresh_assessments"."source_generation" > 0 AND "reflection_record_fresh_assessments"."fresh_generation" = "reflection_record_fresh_assessments"."source_generation" + 1),
	CONSTRAINT "reflection_fresh_assessment_shape" CHECK ((
      "reflection_record_fresh_assessments"."source_fingerprint" ~ '^[0-9a-f]{64}$' AND "reflection_record_fresh_assessments"."observed_through" <= "reflection_record_fresh_assessments"."authorized_at"
      AND jsonb_typeof("reflection_record_fresh_assessments"."original_binding") = 'object' AND "reflection_record_fresh_assessments"."original_binding"->'version' = '1'::jsonb
      AND "reflection_record_fresh_assessments"."original_binding"->>'kind' = 'service' AND "reflection_record_fresh_assessments"."original_binding"->>'role' = 'memoryReflection'
      AND jsonb_typeof("reflection_record_fresh_assessments"."original_binding"->'modelId') = 'string' AND length(trim("reflection_record_fresh_assessments"."original_binding"->>'modelId')) > 0
      AND "reflection_record_fresh_assessments"."original_binding"->>'inputCommitment' ~ '^hmac-sha256:[A-Za-z0-9_-]{43}$'
      AND ("reflection_record_fresh_assessments"."original_binding" - ARRAY['version','kind','role','modelId','inputCommitment']) = '{}'::jsonb
      AND jsonb_typeof("reflection_record_fresh_assessments"."original_charge") = 'object'
      AND "reflection_record_fresh_assessments"."original_charge" ?& ARRAY['operationId','provider','route','providerRequestId','modelId','actualCostUsd','settledAtEpochSeconds']
      AND ("reflection_record_fresh_assessments"."original_charge" - ARRAY['operationId','provider','route','providerRequestId','modelId','actualCostUsd','settledAtEpochSeconds']) = '{}'::jsonb
      AND NOT jsonb_path_exists("reflection_record_fresh_assessments"."original_charge", '$.* ? (@.type() != "string" || @ == "")')
      AND "reflection_record_fresh_assessments"."original_charge"->>'operationId' = ('reflection:' || ("reflection_record_fresh_assessments"."original_binding"->>'inputCommitment') || ':primary')
      AND "reflection_record_fresh_assessments"."original_charge"->>'modelId' = "reflection_record_fresh_assessments"."original_binding"->>'modelId'
      AND "reflection_record_fresh_assessments"."original_charge"->>'actualCostUsd' ~ '^[0-9]+([.][0-9]+)?$'
      AND "reflection_record_fresh_assessments"."original_charge"->>'settledAtEpochSeconds' ~ '^[0-9]+([.][0-9]+)?$'
      AND jsonb_typeof("reflection_record_fresh_assessments"."observed_family") = 'array' AND jsonb_array_length("reflection_record_fresh_assessments"."observed_family") BETWEEN 2 AND 8
      AND NOT jsonb_path_exists("reflection_record_fresh_assessments"."observed_family", '$[*] ? (@.type() != "object" || !exists(@.recordRef) || @.recordRef.type() != "string" || @.recordRef == "" || !exists(@.generation) || @.generation.type() != "number" || @.generation < 1 || !exists(@.state) || (@.state != "quarantined" && @.state != "complete") || !exists(@.reason) || (@.reason != "authority_unavailable" && @.reason != "provider_outcome_unknown" && @.reason != "completed" && @.reason != "already_covered" && @.reason != "record_lifecycle_obsolete"))')
      AND NOT jsonb_path_exists("reflection_record_fresh_assessments"."observed_family", '$[*].keyvalue() ? (@.key != "recordRef" && @.key != "generation" && @.key != "state" && @.key != "reason")')
      AND "reflection_record_fresh_assessments"."observed_family" @> jsonb_build_array(jsonb_build_object('recordRef',"reflection_record_fresh_assessments"."record_id",'generation',"reflection_record_fresh_assessments"."source_generation",'state',"reflection_record_fresh_assessments"."original_state",'reason',"reflection_record_fresh_assessments"."original_reason"))
      AND (("reflection_record_fresh_assessments"."original_state" = 'complete' AND "reflection_record_fresh_assessments"."original_reason" = 'provider_outcome_unknown')
        OR ("reflection_record_fresh_assessments"."original_state" = 'quarantined' AND "reflection_record_fresh_assessments"."original_reason" = 'authority_unavailable'))) IS TRUE)
);
--> statement-breakpoint
ALTER TABLE "reflection_record_fresh_assessments" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "reflection_record_semantic_work" DROP CONSTRAINT "reflection_record_semantic_work_failure_detail_coherent";--> statement-breakpoint
CREATE INDEX "idx_reflection_fresh_assessment_diagnostics" ON "reflection_record_semantic_work" USING btree ("record_id") WHERE
      "reflection_record_semantic_work"."stage"='organization' AND "reflection_record_semantic_work"."change_reason"='created' AND "reflection_record_semantic_work"."lease_token" IS NULL
      AND "reflection_record_semantic_work"."organizer_proposal_checkpoint" IS NULL AND (
        ("reflection_record_semantic_work"."accepted_model_binding"->>'kind'='service' AND (
          ("reflection_record_semantic_work"."state"='quarantined' AND "reflection_record_semantic_work"."failure_code"='authority_unavailable')
          OR ("reflection_record_semantic_work"."state"='complete' AND "reflection_record_semantic_work"."completed_generation"="reflection_record_semantic_work"."generation"
            AND "reflection_record_semantic_work"."completion_outcome"='provider_outcome_unknown')))
        OR ("reflection_record_semantic_work"."manual_recovery_id" IS NOT NULL AND "reflection_record_semantic_work"."state"='quarantined'));--> statement-breakpoint
ALTER TABLE "reflection_record_semantic_work" ADD CONSTRAINT "reflection_record_semantic_work_failure_detail_coherent" CHECK ("reflection_record_semantic_work"."failure_detail" is null
        or (
          "reflection_record_semantic_work"."state" in ('deferred', 'quarantined')
          and "reflection_record_semantic_work"."failure_detail" in (
            'candidate_projection_stale', 'candidate_rank_timeout', 'candidate_rank_storage_unavailable', 'candidate_topology_timeout', 'candidate_topology_storage_unavailable', 'candidate_topology_capacity_exceeded', 'candidate_fence_stale', 'candidate_fence_timeout', 'candidate_fence_storage_unavailable', 'candidate_record_changed', 'candidate_selection_invalid', 'parent_conflict_capacity_exceeded', 'parent_conflict_storage_unavailable', 'publication_source_unavailable', 'publication_evidence_unavailable', 'assessment_requires_organizer', 'publication_validation_unavailable', 'publication_budget_exhausted', 'publication_integrity_unavailable', 'publication_repository_rejected', 'publication_unexpected_exception', 'publication_record_already_exists', 'publication_invalid_record_shape', 'publication_child_unavailable', 'publication_child_parent_changed', 'publication_height_mismatch', 'publication_ancestor_cycle', 'publication_predecessor_changed', 'publication_successor_changed', 'publication_plan_stale', 'publication_authority_fence_stale', 'publication_plan_invalid', 'publication_memory_fence_unavailable', 'publication_access_audience_unavailable', 'publication_legacy_leaf_unavailable', 'publication_input_access_audience_unavailable', 'publication_output_access_audience_unavailable', 'publication_revalidation_access_audience_unavailable', 'publication_source_authority_unavailable', 'publication_incomplete', 'unexpected_authority_stage_failure', 'unexpected_search_projection_stage_failure', 'unexpected_dependency_loss_stage_failure', 'unexpected_candidate_stage_failure', 'unexpected_model_invocation_failure', 'unexpected_proposal_validation_failure', 'unexpected_publication_stage_failure', 'unexpected_work_mutation_failure'
          )
        ));--> statement-breakpoint
CREATE POLICY "reflection_record_fresh_assessments_product_all" ON "reflection_record_fresh_assessments" AS PERMISSIVE FOR ALL TO "nautilo" USING (true) WITH CHECK (true);
--> statement-breakpoint
-- Immutable fresh Reflection assessments
ALTER TABLE public.reflection_record_fresh_assessments FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE FUNCTION public.reflection_fresh_assessment_immutable() RETURNS trigger
LANGUAGE plpgsql SET search_path=pg_catalog AS $$
BEGIN
  RAISE EXCEPTION 'Reflection fresh assessment is immutable' USING ERRCODE='42501';
END;
$$;
--> statement-breakpoint
CREATE TRIGGER reflection_fresh_assessment_immutable BEFORE UPDATE OR DELETE OR TRUNCATE
ON public.reflection_record_fresh_assessments FOR EACH STATEMENT
EXECUTE FUNCTION public.reflection_fresh_assessment_immutable();
--> statement-breakpoint
CREATE FUNCTION public.reflection_fresh_assessment_worker_guard() RETURNS trigger
LANGUAGE plpgsql SET search_path=pg_catalog AS $$
DECLARE
  grant_id uuid;
  claiming boolean := false;
BEGIN
  IF TG_OP='UPDATE' THEN
    claiming := (NEW.state='claimed' AND (OLD.state<>'claimed' OR NEW.lease_token IS DISTINCT FROM OLD.lease_token));
  END IF;
  SELECT recovery_id INTO grant_id FROM public.reflection_record_fresh_assessments
    WHERE record_id=NEW.record_id AND source_generation=NEW.generation-1;
  IF grant_id IS NULL THEN RETURN NEW; END IF;
  IF NEW.manual_recovery_id IS DISTINCT FROM grant_id THEN
    RAISE EXCEPTION 'Reflection fresh assessment grant changed' USING ERRCODE='23514';
  END IF;
  IF claiming AND current_setting('nautilo.reflection_assessment_claims',true) IS DISTINCT FROM 'v1' THEN
    -- The old worker has already picked this due/expired row. Revoke any
    -- expired token and park it once, so its next scan serves other Records.
    IF OLD.state='quarantined' THEN
      UPDATE public.reflection_record_semantic_work SET recover_after='9999-12-31T00:00:00Z',
        recovery_policy_version=greatest(OLD.recovery_policy_version,NEW.recovery_policy_version)
        WHERE record_id=OLD.record_id AND generation=OLD.generation;
    ELSIF OLD.state='claimed' THEN
      IF OLD.lease_expires_at > NEW.updated_at THEN RETURN NULL; END IF;
      UPDATE public.reflection_record_semantic_work SET state='due', claim_generation=NULL,
        lease_token=NULL,lease_expires_at=NULL, next_attempt_at='9999-12-31T00:00:00Z'
        WHERE record_id=OLD.record_id AND generation=OLD.generation;
    ELSE
      UPDATE public.reflection_record_semantic_work SET next_attempt_at='9999-12-31T00:00:00Z'
        WHERE record_id=OLD.record_id AND generation=OLD.generation;
    END IF;
    RETURN NULL;
  END IF;
  IF NEW.manual_recovery_spent_at IS NOT NULL OR NEW.accepted_model_binding IS NOT NULL
     OR NEW.accepted_model_binding_generation IS NOT NULL THEN
    RAISE EXCEPTION 'Reflection fresh assessment cannot bind or spend a model attempt' USING ERRCODE='23514';
  END IF;
  RETURN NEW;
END;
$$;
--> statement-breakpoint
CREATE TRIGGER reflection_fresh_assessment_worker_guard BEFORE UPDATE ON public.reflection_record_semantic_work
FOR EACH ROW WHEN (((NEW.manual_recovery_id IS NOT NULL OR OLD.manual_recovery_id IS NOT NULL) AND (
  (NEW.state='claimed' AND (OLD.state<>'claimed' OR NEW.lease_token IS DISTINCT FROM OLD.lease_token))
  OR (OLD.generation=NEW.generation AND OLD.manual_recovery_id IS DISTINCT FROM NEW.manual_recovery_id)))
  OR OLD.manual_recovery_spent_at IS DISTINCT FROM NEW.manual_recovery_spent_at
  OR OLD.accepted_model_binding IS DISTINCT FROM NEW.accepted_model_binding
  OR OLD.accepted_model_binding_generation IS DISTINCT FROM NEW.accepted_model_binding_generation)
EXECUTE FUNCTION public.reflection_fresh_assessment_worker_guard();
--> statement-breakpoint
CREATE TRIGGER reflection_fresh_assessment_insert_guard BEFORE INSERT ON public.reflection_record_semantic_work
FOR EACH ROW WHEN (NEW.generation>1 OR NEW.accepted_model_binding IS NOT NULL OR NEW.manual_recovery_spent_at IS NOT NULL)
EXECUTE FUNCTION public.reflection_fresh_assessment_worker_guard();
--> statement-breakpoint
REVOKE ALL ON TABLE public.reflection_record_fresh_assessments FROM PUBLIC, nautilo, nautilo_agent, nautilo_crypto;
--> statement-breakpoint
GRANT SELECT, INSERT ON TABLE public.reflection_record_fresh_assessments TO nautilo;
