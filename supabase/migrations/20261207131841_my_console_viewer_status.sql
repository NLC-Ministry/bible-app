-- #753 會友 App 個人分頁的「開啟管理後台」也給後台唯讀名單（#742）上的人。
--
--   get_my_console_viewer_status(actor)  呼叫者自己在不在唯讀名單上（帳號停用的算不在）；只回 true/false。
--
-- 系統管理員的入口照舊看角色，這支不管角色（系統管理員不能加入名單，所以回 false）。
-- 條件和 admin_api_assert_console_reader 的名單分支相同：在 admin_console_viewers 裡且 is_active IS NOT FALSE。
-- 只給 service_role：App 經 nlc-data 呼叫，p_actor_id 由 nlc-data 注入（前端傳的會被蓋掉），所以只查得到自己。
-- 本機開發模式（authenticated 直連）呼叫會被擋，入口就不顯示。
-- 新增的函式，舊版 App 不會呼叫；和 nlc-data 誰先部署都不會壞（nlc-data 還沒上的話，呼叫只是失敗、入口不顯示）。

CREATE OR REPLACE FUNCTION public.get_my_console_viewer_status(p_actor_id UUID DEFAULT NULL)
RETURNS BOOLEAN
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $get_my_console_viewer_status$
  SELECT p_actor_id IS NOT NULL AND EXISTS (
    SELECT 1
    FROM public.admin_console_viewers AS viewer
    JOIN public.profiles AS profile ON profile.id = viewer.profile_id
    WHERE viewer.profile_id = p_actor_id
      AND profile.is_active IS NOT FALSE
  );
$get_my_console_viewer_status$;
REVOKE ALL ON FUNCTION public.get_my_console_viewer_status(UUID) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.get_my_console_viewer_status(UUID) TO service_role;
