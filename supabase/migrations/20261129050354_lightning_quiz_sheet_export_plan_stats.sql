-- ============================================================================
-- 20261129050354_lightning_quiz_sheet_export_plan_stats.sql  —  #729 每天工作表右上角統計
--
-- 維護者手動整理的表右上角有「參與計畫人數／參與率／答對率」，匯出照這個格式補上
-- （定案見 #729 2026-11-29 留言）：
--   * 參與計畫人數＝題目日期進行中的「全教會計畫」報名人數：global_plans.source_plan_id IS NULL
--     （不算大區梯次）、日期涵蓋、有人報名（報名 0 人的設定用計畫不算）；同一天有不只一個就取聯集。
--     只算啟用中的會友（profiles.is_active）。
--   * 參與率分子＝有送出、且有報名上述計畫的人（未完成、梯次會友都不算）。
--   * 答對率＝答對人數 ÷ 送出人數，同樣只算有報名的人。
--   * 週彙總：計畫人數取這週各題日期的聯集；參與＝這週至少送出一題且有報名的人數；
--     答對率＝答對題數 ÷ 送出題數（只算有報名的人）。
--   * 名單本身不變（仍列出所有作答的人）。
--
-- 1. _lightning_quiz_plan_members_on(date)：那天的全教會計畫報名者（service_role 專用）。
-- 2. lightning_quiz_week_sheet_export：每題多 planCount／planSubmitted／planCorrect，
--    最上層多 plan { count, participants, answered, correct }。其餘照 20261129024946，權限不變。
-- 只多欄位：舊版 Edge Function 照常運作。冪等、順序不限。
-- ============================================================================

-- ── 1. 某天進行中的全教會計畫報名者 ────────────────────────────────────────────
CREATE OR REPLACE FUNCTION public._lightning_quiz_plan_members_on(p_date DATE)
RETURNS TABLE (user_id UUID)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, public
AS $$
  SELECT DISTINCT rp.user_id
  FROM public.global_plans gp
  JOIN public.reading_plans rp ON rp.global_plan_id = gp.id
  JOIN public.profiles p ON p.id = rp.user_id AND p.is_active = TRUE
  WHERE gp.source_plan_id IS NULL
    AND gp.start_date <= p_date
    AND gp.end_date >= p_date;
$$;
REVOKE ALL ON FUNCTION public._lightning_quiz_plan_members_on(date) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public._lightning_quiz_plan_members_on(date) TO service_role;

-- ── 2. 匯出資料多帶計畫統計 ────────────────────────────────────────────────────
CREATE OR REPLACE FUNCTION public.lightning_quiz_week_sheet_export(p_week_start DATE DEFAULT NULL)
RETURNS JSONB
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, public
AS $$
DECLARE
  week_start  DATE := date_trunc('week', COALESCE(p_week_start, (NOW() AT TIME ZONE 'Asia/Taipei')::DATE))::DATE;
  questions_j JSONB;
  members_j   JSONB;
  plan_j      JSONB;
