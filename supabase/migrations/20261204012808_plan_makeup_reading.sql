-- #748 過期計畫開放補讀第一遍：每個計畫一個開關，由管理者在後台開放／關閉。
--
-- 規則（以 #412 20261008052754_plan_grace_days.sql 的觸發器為底，只改「截止後鎖定」那段）：
--   台北今天 > end_date + grace_days（截止＋寬限期都過了）時，原本新增、修改、取消打卡一律拒絕。
--   現在多一個例外：global_plans.makeup_open = TRUE、這份報名 current_round = 1、
--   而且這筆打卡 round = 1 → 放行。也就是只能把第一遍補完；已經進到第二遍以後的會友不開放。
--   寬限期內的行為不變（照 #412，任何一遍都能打卡）。
--
-- 為什麼不另外擋 current_round 往上加：補讀放行同時要求 current_round = 1 和 round = 1，
-- 就算有人在補讀期間把 current_round 改成 2，之後任何一遍都寫不進去，拿不到第二遍。
-- 合併帳號（admin_merge_profiles）會用 GREATEST 改 current_round，擋了反而會誤傷它。
--
-- 補讀的打卡照算排行與統計（跟寬限期一樣，維護者 2026-12-04 決定）。
-- 舊版前端不認得 makeup_open，會照截止日擋（比伺服器嚴），不會寫錯資料 → 不需要 forceUpdateBuiltBefore。
--
-- ⚠️ 正式站：前端會查 global_plans.makeup_open。前端有缺欄位的退路，但這支最好在正式站前端部署前後立刻套用。

BEGIN;

ALTER TABLE public.global_plans
  ADD COLUMN IF NOT EXISTS makeup_open BOOLEAN NOT NULL DEFAULT FALSE;

COMMENT ON COLUMN public.global_plans.makeup_open IS
  '#748 截止＋寬限期過後開放補讀：只有 current_round = 1 的報名能補第一遍（round = 1）的打卡；FALSE = 照常鎖定。';

CREATE OR REPLACE FUNCTION public.enforce_reading_log_stage_progress_open()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $enforce_reading_log_stage_progress_open$
DECLARE
  target_plan public.global_plans%ROWTYPE;
  enrollment_user_id UUID;
  enrollment_round INTEGER;
  taipei_today DATE := (CURRENT_TIMESTAMP AT TIME ZONE 'Asia/Taipei')::DATE;
BEGIN
  -- 取消打卡，以及修改到別的計畫時的「原本那筆」：結算後的紀錄固定（開放補讀第一遍時例外）。
  IF TG_OP IN ('DELETE', 'UPDATE') AND OLD.plan_id IS NOT NULL THEN
    IF TG_OP = 'DELETE' AND pg_trigger_depth() > 1 THEN
      RETURN OLD;
    END IF;

    SELECT enrollment.current_round INTO enrollment_round
    FROM public.reading_plans enrollment
    WHERE enrollment.id = OLD.plan_id;

    SELECT global_plan.* INTO target_plan
    FROM public.reading_plans enrollment
    JOIN public.global_plans global_plan ON global_plan.id = enrollment.global_plan_id
    WHERE enrollment.id = OLD.plan_id;

    IF FOUND
       AND target_plan.is_fixed
       AND target_plan.end_date IS NOT NULL
       AND taipei_today > target_plan.end_date + target_plan.grace_days
       AND NOT (target_plan.makeup_open AND enrollment_round = 1 AND OLD.round = 1) THEN
      RAISE EXCEPTION 'reading_log_plan_closed' USING ERRCODE = 'P0001';
    END IF;
  END IF;

  IF TG_OP = 'DELETE' THEN
    RETURN OLD;
  END IF;

  IF NEW.plan_id IS NULL THEN
    RETURN NEW;
  END IF;

  SELECT enrollment.user_id, enrollment.current_round INTO enrollment_user_id, enrollment_round
  FROM public.reading_plans enrollment
  WHERE enrollment.id = NEW.plan_id;

  IF NOT FOUND THEN
    RETURN NEW;
  END IF;

  IF enrollment_user_id IS DISTINCT FROM NEW.user_id THEN
    RAISE EXCEPTION 'reading_log_plan_owner_mismatch' USING ERRCODE = 'P0001';
  END IF;

  SELECT global_plan.* INTO target_plan
  FROM public.reading_plans enrollment
  JOIN public.global_plans global_plan ON global_plan.id = enrollment.global_plan_id
  WHERE enrollment.id = NEW.plan_id;

  IF NOT FOUND THEN
    RETURN NEW;
  END IF;

  IF target_plan.is_fixed
     AND target_plan.end_date IS NOT NULL
     AND taipei_today > target_plan.end_date + target_plan.grace_days
     AND NOT (target_plan.makeup_open AND enrollment_round = 1 AND NEW.round = 1) THEN
    RAISE EXCEPTION 'reading_log_plan_closed' USING ERRCODE = 'P0001';
  END IF;

  IF NOT public.is_campaign_stage_kind(target_plan.plan_kind) THEN
    RETURN NEW;
  END IF;

  IF target_plan.is_hidden
     OR taipei_today < target_plan.start_date THEN
    RAISE EXCEPTION 'campaign_stage_progress_not_open' USING ERRCODE = 'P0001';
  END IF;

  RETURN NEW;
END;
$enforce_reading_log_stage_progress_open$;

REVOKE ALL ON FUNCTION public.enforce_reading_log_stage_progress_open() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.enforce_reading_log_stage_progress_open() TO authenticated, service_role;

COMMIT;
