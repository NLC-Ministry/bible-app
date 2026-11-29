-- ============================================================================
-- 20261129043127_lightning_quiz_sheet_export_timeout.sql  —  #729 修正
--
-- net.http_post 預設只等 5 秒。lightning-quiz-sheet-export 要讀資料、再等 Apps Script
-- 寫完好幾張工作表，staging 實測超過 5 秒：net._http_response 只留下 timed_out，
-- 看不到 Edge Function 的結果（試算表其實有寫進去），失敗時也查不到原因。
-- 這裡只把等待時間改成 60 秒，其餘照 20261129024946。冪等、順序不限。
-- ============================================================================

CREATE OR REPLACE FUNCTION public.invoke_lightning_quiz_sheet_export(p_week_start DATE DEFAULT NULL)
RETURNS VOID
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, extensions
AS $invoke_lightning_quiz_sheet_export$
DECLARE
  cron_secret TEXT;
  target_url TEXT;
BEGIN
  SELECT decrypted_secret INTO cron_secret
  FROM vault.decrypted_secrets
  WHERE name = 'lightning_quiz_sheet_export_cron_secret'
  LIMIT 1;

  IF cron_secret IS NULL THEN
    RAISE WARNING 'lightning_quiz_sheet_export_cron_secret not found in Vault; skipping lightning quiz sheet export';
    RETURN;
  END IF;

  target_url := public.edge_function_url('lightning-quiz-sheet-export');
  IF target_url IS NULL THEN
    RAISE WARNING 'project_url not configured in Vault; skipping lightning quiz sheet export';
    RETURN;
  END IF;

  PERFORM net.http_post(
    url := target_url,
    headers := jsonb_build_object(
      'Content-Type', 'application/json',
      'x-cron-secret', cron_secret
    ),
    body := CASE WHEN p_week_start IS NULL THEN jsonb_build_object()
                 ELSE jsonb_build_object('weekStart', p_week_start::TEXT)
            END,
    timeout_milliseconds := 60000
  );
END;
$invoke_lightning_quiz_sheet_export$;
REVOKE ALL ON FUNCTION public.invoke_lightning_quiz_sheet_export(date) FROM PUBLIC, anon, authenticated;
