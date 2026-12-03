-- #743 後台唯讀名單看測驗結果：雲柱的統計、得獎與兌換，大測驗每張試卷的作答與成績。
--
-- 只放行「結果頁讀取用」的函式；所有寫入（出題、排程、公布前三名、兌換、改期限、更正答案、批改、店家帳號）
-- 維持只認系統管理員，匯出由 admin-api 的 content.manage 擋（唯讀名單沒有）。小測驗不放行。
--
-- 1. _quiz_results_reader(actor)：系統管理員，或在後台唯讀名單（admin_console_viewers，#742）上、帳號沒停用的人。
--    只給 SECURITY DEFINER 函式內部呼叫，任何角色都不能直接執行。
-- 2. 雲柱六支讀取函式：權限檢查從 _lightning_quiz_actor_is_admin 換成 _quiz_results_reader，其餘照抄最新定義。
-- 3. exam_get_stats：唯讀名單上的人當作牧者（全教會範圍、PR 值隨時可見）；原本的系統管理員、牧者、
--    各層主管不變。
-- 4. exam_list_result_papers（新）：給唯讀名單選試卷用的清單，只有標題與狀態，不含題目與答案
--    （exam_get_paper_admin 會回題目，nlc-data 也只給系統管理員）。只給 service_role（nlc-data）。
--
-- 順序：#742 的 20261203015047_admin_console_viewers.sql 要先套用（admin_console_viewers 表）。

CREATE OR REPLACE FUNCTION public._quiz_results_reader(p_actor_id UUID)
RETURNS BOOLEAN
LANGUAGE SQL
STABLE
SECURITY DEFINER
SET search_path = ''
AS $quiz_results_reader$
  SELECT p_actor_id IS NOT NULL AND (
    public.role_code((SELECT profile.role_id FROM public.profiles AS profile WHERE profile.id = p_actor_id)) = 'admin'
    OR EXISTS (
      SELECT 1
      FROM public.admin_console_viewers AS viewer
      JOIN public.profiles AS profile ON profile.id = viewer.profile_id
      WHERE viewer.profile_id = p_actor_id
        AND profile.is_active IS NOT FALSE
    )
  );
$quiz_results_reader$;
REVOKE ALL ON FUNCTION public._quiz_results_reader(UUID) FROM PUBLIC, anon, authenticated, service_role;

-- ── 雲柱：週趨勢、逐日明細（admin_get_lightning_quiz_trend）─────────────────────────────
CREATE OR REPLACE FUNCTION public.admin_get_lightning_quiz_trend(
  p_from DATE DEFAULT NULL,
  p_to DATE DEFAULT NULL,
  p_actor_id UUID DEFAULT NULL
)
RETURNS JSONB
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public
AS $$
DECLARE
  actor_id       UUID := public.resolve_quiz_actor(p_actor_id);
  total_eligible BIGINT;
  rows_j         JSONB;
BEGIN
  IF NOT public._quiz_results_reader(actor_id) THEN
    RAISE EXCEPTION 'lightning_quiz_admin_required';
  END IF;

  SELECT COUNT(*) INTO total_eligible FROM public.profiles WHERE is_active = TRUE;

  -- 只要有人作答就有一列；同一天可能有已下架的原活動與另存後發布的新活動。
  SELECT COALESCE(jsonb_agg(x ORDER BY x ->> 'riseDate', x ->> 'publishedAt' NULLS FIRST), '[]'::jsonb) INTO rows_j
  FROM (
    SELECT jsonb_build_object(
      'questionId', q.id,
      'riseDate', q.rise_date::TEXT,
      'status', q.status,
      'publishedAt', q.published_at,
      'attemptedCount', COUNT(a.id),
      'completedCount', COUNT(a.id) FILTER (WHERE a.completed_at IS NOT NULL),
      'correctCount', COUNT(a.id) FILTER (WHERE a.is_correct),
      'totalEligible', total_eligible,
      'participationRate', CASE WHEN total_eligible > 0
        THEN ROUND(COUNT(a.id) FILTER (WHERE a.completed_at IS NOT NULL)::NUMERIC / total_eligible, 4)
        ELSE 0 END,
      'avgElapsedMs', ROUND(AVG(a.elapsed_ms) FILTER (WHERE a.completed_at IS NOT NULL))
    ) AS x
    FROM public.lightning_quiz_attempts a
    JOIN public.lightning_quiz_questions q ON q.id = a.question_id
    WHERE (p_from IS NULL OR q.rise_date >= p_from)
      AND (p_to IS NULL OR q.rise_date <= p_to)
    GROUP BY q.id
  ) sub;

  RETURN jsonb_build_object('totalEligible', total_eligible, 'days', rows_j);
