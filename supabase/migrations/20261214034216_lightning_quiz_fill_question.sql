-- #762：雲柱測驗新增「填空題」（fill）——會友自己輸入答案，不提供選項。
--   payload    { stem }
--   answer_key 可接受答案的字串陣列，例如 ["630"]、["摩西", "梅瑟"]
--   作答       字串
-- 判分（_lightning_quiz_fill_matches）：兩邊都先整理——全形英數符號轉半形、去掉所有空白、
-- 去掉數字的千分位逗號、英文轉小寫——整理後相同就對。正解是純數字時，作答是
-- 「同一個數字＋非數字的文字」也算對（正解 630：630舍克勒、６３０ 舍克勒 都對；6300、630.5 不對）。
-- 只有雲柱有這個題型；小測驗、大測驗不動。舊版前端不認得 fill：舊 App 遇到這種題會顯示
-- 「不支援的題型」而不是壞掉，題目是出題者新出的，不影響既有題目 → 不需要 forceUpdateBuiltBefore。
-- 匯入（admin_import_lightning_quiz_questions）的題型白名單不加 fill：文字匯入沒有填空寫法。

-- 1. 題目表的題型限制
ALTER TABLE public.lightning_quiz_questions
  DROP CONSTRAINT lightning_quiz_questions_type_check;
ALTER TABLE public.lightning_quiz_questions
  ADD CONSTRAINT lightning_quiz_questions_type_check
    CHECK (question_type IN ('truefalse', 'single', 'multiple', 'matching', 'ordering', 'menu', 'fill'));

-- 2. 填空答案的整理與比對
CREATE OR REPLACE FUNCTION public._lightning_quiz_fill_normalize(p_text TEXT)
RETURNS TEXT
LANGUAGE sql IMMUTABLE SET search_path = pg_catalog, public
AS $$
  SELECT regexp_replace(
           lower(
             regexp_replace(
               replace(
                 translate(
                   COALESCE(p_text, ''),
                   '！＂＃＄％＆（）＊＋，－．／０１２３４５６７８９：；＜＝＞？＠ＡＢＣＤＥＦＧＨＩＪＫＬＭＮＯＰＱＲＳＴＵＶＷＸＹＺ［＼］＾＿｀ａｂｃｄｅｆｇｈｉｊｋｌｍｎｏｐｑｒｓｔｕｖｗｘｙｚ｛｜｝～',
                   '!"#$%&()*+,-./0123456789:;<=>?@ABCDEFGHIJKLMNOPQRSTUVWXYZ[\]^_`abcdefghijklmnopqrstuvwxyz{|}~'
                 ),
                 chr(12288), ''
               ),
               '[[:space:]]+', '', 'g'
             )
           ),
           '(\d),(?=\d{3}(\D|$))', '\1', 'g'
         );
