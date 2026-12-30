-- #811：大測驗批改名單不列「簡答全部未作答、已完成計分」的卷。
--
-- 先指派、再按後台的「未作答全部給 0 分」，這些卷會留在批改人員的名單上，但沒有東西要批。
--   · exam_get_grading_workspace：這種卷不放進 roster（管理員、牧者也一樣），另回 hiddenBlankCount＝略過幾份。
--   · exam_list_gradable_attempts：照樣列出，多回 blankGraded，後台用來標示與略過勾選。
-- 還沒計分的空白卷照常列出：不然沒有人會處理，公布成績會被「簡答題沒批改完」擋住。
-- 指派紀錄與固定序號（0164）都不動；其餘同 0164。
--
-- 「未作答」和批改頁的 JS trim() 一致：BTRIM 的清單就是 ECMAScript 的空白字元（含換行、全形空白）。
-- SQL NULL、JSON null、空字串、純空白都算未作答；兩支函式的條件要一起改。
--
-- 只換函式內容，簽名不變：舊前端照樣能用，nlc-data 不用重新部署。

CREATE OR REPLACE FUNCTION public.exam_get_grading_workspace(
  p_paper_id UUID,
  p_actor_id UUID DEFAULT NULL
)
RETURNS JSONB
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public
AS $$
DECLARE
  actor_id UUID := public.resolve_quiz_actor(p_actor_id);
  pr       public.exam_papers%ROWTYPE;
  is_staff BOOLEAN := public._exam_actor_role(actor_id) IN ('admin', 'pastor');
