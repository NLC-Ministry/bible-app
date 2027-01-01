# 管理後台（#555）

後台重新設計系列（總覽 #546）的前端。和會友 App **不同網域、不同 Vercel 專案、不同 Logto 應用程式**，只呼叫 `admin-api`（#547）。

| | 正式站 | staging |
|---|---|---|
| 網址 | https://bible-speed-reading-admin.vercel.app | https://bible-speed-reading-admin-staging.vercel.app |
| Vercel | 後台專案的 production | 後台專案的 preview，CI 綁固定別名 |
| admin-api | 正式站 Supabase 專案 | staging Supabase 專案 |
| Logto 應用程式 | 正式站的後台 client（#554） | staging 的後台 client（#554） |

為什麼要分開：會友 App 的 localStorage、innerHTML 渲染和管理員共用的話，會友 App 任何一處 XSS 都等於拿到管理員的 token。分開後，會友 App 被攻破也讀不到後台的任何東西，偷到的會友 token 也打不進 `admin-api`（它只收後台應用程式發的 token）。

## 檔案

- `admin/admin.html` → `admin/admin-entry.tsx`：入口。React＋TypeScript，不載入會友 App 的核心鏈（`state.js`、`db.js` 等全域）。
- `admin/src/`：`auth.ts`（登入）、`api.ts`（admin-api 呼叫與快取）、`idle.ts`（閒置登出）、`route.ts`（網址）、`nav.ts`（導覽與能力）、`App.tsx`（外殼）、`download.ts`（把伺服器產生的 CSV 存檔）、`home.ts`（首頁的型別與顯示規則，#569）、`views/`（首頁 `HomeArea.tsx`；回報收件匣 `ReportInbox.tsx`／對話 `ReportThread.tsx`；人：`PeopleArea.tsx`、名單與查詢 `UserDirectory.tsx`、個人頁 `UserDetail.tsx`、管理範圍 `ScopeManager.tsx`；系統：稽核紀錄 `AuditLog.tsx`；測驗區總覽 `QuizArea.tsx`；各區上方的分頁 `AreaTabs.tsx`）、`directory.ts`（名單篩選規則）、`audit.ts`（稽核紀錄的篩選與變更內容顯示）、`tabs.ts`（各區的分頁與各自要的能力，也是左側選單在目前這一區底下列的分頁）、`scopes.ts`（管理範圍規則，和 App 管理分頁相同，`admin/__tests__/scopes.test.ts` 比對）。截圖壓縮與診斷摘要和會友 App 共用 `lib/issue-report/`（純函式，不碰會友 App 的全域；後台不能 import `components/issue-report/`）。
- `admin/admin.css`：全部樣式。色票和 `index.css` 同一套 token，三種主題（`<html data-theme>`），值由 `scripts/admin-console.test.mjs` 比對。
- `admin/src/legacy.ts`、`admin/src/views/LegacyHost.tsx`：照搬的舊管理區塊（見下面「照搬的舊管理區塊」）外殼這一端。
- 和 admin-api 共用的規則只放在沒有 import 的小檔（目前只有 `supabase/functions/admin-api/search-query.ts`）；後台不 import `policy.ts`，否則整個 admin-api 的伺服器程式會被打包進後台（`scripts/admin-console.test.mjs` 擋）。
- `admin-legacy/`：照搬區塊的 iframe 頁（`/legacy`）。`admin-view.html` 是舊管理分頁＋全域計畫管理卡片的畫面（#551 從 `index.html` 搬來）；`legacy-entry.js` 載入舊管理分頁的程式；`globals.js`（全域設定，一定第一個 import）、`legacy-auth.mjs`（取代 `js/auth.js`，token 向外殼要）、`memory-storage.mjs`、`export-guard.mjs`、`bridge.mjs`、`sections.mjs`、`legacy.css`（藏掉 App 外框）。
- `scripts/build-admin.mjs`：建置到 `dist-admin/`：外殼（`index.html`、`admin.<hash>.js`、`admin.<hash>.css`、`favicon.svg`、`robots.txt`）和照搬區塊（`legacy.html`、`legacy.<hash>.js`、`legacy.<hash>.css`、`assets/`）。
- `vercel.admin.json`：後台專案的 Vercel 設定（建置指令、輸出目錄、安全標頭）。CI 部署後台時把它複製成 `vercel.json`。
- `js/admin-console-link.mjs`：會友 App 連到後台的固定網址（回報管理的「在後台查看此使用者」）。

## 規則