$$;
REVOKE ALL ON FUNCTION public._lightning_quiz_fill_normalize(text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public._lightning_quiz_fill_normalize(text) TO service_role;

CREATE OR REPLACE FUNCTION public._lightning_quiz_fill_matches(p_answer_key JSONB, p_response JSONB)
RETURNS BOOLEAN
LANGUAGE plpgsql IMMUTABLE SET search_path = pg_catalog, public
AS $$
DECLARE
  resp     TEXT;
  accepted TEXT;
BEGIN
  IF p_answer_key IS NULL OR p_response IS NULL
     OR jsonb_typeof(p_answer_key) <> 'array' OR jsonb_typeof(p_response) <> 'string' THEN
    RETURN FALSE;
  END IF;
  IF length(p_response #>> '{}') > 200 THEN RETURN FALSE; END IF;
  resp := public._lightning_quiz_fill_normalize(p_response #>> '{}');
  IF resp = '' THEN RETURN FALSE; END IF;

  FOR accepted IN
    SELECT public._lightning_quiz_fill_normalize(e #>> '{}')
    FROM jsonb_array_elements(p_answer_key) e
    WHERE jsonb_typeof(e) = 'string'
  LOOP
    CONTINUE WHEN accepted = '';
    IF resp = accepted THEN RETURN TRUE; END IF;
    -- 純數字正解：同一個數字後面接單位等文字也算對（下一個字不能是數字或小數點）
    IF accepted ~ '^\d+(\.\d+)?$'
       AND left(resp, length(accepted)) = accepted
       AND substr(resp, length(accepted) + 1) !~ '^[0-9.]' THEN
      RETURN TRUE;
    END IF;
  END LOOP;
  RETURN FALSE;
END;
$$;
REVOKE ALL ON FUNCTION public._lightning_quiz_fill_matches(jsonb, jsonb) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public._lightning_quiz_fill_matches(jsonb, jsonb) TO service_role;

-- 3. 判分：加 fill 分支（其餘照 20261021095130 原樣）
CREATE OR REPLACE FUNCTION public._lightning_quiz_answer_is_correct(
  p_question_type TEXT,
  p_answer_key    JSONB,
  p_response      JSONB
)
RETURNS BOOLEAN
LANGUAGE plpgsql IMMUTABLE SET search_path = pg_catalog, public
AS $$
DECLARE
  key_quantities  JSONB;
  resp_quantities JSONB;
BEGIN
  IF p_answer_key IS NULL OR p_response IS NULL THEN RETURN FALSE; END IF;

  IF p_question_type IN ('truefalse', 'single', 'matching', 'ordering') THEN
    RETURN p_answer_key = p_response;
  ELSIF p_question_type = 'multiple' THEN
    RETURN (
      SELECT COALESCE(jsonb_agg(e ORDER BY e::text), '[]'::jsonb)
      FROM jsonb_array_elements(p_answer_key) e
    ) = (
      SELECT COALESCE(jsonb_agg(e ORDER BY e::text), '[]'::jsonb)
      FROM jsonb_array_elements(
        CASE WHEN jsonb_typeof(p_response) = 'array' THEN p_response ELSE '[]'::jsonb END
      ) e
    );
  ELSIF p_question_type = 'menu' THEN
    IF jsonb_typeof(p_answer_key) <> 'object' OR jsonb_typeof(p_response) <> 'object' THEN
      RETURN FALSE;
    END IF;
    SELECT COALESCE(jsonb_object_agg(key, value), '{}'::jsonb) INTO key_quantities
    FROM jsonb_each(p_answer_key)
    WHERE CASE WHEN jsonb_typeof(value) = 'number' THEN value::numeric > 0 ELSE FALSE END;
    SELECT COALESCE(jsonb_object_agg(key, value), '{}'::jsonb) INTO resp_quantities
    FROM jsonb_each(p_response)
    WHERE CASE WHEN jsonb_typeof(value) = 'number' THEN value::numeric > 0 ELSE FALSE END;
    -- 正解至少要有一個項目，否則「什麼都沒選」會被判對
    RETURN key_quantities <> '{}'::jsonb AND key_quantities = resp_quantities;
  ELSIF p_question_type = 'fill' THEN
    RETURN public._lightning_quiz_fill_matches(p_answer_key, p_response);
  END IF;
  RETURN FALSE;
END;
$$;
REVOKE ALL ON FUNCTION public._lightning_quiz_answer_is_correct(text, jsonb, jsonb) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public._lightning_quiz_answer_is_correct(text, jsonb, jsonb) TO service_role;

-- 4. 更正答案的正解形狀檢查：加 fill 分支（其餘照 20261027024057 原樣）
--   fill  非空字串陣列（去掉前後空白、空字串和重複），1～10 個，每個最多 100 字
CREATE OR REPLACE FUNCTION public._lightning_quiz_normalize_answer_key(
  p_question_type TEXT,
  p_payload       JSONB,
  p_answer_key    JSONB
)
RETURNS JSONB
LANGUAGE plpgsql IMMUTABLE SET search_path = pg_catalog, public
AS $$
DECLARE
  option_count INT;
  left_ids     TEXT[];
  right_ids    TEXT[];
  item_ids     TEXT[];
  normalized   JSONB;
BEGIN
  IF p_answer_key IS NULL OR p_payload IS NULL THEN
    RAISE EXCEPTION 'lightning_quiz_invalid_answer_key';
  END IF;

  IF p_question_type = 'truefalse' THEN
    IF jsonb_typeof(p_answer_key) <> 'boolean' THEN RAISE EXCEPTION 'lightning_quiz_invalid_answer_key'; END IF;
    RETURN p_answer_key;
  END IF;

  IF p_question_type IN ('single', 'multiple') THEN
    option_count := CASE WHEN jsonb_typeof(p_payload->'options') = 'array' THEN jsonb_array_length(p_payload->'options') ELSE 0 END;
    IF p_question_type = 'single' THEN
      IF jsonb_typeof(p_answer_key) <> 'number' OR p_answer_key::TEXT !~ '^\d+$'
         OR p_answer_key::TEXT::NUMERIC >= option_count THEN
        RAISE EXCEPTION 'lightning_quiz_invalid_answer_key';
      END IF;
      RETURN p_answer_key;
    END IF;
    IF jsonb_typeof(p_answer_key) <> 'array' OR jsonb_array_length(p_answer_key) = 0
       OR EXISTS (SELECT 1 FROM jsonb_array_elements(p_answer_key) e
                  WHERE jsonb_typeof(e) <> 'number' OR e::TEXT !~ '^\d+$' OR e::TEXT::NUMERIC >= option_count)
       OR (SELECT COUNT(DISTINCT e::TEXT) FROM jsonb_array_elements(p_answer_key) e) <> jsonb_array_length(p_answer_key) THEN
      RAISE EXCEPTION 'lightning_quiz_invalid_answer_key';
    END IF;
    SELECT jsonb_agg(e ORDER BY e::TEXT::NUMERIC) INTO normalized FROM jsonb_array_elements(p_answer_key) e;
    RETURN normalized;
  END IF;

  IF p_question_type = 'matching' THEN
    SELECT array_agg(i->>'id') INTO left_ids
    FROM jsonb_array_elements(CASE WHEN jsonb_typeof(p_payload->'left') = 'array' THEN p_payload->'left' ELSE '[]'::jsonb END) i;
    SELECT array_agg(i->>'id') INTO right_ids
    FROM jsonb_array_elements(CASE WHEN jsonb_typeof(p_payload->'right') = 'array' THEN p_payload->'right' ELSE '[]'::jsonb END) i;
    IF jsonb_typeof(p_answer_key) <> 'object' OR left_ids IS NULL OR right_ids IS NULL
       OR (SELECT array_agg(k ORDER BY k) FROM jsonb_object_keys(p_answer_key) k)
          IS DISTINCT FROM (SELECT array_agg(x ORDER BY x) FROM unnest(left_ids) x)
       OR EXISTS (SELECT 1 FROM jsonb_each(p_answer_key)
                  WHERE jsonb_typeof(value) <> 'string' OR NOT ((value #>> '{}') = ANY (right_ids)))
       OR (cardinality(right_ids) >= cardinality(left_ids)
           AND (SELECT COUNT(DISTINCT value #>> '{}') FROM jsonb_each(p_answer_key)) <> cardinality(left_ids)) THEN
      RAISE EXCEPTION 'lightning_quiz_invalid_answer_key';
    END IF;
    RETURN p_answer_key;
  END IF;

  IF p_question_type IN ('ordering', 'menu') THEN
    SELECT array_agg(i->>'id') INTO item_ids
    FROM jsonb_array_elements(CASE WHEN jsonb_typeof(p_payload->'items') = 'array' THEN p_payload->'items' ELSE '[]'::jsonb END) i;
    IF item_ids IS NULL THEN RAISE EXCEPTION 'lightning_quiz_invalid_answer_key'; END IF;

    IF p_question_type = 'ordering' THEN
      IF jsonb_typeof(p_answer_key) <> 'array'
         OR EXISTS (SELECT 1 FROM jsonb_array_elements(p_answer_key) e WHERE jsonb_typeof(e) <> 'string')
         OR (SELECT array_agg(e #>> '{}' ORDER BY e #>> '{}') FROM jsonb_array_elements(p_answer_key) e)
            IS DISTINCT FROM (SELECT array_agg(x ORDER BY x) FROM unnest(item_ids) x) THEN
        RAISE EXCEPTION 'lightning_quiz_invalid_answer_key';
      END IF;
      RETURN p_answer_key;
    END IF;

    IF jsonb_typeof(p_answer_key) <> 'object'
       OR EXISTS (SELECT 1 FROM jsonb_each(p_answer_key)
                  WHERE NOT (key = ANY (item_ids)) OR jsonb_typeof(value) <> 'number'
                     OR value::TEXT !~ '^\d+$' OR value::TEXT::NUMERIC > 20) THEN
      RAISE EXCEPTION 'lightning_quiz_invalid_answer_key';
    END IF;
    SELECT COALESCE(jsonb_object_agg(key, value), '{}'::jsonb) INTO normalized
    FROM jsonb_each(p_answer_key) WHERE value::TEXT::NUMERIC > 0;
    IF normalized = '{}'::jsonb THEN RAISE EXCEPTION 'lightning_quiz_invalid_answer_key'; END IF;
    RETURN normalized;
  END IF;

  IF p_question_type = 'fill' THEN
    IF jsonb_typeof(p_answer_key) <> 'array'
       OR EXISTS (SELECT 1 FROM jsonb_array_elements(p_answer_key) e
                  WHERE jsonb_typeof(e) <> 'string' OR length(btrim(e #>> '{}')) > 100) THEN
      RAISE EXCEPTION 'lightning_quiz_invalid_answer_key';
    END IF;
    SELECT jsonb_agg(answer ORDER BY first_position) INTO normalized
    FROM (
      SELECT btrim(e #>> '{}') AS answer, MIN(position) AS first_position
      FROM jsonb_array_elements(p_answer_key) WITH ORDINALITY AS t(e, position)
      WHERE btrim(e #>> '{}') <> ''
      GROUP BY btrim(e #>> '{}')
    ) answers;
    IF normalized IS NULL OR jsonb_array_length(normalized) > 10 THEN
      RAISE EXCEPTION 'lightning_quiz_invalid_answer_key';
    END IF;
    RETURN normalized;
  END IF;

  RAISE EXCEPTION 'lightning_quiz_invalid_answer_key';
END;
$$;
REVOKE ALL ON FUNCTION public._lightning_quiz_normalize_answer_key(text, jsonb, jsonb) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public._lightning_quiz_normalize_answer_key(text, jsonb, jsonb) TO service_role;