BEGIN
  IF actor_id IS NULL THEN RAISE EXCEPTION 'exam_forbidden'; END IF;
  SELECT * INTO pr FROM public.exam_papers WHERE id = p_paper_id;
  IF NOT FOUND THEN RAISE EXCEPTION 'exam_paper_not_found'; END IF;

  IF NOT is_staff AND NOT EXISTS (
    SELECT 1 FROM public.exam_grading_assignments ga
    WHERE ga.paper_id = p_paper_id AND ga.grader_id = actor_id
  ) THEN
    RAISE EXCEPTION 'exam_grading_not_assigned';
  END IF;

  RETURN (WITH mine AS (
    SELECT ga.attempt_id, ga.seq,
      (a.status = 'graded' AND NOT EXISTS (
        SELECT 1 FROM public.exam_answers ea
        WHERE ea.attempt_id = a.id AND ea.section = 'shortanswer'
          AND BTRIM(COALESCE(ea.response #>> '{}', ''),
            E'\u0009\u000A\u000B\u000C\u000D\u0020\u00A0\u1680\u2000\u2001\u2002\u2003\u2004\u2005\u2006\u2007\u2008\u2009\u200A\u2028\u2029\u202F\u205F\u3000\uFEFF') <> ''
      )) AS blank_graded
    FROM public.exam_grading_assignments ga
    JOIN public.exam_attempts a ON a.id = ga.attempt_id
    JOIN public.profiles p ON p.id = a.user_id
    WHERE ga.paper_id = p_paper_id
      AND (is_staff OR ga.grader_id = actor_id)
  )
  SELECT jsonb_build_object(
    'paper', jsonb_build_object(
      'id', pr.id, 'title', pr.title,
      'resultsPublished', pr.results_published_at IS NOT NULL,
      'shortCount', (SELECT COUNT(*) FROM public.exam_questions q
                     WHERE q.paper_id = pr.id AND q.section = 'shortanswer'),
      'shortPoints', (SELECT COALESCE(SUM(q.points), 0) FROM public.exam_questions q
                      WHERE q.paper_id = pr.id AND q.section = 'shortanswer')
    ),
    'hiddenBlankCount', (SELECT COUNT(*) FROM mine WHERE blank_graded),
    'roster', COALESCE((
      SELECT jsonb_agg(row_to_json(t)::jsonb ORDER BY t.seq, t.pastoral_zone, t.small_group, t.name)
      FROM (
        SELECT
          a.id            AS "attemptId",
          m.seq           AS seq,
          p.name          AS name,
          p.great_region  AS "greatRegion",
          p.pastoral_zone AS "pastoralZone",
          p.small_group   AS "smallGroup",
          p.pastoral_zone AS pastoral_zone,
          p.small_group   AS small_group,
          a.submitted_at  AS "submittedAt",
          (SELECT COUNT(*) FROM public.exam_answers ea
             WHERE ea.attempt_id = a.id AND ea.section = 'shortanswer')             AS "shortTotal",
          (SELECT COUNT(*) FROM public.exam_answers ea
             WHERE ea.attempt_id = a.id AND ea.section = 'shortanswer'
               AND ea.awarded_points IS NOT NULL)                                   AS "shortGraded",
          (SELECT COUNT(*) FROM public.exam_questions q
             WHERE q.paper_id = a.paper_id AND q.section = 'shortanswer')           AS "shortQuestions",
          a.status        AS "attemptStatus",
          EXISTS (SELECT 1 FROM public.exam_grading_drafts d WHERE d.attempt_id = a.id) AS "hasDraft",
          public._exam_attempt_grading_rev(a.id) AS rev
        FROM mine m
        JOIN public.exam_attempts a ON a.id = m.attempt_id
        JOIN public.profiles p ON p.id = a.user_id
        WHERE NOT m.blank_graded
      ) t
    ), '[]'::jsonb)
  ));
END;
$$;

REVOKE ALL ON FUNCTION public.exam_get_grading_workspace(UUID, UUID) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.exam_get_grading_workspace(UUID, UUID) TO authenticated, service_role;

CREATE OR REPLACE FUNCTION public.exam_list_gradable_attempts(
  p_paper_id UUID,
  p_filter   JSONB DEFAULT '{}'::jsonb,
  p_actor_id UUID DEFAULT NULL
)
RETURNS JSONB
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public
AS $$
DECLARE
  actor_id UUID := public.resolve_quiz_actor(p_actor_id);
  f_zone   TEXT := NULLIF(BTRIM(COALESCE(p_filter->>'zone', '')), '');
  f_status TEXT := COALESCE(NULLIF(p_filter->>'status', ''), 'all');
  f_assign TEXT := COALESCE(NULLIF(p_filter->>'assigned', ''), 'all');
BEGIN
  IF public._exam_actor_role(actor_id) NOT IN ('admin', 'pastor') THEN
    RAISE EXCEPTION 'exam_admin_required';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM public.exam_papers WHERE id = p_paper_id) THEN
    RAISE EXCEPTION 'exam_paper_not_found';
  END IF;

  RETURN COALESCE((
    SELECT jsonb_agg(row_to_json(t)::jsonb ORDER BY t.pastoral_zone, t.small_group, t.name)
    FROM (
      SELECT
        a.id                       AS "attemptId",
        p.name                     AS name,
        p.great_region             AS "greatRegion",
        p.pastoral_zone            AS "pastoralZone",
        p.small_group              AS "smallGroup",
        p.pastoral_zone            AS pastoral_zone,
        p.small_group              AS small_group,
        a.submitted_at             AS "submittedAt",
        a.status                   AS status,
        (SELECT COUNT(*) FROM public.exam_questions q
           WHERE q.paper_id = a.paper_id AND q.section = 'shortanswer')             AS "shortTotal",
        (SELECT COUNT(*) FROM public.exam_answers ea
           WHERE ea.attempt_id = a.id AND ea.section = 'shortanswer'
             AND ea.awarded_points IS NOT NULL)                                     AS "shortGraded",
        ga.grader_id               AS "assignedGraderId",
        gp.name                    AS "assignedGraderName",
        ga.seq                     AS "gradingSeq",
        (a.status = 'graded' AND NOT EXISTS (
          SELECT 1 FROM public.exam_answers ea
          WHERE ea.attempt_id = a.id AND ea.section = 'shortanswer'
            AND BTRIM(COALESCE(ea.response #>> '{}', ''),
              E'\u0009\u000A\u000B\u000C\u000D\u0020\u00A0\u1680\u2000\u2001\u2002\u2003\u2004\u2005\u2006\u2007\u2008\u2009\u200A\u2028\u2029\u202F\u205F\u3000\uFEFF') <> ''
        )) AS "blankGraded"
      FROM public.exam_attempts a
      JOIN public.profiles p ON p.id = a.user_id
      LEFT JOIN public.exam_grading_assignments ga ON ga.attempt_id = a.id
      LEFT JOIN public.profiles gp ON gp.id = ga.grader_id
      WHERE a.paper_id = p_paper_id
        AND a.attempt_kind = 'official'
        AND a.status IN ('submitted', 'graded')
        AND (f_zone IS NULL OR p.pastoral_zone = f_zone)
        AND (f_status = 'all'
             OR (f_status = 'graded'  AND a.status = 'graded')
             OR (f_status = 'pending' AND a.status <> 'graded'))
        AND (f_assign = 'all'
             OR (f_assign = 'yes' AND ga.grader_id IS NOT NULL)
             OR (f_assign = 'no'  AND ga.grader_id IS NULL))
    ) t
  ), '[]'::jsonb);
END;
$$;

REVOKE ALL ON FUNCTION public.exam_list_gradable_attempts(UUID, JSONB, UUID) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.exam_list_gradable_attempts(UUID, JSONB, UUID) TO authenticated, service_role;
