-- #742 後台唯讀名單：系統管理員指定的人可以進後台看全教會的資料，但不能改、不能匯出、不能看稽核紀錄。
--
-- 為什麼另做名單、不新增角色：角色由會員中心同步（nlc-session），後台不改角色；新角色要會員中心配合，
-- 也容易被下一次同步蓋掉。名單上的人照原本的角色（會友、區長…），另外在後台拿到唯讀能力
-- （supabase/functions/admin-api/policy.ts 的 VIEWER_CAPABILITIES；能力是 admin-api 這一層擋，
-- 這裡的 SQL 是第二道：讀的函式放行名單，會改資料的仍只認系統管理員）。
--
--   admin_console_viewers                   唯讀名單（一人一列；只有本檔的 SECURITY DEFINER 函式讀寫）
--   admin_api_is_system_admin(actor)        操作者是不是啟用中的系統管理員（同 admin_api_assert_admin 的條件）
--   admin_api_assert_console_reader(actor)  系統管理員，或啟用中且在唯讀名單上；讀的函式用這支，
--                                           會改資料的照舊用 admin_api_assert_admin（不放行名單）
--   admin_api_actor(sub)                    多回 console_viewer（admin-api 依此給唯讀能力）
--   admin_api_viewer_list(actor)            名單（姓名、牧養歸屬、email 遮罩、誰在何時加入）；只給系統管理員
--   admin_api_viewer_set(...)               加入／移除；同一個交易寫 console_viewer.add／console_viewer.remove 稽核
--
-- 改寫（內容照抄各自的最新定義，只把 admin_api_assert_admin 換成 admin_api_assert_console_reader）：
--   admin_api_home_counts、admin_api_plan_info、admin_api_plan_options、admin_api_plan_people、admin_api_plan_quiz、
--   admin_api_reading_usage、admin_api_registration_stats、admin_api_team_info、admin_api_team_list、
--   admin_api_team_detail、admin_api_team_history、admin_api_team_lineage、admin_api_team_search
-- 會改資料的 admin_api_care_remind、admin_api_team_add_member、admin_api_team_remove_member、
-- admin_api_team_recompute_status 不動（仍只認系統管理員）。
-- admin_api_report_thread：打開回報會標「管理員已讀」，唯讀的人打開不標（照抄最新定義，只把那一行包起來）。
--
-- 依賴各函式最新定義所在的 migration（20261106013227、20261111093507、20261202061308…）都已套用。
-- 簽名都沒改，admin-api 先部署或 migration 先套用都不會壞：只是名單上的人在兩邊都到位前進不了後台。

