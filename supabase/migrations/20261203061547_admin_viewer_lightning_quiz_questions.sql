-- #747 後台唯讀名單看雲柱題目；名單上的人在每週前三名預設排除
--
-- 1. admin_list_lightning_quiz_questions：權限檢查從 _lightning_quiz_actor_is_admin 換成 _quiz_results_reader
--    （系統管理員或唯讀名單），其餘照抄最新定義（20261027024057）。唯讀名單看得到全部題目，含草稿、
--    尚未開始的題目與正解、詳解——名單上的人多半是出題者。新增、改題、排程、更正、刪除、匯入仍只給系統管理員。
-- 2. admin_get_lightning_quiz_week_ranking：每個候選人多回 isViewer（在唯讀名單上、帳號沒停用）。
--    只有系統管理員呼叫時才會是 true；後台據此在公布前預設勾成排除，管理員仍可手動取消。
--    伺服器不強制排除：公布時照舊以管理員送出的 p_excluded 為準（admin_publish_lightning_quiz_week_ranking 不動）。
--
-- 順序：#742 的 20261203015047_admin_console_viewers.sql、#743 的 20261203035205_admin_viewer_quiz_results.sql 要先套用。

-- ── 雲柱：題目清單（唯讀名單也能看）─────────────────────────────────────────────
CREATE OR REPLACE FUNCTION public.admin_list_lightning_quiz_questions(
  p_from DATE DEFAULT NULL,
  p_to DATE DEFAULT NULL,
  p_actor_id UUID DEFAULT NULL
)
RETURNS JSONB
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public
AS $$
DECLARE
  actor_id UUID := public.resolve_quiz_actor(p_actor_id);
  rows_j   JSONB;
BEGIN
  IF NOT public._quiz_results_reader(actor_id) THEN
    RAISE EXCEPTION 'lightning_quiz_admin_required';
  END IF;

  SELECT COALESCE(jsonb_agg(jsonb_build_object(
    'id', q.id,
    'riseDate', q.rise_date::TEXT,
    'riseTimeStart', q.rise_time_start::TEXT,
    'riseTimeEnd', q.rise_time_end::TEXT,
    'questionType', q.question_type,
    'payload', q.payload,
    'answerKey', q.answer_key,
    'explanation', q.explanation,
    'answerCorrectedAt', q.answer_corrected_at,
    'originalAnswerKey', q.original_answer_key,
    'status', q.status,
    'publishedAt', q.published_at,
    'sourceQuestionId', q.source_question_id,
    'locked', public._lightning_quiz_is_locked(q.id),
    'createdAt', q.created_at,
    'updatedAt', q.updated_at
  ) ORDER BY q.rise_date DESC, q.created_at DESC), '[]'::jsonb)
  INTO rows_j
  FROM public.lightning_quiz_questions q
  WHERE (p_from IS NULL OR q.rise_date >= p_from)
    AND (p_to IS NULL OR q.rise_date <= p_to);

  RETURN rows_j;
END;
$$;

REVOKE ALL ON FUNCTION public.admin_list_lightning_quiz_questions(date, date, uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.admin_list_lightning_quiz_questions(date, date, uuid) TO authenticated, service_role;

-- ── 雲柱：這週答對名單（候選人多回 isViewer）──────────────────────────────────────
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
  -- #747：唯讀名單標記只給系統管理員（公布前預設排除用），唯讀名單上的人看不到誰在名單上
  show_viewer BOOLEAN;
BEGIN
  IF NOT public._quiz_results_reader(actor_id) THEN
    RAISE EXCEPTION 'lightning_quiz_admin_required';
  END IF;
  show_viewer := public._lightning_quiz_actor_is_admin(actor_id);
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
      ), 'isViewer', show_viewer AND EXISTS (
        SELECT 1
        FROM public.admin_console_viewers viewer
        JOIN public.profiles profile ON profile.id = viewer.profile_id
        WHERE viewer.profile_id = (c->>'userId')::UUID
          AND profile.is_active IS NOT FALSE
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
