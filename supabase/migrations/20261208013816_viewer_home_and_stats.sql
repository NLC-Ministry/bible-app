-- #756 後台唯讀名單（#742）上的人進後台首頁、報表時出錯（「後台服務發生錯誤」）。
--
-- #742 把 admin_api_home_counts、admin_api_reading_usage、admin_api_registration_stats 改成唯讀名單也能呼叫，
-- 但它們裡面還會呼叫只認系統管理員的函式，唯讀的人被擋（P0001 → admin-api 回 500）：
--   1. 讀經使用率：admin_get_reading_activity、admin_get_reading_activity_l7、admin_get_reading_hour_heatmap
--   2. 報名統計：get_admin_registration_statistics
--      → 這四支的權限檢查換成 _quiz_results_reader（#743：系統管理員，或唯讀名單上、帳號沒停用的人），
--        錯誤訊息與其餘內容照抄最新定義。這四支也經 nlc-data 給 App 用，系統管理員以外的人照舊被擋
--        （名單上的人本來就看得到全教會報表）。
--   3. 首頁：admin_api_home_counts 裡的 get_daily_quiz_calendar（小測驗只認系統管理員，唯讀名單也不給小測驗）
--      → 只有系統管理員才算小測驗那一格，其他人回 quiz: null（後台首頁那一格本來就要 content.manage 才畫）。
--
-- 順序：#743 的 20261203035205_admin_viewer_quiz_results.sql（_quiz_results_reader）要先套用。
-- 簽名都沒改，admin-api 不用重新部署。

-- admin_get_reading_activity：照抄 20261010153702_personal_reading_plans.sql，只換權限檢查
CREATE OR REPLACE FUNCTION public.admin_get_reading_activity(
  p_from DATE,
  p_to DATE,
  p_actor_id UUID DEFAULT NULL
)
RETURNS JSONB
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public
AS $$
DECLARE
  actor_id UUID := public.resolve_quiz_actor(p_actor_id);
  scan_from DATE;
  days_j JSONB;
BEGIN
  IF NOT public._quiz_results_reader(actor_id) THEN
    RAISE EXCEPTION 'reading_activity_admin_required';
  END IF;
  IF p_from IS NULL OR p_to IS NULL OR p_from > p_to THEN
    RAISE EXCEPTION 'reading_activity_invalid_range';
  END IF;
  IF p_to - p_from > 179 THEN
    RAISE EXCEPTION 'reading_activity_range_too_long';
  END IF;
  scan_from := p_from - 29;

  WITH user_days AS (
    SELECT l.user_id, (l.read_at AT TIME ZONE 'Asia/Taipei')::DATE AS d
    FROM public.reading_logs l
    WHERE l.plan_id IS NOT NULL
      AND NOT EXISTS (SELECT 1 FROM public.reading_plans rp WHERE rp.id = l.plan_id AND rp.is_personal) -- #473
      AND l.read_at >= (scan_from::TIMESTAMP AT TIME ZONE 'Asia/Taipei')
      AND l.read_at < ((p_to + 1)::TIMESTAMP AT TIME ZONE 'Asia/Taipei')
    GROUP BY 1, 2
  ),
  spans AS (
    SELECT d, LEAD(d) OVER (PARTITION BY user_id ORDER BY d) AS next_d
    FROM user_days
  ),
  events AS (
    SELECT d AS day, 1 AS dau, 1 AS wau, 1 AS mau FROM spans
    UNION ALL
    SELECT LEAST(next_d, d + 7), 0, -1, 0 FROM spans
    UNION ALL
    SELECT LEAST(next_d, d + 30), 0, 0, -1 FROM spans
  ),
  per_day AS (
    SELECT day, SUM(dau) AS dau, SUM(wau) AS wau_delta, SUM(mau) AS mau_delta
    FROM events GROUP BY day
  ),
  running AS (
    SELECT c.day,
           COALESCE(p.dau, 0) AS dau,
           SUM(COALESCE(p.wau_delta, 0)) OVER (ORDER BY c.day) AS wau,
           SUM(COALESCE(p.mau_delta, 0)) OVER (ORDER BY c.day) AS mau
    FROM generate_series(scan_from, p_to, INTERVAL '1 day') AS g(ts)
    CROSS JOIN LATERAL (SELECT g.ts::DATE AS day) c
    LEFT JOIN per_day p ON p.day = c.day
  )
  SELECT COALESCE(jsonb_agg(jsonb_build_object(
      'date', r.day::TEXT,
      'dau', r.dau,
      'wau', r.wau,
      'mau', r.mau
    ) ORDER BY r.day), '[]'::jsonb)
  INTO days_j
  FROM running r
  WHERE r.day >= p_from;

  RETURN jsonb_build_object('from', p_from::TEXT, 'to', p_to::TEXT, 'days', days_j);