- **安全標頭直接強制**（不走觀察模式）：外殼（`/legacy` 以外的路徑）CSP `default-src 'none'`；腳本、樣式只允許自家（腳本另外只放行 Chart.js 固定版本的完整網址，給「報表」區畫圖，#568）；連線只允許兩個 Supabase 專案（admin-api）和 Logto；圖片允許自家、`data:`、Supabase Storage；`frame-src 'self'`（只嵌自己的 `/legacy`）、`frame-ancestors 'none'`、`base-uri 'none'`、`form-action 'self'`、`object-src 'none'`、`X-Frame-Options: DENY`。照搬區塊（`/legacy…`）另一份，見下面。加 `X-Robots-Tag: noindex`，HTML 回 `Cache-Control: no-store`。
- **不寫行內腳本、行內 style、`dangerouslySetInnerHTML`**。React 的 `style={…}` 也不用（測試會擋）；會友輸入的內容一律當文字顯示。
- **token 只放記憶體**，沒有 refresh token（scope 不含 `offline_access`）。過期或重新整理就重新導向 SSO（Logto 已登入時不用再輸入密碼）。sessionStorage 只放 PKCE 這一趟的一次性資料與「剛登出」旗標；localStorage 只放主題偏好；不用 IndexedDB、cookie、Service Worker。
- **閒置 30 分鐘自動登出**，並結束 Logto 的登入狀態（只清記憶體的話，重新整理又會無聲登回來）。登出前 1 分鐘提醒。
- **請求預算**：開後台＝`bootstrap`＋預設頁（首頁，#569）的 1 個 `home_summary`；打開回報收件匣＝1 個 `report_list`（第一頁順便帶各狀態筆數）；打開一張回報只打 1 個 `report_thread`，之後畫面在前景時每 20 秒自動更新（`refresh: true`，不重複記稽核）；診斷資訊展開才打 `report_diagnostics`。收件匣清單放在 App 那一層，從回報打開某人再回來不重抓。打開某人只打 1 個 `user_summary`（除錯檢查、「會友 App 現在應該顯示」、各區筆數）；各區點開才打 `user_section`（筆數 0 的不打），「載入更多」再 1 個，時間軸點開才打 `user_timeline`。記憶體快取 60 秒，同一個人 60 秒內重開不重抓。名單與查詢：打開 1 個 `directory_list`，改條件 1 個，改搜尋字停 300ms 才送、有 `plans.read` 時多 1 個 `team_search`（字沒變不重找），「載入更多」1 個；管理範圍：打開 1 個 `scope_overview`（組織名單用 `bootstrap` 帶的），點某位負責人不再打，儲存 1 個 `scope_set`、成功後就地更新。名單與管理範圍的資料放在 App 那一層，打開某人、切分頁再回來不重抓。稽核紀錄：打開 1 個 `audit_list`（第一頁順便帶總數與「動作」「操作者」選項），改條件 1 個，「載入更多」1 個；點開一筆不再打（清單已帶變更內容），只有內容太大被省略的那筆打 1 個 `audit_event`；`audit_list` 快取 60 秒，切到功能開放設定再回來不重抓（重新整理鈕不用快取）。測試：`admin/__tests__/request-budget.test.tsx`、`home.test.tsx`、`report-inbox.test.tsx`、`accounts.test.tsx`、`audit.test.tsx`。
- **首頁**（#569，`admin/src/views/HomeArea.tsx`、`admin/src/home.ts`、`supabase/functions/admin-api/home.ts`；網址 `#/`、`#/home`；進得了後台就顯示，每一格再看能力）：打開後台就看到今天要處理什麼。**只放數字、不含任何人的名字、不記稽核**，1 個 `home_summary`（60 秒快取）。每一格點了才進那一頁，數法和那一頁相同：
  - 待回覆的回報（＋等最久的等了幾天、有新訊息幾則、等開發幾則）：同收件匣的「待回覆」「有新訊息」「等開發」；點進去先把收件匣切到「待回覆」。
  - 需要關心、還沒滿的隊、本期進度：**只算預設計畫**（`plan_options` 的預設，和計畫區相同），並標出計畫名稱；admin-api 用計畫總覽同一支 `loadReport`＋`buildPlanSummary` 算。點「需要關心」先把名單篩成需要關心、點「還沒滿的隊」先把隊伍清單篩成還沒滿，再換網址。
  - 待審的經文注釋：`passage_commentary.review_status = 'pending'`（另寫審核通過、還沒發布幾則）。
  - 明天的小測驗：預設計畫明天那一格的日曆狀態（直接呼叫 `get_daily_quiz_calendar`，和「內容 → 小測驗」同一套）；小測驗功能關閉、這個計畫沒設定、明天不在計畫期間就不顯示。
  - 最近的設定變更：稽核紀錄最近 30 天成功的設定類動作，最多 5 筆，**只有動作與時間**；是誰改的點進稽核紀錄看。
  - SQL：`admin_api_home_counts`（只給 service_role，SQL 重查系統管理員）。
- **計畫總覽／名單的資料**（#564，要 `plans.read`）：`plan_summary` 只有數字（漏斗、進度與最後打卡兩個條件各格人數、需要關心分原因、單位比較、今天的日程），不記稽核；`plan_roster` 一次載完範圍內每人一列（不帶 email，前端展開、篩選、排序都不再發請求），伺服器記 `view_plan_roster`。每個人的狀態由伺服器執行和 App 同一份規則（`supabase/functions/_shared/progress`），前端不要再算一次。兩個都進 `api.ts` 的快取；回應的 `meta.consistent` 是 false（SQL 另外數的人數和名單對不上）時畫面要警告並 invalidate。
- **「計畫」區**（#565，`admin/src/views/PlanArea.tsx`、`admin/src/plans.ts`，導覽要 `plans.read`）：上面選一次計畫（`plan_options`：隱藏的與總表不列，預設＝進行中→還沒開始→已結束），下面分頁 總覽／名單／團隊／計畫設定／組隊狀況（測驗作答 #581 搬到「報表」區、#619 再搬到「測驗」區的總覽；最後兩個是照搬的，要 `operations.manage`；組隊狀況 #569 從營運區搬來，網址 `#/plans/team-status`，舊網址 `#/operations`、`#/operations/teams` 導過來）。請求預算：打開＝`plan_options`＋`plan_summary`；名單打開才載 `plan_roster`（展開、篩選、排序、搜尋都不再發請求）；團隊分頁上面是總覽的數字（報名者組隊），下面的隊伍清單打開才載 `team_list`（篩選、搜尋不再發請求）。選的計畫、名單與隊伍清單的條件放在 `App` 那一層，切到計畫設定或別區再回來還在。
- **隊伍除錯**（#566，`admin/src/views/TeamPage.tsx`、`admin/src/teams.ts`，要 `plans.read`；修正動作 #571 另要 `teams.write`）：沒有自己的選單，入口是計畫 → 團隊（點一隊）、人區的名單搜尋（同一個字也找隊名或邀請碼，結果寫是哪個計畫）、個人頁的團隊、團隊異動與除錯檢查。網址 `#/plans/teams/<team_id>[?plan=]`。`team_list` 一次拿齊這個計畫每一隊＋伺服器跑的除錯檢查（記 `view_plan_teams`），格子是 隊伍／還沒滿／有異常，篩選 全部／還沒滿／有異常。隊伍頁打開＝1 個 `team_detail`（記 `view_team`）：基本資料（已結束的階段標「不能修改」）、除錯檢查（狀態和人數、人數上限、隊長、成員有報名、同計畫同組別不重複、階段結束後沒有異動；沒過的寫影響和怎麼修）、「會友 App 應該顯示」（隊伍進度、邀請碼、帶隊按鈕與原因）、成員（加入方式從 `call_context` 推）。異動歷程（`team_history`，白話＋工程細節切換；0149 部署前沒有紀錄）與跨階段對應（`team_lineage`，沿 `carried_from_team_id`；被略過的人是**推斷**的，帶隊結果沒有存）點開才載。檢查與「會友 App 應該顯示」都由伺服器執行和 App 同一份規則（`_shared/progress/team-report.mjs`、`team-progress.mjs`、`campaign-stage-kinds.mjs`；App 的舊路徑只是 re-export），前端不要再算。`jwt_claims` 永遠不回。照搬的「組隊狀況」分頁保留（隊伍與成員名單的 CSV 匯出還在那裡）。測試：`scripts/team-debug.test.mjs`、`admin/__tests__/teams.test.tsx`。
- **隊伍修正動作**（#571，`admin/src/views/TeamFixes.tsx`、`TeamPage.tsx`，能力 `teams.write`，只有系統管理員）：隊伍頁的三個按鈕，每個都要再確認一次、原因選填。`team_remove_member`（成員列「移出」；隊長只有在隊上只剩自己時能移出，等於解散這隊——刪隊、回隊伍清單；還有別人時不給移出，不做轉移隊長）、`team_add_member`（成員卡「加人」→ 用 `user_search` 找人 → 以隊員加入；已在同計畫同組別的別隊不丟錯，回 `{ added: false, blocked: "already_in_other_team", other_team }`，畫面寫出那一隊並連過去，不提供「從那隊移過來」；沒報名（報名判定同計畫名單，要 preset key，所以 admin-api 先查隊伍的計畫）、帳號停用、已滿、已在這隊都擋下）、`team_recompute_status`（狀態檢查沒過時出現在那一項）。加人、移出後在同一個交易依人數更新狀態。已結束的階段不給按，SQL 也先擋 `team_stage_ended`（同 0163 條件，不設 `allow_ended_edit`）。檢查與稽核（`team.remove_member`／`team.dissolve`／`team.add_member`／`team.recompute_status`，changes 記人數與狀態前後）都在 SQL 同一個函式（`20261016021345_admin_api_team_fixes.sql`）。異動歷程與加入方式認得這三支函式（「後台加入」「管理員在後台修正」，誰按的看稽核）。測試：`scripts/team-fixes.test.mjs`、`admin/__tests__/teams.test.tsx`。
  - **名單規則只有一份**：篩選（「進度」「最後打卡」兩個條件，同一條件內聯集、條件之間交集，加團隊）、排序（預設落後天數多→少）、從漏斗／需要關心點進來的條件，都在 `_shared/progress/plan-report.mjs`，後台畫面和伺服器匯出（`plan_roster_export`，伺服器重算、不帶 email、記一筆 `export`、記不成就不回檔案）用同一份，所以點進來的人數一定等於總覽的數字（`scripts/plan-area.test.mjs` 對帳）。後台只准 import `_shared/progress` 的這兩個檔（`scripts/admin-console.test.mjs`）。
  - **關心提醒**（`care_remind`，能力 `plans.remind`）：原因與預設內容同 App 的關心對話框；寄件人在 App 顯示「系統管理員」。同一位寄件人對同一人同一計畫一天一則，送出後不能改（`enforce_care_reminder_transition`），今天已送過就回 `care_reminder_already_sent`；稽核 `care_reminder.send` 在 SQL 同一個交易。`plan_key` 由伺服器從計畫推出（和 App 的 `presetKey || globalPlanId` 相同）。
