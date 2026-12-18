# 效能診斷與上線驗證

## 本次找到的主要瓶頸

1. 首頁完成後約 250–1500ms 就下載並解析約 679KB 的 React 問題回報介面。
2. `nlc-data` 每次查詢權限範圍時，會先下載全部 `profiles` 再由 Edge Runtime 篩選。
3. 一般 API 回應重複附帶完整 profile 與教會系統同步欄位。
4. 啟動、計畫、公告、統計與身分同步仍有多個 `select(*)`。
5. 管理回報沒有上限；查詢協定也不支援分頁。
6. 組員搜尋每輸入一個字就重跑完整排名資料流程。
7. 5xx 最長退避 7 秒，而且寫入操作也可能被重送。

## 瀏覽器量測

登入後在開發者工具 Console 執行：

```js
console.table(window.__nlcNetworkMetrics.summary())
```

輸出只包含請求類別、狀態碼、TTFB、總耗時與 Payload bytes。它只存在目前分頁記憶體，不包含 URL、Token、Request Body、Email 或其他個資。

建議效能預算：

- 一般 Edge 讀取 P75 TTFB：同區小於 400ms，跨區小於 800ms。
- 一般清單 Payload：小於 100KB。
- 管理清單：每頁最多 200 筆；目前問題回報先載入 100 筆。
- 5xx 讀取重試總等待：最多 1.6 秒；寫入不自動重送。

## 真實使用者開機與排行耗時（#776）

Vercel 上的正式建置會在初次分頁處理完畢及首次排行完成時，各嘗試送出一筆樣本。開機樣本的
`first_paint_ms` 是 FCP，`session_check_ms` 是該次 session 檢查的耗時。
`login_ready_ms` 記錄未登入時登入卡顯示且登入按鈕可操作的時間。
`snapshot_tab_ms` 記錄用快照先畫分頁的時間，`first_tab_ms` 則是資料載完後的分頁完成節點。
除 session 檢查外，各開機節點都從開頁起算。未登入時 `logged_in` 為 false，登入畫面會遮住主畫面。
若登入卡已可操作，使用者在首分頁完成前點登入、離頁，或首屏載入失敗，仍會嘗試送出樣本，
此時 `first_tab_ms` 為空值。排行耗時從進入排行流程起算，包含隊伍／團體資料準備、lazy chunk 載入
及排行各區塊內容更新。

收集端點只將白名單的裝置分類、建置版本、連線類型與耗時寫入 Supabase。每種樣本每小時最多
1,000 筆，成功寫入時會清理超過 90 天的資料。Beacon 送達與瀏覽器提供的效能資料皆可能有缺漏。
需要本機開機表格時，在 Console 設定 `localStorage.setItem("nlc_debug_boot", "1")` 後重新載入。

用唯讀 SQL 查最近 7 天各組的筆數與 p50、p75，將 `<env>` 換成 `staging` 或 `production`。

```sh
node scripts/supabase-env.mjs <env> db query --read-only -f scripts/sql/boot-perf-percentiles.sql
```

結果依事件類型、登入狀態、裝置與 standalone 分組。每個百分位欄位依序列出 p50、p75，
百分位只使用有該項量測的樣本，`samples` 則是該組全部樣本數。

## PostgreSQL 驗證

先套用 `0051_performance_indexes.sql`，再用實際計畫 UUID 執行：

```sql
EXPLAIN (ANALYZE, BUFFERS, VERBOSE)
SELECT user_id, global_plan_id
FROM public.reading_plans
WHERE global_plan_id = '00000000-0000-0000-0000-000000000000'::uuid;

EXPLAIN (ANALYZE, BUFFERS, VERBOSE)
SELECT user_id, round, read_at
FROM public.reading_logs
WHERE plan_id = '00000000-0000-0000-0000-000000000000'::uuid
  AND round = 1
ORDER BY read_at DESC;

EXPLAIN (ANALYZE, BUFFERS, VERBOSE)
SELECT id
FROM public.profiles
WHERE is_active = true
  AND great_region = '請替換為大區名稱';
```

計畫應出現對應的 `idx_reading_plans_global_user`、`idx_reading_logs_plan_round_read_at`、`idx_profiles_active_great_region`，避免大型 `Seq Scan`。

若已啟用 `pg_stat_statements`，可找出最慢且最常執行的查詢：

```sql
SELECT
  calls,
  round(total_exec_time::numeric, 2) AS total_ms,
  round(mean_exec_time::numeric, 2) AS mean_ms,
  rows,
  left(query, 240) AS query
FROM pg_stat_statements
ORDER BY total_exec_time DESC
LIMIT 20;
```

## RLS 與部署區域

正式 NLC 登入走 `nlc-data` 與 service role，因此正式流量的主要權限成本在 Edge Function 的強制範圍查詢，不是 PostgreSQL RLS；本機 Supabase Auth 才會走 RLS。這次已把 Edge 的全表 profile 掃描改為索引化條件查詢。

前端由 Vercel 提供靜態檔案，`/api/auth/*` 與 `/api/perf/boot` 使用 Vercel Node.js Functions。
登入後的一般資料請求由瀏覽器直接呼叫 `nlc-data`。

```text
使用者瀏覽器 → Supabase Edge Function → Supabase PostgreSQL
```

`nlc-data` 的 `Server-Timing` 包含整支 Edge Function 的 `edge`、驗證身分的 `auth`、
強制範圍與範圍查詢的 `scope`，以及依送出順序編號的 `q0`、`q1` 等 Supabase REST 請求。
`q` 記錄等候回應標頭的時間，每支回應最多列 40 筆，查詢可能與 `auth` 或 `scope` 重疊。
`resp` 的描述為回應 JSON 的 UTF-8 位元組數。

上線前請從 Supabase Dashboard 提供資料庫 Region，以及從台灣實際量到的 `Server-Timing` 與上述瀏覽器摘要，才能判斷是否需要搬遷專案或調整 Edge Function 的執行區域。

