-- #822 第三階段（第二輪熱身賽）拆成每月一張計畫：1 月書士得、2 月撒上、3 月撒下。
--
-- 1. 1 月沿用原本那張（c026-…03）原地縮小：報名、隊伍、打卡、小測驗都不搬，只改範圍與截止日。
--    is_hidden、寬限期、補讀開關都不動。
-- 2. 新增 2、3 月兩張（c126-202702／202703），先鎖住，由管理員在後台開放。
-- 3. 總表重新發布時跳過第 3 階段，不然 1 月會被改回三個月。
-- 4. 銅獎改成三個月都完成才有：plan_groups 新增 r2warmup_church（rules.autoAward＝自動點亮）。
--    從這三張複製出來的大區梯次（例如桃園），建立時自動編進該大區自己的一組，不跟全教會混組。
-- 5. 拆之前就讀到撒母耳記的打卡一筆都不刪：先留在 1 月的報名上（書卷範圍外，不影響 1 月的進度），
--    會友加入 2、3 月時自動搬過去，保留時間與遍次。
--
-- ⚠️ 順序：前端（含 release-policy.json 強制更新）、nlc-data、admin-api 先上，再套用這支。
--    舊前端只要讀完 1 月那張就會發銅獎。可重跑。

BEGIN;

-- 會友正在使用：先鎖表再改列。不然改完報名才建觸發器，會跟同時在寫入的人互相等（死鎖）。
-- 拿不到鎖就整支失敗、什麼都沒改，重跑即可。
SET LOCAL lock_timeout = '10s';
LOCK TABLE public.global_plans, public.reading_plans IN SHARE ROW EXCLUSIVE MODE;

-- ── 1＋2. 三張計畫 ──────────────────────────────────────────────────────
-- rules 由 _shared/progress/church-campaign.mjs 產生（scripts/db-behavior.test.mjs 比對兩邊一致）。
INSERT INTO public.global_plans AS gp (
  id, name, description, start_date, end_date, target_books, rules,
  is_hidden, is_fixed, plan_kind, rule_version, published_at
)
SELECT v.id, v.name, v.description, v.start_date, v.end_date, v.target_books, v.rules,
       TRUE, TRUE, 'church_campaign_stage', 1, NOW()
