CREATE TABLE "room_journal_event_isolations" (
	"event_id" uuid PRIMARY KEY NOT NULL,
	"room_id" uuid NOT NULL,
	"reason" text NOT NULL,
	"observed_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "room_journal_event_isolations_reason" CHECK ("room_journal_event_isolations"."reason" IN ('invalid_record', 'unverified_predecessor'))
);
--> statement-breakpoint
ALTER TABLE "room_journal_event_isolations" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "room_journal_event_isolations" ADD CONSTRAINT "room_journal_event_isolations_event_id_room_events_id_fk" FOREIGN KEY ("event_id") REFERENCES "public"."room_events"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "room_journal_event_isolations" ADD CONSTRAINT "room_journal_event_isolations_room_id_rooms_id_fk" FOREIGN KEY ("room_id") REFERENCES "public"."rooms"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "idx_room_journal_event_isolations_room" ON "room_journal_event_isolations" USING btree ("room_id");--> statement-breakpoint
CREATE POLICY "room_journal_event_isolations_product_all" ON "room_journal_event_isolations" AS PERMISSIVE FOR ALL TO "nautilo" USING (true) WITH CHECK (true);