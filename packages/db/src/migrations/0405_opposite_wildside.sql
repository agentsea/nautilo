CREATE TABLE "reflection_record_cold_proof_cells" (
	"root_record_id" text NOT NULL,
	"generation" integer NOT NULL,
	"kind" text NOT NULL,
	"cell_key" text NOT NULL,
	"sealed_value" "bytea" NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	CONSTRAINT "reflection_record_cold_proof_cells_root_record_id_generation_kind_cell_key_pk" PRIMARY KEY("root_record_id","generation","kind","cell_key"),
	CONSTRAINT "reflection_record_cold_proof_generation_positive" CHECK ("reflection_record_cold_proof_cells"."generation" > 0)
);
--> statement-breakpoint
ALTER TABLE "reflection_record_cold_proof_cells" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "reflection_record_cold_proof_cells" ADD CONSTRAINT "reflection_record_cold_proof_cells_root_record_id_reflection_record_semantic_work_record_id_fk" FOREIGN KEY ("root_record_id") REFERENCES "public"."reflection_record_semantic_work"("record_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "idx_reflection_record_cold_proof_expiry" ON "reflection_record_cold_proof_cells" USING btree ("expires_at");--> statement-breakpoint
CREATE POLICY "reflection_record_cold_proof_cells_product_all" ON "reflection_record_cold_proof_cells" AS PERMISSIVE FOR ALL TO "nautilo" USING (true) WITH CHECK (true);
--> statement-breakpoint
REVOKE ALL ON TABLE "reflection_record_cold_proof_cells" FROM PUBLIC, "nautilo_agent", "nautilo_crypto";
--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE "reflection_record_cold_proof_cells" TO "nautilo";