BEGIN
  WITH member_org AS (
    SELECT
      p.id,
      p.name,
      COALESCE(NULLIF(r.name, ''), NULLIF(pr.name, ''), NULLIF(btrim(p.great_region), ''), '') AS great_region,
      COALESCE(NULLIF(z.name, ''), NULLIF(btrim(p.pastoral_zone), ''), '') AS pastoral_zone,
      COALESCE(NULLIF(g.name, ''), NULLIF(btrim(p.small_group), ''), '') AS small_group
    FROM public.profiles p
    LEFT JOIN public.small_groups g ON g.id = p.small_group_id
    LEFT JOIN public.pastoral_zones z ON z.id = COALESCE(p.pastoral_zone_id, g.pastoral_zone_id)
    LEFT JOIN public.great_regions r ON r.id = z.great_region_id
    LEFT JOIN public.great_regions pr ON pr.id = p.great_region_id
  ),
  q AS (
    SELECT q0.*,
           ROW_NUMBER() OVER (PARTITION BY q0.rise_date ORDER BY q0.rise_time_start, q0.created_at, q0.id) AS day_number,
           COUNT(*) OVER (PARTITION BY q0.rise_date) AS day_count
    FROM public.lightning_quiz_questions q0
    WHERE q0.status = 'published'
      AND q0.rise_date BETWEEN week_start AND week_start + 6
  )
  SELECT COALESCE(jsonb_agg(jsonb_build_object(
      'questionId', q.id,
      'riseDate', q.rise_date::TEXT,
      'riseTimeStart', to_char(q.rise_time_start, 'HH24:MI'),
      'riseTimeEnd', to_char(q.rise_time_end, 'HH24:MI'),
      'questionNumber', q.day_number,
      'questionCount', q.day_count,
      'ended', public._lightning_quiz_window_ended(q.rise_date, q.rise_time_end),
      'planCount', (SELECT COUNT(*) FROM public._lightning_quiz_plan_members_on(q.rise_date)),
      'planSubmitted', (
        SELECT COUNT(*) FROM public.lightning_quiz_attempts a
        WHERE a.question_id = q.id AND a.completed_at IS NOT NULL
          AND a.user_id IN (SELECT pm.user_id FROM public._lightning_quiz_plan_members_on(q.rise_date) pm)
      ),
      'planCorrect', (
        SELECT COUNT(*) FROM public.lightning_quiz_attempts a
        WHERE a.question_id = q.id AND a.completed_at IS NOT NULL AND a.is_correct
          AND a.user_id IN (SELECT pm.user_id FROM public._lightning_quiz_plan_members_on(q.rise_date) pm)
      ),
      'attempts', COALESCE((
        SELECT jsonb_agg(jsonb_build_object(
          'userId', a.user_id,
          'name', COALESCE(m.name, ''),
          'greatRegion', COALESCE(m.great_region, ''),
          'pastoralZone', COALESCE(m.pastoral_zone, ''),
          'smallGroup', COALESCE(m.small_group, ''),
          'status', CASE WHEN a.completed_at IS NULL THEN 'in_progress'
                         WHEN a.is_correct THEN 'correct'
                         ELSE 'wrong' END,
          'elapsedMs', a.elapsed_ms,
          'completedAt', a.completed_at
        ) ORDER BY
            CASE WHEN a.completed_at IS NULL THEN 2 WHEN a.is_correct THEN 0 ELSE 1 END,
            a.elapsed_ms NULLS LAST, a.completed_at, m.name, a.user_id)
        FROM public.lightning_quiz_attempts a
        LEFT JOIN member_org m ON m.id = a.user_id
        WHERE a.question_id = q.id
      ), '[]'::jsonb)
    ) ORDER BY q.rise_date, q.rise_time_start, q.created_at, q.id), '[]'::jsonb)
  INTO questions_j
  FROM q;

  WITH member_org AS (
    SELECT
      p.id,
      p.name,
      COALESCE(NULLIF(r.name, ''), NULLIF(pr.name, ''), NULLIF(btrim(p.great_region), ''), '') AS great_region,
      COALESCE(NULLIF(z.name, ''), NULLIF(btrim(p.pastoral_zone), ''), '') AS pastoral_zone,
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
    JOIN public.lightning_quiz_questions q ON q.id = a.question_id
    WHERE q.status = 'published'
      AND q.rise_date BETWEEN week_start AND week_start + 6
      AND a.completed_at IS NOT NULL
    GROUP BY a.user_id
  )
  SELECT COALESCE(jsonb_agg(jsonb_build_object(
      'userId', pu.user_id,
      'name', COALESCE(m.name, ''),
      'greatRegion', COALESCE(m.great_region, ''),
      'pastoralZone', COALESCE(m.pastoral_zone, ''),
      'smallGroup', COALESCE(m.small_group, ''),
      'answered', pu.answered,
      'correct', pu.correct,
      'correctElapsedMs', pu.correct_elapsed_ms
    ) ORDER BY pu.correct DESC, pu.correct_elapsed_ms, m.name, pu.user_id), '[]'::jsonb)
  INTO members_j
  FROM per_user pu
  LEFT JOIN member_org m ON m.id = pu.user_id;

  -- 週的計畫統計：這週各題日期的報名者聯集
  WITH plan_members AS (
    SELECT DISTINCT pm.user_id
    FROM (SELECT DISTINCT rise_date FROM public.lightning_quiz_questions
          WHERE status = 'published' AND rise_date BETWEEN week_start AND week_start + 6) d
    CROSS JOIN LATERAL public._lightning_quiz_plan_members_on(d.rise_date) pm
  ),
  plan_attempts AS (
    SELECT a.user_id, a.is_correct
    FROM public.lightning_quiz_attempts a
    JOIN public.lightning_quiz_questions q ON q.id = a.question_id
    WHERE q.status = 'published'
      AND q.rise_date BETWEEN week_start AND week_start + 6
      AND a.completed_at IS NOT NULL
      AND a.user_id IN (SELECT user_id FROM plan_members)
  )
  SELECT jsonb_build_object(
    'count', (SELECT COUNT(*) FROM plan_members),
    'participants', (SELECT COUNT(DISTINCT user_id) FROM plan_attempts),
    'answered', (SELECT COUNT(*) FROM plan_attempts),
    'correct', (SELECT COUNT(*) FROM plan_attempts WHERE is_correct)
  )
  INTO plan_j;

  RETURN jsonb_build_object(
    'weekStart', week_start::TEXT,
    'weekEnd', (week_start + 6)::TEXT,
    'questions', questions_j,
    'members', members_j,
    'plan', plan_j
  );
END;
$$;
REVOKE ALL ON FUNCTION public.lightning_quiz_week_sheet_export(date) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.lightning_quiz_week_sheet_export(date) TO service_role;