FROM (VALUES
  ('00000000-0000-0000-c026-000000000003'::UUID, '第二輪熱身賽｜2027年1月・約書亞記、士師記、路得記', '2027年1月讀約書亞記、士師記、路得記；連同 1–3 月每個月的計畫全部完成可獲得「銅獎」。', '2027-01-01'::DATE, '2027-01-31'::DATE,
   ARRAY['約書亞記', '士師記', '路得記']::TEXT[],
   '{"id":"00000000-0000-0000-c026-000000000003","parentCampaignId":"00000000-0000-0000-c026-000000002029","presetKey":"church_stage_03","planKind":"church_campaign_stage","name":"第二輪熱身賽｜2027年1月・約書亞記、士師記、路得記","description":"2027年1月讀約書亞記、士師記、路得記；連同 1–3 月每個月的計畫全部完成可獲得「銅獎」。","startDate":"2027-01-01","endDate":"2027-01-31","isFixed":true,"isHidden":true,"version":1,"stageNo":3,"roundNo":2,"phase":"warmup","awardName":"銅獎","examDate":null,"discoverWhenLocked":true,"rules":{"allowMidJoin":true,"sequentialAwards":true,"applyChangesFrom":"future_only","teamRules":{"personal":{"min":1,"max":1,"source":"self"},"smallHome":{"min":2,"max":4,"source":"registration"},"smallGroup":{"min":6,"max":null,"source":"profile.small_group"}}},"stages":[{"stageNo":3,"roundNo":2,"phase":"warmup","name":"第二輪熱身賽","startDate":"2027-01-01","endDate":"2027-01-31","awardName":"銅獎","examDate":null}],"segments":[{"stageNo":3,"roundNo":2,"label":"2027年1月","startDate":"2027-01-01","endDate":"2027-01-31","readings":[{"book":"約書亞記","from":1,"to":null},{"book":"士師記","from":1,"to":null},{"book":"路得記","from":1,"to":null}]}],"books":["約書亞記","士師記","路得記"]}'::JSONB),
  ('00000000-0000-0000-c126-000000202702'::UUID, '第二輪熱身賽｜2027年2月・撒母耳記上', '2027年2月讀撒母耳記上；連同 1–3 月每個月的計畫全部完成可獲得「銅獎」。', '2027-02-01'::DATE, '2027-02-28'::DATE,
   ARRAY['撒母耳記上']::TEXT[],
   '{"id":"00000000-0000-0000-c126-000000202702","parentCampaignId":"00000000-0000-0000-c026-000000002029","presetKey":"church_stage_03_2027_02","planKind":"church_campaign_stage","name":"第二輪熱身賽｜2027年2月・撒母耳記上","description":"2027年2月讀撒母耳記上；連同 1–3 月每個月的計畫全部完成可獲得「銅獎」。","startDate":"2027-02-01","endDate":"2027-02-28","isFixed":true,"isHidden":true,"version":1,"stageNo":3,"roundNo":2,"phase":"warmup","awardName":"銅獎","examDate":null,"discoverWhenLocked":true,"rules":{"allowMidJoin":true,"sequentialAwards":true,"applyChangesFrom":"future_only","teamRules":{"personal":{"min":1,"max":1,"source":"self"},"smallHome":{"min":2,"max":4,"source":"registration"},"smallGroup":{"min":6,"max":null,"source":"profile.small_group"}}},"stages":[{"stageNo":3,"roundNo":2,"phase":"warmup","name":"第二輪熱身賽","startDate":"2027-02-01","endDate":"2027-02-28","awardName":"銅獎","examDate":null}],"segments":[{"stageNo":3,"roundNo":2,"label":"2027年2月","startDate":"2027-02-01","endDate":"2027-02-28","readings":[{"book":"撒母耳記上","from":1,"to":null}]}],"books":["撒母耳記上"]}'::JSONB),
  ('00000000-0000-0000-c126-000000202703'::UUID, '第二輪熱身賽｜2027年3月・撒母耳記下', '2027年3月讀撒母耳記下；連同 1–3 月每個月的計畫全部完成可獲得「銅獎」。', '2027-03-01'::DATE, '2027-03-31'::DATE,
   ARRAY['撒母耳記下']::TEXT[],
   '{"id":"00000000-0000-0000-c126-000000202703","parentCampaignId":"00000000-0000-0000-c026-000000002029","presetKey":"church_stage_03_2027_03","planKind":"church_campaign_stage","name":"第二輪熱身賽｜2027年3月・撒母耳記下","description":"2027年3月讀撒母耳記下；連同 1–3 月每個月的計畫全部完成可獲得「銅獎」。","startDate":"2027-03-01","endDate":"2027-03-31","isFixed":true,"isHidden":true,"version":1,"stageNo":3,"roundNo":2,"phase":"warmup","awardName":"銅獎","examDate":"2027-03-28","discoverWhenLocked":true,"rules":{"allowMidJoin":true,"sequentialAwards":true,"applyChangesFrom":"future_only","teamRules":{"personal":{"min":1,"max":1,"source":"self"},"smallHome":{"min":2,"max":4,"source":"registration"},"smallGroup":{"min":6,"max":null,"source":"profile.small_group"}}},"stages":[{"stageNo":3,"roundNo":2,"phase":"warmup","name":"第二輪熱身賽","startDate":"2027-03-01","endDate":"2027-03-31","awardName":"銅獎","examDate":"2027-03-28"}],"segments":[{"stageNo":3,"roundNo":2,"label":"2027年3月","startDate":"2027-03-01","endDate":"2027-03-31","readings":[{"book":"撒母耳記下","from":1,"to":null}]}],"books":["撒母耳記下"]}'::JSONB)
) AS v(id, name, description, start_date, end_date, target_books, rules)
ON CONFLICT (id) DO UPDATE SET
  name = EXCLUDED.name,
  description = EXCLUDED.description,
  start_date = EXCLUDED.start_date,
  end_date = EXCLUDED.end_date,
  target_books = EXCLUDED.target_books,
  rules = EXCLUDED.rules;

