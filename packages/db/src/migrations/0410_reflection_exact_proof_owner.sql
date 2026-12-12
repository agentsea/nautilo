ALTER TABLE "reflection_record_cold_proof_cells" ADD COLUMN "proof_target_key" text;--> statement-breakpoint
ALTER TABLE "reflection_record_cold_proof_cells" ADD COLUMN "proof_owner_until" timestamp with time zone;--> statement-breakpoint
CREATE UNIQUE INDEX "uq_reflection_cold_proof_owner" ON "reflection_record_cold_proof_cells" USING btree ("proof_target_key") WHERE "reflection_record_cold_proof_cells"."proof_target_key" is not null;--> statement-breakpoint
ALTER TABLE "reflection_record_cold_proof_cells" ADD CONSTRAINT "reflection_cold_proof_owner_manifest" CHECK (
      ("reflection_record_cold_proof_cells"."proof_target_key" is null and "reflection_record_cold_proof_cells"."proof_owner_until" is null)
      or ("reflection_record_cold_proof_cells"."proof_target_key" is not null and "reflection_record_cold_proof_cells"."proof_owner_until" is not null
        and "reflection_record_cold_proof_cells"."kind" = 'state' and "reflection_record_cold_proof_cells"."cell_key" = 'manifest'));