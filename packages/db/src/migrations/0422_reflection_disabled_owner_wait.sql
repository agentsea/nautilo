ALTER TABLE "reflection_record_semantic_work" DROP CONSTRAINT "reflection_record_semantic_work_waiting_reason_coherent";--> statement-breakpoint
ALTER TABLE "reflection_record_semantic_work" ADD CONSTRAINT "reflection_record_semantic_work_waiting_reason_coherent" CHECK ("reflection_record_semantic_work"."waiting_reason" is null
        or (
          "reflection_record_semantic_work"."state" in ('due', 'checkpointed', 'deferred')
          and "reflection_record_semantic_work"."waiting_reason" in ('authority', 'search_projection', 'provider', 'capacity', 'source_owner_disabled')
        ));