-- ── 1. 唯讀名單 ──────────────────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS public.admin_console_viewers (
  profile_id UUID PRIMARY KEY REFERENCES public.profiles(id) ON DELETE CASCADE,
  added_by UUID REFERENCES public.profiles(id) ON DELETE SET NULL,
  added_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
COMMENT ON TABLE public.admin_console_viewers IS
  '#742 後台唯讀名單：名單上的人可以進後台看全教會資料，不能改、不能匯出、不能看稽核。只經 admin_api_viewer_set 異動（會記稽核）。';
ALTER TABLE public.admin_console_viewers ENABLE ROW LEVEL SECURITY;
-- 連 service_role 都不直接給：nlc-data 以 service role 代理資料表存取，不能讓它讀寫這張表
REVOKE ALL ON TABLE public.admin_console_viewers FROM PUBLIC, anon, authenticated, service_role;

-- ── 2. 權限檢查 ──────────────────────────────────────────────────────────────
CREATE OR REPLACE FUNCTION public.admin_api_is_system_admin(p_actor_id UUID)
RETURNS BOOLEAN
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $admin_api_is_system_admin$
  SELECT p_actor_id IS NOT NULL AND EXISTS (
    SELECT 1
    FROM public.profiles AS profile
    JOIN public.role_definitions AS role ON role.id = profile.role_id
    WHERE profile.id = p_actor_id
      AND profile.is_active IS NOT FALSE
      AND role.code = 'admin'
  );
$admin_api_is_system_admin$;
REVOKE ALL ON FUNCTION public.admin_api_is_system_admin(UUID) FROM PUBLIC, anon, authenticated, service_role;

CREATE OR REPLACE FUNCTION public.admin_api_assert_console_reader(p_actor_id UUID)
RETURNS VOID
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $admin_api_assert_console_reader$
BEGIN
  IF public.admin_api_is_system_admin(p_actor_id) THEN
    RETURN;
  END IF;
  IF p_actor_id IS NULL OR NOT EXISTS (
    SELECT 1
    FROM public.admin_console_viewers AS viewer
    JOIN public.profiles AS profile ON profile.id = viewer.profile_id
    WHERE viewer.profile_id = p_actor_id
      AND profile.is_active IS NOT FALSE
  ) THEN
    RAISE EXCEPTION 'forbidden' USING ERRCODE = '42501';
  END IF;
END;
$admin_api_assert_console_reader$;
REVOKE ALL ON FUNCTION public.admin_api_assert_console_reader(UUID) FROM PUBLIC, anon, authenticated, service_role;

-- ── 3. 操作者：多回 console_viewer ───────────────────────────────────────────
CREATE OR REPLACE FUNCTION public.admin_api_actor(p_provider_user_id TEXT)
RETURNS JSONB
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $admin_api_actor$
  SELECT jsonb_build_object(
    'id', profile.id,
    'name', profile.name,
    'is_active', profile.is_active,
    'role_code', COALESCE(role.code, 'member'),
    'role_label', role.label,
    'console_viewer', EXISTS (SELECT 1 FROM public.admin_console_viewers AS viewer WHERE viewer.profile_id = profile.id)
  )
  FROM public.user_identities AS identity
  JOIN public.profiles AS profile ON profile.id = identity.profile_id
  LEFT JOIN public.role_definitions AS role ON role.id = profile.role_id
  WHERE identity.provider = 'logto'
    AND identity.provider_user_id = p_provider_user_id
  LIMIT 1;
$admin_api_actor$;
REVOKE ALL ON FUNCTION public.admin_api_actor(TEXT) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.admin_api_actor(TEXT) TO service_role;

-- ── 4. 名單的查看與異動（只有系統管理員）──────────────────────────────────────
-- 看名單不記稽核（同管理範圍總覽）；名單上每個人都看得到加入者與時間
CREATE OR REPLACE FUNCTION public.admin_api_viewer_list(p_actor_id UUID)
RETURNS JSONB
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $admin_api_viewer_list$
BEGIN
  PERFORM public.admin_api_assert_admin(p_actor_id);
  RETURN COALESCE((
    SELECT jsonb_agg(jsonb_build_object(
      'profile_id', viewer.profile_id,
      'name', profile.name,
      'email_masked', public.admin_api_mask_email(profile.email),
      'great_region', profile.great_region,
      'pastoral_zone', profile.pastoral_zone,
      'small_group', profile.small_group,
      'role_code', COALESCE(role.code, 'member'),
      'role_label', role.label,
      'is_active', profile.is_active,
      'added_at', viewer.added_at,
      'added_by_name', adder.name
    ) ORDER BY profile.name, viewer.profile_id)
    FROM public.admin_console_viewers AS viewer
    JOIN public.profiles AS profile ON profile.id = viewer.profile_id
    LEFT JOIN public.role_definitions AS role ON role.id = profile.role_id
    LEFT JOIN public.profiles AS adder ON adder.id = viewer.added_by
  ), '[]'::jsonb);
END;
$admin_api_viewer_list$;
REVOKE ALL ON FUNCTION public.admin_api_viewer_list(UUID) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.admin_api_viewer_list(UUID) TO service_role;

-- 加入（p_enabled = TRUE）或移除（FALSE）。找不到這個人回 NULL（admin-api 回 404）；
-- 停用的帳號、系統管理員不能加入（22023 → 400）。沒有變化（已經在／本來就不在）不記稽核。
-- 回 { changed, viewers }：viewers 是異動後的整份名單，畫面就地更新、不用再打一次。
CREATE OR REPLACE FUNCTION public.admin_api_viewer_set(
  p_actor_id UUID,
  p_actor_role TEXT,
  p_profile_id UUID,
  p_enabled BOOLEAN,
  p_reason TEXT,
  p_request_id TEXT
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $admin_api_viewer_set$
DECLARE
  v_profile RECORD;
  v_changed BOOLEAN := FALSE;
BEGIN
  PERFORM public.admin_api_assert_admin(p_actor_id);
  IF p_enabled IS NULL THEN
    RAISE EXCEPTION 'invalid_enabled' USING ERRCODE = '22023';
  END IF;

  SELECT profile.id, profile.is_active, COALESCE(role.code, 'member') AS role_code
  INTO v_profile
  FROM public.profiles AS profile
  LEFT JOIN public.role_definitions AS role ON role.id = profile.role_id
  WHERE profile.id = p_profile_id;
  IF NOT FOUND THEN
    RETURN NULL;
  END IF;

  IF p_enabled THEN
    IF v_profile.is_active IS FALSE THEN
      RAISE EXCEPTION 'account_inactive' USING ERRCODE = '22023';
    END IF;
    IF v_profile.role_code = 'admin' THEN
      RAISE EXCEPTION 'already_admin' USING ERRCODE = '22023';
    END IF;
    INSERT INTO public.admin_console_viewers (profile_id, added_by)
    VALUES (p_profile_id, p_actor_id)
    ON CONFLICT (profile_id) DO NOTHING;
    v_changed := FOUND;
  ELSE
    DELETE FROM public.admin_console_viewers WHERE profile_id = p_profile_id;
    v_changed := FOUND;
  END IF;

  IF v_changed THEN
    PERFORM audit.record('admin-api',
      CASE WHEN p_enabled THEN 'console_viewer.add' ELSE 'console_viewer.remove' END,
      'ok', p_actor_id, p_actor_role, 'admin_console_viewers',
      p_profile_id, p_profile_id::text,
      jsonb_build_object('console_viewer', jsonb_build_object('before', NOT p_enabled, 'after', p_enabled)),
      p_reason, p_request_id,
      jsonb_build_object('role_code', v_profile.role_code));
  END IF;

  RETURN jsonb_build_object('changed', v_changed, 'viewers', public.admin_api_viewer_list(p_actor_id));
END;
$admin_api_viewer_set$;
REVOKE ALL ON FUNCTION public.admin_api_viewer_set(UUID, TEXT, UUID, BOOLEAN, TEXT, TEXT) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.admin_api_viewer_set(UUID, TEXT, UUID, BOOLEAN, TEXT, TEXT) TO service_role;

-- ── 5. 讀取函式改用 admin_api_assert_console_reader（內容照抄最新定義，只換權限檢查那一行）──────────

-- admin_api_home_counts：照抄 20261106013227_issue_report_triage_flow.sql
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

  IF p_global_plan_id IS NOT NULL AND EXISTS (SELECT 1 FROM public.global_plans AS plan WHERE plan.id = p_global_plan_id) THEN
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

-- admin_api_plan_info：照抄 20261013114704_admin_api_plan_progress.sql
CREATE OR REPLACE FUNCTION public.admin_api_plan_info(p_actor_id uuid, p_global_plan_id uuid)
RETURNS jsonb
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $admin_api_plan_info$
BEGIN
  PERFORM public.admin_api_assert_console_reader(p_actor_id);
  RETURN (
    SELECT jsonb_build_object(
      'id', gp.id,
      'name', gp.name,
      'plan_kind', gp.plan_kind,
      'start_date', gp.start_date,
      'end_date', gp.end_date,
      'target_books', gp.target_books,
      'rules', gp.rules,
      'is_hidden', gp.is_hidden
    )
    FROM public.global_plans AS gp
    WHERE gp.id = p_global_plan_id
  );
END;
$admin_api_plan_info$;
REVOKE ALL ON FUNCTION public.admin_api_plan_info(uuid, uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.admin_api_plan_info(uuid, uuid) TO service_role;

-- admin_api_plan_options：照抄 20261013154355_admin_api_plan_area.sql
CREATE OR REPLACE FUNCTION public.admin_api_plan_options(p_actor_id uuid)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $function$
DECLARE
  v_today date := (now() AT TIME ZONE 'Asia/Taipei')::date;
  v_plans jsonb;
  v_default uuid;
BEGIN
  PERFORM public.admin_api_assert_console_reader(p_actor_id);

  SELECT COALESCE(jsonb_agg(jsonb_build_object(
      'id', plan.id, 'name', plan.name, 'plan_kind', plan.plan_kind,
      'start_date', plan.start_date, 'end_date', plan.end_date
    ) ORDER BY plan.start_date DESC NULLS LAST, plan.name, plan.id), '[]'::jsonb)
  INTO v_plans
  FROM public.global_plans AS plan
  WHERE NOT COALESCE(plan.is_hidden, FALSE) AND COALESCE(plan.plan_kind, 'standard') <> 'church_campaign';

  -- 預設：進行中（最晚開始的）→ 還沒開始（最早開始的）→ 已結束（最晚結束的）
  SELECT plan.id INTO v_default
  FROM public.global_plans AS plan
  WHERE NOT COALESCE(plan.is_hidden, FALSE) AND COALESCE(plan.plan_kind, 'standard') <> 'church_campaign'
  ORDER BY
    CASE WHEN plan.start_date <= v_today AND (plan.end_date IS NULL OR v_today <= plan.end_date) THEN 0
         WHEN plan.start_date > v_today THEN 1
         ELSE 2 END,
    CASE WHEN plan.start_date <= v_today AND (plan.end_date IS NULL OR v_today <= plan.end_date) THEN plan.start_date END DESC NULLS LAST,
    CASE WHEN plan.start_date > v_today THEN plan.start_date END ASC NULLS LAST,
    plan.end_date DESC NULLS LAST,
    plan.id
  LIMIT 1;

  RETURN jsonb_build_object('plans', v_plans, 'default_plan_id', v_default);
END;
$function$;
REVOKE ALL ON FUNCTION public.admin_api_plan_options(uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.admin_api_plan_options(uuid) TO service_role;

-- admin_api_plan_people：照抄 20261013114704_admin_api_plan_progress.sql
CREATE OR REPLACE FUNCTION public.admin_api_plan_people(
  p_actor_id uuid,
  p_actor_role text,
  p_global_plan_id uuid,
  p_preset_key text,
  p_audit boolean DEFAULT false,
  p_request_id text DEFAULT NULL
)
RETURNS json
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $admin_api_plan_people$
DECLARE
  v_result json;
BEGIN
  PERFORM public.admin_api_assert_console_reader(p_actor_id);
  v_result := public.plan_progress_people(p_global_plan_id, p_preset_key, true, NULL, p_actor_id);
  IF p_audit IS TRUE THEN
    PERFORM audit.record('admin-api', 'view_plan_roster', 'ok', p_actor_id, p_actor_role, 'global_plans',
      NULL, p_global_plan_id::text, NULL, NULL, p_request_id,
      jsonb_build_object('people', COALESCE(json_array_length(v_result -> 'people'), 0)));
  END IF;
  RETURN v_result;
END;
$admin_api_plan_people$;
REVOKE ALL ON FUNCTION public.admin_api_plan_people(uuid, text, uuid, text, boolean, text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.admin_api_plan_people(uuid, text, uuid, text, boolean, text) TO service_role;

-- admin_api_plan_quiz：照抄 20261111093507_quiz_tab_lightning_roster.sql
CREATE OR REPLACE FUNCTION public.admin_api_plan_quiz(p_actor_id uuid, p_global_plan_id uuid, p_preset_key text)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $function$
DECLARE
  v_today date := (now() AT TIME ZONE 'Asia/Taipei')::date;
  v_plan record;
  v_people jsonb;
  v_window_end date;
  v_daily jsonb;
  v_exam jsonb;
  v_lightning jsonb;
BEGIN
  PERFORM public.admin_api_assert_console_reader(p_actor_id);

  SELECT plan.id, plan.start_date, plan.end_date INTO v_plan
  FROM public.global_plans AS plan WHERE plan.id = p_global_plan_id;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'plan_not_found' USING ERRCODE = '22023';
  END IF;
  v_window_end := LEAST(COALESCE(v_plan.end_date, v_today), v_today);

  -- 報名者：和總覽、名單同一個判定
  v_people := public.plan_progress_people(p_global_plan_id, p_preset_key, true, NULL, p_actor_id)::jsonb;
  CREATE TEMP TABLE IF NOT EXISTS pg_temp.admin_plan_quiz_enrolled (user_id uuid PRIMARY KEY, small_group_id uuid) ON COMMIT DROP;
  TRUNCATE pg_temp.admin_plan_quiz_enrolled;
  INSERT INTO pg_temp.admin_plan_quiz_enrolled (user_id, small_group_id)
  SELECT prof.id, prof.small_group_id
  FROM jsonb_array_elements(COALESCE(v_people -> 'people', '[]'::jsonb)) AS person
  JOIN public.profiles AS prof ON prof.id = (person ->> 'id')::uuid
  WHERE person -> 'enrollment' IS NOT NULL AND person -> 'enrollment' <> 'null'::jsonb;

  -- 每日小測驗（#700：統一排程後每天發給全部小組；只算作答已截止的發題，
  -- 母體＝報名者，沒有小組、收不到題的另外算 unreached）
  WITH publication AS (
    SELECT pub.id, pub.quiz_date, pub.small_group_id
    FROM public.quiz_publications AS pub
    JOIN public.daily_quizzes AS quiz ON quiz.id = pub.quiz_id AND quiz.global_plan_id = p_global_plan_id
    WHERE pub.scope_type = 'group' AND pub.quiz_date <= v_today
      AND COALESCE(pub.answer_close_at, ((pub.quiz_date + 1)::timestamp AT TIME ZONE 'Asia/Taipei')) <= now()
  ),
  eligible AS (
    SELECT DISTINCT publication.quiz_date, enrolled.user_id, publication.id AS publication_id
    FROM publication
    JOIN pg_temp.admin_plan_quiz_enrolled AS enrolled ON enrolled.small_group_id = publication.small_group_id
  ),
  answered AS (
    SELECT DISTINCT eligible.quiz_date, eligible.user_id
    FROM eligible
    JOIN public.quiz_attempts AS attempt
      ON attempt.publication_id = eligible.publication_id
     AND attempt.user_id = eligible.user_id
     AND attempt.status = 'submitted'
  ),
  per_day AS (
    SELECT day.quiz_date,
      (SELECT COUNT(DISTINCT e.user_id) FROM eligible AS e WHERE e.quiz_date = day.quiz_date)::int AS eligible,
      (SELECT COUNT(*) FROM answered AS a WHERE a.quiz_date = day.quiz_date)::int AS submitted
    FROM (SELECT DISTINCT quiz_date FROM publication) AS day
  )
  SELECT jsonb_build_object(
    'enabled', COALESCE((SELECT setting.enabled FROM public.app_feature_settings AS setting WHERE setting.key = 'daily_quiz'), FALSE),
    'configured', EXISTS (SELECT 1 FROM public.daily_quizzes AS quiz WHERE quiz.global_plan_id = p_global_plan_id)
      OR EXISTS (SELECT 1 FROM public.quiz_auto_publish_rules AS rule WHERE rule.global_plan_id = p_global_plan_id AND rule.enabled),
    'days', COALESCE((SELECT jsonb_agg(jsonb_build_object('date', per_day.quiz_date, 'eligible', per_day.eligible, 'submitted', per_day.submitted)
      ORDER BY per_day.quiz_date) FROM per_day), '[]'::jsonb),
    'participants', (SELECT COUNT(DISTINCT answered.user_id) FROM answered)::int,
    'unreached', CASE WHEN NOT EXISTS (SELECT 1 FROM publication) THEN 0 ELSE (
      SELECT COUNT(*) FROM pg_temp.admin_plan_quiz_enrolled AS enrolled
      WHERE NOT EXISTS (SELECT 1 FROM eligible WHERE eligible.user_id = enrolled.user_id)
    ) END::int
  ) INTO v_daily;

  -- 大測驗（這個計畫的試卷）
  SELECT jsonb_build_object(
    'enabled', COALESCE((SELECT setting.enabled FROM public.app_feature_settings AS setting WHERE setting.key = 'speed_reading_exam'), FALSE),
    'papers', COALESCE(jsonb_agg(jsonb_build_object(
      'id', paper.id, 'title', paper.title, 'status', paper.status,
      'open_at', paper.open_at, 'close_at', paper.close_at,
      'started', stats.started, 'submitted', stats.submitted, 'graded', stats.graded,
      'pending', stats.pending, 'enrolled_takers', stats.enrolled_takers, 'average', stats.average
    ) ORDER BY paper.open_at NULLS LAST, paper.title) FILTER (WHERE paper.id IS NOT NULL), '[]'::jsonb)
  ) INTO v_exam
  FROM public.exam_papers AS paper
  CROSS JOIN LATERAL (
    SELECT
      COUNT(DISTINCT attempt.user_id)::int AS started,
      COUNT(DISTINCT attempt.user_id) FILTER (WHERE attempt.status IN ('submitted', 'graded'))::int AS submitted,
      COUNT(DISTINCT attempt.user_id) FILTER (WHERE attempt.status = 'graded')::int AS graded,
      COUNT(DISTINCT attempt.user_id) FILTER (WHERE attempt.status = 'submitted')::int AS pending,
      COUNT(DISTINCT attempt.user_id) FILTER (WHERE attempt.user_id IN (SELECT user_id FROM pg_temp.admin_plan_quiz_enrolled))::int AS enrolled_takers,
      ROUND(AVG(attempt.total_score) FILTER (WHERE attempt.status = 'graded'), 1) AS average
    FROM public.exam_attempts AS attempt
    WHERE attempt.paper_id = paper.id AND attempt.attempt_kind = 'official' AND NOT COALESCE(attempt.is_test, FALSE)
  ) AS stats
  WHERE paper.linked_plan_id = p_global_plan_id;
  IF v_exam IS NULL THEN
    v_exam := jsonb_build_object(
      'enabled', COALESCE((SELECT setting.enabled FROM public.app_feature_settings AS setting WHERE setting.key = 'speed_reading_exam'), FALSE),
      'papers', '[]'::jsonb);
  END IF;

  -- 雲柱：計畫期間出的題、這期報名者的作答（以週一為一週）
  WITH question AS (
    SELECT q.id, q.rise_date
    FROM public.lightning_quiz_questions AS q
    WHERE q.status = 'published' AND q.rise_date BETWEEN v_plan.start_date AND v_window_end
  ),
  played AS (
    SELECT DISTINCT question.rise_date, attempt.user_id
    FROM question
    JOIN public.lightning_quiz_attempts AS attempt ON attempt.question_id = question.id AND attempt.completed_at IS NOT NULL
    JOIN pg_temp.admin_plan_quiz_enrolled AS enrolled ON enrolled.user_id = attempt.user_id
  ),
  week AS (
    SELECT date_trunc('week', question.rise_date)::date AS week_start, COUNT(*)::int AS questions
    FROM question GROUP BY 1
  )
  SELECT CASE WHEN NOT EXISTS (SELECT 1 FROM question) THEN NULL ELSE jsonb_build_object(
    'from', v_plan.start_date,
    'to', v_window_end,
    'questions', (SELECT COUNT(*) FROM question)::int,
    'participants', (SELECT COUNT(DISTINCT played.user_id) FROM played)::int,
    'weeks', COALESCE((SELECT jsonb_agg(jsonb_build_object(
        'week_start', week.week_start,
        'questions', week.questions,
        'participants', (SELECT COUNT(DISTINCT played.user_id) FROM played WHERE date_trunc('week', played.rise_date)::date = week.week_start)
      ) ORDER BY week.week_start) FROM week), '[]'::jsonb)
  ) END INTO v_lightning;

  RETURN jsonb_build_object(
    'today', v_today,
    'enrolled', (SELECT COUNT(*) FROM pg_temp.admin_plan_quiz_enrolled)::int,
    'daily', v_daily,
    'exam', v_exam,
    'lightning', v_lightning
  );
END;
$function$;
REVOKE ALL ON FUNCTION public.admin_api_plan_quiz(uuid, uuid, text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.admin_api_plan_quiz(uuid, uuid, text) TO service_role;

-- admin_api_reading_usage：照抄 20261015021009_admin_api_stats.sql
CREATE OR REPLACE FUNCTION public.admin_api_reading_usage(p_actor_id uuid, p_from date, p_to date)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $admin_api_reading_usage$
DECLARE
  v_activity jsonb;
  v_l7 jsonb;
  v_hours jsonb;
  v_days jsonb;
BEGIN
  PERFORM public.admin_api_assert_console_reader(p_actor_id);
  IF p_from IS NULL OR p_to IS NULL OR p_from > p_to THEN
    RAISE EXCEPTION 'invalid_range' USING ERRCODE = '22023';
  END IF;
  IF p_to - p_from > 179 THEN
    RAISE EXCEPTION 'range_too_long' USING ERRCODE = '22023';
  END IF;

  v_activity := public.admin_get_reading_activity(p_from, p_to, p_actor_id);
  v_l7 := public.admin_get_reading_activity_l7(p_to, p_actor_id);
  v_hours := public.admin_get_reading_hour_heatmap(p_from, p_to, p_actor_id);

  WITH chapters AS (
    SELECT (log.read_at AT TIME ZONE 'Asia/Taipei')::date AS day, count(*)::integer AS n
    FROM public.reading_logs AS log
    WHERE log.plan_id IS NOT NULL
      AND NOT EXISTS (SELECT 1 FROM public.reading_plans AS plan WHERE plan.id = log.plan_id AND plan.is_personal)
      AND log.read_at >= (p_from::timestamp AT TIME ZONE 'Asia/Taipei')
      AND log.read_at < ((p_to + 1)::timestamp AT TIME ZONE 'Asia/Taipei')
    GROUP BY 1
  )
  SELECT COALESCE(jsonb_agg(day.value || jsonb_build_object('chapters', COALESCE(chapters.n, 0)) ORDER BY day.ord), '[]'::jsonb)
  INTO v_days
  FROM jsonb_array_elements(COALESCE(v_activity -> 'days', '[]'::jsonb)) WITH ORDINALITY AS day(value, ord)
  LEFT JOIN chapters ON chapters.day::text = day.value ->> 'date';

  RETURN jsonb_build_object(
    'from', p_from::text,
    'to', p_to::text,
    'today', ((now() AT TIME ZONE 'Asia/Taipei')::date)::text,
    'days', v_days,
    'l7', v_l7,
    'hours', v_hours
  );
END;
$admin_api_reading_usage$;
REVOKE ALL ON FUNCTION public.admin_api_reading_usage(uuid, date, date) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.admin_api_reading_usage(uuid, date, date) TO service_role;

-- admin_api_registration_stats：照抄 20261015021009_admin_api_stats.sql
CREATE OR REPLACE FUNCTION public.admin_api_registration_stats(p_actor_id uuid, p_global_plan_id uuid)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $admin_api_registration_stats$
DECLARE
  v_stats jsonb;
  v_regions jsonb;
  v_zones jsonb;
BEGIN
  PERFORM public.admin_api_assert_console_reader(p_actor_id);
  IF p_global_plan_id IS NULL OR NOT EXISTS (SELECT 1 FROM public.global_plans WHERE id = p_global_plan_id) THEN
    RETURN NULL;
  END IF;

  v_stats := public.get_admin_registration_statistics(p_global_plan_id, p_actor_id);

  SELECT COALESCE(jsonb_agg(row.value ORDER BY
      CASE WHEN row.value ->> 'label' IN ('未設定', '未設定牧區') THEN 1 ELSE 0 END,
      (SELECT min(region.sort_order) FROM public.great_regions AS region WHERE region.name = row.value ->> 'label') NULLS LAST,
      row.value ->> 'label'), '[]'::jsonb)
  INTO v_regions
  FROM jsonb_array_elements(COALESCE(v_stats -> 'greatRegions', '[]'::jsonb)) AS row(value);

  WITH leaders AS (
    SELECT btrim(scope.value) AS zone, string_agg(DISTINCT btrim(profile.name), '、' ORDER BY btrim(profile.name)) AS names
    FROM public.profiles AS profile
    JOIN public.role_definitions AS role ON role.id = profile.role_id AND role.code = 'zone_leader'
    CROSS JOIN LATERAL unnest(string_to_array(
      COALESCE(NULLIF(btrim(profile.managed_zones), ''), profile.pastoral_zone, ''), ','
    )) AS scope(value)
    WHERE profile.is_active IS NOT FALSE
      AND btrim(scope.value) <> ''
      AND NULLIF(btrim(profile.name), '') IS NOT NULL
    GROUP BY 1
  ), zone_order AS (
    SELECT zone.name, min(region.sort_order) AS region_sort, min(zone.sort_order) AS zone_sort
    FROM public.pastoral_zones AS zone
    LEFT JOIN public.great_regions AS region ON region.id = zone.great_region_id
    GROUP BY zone.name
  )
  SELECT COALESCE(jsonb_agg(
      row.value || jsonb_build_object('leaderName', COALESCE(leaders.names, ''))
      ORDER BY
        CASE WHEN row.value ->> 'label' IN ('未設定', '未設定牧區') THEN 1 ELSE 0 END,
        zone_order.region_sort NULLS LAST,
        zone_order.zone_sort NULLS LAST,
        row.value ->> 'label'), '[]'::jsonb)
  INTO v_zones
  FROM jsonb_array_elements(COALESCE(v_stats -> 'pastoralZones', '[]'::jsonb)) AS row(value)
  LEFT JOIN leaders ON leaders.zone = row.value ->> 'label'
  LEFT JOIN zone_order ON zone_order.name = row.value ->> 'label';

  RETURN jsonb_build_object(
    'planId', p_global_plan_id,
    'planName', v_stats ->> 'planName',
    'summary', COALESCE(v_stats -> 'summary', '{}'::jsonb),
    'greatRegions', v_regions,
    'pastoralZones', v_zones
  );
END;
$admin_api_registration_stats$;
REVOKE ALL ON FUNCTION public.admin_api_registration_stats(uuid, uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.admin_api_registration_stats(uuid, uuid) TO service_role;

-- admin_api_team_info：照抄 20261014041833_admin_api_team_debug.sql
CREATE OR REPLACE FUNCTION public.admin_api_team_info(p_actor_id uuid, p_team_id uuid)
RETURNS jsonb
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $function$
BEGIN
  PERFORM public.admin_api_assert_console_reader(p_actor_id);
  RETURN (
    SELECT jsonb_build_object('team_id', team.id, 'plan', public._admin_api_plan_row(team.global_plan_id))
    FROM public.reading_teams AS team
    WHERE team.id = p_team_id
  );
END;
$function$;
REVOKE ALL ON FUNCTION public.admin_api_team_info(uuid, uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.admin_api_team_info(uuid, uuid) TO service_role;

-- admin_api_team_list：照抄 20261014041833_admin_api_team_debug.sql
CREATE OR REPLACE FUNCTION public.admin_api_team_list(
  p_actor_id uuid,
  p_actor_role text,
  p_global_plan_id uuid,
  p_preset_key text,
  p_request_id text DEFAULT NULL
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $function$
DECLARE
  v_team_ids uuid[];
  v_member_ids uuid[];
  v_teams jsonb;
BEGIN
  PERFORM public.admin_api_assert_console_reader(p_actor_id);
  IF NOT EXISTS (SELECT 1 FROM public.global_plans AS plan WHERE plan.id = p_global_plan_id) THEN
    RAISE EXCEPTION 'plan_not_found' USING ERRCODE = '22023';
  END IF;

  SELECT COALESCE(array_agg(team.id), ARRAY[]::uuid[]) INTO v_team_ids
  FROM public.reading_teams AS team WHERE team.global_plan_id = p_global_plan_id;
  SELECT COALESCE(array_agg(DISTINCT member.user_id), ARRAY[]::uuid[]) INTO v_member_ids
  FROM public.reading_team_members AS member WHERE member.team_id = ANY (v_team_ids);
  v_teams := public._admin_api_team_rows(v_team_ids, false);

  PERFORM audit.record('admin-api', 'view_plan_teams', 'ok', p_actor_id, p_actor_role, 'reading_teams',
    NULL, p_global_plan_id::text, NULL, NULL, p_request_id,
    jsonb_build_object('teams', jsonb_array_length(v_teams)));

  RETURN jsonb_build_object(
    'today', (now() AT TIME ZONE 'Asia/Taipei')::date,
    'teams', v_teams,
    -- 成員的報名進度：和總覽、名單同一個判定（只查這些成員；停用的帳號不在裡面）
    'people', CASE WHEN cardinality(v_member_ids) = 0 THEN '[]'::jsonb ELSE
      COALESCE((public.plan_progress_people(p_global_plan_id, p_preset_key, false, v_member_ids, p_actor_id)::jsonb) -> 'people', '[]'::jsonb) END
  );
END;
$function$;
REVOKE ALL ON FUNCTION public.admin_api_team_list(uuid, text, uuid, text, text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.admin_api_team_list(uuid, text, uuid, text, text) TO service_role;

-- admin_api_team_detail：照抄 20261014041833_admin_api_team_debug.sql
CREATE OR REPLACE FUNCTION public.admin_api_team_detail(
  p_actor_id uuid,
  p_actor_role text,
  p_team_id uuid,
  p_preset_key text,
  p_request_id text DEFAULT NULL
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $function$
DECLARE
  v_team record;
  v_member_ids uuid[];
  v_next jsonb;
BEGIN
  PERFORM public.admin_api_assert_console_reader(p_actor_id);
  SELECT team.id, team.global_plan_id, team.division, team.captain_id, team.name INTO v_team
  FROM public.reading_teams AS team WHERE team.id = p_team_id;
  IF NOT FOUND THEN
    RETURN NULL;
  END IF;

  SELECT COALESCE(array_agg(member.user_id), ARRAY[]::uuid[]) INTO v_member_ids
  FROM public.reading_team_members AS member WHERE member.team_id = v_team.id;

  SELECT COALESCE(jsonb_agg(jsonb_build_object(
      'plan', jsonb_build_object('id', target.id, 'name', target.name, 'plan_kind', target.plan_kind,
        'start_date', target.start_date, 'end_date', target.end_date),
      'carried', (
        SELECT jsonb_build_object('id', carried.id, 'name', carried.name)
        FROM public.reading_teams AS carried
        WHERE carried.global_plan_id = target.id AND carried.carried_from_team_id = v_team.id
        ORDER BY carried.created_at LIMIT 1
      ),
      'captain_team', (
        SELECT jsonb_build_object('id', other.id, 'name', other.name)
        FROM public.reading_team_members AS membership
        JOIN public.reading_teams AS other ON other.id = membership.team_id
        WHERE membership.global_plan_id = target.id AND membership.user_id = v_team.captain_id
          AND membership.division = v_team.division
        LIMIT 1
      ),
      'captain_block', public.campaign_stage_join_block_reason(target.id, v_team.captain_id),
      'member_blocks', COALESCE((
        SELECT jsonb_agg(jsonb_build_object('user_id', blocked.user_id, 'reason', blocked.reason, 'team_name', blocked.team_name)
          ORDER BY blocked.user_id)
        FROM (
          SELECT member.user_id,
            (SELECT other.name FROM public.reading_team_members AS membership
               JOIN public.reading_teams AS other ON other.id = membership.team_id
              WHERE membership.global_plan_id = target.id AND membership.user_id = member.user_id
                AND membership.division = v_team.division LIMIT 1) AS team_name,
            CASE
              WHEN EXISTS (
                SELECT 1 FROM public.reading_team_members AS membership
                WHERE membership.global_plan_id = target.id AND membership.user_id = member.user_id
                  AND membership.division = v_team.division
              ) THEN 'already_in_target_team'
              ELSE public.campaign_stage_join_block_reason(target.id, member.user_id)
            END AS reason
          FROM public.reading_team_members AS member
          WHERE member.team_id = v_team.id AND member.user_id <> v_team.captain_id
        ) AS blocked
        WHERE blocked.reason IS NOT NULL
      ), '[]'::jsonb)
    ) ORDER BY target.start_date, target.id), '[]'::jsonb)
  INTO v_next
  FROM public.global_plans AS target
  WHERE public.is_campaign_stage_kind(target.plan_kind)
    AND target.id <> v_team.global_plan_id
    AND NOT COALESCE(target.is_hidden, FALSE)
    AND public.previous_campaign_stage_plan_id(target.id) = v_team.global_plan_id;

  PERFORM audit.record('admin-api', 'view_team', 'ok', p_actor_id, p_actor_role, 'reading_teams',
    NULL, v_team.id::text, NULL, NULL, p_request_id,
    jsonb_build_object('global_plan_id', v_team.global_plan_id, 'team_name', v_team.name));

  RETURN jsonb_build_object(
    'today', (now() AT TIME ZONE 'Asia/Taipei')::date,
    'team', public._admin_api_team_rows(ARRAY[v_team.id], true) -> 0,
    'people', CASE WHEN cardinality(v_member_ids) = 0 THEN '[]'::jsonb ELSE
      COALESCE((public.plan_progress_people(v_team.global_plan_id, p_preset_key, false, v_member_ids, p_actor_id)::jsonb) -> 'people', '[]'::jsonb) END,
    'next_stages', v_next
  );
END;
$function$;
REVOKE ALL ON FUNCTION public.admin_api_team_detail(uuid, text, uuid, text, text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.admin_api_team_detail(uuid, text, uuid, text, text) TO service_role;

-- admin_api_team_history：照抄 20261014041833_admin_api_team_debug.sql
CREATE OR REPLACE FUNCTION public.admin_api_team_history(p_actor_id uuid, p_team_id uuid)
RETURNS jsonb
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $function$
BEGIN
  PERFORM public.admin_api_assert_console_reader(p_actor_id);
  RETURN jsonb_build_object(
    'records_since', (SELECT MIN(event.created_at) FROM public.reading_team_member_events AS event),
    'member_events', COALESCE((
      SELECT jsonb_agg(row_data ORDER BY at DESC, id DESC) FROM (
        SELECT event.created_at AS at, event.id,
          jsonb_build_object(
            'id', event.id, 'at', event.created_at, 'event_type', event.event_type,
            'user_id', event.user_id, 'user_name', prof.name, 'member_role', event.member_role,
            'division', event.division, 'txid', event.txid, 'db_user', event.db_user, 'app_name', event.app_name,
            'functions', public._admin_api_context_functions(event.call_context), 'call_context', event.call_context
          ) AS row_data
        FROM public.reading_team_member_events AS event
        LEFT JOIN public.profiles AS prof ON prof.id = event.user_id
        WHERE event.team_id = p_team_id
        ORDER BY event.created_at DESC, event.id DESC
        LIMIT 300
      ) AS ranked
    ), '[]'::jsonb),
    'team_events', COALESCE((
      SELECT jsonb_agg(row_data ORDER BY at DESC, id DESC) FROM (
        SELECT event.created_at AS at, event.id,
          jsonb_build_object(
            'id', event.id, 'at', event.created_at, 'event_type', event.event_type,
            'name_old', event.name_old, 'name_new', event.name_new,
            'status_old', event.status_old, 'status_new', event.status_new,
            'division_old', event.division_old, 'division_new', event.division_new,
            'plan_changed', event.global_plan_id_old IS DISTINCT FROM event.global_plan_id_new AND event.event_type = 'update',
            'captain_id', event.captain_id, 'captain_name', captain.name,
            'carried_from_team_id', event.carried_from_team_id,
            'txid', event.txid, 'db_user', event.db_user, 'app_name', event.app_name,
            'functions', public._admin_api_context_functions(event.call_context), 'call_context', event.call_context
          ) AS row_data
        FROM public.reading_teams_events AS event
        LEFT JOIN public.profiles AS captain ON captain.id = event.captain_id
        WHERE event.team_id = p_team_id
        ORDER BY event.created_at DESC, event.id DESC
        LIMIT 300
      ) AS ranked
    ), '[]'::jsonb)
  );
END;
$function$;
REVOKE ALL ON FUNCTION public.admin_api_team_history(uuid, uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.admin_api_team_history(uuid, uuid) TO service_role;

-- admin_api_team_lineage：照抄 20261014041833_admin_api_team_debug.sql
CREATE OR REPLACE FUNCTION public.admin_api_team_lineage(p_actor_id uuid, p_team_id uuid)
RETURNS jsonb
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $function$
DECLARE
  v_ids uuid[];
  v_users uuid[];
BEGIN
  PERFORM public.admin_api_assert_console_reader(p_actor_id);
  IF NOT EXISTS (SELECT 1 FROM public.reading_teams AS team WHERE team.id = p_team_id) THEN
    RETURN NULL;
  END IF;

  WITH RECURSIVE up AS (
    SELECT team.id, team.carried_from_team_id, 0 AS depth
    FROM public.reading_teams AS team WHERE team.id = p_team_id
    UNION
    SELECT parent.id, parent.carried_from_team_id, up.depth + 1
    FROM public.reading_teams AS parent
    JOIN up ON parent.id = up.carried_from_team_id
    WHERE up.depth < 20
  ),
  down AS (
    SELECT team.id, 0 AS depth
    FROM public.reading_teams AS team WHERE team.id = p_team_id
    UNION
    SELECT child.id, down.depth + 1
    FROM public.reading_teams AS child
    JOIN down ON child.carried_from_team_id = down.id
    WHERE down.depth < 20
  )
  SELECT array_agg(DISTINCT id) INTO v_ids FROM (SELECT id FROM up UNION SELECT id FROM down) AS chain;

  SELECT COALESCE(array_agg(DISTINCT member.user_id), ARRAY[]::uuid[]) INTO v_users
  FROM public.reading_team_members AS member WHERE member.team_id = ANY (v_ids);

  RETURN jsonb_build_object(
    'team_id', p_team_id,
    'teams', public._admin_api_team_rows(v_ids, false),
    'plans', COALESCE((
      SELECT jsonb_agg(jsonb_build_object('id', plan.id, 'name', plan.name, 'plan_kind', plan.plan_kind,
          'start_date', plan.start_date, 'end_date', plan.end_date) ORDER BY plan.start_date, plan.id)
      FROM public.global_plans AS plan
      WHERE plan.id IN (SELECT team.global_plan_id FROM public.reading_teams AS team WHERE team.id = ANY (v_ids))
    ), '[]'::jsonb),
    'elsewhere', COALESCE((
      SELECT jsonb_agg(jsonb_build_object('global_plan_id', membership.global_plan_id, 'division', membership.division,
          'user_id', membership.user_id, 'team_id', membership.team_id, 'team_name', other.name)
        ORDER BY membership.global_plan_id, membership.user_id)
      FROM public.reading_team_members AS membership
      JOIN public.reading_teams AS other ON other.id = membership.team_id
      WHERE membership.user_id = ANY (v_users)
        AND NOT (membership.team_id = ANY (v_ids))
        AND EXISTS (
          SELECT 1 FROM public.reading_teams AS chain_team
          WHERE chain_team.id = ANY (v_ids)
            AND chain_team.global_plan_id = membership.global_plan_id
            AND chain_team.division = membership.division
        )
    ), '[]'::jsonb),
    'names', COALESCE((
      SELECT jsonb_object_agg(prof.id::text, prof.name) FROM public.profiles AS prof WHERE prof.id = ANY (v_users)
    ), '{}'::jsonb)
  );
END;
$function$;
REVOKE ALL ON FUNCTION public.admin_api_team_lineage(uuid, uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.admin_api_team_lineage(uuid, uuid) TO service_role;

-- admin_api_team_search：照抄 20261014041833_admin_api_team_debug.sql
CREATE OR REPLACE FUNCTION public.admin_api_team_search(p_actor_id uuid, p_query text)
RETURNS jsonb
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $function$
DECLARE
  v_query text := btrim(COALESCE(p_query, ''));
  v_escaped text;
BEGIN
  PERFORM public.admin_api_assert_console_reader(p_actor_id);
  IF char_length(v_query) = 0 OR char_length(v_query) > 100 THEN
    RAISE EXCEPTION 'query_too_short' USING ERRCODE = '22023';
  END IF;
  v_escaped := replace(replace(replace(v_query, '\', '\\'), '%', '\%'), '_', '\_');

  RETURN COALESCE((
    SELECT jsonb_agg(matched.row_data ORDER BY matched.code_match DESC, matched.start_date DESC NULLS LAST, matched.name, matched.id)
    FROM (
      SELECT team.id, team.name, plan.start_date, team.invite_code = upper(v_query) AS code_match,
        jsonb_build_object(
          'id', team.id,
          'name', team.name,
          'division', team.division,
          'status', team.status,
          'member_count', (SELECT COUNT(*)::int FROM public.reading_team_members AS member WHERE member.team_id = team.id),
          'captain_name', captain.name,
          'matched_code', team.invite_code = upper(v_query),
          'plan', jsonb_build_object('id', plan.id, 'name', plan.name, 'plan_kind', plan.plan_kind,
            'start_date', plan.start_date, 'end_date', plan.end_date)
        ) AS row_data
      FROM public.reading_teams AS team
      JOIN public.global_plans AS plan ON plan.id = team.global_plan_id
      LEFT JOIN public.profiles AS captain ON captain.id = team.captain_id
      WHERE team.name ILIKE '%' || v_escaped || '%' OR team.invite_code = upper(v_query)
      ORDER BY (team.invite_code = upper(v_query)) DESC, plan.start_date DESC NULLS LAST, team.name, team.id
      LIMIT 20
    ) AS matched
  ), '[]'::jsonb);
END;
$function$;
REVOKE ALL ON FUNCTION public.admin_api_team_search(uuid, text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.admin_api_team_search(uuid, text) TO service_role;

-- ── 6. 打開回報：唯讀的人不標「管理員已讀」──────────────────────────────────────────

-- admin_api_report_thread：照抄 20261202061308_report_close_thanks.sql
CREATE OR REPLACE FUNCTION public.admin_api_report_thread(
  p_actor_id UUID,
  p_actor_role TEXT,
  p_report_id UUID,
  p_audit BOOLEAN DEFAULT TRUE,
  p_reason TEXT DEFAULT NULL,
  p_request_id TEXT DEFAULT NULL
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $admin_api_report_thread$
DECLARE
  v_report public.issue_reports%ROWTYPE;
  v_result JSONB;
BEGIN
  SELECT * INTO v_report FROM public.issue_reports WHERE id = p_report_id;
  IF NOT FOUND THEN
    RETURN NULL;
  END IF;

  SELECT jsonb_build_object(
    'report', jsonb_build_object(
      'id', v_report.id,
      'category', v_report.category,
      'status', v_report.status,
      'close_reason', v_report.close_reason,
      'description', v_report.description,
      'url', v_report.url,
      'created_at', v_report.created_at,
      'last_message_at', v_report.last_message_at,
      'closed_at', v_report.closed_at,
      'reopened_at', v_report.reopened_at,
      'thanked_at', v_report.member_thanked_at,
      -- 「呼叫前」的讀取進度：用來顯示會友讀到哪
      'admin_last_read_at', v_report.admin_last_read_at,
      'member_last_read_at', v_report.member_last_read_at,
      'has_diagnostics', COALESCE(jsonb_typeof(v_report.metadata -> 'diagnostics') = 'object', FALSE),
      'reporter', (
        SELECT jsonb_build_object(
          'id', profile.id, 'name', profile.name, 'great_region', profile.great_region,
          'pastoral_zone', profile.pastoral_zone, 'small_group', profile.small_group)
        FROM public.profiles AS profile WHERE profile.id = v_report.user_id
      )
    ),
    'messages', COALESCE((
      SELECT jsonb_agg(jsonb_build_object(
          'id', message.id,
          'author_role', message.author_role,
          'author_name', CASE WHEN message.author_role = 'admin' THEN author.name END,
          'is_internal', message.is_internal_note,
          'body', message.body,
          'created_at', message.created_at,
          'attachment_path', message.attachment_path,
          'attachment_mime', message.attachment_mime,
          'attachment_w', message.attachment_w,
          'attachment_h', message.attachment_h
        ) ORDER BY message.created_at, message.id)
      FROM public.issue_report_messages AS message
      LEFT JOIN public.profiles AS author ON author.id = message.author_id
      WHERE message.report_id = p_report_id
        AND message.attachment_path IS DISTINCT FROM 'pending'
    ), '[]'::jsonb)
  ) INTO v_result;

  -- #742：唯讀名單的人打開不標「管理員已讀」，未讀數字照舊留給系統管理員
  IF public.admin_api_is_system_admin(p_actor_id) THEN
    UPDATE public.issue_reports SET admin_last_read_at = now() WHERE id = p_report_id;
  END IF;

  IF COALESCE(p_audit, TRUE) THEN
    PERFORM audit.record('admin-api', 'view_report', 'ok', p_actor_id, p_actor_role, 'issue_reports',
      v_report.user_id, v_report.id::text, NULL, p_reason, p_request_id, NULL);
  END IF;
  RETURN v_result;
END;
$admin_api_report_thread$;
REVOKE ALL ON FUNCTION public.admin_api_report_thread(UUID, TEXT, UUID, BOOLEAN, TEXT, TEXT) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.admin_api_report_thread(UUID, TEXT, UUID, BOOLEAN, TEXT, TEXT) TO service_role;