- **「測驗」區**（#619，導覽要 `plans.read` 或 `content.manage` 其中一個，放在計畫後面）：分頁 總覽（新寫，要 `plans.read`）／小測驗／大測驗／雲柱測驗（照搬，要 `content.manage`，#619 從「內容」區搬來；只改 `legacy.ts` 的 area，區塊 id 不變，所以 iframe 通道、admin-api 權限、稽核標籤、匯出稽核都不用動）。網址 `#/quiz[?plan=]`（`#/quiz/overview` 也認得）、`#/quiz/quizzes|exam|lightning-quiz`；舊網址 `#/stats/quiz`、`#/plans/quiz`（帶著計畫）導到總覽，`#/content/quizzes|exam|lightning-quiz` 導到測驗區同一個區塊，會友 App 舊管理網址 `#/admin/lightning-quiz` 也改連 `#/quiz/lightning-quiz`。
  - **總覽**（`admin/src/views/QuizArea.tsx`，原本報表區的「測驗作答」，#581；更早在計畫區）：上面是這一區的地圖——三種測驗各有哪些頁（舊畫面自己的分頁，名稱在 `legacy.ts` 各區塊的 `pages`，舊畫面改分頁時要一起改），點名稱進那一種測驗，沒有 `content.manage` 不顯示；下面是這一期的作答數字。數字照計畫算，所以要選計畫，和報表區的「報名註冊」共用同一個選的計畫（`StatsUiState.planId`）。打開＝`plan_options`＋`plan_quiz`（只有數字、不記稽核），換計畫 1 個 `plan_quiz`；地圖不發請求。這期沒設定的測驗不顯示；功能開放設定關閉時只留一行小字；載入失敗一定顯示錯誤。每張卡底下連到那一種測驗（要 `content.manage`）。雲柱不屬於任何計畫，這裡只算計畫期間出的題、這期報名者的作答；「雲柱測驗 → 統計」算的是所有人。
  - 長條圖用 SVG 屬性畫（CSP 不允許行內 style）。
- **「報表」區**（#568，`admin/src/views/StatsArea.tsx`、`admin/src/stats.ts`，導覽要 `stats.read`；網址 `#/stats`、`#/stats/registrations[?plan=]`，舊網址 `#/operations/reading-activity`、`#/operations/registrations` 直接打開對應分頁；#581 搬來的「測驗作答」#619 起是「測驗」區的總覽）：
  - **讀經使用率**：每天讀經人數（DAU／WAU／MAU、黏著度）、每日趨勢（每天幾人、幾章）、一週讀經天數（L7）、讀經時段（星期 × 小時）。上面寫清楚「有讀＝當天打卡任何一章，不限計畫書卷」（和計畫區的「近 7 天有讀」不同）。數字由舊頁同三支 SQL 函式算（`admin_api_reading_usage` 包起來，加每天章數），**伺服器整理成每天一列**，原始打卡不送到瀏覽器；整理規則（`supabase/functions/admin-api/stats.ts`）和舊頁 `js/modules/admin-reading-activity.mjs` 相同（`scripts/admin-api-stats.test.mjs` 比對）。區間最長 180 天。
  - **報名註冊**：大區／牧區的報名、註冊、3 人隊／6 人隊人數（`get_admin_registration_statistics`，順序照 DB `sort_order`），牧區列帶牧區長。匯出 CSV（欄位同舊頁）與「更新到 Google 試算表」都要另外有 `export`，都由伺服器讀數字、產生、記稽核（`export`／`sync_registration_stats_sheet`）；前端只送計畫 id。
  - **請求預算**：讀經使用率打開＝1 個 `reading_usage`，切換星期／數值、展開表格都不發請求，換區間 1 個（60 秒快取）；報名註冊打開＝1 個 `registration_stats`（順便帶計畫選單、沒選就用預設計畫），換計畫 1 個，匯出、更新試算表各 1 個。區間與選的計畫放在 `App` 那一層。
  - **Chart.js 只在這一區載入**（`admin/src/chart.ts`，第一次要畫才插入 `<script>`）；網址和 `js/modules/chart-loader.mjs` 同一個，外殼與 `/legacy` 的 CSP 只放行這個完整網址（`scripts/admin-console.test.mjs` 比對四處、並擋其他檔案 import `chart.ts`）。載不到就顯示一句說明，表格仍有同樣數字。顏色讀主題 token，換主題會重畫。測試：`admin/__tests__/stats.test.tsx`。
