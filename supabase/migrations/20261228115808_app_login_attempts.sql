-- #798：登入診斷。每次開始登入（GET /api/auth/login）記一筆，登入結束再補上結果，
-- 用來分辨「為什麼又要登入」。只由 Vercel 用 service_role 寫入。
-- 先套用 migration，再部署 Vercel。舊程式不會呼叫這兩支 RPC；新程式遇到 RPC 不存在時登入照常。
--
-- 不記姓名、帳號、token、IP，也不能從這張表查到是誰。
--
-- 讀資料時注意：
-- * cookie_state = 'none' 只代表這次請求沒帶登入 cookie（可能沒登入過、已登出、換了瀏覽器、被裝置清掉），
--   不等於被清掉。known_device = true 而且是 'none' 才值得懷疑。
-- * known_device 是瀏覽器自己回報的：本機還留著登入過的身分快照。
-- * result IS NULL：沒有回來（在登入頁離開、按返回），或寫結果時逾時。
-- * result = 'handoff_parked'：替主畫面 App 登入（#787），只到暫存，還要會友確認才算登入。

CREATE TABLE public.app_login_attempts (
  id UUID PRIMARY KEY,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  trigger_source TEXT NOT NULL,
  app_mode TEXT,
  device TEXT,
  in_app_browser BOOLEAN,
  cookie_state TEXT NOT NULL,
  known_device BOOLEAN NOT NULL,
  forced_prompt BOOLEAN NOT NULL,
  result TEXT,
  finished_at TIMESTAMPTZ
);

CREATE INDEX app_login_attempts_created_at_idx ON public.app_login_attempts (created_at);

ALTER TABLE public.app_login_attempts ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.app_login_attempts FROM PUBLIC, anon, authenticated, service_role;
GRANT SELECT ON TABLE public.app_login_attempts TO service_role;

-- p_token_hash：登入 cookie 的雜湊，只用來查這個登入還有沒有效，不存下來、也不更新使用時間。
-- 有帶 cookie 但格式不對時是 p_cookie_present = true、p_token_hash = NULL。
CREATE FUNCTION public.app_login_attempt_start(
  p_id UUID,
  p_trigger TEXT,
  p_app_mode TEXT,
  p_device TEXT,
  p_in_app BOOLEAN,
  p_cookie_present BOOLEAN,
  p_token_hash TEXT,
  p_known_device BOOLEAN,
  p_forced_prompt BOOLEAN
)
RETURNS VOID
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_now TIMESTAMPTZ := clock_timestamp();
  v_cookie_state TEXT := 'none';
BEGIN
  IF p_id IS NULL THEN
    RETURN;
  END IF;
  -- 這個網址任何人都能一直打：每小時約 2000 筆就不再記。不加鎖，同時寫入時會多幾筆，沒關係。
  IF EXISTS (
    SELECT 1 FROM public.app_login_attempts AS attempt
    WHERE attempt.created_at >= v_now - INTERVAL '60 minutes'
    OFFSET 1999 LIMIT 1
  ) THEN
    RETURN;
  END IF;

  IF p_cookie_present THEN
    -- 條件跟 app_session_touch 一樣，但只讀
    v_cookie_state := CASE WHEN EXISTS (
      SELECT 1
      FROM public.app_sessions AS s
      JOIN public.profiles AS p ON p.id = s.profile_id
      WHERE s.token_hash = p_token_hash
        AND s.revoked_at IS NULL
        AND s.idle_expires_at > v_now
        AND s.absolute_expires_at > v_now
        AND p.is_active
    ) THEN 'valid' ELSE 'invalid' END;
  END IF;

  INSERT INTO public.app_login_attempts (
    id, created_at, trigger_source, app_mode, device, in_app_browser, cookie_state, known_device, forced_prompt
  ) VALUES (
    p_id, v_now,
    CASE WHEN p_trigger IN (
      'button', 'bridge', 'auto', 'silent_upgrade', 'standalone_auto', 'standalone_button', 'recheck', 'handoff'
    ) THEN p_trigger ELSE 'unknown' END,
    CASE WHEN p_app_mode IN ('standalone', 'browser') THEN p_app_mode END,
    CASE WHEN p_device IN ('ios', 'android', 'desktop', 'other') THEN p_device END,
    p_in_app,
    v_cookie_state,
    COALESCE(p_known_device, FALSE),
    COALESCE(p_forced_prompt, FALSE)
  ) ON CONFLICT (id) DO NOTHING;

  DELETE FROM public.app_login_attempts WHERE created_at < v_now - INTERVAL '90 days';
END;
$$;

REVOKE ALL ON FUNCTION public.app_login_attempt_start(UUID, TEXT, TEXT, TEXT, BOOLEAN, BOOLEAN, TEXT, BOOLEAN, BOOLEAN) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.app_login_attempt_start(UUID, TEXT, TEXT, TEXT, BOOLEAN, BOOLEAN, TEXT, BOOLEAN, BOOLEAN) TO service_role;

-- 只寫第一次的結果，但真的登入成功時以成功為準：同一個回呼被送出兩次時，
-- 晚送的那次可能先失敗（登入碼用過了）。成功之後不會再被蓋成失敗。
CREATE FUNCTION public.app_login_attempt_finish(p_id UUID, p_result TEXT)
RETURNS VOID
LANGUAGE sql
VOLATILE
SECURITY DEFINER
SET search_path = public
AS $$
  UPDATE public.app_login_attempts
  SET result = p_result, finished_at = clock_timestamp()
  WHERE id = p_id
    AND (
      result IS NULL
      OR (p_result IN ('success', 'handoff_parked') AND result NOT IN ('success', 'handoff_parked'))
    )
    AND created_at > now() - INTERVAL '1 hour'
    AND p_result ~ '^[a-z_]{1,64}$';
$$;

REVOKE ALL ON FUNCTION public.app_login_attempt_finish(UUID, TEXT) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.app_login_attempt_finish(UUID, TEXT) TO service_role;
