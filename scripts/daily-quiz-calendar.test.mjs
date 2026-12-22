// @vitest-environment jsdom
import { describe, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";
import { gradeDailyQuizTrial, mountDailyQuizTrial } from "../js/modules/daily-quiz-trial.mjs";
import { normalizeQuestion } from "../js/modules/quiz-question-types.mjs";
import { currentMigrationSql, latestFunctionDefinition } from "./migration-sql.mjs";

// #307（小測驗 Q2，屬於 #305）：後台 7 天日曆、每天的設定、前端試作。
// jsdom 環境的 URL 不是 Node 的 URL，readFileSync 認不得，所以用相對於專案根目錄的路徑
const read = path => readFileSync(path, "utf8").replace(/\r\n/g, "\n");
const migration = currentMigrationSql("20260928085701_daily_quiz_calendar.sql");
const admin = read("js/modules/admin.js");
const db = read("js/db.js") + "\n" + read("js/data/admin-db.mjs");
const nlcData = read("supabase/functions/nlc-data/index.ts");
const trialSource = read("js/modules/daily-quiz-trial.mjs");

const fnBody = name => {
  const start = migration.indexOf(`CREATE OR REPLACE FUNCTION public.${name}(`);
  expect(start, `${name} is defined`).toBeGreaterThanOrEqual(0);
  return migration.slice(start, migration.indexOf("$$;", migration.indexOf("AS $$", start)));
};

const AI_QUESTIONS = [
  { id: "q1", question: "以色列人在曠野吃什麼？", options: ["嗎哪", "餅", "魚", "蜂蜜"], correctIndex: 0, explanation: "出16", verseRef: "出16:31" },
  { id: "q2", question: "誰帶領以色列人出埃及？", options: ["約瑟", "摩西", "大衛", "但以理"], correctIndex: 1, explanation: "出3", verseRef: "出3:10" }
];

describe("trial runs entirely in the browser (#307)", () => {
  it("grades like the server: correct count out of total", () => {
    const questions = AI_QUESTIONS.map(normalizeQuestion);
    const result = gradeDailyQuizTrial(questions, new Map([["q1", 0], ["q2", 0]]));
    expect(result.score).toBe(1);
    expect(result.total).toBe(2);
    expect(result.answers.map(answer => answer.correct)).toEqual([true, false]);
  });

  it("never calls any quiz RPC", () => {
    expect(trialSource).not.toMatch(/\bdb\./);
    expect(trialSource).not.toContain("submitDailyQuizAnswer");
    expect(trialSource).not.toContain("finalizeDailyQuizAttempt");
  });

  it("renders the questions, blocks incomplete submits, shows the result and 重新試作", () => {
    const host = document.createElement("div");
    document.body.appendChild(host);
    window.showToast = vi.fn();
    mountDailyQuizTrial(host, AI_QUESTIONS);
    expect(host.querySelectorAll("fieldset[data-question-id]")).toHaveLength(2);
    expect(host.textContent).toContain("不會記錄，也不算進統計");

    const form = host.querySelector("[data-trial-form]");
    form.dispatchEvent(new Event("submit", { cancelable: true }));
    expect(window.showToast).toHaveBeenCalledWith("請完成全部 2 題後再送出");

    host.querySelector('fieldset[data-question-id="q1"] input[value="0"]').checked = true;
    host.querySelector('fieldset[data-question-id="q2"] input[value="1"]').checked = true;
    form.dispatchEvent(new Event("submit", { cancelable: true }));
    expect(host.textContent).toContain("這是試作，不列入成績");
    expect(host.querySelector(".daily-quiz-score").textContent).toBe("2／2");

    host.querySelector("[data-trial-again]").click();
    expect(host.querySelector("[data-trial-form]")).not.toBeNull();
    host.remove();
  });

  it("says so when a day has no questions yet", () => {
    const host = document.createElement("div");
    mountDailyQuizTrial(host, []);
    expect(host.textContent).toContain("還沒有題目可以試作");
  });
});

describe("migration: calendar and per-day settings (#307)", () => {
  it("everything is admin-only", () => {
    for (const name of ["get_daily_quiz_calendar", "set_daily_quiz_day_skip", "set_daily_quiz_day_custom", "swap_daily_quiz_version"]) {
      expect(fnBody(name), name).toContain("public._daily_quiz_require_admin(p_actor_id)");
    }
    expect(fnBody("_daily_quiz_require_admin")).toContain("RAISE EXCEPTION 'quiz_publish_admin_only';");
  });

  it("the calendar derives each day's status and flags missing quizzes", () => {
    const cal = fnBody("get_daily_quiz_calendar");
    for (const status of ["'open'", "'ended'", "'skipped'", "'not_published'", "'scheduled'", "'generating'", "'failed'", "'waiting'"]) {
      expect(cal).toContain(status);
    }
    expect(cal).toContain("(status IN ('waiting', 'generating') AND (d = today OR (d = today + 1 AND EXTRACT(HOUR FROM now_taipei) >= 12)))");
    expect(cal).toContain("a.status = 'submitted'");
  });

  it("published or past days can't be changed", () => {
    for (const name of ["set_daily_quiz_day_skip", "set_daily_quiz_day_custom", "swap_daily_quiz_version"]) {
      const body = fnBody(name);
      expect(body, name).toContain("RAISE EXCEPTION 'quiz_date_passed'");
      expect(body, name).toContain("IF public._daily_quiz_day_published(p_global_plan_id, p_quiz_date) THEN RAISE EXCEPTION 'quiz_already_published'");
    }
  });

  it("custom questions are validated, stored as version C, and the old unpublished custom row is removed", () => {
    const custom = fnBody("set_daily_quiz_day_custom");
    expect(custom).toContain("PERFORM public.validate_daily_quiz_questions(p_questions, 2, 10);");
    expect(custom).toContain("p_global_plan_id, p_quiz_date, 'C',");
    expect(custom).toContain("DELETE FROM public.daily_quizzes q WHERE q.id = old_custom");
  });

  it("換一版 checks it can reach the AI before deleting the unpublished A version", () => {
    const swap = fnBody("swap_daily_quiz_version");
    expect(swap.indexOf("quiz_generation_secret_missing")).toBeLessThan(swap.indexOf("DELETE FROM public.daily_quizzes"));
    expect(swap).toContain("AND NOT EXISTS (SELECT 1 FROM public.quiz_publications pub WHERE pub.quiz_id = q.id);");
    expect(swap).toContain("'variants', jsonb_build_array('A'),");
  });

  it("auto publish sends the custom questions on custom days", () => {
    const auto = fnBody("run_daily_quiz_auto_publish");
    expect(auto).toContain("p_variant := CASE WHEN custom_questions IS NULL THEN 'A' END,");
    expect(auto).toContain("p_custom_questions := custom_questions,");
  });
});

describe("days outside the plan (#307 補充)", () => {
  const outside = currentMigrationSql("20260928094106_daily_quiz_calendar_outside_plan.sql");

  it("the calendar marks days outside the plan's dates instead of 等待出題", () => {
    expect(outside).toContain("WHEN plan_start IS NOT NULL AND (d < plan_start OR d > plan_end) THEN 'outside_plan'");
    expect(outside.indexOf("'outside_plan'")).toBeLessThan(outside.indexOf("THEN 'not_published'"));
    expect(outside).toContain("GRANT EXECUTE ON FUNCTION public.get_daily_quiz_calendar(uuid, date, integer, uuid) TO authenticated, service_role;");
  });

  it("the admin UI labels them and offers no actions", () => {
    expect(admin).toContain("outside_plan: { label: '不在計畫期間', kind: 'neutral' }");
    expect(admin).toContain("!['open', 'ended', 'outside_plan', 'rest_day'].includes(day.status)");
  });
});

// #641：沒排章節的日子（補讀日）不出題；SQL 行為在 db-behavior.test.mjs
describe("rest days (#641)", () => {
  const calendarSql = latestFunctionDefinition("get_daily_quiz_calendar").text;
  const swapSql = latestFunctionDefinition("swap_daily_quiz_version").text;

  it("the calendar checks rest days after outside_plan and before skipped/failed", () => {
    expect(calendarSql.indexOf("WHEN rest_day THEN 'rest_day'")).toBeGreaterThan(calendarSql.indexOf("THEN 'outside_plan'"));
    expect(calendarSql.indexOf("WHEN rest_day THEN 'rest_day'")).toBeLessThan(calendarSql.indexOf("THEN 'skipped'"));
    expect(swapSql).toContain("RAISE EXCEPTION 'quiz_rest_day'");
  });

  it("the admin UI labels them 補讀日，不出題 with no actions and no red alert", () => {
    expect(admin).toContain("rest_day: { label: '補讀日，不出題', kind: 'neutral' }");
    expect(admin).toContain("這一天是補讀日，沒有排讀經章節，不出題也不發佈。");
    expect(db).toContain("quiz_rest_day:");
  });
});

describe("admin UI (#307)", () => {
  const uiWithComments = admin.slice(admin.indexOf("// ── 小測驗後台（#307）"), admin.indexOf("async function loadActiveAdminPlanSubtab("));
  // 說明註解本身會提到「版本 A／B」「審核」「發佈範圍」，檢查畫面時先拿掉註解
  const ui = uiWithComments.split("\n").filter(line => !line.trim().startsWith("//")).join("\n");

  it("three tabs: 排程／規則設定／統計 (#620 日曆→排程); leaders only get 統計", () => {
    expect(ui).toContain("{ key: 'calendar', label: '排程' }");
    expect(ui).toContain("{ key: 'rules', label: '規則設定' }");
    expect(ui).toContain("{ key: 'stats', label: '統計' }");
    expect(ui).toContain(": 'stats';");
  });

  it("no versions A/B, review or scope pickers on the new screen", () => {
    for (const gone of ["版本 A", "版本 B", "審核", "發佈範圍", "renderAdminQuizPublishPanel", "renderAdminQuizReviewCards"]) {
      expect(ui, gone).not.toContain(gone);
    }
  });

  it("each day offers 試作／換一版／自訂題目／這天不發", () => {
    for (const act of ['data-quiz-day-act="trial"', 'data-quiz-day-act="swap"', 'data-quiz-day-act="custom"', 'data-quiz-day-act="skip"', 'data-quiz-day-act="use-ai"', 'data-quiz-day-act="unskip"']) {
      expect(ui, act).toContain(act);
    }
    expect(ui).toContain("mountDailyQuizTrial(work, day.questions");
    expect(ui).toContain("parseQuizImportText(textarea.value)");
  });

  it("warns on the calendar when auto publish is off", () => {
    expect(ui).toContain("每天自動發佈還沒開啟");
  });

  it("db.js and nlc-data expose the calendar RPCs", () => {
    for (const rpc of ["get_daily_quiz_calendar", "set_daily_quiz_day_skip", "set_daily_quiz_day_custom", "swap_daily_quiz_version"]) {
      expect(db, rpc).toContain(`this._callQuizRpc("${rpc}"`);
      expect(nlcData, rpc).toContain(`"${rpc}"`);
    }
  });
});

// #643：過去沒發出去的日子可以補發；SQL 行為在 db-behavior.test.mjs
describe("make-up publishing (#643)", () => {
  it("the admin UI edits make-up days, hides 這天不發 for past days and offers 補發 once questions are ready", () => {
    expect(admin).toContain("return (day.date >= today || day.canMakeup === true) && ");
    expect(admin).toContain("if (canMakeup && day.status === 'scheduled') actions.push('<button type=\"button\" class=\"primary-btn\" data-quiz-day-act=\"makeup\">補發</button>');");
    expect(admin).toContain("if (day.date >= today) actions.push(day.skip");
    expect(admin).toContain("db.publishDailyQuizMakeup(plan, day.date)");
    expect(admin).toContain("if (day.canMakeup === true && day.status === 'scheduled') return { label: '可以補發', kind: 'brand' };");
  });

  it("db and nlc-data expose the make-up RPC", () => {
    expect(db).toContain('this._callQuizRpc("publish_daily_quiz_makeup", { p_global_plan_id: planId, p_quiz_date: quizDate })');
    expect(nlcData).toContain('"publish_daily_quiz_makeup"');
    for (const code of ["quiz_publish_not_yet:", "quiz_makeup_plan_ended:", "quiz_day_skipped:", "quiz_not_ready:"]) expect(db).toContain(code);
  });
});

// #688：今天題目備妥、還沒發就能立即發佈（自動發佈關著也可以）；SQL 行為在 db-behavior.test.mjs
describe("publish today now (#688)", () => {
  it("offers 立即發佈 only for today's scheduled, unpublished day and calls the same RPC", () => {
    expect(admin).toContain("return day.date === today && day.status === 'scheduled' && Number(day.publishedGroups || 0) === 0;");
    expect(admin).toContain("if (canPublishNow) actions.push('<button type=\"button\" class=\"primary-btn\" data-quiz-day-act=\"publish-now\">立即發佈</button>');");
    expect(admin).toMatch(/act === 'publish-now'[\s\S]{0,300}db\.publishDailyQuizMakeup\(plan, day\.date\)/);
  });

  it("labels scheduled days 不會自動發佈 while auto-publish is off, in the grid and the detail", () => {
    expect(admin).toContain("if (!autoPublishEnabled && day.status === 'scheduled') return { label: '不會自動發佈', kind: 'neutral' };");
    expect(admin).toContain("adminQuizDayStatus(day, { autoPublishEnabled: calendar.autoPublishEnabled !== false })");
    expect(admin).toContain("renderAdminQuizDayDetailHtml(day, calendar.today, { autoPublishEnabled: calendar.autoPublishEnabled !== false })");
  });

  it("the latest publish_daily_quiz_makeup accepts today and rejects only future days", () => {
    const body = latestFunctionDefinition("publish_daily_quiz_makeup").text;
    expect(body).toContain("p_quiz_date > today THEN RAISE EXCEPTION 'quiz_publish_not_yet'");
    expect(body).not.toContain("quiz_makeup_not_past");
  });
});