- **回報的狀態**（#683，標籤與結案原因在 `lib/issue-report/report-status.ts`）：待回覆（`pending`）輪到管理者、等會友（`waiting_member`）輪到會友、等開發（`processing`）等修復；已結案（`resolved`／`ignored`，`close_reason` 記原因，#683 之前結案的沒有原因）。
  - 公開回覆讓待回覆自動變等會友（有截圖的要上傳完才算）；會友留言讓等會友、已結案自動回到待回覆，已結案被重開時記 `reopened_at`；內部備註不影響狀態。都在 `_issue_touch_report_on_message` 觸發器。
  - **結案只能走 `report_close`**（App 泡泡走 `issue_admin_close`）：一定要選原因，並傳一則訊息給會友。例外是會友回覆已結案的回報而重開的（`reopened_at` 有值，#733）：會友已經收過結案訊息，可以不留言，不留言就不新增訊息。能不能空白由 `_issue_close_report` 判斷，admin-api 不擋。`report_set_status` 只接受三種未結案狀態，傳已結案的狀態回 `close_requires_reason`；已結案的回報改成其他狀態就是重新打開。
  - 會友在已結案的回報看到「解決了，謝謝／還有問題」兩個按鈕（#734）。「解決了」走 `issue_thread_thank`，只記 `member_thanked_at`：不新增訊息、不重開、不算未讀，兩邊的對話裡顯示成一行小字；「還有問題」才打開輸入框，送出後照上面的規則重開。
  - 自動結案只處理等會友超過 14 天（`close_reason = 'no_response'`）；等開發不會自動結案。
  - 收件匣的待回覆、等開發從等最久的排起，其他由新到舊。