END;
$$;

REVOKE ALL ON FUNCTION public.admin_get_reading_activity(date, date, uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.admin_get_reading_activity(date, date, uuid) TO authenticated, service_role;

-- admin_get_reading_activity_l7：照抄 20261010153702_personal_reading_plans.sql，只換權限檢查
CREATE OR REPLACE FUNCTION public.admin_get_reading_activity_l7(
  p_end DATE,
  p_actor_id UUID DEFAULT NULL
)
RETURNS JSONB
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public
AS $$
DECLARE
  actor_id   UUID := public.resolve_quiz_actor(p_actor_id);
  week_start DATE;
  prev_start DATE;
  result_j   JSONB;
BEGIN
  IF NOT public._quiz_results_reader(actor_id) THEN
    RAISE EXCEPTION 'reading_activity_admin_required';
  END IF;
  IF p_end IS NULL THEN
    RAISE EXCEPTION 'reading_activity_invalid_range';
  END IF;
  week_start := date_trunc('week', p_end)::DATE;
  prev_start := week_start - 7;

  WITH user_days AS (
    SELECT l.user_id, (l.read_at AT TIME ZONE 'Asia/Taipei')::DATE AS d
    FROM public.reading_logs l
    WHERE l.plan_id IS NOT NULL
      AND NOT EXISTS (SELECT 1 FROM public.reading_plans rp WHERE rp.id = l.plan_id AND rp.is_personal) -- #473
      AND l.read_at >= (prev_start::TIMESTAMP AT TIME ZONE 'Asia/Taipei')
      AND l.read_at < ((p_end + 1)::TIMESTAMP AT TIME ZONE 'Asia/Taipei')
    GROUP BY 1, 2
  ),
  per_user AS (
    SELECT CASE WHEN d >= week_start THEN 'current' ELSE 'previous' END AS which,
           user_id,
           COUNT(*) AS active_days
    FROM user_days
    GROUP BY 1, 2
  ),
  buckets AS (
    SELECT w.which, b.days, COUNT(pu.user_id) AS users
    FROM (VALUES ('current'), ('previous')) AS w(which)
    CROSS JOIN generate_series(1, 7) AS b(days)
    LEFT JOIN per_user pu ON pu.which = w.which AND pu.active_days = b.days
    GROUP BY w.which, b.days
  )
  SELECT jsonb_object_agg(w.which, jsonb_build_object(
      'weekStart', w.ws::TEXT,
      'weekEnd', (w.ws + 6)::TEXT,
      'coveredEnd', w.covered_end::TEXT,
      'dayCount', w.covered_end - w.ws + 1,
      'total', (SELECT COALESCE(SUM(users), 0) FROM buckets b WHERE b.which = w.which),
      'buckets', (SELECT jsonb_agg(jsonb_build_object('days', b.days, 'users', b.users) ORDER BY b.days)
                  FROM buckets b WHERE b.which = w.which)
    ))
  INTO result_j
  FROM (VALUES ('current', week_start, p_end),
               ('previous', prev_start, week_start - 1)) AS w(which, ws, covered_end);

  RETURN result_j;
END;
$$;

REVOKE ALL ON FUNCTION public.admin_get_reading_activity_l7(date, uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.admin_get_reading_activity_l7(date, uuid) TO authenticated, service_role;

-- admin_get_reading_hour_heatmap：照抄 20261010153702_personal_reading_plans.sql，只換權限檢查
CREATE OR REPLACE FUNCTION public.admin_get_reading_hour_heatmap(
  p_from DATE,
  p_to DATE,
  p_actor_id UUID DEFAULT NULL
)
RETURNS JSONB
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public
AS $$
DECLARE
  actor_id UUID := public.resolve_quiz_actor(p_actor_id);
  cells_j  JSONB;
  counts_j JSONB;
BEGIN
  IF NOT public._quiz_results_reader(actor_id) THEN
    RAISE EXCEPTION 'reading_activity_admin_required';
  END IF;
  IF p_from IS NULL OR p_to IS NULL OR p_from > p_to THEN
    RAISE EXCEPTION 'reading_activity_invalid_range';
  END IF;
  IF p_to - p_from > 179 THEN
    RAISE EXCEPTION 'reading_activity_range_too_long';
  END IF;

  WITH logs AS (
    SELECT l.user_id, l.read_at AT TIME ZONE 'Asia/Taipei' AS t
    FROM public.reading_logs l
    WHERE l.plan_id IS NOT NULL
      AND NOT EXISTS (SELECT 1 FROM public.reading_plans rp WHERE rp.id = l.plan_id AND rp.is_personal) -- #473
      AND l.read_at >= (p_from::TIMESTAMP AT TIME ZONE 'Asia/Taipei')
      AND l.read_at < ((p_to + 1)::TIMESTAMP AT TIME ZONE 'Asia/Taipei')
  ),
  per_day_hour AS (
    SELECT t::DATE AS d,
           EXTRACT(HOUR FROM t)::INT AS h,
           COUNT(DISTINCT user_id) AS users,
           COUNT(*) AS chapters
    FROM logs
    GROUP BY 1, 2
  ),
  per_cell AS (
    SELECT EXTRACT(ISODOW FROM d)::INT AS dow, h,
           SUM(users) AS sum_users, SUM(chapters) AS sum_chapters
    FROM per_day_hour
    GROUP BY 1, 2
  )
  SELECT jsonb_agg(jsonb_build_object(
      'dow', g.dow,
      'hour', g.h,
      'sumUsers', COALESCE(c.sum_users, 0),
      'sumChapters', COALESCE(c.sum_chapters, 0)
    ) ORDER BY g.dow, g.h)
  INTO cells_j
  FROM generate_series(1, 7) AS g_dow(dow)
  CROSS JOIN generate_series(0, 23) AS g_h(h)
  CROSS JOIN LATERAL (SELECT g_dow.dow, g_h.h) g
  LEFT JOIN per_cell c ON c.dow = g.dow AND c.h = g.h;

  SELECT jsonb_object_agg(dow::TEXT, cnt)
  INTO counts_j
  FROM (
    SELECT g.dow, COUNT(dd.d) AS cnt
    FROM generate_series(1, 7) AS g(dow)
    LEFT JOIN (
      SELECT x::DATE AS d FROM generate_series(p_from, p_to, INTERVAL '1 day') AS x
    ) dd ON EXTRACT(ISODOW FROM dd.d)::INT = g.dow
    GROUP BY g.dow
  ) s;

  RETURN jsonb_build_object('from', p_from::TEXT, 'to', p_to::TEXT, 'cells', cells_j, 'dayCounts', counts_j);
END;
$$;

REVOKE ALL ON FUNCTION public.admin_get_reading_hour_heatmap(date, date, uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.admin_get_reading_hour_heatmap(date, date, uuid) TO authenticated, service_role;

-- get_admin_registration_statistics：照抄 20260929093001_drop_profiles_is_demo.sql，只換權限檢查（actor_role 留著不用）
CREATE OR REPLACE FUNCTION public.get_admin_registration_statistics(p_global_plan_id uuid, p_actor_id uuid DEFAULT NULL::uuid)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
DECLARE
  actor_id UUID;
  actor_role TEXT;
  plan_name TEXT;
  pastoral_zones_json JSONB;
  great_regions_json JSONB;
  summary_json JSONB;
BEGIN
  actor_id := public.resolve_reading_team_actor(p_actor_id);
  SELECT public.role_code(profile.role_id)
  INTO actor_role
  FROM public.profiles AS profile
  WHERE profile.id = actor_id;

  IF NOT public._quiz_results_reader(actor_id) THEN
    RAISE EXCEPTION 'registration_statistics_admin_required';
  END IF;

  SELECT plan.name INTO plan_name
  FROM public.global_plans AS plan
  WHERE plan.id = p_global_plan_id;

  IF plan_name IS NULL THEN
    RAISE EXCEPTION 'plan_not_found';
  END IF;

  WITH eligible_profiles AS (
    SELECT
      profile.id,
      NULLIF(BTRIM(profile.pastoral_zone), '') IS NOT NULL AS has_pastoral_zone
    FROM public.profiles AS profile
    WHERE profile.is_active = TRUE
  ), signed_up_profiles AS (
    SELECT DISTINCT reading_plan.user_id
    FROM public.reading_plans AS reading_plan
    WHERE reading_plan.global_plan_id = p_global_plan_id
  )
  SELECT JSONB_BUILD_OBJECT(
    'withoutPastoralZoneNotJoined', COUNT(*) FILTER (
      WHERE NOT profile.has_pastoral_zone AND signup.user_id IS NULL
    )::INTEGER,
    'withoutPastoralZoneJoined', COUNT(*) FILTER (
      WHERE NOT profile.has_pastoral_zone AND signup.user_id IS NOT NULL
    )::INTEGER,
    'withPastoralZoneNotJoined', COUNT(*) FILTER (
      WHERE profile.has_pastoral_zone AND signup.user_id IS NULL
    )::INTEGER,
    'withPastoralZoneJoined', COUNT(*) FILTER (
      WHERE profile.has_pastoral_zone AND signup.user_id IS NOT NULL
    )::INTEGER,
    'totalJoined', COUNT(signup.user_id)::INTEGER,
    'totalRegistered', COUNT(*)::INTEGER
  )
  INTO summary_json
  FROM eligible_profiles AS profile
  LEFT JOIN signed_up_profiles AS signup ON signup.user_id = profile.id;

  WITH eligible_profiles AS (
    SELECT
      profile.id,
      COALESCE(NULLIF(BTRIM(profile.pastoral_zone), ''), '未設定牧區') AS label
    FROM public.profiles AS profile
    WHERE profile.is_active = TRUE
  ), signed_up_profiles AS (
    SELECT DISTINCT reading_plan.user_id
    FROM public.reading_plans AS reading_plan
    WHERE reading_plan.global_plan_id = p_global_plan_id
  ), team_memberships AS (
    -- A user can join at most one team per plan (UNIQUE(global_plan_id, user_id)
    -- on reading_team_members), so the two division filters below never overlap.
    SELECT tm.user_id, rt.division
    FROM public.reading_team_members AS tm
    JOIN public.reading_teams AS rt ON rt.id = tm.team_id
    WHERE tm.global_plan_id = p_global_plan_id
  ), rollup AS (
    SELECT
      profile.label,
      COUNT(*)::INTEGER AS registered_count,
      COUNT(signup.user_id)::INTEGER AS signup_count,
      COUNT(team3.user_id)::INTEGER AS team3_count,
      COUNT(team6.user_id)::INTEGER AS team6_count
    FROM eligible_profiles AS profile
    LEFT JOIN signed_up_profiles AS signup ON signup.user_id = profile.id
    LEFT JOIN team_memberships AS team3 ON team3.user_id = profile.id AND team3.division = 3
    LEFT JOIN team_memberships AS team6 ON team6.user_id = profile.id AND team6.division = 6
    GROUP BY profile.label
  )
  SELECT COALESCE(
    JSONB_AGG(
      JSONB_BUILD_OBJECT(
        'label', label,
        'signupCount', signup_count,
        'registeredCount', registered_count,
        'team3Count', team3_count,
        'team6Count', team6_count
      )
      ORDER BY CASE WHEN label = '未設定牧區' THEN 1 ELSE 0 END, label
    ),
    '[]'::JSONB
  )
  INTO pastoral_zones_json
  FROM rollup;

  WITH eligible_profiles AS (
    SELECT
      profile.id,
      COALESCE(NULLIF(BTRIM(profile.great_region), ''), '未設定') AS label
    FROM public.profiles AS profile
    WHERE profile.is_active = TRUE
  ), signed_up_profiles AS (
    SELECT DISTINCT reading_plan.user_id
    FROM public.reading_plans AS reading_plan
    WHERE reading_plan.global_plan_id = p_global_plan_id
  ), team_memberships AS (
    SELECT tm.user_id, rt.division
    FROM public.reading_team_members AS tm
    JOIN public.reading_teams AS rt ON rt.id = tm.team_id
    WHERE tm.global_plan_id = p_global_plan_id
  ), rollup AS (
    SELECT
      profile.label,
      COUNT(*)::INTEGER AS registered_count,
      COUNT(signup.user_id)::INTEGER AS signup_count,
      COUNT(team3.user_id)::INTEGER AS team3_count,
      COUNT(team6.user_id)::INTEGER AS team6_count
    FROM eligible_profiles AS profile
    LEFT JOIN signed_up_profiles AS signup ON signup.user_id = profile.id
    LEFT JOIN team_memberships AS team3 ON team3.user_id = profile.id AND team3.division = 3
    LEFT JOIN team_memberships AS team6 ON team6.user_id = profile.id AND team6.division = 6
    GROUP BY profile.label
  )
  SELECT COALESCE(
    JSONB_AGG(
      JSONB_BUILD_OBJECT(
        'label', label,
        'signupCount', signup_count,
        'registeredCount', registered_count,
        'team3Count', team3_count,
        'team6Count', team6_count
      )
      ORDER BY CASE WHEN label = '未設定' THEN 1 ELSE 0 END, label
    ),
    '[]'::JSONB
  )
  INTO great_regions_json
  FROM rollup;

  RETURN JSONB_BUILD_OBJECT(
    'planId', p_global_plan_id,
    'planName', plan_name,
    'summary', summary_json,
    'pastoralZones', pastoral_zones_json,
    'greatRegions', great_regions_json
  );
END;
$function$;

REVOKE ALL ON FUNCTION public.get_admin_registration_statistics(uuid, uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.get_admin_registration_statistics(uuid, uuid) TO authenticated, service_role;

-- admin_api_home_counts：照抄 20261203015047_admin_console_viewers.sql，唯讀的人不算小測驗那一格
CREATE OR REPLACE FUNCTION public.admin_api_home_counts(p_actor_id uuid, p_global_plan_id uuid)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $admin_api_home_counts$
DECLARE
  v_tomorrow date := (now() AT TIME ZONE 'Asia/Taipei')::date + 1;
  v_reports jsonb;
  v_commentary jsonb;
  v_quiz jsonb := NULL;
  v_calendar jsonb;
  v_changes jsonb;
BEGIN
  PERFORM public.admin_api_assert_console_reader(p_actor_id);

  -- 回報：同 admin_api_report_list 的 counts
  SELECT jsonb_build_object(
    'pending', count(*) FILTER (WHERE report.status = 'pending'),
    'processing', count(*) FILTER (WHERE report.status = 'processing'),
    'unread', count(*) FILTER (WHERE EXISTS (
      SELECT 1 FROM public.issue_report_messages AS message
      WHERE message.report_id = report.id AND message.author_role = 'member' AND message.is_internal_note = FALSE
        AND message.attachment_path IS DISTINCT FROM 'pending'
        AND message.created_at > COALESCE(report.admin_last_read_at, report.created_at))),
    'oldest_pending_at', min(COALESCE(report.last_message_at, report.created_at)) FILTER (WHERE report.status = 'pending')
  ) INTO v_reports
  FROM public.issue_reports AS report;

  SELECT jsonb_build_object(
    'pending', count(*) FILTER (WHERE commentary.review_status = 'pending'),
    'approved', count(*) FILTER (WHERE commentary.review_status = 'approved')
  ) INTO v_commentary
  FROM public.passage_commentary AS commentary
  WHERE commentary.review_status IN ('pending', 'approved');

  -- 小測驗只有系統管理員（#756：唯讀名單不給小測驗，#743；get_daily_quiz_calendar 也只認系統管理員）
  IF public.admin_api_is_system_admin(p_actor_id)
    AND p_global_plan_id IS NOT NULL AND EXISTS (SELECT 1 FROM public.global_plans AS plan WHERE plan.id = p_global_plan_id) THEN
    v_calendar := public.get_daily_quiz_calendar(p_global_plan_id, v_tomorrow, 1, p_actor_id);
    v_quiz := jsonb_build_object(
      'enabled', COALESCE((SELECT setting.enabled FROM public.app_feature_settings AS setting WHERE setting.key = 'daily_quiz'), FALSE),
      -- 同 admin_api_plan_quiz 的 configured
      'configured', EXISTS (SELECT 1 FROM public.daily_quizzes AS quiz WHERE quiz.global_plan_id = p_global_plan_id)
        OR EXISTS (SELECT 1 FROM public.quiz_auto_publish_rules AS rule WHERE rule.global_plan_id = p_global_plan_id AND rule.enabled),
      'date', v_tomorrow,
      'status', v_calendar -> 'days' -> 0 ->> 'status',
      'needs_attention', COALESCE((v_calendar -> 'days' -> 0 ->> 'needsAttention')::boolean, FALSE)
    );
  END IF;

  SELECT COALESCE(jsonb_agg(jsonb_build_object('action', recent.action, 'occurred_at', recent.occurred_at)
      ORDER BY recent.occurred_at DESC, recent.id DESC), '[]'::jsonb)
  INTO v_changes
  FROM (
    SELECT event.id, event.action, event.occurred_at
    FROM audit.admin_events AS event
    WHERE event.result = 'ok'
      AND event.occurred_at > now() - interval '30 days'
      AND (event.action LIKE 'app_feature_settings.%'
        OR event.action LIKE 'global_plans.%'
        OR event.action IN (
          'publish_global_plan_rules', 'create_region_stage_cohort', 'set_daily_quiz_auto_publish_rule',
          'admin_save_lightning_quiz_settings', 'set_profile_managed_scopes', 'set_commentary_reviewers'))
    ORDER BY event.occurred_at DESC, event.id DESC
    LIMIT 5
  ) AS recent;

  RETURN jsonb_build_object(
    'reports', v_reports,
    'commentary', v_commentary,
    'quiz', v_quiz,
    'changes', v_changes
  );
END;
$admin_api_home_counts$;
REVOKE ALL ON FUNCTION public.admin_api_home_counts(uuid, uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.admin_api_home_counts(uuid, uuid) TO service_role;
