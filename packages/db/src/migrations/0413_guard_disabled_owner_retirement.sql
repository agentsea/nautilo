-- Keep audit evidence across account restoration, newer workers and operator retries.
CREATE FUNCTION public.memory_review_owner_retirement_immutable() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog AS $$
BEGIN
  RAISE EXCEPTION 'Memory review owner-retirement evidence is immutable'
    USING ERRCODE = '23514';
END;
$$;
--> statement-breakpoint
CREATE TRIGGER memory_review_owner_retirement_immutable
BEFORE UPDATE OR DELETE OR TRUNCATE ON public.memory_review_owner_retirements
FOR EACH STATEMENT EXECUTE FUNCTION public.memory_review_owner_retirement_immutable();
--> statement-breakpoint
-- Older binaries can also enable accounts. Fence asynchronous Recover requests
-- by recording the transition at the database boundary for every writer.
CREATE FUNCTION public.stamp_memory_owner_access_change() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog AS $$
BEGIN
  NEW.updated_at := clock_timestamp() AT TIME ZONE 'UTC';
  RETURN NEW;
END;
$$;
--> statement-breakpoint
CREATE TRIGGER stamp_memory_owner_access_change BEFORE UPDATE OF disabled_at ON public.users
FOR EACH ROW WHEN (OLD.disabled_at IS DISTINCT FROM NEW.disabled_at)
EXECUTE FUNCTION public.stamp_memory_owner_access_change();
