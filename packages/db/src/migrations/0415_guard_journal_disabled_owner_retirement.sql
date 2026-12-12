CREATE FUNCTION public.reject_journal_owner_retirement_mutation() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog AS $$
BEGIN
  RAISE EXCEPTION 'Journal owner-retirement evidence is immutable' USING ERRCODE = '23514';
END;
$$;
--> statement-breakpoint
CREATE TRIGGER journal_owner_retirement_immutable
BEFORE UPDATE OR DELETE OR TRUNCATE ON public.room_journal_owner_retirements
FOR EACH STATEMENT EXECUTE FUNCTION public.reject_journal_owner_retirement_mutation();