END;
$$;
REVOKE ALL ON FUNCTION public.admin_get_lightning_quiz_trend(date, date, uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.admin_get_lightning_quiz_trend(date, date, uuid) TO authenticated, service_role;

-- ── 雲柱：每週統計的週清單（admin_get_lightning_quiz_weeks）─────────────────────────────
CREATE OR REPLACE FUNCTION public.admin_get_lightning_quiz_weeks(
  p_from DATE DEFAULT NULL,
  p_to DATE DEFAULT NULL,
  p_actor_id UUID DEFAULT NULL
)
RETURNS JSONB
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public
AS $$
DECLARE
  actor_id       UUID := public.resolve_quiz_actor(p_actor_id);
  total_eligible BIGINT;
  rows_j         JSONB;
BEGIN
  IF NOT public._quiz_results_reader(actor_id) THEN
    RAISE EXCEPTION 'lightning_quiz_admin_required';
  END IF;

  SELECT COUNT(*) INTO total_eligible FROM public.profiles WHERE is_active = TRUE;

  WITH q AS (
    SELECT id, rise_date, date_trunc('week', rise_date)::DATE AS week_start
    FROM public.lightning_quiz_questions
    WHERE status NOT IN ('draft', 'archived')
      AND (p_from IS NULL OR rise_date >= date_trunc('week', p_from)::DATE)
      AND (p_to IS NULL OR rise_date <= p_to)
  ),
  per_user AS (
    SELECT q.week_start, a.user_id,
           COUNT(*) AS answered,
           COUNT(*) FILTER (WHERE a.is_correct) AS correct,
           SUM(a.elapsed_ms) AS elapsed_ms
    FROM q
    JOIN public.lightning_quiz_attempts a ON a.question_id = q.id AND a.completed_at IS NOT NULL
    GROUP BY q.week_start, a.user_id
  ),
  weeks AS (
    SELECT week_start, COUNT(*) AS question_count
    FROM q GROUP BY week_start
  )
  SELECT COALESCE(jsonb_agg(jsonb_build_object(
      'weekStart', w.week_start::TEXT,
      'weekEnd', (w.week_start + 6)::TEXT,
      'questionCount', w.question_count,
      'participants', COALESCE(s.participants, 0),
      'allAnswered', COALESCE(s.all_answered, 0),
      'completedAttempts', COALESCE(s.completed_attempts, 0),
      'correctAttempts', COALESCE(s.correct_attempts, 0),
      'avgElapsedMs', s.avg_elapsed_ms,
      'totalEligible', total_eligible
    ) ORDER BY w.week_start), '[]'::jsonb)
  INTO rows_j
  FROM weeks w
  LEFT JOIN LATERAL (
    SELECT COUNT(*) AS participants,
           COUNT(*) FILTER (WHERE pu.answered >= w.question_count) AS all_answered,
           SUM(pu.answered) AS completed_attempts,
           SUM(pu.correct) AS correct_attempts,
           ROUND(SUM(pu.elapsed_ms)::NUMERIC / NULLIF(SUM(pu.answered), 0)) AS avg_elapsed_ms
    FROM per_user pu WHERE pu.week_start = w.week_start
  ) s ON TRUE;

  RETURN jsonb_build_object('totalEligible', total_eligible, 'weeks', rows_j);
END;
$$;
REVOKE ALL ON FUNCTION public.admin_get_lightning_quiz_weeks(date, date, uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.admin_get_lightning_quiz_weeks(date, date, uuid) TO authenticated, service_role;

-- ── 雲柱：每週統計（admin_get_lightning_quiz_week）─────────────────────────────
CREATE OR REPLACE FUNCTION public.admin_get_lightning_quiz_week(
  p_week_start DATE,
  p_actor_id UUID DEFAULT NULL
)
RETURNS JSONB
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public
AS $$
DECLARE
  actor_id    UUID := public.resolve_quiz_actor(p_actor_id);
  week_start  DATE;
  q_ids       UUID[];
  questions_j JSONB;
  members_j   JSONB;
  eligible_j  JSONB;
BEGIN
  IF NOT public._quiz_results_reader(actor_id) THEN
    RAISE EXCEPTION 'lightning_quiz_admin_required';
  END IF;
  IF p_week_start IS NULL THEN RAISE EXCEPTION 'lightning_quiz_week_required'; END IF;
  week_start := date_trunc('week', p_week_start)::DATE;

  SELECT COALESCE(array_agg(id), ARRAY[]::UUID[]) INTO q_ids
  FROM public.lightning_quiz_questions
  WHERE status NOT IN ('draft', 'archived')
    AND rise_date BETWEEN week_start AND week_start + 6;

  SELECT COALESCE(jsonb_agg(jsonb_build_object(
      'questionId', q.id,
      'riseDate', q.rise_date::TEXT,
      'status', q.status,
      'completedCount', (SELECT COUNT(*) FROM public.lightning_quiz_attempts a WHERE a.question_id = q.id AND a.completed_at IS NOT NULL),
      'correctCount', (SELECT COUNT(*) FROM public.lightning_quiz_attempts a WHERE a.question_id = q.id AND a.completed_at IS NOT NULL AND a.is_correct)
    ) ORDER BY q.rise_date), '[]'::jsonb)
  INTO questions_j
  FROM public.lightning_quiz_questions q
  WHERE q.id = ANY(q_ids);

  WITH member_org AS (
    SELECT
      p.id,
      p.name,
      p.is_active,
      COALESCE(NULLIF(r.name, ''), NULLIF(pr.name, ''), NULLIF(btrim(p.great_region), ''), '') AS great_region,
      COALESCE(r.sort_order, pr.sort_order) AS region_sort,
      COALESCE(NULLIF(z.name, ''), NULLIF(btrim(p.pastoral_zone), ''), '') AS pastoral_zone,
      z.sort_order AS zone_sort,
      COALESCE(NULLIF(g.name, ''), NULLIF(btrim(p.small_group), ''), '') AS small_group
    FROM public.profiles p
    LEFT JOIN public.small_groups g ON g.id = p.small_group_id
    LEFT JOIN public.pastoral_zones z ON z.id = COALESCE(p.pastoral_zone_id, g.pastoral_zone_id)
    LEFT JOIN public.great_regions r ON r.id = z.great_region_id
    LEFT JOIN public.great_regions pr ON pr.id = p.great_region_id
  ),
  per_user AS (
    SELECT a.user_id,
           COUNT(*) AS answered,
           COUNT(*) FILTER (WHERE a.is_correct) AS correct,
           COALESCE(SUM(a.elapsed_ms) FILTER (WHERE a.is_correct), 0) AS correct_elapsed_ms
    FROM public.lightning_quiz_attempts a
    WHERE a.question_id = ANY(q_ids) AND a.completed_at IS NOT NULL
    GROUP BY a.user_id
  )
  SELECT
    COALESCE((
      SELECT jsonb_agg(jsonb_build_object(
        'userId', pu.user_id,
        'name', m.name,
        'greatRegion', m.great_region,
        'pastoralZone', m.pastoral_zone,
        'smallGroup', m.small_group,
        'regionSort', m.region_sort,
        'zoneSort', m.zone_sort,
        'answered', pu.answered,
        'correct', pu.correct,
        'correctElapsedMs', pu.correct_elapsed_ms
      ) ORDER BY pu.correct DESC, pu.correct_elapsed_ms, m.name)
      FROM per_user pu JOIN member_org m ON m.id = pu.user_id
    ), '[]'::jsonb),
    COALESCE((
      SELECT jsonb_agg(jsonb_build_object(
        'greatRegion', e.great_region,
        'pastoralZone', e.pastoral_zone,
        'regionSort', e.region_sort,
        'zoneSort', e.zone_sort,
        'count', e.cnt
      ))
      FROM (
        SELECT great_region, pastoral_zone, MIN(region_sort) AS region_sort, MIN(zone_sort) AS zone_sort, COUNT(*) AS cnt
        FROM member_org
        WHERE is_active = TRUE
        GROUP BY great_region, pastoral_zone
      ) e
    ), '[]'::jsonb)
  INTO members_j, eligible_j;

  RETURN jsonb_build_object(
    'weekStart', week_start::TEXT,
    'weekEnd', (week_start + 6)::TEXT,
    'questions', questions_j,
    'members', members_j,
    'eligible', eligible_j
  );
END;
$$;
REVOKE ALL ON FUNCTION public.admin_get_lightning_quiz_week(date, uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.admin_get_lightning_quiz_week(date, uuid) TO authenticated, service_role;

-- ── 雲柱：一題的作答明細（admin_get_lightning_quiz_results）─────────────────────────────
CREATE OR REPLACE FUNCTION public.admin_get_lightning_quiz_results(
  p_question_id UUID,
  p_actor_id UUID DEFAULT NULL
)
RETURNS JSONB
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public
AS $$
DECLARE
  actor_id    UUID := public.resolve_quiz_actor(p_actor_id);
  q           public.lightning_quiz_questions%ROWTYPE;
  attempts_j  JSONB;
  eligible_j  JSONB;
BEGIN
  IF NOT public._quiz_results_reader(actor_id) THEN
    RAISE EXCEPTION 'lightning_quiz_admin_required';
  END IF;

  SELECT * INTO q FROM public.lightning_quiz_questions WHERE id = p_question_id;
  IF NOT FOUND THEN RAISE EXCEPTION 'lightning_quiz_not_found'; END IF;

  WITH member_org AS (
    SELECT
      p.id,
      p.name,
      p.is_active,
      COALESCE(NULLIF(r.name, ''), NULLIF(pr.name, ''), NULLIF(btrim(p.great_region), ''), '') AS great_region,
      COALESCE(r.sort_order, pr.sort_order) AS region_sort,
      COALESCE(NULLIF(z.name, ''), NULLIF(btrim(p.pastoral_zone), ''), '') AS pastoral_zone,
      z.sort_order AS zone_sort,
      COALESCE(NULLIF(g.name, ''), NULLIF(btrim(p.small_group), ''), '') AS small_group
    FROM public.profiles p
    LEFT JOIN public.small_groups g ON g.id = p.small_group_id
    LEFT JOIN public.pastoral_zones z ON z.id = COALESCE(p.pastoral_zone_id, g.pastoral_zone_id)
    LEFT JOIN public.great_regions r ON r.id = z.great_region_id
    LEFT JOIN public.great_regions pr ON pr.id = p.great_region_id
  )
  SELECT
    COALESCE((
      SELECT jsonb_agg(jsonb_build_object(
        'userId', a.user_id,
        'name', m.name,
        'greatRegion', m.great_region,
        'pastoralZone', m.pastoral_zone,
        'smallGroup', m.small_group,
        'regionSort', m.region_sort,
        'zoneSort', m.zone_sort,
        'status', CASE WHEN a.completed_at IS NULL THEN 'in_progress'
                       WHEN a.is_correct THEN 'correct'
                       ELSE 'wrong' END,
        'elapsedMs', a.elapsed_ms,
        'completedAt', a.completed_at
      ) ORDER BY a.completed_at IS NULL, a.is_correct IS NOT TRUE, a.elapsed_ms NULLS LAST, m.name)
      FROM public.lightning_quiz_attempts a
      JOIN member_org m ON m.id = a.user_id
      WHERE a.question_id = p_question_id
    ), '[]'::jsonb),
    COALESCE((
      SELECT jsonb_agg(jsonb_build_object(
        'greatRegion', e.great_region,
        'pastoralZone', e.pastoral_zone,
        'regionSort', e.region_sort,
        'zoneSort', e.zone_sort,
        'count', e.cnt
      ))
      FROM (
        SELECT great_region, pastoral_zone, MIN(region_sort) AS region_sort, MIN(zone_sort) AS zone_sort, COUNT(*) AS cnt
        FROM member_org
        WHERE is_active = TRUE
        GROUP BY great_region, pastoral_zone
      ) e
    ), '[]'::jsonb)
  INTO attempts_j, eligible_j;

  RETURN jsonb_build_object(
    'questionId', q.id,
    'riseDate', q.rise_date::TEXT,
    'status', q.status,
    'attempts', attempts_j,
    'eligible', eligible_j
  );
END;
$$;
REVOKE ALL ON FUNCTION public.admin_get_lightning_quiz_results(uuid, uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.admin_get_lightning_quiz_results(uuid, uuid) TO authenticated, service_role;

-- ── 雲柱：得獎與兌換：這週答對名單與公布狀態（admin_get_lightning_quiz_week_ranking）─────────────────────────────
CREATE OR REPLACE FUNCTION public.admin_get_lightning_quiz_week_ranking(
  p_week_start DATE,
  p_actor_id UUID DEFAULT NULL
)
RETURNS JSONB
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public
AS $$
DECLARE
  actor_id   UUID := public.resolve_quiz_actor(p_actor_id);
  v_week     DATE;
  days_j     JSONB;
  r          public.lightning_quiz_week_rankings%ROWTYPE;
  today_tw   DATE := (NOW() AT TIME ZONE 'Asia/Taipei')::DATE;
BEGIN
  IF NOT public._quiz_results_reader(actor_id) THEN
    RAISE EXCEPTION 'lightning_quiz_admin_required';
  END IF;
  IF p_week_start IS NULL THEN RAISE EXCEPTION 'lightning_quiz_week_required'; END IF;
  v_week := date_trunc('week', p_week_start)::DATE;
  days_j := public._lightning_quiz_week_candidates(v_week);

  SELECT COALESCE(jsonb_agg(
    d || jsonb_build_object('candidates', COALESCE((
      SELECT jsonb_agg(c || jsonb_build_object('priorWins', (
        SELECT count(*)
        FROM public.lightning_quiz_vouchers v
        WHERE v.user_id = (c->>'userId')::UUID
          AND v.week_start < v_week
          AND v.voided_at IS NULL
      )) ORDER BY c_ord)
      FROM jsonb_array_elements(d->'candidates') WITH ORDINALITY AS ct(c, c_ord)
    ), '[]'::jsonb))
    ORDER BY d_ord), '[]'::jsonb)
  INTO days_j
  FROM jsonb_array_elements(days_j) WITH ORDINALITY AS dt(d, d_ord);

  SELECT * INTO r FROM public.lightning_quiz_week_rankings WHERE week_start = v_week;

  RETURN jsonb_build_object(
    'weekStart', v_week::TEXT,
    'weekEnd', (v_week + 6)::TEXT,
    'allEnded', jsonb_array_length(days_j) > 0
      AND NOT EXISTS (SELECT 1 FROM jsonb_array_elements(days_j) d WHERE NOT (d->>'ended')::BOOLEAN),
    'days', days_j,
    'publication', CASE WHEN r.week_start IS NULL THEN NULL ELSE jsonb_build_object(
      'entries', r.entries,
      'excluded', r.excluded,
      'displayDays', r.display_days,
      'displayUntil', r.display_until::TEXT,
      'publishedAt', r.published_at,
      'revoked', r.revoked_at IS NOT NULL,
      'showing', r.revoked_at IS NULL AND r.display_until >= today_tw
    ) END
  );
END;
$$;
REVOKE ALL ON FUNCTION public.admin_get_lightning_quiz_week_ranking(date, uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.admin_get_lightning_quiz_week_ranking(date, uuid) TO authenticated, service_role;

-- ── 雲柱：得獎與兌換：兌換券（admin_list_lightning_quiz_vouchers）─────────────────────────────
CREATE OR REPLACE FUNCTION public.admin_list_lightning_quiz_vouchers(
  p_week_start DATE DEFAULT NULL,
  p_actor_id UUID DEFAULT NULL
)
RETURNS JSONB
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public
AS $$
DECLARE
  actor_id UUID := public.resolve_quiz_actor(p_actor_id);
  today_tw DATE := (NOW() AT TIME ZONE 'Asia/Taipei')::DATE;
BEGIN
  IF NOT public._quiz_results_reader(actor_id) THEN
    RAISE EXCEPTION 'lightning_quiz_admin_required';
  END IF;

  RETURN jsonb_build_object(
    'today', today_tw::TEXT,
    'vouchers', COALESCE((
      SELECT jsonb_agg(
        public._lightning_quiz_voucher_json(v, today_tw)
          || jsonb_build_object('redeemedByName', COALESCE(rb.name, ''), 'userId', v.user_id)
        ORDER BY v.rise_date, v.rank)
      FROM public.lightning_quiz_vouchers v
      LEFT JOIN public.profiles rb ON rb.id = v.redeemed_by
      WHERE p_week_start IS NULL OR v.week_start = date_trunc('week', p_week_start)::DATE
    ), '[]'::jsonb)
  );
END;
$$;
REVOKE ALL ON FUNCTION public.admin_list_lightning_quiz_vouchers(date, uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.admin_list_lightning_quiz_vouchers(date, uuid) TO authenticated, service_role;

-- ── 大測驗：統計（exam_get_stats）─────────────────────────────
CREATE OR REPLACE FUNCTION public.exam_get_stats(p_paper_id uuid, p_actor_id uuid DEFAULT NULL::uuid, p_require_first_round boolean DEFAULT false, p_reading_book text DEFAULT NULL::text, p_book_chapters integer DEFAULT NULL::integer)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'pg_catalog', 'public'
AS $$
DECLARE
  actor_id UUID:=public.resolve_quiz_actor(p_actor_id);actor public.profiles%ROWTYPE;role_c TEXT;
  pr public.exam_papers%ROWTYPE;mreg TEXT[];mzon TEXT[];mgrp TEXT[];scoped UUID[];scoped_stats UUID[];scope_label TEXT;
  scope_all BOOLEAN;v_book TEXT;v_filter BOOLEAN;
  pr_visible BOOLEAN;results_pub BOOLEAN;church_scores NUMERIC[];region_avgs NUMERIC[];zone_avgs NUMERIC[];
  group_avgs NUMERIC[];team3_avgs NUMERIC[];team6_avgs NUMERIC[];
  eligible_count INTEGER;
  v_read_users UUID[];
BEGIN
  PERFORM public._exam_close_expired_papers();
  SELECT * INTO actor FROM public.profiles WHERE id=actor_id;
  role_c:=COALESCE(public.role_code(actor.role_id),'member');
  -- #743：後台唯讀名單看全教會（同牧者）
  IF role_c<>'admin' AND public._quiz_results_reader(actor_id) THEN role_c:='pastor'; END IF;
  IF role_c NOT IN('admin','pastor','great_zone_leader','zone_leader','group_leader') THEN RAISE EXCEPTION 'exam_admin_required'; END IF;
  SELECT * INTO pr FROM public.exam_papers WHERE id=p_paper_id;
  IF NOT FOUND THEN RAISE EXCEPTION 'exam_paper_not_found'; END IF;
  mreg:=ARRAY(SELECT NULLIF(BTRIM(x),'')FROM UNNEST(STRING_TO_ARRAY(COALESCE(NULLIF(actor.managed_regions,''),actor.great_region,''),','))x WHERE NULLIF(BTRIM(x),'')IS NOT NULL);
  mzon:=ARRAY(SELECT NULLIF(BTRIM(x),'')FROM UNNEST(STRING_TO_ARRAY(COALESCE(NULLIF(actor.managed_zones,''),actor.pastoral_zone,''),','))x WHERE NULLIF(BTRIM(x),'')IS NOT NULL);
  mgrp:=ARRAY(SELECT NULLIF(BTRIM(x),'')FROM UNNEST(STRING_TO_ARRAY(COALESCE(NULLIF(actor.managed_groups,''),actor.small_group,''),','))x WHERE NULLIF(BTRIM(x),'')IS NOT NULL);
  scope_label:=CASE WHEN role_c IN('admin','pastor')THEN'all' ELSE'scoped' END;
  scope_all:=(role_c IN('admin','pastor'));
  v_book:=NULLIF(BTRIM(COALESCE(p_reading_book,'')),'');
  v_filter:=COALESCE(p_require_first_round,FALSE) AND v_book IS NOT NULL;

  -- #675：「讀完一遍」一人只判斷一次，後面全部查這份名單。v_book 是 NULL 時所有用到的地方都有
  -- 先擋（NOT v_filter、v_book IS NOT NULL、CASE WHEN v_book IS NULL），所以不用算。
  IF v_book IS NOT NULL THEN
    v_read_users:=ARRAY(
      SELECT u.user_id
      FROM(SELECT DISTINCT a.user_id FROM public.exam_attempts a
           WHERE a.paper_id=pr.id AND a.attempt_kind='official' AND NOT a.is_test)u
      WHERE public._user_read_book_once(u.user_id,v_book,p_book_chapters));
  END IF;

  SELECT COALESCE(array_agg(a.id),'{}')INTO scoped
  FROM public.exam_attempts a JOIN public.profiles p ON p.id=a.user_id
  WHERE a.paper_id=pr.id AND a.attempt_kind='official' AND NOT a.is_test AND(
    role_c IN('admin','pastor')OR(role_c='great_zone_leader' AND p.great_region=ANY(mreg))
    OR(role_c='zone_leader' AND p.pastoral_zone=ANY(mzon))
    OR(role_c='group_leader' AND p.small_group=ANY(mgrp)));

  -- 只統計已讀完該書卷一遍的人（toggle 開啟時）
  IF v_filter THEN
    SELECT COALESCE(array_agg(a.id),'{}')INTO scoped_stats
    FROM public.exam_attempts a
    WHERE a.id=ANY(scoped) AND a.user_id=ANY(v_read_users);
  ELSE
    scoped_stats:=scoped;
  END IF;

  -- 參與率的應考母體：範圍內 is_active 會友；有綁定計畫的卷只算有登記那個
  -- 計畫讀經進度的人（跟團隊排行「這個計畫底下」同一套邏輯），獨立測驗卷
  -- （沒綁定）母體就是範圍內全部 is_active 會友。
  SELECT COUNT(*)INTO eligible_count
  FROM public.profiles p
  WHERE p.is_active=TRUE AND(
    role_c IN('admin','pastor')OR(role_c='great_zone_leader' AND p.great_region=ANY(mreg))
    OR(role_c='zone_leader' AND p.pastoral_zone=ANY(mzon))
    OR(role_c='group_leader' AND p.small_group=ANY(mgrp)))
    AND(pr.linked_plan_id IS NULL OR EXISTS(
      SELECT 1 FROM public.reading_plans rp WHERE rp.user_id=p.id AND rp.global_plan_id=pr.linked_plan_id));

  results_pub:=pr.results_published_at IS NOT NULL;
  pr_visible:=results_pub OR scope_all;
  IF pr_visible THEN
    church_scores:=ARRAY(SELECT a.total_score FROM public.exam_attempts a
      WHERE a.paper_id=pr.id AND a.attempt_kind='official' AND NOT a.is_test AND a.status='graded' AND a.total_score IS NOT NULL
        AND(NOT v_filter OR a.user_id=ANY(v_read_users)));
    region_avgs:=ARRAY(SELECT ROUND(AVG(a.total_score)::numeric,1)FROM public.exam_attempts a JOIN public.profiles p ON p.id=a.user_id
      WHERE a.paper_id=pr.id AND a.attempt_kind='official' AND NOT a.is_test AND a.status='graded'
        AND(NOT v_filter OR a.user_id=ANY(v_read_users))
      GROUP BY COALESCE(NULLIF(p.great_region,''),'（未分區）'));
    zone_avgs:=ARRAY(SELECT ROUND(AVG(a.total_score)::numeric,1)FROM public.exam_attempts a JOIN public.profiles p ON p.id=a.user_id
      WHERE a.paper_id=pr.id AND a.attempt_kind='official' AND NOT a.is_test AND a.status='graded'
        AND(NOT v_filter OR a.user_id=ANY(v_read_users))
      GROUP BY COALESCE(NULLIF(p.great_region,''),'（未分區）'),COALESCE(NULLIF(p.pastoral_zone,''),'（未分牧區）'));
    group_avgs:=ARRAY(SELECT ROUND(AVG(a.total_score)::numeric,1)FROM public.exam_attempts a JOIN public.profiles p ON p.id=a.user_id
      WHERE a.paper_id=pr.id AND a.attempt_kind='official' AND NOT a.is_test AND a.status='graded'
        AND(NOT v_filter OR a.user_id=ANY(v_read_users))
      GROUP BY COALESCE(NULLIF(p.pastoral_zone,''),'（未分牧區）'),COALESCE(NULLIF(p.small_group,''),'（未分組）'));
    team3_avgs:=public._exam_team_avg_pop(pr.id,3);
    team6_avgs:=public._exam_team_avg_pop(pr.id,6);
  END IF;

  RETURN jsonb_build_object(
    'paper',jsonb_build_object('id',pr.id,'title',pr.title,'status',pr.status,'totalPoints',pr.total_points,'linkedPlanId',pr.linked_plan_id),
    'scope',scope_label,'prVisible',pr_visible,'resultsPublished',results_pub,
    'readingBook',v_book,'requireFirstRound',v_filter,
    'overall',(SELECT jsonb_build_object('attempts',COUNT(*),
      'submitted',COUNT(*)FILTER(WHERE a.status IN('submitted','graded')),
      'graded',COUNT(*)FILTER(WHERE a.status='graded'),'inProgress',COUNT(*)FILTER(WHERE a.status='in_progress'),
      'avgAuto',ROUND(AVG(a.auto_score)FILTER(WHERE a.status IN('submitted','graded'))::numeric,1),
      'avgManual',ROUND(AVG(a.manual_score)FILTER(WHERE a.status='graded')::numeric,1),
      'avgTotal',ROUND(AVG(a.total_score)FILTER(WHERE a.status='graded')::numeric,1),
      'maxTotal',MAX(a.total_score)FILTER(WHERE a.status='graded'),'minTotal',MIN(a.total_score)FILTER(WHERE a.status='graded'),
      'eligibleCount',eligible_count,
      'participationRate',CASE WHEN eligible_count>0
        THEN ROUND(COUNT(*)FILTER(WHERE a.status IN('submitted','graded'))::numeric/eligible_count,3) ELSE NULL END,
      'notReadCount',(SELECT COUNT(*)FROM public.exam_attempts a2 WHERE a2.id=ANY(scoped)AND a2.status IN('submitted','graded')
        AND v_book IS NOT NULL AND NOT a2.user_id=ANY(v_read_users)))
      FROM public.exam_attempts a WHERE a.id=ANY(scoped_stats)),
    'byRegion',COALESCE((SELECT jsonb_agg(jsonb_build_object('name',x.name,'count',x.count,'graded',x.graded,
      'avgTotal',x."avgTotal",'pr',CASE WHEN pr_visible THEN public._exam_pr(x."avgTotal",region_avgs)ELSE NULL END)
      ORDER BY x.sort_order NULLS LAST,x.name)FROM(
      SELECT COALESCE(NULLIF(p.great_region,''),'（未分區）')name,gr.sort_order,COUNT(*)count,
        COUNT(*)FILTER(WHERE a.status='graded')graded,ROUND(AVG(a.total_score)FILTER(WHERE a.status='graded')::numeric,1)"avgTotal"
      FROM public.exam_attempts a JOIN public.profiles p ON p.id=a.user_id
      LEFT JOIN public.great_regions gr ON gr.name=p.great_region
      WHERE a.id=ANY(scoped_stats)AND a.status IN('submitted','graded')GROUP BY 1,gr.sort_order)x),'[]'::jsonb),
    'byZone',COALESCE((SELECT jsonb_agg(jsonb_build_object('region',x.region,'name',x.name,'count',x.count,'graded',x.graded,
      'avgTotal',x."avgTotal",'pr',CASE WHEN pr_visible THEN public._exam_pr(x."avgTotal",zone_avgs)ELSE NULL END)
      ORDER BY x.region_sort NULLS LAST,x.zone_sort NULLS LAST,x.region,x.name)FROM(
      SELECT COALESCE(NULLIF(p.great_region,''),'（未分區）')region,
        COALESCE(NULLIF(p.pastoral_zone,''),'（未分牧區）')name,
        gr.sort_order region_sort,pz.sort_order zone_sort,COUNT(*)count,
        COUNT(*)FILTER(WHERE a.status='graded')graded,ROUND(AVG(a.total_score)FILTER(WHERE a.status='graded')::numeric,1)"avgTotal"
      FROM public.exam_attempts a JOIN public.profiles p ON p.id=a.user_id
      LEFT JOIN public.great_regions gr ON gr.name=p.great_region
      LEFT JOIN public.pastoral_zones pz ON pz.name=p.pastoral_zone AND pz.great_region_id=gr.id
      WHERE a.id=ANY(scoped_stats)AND a.status IN('submitted','graded')GROUP BY 1,2,gr.sort_order,pz.sort_order)x),'[]'::jsonb),
    'byGroup',COALESCE((SELECT jsonb_agg(jsonb_build_object('zone',x.zone,'name',x.name,'count',x.count,'graded',x.graded,
      'avgTotal',x."avgTotal",'pr',CASE WHEN pr_visible THEN public._exam_pr(x."avgTotal",group_avgs)ELSE NULL END)
      ORDER BY x.zone_sort NULLS LAST,x.zone,x.name)FROM(
      SELECT COALESCE(NULLIF(p.pastoral_zone,''),'（未分牧區）')zone,
        COALESCE(NULLIF(p.small_group,''),'（未分組）')name,
        pz.sort_order zone_sort,COUNT(*)count,
        COUNT(*)FILTER(WHERE a.status='graded')graded,ROUND(AVG(a.total_score)FILTER(WHERE a.status='graded')::numeric,1)"avgTotal"
      FROM public.exam_attempts a JOIN public.profiles p ON p.id=a.user_id
      LEFT JOIN public.great_regions gr ON gr.name=p.great_region
      LEFT JOIN public.pastoral_zones pz ON pz.name=p.pastoral_zone AND pz.great_region_id=gr.id
      WHERE a.id=ANY(scoped_stats)AND a.status IN('submitted','graded')GROUP BY 1,2,pz.sort_order)x),'[]'::jsonb),
    -- 沒綁定計畫的獨立測驗卷不顯示任何團隊統計（byTeamSize / teamRanking）：
    -- 沒有計畫脈絡就沒有「這份卷的團隊」這個概念，硬要算只會把毫不相干、
    -- 剛好也在某個 3/6 人隊的人湊在一起，變成誤導性的假資訊。byTeamSize 的
    -- 隊員身分判定也加 m.global_plan_id=pr.linked_plan_id，只認「在這個計畫
    -- 底下」的隊籍——不然即使這個計畫本身沒隊，個人若剛好在別的計畫掛著
    -- 3/6 人隊，也會被誤算進來，一樣是誤導性資訊。
    'byTeamSize',CASE WHEN pr.linked_plan_id IS NULL THEN '[]'::jsonb ELSE
      COALESCE((SELECT jsonb_agg(jsonb_build_object('label',b.label,'count',b.cnt,
      'graded',b.graded,'avgTotal',b.avg_total)ORDER BY b.sort)FROM(
      SELECT bl.label,bl.sort,COUNT(*)FILTER(WHERE bl.member)cnt,
        COUNT(*)FILTER(WHERE bl.member AND a.status='graded')graded,
        ROUND(AVG(a.total_score)FILTER(WHERE bl.member AND a.status='graded')::numeric,1)avg_total
      FROM public.exam_attempts a CROSS JOIN LATERAL(VALUES
        ('3 人團隊'::text,1,EXISTS(SELECT 1 FROM public.reading_team_members m WHERE m.user_id=a.user_id AND m.division=3 AND m.global_plan_id=pr.linked_plan_id)),
        ('6 人團隊'::text,2,EXISTS(SELECT 1 FROM public.reading_team_members m WHERE m.user_id=a.user_id AND m.division=6 AND m.global_plan_id=pr.linked_plan_id)),
        ('未組隊'::text,3,NOT EXISTS(SELECT 1 FROM public.reading_team_members m WHERE m.user_id=a.user_id AND m.division IN(3,6) AND m.global_plan_id=pr.linked_plan_id))
      )bl(label,sort,member)WHERE a.id=ANY(scoped_stats)AND a.status IN('submitted','graded')
      GROUP BY bl.label,bl.sort)b WHERE b.cnt>0),'[]'::jsonb)
    END,
    'teamRanking',COALESCE((
      WITH RECURSIVE team_root(id,anchor)AS(
        SELECT rt.id,rt.id FROM public.reading_teams rt
        WHERE rt.carried_from_team_id IS NULL
           OR NOT EXISTS(SELECT 1 FROM public.reading_teams p WHERE p.id=rt.carried_from_team_id)
        UNION ALL
        SELECT rt.id,r.anchor FROM public.reading_teams rt
        JOIN team_root r ON rt.carried_from_team_id=r.id
      ),
      -- 排行榜只跟著試卷自己綁定的 pr.linked_plan_id 走，沒有其他判斷/猜測：
      -- 沒綁定就直接 WHERE FALSE，candidate 集合是空的，teamRanking 自然是
      -- []（不用團隊排名）；有綁定但那個計畫底下根本沒登記任何 3/6 人隊，
      -- candidate 集合一樣是空的，同樣自然變成 []（計畫本身沒有團隊資訊也
      -- 不用團隊排名）——兩種情況都不用另外判斷，讓 SQL 本身自然產生空結果。
      -- 有隊的話，每條隊伍鏈只留「屬於這個計畫」的那一節：已經升到下一階段
      -- 的隊伍鏈，找不到符合的一節就整支從候選中消失，同一條鏈也不重複認列。
      latest_team AS(
        SELECT DISTINCT ON(tr.anchor,rt.division)
          rt.id team_id,rt.name,rt.division,rt.global_plan_id,rt.captain_id
        FROM public.reading_teams rt
        JOIN team_root tr ON tr.id=rt.id
        WHERE rt.division IN(3,6)
          AND pr.linked_plan_id IS NOT NULL
          AND rt.global_plan_id=pr.linked_plan_id
        ORDER BY tr.anchor,rt.division,rt.created_at DESC,rt.id DESC
      )
      -- 分數只算「有作答（且開關開時＝有讀完）」的成員（scoped_stats），分母固定 division。
      -- 缺口再拆三類讓管理員看得出原因：
      --   notRead    ＝有考試、但沒讀完該書卷（開關開時不計分；開關關時恆 0）
      --   notTested  ＝隊員本人完全沒有這份測驗的 submitted/graded 作答
      --   emptySlots ＝隊伍沒滿 division 人
      SELECT jsonb_agg(jsonb_build_object('teamId',t.team_id,'name',t.name,
        'division',t.division,'rank',t.rnk,'completed',t.completed,'submitted',t.submitted_cnt,
        'notRead',t.not_read_cnt,'notTested',t.not_tested_cnt,'emptySlots',t.empty_slots,
        'greatRegion',t.captain_region,'pastoralZone',t.captain_zone,
        'teamTotal',t.team_total,'avgTotal',t.avg_total,
        'pr',CASE WHEN pr_visible AND t.submitted_cnt>0
          THEN public._exam_pr(t.avg_total,CASE t.division WHEN 3 THEN team3_avgs WHEN 6 THEN team6_avgs END)
          ELSE NULL END)
        ORDER BY t.division,t.rnk,t.name)
      FROM(
        SELECT ranked.team_id,ranked.name,ranked.division,ranked.completed,ranked.submitted_cnt,
          ranked.not_read_cnt,ranked.not_tested_cnt,ranked.empty_slots,
          ranked.team_total,ranked.avg_total,ranked.captain_region,ranked.captain_zone,
          RANK()OVER(PARTITION BY ranked.division ORDER BY ranked.avg_total DESC)rnk
        FROM(
          SELECT lt.team_id,lt.name,lt.division,cap.great_region captain_region,cap.pastoral_zone captain_zone,
            COUNT(a.id)FILTER(WHERE a.id=ANY(scoped_stats)AND a.status='graded')completed,
            COUNT(a.id)FILTER(WHERE a.id=ANY(scoped_stats)AND a.status IN('submitted','graded'))submitted_cnt,
            GREATEST(0,COUNT(a.id)FILTER(WHERE a.status IN('submitted','graded'))
              -COUNT(a.id)FILTER(WHERE a.id=ANY(scoped_stats)AND a.status IN('submitted','graded')))not_read_cnt,
            GREATEST(0,COUNT(DISTINCT m.user_id)
              -COUNT(a.id)FILTER(WHERE a.status IN('submitted','graded')))not_tested_cnt,
            GREATEST(0,lt.division-COUNT(DISTINCT m.user_id))empty_slots,
            COALESCE(SUM(a.total_score)FILTER(WHERE a.id=ANY(scoped_stats)AND a.status='graded'),0)team_total,
            ROUND(COALESCE(SUM(a.total_score)FILTER(WHERE a.id=ANY(scoped_stats)AND a.status='graded'),0)::numeric/lt.division,1)avg_total
          FROM latest_team lt
          LEFT JOIN public.profiles cap ON cap.id=lt.captain_id
          JOIN public.reading_team_members m ON m.team_id=lt.team_id
          LEFT JOIN public.exam_attempts a
            ON a.user_id=m.user_id AND a.paper_id=pr.id AND a.attempt_kind='official' AND NOT a.is_test AND a.id=ANY(scoped)
          GROUP BY lt.team_id,lt.name,lt.division,lt.global_plan_id,cap.great_region,cap.pastoral_zone
          -- lt 已經是「屬於 linked_plan_id 的隊」（latest_team 的 WHERE 保證），
          -- 這裡只差要不要對 admin 顯示 0 分墊底的隊；範圍主管一律只看有人作答的隊。
          HAVING scope_all OR COUNT(a.id)FILTER(WHERE a.status IN('submitted','graded'))>0
        )ranked
      )t
    ),'[]'::jsonb),
    'byQuestion',COALESCE((SELECT jsonb_agg(x ORDER BY x."sectionRank",x.position)FROM(
      SELECT q.section,q.position,public._exam_section_rank(q.section)"sectionRank",COUNT(ea.*)answered,
        COUNT(ea.*)FILTER(WHERE ea.auto_correct)correct,
        ROUND((COUNT(ea.*)FILTER(WHERE ea.auto_correct))::numeric/NULLIF(COUNT(ea.*),0),3)"correctRate"
      FROM public.exam_questions q JOIN public.exam_answers ea ON ea.question_id=q.id
      JOIN public.exam_attempts a ON a.id=ea.attempt_id AND a.status IN('submitted','graded')AND a.id=ANY(scoped_stats)
      WHERE q.paper_id=pr.id AND q.section<>'shortanswer' GROUP BY q.id,q.section,q.position)x),'[]'::jsonb),
    'roster',COALESCE((
      WITH pop AS MATERIALIZED(
        SELECT a2.total_score,
          COALESCE(NULLIF(p2.pastoral_zone,''),'（未分牧區）')zone_key,
          COALESCE(NULLIF(p2.small_group,''),'（未分組）')group_key
        FROM public.exam_attempts a2 JOIN public.profiles p2 ON p2.id=a2.user_id
        WHERE a2.paper_id=pr.id AND a2.attempt_kind='official' AND NOT a2.is_test AND a2.status='graded' AND a2.total_score IS NOT NULL
          AND(NOT v_filter OR a2.user_id=ANY(v_read_users))
      ),
      zone_pop AS(SELECT pop.zone_key,array_agg(pop.total_score)scores FROM pop GROUP BY pop.zone_key),
      group_pop AS(SELECT pop.group_key,array_agg(pop.total_score)scores FROM pop GROUP BY pop.group_key)
      SELECT jsonb_agg(jsonb_build_object('userId',a.user_id,'name',p.name,
      'greatRegion',p.great_region,'pastoralZone',p.pastoral_zone,'smallGroup',p.small_group,
      'teamLabel',(SELECT CASE WHEN bool_or(m.division=3)AND bool_or(m.division=6)THEN'3+6 人團隊'
        WHEN bool_or(m.division=3)THEN'3 人團隊' WHEN bool_or(m.division=6)THEN'6 人團隊' ELSE'個人'END
        FROM public.reading_team_members m WHERE m.user_id=a.user_id),
      'status',a.status,'autoScore',a.auto_score,'manualScore',a.manual_score,'totalScore',a.total_score,
      'submittedAt',a.submitted_at,
      'timeSeconds',CASE WHEN a.submitted_at IS NOT NULL AND a.started_at IS NOT NULL
        THEN GREATEST(0,FLOOR(EXTRACT(EPOCH FROM(a.submitted_at-a.started_at)))::INT) ELSE NULL END,
      'firstRoundDone',CASE WHEN v_book IS NULL THEN NULL ELSE a.user_id=ANY(v_read_users)END,
      'prChurch',CASE WHEN pr_visible AND a.status='graded'
        AND(NOT v_filter OR a.user_id=ANY(v_read_users))
        THEN public._exam_pr(a.total_score,church_scores)ELSE NULL END,
      'prZone',CASE WHEN pr_visible AND a.status='graded'
        AND(NOT v_filter OR a.user_id=ANY(v_read_users))
        THEN public._exam_pr(a.total_score,
        (SELECT z.scores FROM zone_pop z WHERE z.zone_key=COALESCE(NULLIF(p.pastoral_zone,''),'（未分牧區）')))
        ELSE NULL END,
      'prGroup',CASE WHEN pr_visible AND a.status='graded'
        AND(NOT v_filter OR a.user_id=ANY(v_read_users))
        THEN public._exam_pr(a.total_score,
        (SELECT g.scores FROM group_pop g WHERE g.group_key=COALESCE(NULLIF(p.small_group,''),'（未分組）')))
        ELSE NULL END)
      ORDER BY a.total_score DESC NULLS LAST,a.submitted_at ASC)
      FROM public.exam_attempts a JOIN public.profiles p ON p.id=a.user_id
      WHERE a.id=ANY(scoped)AND a.status IN('submitted','graded')),'[]'::jsonb)
  );
END;
$$;
REVOKE ALL ON FUNCTION public.exam_get_stats(uuid, uuid, boolean, text, integer) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.exam_get_stats(uuid, uuid, boolean, text, integer) TO authenticated, service_role;

-- ── 大測驗：唯讀名單選試卷用的清單（exam_list_result_papers，新）─────────────
-- 準備中（draft）的卷還沒有人作答，不列。新的在前（同 exam_get_paper_admin）。
CREATE OR REPLACE FUNCTION public.exam_list_result_papers(p_actor_id UUID DEFAULT NULL)
RETURNS JSONB
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $exam_list_result_papers$
DECLARE
  actor_id UUID := public.resolve_quiz_actor(p_actor_id);
BEGIN
  IF NOT public._quiz_results_reader(actor_id) THEN
    RAISE EXCEPTION 'exam_admin_required';
  END IF;
  RETURN jsonb_build_object('papers', COALESCE((
    SELECT jsonb_agg(jsonb_build_object(
      'id', paper.id,
      'title', paper.title,
      'status', paper.status,
      'openAt', paper.open_at,
      'closeAt', paper.close_at
    ) ORDER BY paper.created_at DESC)
    FROM public.exam_papers AS paper
    WHERE paper.status <> 'draft'
  ), '[]'::jsonb));
END;
$exam_list_result_papers$;
REVOKE ALL ON FUNCTION public.exam_list_result_papers(UUID) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.exam_list_result_papers(UUID) TO service_role;
