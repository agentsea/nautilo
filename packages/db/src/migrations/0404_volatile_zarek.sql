CREATE TABLE "memory_review_effect_deliveries" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"receipt_id" uuid NOT NULL,
	"sequence" integer NOT NULL,
	"effect_id" text NOT NULL,
	"claim_id" uuid,
	"lease_until" timestamp with time zone,
	"retry_at" timestamp with time zone,
	"attempt_count" integer DEFAULT 0 NOT NULL,
	"delivered_at" timestamp with time zone,
	"last_failure_code" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "memory_review_effect_receipt_sequence" UNIQUE("receipt_id","sequence"),
	CONSTRAINT "memory_review_effect_identity" UNIQUE("effect_id"),
	CONSTRAINT "memory_review_effect_sequence_nonnegative" CHECK ("memory_review_effect_deliveries"."sequence" >= 0)
);
--> statement-breakpoint
ALTER TABLE "memory_review_effect_deliveries" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "memory_recovery_deferred_items" (
	"request_id" uuid NOT NULL,
	"processor" text NOT NULL,
	"candidate" text NOT NULL,
	"after" text,
	"retry_at" timestamp with time zone,
	CONSTRAINT "memory_recovery_deferred_items_request_id_processor_candidate_pk" PRIMARY KEY("request_id","processor","candidate")
);
--> statement-breakpoint
ALTER TABLE "memory_recovery_deferred_items" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "memory_review_turns" ADD COLUMN "hold_fingerprint" text;--> statement-breakpoint
ALTER TABLE "memory_review_turns" ADD COLUMN "failure_count" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "memory_review_effect_deliveries" ADD CONSTRAINT "memory_review_effect_deliveries_receipt_id_memory_review_receipts_id_fk" FOREIGN KEY ("receipt_id") REFERENCES "public"."memory_review_receipts"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "memory_recovery_deferred_items" ADD CONSTRAINT "memory_recovery_deferred_items_request_id_memory_recovery_runs_id_fk" FOREIGN KEY ("request_id") REFERENCES "public"."memory_recovery_runs"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "memory_review_effect_claim_idx" ON "memory_review_effect_deliveries" USING btree ("delivered_at","retry_at","lease_until","created_at");--> statement-breakpoint
CREATE INDEX "memory_recovery_deferred_due" ON "memory_recovery_deferred_items" USING btree ("request_id","processor","retry_at");--> statement-breakpoint
CREATE POLICY "memory_review_effect_deliveries_product" ON "memory_review_effect_deliveries" AS PERMISSIVE FOR ALL TO "nautilo" USING (true) WITH CHECK (true);--> statement-breakpoint
CREATE POLICY "memory_recovery_deferred_product" ON "memory_recovery_deferred_items" AS PERMISSIVE FOR ALL TO "nautilo" USING (true) WITH CHECK (true);
--> statement-breakpoint
REVOKE ALL ON TABLE "memory_recovery_deferred_items", "memory_review_effect_deliveries" FROM PUBLIC, "nautilo_agent", "nautilo_crypto";
--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE "memory_recovery_deferred_items", "memory_review_effect_deliveries" TO "nautilo";
