// 雲柱測驗每週匯出到 Google 試算表（#729）。由 pg_cron 每週五 21:00（台北）呼叫
// （invoke_lightning_quiz_sheet_export，migration 20261129024946）。verify_jwt = false —— 用共享密鑰 header 守門。
//
//   POST { }                          → 匯出台北時間今天所在的那一週
//   POST { "weekStart": "YYYY-MM-DD" } → 匯出指定的那一週（補跑用）
//
// 一天一張工作表＋週彙總一張（sheet-layout.mjs），一次交給綁在試算表裡的 Apps Script（apps-script.gs.txt）；
// 重跑會整張覆蓋，不會重複。
//
// 需要的 secrets：
//   SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY（平台內建）
//   LIGHTNING_QUIZ_SHEET_EXPORT_SECRET（自訂；和 Vault 的 lightning_quiz_sheet_export_cron_secret 同值，放在 x-cron-secret）
//   LIGHTNING_QUIZ_SHEET_WEBHOOK_URL、LIGHTNING_QUIZ_SHEET_WEBHOOK_SECRET（Apps Script Web App；沒設就不匯出）

import { createClient } from "https://esm.sh/@supabase/supabase-js@2";
import { buildWeekSheets } from "./sheet-layout.mjs";

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

function jsonResponse(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" }
  });
}

Deno.serve(async (req: Request) => {
  if (req.method !== "POST") return jsonResponse({ error: "method_not_allowed" }, 405);

  const secret = Deno.env.get("LIGHTNING_QUIZ_SHEET_EXPORT_SECRET");
  const supabaseUrl = Deno.env.get("SUPABASE_URL");
  const serviceRoleKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY");
  if (!secret || !supabaseUrl || !serviceRoleKey) {
    return jsonResponse({ error: "server_not_configured" }, 500);
  }
  if (req.headers.get("x-cron-secret") !== secret) {
    return jsonResponse({ error: "unauthorized" }, 401);
  }

  // staging 沒接試算表時到這裡就停，不會去讀資料
  const hookUrl = Deno.env.get("LIGHTNING_QUIZ_SHEET_WEBHOOK_URL");
  const hookSecret = Deno.env.get("LIGHTNING_QUIZ_SHEET_WEBHOOK_SECRET");
  if (!hookUrl || !hookSecret) return jsonResponse({ ok: true, export: "not_configured" });

  let body: any = {};
  try { body = await req.json(); } catch { body = {}; }
  const weekStart = typeof body?.weekStart === "string" && DATE_RE.test(body.weekStart) ? body.weekStart : null;
  if (body?.weekStart != null && !weekStart) return jsonResponse({ error: "invalid_week_start" }, 400);

  const supabase = createClient(supabaseUrl, serviceRoleKey, {
    auth: { persistSession: false, autoRefreshToken: false }
  });
  const { data, error } = await supabase.rpc("lightning_quiz_week_sheet_export", { p_week_start: weekStart });
  if (error || !data) {
    console.error("lightning-quiz-sheet-export read failed:", error);
    return jsonResponse({ error: "read_failed" }, 500);
  }

  const sheets = buildWeekSheets(data, new Date());
  try {
    const response = await fetch(hookUrl, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ secret: hookSecret, sheets })
    });
    // Apps Script 出錯也回 200，要看內容
    const result = await response.json().catch(() => null);
    if (!response.ok || result?.ok !== true) throw new Error(`apps_script_status_${response.status}_${result?.error ?? "no_ok"}`);
  } catch (err) {
    // 錯誤內容不帶 Web App 網址或密鑰
    console.error("lightning-quiz-sheet-export write failed:", String((err as any)?.message || err));
    return jsonResponse({ error: "sheet_write_failed" }, 502);
  }

  return jsonResponse({
    ok: true,
    export: "written",
    sheetNames: sheets.map(sheet => sheet.sheetName),
    questions: Array.isArray(data?.questions) ? data.questions.length : 0
  });
});
