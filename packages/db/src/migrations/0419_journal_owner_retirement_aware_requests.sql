CREATE POLICY "journal_owner_retirement_aware_requests" ON "background_crypto_authorization_requests" AS RESTRICTIVE FOR ALL TO "nautilo_crypto" USING (CASE
        WHEN current_setting('nautilo.journal_retirement_aware', true) = 'v1'
          OR "background_crypto_authorization_requests"."work_kind" NOT IN ('stenographer.extraction', 'stenographer.historical', 'stenographer.rebuild')
        THEN true
        ELSE NOT public.journal_request_needs_aware_worker("background_crypto_authorization_requests"."work_id")
      END);