UPDATE public.reading_plans enrollment SET
  name = gp.name,
  start_date = gp.start_date,
  end_date = gp.end_date,
  target_books = gp.target_books
FROM public.global_plans gp
WHERE gp.id = '00000000-0000-0000-c026-000000000003'::UUID
  AND enrollment.global_plan_id = gp.id;

-- ── 3. 總表同步跳過第 3 階段（其餘同 0151）────────────────────────────────
CREATE OR REPLACE FUNCTION public.sync_church_campaign_stage_plans()
RETURNS TRIGGER LANGUAGE plpgsql SECURITY DEFINER SET search_path = ''
AS $$
DECLARE
  stage JSONB;
  stage_segments JSONB;
  stage_definition JSONB;
  stage_no INTEGER;
  stage_id UUID;
  stage_name TEXT;
  stage_books TEXT[];
BEGIN
  IF NEW.id <> '00000000-0000-0000-c026-000000002029'::UUID
     OR NEW.plan_kind <> 'church_campaign'
     OR jsonb_typeof(NEW.rules->'stages') <> 'array'
     OR jsonb_typeof(NEW.rules->'segments') <> 'array' THEN
    RETURN NEW;
  END IF;

  FOR stage IN SELECT value FROM jsonb_array_elements(NEW.rules->'stages')
  LOOP
    stage_no := (stage->>'stageNo')::INTEGER;

    -- 第2階段（第一輪期末賽）、第3階段（第二輪熱身賽，#822）已拆成每月一張計畫，
    -- 不由總表重建；第3階段的 1 月沿用 c026-…03，重建會被改回三個月。
    IF stage_no IN (2, 3) THEN
      CONTINUE;
    END IF;

    stage_id := format('00000000-0000-0000-c026-%s', lpad(stage_no::TEXT, 12, '0'))::UUID;
    stage_name := '第' || stage_no || '階段｜' || stage->>'name';

    SELECT COALESCE(jsonb_agg(segment ORDER BY segment->>'startDate'), '[]'::JSONB)
      INTO stage_segments
    FROM jsonb_array_elements(NEW.rules->'segments') segment
    WHERE (segment->>'stageNo')::INTEGER = stage_no;

    SELECT COALESCE(array_agg(DISTINCT reading->>'book'), ARRAY[]::TEXT[])
      INTO stage_books
    FROM jsonb_array_elements(stage_segments) segment
    CROSS JOIN LATERAL jsonb_array_elements(segment->'readings') reading;

    stage_definition := jsonb_build_object(
      'id', stage_id::TEXT,
      'parentCampaignId', NEW.id::TEXT,
      'presetKey', 'church_stage_' || lpad(stage_no::TEXT, 2, '0'),
      'planKind', 'church_campaign_stage',
      'name', stage_name,
      'description', stage->>'name' || '，完成本階段可獲得「' || stage->>'awardName' || '」。',
      'startDate', stage->>'startDate',
      'endDate', stage->>'endDate',
      'isFixed', TRUE,
      'version', NEW.rule_version,
      'stageNo', stage_no,
      'roundNo', (stage->>'roundNo')::INTEGER,
      'phase', stage->>'phase',
      'awardName', stage->>'awardName',
      'examDate', stage->'examDate',
      'rules', NEW.rules->'rules',
      'stages', jsonb_build_array(stage),
      'segments', stage_segments,
      'books', to_jsonb(stage_books)
    );

    INSERT INTO public.global_plans(
      id, name, description, start_date, end_date, target_books,
      is_hidden, is_fixed, plan_kind, rules, rule_version, published_at
    ) VALUES (
      stage_id, stage_name, stage_definition->>'description',
      (stage->>'startDate')::DATE, (stage->>'endDate')::DATE, stage_books,
      FALSE, TRUE, 'church_campaign_stage', stage_definition, NEW.rule_version, NOW()
    )
    ON CONFLICT (id) DO UPDATE SET
      name = EXCLUDED.name,
      description = EXCLUDED.description,
      start_date = EXCLUDED.start_date,
      end_date = EXCLUDED.end_date,
      target_books = EXCLUDED.target_books,
      is_hidden = FALSE,
      is_fixed = TRUE,
      plan_kind = 'church_campaign_stage',
      rules = EXCLUDED.rules,
      rule_version = EXCLUDED.rule_version,
      published_at = EXCLUDED.published_at;

    UPDATE public.reading_plans
    SET name = stage_name,
        start_date = (stage->>'startDate')::DATE,
        end_date = (stage->>'endDate')::DATE,
        target_books = stage_books,
        preset_key = 'church_stage_' || lpad(stage_no::TEXT, 2, '0'),
        is_fixed = TRUE
    WHERE global_plan_id = stage_id;
  END LOOP;

  RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION public.sync_church_campaign_stage_plans() FROM PUBLIC, anon, authenticated;

