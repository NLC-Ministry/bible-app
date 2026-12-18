-- #773：新登入失敗的伺服器診斷。只由 Vercel 用 service_role 寫入。
-- 先套用 migration，再部署 Vercel。舊程式不會呼叫這支 RPC。

CREATE TABLE public.app_login_failures (
  id BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  code TEXT NOT NULL,
  detail TEXT,
  sub_hash TEXT,
  device TEXT,
  in_app_browser BOOLEAN,
  app_mode TEXT
);

CREATE INDEX app_login_failures_created_at_idx ON public.app_login_failures (created_at);

ALTER TABLE public.app_login_failures ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.app_login_failures FROM PUBLIC, anon, authenticated, service_role;
GRANT SELECT ON TABLE public.app_login_failures TO service_role;

CREATE FUNCTION public.app_login_failure_record(
  p_code TEXT,
  p_detail TEXT,
  p_sub_hash TEXT,
  p_device TEXT,
  p_in_app BOOLEAN,
  p_app_mode TEXT
)
RETURNS VOID
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_code TEXT := left(p_code, 64);
  v_detail TEXT := left(p_detail, 80);
  v_early BOOLEAN;
  v_now TIMESTAMPTZ;
BEGIN
  IF v_code IS NULL OR v_code !~ '^[a-z_]+$' THEN
    RETURN;
  END IF;
  v_early := left(v_code, 6) = 'logto_' OR v_code IN ('flow_mismatch', 'flow_expired');

  -- PostgREST 的 Read Committed 下，拿到鎖後才查配額，會看到上一筆已提交的寫入。
  PERFORM pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtext('app_login_failure_record'), 0);
  v_now := clock_timestamp();
  IF EXISTS (
    SELECT 1
    FROM public.app_login_failures AS failure
    WHERE failure.created_at >= v_now - INTERVAL '60 minutes'
      AND (left(failure.code, 6) = 'logto_' OR failure.code IN ('flow_mismatch', 'flow_expired')) = v_early
    OFFSET 199 LIMIT 1
  ) THEN
    RETURN;
  END IF;

  INSERT INTO public.app_login_failures (created_at, code, detail, sub_hash, device, in_app_browser, app_mode)
  VALUES (
    v_now, v_code,
    CASE WHEN v_detail ~ '^[a-z0-9_]+$' THEN v_detail END,
    CASE WHEN p_sub_hash ~ '^[0-9a-f]{64}$' THEN p_sub_hash END,
    CASE WHEN p_device IN ('ios', 'android', 'desktop', 'other') THEN p_device END,
    p_in_app,
    CASE WHEN p_app_mode IN ('standalone', 'browser') THEN p_app_mode END
  );

  DELETE FROM public.app_login_failures WHERE created_at < v_now - INTERVAL '90 days';
END;
$$;

REVOKE ALL ON FUNCTION public.app_login_failure_record(TEXT, TEXT, TEXT, TEXT, BOOLEAN, TEXT) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.app_login_failure_record(TEXT, TEXT, TEXT, TEXT, BOOLEAN, TEXT) TO service_role;
