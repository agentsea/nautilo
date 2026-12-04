ALTER TABLE "room_journal_model_recoveries" DROP CONSTRAINT "room_journal_model_recovery_source_change";--> statement-breakpoint
ALTER TABLE "room_journal_model_recoveries" ADD CONSTRAINT "room_journal_model_recovery_source_change" CHECK (("room_journal_model_recoveries"."source_changed_at" IS NULL) = ("room_journal_model_recoveries"."replacement_input_digest" IS NULL)
        AND ("room_journal_model_recoveries"."replacement_input_digest" IS NULL OR (
          "room_journal_model_recoveries"."spent_at" IS NULL
          AND "room_journal_model_recoveries"."replacement_input_digest" ~ '^[0-9a-f]{64}$'
        ))
        AND ("room_journal_model_recoveries"."authorized_input_digest" IS NULL OR (
          "room_journal_model_recoveries"."authorized_input_digest" ~ '^[0-9a-f]{64}$'
        )));