-- ── 4. 銅獎分組 ─────────────────────────────────────────────────────────
INSERT INTO public.plan_groups (key, kind, name, rules) VALUES
  ('r2warmup_church', 'award', '銅獎（全教會）',
   '{"awardName":"銅獎","completion":"every_slot","autoAward":true,"stageNo":3,"slots":["約書亞記、士師記、路得記","撒母耳記上","撒母耳記下"]}'::JSONB)
ON CONFLICT (key) DO UPDATE SET rules = EXCLUDED.rules, name = EXCLUDED.name, updated_at = NOW();

INSERT INTO public.plan_group_members (group_id, plan_id, slot)
SELECT g.id, v.plan_id, v.slot
FROM (VALUES
  ('00000000-0000-0000-c026-000000000003'::UUID, '約書亞記、士師記、路得記'),
  ('00000000-0000-0000-c126-000000202702'::UUID, '撒母耳記上'),
  ('00000000-0000-0000-c126-000000202703'::UUID, '撒母耳記下')
) AS v(plan_id, slot)
JOIN public.plan_groups g ON g.key = 'r2warmup_church'
ON CONFLICT (group_id, plan_id) DO UPDATE SET slot = EXCLUDED.slot;

-- 梯次建立時，來源在「自動點亮」的分組裡 → 編進同大區自己的一組（沒有就先建），格子跟來源相同。
-- 鐵獎（沒有 autoAward）各組的合成日不同，照舊由 migration 手動編組。
CREATE OR REPLACE FUNCTION public.add_cohort_to_award_group()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $add_cohort_to_award_group$
DECLARE
  source_group RECORD;
  region TEXT := array_to_string(NEW.audience_regions, '、');
  region_group_id UUID;
BEGIN
  FOR source_group IN
    SELECT g.key, g.kind, g.rules, member.slot
    FROM public.plan_group_members member
    JOIN public.plan_groups g ON g.id = member.group_id
    WHERE member.plan_id = NEW.source_plan_id
      AND g.rules->>'autoAward' = 'true'
  LOOP
    INSERT INTO public.plan_groups (key, kind, name, rules)
    VALUES (source_group.key || ':' || region, source_group.kind,
            (source_group.rules->>'awardName') || '（' || region || '）', source_group.rules)
    ON CONFLICT (key) DO UPDATE SET updated_at = NOW()
    RETURNING id INTO region_group_id;

    INSERT INTO public.plan_group_members (group_id, plan_id, slot)
    VALUES (region_group_id, NEW.id, source_group.slot)
    ON CONFLICT (group_id, plan_id) DO NOTHING;
  END LOOP;
  RETURN NEW;
