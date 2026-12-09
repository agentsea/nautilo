ALTER TABLE public.room_journal_event_isolations FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
REVOKE ALL PRIVILEGES ON TABLE public.room_journal_event_isolations FROM PUBLIC, nautilo, nautilo_agent, nautilo_crypto, nautilo_feed_reader;
--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.room_journal_event_isolations TO nautilo;
