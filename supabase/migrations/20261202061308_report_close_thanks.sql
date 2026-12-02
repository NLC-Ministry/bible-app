-- #733 會友回覆已結案的回報（多半只是道謝）而重開後，再結案可以不留言。
-- #734 結案後會友可以按「解決了」：只記時間，不新增訊息、不重開、不算管理者未讀。
--
-- issue_reports 新增兩欄：
--   reopened_at        會友留言把已結案的回報重開的時間（_issue_touch_report_on_message 寫）。
--                      有值就代表會友已經收過一次結案訊息，_issue_close_report 才接受空訊息。
--   member_thanked_at  會友按「解決了」的時間（issue_thread_thank 寫）。比 closed_at 晚＝這次結案按過了。
--
-- 部署順序：這支 migration → admin-api、nlc-data → 前端。舊前端不會用到新欄位，先推 migration 不影響。

-- ── 1. 資料表 ──────────────────────────────────────────────────────────────────
ALTER TABLE public.issue_reports ADD COLUMN IF NOT EXISTS reopened_at TIMESTAMPTZ;
ALTER TABLE public.issue_reports ADD COLUMN IF NOT EXISTS member_thanked_at TIMESTAMPTZ;

-- ── 2. 新訊息 → 更新回報：會友重開已結案的回報時記 reopened_at ─────────────────
-- 其餘同 20261106013227_issue_report_triage_flow.sql。
CREATE OR REPLACE FUNCTION public._issue_touch_report_on_message()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
BEGIN
  IF NEW.is_internal_note THEN
    RETURN NEW;
  END IF;

  -- 截圖上傳完（或上傳失敗但訊息有文字、截圖被清掉）才算管理者的回覆送出了
  IF TG_OP = 'UPDATE' THEN
    IF NEW.author_role = 'admin' AND OLD.attachment_path = 'pending' AND NEW.attachment_path IS DISTINCT FROM 'pending' THEN
      UPDATE public.issue_reports SET status = 'waiting_member' WHERE id = NEW.report_id AND status = 'pending';
    END IF;
    RETURN NEW;
  END IF;

  UPDATE public.issue_reports
  SET last_message_at = NEW.created_at,
      status = CASE
        WHEN NEW.author_role = 'member' AND status IN ('waiting_member', 'resolved', 'ignored') THEN 'pending'
        WHEN NEW.author_role = 'admin' AND status = 'pending' AND NEW.attachment_path IS DISTINCT FROM 'pending' THEN 'waiting_member'
        ELSE status
      END,
      closed_at = CASE WHEN NEW.author_role = 'member' AND status IN ('resolved', 'ignored') THEN NULL ELSE closed_at END,
      close_reason = CASE WHEN NEW.author_role = 'member' AND status IN ('resolved', 'ignored') THEN NULL ELSE close_reason END,
      reopened_at = CASE WHEN NEW.author_role = 'member' AND status IN ('resolved', 'ignored') THEN now() ELSE reopened_at END
  WHERE id = NEW.report_id;
  RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION public._issue_touch_report_on_message() FROM PUBLIC, anon, authenticated;