END;
$add_cohort_to_award_group$;

REVOKE ALL ON FUNCTION public.add_cohort_to_award_group() FROM PUBLIC, anon, authenticated;

DROP TRIGGER IF EXISTS trg_add_cohort_to_award_group ON public.global_plans;
CREATE TRIGGER trg_add_cohort_to_award_group
  AFTER INSERT ON public.global_plans
  FOR EACH ROW
  WHEN (NEW.source_plan_id IS NOT NULL AND NEW.plan_kind = 'church_campaign_stage_cohort'
        AND cardinality(NEW.audience_regions) > 0)
  EXECUTE FUNCTION public.add_cohort_to_award_group();

-- ── 5. 已經讀過的撒母耳記：加入 2、3 月時搬過去 ───────────────────────────
-- 打卡保護（以 20261204012808_plan_makeup_reading.sql 為底，只多開頭那段放行）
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
  -- #822：把拆月之前讀的章節搬到那個月的報名（carry_split_stage_logs），不是新打卡，不看開放日與截止日。
  -- 只放行「換報名」本身：人、章節、遍次、時間都不能變。
  IF TG_OP = 'UPDATE' AND current_setting('reading_log.allow_stage_split_move', true) = 'on'
     AND (NEW.user_id, NEW.book, NEW.chapter, NEW.round, NEW.read_at)
       IS NOT DISTINCT FROM (OLD.user_id, OLD.book, OLD.chapter, OLD.round, OLD.read_at) THEN
    RETURN NEW;
  END IF;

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

CREATE OR REPLACE FUNCTION public.carry_split_stage_logs()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $carry_split_stage_logs$
DECLARE
  previous_setting TEXT := current_setting('reading_log.allow_stage_split_move', true);
  moved_round INTEGER;
BEGIN
  PERFORM set_config('reading_log.allow_stage_split_move', 'on', true);

  WITH moved AS (
    UPDATE public.reading_logs log SET plan_id = NEW.id
    FROM public.reading_plans january, public.global_plans gp
    WHERE january.user_id = NEW.user_id
      AND january.global_plan_id = '00000000-0000-0000-c026-000000000003'::UUID
      AND gp.id = NEW.global_plan_id
      AND log.plan_id = january.id
      AND log.user_id = NEW.user_id
      AND log.book = ANY (gp.target_books)
    RETURNING log.round
  )
  SELECT max(moved.round) INTO moved_round FROM moved;

  PERFORM set_config('reading_log.allow_stage_split_move', COALESCE(previous_setting, 'off'), true);

  -- 目前遍數跟著搬過來的打卡（這個月自己的，不是 1 月的）
  IF moved_round > COALESCE(NEW.current_round, 1) THEN
    UPDATE public.reading_plans
    SET current_round = moved_round,
        current_round_started_at = (
          SELECT min(log.read_at) FROM public.reading_logs log
          WHERE log.plan_id = NEW.id AND log.round = moved_round
        )
    WHERE id = NEW.id;
  END IF;
  RETURN NEW;
END;
$carry_split_stage_logs$;

REVOKE ALL ON FUNCTION public.carry_split_stage_logs() FROM PUBLIC, anon, authenticated;

DROP TRIGGER IF EXISTS trg_carry_split_stage_logs ON public.reading_plans;
CREATE TRIGGER trg_carry_split_stage_logs
  AFTER INSERT ON public.reading_plans
  FOR EACH ROW
  WHEN (NEW.global_plan_id IN (
    '00000000-0000-0000-c126-000000202702'::UUID,
    '00000000-0000-0000-c126-000000202703'::UUID
  ))
  EXECUTE FUNCTION public.carry_split_stage_logs();

COMMIT;
