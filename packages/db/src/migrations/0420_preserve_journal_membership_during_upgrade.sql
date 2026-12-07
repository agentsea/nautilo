-- Genie-free rooms advance their Journal cursor for membership housekeeping
-- while suspended. Fence only active cursor skips that lack a finishing lease.
DROP TRIGGER guard_retired_journal_extraction ON public.room_journal_state;
--> statement-breakpoint
CREATE TRIGGER guard_retired_journal_extraction
BEFORE UPDATE OF lease_token, extraction_scan_progress, extraction_authorization_waiting_since, last_extraction_error_at,
  last_processed_message_id, historical_backfill_cursor_message_id
ON public.room_journal_state
FOR EACH ROW WHEN (
  (NEW.lease_token IS NOT NULL AND NEW.lease_token IS DISTINCT FROM OLD.lease_token)
  OR (NEW.extraction_scan_progress IS NOT NULL AND NEW.extraction_scan_progress IS DISTINCT FROM OLD.extraction_scan_progress)
  OR (NEW.extraction_authorization_waiting_since IS DISTINCT FROM OLD.extraction_authorization_waiting_since)
  OR (NEW.last_extraction_error_code IS NOT NULL
    AND NEW.last_extraction_error_at IS DISTINCT FROM OLD.last_extraction_error_at)
  OR (OLD.suspended_at IS NULL AND NEW.suspended_at IS NULL
    AND (OLD.lease_token IS NULL OR NEW.lease_token IS NOT DISTINCT FROM OLD.lease_token)
    AND (NEW.last_processed_message_id > OLD.last_processed_message_id
      OR NEW.historical_backfill_cursor_message_id > OLD.historical_backfill_cursor_message_id))
)
EXECUTE FUNCTION public.guard_retired_journal_extraction();