- **會改資料的動作要 `support.write`**（回覆、內部備註、改狀態、結案、刪截圖、刪回報），沒有這個能力的帳號看不到輸入框和按鈕；伺服器端在同一個交易內寫稽核。刪回報要再確認一次，可填原因（記進稽核）。
- **「人」區**（#567，原本的「客服 → 查詢使用者」與「帳號與權限」合一；網址 `#/people`、`#/people/user/<id>[?reason=]`、`#/people/scopes[/<id>]`，舊網址 `#/support/users`、`#/support/user/<id>[/<舊分頁>]`、`#/accounts…` 導到新頁，會友 App 舊版的連結仍然有效）：看名單、管理範圍要 `accounts.read`，個人頁要 `support.read`，改管理範圍要 `accounts.write`（沒有的話勾選框停用、沒有儲存鈕）。名單在伺服器端篩選、分頁（一次 50 人、email 遮罩；搜尋也找其他登入方式的 email），用「排序鍵＋id」游標往下接（`directory_list` 的 `cursor`＝上一頁最後一人的 `sort_key`），資料變動中翻頁也不跳過或重複；不像 App 一次把全部的人和完整 email 載進瀏覽器。名單是查人用的，**不篩計畫、也沒有計畫欄**（#694）：篩選只有牧養歸屬與「未填會員資料」，欄位是姓名／牧養歸屬／角色・管理範圍／會員中心同步，匯出也沒有組隊欄；某人參加哪些計畫看個人頁，某計畫的參加者、組隊狀況看「計畫 → 名單」。admin-api 對 `directory_list`／`directory_export` 固定送「不限計畫」（舊版後台送來的計畫條件忽略），SQL 的參數簽名沒改，所以 migration 和 admin-api 誰先部署都不會壞。**角色由會員中心同步，後台不改角色**；只改大區長／區長／小組長的管理範圍（`set_profile_managed_scopes`，名稱要在組織名單裡），可填修改原因，稽核記前後差異。
- **後台唯讀名單**（#742，`admin/src/views/ViewerManager.tsx`，網址 `#/people/viewers`，人區第三個分頁，要 `viewers.manage`＝只有系統管理員）：系統管理員指定可以進後台「只看不改」的人。角色由會員中心同步、後台不改角色，所以用另一份名單（`admin_console_viewers`），不新增角色；名單上的人照原本的角色，另外拿到 `VIEWER_CAPABILITIES`（`policy.ts`：`console.access`、`plans.read`、`stats.read`、`accounts.read`、`support.read`、`support.pii`）——看得到全教會的首頁、計畫（總覽／名單／團隊）、測驗總覽、報表、人（名單、管理範圍、個人頁）、回報收件匣；不能改任何資料、不能匯出、看不到系統區（稽核紀錄、功能開放設定），照搬的舊區塊都要 `*.manage` 所以也看不到——**例外是測驗區的雲柱、大測驗結果（#743）**：名單另外有 `quiz.results.read`，`legacy.ts` 的 `resultsCapability` 讓這兩區的分頁出現，外殼（`legacyResultsOnly`）開 iframe 時帶 `readOnly`，舊畫面（`js/modules/admin-results-readonly.mjs` 的旗標，`admin.js`、`exam.js` 讀它）只剩雲柱「題目」「統計」「得獎與兌換」與大測驗每張試卷的統計（試卷清單走新的 `exam_list_result_papers`，不含題目），不畫任何寫入按鈕（排除、公布、撤下、兌換、改期限、店家帳號）與匯出，iframe 的下載攔截也直接擋。雲柱「題目」（#747）看得到全部題目（含草稿、未開始、正解與詳解——名單上的人多半是出題者），題目面板只留「試作」，沒有排程、編輯、更正、複製、刪除，也沒有新增／匯入、排程日曆、規則設定。因為能先看到答案，系統管理員在「得獎與兌換」看到的候選人多一個 `isViewer`（只有管理員呼叫時才會是 true），還沒公布過的題目預設把名單上的人勾成排除、標「唯讀名單（自動排除）」，管理員仍可按「取消排除」；伺服器不強制，公布時以送出的 `p_excluded` 為準。小測驗不給。伺服器端：雲柱六支讀取函式（#747 再加題目清單 `admin_list_lightning_quiz_questions`）與 `exam_get_stats` 改用 `_quiz_results_reader`（系統管理員或啟用中的名單成員；統計當牧者看全教會），寫入的照舊只認系統管理員；匯出要 `export`＋`content.manage`、附圖上傳要 `content.manage`，名單都沒有。會友 App 個人頁也顯示「開啟管理後台」（#753，`get_my_console_viewer_status`，條件同 `admin_api_assert_console_reader` 的名單分支）。`admin_api_actor` 回 `console_viewer`，`capabilitiesForActor` 先看角色、角色沒有才看名單；bootstrap 多回 `read_only`，頁首標「唯讀」。SQL 是第二道：讀的 `admin_api_*` 函式用 `admin_api_assert_console_reader`（系統管理員或啟用中的名單成員），**裡面呼叫的函式也要放行名單**（#756：首頁、報表曾因裡面的小測驗日曆、讀經活動、報名統計只認系統管理員而出錯；讀經活動三支與報名統計改用 `_quiz_results_reader`，首頁的小測驗那一格只算給系統管理員。`scripts/db-behavior.test.mjs` 會用唯讀身分實際呼叫每一支用這個檢查的函式，新增的要加進清單），**會改資料的照舊用 `admin_api_assert_admin`**（新增會改資料的函式也要用這支）；唯讀的人打開回報不標「管理員已讀」。加入／移除走 `viewer_set`（找人用 `user_search`、要再確認、原因選填，回整份名單就地更新），SQL 同一個交易寫 `console_viewer.add／remove` 稽核；停用的帳號、系統管理員不能加入。請求預算：打開 1 個 `viewer_list`（不快取、看不記稽核）。測試：`admin/__tests__/viewers.test.tsx`、`scripts/admin-api.test.mjs`、`scripts/db-behavior.test.mjs`。
- **匯出一律由伺服器產生**（`report_export` 需要 `support.read`＋`export`；含完整 email 的 `directory_export` 需要 `accounts.read`＋`export`＋`support.pii`；`org_export` 需要 `accounts.read`＋`export`；`audit_export` 需要 `audit.read`＋`export`、最多 5000 筆；都記 `export` 稽核，欄位和 App 的匯出相同）；前端只存檔，不自己組 CSV。照搬區塊的匯出是例外（舊程式在瀏覽器組檔），但下載前一定先成功呼叫 `legacy_export_audit` 記稽核，記不到就不下載（見下面）。
- **截圖**：回覆可附 1 張（瀏覽器先壓到約 300 KB，伺服器上限 500 KB，PNG／JPEG／WebP）。顯示用 5 分鐘有效的簽名網址，存檔路徑不送到前端。
- **個人頁**（#567，`admin/src/views/UserDetail.tsx`、`supabase/functions/admin-api/people.ts`；第一階段只讀，刪除沒有歸屬的打卡等修正之後個別評估）：照「需要時才調閱」——打開只拿除錯檢查＋各區筆數（記 `view_user`）；各區摺疊、右邊先顯示筆數，點開才調閱（第一頁記 `view_user_section`，`detail.section` 是哪一區，時間軸是 `timeline`）。
  - **除錯檢查**只列真的發生過的事故：重複報名、沒有歸屬計畫的打卡（章數會多算）、App 累積章數和計畫書卷內章數不一致、登入身分（同一個會員中心 id 或同 email 對到別的帳號）、同計畫同組別在兩隊、寬限期截止後還有寫入、App 版本。事實由 SQL 查（`admin_api_user_summary` 的 `facts`），判斷與文字在 `people.ts`（`buildPersonReport`），前端只顯示。
  - **App 版本**只能從這個人最近一次回報的診斷資訊（`build_id`）知道，和 admin-api 讀會友 App 的 `/version.json` 比（預設讀 staging 網址；正式站的 admin-api 要設 `ADMIN_API_MEMBER_APP_URL` 指到 `bible.newlife.org.tw`）；讀不到就是「無法判斷」，不影響其他檢查。
  - **會友 App 現在應該顯示**：伺服器對這一個人跑 `plan_progress_people`（`ARRAY[這個人]`），再用和計畫名單同一份規則（`_shared/progress/plan-report.mjs`）算出「第 N 遍・%・落後 N 天」，拿來和會友的截圖對照；前端不要再算。
  - **不列徽章、不分手動／自動打卡**（維護者 2026-10-14）：徽章只存在會友手機的 App 裡，看讀經紀錄就知道；打卡來源不影響任何計算，除錯也用不到（讀了沒記錄＝沒有那筆可看、打卡不見＝取消勾選刪掉了），所以 `reading_logs` 不加來源欄位。
  - **經文筆記只給筆數與最後更新時間，不給內容**（屬於個人靈修）。
  - 查看理由：從回報、名單、隊伍頁打開時帶在網址上；頁面上可以改，之後點開的區塊、顯示個資都用改過的理由。
