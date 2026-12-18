-- #776：Vercel 透過 service_role 記錄開機與排行耗時，瀏覽器只呼叫同源收集端點。
-- 可先套用 migration；舊版無呼叫，新版遇到 RPC 尚未上線時會放棄樣本。

CREATE TABLE public.app_boot_perf (
  id BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  kind TEXT NOT NULL CHECK (kind IN ('boot', 'plan-ranking')),
  logged_in BOOLEAN NOT NULL,
  snapshot_hit BOOLEAN NOT NULL,
  device TEXT NOT NULL CHECK (device IN ('ios', 'android', 'desktop', 'other')),
  standalone BOOLEAN NOT NULL,
  build_id TEXT NOT NULL CHECK (build_id ~ '^[0-9]{14}$'),
  effective_type TEXT CHECK (effective_type IN ('slow-2g', '2g', '3g', '4g')),
  first_paint_ms INTEGER CHECK (first_paint_ms BETWEEN 0 AND 120000),
  session_check_ms INTEGER CHECK (session_check_ms BETWEEN 0 AND 120000),
  login_ready_ms INTEGER CHECK (login_ready_ms BETWEEN 0 AND 120000),
  first_tab_ms INTEGER CHECK (first_tab_ms BETWEEN 0 AND 120000),
  data_ready_ms INTEGER CHECK (data_ready_ms BETWEEN 0 AND 120000),
  snapshot_tab_ms INTEGER CHECK (snapshot_tab_ms BETWEEN 0 AND 120000),
  duration_ms INTEGER CHECK (duration_ms BETWEEN 0 AND 120000),
  CHECK (
    (kind = 'boot' AND duration_ms IS NULL
        AND (first_tab_ms IS NOT NULL OR (NOT logged_in AND login_ready_ms IS NOT NULL)))
    OR (kind = 'plan-ranking' AND duration_ms IS NOT NULL AND first_tab_ms IS NULL
        AND first_paint_ms IS NULL AND session_check_ms IS NULL AND login_ready_ms IS NULL
        AND data_ready_ms IS NULL AND snapshot_tab_ms IS NULL)
  )
);

CREATE INDEX app_boot_perf_created_at_idx ON public.app_boot_perf (created_at);
CREATE INDEX app_boot_perf_kind_created_at_idx ON public.app_boot_perf (kind, created_at);

ALTER TABLE public.app_boot_perf ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.app_boot_perf FROM PUBLIC, anon, authenticated, service_role;
GRANT SELECT ON TABLE public.app_boot_perf TO service_role;

CREATE FUNCTION public.app_boot_perf_record(p_sample JSONB)
RETURNS VOID
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_kind TEXT := p_sample->>'kind';
  v_now TIMESTAMPTZ;
BEGIN
  IF v_kind IS NULL OR v_kind NOT IN ('boot', 'plan-ranking') THEN
    RETURN;
  END IF;

  -- 與 app_login_failure_record 相同，取得交易鎖後才讀 rolling window 的配額。
  PERFORM pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtext('app_boot_perf_record'), 0);
  v_now := clock_timestamp();
  IF EXISTS (
    SELECT 1 FROM public.app_boot_perf
    WHERE kind = v_kind AND created_at >= v_now - INTERVAL '60 minutes'
    OFFSET 999 LIMIT 1
  ) THEN
    RETURN;
  END IF;

  INSERT INTO public.app_boot_perf (
    created_at, kind, logged_in, snapshot_hit, device, standalone, build_id, effective_type,
    first_paint_ms, session_check_ms, login_ready_ms, first_tab_ms, data_ready_ms, snapshot_tab_ms, duration_ms
  )
  SELECT v_now, v_kind, sample.logged_in, sample.snapshot_hit, sample.device, sample.standalone,
    sample.build_id, sample.effective_type, sample.first_paint_ms, sample.session_check_ms, sample.login_ready_ms,
    sample.first_tab_ms, sample.data_ready_ms, sample.snapshot_tab_ms, sample.duration_ms
  FROM pg_catalog.jsonb_to_record(p_sample) AS sample (
    logged_in BOOLEAN, snapshot_hit BOOLEAN, device TEXT, standalone BOOLEAN, build_id TEXT, effective_type TEXT,
    first_paint_ms INTEGER, session_check_ms INTEGER, login_ready_ms INTEGER, first_tab_ms INTEGER, data_ready_ms INTEGER,
    snapshot_tab_ms INTEGER, duration_ms INTEGER
  );

  DELETE FROM public.app_boot_perf WHERE created_at < v_now - INTERVAL '90 days';
END;
$$;

REVOKE ALL ON FUNCTION public.app_boot_perf_record(JSONB) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.app_boot_perf_record(JSONB) TO service_role;
