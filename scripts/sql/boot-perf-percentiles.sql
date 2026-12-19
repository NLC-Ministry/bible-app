-- #776：最近七天各分組的樣本數，以及各指標依序的 p50、p75（毫秒）。
SELECT
  kind,
  logged_in,
  device,
  standalone,
  count(*) AS samples,
  percentile_cont(ARRAY[0.50, 0.75]) WITHIN GROUP (ORDER BY first_paint_ms) AS first_paint_p50_p75_ms,
  percentile_cont(ARRAY[0.50, 0.75]) WITHIN GROUP (ORDER BY session_check_ms) AS session_check_p50_p75_ms,
  percentile_cont(ARRAY[0.50, 0.75]) WITHIN GROUP (ORDER BY login_ready_ms) AS login_ready_p50_p75_ms,
  percentile_cont(ARRAY[0.50, 0.75]) WITHIN GROUP (ORDER BY first_tab_ms) AS first_tab_p50_p75_ms,
  percentile_cont(ARRAY[0.50, 0.75]) WITHIN GROUP (ORDER BY data_ready_ms) AS data_ready_p50_p75_ms,
  percentile_cont(ARRAY[0.50, 0.75]) WITHIN GROUP (ORDER BY snapshot_tab_ms) AS snapshot_tab_p50_p75_ms,
  percentile_cont(ARRAY[0.50, 0.75]) WITHIN GROUP (ORDER BY duration_ms) AS ranking_p50_p75_ms
FROM public.app_boot_perf
WHERE created_at >= now() - INTERVAL '7 days'
GROUP BY kind, logged_in, device, standalone
ORDER BY kind, logged_in, device, standalone;