- **個資預設遮罩**：按「顯示」才呼叫 `reveal_pii`（伺服器記稽核，需要 `support.pii` 能力）。可以附上查看理由，會記進 `view_user`／`view_user_section`／`reveal_pii` 稽核。
- **導覽依能力**：`bootstrap` 回的能力清單決定左側顯示哪幾區（`admin/src/nav.ts`）；伺服器端 `admin-api` 仍會再擋一次。照「要做什麼事」排（#569）：首頁（進得了後台就有）、計畫（#565，要 `plans.read`；「計畫設定」「組隊狀況」分頁另外要 `operations.manage`）、測驗（#619，總覽要 `plans.read`、三種測驗要 `content.manage`，有其中一個就顯示；雲柱、大測驗另外接受 `quiz.results.read`，只看結果，#743）、報表（#568，要 `stats.read`）、人（#567，名單與查詢、管理範圍要 `accounts.read`，個人頁要 `support.read`，有其中一個就顯示；唯讀名單分頁要 `viewers.manage`，#742）、回報收件匣（要 `support.read`）、內容（照搬的公告、經文注釋，要 `content.manage`）、系統（稽核紀錄要 `audit.read`、照搬的功能開放設定要 `settings.manage`，有其中一個就顯示這一區，分頁各自再看能力）。「營運」區 #569 拿掉。#550 之後五區都已搬好，App 管理分頁的功能後台都有（App 的管理分頁由 #551 拿掉）。**目前這一區的分頁列在側欄那一項底下**（#619，`App.tsx`；分頁和上方分頁列同一份 `tabs.ts`，人區也是，`currentTabId` 決定標哪一頁），其他區只顯示區名；規則：側欄＝區＋分頁兩層，頁面裡的分頁只放第三層。上方分頁列保留（窄螢幕側欄收起時靠它）。
- **稽核紀錄**（`#/system`）：看 `audit.admin_events`（#549）。條件：期間（24 小時／7／30／90 天／1 年）、動作、操作者、結果、來源（後台／舊管理畫面＝App 管理分頁與照搬區塊經 nlc-data 補記，前端用 `legacy` 代稱）、對象；操作者與對象放在網址（`#/system/audit?actor=…&target=…`），使用者頁有連結過來。動作的中文名稱由 admin-api 補上（`supabase/functions/admin-api/audit.ts`，新增會寫稽核的動作要一起加，`scripts/admin-api-audit.test.mjs` 會擋）。**看清單不記稽核**（只有系統管理員有 `audit.read`；每次換條件都記的話清單會被自己的查看洗掉），匯出要記。
- **新增 admin-api action**：先照 `supabase/functions/admin-api/policy.ts` 的規則加進 `ADMIN_ACTIONS`，前端再加進 `admin/src/api.ts` 的 `AdminAction`，並決定要不要快取（顯示個資、會改資料的不要）。
- **會友 App 的網域不提供後台**、後台網域也不提供會友 App：`dist/` 不會有後台檔案，`dist-admin/` 只有後台（`scripts/bundle.test.mjs`、`scripts/admin-console.test.mjs`）。照搬區塊雖然用了 App 管理分頁的程式，但只有管理畫面，沒有會友 App 的閱讀器、登入流程與 Service Worker。

## 照搬的舊管理區塊（#550）

維護者決定（2026-10-12）：重寫的只有使用者名單、權限管理、回報收件匣與所有「伺服器產生」的匯出；其他管理區塊**照搬、程式不動**：「營運」區（組隊狀況，#569 起是「計畫」區最後一個分頁、營運區拿掉；讀經使用率、報名註冊統計 #568 起改成「報表」區、已移除；計畫管理 #565 起是「計畫」區的「計畫設定」分頁，加入計畫狀況、組員總覽、計畫統計由計畫區的總覽與名單取代、已移除，舊網址導到新頁）、「內容」區（公告、經文注釋；小測驗、大測驗、雲柱測驗 #619 起在「測驗」區）、「系統」區的功能開放設定。四區共用同一個 iframe，換區只是叫它打開另一個區塊；系統區上方分頁同時有新寫的稽核紀錄與照搬的功能開放設定（`tabs.ts`）。

