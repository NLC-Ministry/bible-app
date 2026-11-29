-- ============================================================================
-- 20261129024946_lightning_quiz_sheet_export.sql  —  #729 雲柱測驗每週匯出到 Google 試算表
--
-- 每週五 21:00（台北）由 pg_cron 呼叫 Edge Function lightning-quiz-sheet-export，
-- 它讀這支 RPC 的資料、排成表格，交給綁在教會試算表裡的 Apps Script 寫進「那一週」的分頁。
--
-- 1. lightning_quiz_week_sheet_export(p_week_start)：只給 service_role。
--    p_week_start 是 NULL 時取台北時間今天所在的那一週（週一～週日）。
--    回傳該週每一題（只算已排程 status = 'published'，排序同 _lightning_quiz_week_candidates：
--    日期→開始時間→建立時間→id）的時段、第幾題／共幾題、時段是否已結束、逐人作答名單
--    （答對→答錯→未完成，各自依用時；同 admin_get_lightning_quiz_results），
--    以及週彙總（每人送出幾題、答對幾題、答對總用時；同 admin_get_lightning_quiz_week）。
--    名次由 Edge Function 照後台的規則算，這裡不算。
-- 2. invoke_lightning_quiz_sheet_export(p_week_start)：排程（或維護者在 SQL Editor 補跑）用。
--    Vault 沒有 lightning_quiz_sheet_export_cron_secret 或 project_url 就只留 WARNING、不發請求。
--    補跑某一週：select public.invoke_lightning_quiz_sheet_export('2026-11-24');
-- 3. cron：每週五 13:00 UTC（= 台北 21:00）。
--
-- 部署前：先在 Vault 建立密鑰（和 Edge Function secret LIGHTNING_QUIZ_SHEET_EXPORT_SECRET 同值）：
--   select vault.create_secret('<隨機字串>', 'lightning_quiz_sheet_export_cron_secret',
--     'x-cron-secret sent to lightning-quiz-sheet-export');
-- 順序不限：還沒設定時排程只會跳過。冪等。
-- ============================================================================

CREATE EXTENSION IF NOT EXISTS pg_net;
CREATE EXTENSION IF NOT EXISTS pg_cron;

-- ── 1. 匯出資料 ──────────────────────────────────────────────────────────────
CREATE OR REPLACE FUNCTION public.lightning_quiz_week_sheet_export(p_week_start DATE DEFAULT NULL)
RETURNS JSONB
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, public
AS $$
DECLARE
  week_start  DATE := date_trunc('week', COALESCE(p_week_start, (NOW() AT TIME ZONE 'Asia/Taipei')::DATE))::DATE;
  questions_j JSONB;
  members_j   JSONB;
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

  RETURN jsonb_build_object(
    'weekStart', week_start::TEXT,
    'weekEnd', (week_start + 6)::TEXT,
    'questions', questions_j,
    'members', members_j
  );
END;
$$;
REVOKE ALL ON FUNCTION public.lightning_quiz_week_sheet_export(date) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.lightning_quiz_week_sheet_export(date) TO service_role;

-- ── 2. 呼叫 Edge Function ─────────────────────────────────────────────────────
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
            END
  );
END;
$invoke_lightning_quiz_sheet_export$;
REVOKE ALL ON FUNCTION public.invoke_lightning_quiz_sheet_export(date) FROM PUBLIC, anon, authenticated;

-- ── 3. 每週五 21:00 台北（= 13:00 UTC）────────────────────────────────────────
DO $schedule_lightning_quiz_sheet_export$
DECLARE
  existing_job BIGINT;
BEGIN
  SELECT jobid INTO existing_job
  FROM cron.job
  WHERE jobname = 'lightning-quiz-sheet-export-weekly'
  LIMIT 1;
  IF existing_job IS NOT NULL THEN
    PERFORM cron.unschedule(existing_job);
  END IF;
  PERFORM cron.schedule(
    'lightning-quiz-sheet-export-weekly',
    '0 13 * * 5',
    'SELECT public.invoke_lightning_quiz_sheet_export();'
  );
END;
$schedule_lightning_quiz_sheet_export$;
