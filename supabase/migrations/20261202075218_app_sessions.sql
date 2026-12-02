-- #736 登入改版 1/4：速讀自己的登入狀態（session）。
--
-- Logto 只負責「你是誰」；登入後由 Vercel 的 /api/auth/* 建立 session，瀏覽器只拿到 HttpOnly cookie。
-- 這張表只給伺服器（service_role）用：沒有任何 RLS policy，anon／authenticated 讀寫不到。
--
--   token_hash         cookie 裡隨機值的 SHA-256（hex）。原值只在瀏覽器的 HttpOnly cookie，資料庫不存。
--   logto_refresh_token_enc
--                      使用者本人的 Logto refresh token，用 Vercel 的 AUTH_TOKEN_ENC_KEY 加密（AES-256-GCM）。
--                      會員中心拒收機器 token，所以每 24 小時重查會員資料要用它（#736 定案）。
--   member_snapshot    上次 nlc-session 回應的 profile 等欄位（判斷能不能進 App 用）。
--   idle_expires_at    閒置 90 天失效；每次使用延長，但不超過 absolute_expires_at。
--   absolute_expires_at 從登入起最長 365 天。
--
-- 帳號停用（含合併後被停用的舊帳號）時，觸發器撤銷該帳號所有 session。
--
-- 部署順序：這支 migration 可以先推，舊前端不會用到。之後才部署用到它的 Vercel /api/auth。

-- ── 1. 資料表 ──────────────────────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS public.app_sessions (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  token_hash TEXT NOT NULL UNIQUE,
  profile_id UUID NOT NULL REFERENCES public.profiles(id) ON DELETE CASCADE,
  logto_sub TEXT NOT NULL,
  logto_refresh_token_enc TEXT,
  member_snapshot JSONB,
  member_checked_at TIMESTAMPTZ,
  user_agent TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  last_seen_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  idle_expires_at TIMESTAMPTZ NOT NULL,
  absolute_expires_at TIMESTAMPTZ NOT NULL,
  revoked_at TIMESTAMPTZ,
  revoked_reason TEXT,
  CONSTRAINT app_sessions_token_hash_format CHECK (token_hash ~ '^[0-9a-f]{64}$')
);

CREATE INDEX IF NOT EXISTS app_sessions_profile_active_idx
  ON public.app_sessions (profile_id)
  WHERE revoked_at IS NULL;

ALTER TABLE public.app_sessions ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.app_sessions FROM PUBLIC, anon, authenticated;
GRANT ALL ON TABLE public.app_sessions TO service_role;

-- ── 2. 建立 ────────────────────────────────────────────────────────────────────
-- 停用的帳號不能建 session。順手清掉過期或撤銷超過 30 天的舊列。
CREATE OR REPLACE FUNCTION public.app_session_create(
  p_token_hash TEXT,
  p_profile_id UUID,
  p_logto_sub TEXT,
  p_refresh_token_enc TEXT,
  p_member_snapshot JSONB,
  p_user_agent TEXT
)
RETURNS TABLE (id UUID, idle_expires_at TIMESTAMPTZ, absolute_expires_at TIMESTAMPTZ)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
#variable_conflict use_column
DECLARE
  v_now TIMESTAMPTZ := NOW();
  v_absolute TIMESTAMPTZ := NOW() + INTERVAL '365 days';
  v_idle TIMESTAMPTZ := NOW() + INTERVAL '90 days';
BEGIN
  IF p_token_hash IS NULL OR p_profile_id IS NULL OR COALESCE(p_logto_sub, '') = '' THEN
    RAISE EXCEPTION 'app_session_invalid_input';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM public.profiles p WHERE p.id = p_profile_id AND p.is_active) THEN
    RAISE EXCEPTION 'app_session_profile_inactive';
  END IF;

  DELETE FROM public.app_sessions s
  WHERE s.absolute_expires_at < v_now - INTERVAL '30 days'
     OR s.idle_expires_at < v_now - INTERVAL '30 days'
     OR s.revoked_at < v_now - INTERVAL '30 days';

  RETURN QUERY
  INSERT INTO public.app_sessions AS s (
    token_hash, profile_id, logto_sub, logto_refresh_token_enc,
    member_snapshot, member_checked_at, user_agent,
    created_at, last_seen_at, idle_expires_at, absolute_expires_at
  ) VALUES (
    p_token_hash, p_profile_id, p_logto_sub, p_refresh_token_enc,
    p_member_snapshot, CASE WHEN p_member_snapshot IS NULL THEN NULL ELSE v_now END, LEFT(p_user_agent, 300),
    v_now, v_now, v_idle, v_absolute
  )
  RETURNING s.id, s.idle_expires_at, s.absolute_expires_at;
END;
$$;
REVOKE ALL ON FUNCTION public.app_session_create(TEXT, UUID, TEXT, TEXT, JSONB, TEXT) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.app_session_create(TEXT, UUID, TEXT, TEXT, JSONB, TEXT) TO service_role;

-- ── 3. 使用（查詢＋延長閒置期限）──────────────────────────────────────────────
-- 找不到、已撤銷、已過期、帳號已停用都回空結果。最後使用時間 5 分鐘內不重寫，減少寫入。
CREATE OR REPLACE FUNCTION public.app_session_touch(p_token_hash TEXT)
RETURNS TABLE (
  id UUID,
  profile_id UUID,
  logto_sub TEXT,
  logto_refresh_token_enc TEXT,
  member_snapshot JSONB,
  member_checked_at TIMESTAMPTZ,
  idle_expires_at TIMESTAMPTZ,
  absolute_expires_at TIMESTAMPTZ
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
#variable_conflict use_column
DECLARE
  v_now TIMESTAMPTZ := NOW();
BEGIN
  UPDATE public.app_sessions s
  SET last_seen_at = v_now,
      idle_expires_at = LEAST(v_now + INTERVAL '90 days', s.absolute_expires_at)
  WHERE s.token_hash = p_token_hash
    AND s.revoked_at IS NULL
    AND s.idle_expires_at > v_now
    AND s.absolute_expires_at > v_now
    AND s.last_seen_at < v_now - INTERVAL '5 minutes';

  RETURN QUERY
  SELECT s.id, s.profile_id, s.logto_sub, s.logto_refresh_token_enc,
         s.member_snapshot, s.member_checked_at, s.idle_expires_at, s.absolute_expires_at
  FROM public.app_sessions s
  JOIN public.profiles p ON p.id = s.profile_id
  WHERE s.token_hash = p_token_hash
    AND s.revoked_at IS NULL
    AND s.idle_expires_at > v_now
    AND s.absolute_expires_at > v_now
    AND p.is_active;
END;
$$;
REVOKE ALL ON FUNCTION public.app_session_touch(TEXT) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.app_session_touch(TEXT) TO service_role;

-- ── 4. 會員資料重查後寫回 ────────────────────────────────────────────────────
-- p_refresh_token_enc 為 NULL 時保留原本的（Logto 這次沒有輪替）。
CREATE OR REPLACE FUNCTION public.app_session_update_member(
  p_session_id UUID,
  p_member_snapshot JSONB,
  p_refresh_token_enc TEXT
)
RETURNS VOID
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
BEGIN
  UPDATE public.app_sessions s
  SET member_snapshot = COALESCE(p_member_snapshot, s.member_snapshot),
      member_checked_at = CASE WHEN p_member_snapshot IS NULL THEN s.member_checked_at ELSE NOW() END,
      logto_refresh_token_enc = COALESCE(p_refresh_token_enc, s.logto_refresh_token_enc)
  WHERE s.id = p_session_id
    AND s.revoked_at IS NULL;
END;
$$;
REVOKE ALL ON FUNCTION public.app_session_update_member(UUID, JSONB, TEXT) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.app_session_update_member(UUID, JSONB, TEXT) TO service_role;

-- Logto 明確拒絕保管的 refresh token 時清掉它，之後不再重試（session 本身照常有效）。
CREATE OR REPLACE FUNCTION public.app_session_drop_logto_token(p_session_id UUID)
RETURNS VOID
LANGUAGE sql
SECURITY DEFINER
SET search_path = public
AS $$
  UPDATE public.app_sessions SET logto_refresh_token_enc = NULL WHERE id = p_session_id;
$$;
REVOKE ALL ON FUNCTION public.app_session_drop_logto_token(UUID) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.app_session_drop_logto_token(UUID) TO service_role;

-- ── 5. 登出 ────────────────────────────────────────────────────────────────────
-- 回傳原本保管的（加密）Logto refresh token，讓呼叫端去 Logto 撤銷；資料庫裡隨即清掉。
CREATE OR REPLACE FUNCTION public.app_session_revoke(p_token_hash TEXT, p_reason TEXT)
RETURNS TEXT
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_enc TEXT;
  v_id UUID;
BEGIN
  SELECT s.id, s.logto_refresh_token_enc INTO v_id, v_enc
  FROM public.app_sessions s
  WHERE s.token_hash = p_token_hash AND s.revoked_at IS NULL
  FOR UPDATE;
  IF v_id IS NULL THEN
    RETURN NULL;
  END IF;
  UPDATE public.app_sessions s
  SET revoked_at = NOW(),
      revoked_reason = LEFT(COALESCE(p_reason, 'logout'), 60),
      logto_refresh_token_enc = NULL
  WHERE s.id = v_id;
  RETURN v_enc;
END;
$$;
REVOKE ALL ON FUNCTION public.app_session_revoke(TEXT, TEXT) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.app_session_revoke(TEXT, TEXT) TO service_role;

-- ── 6. 帳號停用 → 撤銷所有 session ────────────────────────────────────────────
CREATE OR REPLACE FUNCTION public._app_sessions_revoke_on_profile_inactive()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
BEGIN
  IF OLD.is_active AND NOT NEW.is_active THEN
    UPDATE public.app_sessions
    SET revoked_at = NOW(), revoked_reason = 'profile_inactive', logto_refresh_token_enc = NULL
    WHERE profile_id = NEW.id AND revoked_at IS NULL;
  END IF;
  RETURN NEW;
END;
$$;
REVOKE ALL ON FUNCTION public._app_sessions_revoke_on_profile_inactive() FROM PUBLIC, anon, authenticated;

DROP TRIGGER IF EXISTS app_sessions_revoke_on_profile_inactive ON public.profiles;
CREATE TRIGGER app_sessions_revoke_on_profile_inactive
  AFTER UPDATE OF is_active ON public.profiles
  FOR EACH ROW
  EXECUTE FUNCTION public._app_sessions_revoke_on_profile_inactive();
