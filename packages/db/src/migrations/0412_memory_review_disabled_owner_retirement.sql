CREATE TABLE "memory_review_owner_retirements" (
	"generation_id" uuid PRIMARY KEY NOT NULL,
	"turn_id" uuid NOT NULL,
	"attempt_id" uuid NOT NULL,
	"owner_id" uuid NOT NULL,
	"disabled_at" timestamp with time zone NOT NULL,
	"source_commitment" text NOT NULL,
	"preview_commitment" text NOT NULL,
	"policy_version" integer NOT NULL,
	"authorized_by" uuid NOT NULL,
	"retired_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "memory_review_owner_retirements" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE INDEX "memory_review_retirement_preview" ON "memory_review_owner_retirements" USING btree ("preview_commitment");--> statement-breakpoint
CREATE POLICY "memory_review_retirement_read" ON "memory_review_owner_retirements" AS PERMISSIVE FOR SELECT TO "nautilo" USING (true);--> statement-breakpoint
CREATE POLICY "memory_review_retirement_insert" ON "memory_review_owner_retirements" AS PERMISSIVE FOR INSERT TO "nautilo" WITH CHECK (true);