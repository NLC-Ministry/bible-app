-- #787 iPhone 主畫面 App 用 LINE 登入：在 Safari 登入，核准後交給主畫面 App。
--
-- LINE App 完成登入後會回到手機的預設瀏覽器，主畫面 App 收不到。所以整段登入改在瀏覽器做：
--   1. 主畫面 App 拿到一把密鑰（HttpOnly cookie），網址只帶它的雜湊（challenge_hash，有伺服器簽章）。
--   2. 瀏覽器登入成功 → app_login_handoff_store 把「剛驗證好的登入結果」暫存在這裡，還不建 session。
--   3. 會友在瀏覽器按「是」→ app_login_handoff_approve。
--   4. 主畫面 App 帶著密鑰來領 → app_login_handoff_claim 在同一個交易裡建 App 自己的 app_sessions。
-- 瀏覽器原本的登入狀態不受影響；沒按「是」就不會有任何 session。
--
--   login_id            這一次登入結果的版本。同一個挑戰可以換帳號重登（覆寫），核准時要帶版本，
--                       舊分頁按「是」不會核准到後來登入的另一個帳號。
--   approve_token_hash  核准用 cookie 的 SHA-256；原值只在瀏覽器的 HttpOnly cookie。
--   logto_refresh_token_enc
--                       同 app_sessions（AUTH_TOKEN_ENC_KEY 加密）。領取時搬進 app_sessions 並從這裡清掉。
--
-- 期限：登入後 15 分鐘內要按「是」，按了 5 分鐘內要領取；領取後 10 分鐘內可以重領同一個 session
-- （回應沒送到時）。超過 2 小時的列由排程每小時刪除。
--
-- 只給伺服器（service_role）用：沒有 RLS policy，anon／authenticated 讀寫不到。
-- 部署順序：這支 migration 先推，再部署用到它的 Vercel /api/auth/handoff。冪等。

CREATE EXTENSION IF NOT EXISTS pg_cron;

-- ── 1. 資料表 ──────────────────────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS public.app_login_handoffs (
  challenge_hash TEXT PRIMARY KEY,
  login_id UUID NOT NULL DEFAULT gen_random_uuid(),
  approve_token_hash TEXT NOT NULL,
  profile_id UUID NOT NULL REFERENCES public.profiles(id) ON DELETE CASCADE,
  logto_sub TEXT NOT NULL,
  logto_refresh_token_enc TEXT,
  member_snapshot JSONB,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  approve_expires_at TIMESTAMPTZ NOT NULL,
  approved_at TIMESTAMPTZ,
  claimed_at TIMESTAMPTZ,
  session_id UUID REFERENCES public.app_sessions(id) ON DELETE SET NULL,
  CONSTRAINT app_login_handoffs_challenge_format CHECK (challenge_hash ~ '^[0-9a-f]{64}$'),
  CONSTRAINT app_login_handoffs_approve_format CHECK (approve_token_hash ~ '^[0-9a-f]{64}$')
);

CREATE INDEX IF NOT EXISTS app_login_handoffs_created_idx ON public.app_login_handoffs (created_at);
CREATE INDEX IF NOT EXISTS app_login_handoffs_profile_idx ON public.app_login_handoffs (profile_id);
CREATE INDEX IF NOT EXISTS app_login_handoffs_session_idx ON public.app_login_handoffs (session_id);

ALTER TABLE public.app_login_handoffs ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.app_login_handoffs FROM PUBLIC, anon, authenticated;
GRANT ALL ON TABLE public.app_login_handoffs TO service_role;

-- ── 2. 瀏覽器登入成功：暫存結果 ──────────────────────────────────────────────
-- 還沒核准的可以覆寫（換帳號重登）；核准過或領取過的不行，回 FALSE。
CREATE OR REPLACE FUNCTION public.app_login_handoff_store(
  p_challenge_hash TEXT,
  p_approve_token_hash TEXT,
  p_profile_id UUID,
  p_logto_sub TEXT,
  p_refresh_token_enc TEXT,
  p_member_snapshot JSONB
)
RETURNS BOOLEAN
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_now TIMESTAMPTZ := NOW();
BEGIN
  IF COALESCE(p_logto_sub, '') = '' THEN
    RAISE EXCEPTION 'app_session_invalid_input';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM public.profiles p WHERE p.id = p_profile_id AND p.is_active) THEN
    RAISE EXCEPTION 'app_session_profile_inactive';
  END IF;

  INSERT INTO public.app_login_handoffs AS h (
    challenge_hash, approve_token_hash, profile_id, logto_sub, logto_refresh_token_enc,
    member_snapshot, created_at, approve_expires_at
  ) VALUES (
    p_challenge_hash, p_approve_token_hash, p_profile_id, p_logto_sub, p_refresh_token_enc,
    p_member_snapshot, v_now, v_now + INTERVAL '15 minutes'
  )
  ON CONFLICT (challenge_hash) DO UPDATE
  SET login_id = gen_random_uuid(),
      approve_token_hash = EXCLUDED.approve_token_hash,
      profile_id = EXCLUDED.profile_id,
      logto_sub = EXCLUDED.logto_sub,
      logto_refresh_token_enc = EXCLUDED.logto_refresh_token_enc,
      member_snapshot = EXCLUDED.member_snapshot,
      created_at = EXCLUDED.created_at,
      approve_expires_at = EXCLUDED.approve_expires_at
  WHERE h.approved_at IS NULL AND h.claimed_at IS NULL;
  RETURN FOUND;
END;
$$;
REVOKE ALL ON FUNCTION public.app_login_handoff_store(TEXT, TEXT, UUID, TEXT, TEXT, JSONB) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.app_login_handoff_store(TEXT, TEXT, UUID, TEXT, TEXT, JSONB) TO service_role;

