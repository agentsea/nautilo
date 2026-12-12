CREATE TABLE "room_journal_owner_retirements" (
	"batch_id" uuid PRIMARY KEY NOT NULL,
	"room_id" uuid NOT NULL,
	"rebuild_generation" integer NOT NULL,
	"from_message_id_exclusive" integer NOT NULL,
	"through_message_id_inclusive" integer NOT NULL,
	"source_ids" integer[] NOT NULL,
	"owner_id" uuid NOT NULL,
	"disabled_at" timestamp with time zone NOT NULL,
	"source_commitment" text NOT NULL,
	"preview_commitment" text NOT NULL,
	"authorized_by" uuid NOT NULL,
	"policy_version" integer NOT NULL,
	"retired_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "room_journal_owner_retirements" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE INDEX "idx_journal_owner_retirement_scope" ON "room_journal_owner_retirements" USING btree ("room_id","rebuild_generation","through_message_id_inclusive");--> statement-breakpoint
CREATE INDEX "idx_journal_owner_retirement_preview" ON "room_journal_owner_retirements" USING btree ("preview_commitment");--> statement-breakpoint
CREATE POLICY "journal_owner_retirement_read" ON "room_journal_owner_retirements" AS PERMISSIVE FOR SELECT TO "nautilo" USING (true);--> statement-breakpoint
CREATE POLICY "journal_owner_retirement_insert" ON "room_journal_owner_retirements" AS PERMISSIVE FOR INSERT TO "nautilo" WITH CHECK (true);