- **畫面**：建置時取 `index.html`，把 `<!-- admin-view:start -->`～`<!-- admin-view:end -->` 那段（App 的牧養分頁，#551、#765）換成 `admin-legacy/admin-view.html`（舊管理分頁＋計畫管理卡片），再抽出 `<body>`（拿掉 `<script>` 與行內事件處理器，DOM id 原樣保留）。組合在 `scripts/lib/legacy-markup.mjs`（兩個標記不是各一個就建置失敗）；舊管理區塊的測試用它的 `readLegacyIndexHtml()` 讀同一份畫面。`index.html` 其他地方仍有舊程式要用的元素（計畫分頁裡的共用統計容器 `#plan-org-stats-subview`、直接放在 body 底下的雲柱測驗面板，#420），跟著 App 一起抽出來。
- **程式**：iframe 載入 `js/modules/admin.js`、`plan.js`、`campaign-rule-editor.js` 等舊程式，打開哪一區交給 `openAdminSectionRoute()`。會友 App 從 #551 起不再載入這些（`scripts/bundle.test.mjs` 檢查 `dist/` 沒有這幾個 chunk）。
- **計畫管理**：原本是讀經計畫分頁側欄的「全域計畫管理」卡片（`#admin-plan-card`，程式在 `js/modules/plan-admin.js`，含大區延後梯次與教會活動規則編輯器），#551 起只在 `admin-view.html`。iframe 開機時建一個同格式的區塊面板 `admin-section-plans`，把卡片搬進去（`admin-legacy/sections.mjs` 的 `LEGACY_HOSTED_CARDS`）；打開時只給系統管理員、這時才載入 `plan-admin.js`。直接從計畫管理開機時，舊程式「還原上次選的功能」改記公告，免得退回第一個區塊（使用者基本資料）去載整份名單。
- **iframe 和外殼是同網域**（`/legacy`），只有外殼能嵌（`frame-ancestors 'self'`、`X-Frame-Options: SAMEORIGIN`；直接打開 `/legacy` 只會看到「請從管理後台開啟」）。兩邊只靠 `MessageChannel` 溝通（`admin/src/legacy.ts` ↔ `admin-legacy/bridge.mjs`）：iframe 要 token、匯出前記稽核、回報目前這一區開不開得了、操作中（外殼延後閒置登出）；外殼送換區、主題與計畫。
- **CSP（`/legacy…`）**：腳本只允許自家與 Chart.js 固定版本的完整網址（`https://cdn.jsdelivr.net/npm/chart.js@4.5.1`，和 `js/modules/chart-loader.mjs` 同一個）；**不允許行內腳本與行內事件處理器**（App 管理區塊的按鈕都用 `addEventListener`，`index.html` 裡殘留的 `onclick=` 建置時拿掉）；樣式允許 `'unsafe-inline'`（舊畫面大量使用 style 屬性，照搬不改）；連線只允許自家與兩個 Supabase 專案；`form-action 'none'`。改 Chart.js 版本要一起改 `vercel.admin.json`（兩份 CSP）、`scripts/build-admin.mjs` 與 `admin/src/chart.ts` 的 `CHART_JS_URL`（建置與測試會檢查）。
- **登入**：iframe 不登入、token 只在記憶體。它用的 `window.auth` 是 `admin-legacy/legacy-auth.mjs`，要用時向外殼要後台的 access token（與 id token；nlc-session 以驗過的 access token 確認身分，id token 只在 sub 相同時拿來補 email／姓名，同會友 App，#646）；外殼的登入過期就由外殼重新導向 SSO。資料照舊走 `nlc-session`／`nlc-data`／`exam-write`（三支函式的 CORS 白名單已加後台兩個網域），所以後台的 Logto scope 要有 `member:read.basic`（nlc-session 照舊同步會員中心資料），權限檢查與 #549 的稽核都在 nlc-data。注意：若之後在 Supabase 設了 `NLC_LOGTO_CLIENT_ID`，只有會友 App 發的 id token 會通過驗證，後台登入仍然成功（身分看 access token），只是拿不到 id token 裡的 email／姓名；`NLC_LOGTO_AUDIENCE` 要同時符合會友 App 與後台的 access token（nlc-data 本來就這樣要求）。
- **不落地**：iframe 的 `localStorage`／`sessionStorage` 換成記憶體版、拿掉 IndexedDB，關掉分頁就沒了；不註冊 Service Worker。
- **匯出**：舊程式的下載（`<a download>` + Blob）全部被 `export-guard.mjs` 攔下，交給外殼 → `admin-api` 的 `legacy_export_audit`（需要 `export`＋該區的能力，記一筆 `export` 稽核：區塊、檔名、格式、筆數、大小）→ 成功才存檔；失敗就不下載並提示原因。認不得內容的下載一律不放行。
- **計畫由外框決定（#620）**：計畫、測驗、報表三區只有一個「目前選的計畫」（`App.tsx` 的 `planUi.planId`，計畫區、測驗總覽、報表的報名註冊、照搬區塊共用）。照搬的小測驗、組隊狀況上方是外框的計畫選單（`LegacyHost.tsx`，用 `plan_options`，要 `plans.read`）；雲柱、大測驗的選單停用並寫「雲柱不分計畫」「大測驗在每張試卷的設定裡選計畫」，計畫設定（所有計畫）沒有選單。計畫經 bridge 傳：握手的 init 帶 `plan`（`{ type: "adm-legacy-init", section, theme, plan }`），之後外框換計畫送 `{ type: "plan", plan }`；`plan` 是 `global_plans.id`，`null`＝外框沒有計畫可給（沒有 `plans.read`）。iframe 收到後交給 `admin.js` 的 `setHostManagementPlan()`：在自己的計畫清單（`getManagementPlans()`）找到同一個計畫就切過去、藏掉自己的「計畫篩選」；`null` 或清單裡沒有就照舊顯示計畫篩選讓人自己選。組隊狀況的組織篩選與「更新」鈕留在 iframe。這是「照搬、程式不動」的例外（維護者 2026-10-27，同一張也把雲柱改成 排程｜題目｜統計｜得獎與兌換｜規則設定、公布前三名從每週統計搬進得獎與兌換、⚙ 排程規則改成規則設定分頁，小測驗「日曆」改名「排程」）。
- **雲柱測驗題目附圖（#585）**：舊畫面的題目表單有「加入／更換／移除圖片」。選好的圖先在瀏覽器縮成 webp（寬度上限 2000px、700 KB 以內，`js/modules/quiz-image-upload.mjs`），經 bridge 的 `quiz_image_upload` 交給外殼 → `admin-api` 的 `lightning_quiz_image_upload`（需要 `content.manage`；伺服器再擋格式、大小與檔頭，檔名用隨機 UUID，上傳到公開 bucket `quiz-images` 後記一筆 `lightning_quiz.image_upload` 稽核，記不到就把檔案刪掉）。前端拿回檔名，自己組公開網址存進 `payload.image.src`；會友端 `quiz-image.mjs` 只接受 `assets/…` 與本站 Supabase 的 `quiz-images` 網址。題目本身照舊經 nlc-data 存檔。單選／多選的每個選項也能加圖（#709）：同一條上傳路徑，寬度上限改 1000px，網址存進和 `options` 一樣長的 `payload.optionImages`（沒圖的格子是 `null`）；`options` 仍是必填文字，作答時有圖的選項只顯示圖，檢討、統計、正解文字用文字。
- **克勞斯店家帳號（#679）**：雲柱測驗 →「得獎與兌換」→「店家帳號」子分頁（#819）（`js/modules/admin-voucher-merchants.mjs`）。搜尋登入過、啟用中的帳號（姓名或 Email，遮罩顯示）後加入或移除，移除立刻生效。走 nlc-data 的 `admin_list_voucher_merchants`／`admin_search_voucher_merchant_candidates`／`admin_set_voucher_merchant`，只給 role = admin，異動在 SQL 同一個交易寫 `voucher_merchant.add／remove` 稽核。請求預算：第一次進到這個分頁 1 個，搜尋停 300ms 才送。店家只在會友 App 個人頁查看，不進後台，也沒有匯出（要 CSV 由管理員從「兌換券明細」匯出）。
- **能力**：區塊 → 能力的對照有三份：`admin-legacy/sections.mjs`（iframe）、`admin/src/legacy.ts`（外殼，含分頁名稱）、`policy.ts` 的 `LEGACY_EXPORT_SECTIONS`（admin-api），`scripts/admin-legacy.test.mjs` 檢查三邊與 App 的 `ADMIN_SECTIONS` 一致（計畫管理例外，檢查的是 `#admin-plan-card`）；稽核紀錄裡的區塊名稱在 `supabase/functions/admin-api/audit.ts` 的 `AUDIT_LEGACY_SECTION_LABEL`（`scripts/admin-api-audit.test.mjs` 比對；移除的區塊名稱留在 `RETIRED_LEGACY_SECTIONS`，舊的匯出紀錄才看得懂）。`operations.manage`、`content.manage`、`settings.manage` 都只有系統管理員有：App 管理分頁的加入計畫狀況、組員總覽、組隊狀況、計畫統計、小測驗、大測驗也開給牧者與各層小組長（看自己管理範圍的資料），但組長不進後台（維護者 2026-10-11 定案），他們的部分留在 App 的管理分頁，#551 重做成總覽／名單／團隊／測驗四個分頁（`js/modules/pastoral.js`），#570 改讀 nlc-data 組長版的 `plan_summary`／`plan_roster`，名單規則和後台同一份、App 不匯出。App 的舊網址 `#/admin/<系統管理區塊>` 會把系統管理員導到後台對應的頁面（`js/admin-console-link.mjs` 的 `ADMIN_CONSOLE_SECTION_ROUTES`，`scripts/admin-console-link.test.mjs` 檢查每個目標都是後台真的有的頁面）；個人頁的「開啟管理後台」給系統管理員與唯讀名單上的人（#753：`js/modules/admin-console-entry.mjs`，名單經 nlc-data 的 `get_my_console_viewer_status` 查，只查得到自己，暫存 5 分鐘）。
- **只載入一次**：iframe 第一次進到照搬的區才建立，切到別區只是藏起來，回來不用再開機一次（舊程式開機要先載一輪資料）。iframe 固定高度、裡面自己捲（舊畫面的彈窗是 `position: fixed`）。
- **小測驗／大測驗**要功能開關打開才看得到（同 App）；沒開時外殼顯示說明。其他區塊開不了只會是會友 App 的角色看不到（外殼的說明見 `legacy.ts` 的 `unavailableHint()`）。
- **批改連結指向會友 App（#810）**：批改頁（`grade.html`）只在會友 App，所以「簡答指派」的連結用 `js/admin-console-link.mjs` 的 `examGradingUrl()`，不能用 `location.origin`。後台網域的 `/grade` 由 `vercel.admin.json` 的 `redirects` 依網域轉到同環境的會友 App（307，query 照帶）。照搬的畫面若要連到會友 App 的其他頁，也要走這個網址對照。