-- 核准狀態的唯一判斷：pending／expired／approved／claimed。
CREATE OR REPLACE FUNCTION public._app_login_handoff_state(h public.app_login_handoffs)
RETURNS TEXT
LANGUAGE sql
STABLE
SET search_path = public
AS $$
  SELECT CASE
    WHEN h.claimed_at IS NOT NULL THEN 'claimed'
    WHEN h.approved_at IS NOT NULL AND h.approved_at > NOW() - INTERVAL '5 minutes' THEN 'approved'
    WHEN h.approved_at IS NULL AND h.approve_expires_at > NOW() THEN 'pending'
    ELSE 'expired'
  END;
$$;
REVOKE ALL ON FUNCTION public._app_login_handoff_state(public.app_login_handoffs) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public._app_login_handoff_state(public.app_login_handoffs) TO service_role;

-- ── 3. 確認畫面 ────────────────────────────────────────────────────────────────
-- 不回傳 refresh token。找不到（或已被後來的登入覆寫）回空結果。
CREATE OR REPLACE FUNCTION public.app_login_handoff_get(p_approve_token_hash TEXT)
RETURNS TABLE (challenge_hash TEXT, login_id UUID, state TEXT, member_snapshot JSONB)
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public
AS $$
  SELECT h.challenge_hash, h.login_id, public._app_login_handoff_state(h), h.member_snapshot
  FROM public.app_login_handoffs h
  WHERE h.approve_token_hash = p_approve_token_hash;
$$;
REVOKE ALL ON FUNCTION public.app_login_handoff_get(TEXT) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.app_login_handoff_get(TEXT) TO service_role;

-- 只核准畫面上看到的那一次登入（login_id）。重送不會延長領取期限。
CREATE OR REPLACE FUNCTION public.app_login_handoff_approve(p_approve_token_hash TEXT, p_login_id UUID)
RETURNS TEXT
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_row public.app_login_handoffs;
  v_state TEXT;
BEGIN
  SELECT * INTO v_row FROM public.app_login_handoffs h
  WHERE h.approve_token_hash = p_approve_token_hash AND h.login_id = p_login_id
  FOR UPDATE;
  IF NOT FOUND THEN
    RETURN 'none';
  END IF;
  v_state := public._app_login_handoff_state(v_row);
  IF v_state = 'pending' THEN
    UPDATE public.app_login_handoffs h SET approved_at = NOW() WHERE h.challenge_hash = v_row.challenge_hash;
    RETURN 'approved';
  END IF;
  RETURN v_state;
END;
$$;
REVOKE ALL ON FUNCTION public.app_login_handoff_approve(TEXT, UUID) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.app_login_handoff_approve(TEXT, UUID) TO service_role;

-- ── 4. 主畫面 App 領取 ─────────────────────────────────────────────────────────
-- 回傳 waiting（還沒按「是」）／signed_in／expired。
-- p_token_hash 由密鑰推得，同一把密鑰每次都一樣，所以回應沒送到時可以原樣重領；
-- 重領只在 10 分鐘內、而且那個 session 仍有效時才成立（登出後不會復活）。
CREATE OR REPLACE FUNCTION public.app_login_handoff_claim(
  p_challenge_hash TEXT,
  p_token_hash TEXT,
  p_user_agent TEXT
)
RETURNS TEXT
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_row public.app_login_handoffs;
  v_state TEXT;
  v_session_id UUID;
BEGIN
  SELECT * INTO v_row FROM public.app_login_handoffs h
  WHERE h.challenge_hash = p_challenge_hash
  FOR UPDATE;
  IF NOT FOUND THEN
    RETURN 'waiting';
  END IF;

  v_state := public._app_login_handoff_state(v_row);
  IF v_state = 'pending' THEN
    RETURN 'waiting';
  END IF;
  IF v_state = 'claimed' THEN
    IF v_row.claimed_at > NOW() - INTERVAL '10 minutes' AND EXISTS (
      SELECT 1 FROM public.app_sessions s
      WHERE s.id = v_row.session_id
        AND s.token_hash = p_token_hash
        AND s.revoked_at IS NULL
        AND s.idle_expires_at > NOW()
        AND s.absolute_expires_at > NOW()
    ) THEN
      RETURN 'signed_in';
    END IF;
    RETURN 'expired';
  END IF;
  IF v_state <> 'approved' THEN
    RETURN 'expired';
  END IF;

  -- 和「停用帳號」排隊：先停用 → app_session_create 會擋；先領取 → 停用的觸發器會撤銷這個 session。
  PERFORM 1 FROM public.profiles p WHERE p.id = v_row.profile_id FOR SHARE;
  SELECT c.id INTO v_session_id FROM public.app_session_create(
    p_token_hash, v_row.profile_id, v_row.logto_sub, v_row.logto_refresh_token_enc,
    v_row.member_snapshot, p_user_agent
  ) c;
  UPDATE public.app_login_handoffs h
  SET claimed_at = NOW(), session_id = v_session_id, logto_refresh_token_enc = NULL
  WHERE h.challenge_hash = v_row.challenge_hash;
  RETURN 'signed_in';
END;
$$;
REVOKE ALL ON FUNCTION public.app_login_handoff_claim(TEXT, TEXT, TEXT) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.app_login_handoff_claim(TEXT, TEXT, TEXT) TO service_role;

-- ── 5. 清理 ────────────────────────────────────────────────────────────────────
-- 沒人領取的列裡有加密的 refresh token，不能等下一個人登入才清。同名排程會直接更新，可重跑。
SELECT cron.schedule(
  'app-login-handoffs-cleanup',
  '17 * * * *',
  $cron$DELETE FROM public.app_login_handoffs WHERE created_at < NOW() - INTERVAL '2 hours'$cron$
);