-- ── 3. 結案：重開過的回報可以不留言 ────────────────────────────────────────────
-- 沒留言就不新增訊息（message_id 回 NULL、body_chars 0），會友只會看到狀態變成已結案。
CREATE OR REPLACE FUNCTION public._issue_close_report(
  p_report_id UUID,
  p_actor_id UUID,
  p_close_reason TEXT,
  p_body TEXT
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $_issue_close_report$
DECLARE
  v_body TEXT := btrim(regexp_replace(COALESCE(p_body, ''), '[[:cntrl:]]', '', 'g'));
  v_status TEXT;
  v_before TEXT;
  v_user_id UUID;
  v_reopened_at TIMESTAMPTZ;
  v_message_id UUID;
  v_closed_at TIMESTAMPTZ;
BEGIN
  IF p_close_reason IS NULL OR p_close_reason NOT IN ('fixed', 'answered', 'cannot_reproduce', 'suggestion_noted', 'other') THEN
    RAISE EXCEPTION 'invalid_close_reason' USING ERRCODE = '22023';
  END IF;
  IF char_length(v_body) > 500 THEN
    RAISE EXCEPTION 'body_too_long' USING ERRCODE = '22023';
  END IF;

  SELECT status, user_id, reopened_at INTO v_before, v_user_id, v_reopened_at
  FROM public.issue_reports WHERE id = p_report_id FOR UPDATE;
  IF NOT FOUND THEN
    RETURN NULL;
  END IF;
  IF v_before IN ('resolved', 'ignored') THEN
    RAISE EXCEPTION 'already_closed' USING ERRCODE = '22023';
  END IF;
  -- 第一次結案一定要告知會友（#683）；會友收過結案訊息、回覆後重開的才可以不留言（#733）
  IF char_length(v_body) < 1 AND v_reopened_at IS NULL THEN
    RAISE EXCEPTION 'empty_message' USING ERRCODE = '22023';
  END IF;

  v_status := CASE WHEN p_close_reason IN ('fixed', 'answered') THEN 'resolved' ELSE 'ignored' END;

  IF char_length(v_body) > 0 THEN
    INSERT INTO public.issue_report_messages (report_id, author_role, author_id, body, is_internal_note)
    VALUES (p_report_id, 'admin', p_actor_id, v_body, FALSE)
    RETURNING id INTO v_message_id;
  END IF;

  UPDATE public.issue_reports
  SET status = v_status, close_reason = p_close_reason, closed_at = now(), admin_last_read_at = now()
  WHERE id = p_report_id
  RETURNING closed_at INTO v_closed_at;

  RETURN jsonb_build_object(
    'id', p_report_id, 'status', v_status, 'close_reason', p_close_reason, 'closed_at', v_closed_at,
    'status_before', v_before, 'user_id', v_user_id, 'message_id', v_message_id, 'body_chars', char_length(v_body));
END;
$_issue_close_report$;
REVOKE ALL ON FUNCTION public._issue_close_report(UUID, UUID, TEXT, TEXT) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public._issue_close_report(UUID, UUID, TEXT, TEXT) TO service_role;

-- ── 4. 會友按「解決了」 ─────────────────────────────────────────────────────────
-- 只有回報本人、只在已結案時；同一次結案重按回第一次的時間。只經 nlc-data（service_role）呼叫。
CREATE OR REPLACE FUNCTION public.issue_thread_thank(p_report_id UUID, p_actor_id UUID DEFAULT NULL)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $issue_thread_thank$
DECLARE
  v_actor UUID := public._issue_actor(p_actor_id);
  v_report public.issue_reports%ROWTYPE;
  v_thanked_at TIMESTAMPTZ;
BEGIN
  IF v_actor IS NULL THEN
    RAISE EXCEPTION 'not_authenticated';
  END IF;
  SELECT * INTO v_report FROM public.issue_reports WHERE id = p_report_id FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'report_not_found';
  END IF;
  IF v_report.user_id IS DISTINCT FROM v_actor THEN
    RAISE EXCEPTION 'forbidden';
  END IF;
  IF v_report.status NOT IN ('resolved', 'ignored') THEN
    RAISE EXCEPTION 'not_closed';
  END IF;

  IF v_report.member_thanked_at IS NOT NULL AND v_report.member_thanked_at >= v_report.closed_at THEN
    v_thanked_at := v_report.member_thanked_at;
  ELSE
    UPDATE public.issue_reports SET member_thanked_at = now()
    WHERE id = p_report_id
    RETURNING member_thanked_at INTO v_thanked_at;
  END IF;

  RETURN jsonb_build_object('ok', TRUE, 'thankedAt', v_thanked_at);
END;
$issue_thread_thank$;
REVOKE ALL ON FUNCTION public.issue_thread_thank(UUID, UUID) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.issue_thread_thank(UUID, UUID) TO service_role;

-- ── 5. App 讀一串：多帶 reopenedAt、thankedAt ───────────────────────────────────
-- 其餘同 0153_issue_report_conversation.sql。
CREATE OR REPLACE FUNCTION public.issue_thread_get(
  p_report_id uuid, p_actor_id uuid DEFAULT NULL, p_mark_read boolean DEFAULT true)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public AS $$
DECLARE
  actor    uuid := public._issue_actor(p_actor_id);
  is_admin boolean := public._issue_is_admin(actor);
  r        public.issue_reports%ROWTYPE;
  msgs     jsonb;
BEGIN
  IF actor IS NULL THEN RAISE EXCEPTION 'not_authenticated'; END IF;
  SELECT * INTO r FROM public.issue_reports WHERE id = p_report_id;
  IF NOT FOUND THEN RAISE EXCEPTION 'report_not_found'; END IF;
  IF NOT is_admin AND r.user_id IS DISTINCT FROM actor THEN RAISE EXCEPTION 'forbidden'; END IF;

  SELECT COALESCE(jsonb_agg(jsonb_build_object(
           'id', m.id, 'authorRole', m.author_role, 'isInternal', m.is_internal_note,
           'body', m.body, 'createdAt', m.created_at,
           'attachmentPath', m.attachment_path, 'attachmentMime', m.attachment_mime,
           'attachmentW', m.attachment_w, 'attachmentH', m.attachment_h
         ) ORDER BY m.created_at), '[]'::jsonb)
  INTO msgs
  FROM public.issue_report_messages m
  WHERE m.report_id = p_report_id
    AND (is_admin OR m.is_internal_note = false)
    AND m.attachment_path IS DISTINCT FROM 'pending';   -- 上傳中的佔位列先不回

  IF p_mark_read THEN
    IF is_admin THEN
      UPDATE public.issue_reports SET admin_last_read_at = now() WHERE id = p_report_id;
    ELSE
      UPDATE public.issue_reports SET member_last_read_at = now() WHERE id = p_report_id;
    END IF;
  END IF;

  RETURN jsonb_build_object(
    'report', jsonb_build_object(
      'id', r.id, 'category', r.category, 'status', r.status,
      'description', r.description, 'url', r.url,
      'createdAt', r.created_at, 'lastMessageAt', r.last_message_at, 'closedAt', r.closed_at,
      'reopenedAt', r.reopened_at, 'thankedAt', r.member_thanked_at,
      -- 讀取進度（取「呼叫前」的值，用來顯示「管理員已讀」/「會友已讀」）
      'adminLastReadAt', r.admin_last_read_at, 'memberLastReadAt', r.member_last_read_at),
    'messages', msgs,
    'viewerRole', CASE WHEN is_admin THEN 'admin' ELSE 'member' END);
END $$;
REVOKE ALL ON FUNCTION public.issue_thread_get(uuid, uuid, boolean) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.issue_thread_get(uuid, uuid, boolean) TO authenticated, service_role;

-- ── 6. 後台讀一串：多帶 reopened_at、thanked_at ─────────────────────────────────
-- 其餘同 20261106013227_issue_report_triage_flow.sql。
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

  UPDATE public.issue_reports SET admin_last_read_at = now() WHERE id = p_report_id;

  IF COALESCE(p_audit, TRUE) THEN
    PERFORM audit.record('admin-api', 'view_report', 'ok', p_actor_id, p_actor_role, 'issue_reports',
      v_report.user_id, v_report.id::text, NULL, p_reason, p_request_id, NULL);
  END IF;
  RETURN v_result;
END;
$admin_api_report_thread$;
REVOKE ALL ON FUNCTION public.admin_api_report_thread(UUID, TEXT, UUID, BOOLEAN, TEXT, TEXT) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.admin_api_report_thread(UUID, TEXT, UUID, BOOLEAN, TEXT, TEXT) TO service_role;