## 設定（一次性，維護者操作）

### 1. Logto 應用程式（#554）

正式站、staging 各一個 SPA 應用程式：

- Redirect URI 與登出後導向都填網站根目錄：`https://bible-speed-reading-admin.vercel.app/`、`https://bible-speed-reading-admin-staging.vercel.app/`（staging 另加本機 `http://localhost:4174/`）。
- Scopes：`openid profile email member:read.basic`（`member:read.basic` 給照搬區塊經 nlc-session 同步會員中心資料），**不要** `offline_access`。resource 和會友 App 相同（`https://platform.newlife.org.tw`）。
- access token 要有標示應用程式的宣告（預設看 `client_id`，不同名稱就設 `ADMIN_API_CLIENT_CLAIM`）。

### 2. Vercel 後台專案

在同一個 Vercel team 新增專案 `bible-speed-reading-admin`（不要連 Git；部署由 CI 做）。Framework 選 Other，其他設定由 `vercel.admin.json` 決定。Deployment Protection 比照會友 App 的專案，staging 別名才打得開。

環境變數（**一般變數，不要勾 Sensitive**——Sensitive 的值 `vercel pull` 拿不到，建置會失敗）：

| 變數 | Production | Preview |
|---|---|---|
| `ADMIN_LOGTO_CLIENT_ID` | 正式站後台 client id | staging 後台 client id |
| `ADMIN_API_URL` | `https://<正式站 ref>.supabase.co/functions/v1/admin-api` | `https://<staging ref>.supabase.co/functions/v1/admin-api` |
| `SUPABASE_ANON_KEY` | 正式站的 anon key（和會友 App 的 Production 同一個值） | staging 的 anon key（和會友 App 的 Preview 同一個值） |

`SUPABASE_ANON_KEY` 是照搬區塊呼叫 nlc-session／nlc-data 用的（本來就是公開值）；沒設建置會失敗。

選填：`ADMIN_LOGTO_ISSUER`（預設 `https://sso.newlife.org.tw/oidc`）、`ADMIN_LOGTO_RESOURCE`（預設 `https://platform.newlife.org.tw`）、`ADMIN_LOGTO_SCOPES`（預設 `openid profile email member:read.basic`）、`ADMIN_ENVIRONMENT`（預設看 `ADMIN_API_URL` 是哪個 Supabase 專案）、`SUPABASE_URL`（預設從 `ADMIN_API_URL` 推；兩個不同專案建置會失敗）、`NLC_MEMBER_HUB_URL`（預設 `https://member.newlife.org.tw`）。

### 3. GitHub secret 與 variables

**Variables（#609）**：`SUPABASE_PRODUCTION_REF`、`SUPABASE_STAGING_REF`（兩個 Supabase 專案的 project ref，20 碼；repo 是公開的所以不寫進程式）。CI 部署後台時用它們把 `vercel.admin.json` 的 CSP 占位符換成真的網址（`scripts/render-admin-vercel-config.mjs`）。沒設就跳過後台部署並在 CI 摘要與註解提醒，不會讓整個 CI 失敗。

**Secrets**：

`VERCEL_ADMIN_PROJECT_ID`：後台專案的 Project ID（Vercel 專案 Settings → General）。沒設之前，CI 的「Deploy admin console」步驟會跳過、不會失敗。`VERCEL_ORG_ID`、`VERCEL_TOKEN` 和會友 App 共用。

### 4. Supabase（admin-api）

```bash
node scripts/supabase-env.mjs staging secrets set ADMIN_API_ALLOWED_CLIENT_IDS=<staging 後台 client id>
node scripts/supabase-env.mjs staging secrets set ADMIN_API_ALLOW_LOCALHOST=true
node scripts/supabase-env.mjs production secrets set ADMIN_API_ALLOWED_CLIENT_IDS=<正式站後台 client id>
```

`ADMIN_API_MEMBER_APP_URL` 指定個人頁「App 是最新版」要讀哪個會友 App 的 `/version.json`。**沒設就是 staging 網址，所以正式站一定要設**成 `https://bible.newlife.org.tw`（#609 起不再從 Supabase 專案判斷）：

```bash
node scripts/supabase-env.mjs production secrets set ADMIN_API_MEMBER_APP_URL=https://bible.newlife.org.tw
```

細節見 `supabase/functions/README.md` 的 admin-api 一節。

## 本機預覽

```bash
ADMIN_LOGTO_CLIENT_ID=<staging 後台 client id> npm run build:admin
npx serve dist-admin -l 4174
```

`.claude/launch.json` 也有同樣的 `bible-study-admin`。`ADMIN_API_URL` 沒設時用 `.env` 的 `SUPABASE_URL`，`SUPABASE_ANON_KEY` 也從 `.env` 讀。要真的登入，staging 的後台 client 要有 `http://localhost:4174/` 這個 Redirect URI，staging 的 admin-api 要設 `ADMIN_API_ALLOW_LOCALHOST=true`。本機預覽不套用 `vercel.admin.json` 的標頭，CSP 要在 staging 網址上確認（`curl -I https://bible-speed-reading-admin-staging.vercel.app/`）。
